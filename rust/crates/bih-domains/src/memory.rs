//! Tier-2 Project Memory (`MEMORY.md`, structured caliber ledger `calibers.json`, `notes/`)
//! and cross-project workspace memory search.
//! Mirrors `bi_harness.memory.manager`.

use bih_core::{
    emit_event, get_effective_global_shared_dir, replace_json, replace_text, utc_now_iso,
    HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

pub struct ProjectMemoryManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

impl<'a> ProjectMemoryManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    fn ensure_dirs(&self) -> HarnessResult<()> {
        fs::create_dir_all(self.project.memory_dir())?;
        fs::create_dir_all(self.project.memory_notes_dir())?;
        Ok(())
    }

    fn load_calibers(&self) -> Vec<Value> {
        let fp = self.project.calibers_path();
        if !fp.is_file() {
            return Vec::new();
        }
        fs::read_to_string(&fp)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("calibers").and_then(Value::as_array).cloned())
            .unwrap_or_default()
    }

    fn load_manual_notes(&self) -> String {
        let fp = self.project.memory_dir().join("manual_notes.md");
        fs::read_to_string(&fp).unwrap_or_default()
    }

    fn load_notes(&self) -> Vec<Value> {
        let dir = self.project.memory_notes_dir();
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
        for f in files {
            if let Ok(raw) = fs::read_to_string(&f) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    out.push(v);
                }
            }
        }
        out
    }

    pub fn refresh_memory_md(&self) -> HarnessResult<String> {
        self.ensure_dirs()?;
        let calibers = self.load_calibers();
        let manual = self.load_manual_notes();
        let notes = self.load_notes();

        let mut md = format!(
            "# Project Memory — {}\n\n- **Project ID**: `{}`\n- **Updated**: {}\n\n",
            self.project.project_id,
            self.project.project_id,
            utc_now_iso()
        );
        if !manual.trim().is_empty() {
            md.push_str("## 手工备忘\n\n");
            md.push_str(manual.trim());
            md.push_str("\n\n");
        }
        if !calibers.is_empty() {
            md.push_str("## 指标口径台账\n\n");
            for c in &calibers {
                let metric = c.get("metric").and_then(Value::as_str).unwrap_or("");
                let status = c.get("status").and_then(Value::as_str).unwrap_or("draft");
                let formula = c
                    .get("confirmed_formula")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                md.push_str(&format!("- **{metric}** (`{status}`): {formula}\n"));
            }
            md.push('\n');
        }
        if !notes.is_empty() {
            md.push_str("## 归档笔记\n\n");
            for n in &notes {
                let title = n.get("title").and_then(Value::as_str).unwrap_or("");
                let content = n.get("content").and_then(Value::as_str).unwrap_or("");
                md.push_str(&format!("### {title}\n\n{content}\n\n"));
            }
        }
        replace_text(&self.project.memory_md_path(), &md)?;
        Ok(md)
    }

    pub fn read_memory(&self) -> Value {
        let md = fs::read_to_string(self.project.memory_md_path()).unwrap_or_default();
        json!({
            "memory_md": md,
            "manual_notes": self.load_manual_notes(),
            "calibers": self.load_calibers(),
            "notes": self.load_notes(),
        })
    }

    pub fn update_manual_notes(&self, manual_notes: &str) -> HarnessResult<Value> {
        self.ensure_dirs()?;
        replace_text(
            &self.project.memory_dir().join("manual_notes.md"),
            manual_notes,
        )?;
        let md = self.refresh_memory_md()?;
        emit_event(
            self.workspace,
            "memory_updated",
            json!({"project_id": self.project.project_id}),
        );
        Ok(json!({"status": "ok", "memory_md": md, "manual_notes": manual_notes}))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_caliber(
        &self,
        metric: &str,
        confirmed_formula: &str,
        candidates: Option<Vec<Value>>,
        diff_summary: &str,
        status: &str,
        source_ref: &str,
        caliber_id: Option<&str>,
    ) -> HarnessResult<Value> {
        self.ensure_dirs()?;
        let mut calibers = self.load_calibers();
        let now = utc_now_iso();
        let cid = caliber_id
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                calibers
                    .iter()
                    .find(|c| {
                        c.get("metric")
                            .and_then(Value::as_str)
                            .is_some_and(|m| m.eq_ignore_ascii_case(metric))
                    })
                    .and_then(|c| c.get("caliber_id").and_then(Value::as_str).map(String::from))
            })
            .unwrap_or_else(|| format!("cal_{}", &Uuid::new_v4().simple().to_string()[..10]));

        let entry = json!({
            "caliber_id": cid,
            "metric": metric,
            "confirmed_formula": confirmed_formula,
            "candidates": candidates.unwrap_or_default(),
            "diff_summary": diff_summary,
            "status": status,
            "source_ref": source_ref,
            "updated_at": now,
        });
        if let Some(pos) = calibers
            .iter()
            .position(|c| c.get("caliber_id").and_then(Value::as_str) == Some(cid.as_str()))
        {
            calibers[pos] = entry.clone();
        } else {
            calibers.push(entry.clone());
        }
        replace_json(
            &self.project.calibers_path(),
            &json!({"updated_at": now, "calibers": calibers}),
        )?;
        self.refresh_memory_md()?;
        emit_event(
            self.workspace,
            "memory_updated",
            json!({"project_id": self.project.project_id, "caliber_id": cid}),
        );
        Ok(entry)
    }

    pub fn promote_caliber_to_shared(&self, caliber_id: &str) -> HarnessResult<Value> {
        let calibers = self.load_calibers();
        let cal = calibers
            .iter()
            .find(|c| c.get("caliber_id").and_then(Value::as_str) == Some(caliber_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知口径 ID: {caliber_id}")))?;
        let metric = cal.get("metric").and_then(Value::as_str).unwrap_or("");
        let formula = cal
            .get("confirmed_formula")
            .and_then(Value::as_str)
            .unwrap_or("");
        let diff = cal.get("diff_summary").and_then(Value::as_str).unwrap_or("");
        let content = format!("指标：{metric}\n确认公式：{formula}\n差异说明：{diff}");
        crate::context::ContextManager::new(self.workspace).propose(
            "glossary",
            metric,
            &content,
            Some(&self.project.project_id),
        )
    }

    pub fn add_note(
        &self,
        title: &str,
        content: &str,
        tags: Option<Vec<String>>,
        source_ref: &str,
    ) -> HarnessResult<Value> {
        self.ensure_dirs()?;
        let nid = format!("note_{}", &Uuid::new_v4().simple().to_string()[..10]);
        let entry = json!({
            "note_id": nid,
            "title": title,
            "content": content,
            "tags": tags.unwrap_or_default(),
            "source_ref": source_ref,
            "created_at": utc_now_iso(),
        });
        replace_json(
            &self.project.memory_notes_dir().join(format!("{nid}.json")),
            &entry,
        )?;
        self.refresh_memory_md()?;
        emit_event(
            self.workspace,
            "memory_updated",
            json!({"project_id": self.project.project_id, "note_id": nid}),
        );
        Ok(entry)
    }
}

pub fn search_workspace_memory(
    ws: &Workspace,
    query: &str,
    project_id: Option<&str>,
) -> Value {
    let q = query.trim().to_ascii_lowercase();
    let mut hits = Vec::new();

    if let Some(pid) = project_id {
        if let Ok(p) = ws.get_project(pid) {
            let mem = ProjectMemoryManager::new(ws, p).read_memory();
            if let Some(cals) = mem.get("calibers").and_then(Value::as_array) {
                for c in cals {
                    let s = c.to_string().to_ascii_lowercase();
                    if q.is_empty() || s.contains(&q) {
                        hits.push(json!({"scope": "project_caliber", "project_id": pid, "item": c}));
                    }
                }
            }
            if let Some(notes) = mem.get("notes").and_then(Value::as_array) {
                for n in notes {
                    let s = n.to_string().to_ascii_lowercase();
                    if q.is_empty() || s.contains(&q) {
                        hits.push(json!({"scope": "project_note", "project_id": pid, "item": n}));
                    }
                }
            }
        }
    }

    // Search shared/INDEX.md
    for shared_dir in [get_effective_global_shared_dir(), ws.shared_dir.clone()] {
        let idx = shared_dir.join("INDEX.md");
        if let Ok(text) = fs::read_to_string(&idx) {
            for (i, line) in text.lines().enumerate() {
                if !q.is_empty() && line.to_ascii_lowercase().contains(&q) {
                    hits.push(json!({
                        "scope": "shared_index",
                        "path": idx.to_string_lossy(),
                        "line": i + 1,
                        "snippet": line,
                    }));
                }
            }
        }
    }

    json!({"query": query, "hits": hits, "count": hits.len()})
}
