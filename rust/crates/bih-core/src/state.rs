//! Two-phase HITL state gate and server-side Scoped Patch write-lock manager.
//! Mirrors `bi_harness.core.state`.

use crate::errors::{HarnessError, HarnessResult};
use crate::storage::replace_json;
use crate::workspace::{utc_now_iso, ProjectPaths};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::fs;
use uuid::Uuid;

pub const PHASE_1_TEMPLATES: &[&str] = &["explore", "reconcile"];
pub const PHASE_2_TEMPLATES: &[&str] = &["monitor", "deepdive"];

#[derive(Debug, Clone)]
pub struct StateManager {
    pub project: ProjectPaths,
}

impl StateManager {
    pub fn new(project: ProjectPaths) -> Self {
        Self { project }
    }

    pub fn load_state(&self) -> Value {
        let path = self.project.state_path();
        if !path.is_file() {
            let title = self
                .project
                .root
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&self.project.project_id);
            return json!({
                "project_id": self.project.project_id,
                "title": title,
                "description": "",
                "phase": "phase_1_discovery",
                "layout": self.project.layout.as_str(),
                "folder_path": self.project.root.to_string_lossy(),
                "initialized": false,
                "inherit_global_calibers": true,
                "permission_mode": "inherit",
                "enabled_skills": [],
                "gate_request": null,
                "history": [],
            });
        }
        let mut data = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or_else(|| json!({}));
        if let Some(obj) = data.as_object_mut() {
            obj.entry("layout")
                .or_insert_with(|| json!(self.project.layout.as_str()));
            obj.entry("folder_path")
                .or_insert_with(|| json!(self.project.root.to_string_lossy()));
            obj.entry("initialized").or_insert_with(|| json!(true));
            obj.entry("inherit_global_calibers")
                .or_insert_with(|| json!(true));
            obj.entry("permission_mode")
                .or_insert_with(|| json!("inherit"));
        }
        data
    }

    pub fn save_state(&self, mut state: Value) -> HarnessResult<Value> {
        if let Some(obj) = state.as_object_mut() {
            obj.insert("updated_at".into(), json!(utc_now_iso()));
            obj.insert("initialized".into(), json!(true));
        }
        if let Some(parent) = self.project.state_path().parent() {
            fs::create_dir_all(parent)?;
        }
        replace_json(&self.project.state_path(), &state)?;
        Ok(state)
    }

    pub fn get_phase(&self) -> String {
        self.load_state()
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("phase_1_discovery")
            .to_string()
    }

    pub fn get_decisions(&self) -> Option<Value> {
        let fp = self.project.decisions_path();
        if !fp.is_file() {
            return None;
        }
        fs::read_to_string(fp)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn request_gate(
        &self,
        summary_markdown: &str,
        checklist: Option<Vec<Value>>,
        proposed_decisions: Option<Vec<Value>>,
    ) -> HarnessResult<Value> {
        let mut state = self.load_state();
        let now = utc_now_iso();
        let req = json!({
            "requested_at": now,
            "summary_markdown": summary_markdown,
            "checklist": checklist.unwrap_or_default(),
            "proposed_decisions": proposed_decisions.unwrap_or_default(),
        });
        if let Some(obj) = state.as_object_mut() {
            obj.insert("phase".into(), json!("phase_1_gate_pending"));
            obj.insert("gate_request".into(), req);
            let history = obj
                .entry("history")
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(arr) = history.as_array_mut() {
                arr.push(json!({"at": now, "event": "gate_requested"}));
            }
        }
        self.save_state(state)
    }

    pub fn approve_gate(
        &self,
        decisions: Option<Value>,
        approved_by: &str,
        skipped: bool,
        note: &str,
    ) -> HarnessResult<Value> {
        let mut state = self.load_state();
        let now = utc_now_iso();
        let decision_doc = json!({
            "project_id": self.project.project_id,
            "approved_at": now,
            "approved_by": approved_by,
            "skipped": skipped,
            "note": note,
            "decisions": decisions.unwrap_or_else(|| json!({})),
        });
        if let Some(parent) = self.project.decisions_path().parent() {
            fs::create_dir_all(parent)?;
        }
        replace_json(&self.project.decisions_path(), &decision_doc)?;
        if let Some(obj) = state.as_object_mut() {
            obj.insert("phase".into(), json!("phase_2_modeling"));
            let history = obj
                .entry("history")
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(arr) = history.as_array_mut() {
                arr.push(json!({
                    "at": now,
                    "event": "gate_approved",
                    "skipped": skipped,
                    "approved_by": approved_by,
                }));
            }
        }
        let saved = self.save_state(state)?;
        Ok(json!({"state": saved, "decisions": decision_doc}))
    }

    pub fn reset_to_phase_1(&self, reason: &str) -> HarnessResult<Value> {
        let mut state = self.load_state();
        let now = utc_now_iso();
        if let Some(obj) = state.as_object_mut() {
            obj.insert("phase".into(), json!("phase_1_discovery"));
            let history = obj
                .entry("history")
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(arr) = history.as_array_mut() {
                arr.push(json!({"at": now, "event": "reset_phase_1", "reason": reason}));
            }
        }
        self.save_state(state)
    }

    pub fn enforce_template_allowed(
        &self,
        template: &str,
        template_phase: Option<&str>,
    ) -> HarnessResult<()> {
        let phase = self.get_phase();
        let requires_p2 =
            PHASE_2_TEMPLATES.contains(&template) || template_phase == Some("phase_2");
        if phase != "phase_2_modeling" && requires_p2 {
            let mut details = Map::new();
            details.insert("current_phase".into(), json!(phase));
            details.insert("requested_template".into(), json!(template));
            details.insert(
                "allowed_templates_in_current_phase".into(),
                json!(PHASE_1_TEMPLATES),
            );
            return Err(HarnessError::phase_gate_locked(format!(
                "Cannot initialize Phase 2 template '{template}' while project is in '{phase}'."
            ))
            .with_details(details));
        }
        Ok(())
    }

    pub fn enforce_view_layer_allowed(&self, view_name: &str) -> HarnessResult<()> {
        let phase = self.get_phase();
        if phase != "phase_2_modeling" && view_name.to_ascii_lowercase().starts_with("mart_") {
            let mut details = Map::new();
            details.insert("current_phase".into(), json!(phase));
            details.insert("blocked_view".into(), json!(view_name));
            return Err(HarnessError::phase_gate_locked(format!(
                "Cannot create/update mart-layer view '{view_name}' while project is in '{phase}'."
            ))
            .with_details(details));
        }
        Ok(())
    }

    pub fn get_patch_lock(&self) -> Option<Value> {
        let fp = self.project.patch_lock_path();
        if !fp.is_file() {
            return None;
        }
        let data: Value = fs::read_to_string(fp)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())?;
        if data.get("status").and_then(Value::as_str) != Some("active") {
            return None;
        }
        Some(data)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_patch_lock(
        &self,
        target_widget_id: &str,
        allowed_widgets: Vec<String>,
        current_widget_spec: Value,
        view_schema: Option<Value>,
        allowed_views: Vec<String>,
        active_global_filters: Value,
        user_instruction: &str,
        turn_id: Option<&str>,
    ) -> HarnessResult<Value> {
        if self.get_patch_lock().is_some() {
            return Err(HarnessError::scope_lock_violation("已有定向任务正在执行"));
        }
        let now = utc_now_iso();
        let views_sorted: Vec<String> = allowed_views
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let lock = json!({
            "turn_id": turn_id,
            "lock_id": format!("patch_{}", &Uuid::new_v4().simple().to_string()[..10]),
            "mode": "patch_widget",
            "status": "active",
            "created_at": now,
            "target_widget_id": target_widget_id,
            "allowed_widgets": if allowed_widgets.is_empty() { vec![target_widget_id.to_string()] } else { allowed_widgets },
            "allowed_views": views_sorted,
            "current_widget_spec": current_widget_spec,
            "view_schema": view_schema,
            "active_global_filters": active_global_filters,
            "user_instruction": user_instruction,
        });
        replace_json(&self.project.patch_lock_path(), &lock)?;
        Ok(lock)
    }

    pub fn release_patch_lock(&self, summary: &str) -> HarnessResult<Value> {
        let fp = self.project.patch_lock_path();
        if !fp.is_file() {
            return Ok(json!({"status": "none"}));
        }
        let mut data: Value =
            serde_json::from_str(&fs::read_to_string(&fp)?).unwrap_or_else(|_| json!({}));
        if let Some(obj) = data.as_object_mut() {
            obj.insert("status".into(), json!("released"));
            obj.insert("released_at".into(), json!(utc_now_iso()));
            obj.insert("summary".into(), json!(summary));
        }
        replace_json(&fp, &data)?;
        Ok(data)
    }

    pub fn enforce_patch_scope_for_widget(
        &self,
        widget_id: &str,
        active_turn_id: Option<&str>,
    ) -> HarnessResult<()> {
        let Some(lock) = self.get_patch_lock() else {
            return Ok(());
        };
        if let Some(tid) = lock.get("turn_id").and_then(Value::as_str) {
            if Some(tid) != active_turn_id {
                return Err(HarnessError::scope_lock_violation(
                    "该任务正在编辑组件，请完成或取消后再修改。",
                ));
            }
        }
        let allowed = lock
            .get("allowed_widgets")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if !allowed.contains(&widget_id) {
            let mut details = Map::new();
            details.insert("lock_id".into(), lock.get("lock_id").cloned().unwrap_or(Value::Null));
            details.insert("allowed_widgets".into(), json!(allowed));
            return Err(HarnessError::scope_lock_violation(format!(
                "Scoped Patch Mode is active for widget '{}'. Modifications to widget '{widget_id}' are blocked.",
                lock.get("target_widget_id").and_then(Value::as_str).unwrap_or("")
            ))
            .with_details(details));
        }
        Ok(())
    }

    pub fn enforce_patch_scope_for_page_init(&self) -> HarnessResult<()> {
        if let Some(lock) = self.get_patch_lock() {
            let mut details = Map::new();
            details.insert("lock_id".into(), lock.get("lock_id").cloned().unwrap_or(Value::Null));
            details.insert(
                "target_widget_id".into(),
                lock.get("target_widget_id").cloned().unwrap_or(Value::Null),
            );
            return Err(HarnessError::scope_lock_violation(format!(
                "Scoped Patch Mode is active for widget '{}'.",
                lock.get("target_widget_id").and_then(Value::as_str).unwrap_or("")
            ))
            .with_details(details));
        }
        Ok(())
    }

    pub fn enforce_patch_scope_for_view(&self, view_name: &str) -> HarnessResult<()> {
        let Some(lock) = self.get_patch_lock() else {
            return Ok(());
        };
        let allowed: BTreeSet<&str> = lock
            .get("allowed_views")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if lock.get("turn_id").and_then(Value::as_str).is_some() || !allowed.contains(view_name) {
            return Err(HarnessError::scope_lock_violation(format!(
                "Scoped Patch Mode is active for widget '{}'. Updating view '{view_name}' is blocked.",
                lock.get("target_widget_id").and_then(Value::as_str).unwrap_or("")
            )));
        }
        Ok(())
    }

    pub fn set_enabled_skills(&self, skill_names: Vec<String>) -> HarnessResult<Value> {
        let mut state = self.load_state();
        let sorted: Vec<String> = skill_names
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        if let Some(obj) = state.as_object_mut() {
            obj.insert("enabled_skills".into(), json!(sorted));
        }
        self.save_state(state)
    }

    pub fn update_metadata(
        &self,
        title: Option<&str>,
        description: Option<&str>,
    ) -> HarnessResult<Value> {
        let mut state = self.load_state();
        if let Some(obj) = state.as_object_mut() {
            if let Some(t) = title {
                obj.insert("title".into(), json!(t));
            }
            if let Some(d) = description {
                obj.insert("description".into(), json!(d));
            }
        }
        self.save_state(state)
    }
}
