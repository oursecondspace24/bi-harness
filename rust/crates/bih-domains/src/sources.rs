//! Explore-stage raw sources manifest, zero-table preview, and BI table materialization.
//! Mirrors `bi_harness.sources.manager`.

use crate::fs::DirectorySandbox;
use bih_core::{
    emit_event, replace_json, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use bih_db::external as adapter;
use bih_db::ingest::{ingest_data, suggest_table_name};
use calamine::{open_workbook_auto, Reader};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub struct SourceManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

impl<'a> SourceManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    fn load_manifest(&self) -> Value {
        let fp = self.project.sources_manifest_path();
        if !fp.is_file() {
            return json!({"sources": []});
        }
        fs::read_to_string(&fp)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({"sources": []}))
    }

    fn save_manifest(&self, data: &Value) -> HarnessResult<()> {
        fs::create_dir_all(self.project.sources_dir())?;
        replace_json(&self.project.sources_manifest_path(), data)
    }

    pub fn list_sources(&self) -> Vec<Value> {
        self.load_manifest()
            .get("sources")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    fn inspect_sheets(path: &Path) -> Vec<String> {
        let ext = adapter::ext_lower(path);
        if matches!(ext.as_str(), ".xlsx" | ".xlsm" | ".xls" | ".xlsb" | ".ods") {
            if let Ok(wb) = open_workbook_auto(path) {
                return wb.sheet_names().to_vec();
            }
        }
        Vec::new()
    }

    pub fn add_uploaded_file(
        &self,
        filename: &str,
        data_bytes: &[u8],
        description: &str,
    ) -> HarnessResult<Value> {
        fs::create_dir_all(self.project.sources_dir())?;
        let safe_name = Path::new(filename)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("upload.csv");
        let sid = format!("src_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let stored_name = format!("{sid}_{safe_name}");
        let dest = self.project.sources_dir().join(&stored_name);
        fs::write(&dest, data_bytes)?;
        let sheets = Self::inspect_sheets(&dest);
        let entry = json!({
            "source_id": sid,
            "filename": safe_name,
            "stored_name": stored_name,
            "path": dest.to_string_lossy(),
            "size_bytes": data_bytes.len(),
            "ext": adapter::ext_lower(&dest),
            "sheets": sheets,
            "description": description,
            "created_at": utc_now_iso(),
            "materialized_tables": [],
        });
        let mut manifest = self.load_manifest();
        manifest["sources"].as_array_mut().unwrap().push(entry.clone());
        self.save_manifest(&manifest)?;
        emit_event(
            self.workspace,
            "sources_changed",
            json!({"project_id": self.project.project_id, "source_id": sid}),
        );
        Ok(entry)
    }

    pub fn register_local_path(
        &self,
        path: &Path,
        copy: bool,
        description: &str,
    ) -> HarnessResult<Value> {
        adapter::check_file(path)?;
        if copy {
            let bytes = fs::read(path)?;
            let fname = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("source.csv");
            return self.add_uploaded_file(fname, &bytes, description);
        }
        let canon = fs::canonicalize(path)?;
        let fname = canon
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("source.csv");
        let sid = format!("src_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let sheets = Self::inspect_sheets(&canon);
        let size_bytes = fs::metadata(&canon).map(|m| m.len()).unwrap_or(0);
        let entry = json!({
            "source_id": sid,
            "filename": fname,
            "path": canon.to_string_lossy(),
            "size_bytes": size_bytes,
            "ext": adapter::ext_lower(&canon),
            "sheets": sheets,
            "description": description,
            "created_at": utc_now_iso(),
            "materialized_tables": [],
        });
        let mut manifest = self.load_manifest();
        manifest["sources"].as_array_mut().unwrap().push(entry.clone());
        self.save_manifest(&manifest)?;
        emit_event(
            self.workspace,
            "sources_changed",
            json!({"project_id": self.project.project_id, "source_id": sid}),
        );
        Ok(entry)
    }

    pub fn resolve_source_file(&self, src: &Value) -> HarnessResult<PathBuf> {
        if let Some(stored) = src.get("stored_name").and_then(Value::as_str) {
            let p = self.project.sources_dir().join(stored);
            if p.is_file() {
                return Ok(p);
            }
        }
        if let Some(p_str) = src.get("path").and_then(Value::as_str) {
            let p = PathBuf::from(p_str);
            if p.is_file() {
                return Ok(p);
            }
        }
        Err(HarnessError::not_found("找不到对应数据源文件"))
    }

    pub fn preview_source(
        &self,
        source_id: &str,
        sheet: Option<&str>,
        limit: usize,
        _offset: usize,
    ) -> HarnessResult<Value> {
        let src = self
            .list_sources()
            .into_iter()
            .find(|s| s.get("source_id").and_then(Value::as_str) == Some(source_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知数据源: {source_id}")))?;
        let file = self.resolve_source_file(&src)?;
        let sb = DirectorySandbox::new(self.workspace, self.project.clone());
        // Direct preview via path if inside sandbox, else temporary direct preview
        if let Ok(mut res) = sb.preview_data_file(&file.to_string_lossy(), sheet, limit) {
            if let Some(obj) = res.as_object_mut() {
                obj.insert("source_id".into(), json!(source_id));
            }
            return Ok(res);
        }
        // Fallback for uploaded sources inside .bih/documents/<id>/sources/
        let ext = adapter::ext_lower(&file);
        if matches!(ext.as_str(), ".csv" | ".tsv" | ".parquet" | ".json" | ".jsonl" | ".ndjson") {
            let con = duckdb::Connection::open_in_memory()
                .map_err(|e| HarnessError::new(e.to_string()))?;
            let esc = file.to_string_lossy().replace('\'', "''");
            let reader = match ext.as_str() {
                ".csv" | ".tsv" => format!("read_csv_auto('{esc}')"),
                ".parquet" => format!("read_parquet('{esc}')"),
                _ => format!("read_json_auto('{esc}')"),
            };
            let qr = bih_db::conn::query_json(
                &con,
                &format!("SELECT * FROM {reader} LIMIT {}", limit.clamp(1, 500)),
                limit.clamp(1, 500),
            )?;
            return Ok(json!({
                "source_id": source_id,
                "filename": src.get("filename"),
                "columns": qr.columns,
                "rows": qr.rows,
                "row_count": qr.row_count,
            }));
        }
        Err(HarnessError::new("暂不支持预览该数据源"))
    }

    pub fn materialize_sources(&self, specs: &[Value]) -> HarnessResult<Value> {
        if specs.is_empty() {
            return Ok(json!({"materialized": []}));
        }
        let sources = self.list_sources();
        if !self.project.document_id.is_empty() {
            let mut tasks = Vec::new();
            for spec in specs {
                let sid = spec.get("source_id").and_then(Value::as_str).unwrap_or("");
                let src = sources
                    .iter()
                    .find(|s| s.get("source_id").and_then(Value::as_str) == Some(sid))
                    .ok_or_else(|| HarnessError::new("当前看板不存在该数据源"))?;
                let file = self.resolve_source_file(src)?;
                let sheet = spec.get("sheet").and_then(Value::as_str);
                let fname = src.get("filename").and_then(Value::as_str).unwrap_or("tbl");
                let name = spec
                    .get("table_name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| suggest_table_name(fname, sheet));
                let mut t = spec.as_object().cloned().unwrap_or_default();
                t.insert("table_name".into(), json!(name));
                t.insert("source".into(), json!(file.to_string_lossy()));
                t.insert("sheet_name".into(), json!(sheet));
                t.insert("filename".into(), json!(fname));
                tasks.push(Value::Object(t));
            }
            return bih_page::models::mutate(
                self.workspace,
                &self.project,
                bih_page::models::MutateOpts {
                    specs: Some(tasks),
                    ..Default::default()
                },
            );
        }

        let mut materialized = Vec::new();
        for spec in specs {
            let sid = spec.get("source_id").and_then(Value::as_str).unwrap_or("");
            let src = sources
                .iter()
                .find(|s| s.get("source_id").and_then(Value::as_str) == Some(sid))
                .ok_or_else(|| HarnessError::not_found(format!("未知数据源: {sid}")))?;
            let file = self.resolve_source_file(src)?;
            let sheet = spec.get("sheet").and_then(Value::as_str);
            let fname = src.get("filename").and_then(Value::as_str).unwrap_or("tbl");
            let name = spec
                .get("table_name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| suggest_table_name(fname, sheet));
            let res = ingest_data(&self.project, &file, &name, sheet)?;
            materialized.push(json!({
                "source_id": sid,
                "table_name": name,
                "sheet": sheet,
                "row_count": res["row_count"],
            }));
        }
        emit_event(
            self.workspace,
            "relations_changed",
            json!({"project_id": self.project.project_id}),
        );
        Ok(json!({"status": "ok", "materialized": materialized}))
    }
}
