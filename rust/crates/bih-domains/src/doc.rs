//! Structured dataset documentation (`data-doc`) CRUD and standalone sanitized HTML renderer.
//! Mirrors `bi_harness.doc.{manager, renderer}`.

use bih_core::{
    emit_event, replace_json, replace_text, utc_now_iso, HarnessError, HarnessResult, ProjectPaths,
    Workspace,
};
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

fn doc_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$").unwrap())
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub struct DataDocManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

impl<'a> DataDocManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    fn validate_doc_id(doc_id: &str) -> HarnessResult<String> {
        let trimmed = doc_id.trim();
        if !doc_id_re().is_match(trimmed) {
            return Err(HarnessError::new(format!("Invalid doc_id '{doc_id}'.")));
        }
        Ok(trimmed.to_string())
    }

    pub fn list_docs(&self) -> Vec<Value> {
        let dir = self.project.docs_dir();
        if !dir.is_dir() {
            return Vec::new();
        }
        let mut files: Vec<PathBuf> = fs::read_dir(&dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        files.sort();
        let mut out = Vec::new();
        for fp in files {
            let Ok(raw) = fs::read_to_string(&fp) else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let did = v
                .get("doc_id")
                .and_then(Value::as_str)
                .map(String::from)
                .or_else(|| fp.file_stem().and_then(|s| s.to_str()).map(String::from))
                .unwrap_or_default();
            out.push(json!({
                "doc_id": did,
                "title": v.get("title").and_then(Value::as_str).unwrap_or(&did),
                "subtitle": v.get("subtitle").and_then(Value::as_str).unwrap_or(""),
                "updated_at": v.get("updated_at").cloned().unwrap_or(Value::Null),
            }));
        }
        out
    }

    pub fn inspect_doc(&self, doc_id: &str) -> HarnessResult<Value> {
        let id = Self::validate_doc_id(doc_id)?;
        let fp = self.project.docs_dir().join(format!("{id}.json"));
        if !fp.is_file() {
            return Err(HarnessError::not_found(format!(
                "Data doc '{id}' not found."
            )));
        }
        let raw = fs::read_to_string(&fp)?;
        Ok(serde_json::from_str(&raw)?)
    }

    pub fn upsert_doc(&self, payload: &Value, doc_id: Option<&str>) -> HarnessResult<Value> {
        let Some(mut obj) = payload.as_object().cloned() else {
            return Err(HarnessError::new("DataDoc payload must be a JSON object."));
        };
        let raw_id = doc_id
            .or_else(|| obj.get("doc_id").and_then(Value::as_str))
            .unwrap_or("");
        let id = Self::validate_doc_id(raw_id)?;
        obj.insert("doc_id".into(), json!(id));
        obj.insert("updated_at".into(), json!(utc_now_iso()));
        fs::create_dir_all(self.project.docs_dir())?;
        let val = Value::Object(obj);
        let fp = self.project.docs_dir().join(format!("{id}.json"));
        replace_json(&fp, &val)?;
        emit_event(
            self.workspace,
            "docs_changed",
            json!({"project_id": self.project.project_id, "doc_id": id}),
        );
        Ok(json!({"status": "ok", "doc_id": id, "doc": val}))
    }

    pub fn delete_doc(&self, doc_id: &str) -> HarnessResult<Value> {
        let id = Self::validate_doc_id(doc_id)?;
        let fp = self.project.docs_dir().join(format!("{id}.json"));
        if !fp.is_file() {
            return Err(HarnessError::not_found(format!(
                "Data doc '{id}' not found."
            )));
        }
        fs::remove_file(&fp)?;
        emit_event(
            self.workspace,
            "docs_changed",
            json!({"project_id": self.project.project_id, "deleted": id}),
        );
        Ok(json!({"status": "ok", "deleted": id}))
    }

    pub fn render_html(&self, doc_id: &str) -> HarnessResult<(Value, String)> {
        let doc = self.inspect_doc(doc_id)?;
        let title = html_escape(doc.get("title").and_then(Value::as_str).unwrap_or(doc_id));
        let subtitle = html_escape(doc.get("subtitle").and_then(Value::as_str).unwrap_or(""));
        let pretty_json = html_escape(&serde_json::to_string_pretty(&doc)?);
        let html = format!(
            "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">\
             <title>{title}</title>\
             <style>body{{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:980px;margin:32px auto;padding:0 24px;color:#0f172a;background:#f8fafc}}\
             .card{{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;margin-bottom:16px}}\
             pre{{background:#0f172a;color:#e2e8f0;padding:16px;border-radius:8px;overflow:auto;font-size:12px}}</style>\
             </head><body><div class=\"card\"><h1>{title}</h1><p>{subtitle}</p></div>\
             <div class=\"card\"><pre>{pretty_json}</pre></div></body></html>"
        );
        Ok((doc, html))
    }

    pub fn export_doc(&self, doc_id: &str, output_path: Option<&Path>) -> HarnessResult<Value> {
        let id = Self::validate_doc_id(doc_id)?;
        let (_, html) = self.render_html(&id)?;
        let out = match output_path {
            Some(p) => p.to_path_buf(),
            None => {
                fs::create_dir_all(self.project.exports_dir())?;
                self.project.exports_dir().join(format!("doc_{id}.html"))
            }
        };
        replace_text(&out, &html)?;
        Ok(json!({
            "status": "ok",
            "doc_id": id,
            "path": out.to_string_lossy(),
            "bytes": html.len(),
        }))
    }

    pub fn export_all_docs(&self, output_dir: Option<&Path>) -> HarnessResult<Value> {
        let docs = self.list_docs();
        let dir = output_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.project.exports_dir());
        fs::create_dir_all(&dir)?;
        let mut exported = Vec::new();
        for d in docs {
            if let Some(id) = d.get("doc_id").and_then(Value::as_str) {
                let out = dir.join(format!("doc_{id}.html"));
                exported.push(self.export_doc(id, Some(&out))?);
            }
        }
        Ok(json!({"status": "ok", "count": exported.len(), "exported": exported}))
    }
}
