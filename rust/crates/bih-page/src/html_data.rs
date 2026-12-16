//! Document-local writes and reversible DuckDB generations for trusted HTML cards.
//! Mirrors `bi_harness.page.html_data`.

use crate::changes;
use crate::documents::{self, publish_snapshot};
use crate::models;
use bih_core::{fingerprint_json, HarnessError, HarnessResult, ProjectPaths, Workspace};
use bih_db::conn::{open_project_db, quote_ident, validate_ident};
use duckdb::params_from_iter;
use rusqlite::Connection as SqliteConnection;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn write_rows(
    stage: &ProjectPaths,
    meta: &mut Value,
    name: &str,
    rows: &[Value],
) -> HarnessResult<()> {
    validate_ident(name, "dataset")?;
    let in_files = meta
        .get("files")
        .and_then(Value::as_object)
        .is_some_and(|m| m.contains_key(name));
    let in_views = meta
        .get("views")
        .and_then(Value::as_object)
        .is_some_and(|m| m.contains_key(name));
    let in_derived = meta
        .get("html_dependencies")
        .and_then(Value::as_object)
        .is_some_and(|m| m.contains_key(name));
    let exists_case_insensitive = meta
        .get("datasets")
        .and_then(Value::as_array)
        .is_some_and(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .any(|n| n.eq_ignore_ascii_case(name))
        });
    if in_files || in_views || (!in_derived && exists_case_insensitive) {
        return Err(HarnessError::new("脚本只能更新由脚本创建的数据集"));
    }
    if rows.is_empty() || rows.len() > 10_000 {
        return Err(HarnessError::new("请提供 1 到 10000 行数据"));
    }
    let first = rows[0]
        .as_object()
        .ok_or_else(|| HarnessError::new("请提供 1 到 10000 行数据"))?;
    let columns: Vec<String> = first.keys().cloned().collect();
    if columns.is_empty() || columns.len() > 256 {
        return Err(HarnessError::new("每行必须包含相同的字段"));
    }
    let key_set: HashSet<&String> = columns.iter().collect();
    for r in rows {
        let Some(obj) = r.as_object() else {
            return Err(HarnessError::new("每行必须包含相同的字段"));
        };
        if obj.len() != columns.len() || !obj.keys().all(|k| key_set.contains(k)) {
            return Err(HarnessError::new("每行必须包含相同的字段"));
        }
    }

    let mut fields = Vec::with_capacity(columns.len());
    for col in &columns {
        validate_ident(col, "column")?;
        let mut has_bool = false;
        let mut has_int = false;
        let mut has_float = false;
        let mut has_str = false;
        for r in rows {
            let v = &r[col];
            match v {
                Value::Null => {}
                Value::Bool(_) => has_bool = true,
                Value::Number(n) => {
                    if n.is_i64() || n.is_u64() {
                        has_int = true;
                    } else {
                        has_float = true;
                    }
                }
                Value::String(_) => has_str = true,
                _ => return Err(HarnessError::new("仅支持数字、文本、布尔值和空值")),
            }
        }
        let kind = if has_bool && !has_int && !has_float && !has_str {
            "BOOLEAN"
        } else if has_int && !has_bool && !has_float && !has_str {
            "BIGINT"
        } else if (has_int || has_float) && !has_bool && !has_str {
            "DOUBLE"
        } else {
            "VARCHAR"
        };
        fields.push(format!("{} {kind}", quote_ident(col)));
    }

    let con = open_project_db(stage, false)?;
    let _ = con.execute("SET enable_external_access = false", []);
    let qt = quote_ident(name);
    con.execute(
        &format!("CREATE OR REPLACE TABLE {qt} ({})", fields.join(", ")),
        [],
    )
    .map_err(|e| HarnessError::new(format!("创建脚本数据集失败: {e}")))?;
    let placeholders = vec!["?"; columns.len()].join(", ");
    let mut stmt = con
        .prepare(&format!("INSERT INTO {qt} VALUES ({placeholders})"))
        .map_err(|e| HarnessError::new(e.to_string()))?;
    for r in rows {
        let vals: Vec<duckdb::types::Value> = columns
            .iter()
            .map(|c| match &r[c] {
                Value::Null => duckdb::types::Value::Null,
                Value::Bool(b) => duckdb::types::Value::Boolean(*b),
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        duckdb::types::Value::BigInt(i)
                    } else {
                        duckdb::types::Value::Double(n.as_f64().unwrap_or(0.0))
                    }
                }
                Value::String(s) => duckdb::types::Value::Text(s.clone()),
                _ => duckdb::types::Value::Null,
            })
            .collect();
        stmt.execute(params_from_iter(vals.iter()))
            .map_err(|e| HarnessError::new(e.to_string()))?;
    }

    let obj = meta.as_object_mut().unwrap();
    let ds = obj
        .entry("datasets")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .unwrap();
    let added = !ds.iter().any(|v| v.as_str() == Some(name));
    if added {
        ds.push(json!(name));
    }
    let ds_clone = ds.clone();
    let sel = obj
        .entry("selected_datasets")
        .or_insert_with(|| Value::Array(ds_clone))
        .as_array_mut()
        .unwrap();
    if added {
        sel.push(json!(name));
    }
    if let Some(m) = obj.get_mut("missing").and_then(Value::as_array_mut) {
        m.retain(|v| v.as_str() != Some(name));
    }
    let file_keys: Vec<Value> = obj
        .get("files")
        .and_then(Value::as_object)
        .map(|m| m.keys().map(|k| json!(k)).collect())
        .unwrap_or_default();
    obj.entry("html_dependencies")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .unwrap()
        .insert(name.to_string(), Value::Array(file_keys));
    Ok(())
}

fn model_state(d: &ProjectPaths) -> HarnessResult<Value> {
    let meta = models::local_meta(d)?;
    let mut out = Map::new();
    if let Some(obj) = meta.as_object() {
        for (k, v) in obj {
            if !matches!(k.as_str(), "path" | "digest" | "saved" | "snapshot_id") {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Ok(Value::Object(out))
}

fn link_or_copy(src: &Path, dest: &Path) -> HarnessResult<()> {
    if fs::hard_link(src, dest).is_err() {
        fs::copy(src, dest)?;
    }
    Ok(())
}

fn history_root(d: &ProjectPaths) -> PathBuf {
    d.document_dir().join(".studio-runtime").join("model-history")
}

fn pin_generation(d: &ProjectPaths) -> HarnessResult<Value> {
    let state = model_state(d)?;
    let root = history_root(d);
    fs::create_dir_all(&root)?;
    let key = fingerprint_json(&state)?;
    let dest = root.join(format!("{key}.duckdb"));
    if !dest.is_file() && d.duckdb_path().is_file() {
        let td = tempfile::tempdir_in(&root)?;
        let tmp = td.path().join("generation");
        link_or_copy(&d.duckdb_path(), &tmp)?;
        fs::rename(&tmp, &dest)?;
    }
    Ok(json!({"model_generation": key, "meta": state}))
}

pub fn replay_model(
    d: &ProjectPaths,
    db: &SqliteConnection,
    expected: &Value,
    desired: &Value,
) -> HarnessResult<()> {
    let cur_key = fingerprint_json(&model_state(d)?)?;
    if expected.get("model_generation").and_then(Value::as_str) != Some(cur_key.as_str()) {
        return Err(HarnessError::revision_conflict(
            "数据模型已变更，不能覆盖后续操作",
        ));
    }
    let desired_meta = desired
        .get("meta")
        .ok_or_else(|| HarnessError::new("无法恢复该版本的数据模型"))?;
    let key = fingerprint_json(desired_meta)?;
    let source = history_root(d).join(format!("{key}.duckdb"));
    if desired.get("model_generation").and_then(Value::as_str) != Some(key.as_str())
        || !source.is_file()
    {
        return Err(HarnessError::new("无法恢复该版本的数据模型"));
    }
    let cur_local = models::local_meta(d)?;
    let mut merged = Map::new();
    for k in ["path", "digest", "saved"] {
        if let Some(v) = cur_local.get(k) {
            merged.insert(k.into(), v.clone());
        }
    }
    if let Some(obj) = desired_meta.as_object() {
        for (k, v) in obj {
            merged.insert(k.clone(), v.clone());
        }
    }
    let td = tempfile::tempdir_in(d.document_dir())?;
    let tmp = td.path().join("generation");
    link_or_copy(&source, &tmp)?;
    publish_snapshot(d, &tmp, &mut merged, None)?;

    let mut names: HashSet<String> = HashSet::new();
    for src_val in [expected, desired] {
        if let Some(arr) = src_val
            .get("meta")
            .and_then(|m| m.get("datasets"))
            .and_then(Value::as_array)
        {
            for n in arr.iter().filter_map(Value::as_str) {
                names.insert(n.to_string());
            }
        }
    }
    let mut sorted: Vec<String> = names.into_iter().collect();
    sorted.sort();
    changes::record_event(db, &json!({"kind": "datasets", "names": sorted}))?;
    Ok(())
}

pub fn modify(
    ws: &Workspace,
    d: &ProjectPaths,
    op: &str,
    args: &Value,
) -> HarnessResult<Value> {
    let revision = args
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HarnessError::revision_conflict("文档已变更"))?;
    if documents::info(d)?["revision"].as_str() != Some(revision) {
        return Err(HarnessError::revision_conflict("文档已变更"));
    }
    let before = pin_generation(d)?;
    if op == "view" {
        let name = args
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("缺少视图名称"))?;
        let sql = args
            .get("sql")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("缺少 SQL"))?;
        models::upsert(ws, d, name, sql, false, Some(revision))?;
    } else {
        let name = args
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("缺少数据集名称"))?;
        let rows = args
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| HarnessError::new("缺少数据行"))?;
        models::mutate(
            ws,
            d,
            models::MutateOpts {
                html_dataset: Some((name.to_string(), rows)),
                revision: Some(revision.to_string()),
                ..Default::default()
            },
        )?;
    }

    let after = pin_generation(d)?;
    if before != after {
        if let Some(db) = changes::open_changes_db(d, true)? {
            let gid = Uuid::new_v4().simple().to_string();
            changes::remember_change(&db, &gid, None, &before, &after)?;
            changes::prune_history(&db);
        }
    }

    Ok(json!({"revision": documents::info(d)?["revision"]}))
}
