//! Append-only session journal (`events.jsonl`), multi-session metadata, message queue,
//! checkpoints, and permission resolution.
//! Mirrors `bi_harness.agent.sessions`.

use bih_core::{
    load_global_settings, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, StateManager,
};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::OnceLock;
use uuid::Uuid;

fn safe_sid_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_-]{1,64}$").unwrap())
}

pub fn permission(project: &ProjectPaths) -> (String, String) {
    let st = StateManager::new(project.clone()).load_state();
    let pmode = st
        .get("permission_mode")
        .and_then(Value::as_str)
        .unwrap_or("inherit");
    if matches!(pmode, "strict" | "auto_write" | "full") {
        return (pmode.to_string(), "project".to_string());
    }
    let g = load_global_settings();
    let gmode = g
        .get("default_permission_mode")
        .and_then(Value::as_str)
        .unwrap_or("strict");
    (gmode.to_string(), "global".to_string())
}

#[derive(Debug, Clone)]
pub struct Journal {
    pub project: ProjectPaths,
    pub sid: String,
}

impl Journal {
    pub fn new(project: ProjectPaths, sid: impl Into<String>) -> Self {
        Self {
            project,
            sid: sid.into(),
        }
    }

    fn sessions_root(&self) -> PathBuf {
        self.project.runtime_dir().join("sessions")
    }

    fn session_dir(&self) -> PathBuf {
        self.sessions_root().join(&self.sid)
    }

    fn events_file(&self) -> PathBuf {
        self.session_dir().join("events.jsonl")
    }

    fn validate_sid(&self) -> HarnessResult<()> {
        if self.sid == "new" || !safe_sid_re().is_match(&self.sid) {
            return Err(HarnessError::new(format!("无效会话 ID: {}", self.sid)));
        }
        Ok(())
    }

    pub fn append(&self, mut record: Value) -> HarnessResult<usize> {
        self.validate_sid()?;
        let dir = self.session_dir();
        fs::create_dir_all(&dir)?;
        let fp = self.events_file();
        let seq = if fp.is_file() {
            BufReader::new(fs::File::open(&fp)?).lines().count() + 1
        } else {
            1
        };
        if let Some(obj) = record.as_object_mut() {
            obj.insert("seq".into(), json!(seq));
            obj.entry("at").or_insert_with(|| json!(utc_now_iso()));
        }
        let mut f = OpenOptions::new().create(true).append(true).open(&fp)?;
        writeln!(f, "{}", serde_json::to_string(&record)?)?;
        Ok(seq)
    }

    pub fn events(&self, after: usize) -> Vec<Value> {
        if self.sid == "new" {
            return Vec::new();
        }
        let fp = self.events_file();
        let Ok(file) = fs::File::open(&fp) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (idx, line) in BufReader::new(file).lines().map_while(Result::ok).enumerate() {
            let seq = idx + 1;
            if seq <= after {
                continue;
            }
            if let Ok(mut v) = serde_json::from_str::<Value>(&line) {
                if let Some(obj) = v.as_object_mut() {
                    obj.entry("seq").or_insert_with(|| json!(seq));
                }
                out.push(v);
            }
        }
        out
    }

    pub fn snapshot(&self) -> Value {
        let mut meta = Map::new();
        meta.insert("session_id".into(), json!(self.sid));
        meta.insert("title".into(), json!("新对话"));
        meta.insert("planner".into(), json!(""));
        meta.insert("effort".into(), json!("default"));
        meta.insert("permission_mode".into(), Value::Null);
        meta.insert("document_id".into(), Value::Null);
        meta.insert("updated_at".into(), json!(""));

        if self.sid == "new" {
            let g = load_global_settings();
            if let Some(p) = g.get("default_planner").and_then(Value::as_str) {
                if !p.is_empty() {
                    meta.insert("planner".into(), json!(p));
                }
            }
            if let Some(e) = g.get("default_effort").and_then(Value::as_str) {
                if matches!(e, "default" | "low" | "medium" | "high" | "xhigh" | "max") {
                    meta.insert("effort".into(), json!(e));
                }
            }
            return json!({
                "meta": Value::Object(meta),
                "messages": [],
                "history": [],
                "queued": [],
                "unfinished": null,
            });
        }

        let evs = self.events(0);
        let mut messages: Vec<Value> = Vec::new();
        let mut history: Vec<Value> = Vec::new();
        let mut queued: Vec<Value> = Vec::new();
        let mut unfinished: Option<Value> = None;

        for ev in evs {
            if let Some(at) = ev.get("at").and_then(Value::as_str) {
                meta.insert("updated_at".into(), json!(at));
            }
            let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
            match kind {
                "meta" => {
                    for k in ["title", "planner", "effort", "permission_mode", "document_id"] {
                        if let Some(v) = ev.get(k) {
                            meta.insert(k.into(), v.clone());
                        }
                    }
                }
                "turn_start" => {
                    let msg = json!({
                        "role": "user",
                        "content": ev.get("message").cloned().unwrap_or(json!("")),
                        "image_ids": ev.get("image_ids").cloned().unwrap_or(json!([])),
                        "file_refs": ev.get("file_refs").cloned().unwrap_or(json!([])),
                        "at": ev.get("at").cloned().unwrap_or(json!("")),
                        "turn_id": ev.get("turn_id").cloned().unwrap_or(Value::Null),
                    });
                    if meta.get("title").and_then(Value::as_str) == Some("新对话") {
                        if let Some(m) = ev.get("message").and_then(Value::as_str) {
                            let title: String = m.trim().chars().take(28).collect();
                            if !title.is_empty() {
                                meta.insert("title".into(), json!(title));
                            }
                        }
                    }
                    messages.push(msg.clone());
                    history.push(msg);
                    unfinished = Some(ev.clone());
                }
                "turn_end" => {
                    let content = ev
                        .get("assistant_message")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let msg = json!({
                        "role": "assistant",
                        "content": content,
                        "tool_calls": ev.get("tool_calls").cloned().unwrap_or(json!([])),
                        "status": ev.get("status").cloned().unwrap_or(json!("ok")),
                        "model": ev.get("model").cloned().unwrap_or(Value::Null),
                        "at": ev.get("at").cloned().unwrap_or(json!("")),
                    });
                    messages.push(msg.clone());
                    history.push(msg);
                    unfinished = None;
                }
                "checkpoint" => {
                    if let Some(summary) = ev.get("summary") {
                        let archived = ev.get("archived_count").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let drop_n = archived.min(history.len());
                        let mut next = vec![summary.clone()];
                        next.extend_from_slice(&history[drop_n..]);
                        history = next;
                    }
                }
                "queue_add" => {
                    queued.push(ev.clone());
                }
                "queue_remove" => {
                    let qid = ev.get("queue_id").and_then(Value::as_str).unwrap_or("");
                    queued.retain(|q| q.get("queue_id").and_then(Value::as_str) != Some(qid));
                }
                "queue_prioritize" => {
                    let qid = ev.get("queue_id").and_then(Value::as_str).unwrap_or("");
                    if let Some(pos) = queued
                        .iter()
                        .position(|q| q.get("queue_id").and_then(Value::as_str) == Some(qid))
                    {
                        let item = queued.remove(pos);
                        queued.insert(0, item);
                    }
                }
                _ => {}
            }
        }

        json!({
            "meta": Value::Object(meta),
            "messages": messages,
            "history": history,
            "queued": queued,
            "unfinished": unfinished,
        })
    }

    pub fn view(&self) -> Value {
        self.snapshot()
    }

    pub fn history(&self) -> Vec<Value> {
        self.snapshot()["history"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    pub fn update(&self, patch: &Map<String, Value>) -> HarnessResult<Value> {
        self.validate_sid()?;
        let mut rec = Map::new();
        rec.insert("kind".into(), json!("meta"));
        for k in ["title", "planner", "effort", "document_id"] {
            if let Some(v) = patch.get(k) {
                rec.insert(k.into(), v.clone());
            }
        }
        if let Some(pm) = patch.get("permission_mode") {
            if pm.is_null() {
                rec.insert("permission_mode".into(), Value::Null);
            } else if let Some(s) = pm.as_str() {
                if matches!(s, "strict" | "auto_write" | "full") {
                    rec.insert("permission_mode".into(), json!(s));
                }
            }
        }
        self.append(Value::Object(rec))?;
        Ok(self.snapshot()["meta"].clone())
    }

    pub fn adopt_document(&self, document_id: &str) -> HarnessResult<()> {
        if self.sid == "new" {
            return Ok(());
        }
        let mut p = Map::new();
        p.insert("document_id".into(), json!(document_id));
        let _ = self.update(&p)?;
        Ok(())
    }

    pub fn interrupt_unfinished(&self, _unfinished: &Value) -> HarnessResult<()> {
        if self.sid == "new" {
            return Ok(());
        }
        self.append(json!({
            "kind": "turn_end",
            "status": "interrupted",
            "assistant_message": "（上一次任务已中断）",
            "tool_calls": [],
        }))?;
        Ok(())
    }

    pub fn checkpoint(
        &self,
        summary_msg: Value,
        archived_count: usize,
        _before: &[Value],
        _allow_appended: bool,
    ) -> HarnessResult<()> {
        if self.sid == "new" {
            return Ok(());
        }
        self.append(json!({
            "kind": "checkpoint",
            "summary": summary_msg,
            "archived_count": archived_count,
        }))?;
        Ok(())
    }

    pub fn enqueue_item(&self, mut item: Map<String, Value>) -> HarnessResult<Value> {
        self.validate_sid()?;
        let qid = format!("q_{}", &Uuid::new_v4().simple().to_string()[..10]);
        item.insert("kind".into(), json!("queue_add"));
        item.insert("queue_id".into(), json!(qid));
        item.insert("at".into(), json!(utc_now_iso()));
        let val = Value::Object(item);
        self.append(val.clone())?;
        Ok(val)
    }

    pub fn remove_queued(&self, queue_id: &str) -> HarnessResult<()> {
        self.validate_sid()?;
        self.append(json!({"kind": "queue_remove", "queue_id": queue_id}))?;
        Ok(())
    }

    pub fn prioritize_queued(&self, queue_id: &str) -> HarnessResult<()> {
        self.validate_sid()?;
        self.append(json!({"kind": "queue_prioritize", "queue_id": queue_id}))?;
        Ok(())
    }

    pub fn consume_queued(&self) -> HarnessResult<Option<Value>> {
        let snap = self.snapshot();
        let Some(first) = snap["queued"].as_array().and_then(|a| a.first()).cloned() else {
            return Ok(None);
        };
        if let Some(qid) = first.get("queue_id").and_then(Value::as_str) {
            self.remove_queued(qid)?;
        }
        Ok(Some(first))
    }

    pub fn list(&self, current: Option<&Value>) -> Vec<Value> {
        let root = self.sessions_root();
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() || !p.join("events.jsonl").is_file() {
                    continue;
                }
                let Some(sid) = p.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !safe_sid_re().is_match(sid) {
                    continue;
                }
                seen.insert(sid.to_string());
                let snap = if sid == self.sid {
                    current
                        .cloned()
                        .unwrap_or_else(|| Journal::new(self.project.clone(), sid).snapshot())
                } else {
                    Journal::new(self.project.clone(), sid).snapshot()
                };
                out.push(snap["meta"].clone());
            }
        }
        out.sort_by(|a, b| {
            let ta = a.get("updated_at").and_then(Value::as_str).unwrap_or("");
            let tb = b.get("updated_at").and_then(Value::as_str).unwrap_or("");
            tb.cmp(ta)
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bih_core::Workspace;

    #[test]
    fn session_persists_planner_effort_and_permission_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let proj = ws.init_project("sess_prefs", Some("Prefs"), "").unwrap();
        let j = Journal::new(proj, "s_test_01");
        let mut patch = Map::new();
        patch.insert("planner".into(), json!("openai::gpt-5"));
        patch.insert("effort".into(), json!("high"));
        patch.insert("permission_mode".into(), json!("auto_write"));
        let meta = j.update(&patch).unwrap();
        assert_eq!(meta["planner"], json!("openai::gpt-5"));
        assert_eq!(meta["effort"], json!("high"));
        assert_eq!(meta["permission_mode"], json!("auto_write"));

        let snap = j.snapshot();
        assert_eq!(snap["meta"]["planner"], json!("openai::gpt-5"));
        assert_eq!(snap["meta"]["effort"], json!("high"));
        assert_eq!(snap["meta"]["permission_mode"], json!("auto_write"));
    }
}
