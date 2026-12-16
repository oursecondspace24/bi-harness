//! Shared knowledge index (`shared/INDEX.md`) and human-reviewed proposal queue.
//! Mirrors `bi_harness.context.manager`.

use bih_core::{
    emit_event, get_effective_global_shared_dir, replace_json, replace_text, utc_now_iso,
    HarnessError, HarnessResult, Workspace,
};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

pub struct ContextManager<'a> {
    pub workspace: &'a Workspace,
}

impl<'a> ContextManager<'a> {
    pub fn new(workspace: &'a Workspace) -> Self {
        Self { workspace }
    }

    fn proposals_path(&self) -> PathBuf {
        self.workspace.shared_dir.join("proposals.json")
    }

    fn load_proposals(&self) -> Vec<Value> {
        let fp = self.proposals_path();
        if !fp.is_file() {
            return Vec::new();
        }
        fs::read_to_string(&fp)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("proposals").and_then(Value::as_array).cloned())
            .unwrap_or_default()
    }

    fn save_proposals(&self, items: &[Value]) -> HarnessResult<()> {
        fs::create_dir_all(&self.workspace.shared_dir)?;
        replace_json(
            &self.proposals_path(),
            &json!({"updated_at": utc_now_iso(), "proposals": items}),
        )
    }

    pub fn read_index(&self) -> Value {
        let ws_idx = self.workspace.shared_dir.join("INDEX.md");
        let global_idx = get_effective_global_shared_dir().join("INDEX.md");
        let ws_content = fs::read_to_string(&ws_idx).unwrap_or_default();
        let global_content = if global_idx != ws_idx {
            fs::read_to_string(&global_idx).unwrap_or_default()
        } else {
            String::new()
        };
        let combined = if global_content.trim().is_empty() {
            ws_content.clone()
        } else if ws_content.trim().is_empty() {
            global_content.clone()
        } else {
            format!("{ws_content}\n\n---\n\n{global_content}")
        };
        json!({
            "path": ws_idx.to_string_lossy(),
            "global_path": global_idx.to_string_lossy(),
            "content": combined,
            "workspace_content": ws_content,
            "global_content": global_content,
        })
    }

    pub fn list_proposals(&self, status: Option<&str>) -> Vec<Value> {
        let items = self.load_proposals();
        match status.filter(|s| !s.is_empty()) {
            Some(st) => items
                .into_iter()
                .filter(|p| p.get("status").and_then(Value::as_str) == Some(st))
                .collect(),
            None => items,
        }
    }

    pub fn propose(
        &self,
        proposal_type: &str,
        title: &str,
        content: &str,
        project_id: Option<&str>,
    ) -> HarnessResult<Value> {
        let pid = format!("prop_{}", &Uuid::new_v4().simple().to_string()[..10]);
        let entry = json!({
            "proposal_id": pid,
            "proposal_type": proposal_type,
            "title": title,
            "content": content,
            "project_id": project_id,
            "status": "pending",
            "created_at": utc_now_iso(),
        });
        let mut items = self.load_proposals();
        items.push(entry.clone());
        self.save_proposals(&items)?;
        emit_event(
            self.workspace,
            "proposals_changed",
            json!({"proposal_id": pid, "status": "pending"}),
        );
        Ok(json!({"status": "ok", "proposal": entry}))
    }

    pub fn approve_proposal(&self, proposal_id: &str, reviewer: &str) -> HarnessResult<Value> {
        let mut items = self.load_proposals();
        let pos = items
            .iter()
            .position(|p| p.get("proposal_id").and_then(Value::as_str) == Some(proposal_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知提案: {proposal_id}")))?;
        let now = utc_now_iso();
        if let Some(obj) = items[pos].as_object_mut() {
            obj.insert("status".into(), json!("approved"));
            obj.insert("reviewer".into(), json!(reviewer));
            obj.insert("reviewed_at".into(), json!(now));
        }
        let approved = items[pos].clone();
        self.save_proposals(&items)?;

        // Append approved entry to shared/INDEX.md
        let idx_path = self.workspace.shared_dir.join("INDEX.md");
        let mut cur = fs::read_to_string(&idx_path).unwrap_or_default();
        let ptype = approved
            .get("proposal_type")
            .and_then(Value::as_str)
            .unwrap_or("note");
        let title = approved.get("title").and_then(Value::as_str).unwrap_or("");
        let content = approved
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("");
        cur.push_str(&format!("\n\n## [{ptype}] {title}\n\n{content}\n"));
        replace_text(&idx_path, &cur)?;

        emit_event(
            self.workspace,
            "proposals_changed",
            json!({"proposal_id": proposal_id, "status": "approved"}),
        );
        Ok(json!({"status": "ok", "proposal": approved}))
    }

    pub fn reject_proposal(&self, proposal_id: &str, reason: &str) -> HarnessResult<Value> {
        let mut items = self.load_proposals();
        let pos = items
            .iter()
            .position(|p| p.get("proposal_id").and_then(Value::as_str) == Some(proposal_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知提案: {proposal_id}")))?;
        if let Some(obj) = items[pos].as_object_mut() {
            obj.insert("status".into(), json!("rejected"));
            obj.insert("reason".into(), json!(reason));
            obj.insert("reviewed_at".into(), json!(utc_now_iso()));
        }
        let rejected = items[pos].clone();
        self.save_proposals(&items)?;
        emit_event(
            self.workspace,
            "proposals_changed",
            json!({"proposal_id": proposal_id, "status": "rejected"}),
        );
        Ok(json!({"status": "ok", "proposal": rejected}))
    }
}
