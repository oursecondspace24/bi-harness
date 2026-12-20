//! Append-only session journal (`events.jsonl`), multi-session metadata, message queue,
//! checkpoints, and permission resolution.
//! Mirrors `bi_harness.agent.sessions`.

use bih_core::{
    load_global_settings, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, StateManager,
};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use uuid::Uuid;

// Cache only sidebar metadata. Transcripts and tool results stay request-local.
#[derive(PartialEq, Eq)]
struct LogStamp {
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, i64, i64),
}

impl LogStamp {
    fn read(path: &std::path::Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let stat = fs::metadata(path).ok()?;
        Some(Self {
            len: stat.len(),
            modified: stat.modified().ok()?,
            #[cfg(unix)]
            identity: (stat.ino(), stat.ctime(), stat.ctime_nsec()),
        })
    }
}

type SidebarCache = HashMap<PathBuf, (LogStamp, Value)>;
static SIDEBAR: OnceLock<Mutex<SidebarCache>> = OnceLock::new();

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

    // All native writers (including multiple desktop processes) take the same
    // sidecar lock. Do not lock events.jsonl itself, as readers need to stream it.
    fn writer_lock(&self) -> HarnessResult<fs::File> {
        self.validate_sid()?;
        fs::create_dir_all(self.session_dir())?;
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(self.session_dir().join("writer.lock"))?;
        file.lock()?;
        Ok(file)
    }

    pub fn append(&self, record: Value) -> HarnessResult<usize> {
        let _lock = self.writer_lock()?;
        // A cancel, an explicit send, and the scheduler may race for one item.
        if matches!(
            record["kind"].as_str(),
            Some("turn_start" | "queue_remove" | "queue_prioritize")
        ) {
            if let Some(qid) = record["queue_id"].as_str() {
                self.queued_item(qid)?;
            }
        }
        self.append_locked(record)
    }

    fn append_locked(&self, mut record: Value) -> HarnessResult<usize> {
        let fp = self.events_file();
        let mut f = OpenOptions::new()
            .read(true)
            .create(true)
            .append(true)
            .open(fp)?;
        let mut reader = BufReader::new(&f);
        let mut last = Vec::new();
        #[derive(serde::Deserialize)]
        struct Sequence {
            seq: usize,
        }
        let mut count = 0;
        let mut highest = 0;
        // Preserve a torn final record verbatim but never concatenate the next event to it.
        while !reader.fill_buf()?.is_empty() {
            last.clear();
            reader.read_until(b'\n', &mut last)?;
            count += 1;
            if let Ok(event) = serde_json::from_slice::<Sequence>(&last) {
                highest = highest.max(event.seq);
            }
        }
        let seq = count
            .max(highest)
            .checked_add(1)
            .ok_or_else(|| HarnessError::new("会话序号超出范围"))?;
        if let Some(obj) = record.as_object_mut() {
            obj.insert("seq".into(), json!(seq));
            obj.entry("at").or_insert_with(|| json!(utc_now_iso()));
        }
        let mut encoded = Vec::new();
        if !last.is_empty() && !last.ends_with(b"\n") {
            encoded.push(b'\n');
        }
        serde_json::to_writer(&mut encoded, &record)?;
        encoded.push(b'\n');
        f.write_all(&encoded)?;
        f.sync_data()?;
        Ok(seq)
    }

    fn read_events(file: fs::File, after: usize) -> impl Iterator<Item = std::io::Result<Value>> {
        // A truncated UTF-8 sequence only invalidates its own line.
        BufReader::new(file)
            .split(b'\n')
            .enumerate()
            .filter_map(move |(idx, line)| {
                let line = match line {
                    Ok(line) => line,
                    Err(err) => return Some(Err(err)),
                };
                let mut event = serde_json::from_slice::<Value>(&line).ok()?;
                let seq = event
                    .as_object_mut()?
                    .entry("seq")
                    .or_insert_with(|| json!(idx + 1));
                if seq.as_u64().unwrap_or((idx + 1) as u64) <= after as u64 {
                    return None;
                }
                Some(Ok(event))
            })
    }

    fn iter_events(&self, after: usize) -> impl Iterator<Item = Value> {
        let file = if self.validate_sid().is_err() {
            None
        } else {
            fs::File::open(self.events_file()).ok()
        };
        file.into_iter()
            .flat_map(move |f| Self::read_events(f, after))
            .map_while(Result::ok)
    }

    pub fn events(&self, after: usize) -> Vec<Value> {
        self.iter_events(after).collect()
    }

    fn initial_meta(&self) -> Map<String, Value> {
        let mut meta = Map::new();
        meta.insert("session_id".into(), json!(self.sid));
        meta.insert("title".into(), json!("新对话"));
        meta.insert("pinned".into(), json!(false));
        meta.insert("archived".into(), json!(false));
        meta.insert("planner".into(), json!(""));
        meta.insert("effort".into(), json!("default"));
        meta.insert("permission_mode".into(), Value::Null);
        meta.insert("document_id".into(), Value::Null);
        meta.insert("updated_at".into(), json!(""));

        meta
    }

    // The sidebar and the full conversation must project identical session fields.
    fn update_meta(&self, meta: &mut Map<String, Value>, ev: &Value) {
        let (kind, data) = if let Some(kind) = ev.get("kind") {
            (kind.as_str().unwrap_or(""), ev)
        } else if ev["session_id"] == self.sid {
            let kind = ev["type"].as_str().unwrap_or("");
            if !matches!(
                kind,
                "meta"
                    | "message"
                    | "queued"
                    | "withdrawn"
                    | "queue_priority"
                    | "queue_paused"
                    | "queue_promoted"
                    | "checkpoint"
            ) {
                return;
            }
            (kind, &ev["data"])
        } else {
            return;
        };
        if let Some(at) = ev.get("at").and_then(Value::as_str) {
            meta.insert("updated_at".into(), json!(at));
        }
        if kind == "meta" {
            for k in [
                "title",
                "planner",
                "effort",
                "permission_mode",
                "document_id",
                "pinned",
                "archived",
            ] {
                if let Some(v) = data.get(k) {
                    let value = match (k, v.as_str()) {
                        ("planner", Some(s)) if s.starts_with("claude::") => {
                            json!(s.replacen("claude::", "manual::", 1))
                        }
                        _ => v.clone(),
                    };
                    meta.insert(k.into(), value);
                }
            }
        } else if matches!(meta["title"].as_str(), Some("新对话" | "新会话")) {
            let title = match kind {
                "turn_start" => data["message"]
                    .as_str()
                    .map(|m| m.trim().chars().take(28).collect::<String>()),
                "message" if data["role"] == "user" => data["content"]
                    .as_str()
                    .map(|m| m.chars().take(40).collect()),
                _ => None,
            };
            if let Some(title) = title.filter(|s| !s.is_empty()) {
                meta.insert("title".into(), Value::String(title));
            }
        }
    }

    fn sidebar_meta(&self) -> Value {
        let path = self.events_file();
        let stamp = LogStamp::read(&path);
        let cache = SIDEBAR.get_or_init(Mutex::default);
        if let Some((cached, value)) = cache.lock().unwrap().get(&path) {
            if Some(cached) == stamp.as_ref() {
                return value.clone();
            }
        }
        let mut meta = self.initial_meta();
        let Ok(file) = fs::File::open(&path) else {
            return Value::Object(meta);
        };
        for record in Self::read_events(file, 0) {
            let Ok(ev) = record else {
                return Value::Object(meta);
            };
            self.update_meta(&mut meta, &ev);
        }
        let result = Value::Object(meta);
        // No I/O under the cache lock. Don't cache a partial read across an append.
        if let Some(stamp) = stamp.filter(|s| Some(s) == LogStamp::read(&path).as_ref()) {
            let mut entries = cache.lock().unwrap();
            if entries.len() >= 1024 && !entries.contains_key(&path) {
                if let Some(key) = entries.keys().next().cloned() {
                    entries.remove(&key);
                }
            }
            entries.insert(path, (stamp, result.clone()));
        }
        result
    }

    pub fn snapshot(&self) -> Value {
        let mut meta = self.initial_meta();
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

        // Projects predating journals stored the default conversation in one array.
        let mut messages: Vec<Value> = if self.sid == "default" {
            fs::read(self.project.chat_history_path())
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut history = messages.clone();
        let mut queued: Vec<Value> = Vec::new();
        let mut unfinished: Option<Value> = None;

        for raw in self.iter_events(0) {
            self.update_meta(&mut meta, &raw);
            // Python journals use an envelope. Keep their message payloads intact,
            // including citations and tool results. Never rewrite the original log.
            let mut ev = raw;
            if ev.get("kind").is_none() {
                if ev["session_id"] != self.sid {
                    continue;
                }
                let mut data = ev["data"].clone();
                match ev["type"].as_str().unwrap_or("") {
                    "import" => {
                        if let Some(items) = data.as_array() {
                            messages = items.clone();
                            history = messages.clone();
                        }
                        continue;
                    }
                    "message" if data.is_object() => {
                        queued.retain(|q| q["id"] != ev["turn_id"]);
                        if data["role"] == "user" {
                            unfinished = Some(ev.clone());
                        } else {
                            unfinished = None;
                            if matches!(
                                data["status"].as_str(),
                                Some("cancelled" | "error" | "interrupted")
                            ) {
                                for q in &mut queued {
                                    q["paused"] = json!(true);
                                }
                            }
                        }
                        messages.push(data.clone());
                        history.push(data);
                        continue;
                    }
                    "meta" => continue,
                    "checkpoint" if data.is_object() => {
                        data["kind"] = json!("checkpoint");
                        data["archived_count"] = data["count"].clone();
                    }
                    "queued" if data.is_object() => {
                        data["kind"] = json!("queue_add");
                        data["queue_id"] = ev["turn_id"].clone();
                        data["permission_mode"] = data["permission"].clone();
                        data["effort"] = data["options"]["effort"].clone();
                    }
                    "withdrawn" => data = json!({"kind":"queue_remove","queue_id":ev["turn_id"]}),
                    "queue_priority" | "queue_promoted" => {
                        data = json!({"kind":"queue_prioritize","queue_id":ev["turn_id"],"resume":ev["type"] == "queue_promoted"});
                    }
                    "queue_paused" => {
                        if let Some(ids) = data["ids"].as_array() {
                            for q in &mut queued {
                                if ids.contains(&q["id"]) {
                                    q["paused"] = json!(true);
                                }
                            }
                        }
                        continue;
                    }
                    _ => continue,
                }
                data["at"] = ev["at"].clone();
                ev = data;
            }
            match ev.get("kind").and_then(Value::as_str).unwrap_or("") {
                "turn_start" => {
                    // Starting a queued turn consumes precisely that item in the same log record.
                    if let Some(id) = ev["queue_id"].as_str() {
                        queued.retain(|q| q["id"] != id);
                    }
                    let msg = json!({
                        "role": "user",
                        "job_id": ev["turn_id"],
                        "document_id": ev["document_id"],
                        "target_widget_id": ev["target_widget_id"],
                        "target_subcard": ev["target_subcard"],
                        "command_mode": ev["command_mode"],
                        "options": ev["options"],
                        "content": ev.get("message").cloned().unwrap_or(json!("")),
                        "image_ids": ev.get("image_ids").cloned().unwrap_or(json!([])),
                        "file_refs": ev.get("file_refs").cloned().unwrap_or(json!([])),
                        "at": ev.get("at").cloned().unwrap_or(json!("")),
                        "turn_id": ev.get("turn_id").cloned().unwrap_or(Value::Null),
                    });
                    messages.push(msg.clone());
                    history.push(msg);
                    unfinished = Some(ev.clone());
                }
                "turn_end" => {
                    if ev["status"].as_str().is_some_and(|s| s != "ok") {
                        for q in &mut queued {
                            q["paused"] = json!(true);
                        }
                    }
                    let content = ev
                        .get("assistant_message")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let msg = json!({
                        "role": "assistant",
                        "job_id": ev["turn_id"],
                        "document_id": ev["document_id"],
                        "goal_checklist": ev["goal_checklist"],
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
                        let archived = ev
                            .get("archived_count")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as usize;
                        let drop_n = archived.min(history.len());
                        let mut next = vec![summary.clone()];
                        next.extend_from_slice(&history[drop_n..]);
                        history = next;
                    }
                }
                "queue_paused" => {
                    for q in &mut queued {
                        q["paused"] = json!(true);
                    }
                }
                "queue_add" => {
                    ev["id"] = ev["queue_id"].clone();
                    queued.push(ev);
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
                        let mut item = queued.remove(pos);
                        if ev["resume"] == true {
                            item.as_object_mut().unwrap().remove("paused");
                        }
                        queued.insert(0, item);
                    }
                }
                _ => {}
            }
        }

        Value::Object(Map::from_iter([
            ("meta".into(), Value::Object(meta)),
            ("messages".into(), Value::Array(messages)),
            ("history".into(), Value::Array(history)),
            ("queued".into(), Value::Array(queued)),
            ("unfinished".into(), unfinished.unwrap_or(Value::Null)),
        ]))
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
        for key in ["pinned", "archived"] {
            if let Some(flag) = patch.get(key).and_then(Value::as_bool) {
                rec.insert(key.into(), json!(flag));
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

    pub fn adopt_document(&self, previous: &str, document_id: &str) -> HarnessResult<bool> {
        let _lock = self.writer_lock()?;
        if self.snapshot()["meta"]["document_id"]
            .as_str()
            .unwrap_or_default()
            != previous
        {
            return Ok(false);
        }
        if previous != document_id {
            self.append_locked(json!({"kind":"meta","document_id":document_id}))?;
        }
        Ok(true)
    }

    pub fn interrupt_unfinished(&self, unfinished: &Value) -> HarnessResult<()> {
        if self.sid == "new" || unfinished.is_null() {
            return Ok(());
        }
        let _lock = self.writer_lock()?;
        if self.snapshot()["unfinished"] != *unfinished {
            return Ok(());
        }
        self.append_locked(json!({
            "kind": "turn_end",
            "turn_id": unfinished["turn_id"],
            "document_id": unfinished["document_id"],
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
        before: &[Value],
        allow_appended: bool,
    ) -> HarnessResult<()> {
        if self.sid == "new" {
            return Ok(());
        }
        if archived_count == 0 || archived_count > before.len() {
            return Err(HarnessError::new("会话压缩范围无效"));
        }
        let _lock = self.writer_lock()?;
        let current = self.history();
        if !current.starts_with(before) || (!allow_appended && current.len() != before.len()) {
            return Err(HarnessError::revision_conflict(
                "会话历史已变化，请重新压缩。",
            ));
        }
        self.append_locked(json!({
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
        item.insert("id".into(), json!(qid));
        item.insert("queue_id".into(), json!(qid));
        item.insert("at".into(), json!(utc_now_iso()));
        let val = Value::Object(item);
        self.append(val.clone())?;
        Ok(val)
    }

    pub fn queued_item(&self, queue_id: &str) -> HarnessResult<Value> {
        self.validate_sid()?;
        self.snapshot()["queued"]
            .as_array()
            .and_then(|items| items.iter().find(|item| item["id"] == queue_id))
            .cloned()
            .ok_or_else(|| HarnessError::revision_conflict("消息已执行或已撤回"))
    }

    pub fn list(&self, current: Option<&Value>) -> Vec<Value> {
        let root = self.sessions_root();
        let mut out = Vec::new();
        let mut has_default = false;
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() || !p.join("events.jsonl").is_file() {
                    continue;
                }
                let Some(sid) = p.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if sid == "new" || !safe_sid_re().is_match(sid) {
                    continue;
                }
                has_default |= sid == "default";
                if sid == self.sid {
                    if let Some(view) = current {
                        out.push(view["meta"].clone());
                        continue;
                    }
                }
                out.push(Journal::new(self.project.clone(), sid).sidebar_meta());
            }
        }
        if !has_default && self.project.chat_history_path().is_file() {
            out.push(Journal::new(self.project.clone(), "default").sidebar_meta());
        }
        out.sort_by(|a, b| {
            let ta = a.get("updated_at").and_then(Value::as_str).unwrap_or("");
            let tb = b.get("updated_at").and_then(Value::as_str).unwrap_or("");
            b["pinned"]
                .as_bool()
                .cmp(&a["pinned"].as_bool())
                .then_with(|| tb.cmp(ta))
                .then_with(|| a["session_id"].as_str().cmp(&b["session_id"].as_str()))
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

    #[test]
    fn python_and_native_records_replay_together_without_rewriting() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let j = Journal::new(ws.init_project("mixed", None, "").unwrap(), "one");
        fs::create_dir_all(j.session_dir()).unwrap();
        let mut original = String::new();
        for (kind, data) in [
            (
                "meta",
                json!({"title":"旧会话","pinned":true, "planner":"claude::test"}),
            ),
            ("message", json!({"role":"user","content":"问题"})),
            (
                "message",
                json!({"role":"assistant","content":"回答","tool_calls":[1]}),
            ),
            (
                "checkpoint",
                json!({"summary":{"role":"system","content":"摘要"},"count":2}),
            ),
            ("queued", json!({"id":"q1","message":"下一条"})),
            ("queue_paused", json!({"ids":["q1"]})),
            ("queue_promoted", json!({})),
        ] {
            original.push_str(&format!(
                "{}\n",
                json!({"session_id":"one","type":kind,"data":data,"turn_id":"q1","at":"today"})
            ));
        }
        fs::write(j.events_file(), &original).unwrap();
        assert_ne!(j.queued_item("q1").unwrap()["paused"], true);
        j.update(json!({"archived":true}).as_object().unwrap())
            .unwrap();
        j.append(json!({"kind":"turn_start","message":"下一条","queue_id":"q1"}))
            .unwrap();
        let snap = j.snapshot();
        assert_eq!(snap["meta"]["title"], "旧会话");
        assert_eq!(snap["meta"]["planner"], "manual::test");
        assert_eq!(snap["meta"]["pinned"], true);
        assert_eq!(snap["meta"]["archived"], true);
        assert_eq!(snap["messages"][1]["tool_calls"], json!([1]));
        assert_eq!(snap["history"][0]["content"], "摘要");
        assert_eq!(snap["history"][1]["content"], "下一条");
        assert_eq!(snap["queued"], json!([]));
        assert!(fs::read_to_string(j.events_file())
            .unwrap()
            .starts_with(&original));
    }

    #[test]
    fn torn_utf8_tail_cannot_hide_later_writes_or_reuse_a_sequence() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let j = Journal::new(ws.init_project("torn", None, "").unwrap(), "one");
        fs::create_dir_all(j.session_dir()).unwrap();
        let mut damaged = br#"{"seq":12,"kind":"meta","title":"old"}"#.to_vec();
        damaged.extend_from_slice(b"\n{\"kind\":\"meta\",\"title\":\"\xe4\xb8");
        fs::write(j.events_file(), &damaged).unwrap();
        assert_eq!(
            j.append(json!({"kind":"meta", "title":"恢复"})).unwrap(),
            13
        );
        assert_eq!(j.events(12).len(), 1);
        assert_eq!(j.snapshot()["meta"]["title"], "恢复");
        assert!(fs::read(j.events_file()).unwrap().starts_with(&damaged));
    }

    #[test]
    fn concurrent_writers_serialize_sequences_and_consume_a_queue_item_once() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let j = Journal::new(ws.init_project("concurrent", None, "").unwrap(), "one");
        let q = j.enqueue_item(Map::new()).unwrap();
        let barrier = std::sync::Barrier::new(8);
        let attempts = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        j.append(json!({"kind":"meta","title":"update"})).unwrap();
                        j.append(json!({"kind":"queue_remove","queue_id":q["id"]}))
                    })
                })
                .collect();
            threads
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(attempts.iter().filter(|r| r.is_ok()).count(), 1);
        let events = j.events(0);
        assert_eq!(events.len(), 10);
        for (idx, event) in events.iter().enumerate() {
            assert_eq!(event["seq"], idx + 1);
        }
        assert_eq!(j.snapshot()["queued"], json!([]));
    }

    #[test]
    fn stale_recovery_compaction_and_document_adoption_preserve_newer_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let j = Journal::new(ws.init_project("recover", None, "").unwrap(), "one");
        j.append(json!({"kind":"turn_start","turn_id":"j1","message":"first"}))
            .unwrap();
        let unfinished = j.snapshot()["unfinished"].clone();
        j.interrupt_unfinished(&unfinished).unwrap();
        j.interrupt_unfinished(&unfinished).unwrap();
        let before = j.history();
        assert_eq!(before.len(), 2);
        assert_eq!(before[1]["status"], "interrupted");
        assert!(j.adopt_document("", "board1").unwrap());
        j.update(json!({"document_id":"board2"}).as_object().unwrap())
            .unwrap();
        assert!(!j.adopt_document("board1", "board3").unwrap());
        j.append(json!({"kind":"turn_start","turn_id":"j2","message":"new"}))
            .unwrap();
        j.interrupt_unfinished(&unfinished).unwrap();
        let summary = json!({"role":"assistant","content":"recap"});
        assert_eq!(
            j.checkpoint(summary.clone(), 2, &before, false)
                .unwrap_err()
                .status_code,
            409
        );
        j.checkpoint(summary.clone(), 2, &before, true).unwrap();
        assert_eq!(
            j.checkpoint(summary, 2, &before, true)
                .unwrap_err()
                .status_code,
            409
        );
        let snapshot = j.snapshot();
        assert_eq!(snapshot["meta"]["document_id"], "board2");
        assert_eq!(snapshot["messages"].as_array().unwrap().len(), 3);
        assert_eq!(snapshot["history"][0]["content"], "recap");
        assert_eq!(snapshot["history"][1]["content"], "new");
        assert_eq!(snapshot["unfinished"]["turn_id"], "j2");
    }

    #[test]
    fn sidebar_matches_mixed_history_and_tracks_external_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let j = Journal::new(ws.init_project("sidebar", None, "").unwrap(), "one");
        j.append(
            json!({"session_id":"one","type":"message","data":{"role":"user","content":"旧标题"}}),
        )
        .unwrap();
        j.append(json!({"kind":"meta","pinned":true})).unwrap();
        j.append(json!({"kind":"turn_end","assistant_message":"正文"}))
            .unwrap();
        assert_eq!(j.list(None)[0], j.snapshot()["meta"]);
        let mut cached = j.list(None);
        cached[0]["title"] = json!("只修改当前副本");
        assert_eq!(j.list(None)[0]["title"], "旧标题");
        let mut f = OpenOptions::new()
            .append(true)
            .open(j.events_file())
            .unwrap();
        writeln!(
            f,
            "{}",
            json!({"kind":"meta","title":"新标题","archived":true})
        )
        .unwrap();
        assert_eq!(j.list(None)[0]["title"], "新标题");
        assert_eq!(j.list(None)[0], j.snapshot()["meta"]);
        fs::write(
            j.events_file(),
            json!({"kind":"turn_start","message":"新日志"}).to_string(),
        )
        .unwrap();
        assert_eq!(j.list(None)[0]["title"], "新日志");
        fs::remove_file(j.events_file()).unwrap();
        assert!(j.list(None).is_empty());
    }
}
