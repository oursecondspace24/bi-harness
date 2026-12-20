//! Three-tier HITL Approval Broker (`strict` / `auto_write` / `full`).
//! Mirrors `bi_harness.agent.approvals`.

use bih_core::{utc_now_iso, HarnessError, HarnessResult};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::oneshot;
use uuid::Uuid;

pub fn classify_tool_category(tool_name: &str) -> &'static str {
    if tool_name.starts_with("mcp__") {
        return "mcp";
    }
    if matches!(
        tool_name,
        "context_index"
            | "skill_list"
            | "skill_load"
            | "view_list"
            | "schema_list"
            | "schema_block"
            | "page_inspect"
            | "widget_get"
            | "source_list"
            | "source_preview"
            | "asset_list"
            | "memory_read"
            | "memory_search"
            | "fs_tree"
            | "fs_read"
            | "fs_glob"
            | "fs_grep"
            | "data_preview_path"
            | "catalog_list"
            | "dataset_schema"
            | "aggregate"
            | "external_status"
            | "external_inspect"
            | "audit_discover"
            | "audit_reconcile"
            | "ask_user_choice"
            | "emit_plan"
            | "goal_checklist_update"
    ) {
        return "read";
    }
    if matches!(
        tool_name,
        "terminal_run" | "py_run" | "py_run_file" | "sql_run" | "skill_run" | "skill_install"
    ) {
        return "exec";
    }
    "write"
}

#[derive(Debug, Clone)]
pub struct ApprovalRequest {
    pub approval_id: String,
    pub project_id: String,
    pub session_id: String,
    pub tool_name: String,
    pub category: String,
    pub summary: String,
    pub args: Value,
    pub diff_preview: String,
    pub single_use: bool,
    pub created_at: String,
}

impl ApprovalRequest {
    pub fn to_public(&self) -> Value {
        json!({
            "approval_id": self.approval_id,
            "project_id": self.project_id,
            "session_id": self.session_id,
            "tool_name": self.tool_name,
            "category": self.category,
            "summary": self.summary,
            "args": self.args,
            "diff_preview": self.diff_preview,
            "single_use": self.single_use,
            "created_at": self.created_at,
        })
    }
}

struct PendingEntry {
    request: ApprovalRequest,
    tx: oneshot::Sender<Value>,
}

pub struct ApprovalBroker {
    pending: Mutex<HashMap<String, PendingEntry>>,
    session_allows: Mutex<HashMap<(String, String), HashSet<String>>>,
}

impl Default for ApprovalBroker {
    fn default() -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            session_allows: Mutex::new(HashMap::new()),
        }
    }
}

impl ApprovalBroker {
    pub fn needs_approval(
        &self,
        project_id: &str,
        session_id: &str,
        tool_name: &str,
        permission_mode: &str,
    ) -> bool {
        let cat = classify_tool_category(tool_name);
        if cat == "read" {
            return false;
        }
        if permission_mode == "full" {
            return matches!(
                tool_name,
                "terminal_run" | "skill_install" | "external_pack"
            );
        }
        if permission_mode == "auto_write" && cat == "write" {
            return matches!(tool_name, "external_pack" | "document_open");
        }
        let allows = self.session_allows.lock().unwrap();
        if allows
            .get(&(project_id.to_string(), session_id.to_string()))
            .is_some_and(|set| set.contains(cat))
        {
            return false;
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_request(
        &self,
        project_id: &str,
        session_id: &str,
        tool_name: &str,
        summary: &str,
        args: Value,
        diff_preview: &str,
        single_use: bool,
    ) -> (ApprovalRequest, oneshot::Receiver<Value>) {
        let aid = format!("apr_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let req = ApprovalRequest {
            approval_id: aid.clone(),
            project_id: project_id.to_string(),
            session_id: session_id.to_string(),
            tool_name: tool_name.to_string(),
            category: classify_tool_category(tool_name).to_string(),
            summary: summary.to_string(),
            args,
            diff_preview: diff_preview.to_string(),
            single_use,
            created_at: utc_now_iso(),
        };
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(
            aid,
            PendingEntry {
                request: req.clone(),
                tx,
            },
        );
        (req, rx)
    }

    pub async fn wait_for_decision(
        &self,
        approval_id: &str,
        rx: oneshot::Receiver<Value>,
        timeout_secs: u64,
    ) -> Value {
        match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(val)) => val,
            _ => {
                self.pending.lock().unwrap().remove(approval_id);
                json!({"decision": "timeout", "feedback": "审批超时"})
            }
        }
    }

    pub fn resolve(
        &self,
        approval_id: &str,
        decision: &str,
        feedback: &str,
    ) -> HarnessResult<Value> {
        let entry = self
            .pending
            .lock()
            .unwrap()
            .remove(approval_id)
            .ok_or_else(|| HarnessError::not_found("审批请求不存在或已处理"))?;
        let eff_decision = if entry.request.single_use && decision == "allow_category_session" {
            "allow_once"
        } else {
            decision
        };
        // A cancelled runner drops its receiver without completing wait_for_decision.
        // Only grant the session decision if there is still a live recipient.
        let mut allows = self.session_allows.lock().unwrap();
        entry
            .tx
            .send(json!({
                "approval_id": approval_id,
                "decision": eff_decision,
                "feedback": feedback,
            }))
            .map_err(|_| HarnessError::not_found("审批请求已过期"))?;
        if eff_decision == "allow_category_session" {
            allows
                .entry((
                    entry.request.project_id.clone(),
                    entry.request.session_id.clone(),
                ))
                .or_default()
                .insert(entry.request.category.clone());
        }
        Ok(json!({"status": "ok", "approval_id": approval_id, "decision": eff_decision}))
    }

    pub fn list_pending(&self, project_id: Option<&str>, session_id: Option<&str>) -> Vec<Value> {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, entry| !entry.tx.is_closed());
        pending
            .values()
            .filter(|e| {
                project_id.is_none_or(|p| e.request.project_id == p)
                    && session_id.is_none_or(|s| e.request.session_id == s)
            })
            .map(|e| e.request.to_public())
            .collect()
    }

    pub fn clear_session_allows(&self, project_id: &str, session_id: Option<&str>) {
        let mut map = self.session_allows.lock().unwrap();
        map.retain(|(p, s), _| {
            if p != project_id {
                return true;
            }
            if let Some(sid) = session_id {
                s != sid
            } else {
                false
            }
        });
    }
}

pub fn global_approval_broker() -> &'static ApprovalBroker {
    static BROKER: OnceLock<ApprovalBroker> = OnceLock::new();
    BROKER.get_or_init(ApprovalBroker::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_runner_cannot_leave_an_approval_or_change_session_preferences() {
        let broker = ApprovalBroker::default();
        let request =
            || broker.create_request("p", "one", "widget_patch", "", json!({}), "", false);
        let (stale, rx) = request();
        drop(rx);
        assert!(broker
            .resolve(&stale.approval_id, "allow_category_session", "")
            .is_err());
        assert!(broker.needs_approval("p", "one", "widget_patch", "strict"));
        let (_, rx) = request();
        drop(rx);
        let (active, mut rx) = request();
        assert_eq!(broker.list_pending(None, None).len(), 1);
        broker
            .resolve(&active.approval_id, "allow_category_session", "")
            .unwrap();
        assert_eq!(rx.try_recv().unwrap()["decision"], "allow_category_session");
        assert!(!broker.needs_approval("p", "one", "widget_patch", "strict"));
    }
}
