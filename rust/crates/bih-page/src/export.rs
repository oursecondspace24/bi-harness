//! Offline standalone HTML export (`snapshot` & `wasm` modes) mirroring `bi_harness.export.exporter`.

use crate::compiler::execute_widget_query;
use crate::macros::{resolve_filter_defaults, resolve_project_data_date};
use crate::sections::adapt_section_cards;
use base64::Engine as _;
use bih_core::{replace_text, HarnessError, HarnessResult, ProjectPaths, Workspace};
use bih_db::conn::{get_relation_schema, open_project_db, quote_ident, validate_ident};
use duckdb::Connection;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

pub fn export_page(
    ws: &Workspace,
    project: &ProjectPaths,
    mode: &str,
    output_path: Option<PathBuf>,
) -> HarnessResult<Value> {
    if !matches!(mode, "snapshot" | "wasm") {
        return Err(HarnessError::new(format!("不支持的导出模式: {mode}")));
    }
    let shell_path = ws.root.join("bi-shell/dist/export/shell.html");
    let shell_html = fs::read_to_string(&shell_path)
        .map_err(|_| HarnessError::new("缺少导出运行时 bi-shell/dist/export/shell.html"))?;

    let raw_page: Value = serde_json::from_str(&fs::read_to_string(project.page_path())?)?;
    let mut page = adapt_section_cards(&raw_page)?;
    let dd = resolve_project_data_date(Some(project), Some(&page));
    if let Some(pobj) = page.as_object_mut() {
        pobj.insert("data_date".into(), json!(dd));
    }

    let mut default_filters = Map::new();
    if let Some(gfs) = page.get("global_filters").and_then(Value::as_array) {
        for gf in gfs {
            if let (Some(fid), Some(def)) = (gf.get("id").and_then(Value::as_str), gf.get("default"))
            {
                if !def.is_null() {
                    default_filters.insert(fid.to_string(), def.clone());
                }
            }
        }
    }
    let resolved_defaults = resolve_filter_defaults(&default_filters, Some(&dd));

    let con = open_project_db(project, true)?;
    let mut snapshots = Map::new();
    let mut used_views = HashSet::new();

    if let Some(widgets) = page.get("widgets").and_then(Value::as_array) {
        for w in widgets {
            let wid = w["id"].as_str().unwrap_or("").to_string();
            if let Some(q) = w.get("query").filter(|v| v.is_object()) {
                if let Some(v) = q.get("view").and_then(Value::as_str) {
                    used_views.insert(v.to_string());
                }
                if let Some(extras) = q.get("extra_views").and_then(Value::as_array) {
                    for e in extras {
                        if let Some(s) = e.as_str() {
                            used_views.insert(s.to_string());
                        }
                    }
                }
                let mut res = execute_widget_query(&con, q, Some(&resolved_defaults), Some(&dd))?;
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("widget_id".into(), json!(wid));
                }
                snapshots.insert(wid, res);
            } else {
                snapshots.insert(wid.clone(), json!({"widget_id": wid, "kind": "static"}));
            }
        }
    }

    let mut payload = json!({
        "page": page,
        "mode": mode,
        "default_filters": resolved_defaults,
        "snapshots": snapshots,
    });

    if mode == "wasm" && !used_views.is_empty() && project.duckdb_path().is_file() {
        let tmp = tempfile::tempdir()?;
        let writer = Connection::open_in_memory()
            .map_err(|e| HarnessError::new(format!("创建 DuckDB 导出连接失败: {e}")))?;
        let db_esc = project.duckdb_path().to_string_lossy().replace('\'', "''");
        writer
            .execute(&format!("ATTACH '{db_esc}' AS snapshot (READ_ONLY)"), [])
            .map_err(|e| HarnessError::new(e.to_string()))?;
        let mut wasm_parquets = Map::new();
        for v in used_views {
            validate_ident(&v, "view")?;
            let pq = tmp.path().join(format!("{v}.parquet"));
            let pq_esc = pq.to_string_lossy().replace('\'', "''");
            writer
                .execute(
                    &format!(
                        "COPY (SELECT * FROM snapshot.main.{}) TO '{pq_esc}' (FORMAT PARQUET, COMPRESSION ZSTD)",
                        quote_ident(&v)
                    ),
                    [],
                )
                .map_err(|e| HarnessError::new(format!("导出 WASM 数据集 '{v}' 失败: {e}")))?;
            let cols: Vec<String> = get_relation_schema(&con, &v)?
                .into_iter()
                .map(|c| c.name)
                .collect();
            let b64 = base64::engine::general_purpose::STANDARD.encode(fs::read(&pq)?);
            wasm_parquets.insert(v, json!({"columns": cols, "parquet_b64": b64}));
        }
        payload["wasm_parquets"] = Value::Object(wasm_parquets);
    }

    let serialized = serde_json::to_string(&payload)?.replace('<', "\\u003c");
    let inject = format!("<script>window.__BI_HARNESS_EXPORT__={serialized};</script>");
    let out_html = if let Some(idx) = shell_html.find("<script") {
        format!("{}{inject}{}", &shell_html[..idx], &shell_html[idx..])
    } else {
        format!("{inject}{shell_html}")
    };

    let out_file = match output_path {
        Some(p) => p,
        None => {
            fs::create_dir_all(project.exports_dir())?;
            project
                .exports_dir()
                .join(format!("{}_{mode}.html", project.project_id))
        }
    };
    replace_text(&out_file, &out_html)?;

    Ok(json!({
        "status": "ok",
        "mode": mode,
        "output_path": out_file.to_string_lossy(),
        "bytes": out_html.len(),
    }))
}
