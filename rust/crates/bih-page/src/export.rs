//! Offline standalone HTML export (`snapshot` & `wasm` modes) mirroring `bi_harness.export.exporter`.

mod data;
#[cfg(test)]
mod regression;

use crate::macros::{resolve_filter_defaults, resolve_project_data_date};
use crate::{external, CatalogManager, PageManager};
use base64::Engine as _;
use bih_core::storage::replace_with;
use bih_core::{utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace};
use bih_db::conn::{get_relation_schema, open_project_db, quote_ident};
use duckdb::Connection;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{self, BufWriter, Seek, Write};
use std::path::PathBuf;

#[derive(serde::Deserialize)]
#[serde(default)]
pub struct ExportOptions {
    pub mode: String,
    pub wasm_runtime: String,
    pub with_lineage: bool,
    pub active_global_filters: Option<Map<String, Value>>,
    pub allow_pii: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            mode: "snapshot".into(),
            wasm_runtime: "inline".into(),
            with_lineage: false,
            active_global_filters: None,
            allow_pii: false,
        }
    }
}

const MAX_PARQUET_BYTES: u64 = 25 * 1024 * 1024;

pub fn export_page(
    ws: &Workspace,
    project: &ProjectPaths,
    mode: &str,
    output_path: Option<PathBuf>,
) -> HarnessResult<Value> {
    export_with_runtime(ws, project, mode, output_path, "inline")
}

pub fn export_with_runtime(
    ws: &Workspace,
    project: &ProjectPaths,
    mode: &str,
    output_path: Option<PathBuf>,
    runtime: &str,
) -> HarnessResult<Value> {
    export_with_options(
        ws,
        project,
        output_path,
        &ExportOptions {
            mode: mode.into(),
            wasm_runtime: runtime.into(),
            ..Default::default()
        },
    )
}

pub fn export_with_options(
    ws: &Workspace,
    project: &ProjectPaths,
    output_path: Option<PathBuf>,
    options: &ExportOptions,
) -> HarnessResult<Value> {
    let mode = options.mode.as_str();
    let runtime = options.wasm_runtime.as_str();
    if !matches!(runtime, "inline" | "cdn") {
        return Err(HarnessError::new("WASM 运行时应为 inline 或 cdn"));
    }
    if !matches!(mode, "snapshot" | "wasm") {
        return Err(HarnessError::new(format!("不支持的导出模式: {mode}")));
    }
    let shell_path = ws.root.join("bi-shell/dist/export/shell.html");
    let shell_html = fs::read_to_string(&shell_path)
        .map_err(|_| HarnessError::new("缺少导出运行时 bi-shell/dist/export/shell.html"))?;

    let pm = PageManager::new(ws, project.clone());
    let mut page = pm.load_page()?;
    let dd = resolve_project_data_date(Some(project), Some(&page));
    if let Some(pobj) = page.as_object_mut() {
        pobj.insert("data_date".into(), json!(dd));
    }

    let mut default_filters = Map::new();
    if let Some(gfs) = page.get("global_filters").and_then(Value::as_array) {
        for gf in gfs {
            if let (Some(fid), Some(def)) =
                (gf.get("id").and_then(Value::as_str), gf.get("default"))
            {
                if !def.is_null() {
                    default_filters.insert(fid.to_string(), def.clone());
                }
            }
        }
    }
    // An explicitly empty filter selection clears the page defaults.
    let active = options
        .active_global_filters
        .as_ref()
        .unwrap_or(&default_filters);
    let resolved_defaults = resolve_filter_defaults(active, Some(&dd));
    let ids = data::filter_ids(&page);
    let omitted = data::omitted(project)?;
    let con = open_project_db(project, true)?;
    let mut snapshots = Map::new();
    let mut plan = data::Columns::new();
    let widgets = page["widgets"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    for w in widgets {
        let id = w["id"].as_str().unwrap_or("");
        if let Some(blocked) = external::missing_result(w, &omitted) {
            snapshots.insert(id.into(), blocked);
        } else {
            data::collect(&con, &mut plan, w, &ids, &resolved_defaults, &dd)?;
        }
    }
    if plan
        .keys()
        .any(|v| omitted.iter().any(|n| n.eq_ignore_ascii_case(v)))
    {
        return Err(HarnessError::new(
            "导出查询包含仅引用的数据集，请检查看板的视图依赖。",
        ));
    }
    let warnings = data::pii_warnings(&con, &plan)?;
    if !warnings.is_empty() && !options.allow_pii {
        let mut details = Map::new();
        details.insert("pii_findings".into(), Value::Array(warnings));
        return Err(HarnessError::pii_blocked(
            "检测到可能包含敏感信息的列，请脱敏或确认后再导出。",
        )
        .with_details(details));
    }
    for w in widgets {
        let id = w["id"].as_str().unwrap_or("");
        if !snapshots.contains_key(id) {
            snapshots.insert(
                id.into(),
                pm.query_widget_data(
                    id,
                    Some(&resolved_defaults),
                    Some(&con),
                    Some(w),
                    Some(&page),
                )?,
            );
        }
    }
    let catalog = CatalogManager::new(ws, Some(project)).list_all();
    let theme = catalog["custom_themes"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|theme| theme["id"] == page["theme"]);
    let mut components = Map::new();
    for c in catalog["components"].as_array().into_iter().flatten() {
        if let Some(id) = c["id"].as_str() {
            if widgets
                .iter()
                .any(|w| w["type"] == "custom_component" && w["component_id"] == id)
            {
                components.insert(id.into(), c.clone());
            }
        }
    }
    let mut payload = Value::Object(Map::from_iter([
        ("schema_version".into(), json!(1)),
        ("exported_at".into(), json!(utc_now_iso())),
        ("project_id".into(), json!(project.project_id)),
        ("pii_warnings".into(), json!(warnings)),
        ("page".into(), page),
        ("mode".into(), json!(mode)),
        ("default_filters".into(), Value::Object(resolved_defaults)),
        ("snapshots".into(), Value::Object(snapshots)),
        ("omitted_datasets".into(), json!(omitted)),
        ("custom_theme".into(), json!(theme)),
        ("custom_components".into(), Value::Object(components)),
    ]));
    if options.with_lineage && project.lineage_path().is_file() {
        payload["lineage"] = serde_json::from_slice(&fs::read(project.lineage_path())?)?;
    }
    if payload["page"]["metric_tree"].is_object() {
        payload["metric_tree"] = payload["page"]["metric_tree"].clone();
    } else if project.document_id.is_empty() && project.metric_tree_path().is_file() {
        payload["metric_tree"] = serde_json::from_slice(&fs::read(project.metric_tree_path())?)?;
    }
    let mut parquet_bytes = 0;
    if mode == "wasm" && !plan.is_empty() && project.duckdb_path().is_file() {
        let tmp = tempfile::tempdir()?;
        let writer = Connection::open_in_memory()
            .map_err(|e| HarnessError::new(format!("创建 DuckDB 导出连接失败: {e}")))?;
        let db_esc = project.duckdb_path().to_string_lossy().replace('\'', "''");
        writer
            .execute(&format!("ATTACH '{db_esc}' AS snapshot (READ_ONLY)"), [])
            .map_err(|e| HarnessError::new(e.to_string()))?;
        let mut wasm_parquets = Map::new();
        for (v, cols) in &plan {
            // COUNT(*) only needs cardinality, never an arbitrary column from the user's data.
            let projection = if cols.is_empty() {
                "1 AS __bih_row".to_owned()
            } else {
                cols.iter()
                    .map(|c| quote_ident(c))
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let pq = tmp.path().join(format!("{v}.parquet"));
            let pq_esc = pq.to_string_lossy().replace('\'', "''");
            let count = writer
                .execute(
                    &format!(
                        "COPY (SELECT {projection} FROM snapshot.main.{}) TO '{pq_esc}' (FORMAT PARQUET, COMPRESSION ZSTD)",
                        quote_ident(v)
                    ),
                    [],
                )
                .map_err(|e| HarnessError::new(format!("导出 WASM 数据集 '{v}' 失败: {e}")))?;
            let size = fs::metadata(&pq)?.len();
            parquet_bytes += size;
            if parquet_bytes > MAX_PARQUET_BYTES {
                return Err(
                    HarnessError::new("离线数据超过 25 MB，请先聚合数据或改用静态快照。")
                        .with_code("SIZE_CIRCUIT_BREAKER")
                        .with_status(413),
                );
            }
            let schema: Vec<_> = get_relation_schema(&con, v)?
                .into_iter()
                .filter(|c| cols.contains(&c.name))
                .collect();
            let b64 = base64::engine::general_purpose::STANDARD.encode(fs::read(&pq)?);
            wasm_parquets.insert(
                v.clone(),
                Value::Object(Map::from_iter([
                    ("columns".into(), json!(cols)),
                    ("schema".into(), json!(schema)),
                    ("row_count".into(), json!(count)),
                    ("bytes".into(), json!(size)),
                    ("parquet_b64".into(), Value::String(b64)),
                ])),
            );
        }
        payload["wasm_parquets"] = Value::Object(wasm_parquets);
    }

    if mode == "wasm" {
        payload["wasm_runtime"] = json!(runtime);
        if runtime == "inline" && payload["wasm_parquets"].is_object() {
            let assets = ws.root.join("bi-shell/dist/export");
            let asset = |path: &str| -> HarnessResult<Value> {
                let bytes = fs::read(assets.join(path)).map_err(|err| {
                    HarnessError::new(format!("读取内嵌运行时 {path} 失败，请在 bi-shell 执行 npm run build:export ({err})"))
                })?;
                Ok(Value::String(
                    base64::engine::general_purpose::STANDARD.encode(bytes),
                ))
            };
            payload["wasm_assets"] = Value::Object(Map::from_iter([
                ("wasm_gzip_b64".into(), asset("duckdb.wasm.gz")?),
                ("worker_gzip_b64".into(), asset("duckdb.worker.js.gz")?),
                ("parquet_gzip_b64".into(), asset("parquet.wasm.gz")?),
            ]));
        }
    }

    let out_file = match output_path {
        Some(p) => p,
        None => {
            fs::create_dir_all(project.exports_dir())?;
            project
                .exports_dir()
                .join(format!("{}_{mode}.html", project.project_id))
        }
    };
    let bytes = replace_with(&out_file, |file| {
        let mut out = BufWriter::new(file);
        render_html(&mut out, &shell_html, &payload)?;
        out.flush()?;
        Ok(out.stream_position()?)
    })?;

    Ok(json!({
        "status": "ok",
        "mode": mode,
        "output_path": out_file.to_string_lossy(),
        "bytes": bytes,
        "file_size_bytes": bytes,
        "file_size_mb": (bytes as f64 * 100.0 / 1048576.0).round() / 100.0,
        "pruned_views": plan,
        "omitted_datasets": omitted,
        "pii_warnings": warnings,
        "with_lineage": options.with_lineage,
        "wasm_runtime": if mode == "wasm" { Some(runtime) } else { None },
        "total_parquet_bytes": parquet_bytes,
    }))
}

// Escape HTML in both keys and values without allocating a second copy of the report.
struct HtmlFormatter;

impl serde_json::ser::Formatter for HtmlFormatter {
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        mut fragment: &str,
    ) -> io::Result<()> {
        while let Some((head, tail)) = fragment.split_once('<') {
            writer.write_all(head.as_bytes())?;
            writer.write_all(b"\\u003c")?;
            fragment = tail;
        }
        writer.write_all(fragment.as_bytes())
    }
}

fn render_html(mut out: impl Write, shell: &str, payload: &Value) -> HarnessResult<()> {
    const SLOT: &str = "/*__BI_HARNESS_PAYLOAD__*/null";
    let mut parts = shell.split(SLOT);
    let (Some(head), Some(tail), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(HarnessError::new("导出模板占位符异常，请重新构建前端"));
    };
    out.write_all(head.as_bytes())?;
    payload.serialize(&mut serde_json::Serializer::with_formatter(
        &mut out,
        HtmlFormatter,
    ))?;
    out.write_all(tail.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_replaces_the_single_initializer() {
        let template = include_str!("../../../../bi-shell/export.html");
        for mode in ["snapshot", "wasm"] {
            let payload = json!({"mode":mode,"title<":"</script><中文>","n":42});
            let mut buf = Vec::new();
            render_html(&mut buf, template, &payload).unwrap();
            let html = String::from_utf8(buf).unwrap();
            let data = html
                .split_once("window.__BI_HARNESS_EXPORT__ = ")
                .unwrap()
                .1;
            let data = data.split_once(';').unwrap().0;
            assert!(!data.contains('<'));
            assert_eq!(serde_json::from_str::<Value>(data).unwrap(), payload);
        }
        assert!(render_html(io::sink(), "", &Value::Null).is_err());
        assert!(render_html(io::sink(), &template.repeat(2), &Value::Null).is_err());
    }
}
