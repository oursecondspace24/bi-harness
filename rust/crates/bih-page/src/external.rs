//! BIHX v3 external source bindings (`reference` / `snapshot` / `file`).
//! Mirrors `bi_harness.page.external`.

use crate::changes;
use crate::documents::{self, compute_revision, read_json_file, sha256_file, MAX_UNPACKED_BYTES};
use crate::models;
use crate::provenance;
use bih_core::{
    expand_tilde, fingerprint_bytes, load_global_settings, replace_json, HarnessError,
    HarnessResult, ProjectPaths, Workspace,
};
use bih_db::conn::validate_ident;
use bih_db::external as adapter;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use uuid::Uuid;

pub const MODES: &[&str] = &["reference", "snapshot", "file"];
const SPEC_FIELDS: &[&str] = &["source_table", "source_schema", "sheet_name", "null_strings"];

fn hex64_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-f0-9]{64}$").unwrap())
}

fn sid_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_-]{1,96}$").unwrap())
}

fn placeholder_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\{[^{}]+\}\}").unwrap())
}

pub fn resolve_path(ws: &Workspace, d: &ProjectPaths, raw: &str) -> HarnessResult<PathBuf> {
    let trimmed = raw.trim();
    if let Some(root) = &ws.source_root {
        let candidate = root.join(trimmed);
        let resolved = fs::canonicalize(&candidate)?;
        if trimmed.is_empty() || !resolved.starts_with(root) || resolved != candidate
            || trimmed.contains(['*','?','[',']']) {
            return Err(HarnessError::sandbox_violation("只允许使用当前工作区内的数据文件"));
        }
        return Ok(resolved);
    }
    if trimmed.is_empty() {
        return Err(HarnessError::new("请选择数据文件或目录"));
    }
    if let Some(rest) = trimmed.strip_prefix('@') {
        // Resolve `@alias/subpath` against extra_roots
        let (alias, sub) = rest.split_once('/').unwrap_or((rest, ""));
        for root in d.all_roots() {
            if root.file_name().and_then(|n| n.to_str()) == Some(alias) {
                let candidate = if sub.is_empty() {
                    root.clone()
                } else {
                    root.join(sub)
                };
                let canon = fs::canonicalize(&candidate).unwrap_or(candidate);
                if canon.starts_with(&root) {
                    return Ok(canon);
                }
            }
        }
        return Err(HarnessError::sandbox_violation(format!(
            "未知附加目录别名：@{alias}"
        )));
    }
    let expanded = expand_tilde(Path::new(trimmed));
    let combined = if expanded.is_absolute() {
        expanded
    } else {
        d.root.join(expanded)
    };
    Ok(fs::canonicalize(&combined).unwrap_or(combined))
}

/// Group append-ordered table bindings by file, normalizing missing `source_id` / `filename`.
pub fn collect_sources(meta: &mut Value) -> BTreeMap<String, Value> {
    let mut files_out: BTreeMap<String, Value> = BTreeMap::new();
    let mut by_path: HashMap<String, String> = HashMap::new();

    let saved_nonempty = meta
        .get("saved")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());

    let mut modes_to_insert: Vec<(String, String)> = Vec::new();
    let modes_snapshot: HashMap<String, String> = meta
        .get("modes")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();

    if let Some(files_map) = meta.get_mut("files").and_then(Value::as_object_mut) {
        for (name, rows_val) in files_map.iter_mut() {
            let Some(rows) = rows_val.as_array_mut() else {
                continue;
            };
            for (index, row_val) in rows.iter_mut().enumerate() {
                let Some(row) = row_val.as_object_mut() else {
                    continue;
                };
                let path = row
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let sid = if let Some(s) = row
                    .get("source_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    s.to_string()
                } else {
                    let generated = by_path.get(&path).cloned().unwrap_or_else(|| {
                        format!("src_{}", &fingerprint_bytes(path.as_bytes())[..20])
                    });
                    row.insert("source_id".into(), json!(generated));
                    generated
                };
                if !path.is_empty() {
                    by_path.insert(path.clone(), sid.clone());
                }
                let had_filename = row.contains_key("filename");
                let filename = row
                    .get("filename")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| {
                        Path::new(&path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("")
                            .to_string()
                    });
                if !had_filename && saved_nonempty && !modes_snapshot.contains_key(&sid) {
                    modes_to_insert.push((sid.clone(), "snapshot".into()));
                }
                row.insert("filename".into(), json!(filename));

                let mode = modes_snapshot
                    .get(&sid)
                    .cloned()
                    .or_else(|| {
                        modes_to_insert
                            .iter()
                            .find(|(k, _)| k == &sid)
                            .map(|(_, v)| v.clone())
                    })
                    .unwrap_or_else(|| "reference".to_string());

                let entry = files_out.entry(sid.clone()).or_insert_with(|| {
                    json!({
                        "source_id": sid,
                        "filename": filename,
                        "path": path,
                        "tables": [],
                        "mode": mode,
                    })
                });
                let mut tbl_entry = Map::new();
                tbl_entry.insert("table_name".into(), json!(name));
                tbl_entry.insert("order".into(), json!(index));
                for &f in SPEC_FIELDS {
                    if let Some(v) = row.get(f).filter(|v| !v.is_null()) {
                        tbl_entry.insert(f.into(), v.clone());
                    }
                }
                if let Some(arr) = entry.get_mut("tables").and_then(Value::as_array_mut) {
                    arr.push(Value::Object(tbl_entry));
                }
            }
        }
    }

    if !modes_to_insert.is_empty() {
        let modes_obj = meta
            .as_object_mut()
            .unwrap()
            .entry("modes")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        for (k, v) in modes_to_insert {
            modes_obj.entry(k).or_insert_with(|| json!(v));
        }
    }

    files_out
}

pub fn bind(meta: &mut Value, spec: &Value) -> HarnessResult<Value> {
    let src_str = spec
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("缺少源文件路径"))?;
    let path = adapter::check_file(Path::new(src_str))?.to_path_buf();
    let existing = collect_sources(meta)
        .into_values()
        .find(|s| s.get("path").and_then(Value::as_str) == Some(path.to_string_lossy().as_ref()));
    let sid = existing
        .and_then(|s| s.get("source_id").and_then(Value::as_str).map(String::from))
        .or_else(|| {
            spec.get("source_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .unwrap_or_else(|| format!("src_{}", Uuid::new_v4().simple()));

    let mut row = Map::new();
    for &f in &SPEC_FIELDS[..3] {
        let val = spec.get(f).cloned().unwrap_or(Value::Null);
        if !val.is_null() && !val.is_string() {
            return Err(HarnessError::new("数据表和工作表名称应为字符串"));
        }
        row.insert(f.into(), val);
    }
    let ns_val = spec.get("null_strings").cloned().unwrap_or(Value::Null);
    if !ns_val.is_null() {
        let valid = ns_val
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string));
        if !valid {
            return Err(HarnessError::new("空值标识应为字符串列表"));
        }
    }
    row.insert("null_strings".into(), ns_val);

    let ext = adapter::ext_lower(&path);
    if matches!(ext.as_str(), ".xlsx" | ".xlsm") && row["sheet_name"].is_null() {
        let insp = adapter::inspect_external_file(&path)?;
        if let Some(first_sheet) = insp["tables"][0].get("sheet_name") {
            row.insert("sheet_name".into(), first_sheet.clone());
        }
    }
    if ext == ".duckdb" && row["source_schema"].is_null() {
        row.insert("source_schema".into(), json!("main"));
    }

    let filename = spec
        .get("filename")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("source")
                .to_string()
        });
    row.insert("source_id".into(), json!(sid));
    row.insert("source".into(), json!(path.to_string_lossy()));
    row.insert("filename".into(), json!(filename));
    Ok(Value::Object(row))
}

/// Fail-closed transitive inclusion filter: never ship derivatives of an excluded/reference table.
pub fn included(meta: &Value, names: &[String]) -> Vec<String> {
    let mut meta_copy = meta.clone();
    let _ = collect_sources(&mut meta_copy);
    let modes = meta_copy
        .get("modes")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut omitted: HashSet<String> = HashSet::new();
    if let Some(files) = meta_copy.get("files").and_then(Value::as_object) {
        for (name, rows_val) in files {
            if let Some(rows) = rows_val.as_array() {
                let any_ref = rows.iter().any(|r| {
                    let sid = r.get("source_id").and_then(Value::as_str).unwrap_or("");
                    modes
                        .get(sid)
                        .and_then(Value::as_str)
                        .unwrap_or("reference")
                        == "reference"
                });
                if any_ref {
                    omitted.insert(name.clone());
                }
            }
        }
    }
    if let Some(missing) = meta_copy.get("missing").and_then(Value::as_array) {
        for m in missing.iter().filter_map(Value::as_str) {
            omitted.insert(m.to_string());
        }
    }
    if let Some(hashes) = meta_copy.get("dataset_hashes").and_then(Value::as_object) {
        if let Some(ds) = meta_copy.get("datasets").and_then(Value::as_array) {
            for d in ds.iter().filter_map(Value::as_str) {
                if !hashes.contains_key(d) {
                    omitted.insert(d.to_string());
                }
            }
        }
    }

    let name_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    let mut dependants: HashMap<String, HashSet<String>> = HashMap::new();
    for (name, inputs) in provenance::dependencies(&meta_copy, None) {
        for parent in inputs {
            dependants.entry(parent).or_default().insert(name.clone());
        }
    }
    if let Some(html_deps) = meta_copy
        .get("html_dependencies")
        .and_then(Value::as_object)
    {
        for (name, parents_val) in html_deps {
            if let Some(parents) = parents_val.as_array() {
                for parent in parents.iter().filter_map(Value::as_str) {
                    dependants
                        .entry(parent.to_string())
                        .or_default()
                        .insert(name.clone());
                    if !name_set.contains(parent) {
                        omitted.insert(name.clone());
                    }
                }
            }
        }
    }

    let mut pending: Vec<String> = omitted.iter().cloned().collect();
    while let Some(cur) = pending.pop() {
        if let Some(children) = dependants.get(&cur) {
            for child in children {
                if omitted.insert(child.clone()) {
                    pending.push(child.clone());
                }
            }
        }
    }

    names
        .iter()
        .filter(|n| !omitted.contains(*n))
        .cloned()
        .collect()
}

pub fn clone_bindings(meta: &Value, names: &[String]) -> HarnessResult<Value> {
    let mut stripped = meta.clone();
    if let Some(obj) = stripped.as_object_mut() {
        obj.insert("modes".into(), json!({}));
        obj.insert("saved".into(), json!(""));
    }
    let allowed: HashSet<String> = included(&stripped, names).into_iter().collect();
    let name_set: HashSet<&str> = names.iter().map(String::as_str).collect();

    let mut html_out = Map::new();
    if let Some(html_deps) = meta.get("html_dependencies").and_then(Value::as_object) {
        for (n, deps) in html_deps {
            if name_set.contains(n.as_str()) {
                if let Some(arr) = deps.as_array() {
                    if arr
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|d| !name_set.contains(d))
                    {
                        return Err(HarnessError::new("复制 HTML 数据集时请一并选择其上游表"));
                    }
                }
                html_out.insert(n.clone(), deps.clone());
            }
        }
    }

    let deps = provenance::dependencies(meta, None);
    for n in names {
        if !allowed.contains(n) {
            if let Some(upstream) = deps.get(n) {
                if upstream.iter().any(|u| !name_set.contains(u.as_str())) {
                    return Err(HarnessError::new(
                        "复制仅引用数据的派生视图时请一并选择其上游表",
                    ));
                }
            }
        }
    }

    let mut files_out = Map::new();
    if let Some(files) = meta.get("files").and_then(Value::as_object) {
        for (n, rows) in files {
            if name_set.contains(n.as_str()) {
                files_out.insert(n.clone(), rows.clone());
            }
        }
    }
    Ok(json!({"files": files_out, "html_dependencies": html_out}))
}

pub fn missing_result(widget: &Value, missing: &[String]) -> Option<Value> {
    if missing.is_empty() {
        return None;
    }
    let query = widget.get("query").and_then(Value::as_object)?;
    let mut refs: HashSet<String> = HashSet::new();
    if let Some(v) = query.get("view").and_then(Value::as_str) {
        refs.insert(v.to_ascii_lowercase());
    }
    if let Some(extra) = query.get("extra_views").and_then(Value::as_array) {
        for ev in extra.iter().filter_map(Value::as_str) {
            refs.insert(ev.to_ascii_lowercase());
        }
    }
    if let Some(items) = widget.get("items").and_then(Value::as_array) {
        for it in items {
            if let Some(sv) = it.get("sparkline_view").and_then(Value::as_str) {
                refs.insert(sv.to_ascii_lowercase());
            }
        }
    }
    if let Some(sql_raw) = query.get("sql_query").and_then(Value::as_str) {
        let sanitized = placeholder_re().replace_all(sql_raw, "NULL");
        if let Ok((deps, _)) = bih_db::views::extract_sql_dependencies(&sanitized) {
            for d in deps {
                refs.insert(d.rsplit('.').next().unwrap_or(&d).to_ascii_lowercase());
            }
        }
    }
    let mut blocked: Vec<String> = missing
        .iter()
        .filter(|m| refs.contains(&m.to_ascii_lowercase()))
        .cloned()
        .collect();
    blocked.sort();
    if !blocked.is_empty() {
        return Some(json!({
            "widget_id": widget.get("id").and_then(Value::as_str).unwrap_or(""),
            "kind": "missing",
            "error": format!("待重连：{}", blocked.join("、")),
            "rows": [],
        }));
    }
    None
}

pub fn blocked_result(d: &ProjectPaths, widget: &Value) -> HarnessResult<Option<Value>> {
    let local = d.document_dir().join("local.json");
    if !local.is_file() || widget.get("query").is_none() {
        return Ok(None);
    }
    let meta = read_json_file(&local)?;
    let missing: Vec<String> = meta
        .get("missing")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    Ok(missing_result(widget, &missing))
}

fn cache_path(d: &ProjectPaths, sid: &str, checksum: &str, suffix: &str) -> HarnessResult<PathBuf> {
    if !hex64_re().is_match(checksum) {
        return Err(HarnessError::new("无效的源文件校验值"));
    }
    Ok(d.document_dir()
        .join("originals")
        .join(sid)
        .join(format!("{checksum}{suffix}")))
}

pub fn clean_cache(d: &ProjectPaths, meta: &Value) {
    let active = meta.get("originals").and_then(Value::as_object);
    let cache = d.document_dir().join("originals");
    if !cache.is_dir() || cache.is_symlink() {
        return;
    }
    let Ok(entries) = fs::read_dir(&cache) else {
        return;
    };
    for entry in entries.flatten() {
        let folder = entry.path();
        let Some(fname) = folder.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !folder.is_dir() || folder.is_symlink() || !sid_re().is_match(fname) {
            continue;
        }
        let expected = active.and_then(|m| m.get(fname)).and_then(Value::as_str);
        if let Ok(files) = fs::read_dir(&folder) {
            for f in files.flatten() {
                let p = f.path();
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    if Some(stem) != expected && hex64_re().is_match(stem) {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
        let _ = fs::remove_dir(&folder);
    }
}

pub fn capture(
    d: &ProjectPaths,
    meta: &mut Value,
    ids: &HashSet<String>,
) -> HarnessResult<()> {
    let sources = collect_sources(meta);
    for (sid, entry) in sources {
        if !ids.contains(&sid) || entry.get("mode").and_then(Value::as_str) != Some("file") {
            continue;
        }
        let path_str = entry.get("path").and_then(Value::as_str).unwrap_or("");
        let filename = entry.get("filename").and_then(Value::as_str).unwrap_or("");
        let source = Path::new(path_str);
        if !source.is_file() {
            return Err(HarnessError::new(format!("请先重新连接 {filename}")));
        }
        if fs::metadata(source)?.len() > MAX_UNPACKED_BYTES {
            return Err(HarnessError::new("原文件超过 4 GiB 上限，请改用表快照"));
        }
        let suffix = adapter::ext_lower(Path::new(filename));
        let tmp = tempfile::tempdir_in(d.document_dir())?;
        let copy = tmp.path().join(format!("source{suffix}"));
        adapter::copy_original(source, &copy)?;
        let digest = sha256_file(&copy)?;
        let dest = cache_path(d, &sid, &digest, &suffix)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        if !dest.exists() {
            fs::rename(&copy, &dest)?;
        }
        meta.as_object_mut()
            .unwrap()
            .entry("originals")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap()
            .insert(sid, json!(digest));
    }
    Ok(())
}

fn original_path(d: &ProjectPaths, meta: &Value, sid: &str, filename: &str) -> HarnessResult<PathBuf> {
    let digest = meta
        .get("originals")
        .and_then(|o| o.get(sid))
        .and_then(Value::as_str)
        .filter(|s| hex64_re().is_match(s))
        .ok_or_else(|| HarnessError::new(format!("{filename} 的原文件副本不可用，请重新导入")))?;
    let suffix = adapter::ext_lower(Path::new(filename));
    cache_path(d, sid, digest, &suffix)
}

pub fn import_spec(d: &ProjectPaths, meta: &Value, row: &Value) -> HarnessResult<Value> {
    let sid = row.get("source_id").and_then(Value::as_str).unwrap_or("");
    let mode = meta
        .get("modes")
        .and_then(|m| m.get(sid))
        .and_then(Value::as_str);
    if mode == Some("file") {
        let filename = row.get("filename").and_then(Value::as_str).unwrap_or("");
        let orig = original_path(d, meta, sid, filename)?;
        let mut cloned = row.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.insert("source".into(), json!(orig.to_string_lossy()));
        }
        return Ok(cloned);
    }
    Ok(row.clone())
}

pub fn write_package(
    d: &ProjectPaths,
    folder: &Path,
    meta: &Value,
    names: &[String],
    embedded: &[String],
) -> HarnessResult<()> {
    let mut meta_copy = meta.clone();
    let name_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    let emb_set: HashSet<&str> = embedded.iter().map(String::as_str).collect();
    let mut sources_out = Vec::new();
    for (sid, mut entry) in collect_sources(&mut meta_copy) {
        let obj = entry.as_object_mut().unwrap();
        obj.remove("path");
        let tables: Vec<Value> = obj
            .get("tables")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|t| {
                t.get("table_name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| name_set.contains(n))
            })
            .collect();
        if tables.is_empty() {
            continue;
        }
        let all_emb = tables.iter().all(|t| {
            t.get("table_name")
                .and_then(Value::as_str)
                .is_some_and(|n| emb_set.contains(n))
        });
        obj.insert("tables".into(), Value::Array(tables));
        let mode = obj
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("reference")
            .to_string();
        let filename = obj
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if mode == "file" {
            let orig = original_path(d, meta, &sid, &filename)?;
            let expected_hash = meta
                .get("originals")
                .and_then(|o| o.get(&sid))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !orig.is_file() || sha256_file(&orig)? != expected_hash {
                return Err(HarnessError::new(format!(
                    "{filename} 的原文件副本不可用，请重新导入"
                )));
            }
            let suffix = adapter::ext_lower(&orig);
            let key = format!("sources/{sid}{suffix}");
            obj.insert("embedded_path".into(), json!(key));
            fs::create_dir_all(folder.join("sources"))?;
            fs::copy(&orig, folder.join(&key))?;
        } else if all_emb {
            obj.insert("mode".into(), json!("snapshot"));
        }
        sources_out.push(entry);
    }

    let mut html_out = Map::new();
    if let Some(html_deps) = meta.get("html_dependencies").and_then(Value::as_object) {
        for (n, deps) in html_deps {
            if name_set.contains(n.as_str()) {
                if let Some(arr) = deps.as_array() {
                    if arr
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|dep| !name_set.contains(dep))
                    {
                        return Err(HarnessError::new("保留 HTML 数据集时请同时选择其上游依赖"));
                    }
                }
                html_out.insert(n.clone(), deps.clone());
            }
        }
    }
    replace_json(
        &folder.join("sources.json"),
        &json!({"sources": sources_out, "html_dependencies": html_out}),
    )
}

pub fn read_package<R>(
    d: &ProjectPaths,
    meta: &mut Value,
    previous: Option<&Value>,
    mut read_fn: R,
) -> HarnessResult<()>
where
    R: FnMut(&str) -> HarnessResult<Vec<u8>>,
{
    let mut prev_copy = previous.cloned().unwrap_or_else(|| json!({}));
    let known = if previous.is_some() {
        collect_sources(&mut prev_copy)
    } else {
        BTreeMap::new()
    };

    let raw = read_fn("sources.json")?;
    let data: Value = serde_json::from_slice(&raw)?;
    let sources_arr = data
        .get("sources")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("外部数据描述无效"))?;

    let datasets: HashSet<String> = meta
        .get("datasets")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let views: HashSet<String> = meta
        .get("views")
        .and_then(Value::as_object)
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let html_deps = data
        .get("html_dependencies")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let html_obj = html_deps
        .as_object()
        .ok_or_else(|| HarnessError::new("HTML 数据集的来源描述无效"))?;
    for (name, deps) in html_obj {
        if !datasets.contains(name) || views.contains(name) {
            return Err(HarnessError::new("HTML 数据集的来源描述无效"));
        }
        let Some(arr) = deps.as_array() else {
            return Err(HarnessError::new("HTML 数据集的来源描述无效"));
        };
        if arr
            .iter()
            .any(|dep| dep.as_str().is_none_or(|s| !datasets.contains(s)))
        {
            return Err(HarnessError::new("HTML 数据集的来源描述无效"));
        }
    }

    let mut files_by_table: HashMap<String, BTreeMap<usize, Value>> = HashMap::new();
    let mut modes = Map::new();
    let mut originals = Map::new();

    for src in sources_arr {
        let sid = src
            .get("source_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let filename = src
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mode = src.get("mode").and_then(Value::as_str).unwrap_or("");
        let tables = src.get("tables").and_then(Value::as_array);
        let suffix = adapter::ext_lower(Path::new(filename));
        if !sid_re().is_match(sid)
            || modes.contains_key(sid)
            || !MODES.contains(&mode)
            || filename.is_empty()
            || filename.contains('/')
            || filename.contains('\\')
            || !adapter::is_supported_ext(&suffix)
            || tables.is_none_or(Vec::is_empty)
        {
            return Err(HarnessError::new("数据源描述无效"));
        }
        modes.insert(sid.to_string(), json!(mode));
        let path = known
            .get(sid)
            .filter(|old| old.get("filename").and_then(Value::as_str) == Some(filename))
            .and_then(|old| old.get("path").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();

        if mode == "file" {
            let key = format!("sources/{sid}{suffix}");
            if src.get("embedded_path").and_then(Value::as_str) != Some(key.as_str()) {
                return Err(HarnessError::new("内嵌文件名无效"));
            }
            let tmp = tempfile::tempdir_in(d.document_dir())?;
            let copy = tmp.path().join(format!("source{suffix}"));
            let raw_orig = read_fn(&key)?;
            let digest = fingerprint_bytes(&raw_orig);
            fs::write(&copy, &raw_orig)?;
            let dest = cache_path(d, sid, &digest, &suffix)?;
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::rename(&copy, &dest)?;
            originals.insert(sid.to_string(), json!(digest));
        }

        for spec in tables.unwrap() {
            let name = spec
                .get("table_name")
                .and_then(Value::as_str)
                .ok_or_else(|| HarnessError::new("外部表与数据集清单不匹配"))?;
            validate_ident(name, "table_name")?;
            let order = spec
                .get("order")
                .and_then(Value::as_u64)
                .ok_or_else(|| HarnessError::new("外部表与数据集清单不匹配"))?
                as usize;
            if !datasets.contains(name) || views.contains(name) || html_obj.contains_key(name) {
                return Err(HarnessError::new("外部表与数据集清单不匹配"));
            }
            let tbl_map = files_by_table.entry(name.to_string()).or_default();
            if tbl_map.contains_key(&order) {
                return Err(HarnessError::new("外部表重复绑定"));
            }
            let mut row = Map::new();
            row.insert("source".into(), json!(path));
            row.insert("filename".into(), json!(filename));
            row.insert("source_id".into(), json!(sid));
            for &f in SPEC_FIELDS {
                row.insert(f.into(), spec.get(f).cloned().unwrap_or(Value::Null));
            }
            tbl_map.insert(order, Value::Object(row));
        }
    }

    let mut files_out = Map::new();
    for (name, ordered) in files_by_table {
        if ordered.len() != ordered.keys().copied().max().map(|m| m + 1).unwrap_or(0) {
            return Err(HarnessError::new("外部表追加顺序必须从 0 连续排列"));
        }
        let arr: Vec<Value> = ordered.into_values().collect();
        files_out.insert(name, Value::Array(arr));
    }

    let html_keys: HashSet<String> = html_obj.keys().cloned().collect();
    let obj = meta.as_object_mut().unwrap();
    obj.insert("html_dependencies".into(), html_deps);
    obj.insert("files".into(), Value::Object(files_out));
    obj.insert("modes".into(), Value::Object(modes));
    obj.insert("originals".into(), Value::Object(originals));
    if let Some(bindings) = obj.get("bindings").and_then(Value::as_array) {
        let files_keys: HashSet<String> = obj["files"]
            .as_object()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        let kept: Vec<Value> = bindings
            .iter()
            .filter(|b| {
                b.as_str()
                    .is_some_and(|n| !files_keys.contains(n) && !html_keys.contains(n))
            })
            .cloned()
            .collect();
        obj.insert("bindings".into(), Value::Array(kept));
    }
    Ok(())
}

pub fn status(ws: &Workspace, d: &ProjectPaths) -> HarnessResult<Value> {
    let mut meta = models::local_meta(d)?;
    let page = read_json_file(&d.page_path())?;
    let revision = compute_revision(&page, &meta)?;
    let sizes = meta
        .get("dataset_sizes")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let names: Vec<String> = meta
        .get("selected_datasets")
        .or_else(|| meta.get("datasets"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let embedded = included(&meta, &names);
    let sources_map = collect_sources(&mut meta);
    let mut estimate = fs::metadata(d.page_path()).map(|m| m.len()).unwrap_or(0)
        + embedded
            .iter()
            .map(|n| sizes.get(n).and_then(Value::as_u64).unwrap_or(0))
            .sum::<u64>();

    let runtime = ws.root.join("bi-shell");
    for rel in [
        "dist/export/shell.html",
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm",
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js",
        "node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm",
    ] {
        let asset = runtime.join(rel);
        if asset.is_file() {
            estimate += fs::metadata(&asset).map(|m| m.len()).unwrap_or(0);
        }
    }

    let ds_hashes = meta
        .get("dataset_hashes")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut sources_list = Vec::new();
    for (sid, mut entry) in sources_map {
        let obj = entry.as_object_mut().unwrap();
        let path_str = obj
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let p = Path::new(&path_str);
        let connected = !path_str.is_empty() && p.is_file();
        let size_bytes = if connected {
            fs::metadata(p).map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        let tables: Vec<String> = obj
            .get("tables")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.get("table_name").and_then(Value::as_str).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let available = tables.iter().all(|t| ds_hashes.contains_key(t));
        let snapshot_bytes: u64 = tables
            .iter()
            .map(|t| sizes.get(t).and_then(Value::as_u64).unwrap_or(0))
            .sum();
        obj.insert("connected".into(), json!(connected));
        obj.insert("size_bytes".into(), json!(size_bytes));
        obj.insert("available".into(), json!(available));
        obj.insert("snapshot_bytes".into(), json!(snapshot_bytes));
        if obj.get("mode").and_then(Value::as_str) == Some("file") {
            let filename = obj
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            match original_path(d, &meta, &sid, &filename) {
                Ok(orig) if orig.is_file() => {
                    let ob = fs::metadata(&orig).map(|m| m.len()).unwrap_or(0);
                    obj.insert("original_bytes".into(), json!(ob));
                    obj.insert("original_available".into(), json!(true));
                    estimate += ob;
                }
                _ => {
                    obj.insert("original_bytes".into(), json!(0));
                    obj.insert("original_available".into(), json!(false));
                }
            }
        }
        sources_list.push(entry);
    }

    let warning_mb = load_global_settings()
        .get("bihx_warning_mb")
        .and_then(Value::as_i64)
        .unwrap_or(200);

    Ok(json!({
        "sources": sources_list,
        "estimated_bytes": estimate,
        "warning_mb": warning_mb,
        "revision": revision,
        "embedded": embedded,
        "missing": meta.get("missing").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub fn inspect_source(ws: &Workspace, d: &ProjectPaths, raw_path: &str) -> HarnessResult<Value> {
    let resolved = resolve_path(ws, d, raw_path)?;
    let mut result = adapter::inspect_external_file(&resolved)?;
    let mut used: HashSet<String> = if !d.document_id.is_empty() {
        models::local_meta(d)?
            .get("datasets")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.to_ascii_lowercase())
                    .collect()
            })
            .unwrap_or_default()
    } else {
        HashSet::new()
    };
    if let Some(tables) = result.get_mut("tables").and_then(Value::as_array_mut) {
        for tbl in tables {
            let base = tbl
                .get("table_name")
                .and_then(Value::as_str)
                .unwrap_or("tbl")
                .to_string();
            let mut name = base.clone();
            let mut count = 2usize;
            while used.contains(&name.to_ascii_lowercase()) {
                name = format!("{base}_{count}");
                count += 1;
            }
            used.insert(name.to_ascii_lowercase());
            if let Some(obj) = tbl.as_object_mut() {
                obj.insert("table_name".into(), json!(name));
            }
        }
    }
    Ok(result)
}

pub fn add(
    ws: &Workspace,
    d: &ProjectPaths,
    raw_path: &str,
    tables: &[Value],
    revision: Option<&str>,
) -> HarnessResult<Value> {
    let source = resolve_path(ws, d, raw_path)?;
    if tables.is_empty() {
        return Err(HarnessError::new("请选择要引用的表或工作表"));
    }
    let existing: Vec<String> = models::local_meta(d)?
        .get("datasets")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let mut seen: HashSet<String> = existing.iter().map(|s| s.to_ascii_lowercase()).collect();
    let mut specs = Vec::new();
    for t in tables {
        let name = t
            .get("table_name")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("表名不能为空"))?;
        validate_ident(name, "table_name")?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(HarnessError::new("表名重复，请修改看板内的表名"));
        }
        let mut s = Map::new();
        s.insert("source".into(), json!(source.to_string_lossy()));
        s.insert("table_name".into(), json!(name));
        for &f in SPEC_FIELDS {
            if let Some(v) = t.get(f) {
                s.insert(f.into(), v.clone());
            }
        }
        specs.push(Value::Object(s));
    }
    models::mutate(
        ws,
        d,
        models::MutateOpts {
            specs: Some(specs),
            revision: revision.map(String::from),
            ..Default::default()
        },
    )?;
    status(ws, d)
}

fn select_sources(
    sources: &BTreeMap<String, Value>,
    source_ids: Option<&[String]>,
) -> HarnessResult<HashSet<String>> {
    let ids: Vec<String> = match source_ids {
        Some(list) => list.to_vec(),
        None => sources.keys().cloned().collect(),
    };
    if ids.is_empty() || ids.iter().any(|s| !sources.contains_key(s)) {
        return Err(HarnessError::new("请选择当前看板中的数据源"));
    }
    Ok(ids.into_iter().collect())
}

pub fn pack(
    ws: &Workspace,
    d: &ProjectPaths,
    mode: &str,
    source_ids: Option<&[String]>,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    if !MODES.contains(&mode) {
        return Err(HarnessError::new(
            "仅支持 reference、snapshot 或 file 打包方式",
        ));
    }
    if let Some(rev) = revision {
        if documents::info(d)?["revision"].as_str() != Some(rev) {
            return Err(HarnessError::revision_conflict(
                "文档已更新，请重新读取外部数据后重试",
            ));
        }
    }
    let mut meta = models::local_meta(d)?;
    let sources = collect_sources(&mut meta);
    let selected = select_sources(&sources, source_ids)?;
    let missing: HashSet<String> = meta
        .get("missing")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();

    let mut original_ids = HashSet::new();
    for sid in &selected {
        let item = &sources[sid];
        if mode != "reference" {
            let has_missing = item["tables"]
                .as_array()
                .is_some_and(|arr| {
                    arr.iter().any(|t| {
                        t.get("table_name")
                            .and_then(Value::as_str)
                            .is_some_and(|n| missing.contains(n))
                    })
                });
            if has_missing {
                let fname = item.get("filename").and_then(Value::as_str).unwrap_or("");
                return Err(HarnessError::new(format!("请先重新连接 {fname}")));
            }
        }
        if item.get("mode").and_then(Value::as_str) != Some("file") {
            original_ids.insert(sid.clone());
        }
        meta.as_object_mut()
            .unwrap()
            .entry("modes")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap()
            .insert(sid.clone(), json!(mode));
        if mode != "file" {
            if let Some(origs) = meta.get_mut("originals").and_then(Value::as_object_mut) {
                origs.remove(sid);
            }
        }
    }

    if mode == "file" && !original_ids.is_empty() {
        models::mutate(
            ws,
            d,
            models::MutateOpts {
                refresh: true,
                source_ids: Some(original_ids),
                capture_originals: true,
                revision: revision.map(String::from),
                ..Default::default()
            },
        )?;
    } else {
        replace_json(&d.document_dir().join("local.json"), &meta)?;
        clean_cache(d, &meta);
        if let Some(cdb) = changes::open_changes_db(d, true)? {
            let _ = changes::record_event(&cdb, &json!({"kind": "datasets", "names": []}));
        }
    }
    status(ws, d)
}

pub fn refresh(
    ws: &Workspace,
    d: &ProjectPaths,
    source_ids: Option<&[String]>,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    let mut meta = models::local_meta(d)?;
    let sources = collect_sources(&mut meta);
    let ids = select_sources(&sources, source_ids)?;
    models::mutate(
        ws,
        d,
        models::MutateOpts {
            refresh: true,
            source_ids: Some(ids),
            revision: revision.map(String::from),
            ..Default::default()
        },
    )?;
    status(ws, d)
}

pub fn relink(
    ws: &Workspace,
    d: &ProjectPaths,
    source_id: Option<&str>,
    path: Option<&str>,
    directory: Option<&str>,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    let mut meta = models::local_meta(d)?;
    let sources = collect_sources(&mut meta);
    let mut paths: HashMap<String, PathBuf> = HashMap::new();
    if let Some(dir_raw) = directory.filter(|s| !s.is_empty()) {
        let folder = resolve_path(ws, d, dir_raw)?;
        if !folder.is_dir() {
            return Err(HarnessError::new("请选择包含同名文件的目录"));
        }
        for (sid, s) in &sources {
            if let Some(fname) = s.get("filename").and_then(Value::as_str) {
                let candidate = folder.join(fname);
                if candidate.is_file() {
                    let canon = fs::canonicalize(&candidate).unwrap_or(candidate);
                    if canon.parent() != Some(folder.as_path()) {
                        return Err(HarnessError::new("同名文件存在歧义，请逐个重连"));
                    }
                    paths.insert(sid.clone(), canon);
                }
            }
        }
        if paths.is_empty() {
            return Err(HarnessError::new("没有匹配的同名文件"));
        }
    } else {
        let sid = source_id
            .filter(|s| !s.is_empty())
            .ok_or_else(|| HarnessError::new("单文件重连请指定一个 source_id"))?;
        select_sources(&sources, Some(&[sid.to_string()]))?;
        let candidate = resolve_path(ws, d, path.unwrap_or(""))?;
        paths.insert(sid.to_string(), candidate);
    }

    for (sid, candidate) in &paths {
        adapter::check_file(candidate)?;
        let fname = sources[sid]
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("");
        let before = adapter::ext_lower(Path::new(fname));
        let after = adapter::ext_lower(candidate);
        if before != after
            && !(adapter::is_sqlite_ext(&before) && adapter::is_sqlite_ext(&after))
        {
            return Err(HarnessError::new("请选择与原数据源格式相同的文件"));
        }
    }

    let ids: HashSet<String> = paths.keys().cloned().collect();
    models::mutate(
        ws,
        d,
        models::MutateOpts {
            refresh: true,
            source_ids: Some(ids),
            relink: Some(paths),
            revision: revision.map(String::from),
            ..Default::default()
        },
    )?;
    status(ws, d)
}
