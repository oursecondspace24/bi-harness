//! Background multi-workbench Agent Job Manager with live SSE streaming, catch-up events,
//! interactive `/grill-me` & `/plan` prompts, steering, and message queue.
//! Mirrors `bi_harness.agent.job_manager`.

use crate::llm_config::model_ref;
use crate::runner::{run_agent_turn_stream, TurnParams};
use crate::sessions::{permission, Journal};
use bih_core::{
    emit_event, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

pub struct AgentJob {
    pub job_id: String,
    pub project_id: String,
    pub session_id: String,
    pub started_at: String,
    state: Mutex<JobState>,
    events_tx: broadcast::Sender<(usize, Value)>,
}

struct JobState {
    status: String,
    document_id: String,
    finished_at: Option<String>,
    events: Vec<Value>,
    pending_prompts: HashMap<String, oneshot::Sender<Value>>,
    steering: Vec<String>,
    abort_handle: Option<tokio::task::AbortHandle>,
}

impl AgentJob {
    pub fn to_summary(&self) -> Value {
        let st = self.state.lock().unwrap();
        json!({
            "job_id": self.job_id,
            "project_id": self.project_id,
            "session_id": self.session_id,
            "status": st.status,
            "document_id": st.document_id,
            "started_at": self.started_at,
            "finished_at": st.finished_at,
            "event_count": st.events.len(),
        })
    }

    pub fn is_running(&self) -> bool {
        let st = self.state.lock().unwrap();
        st.finished_at.is_none() && st.status == "running"
    }

    pub fn events_slice(&self, after_seq: usize, limit: usize) -> (Vec<Value>, bool) {
        let st = self.state.lock().unwrap();
        let start = after_seq.min(st.events.len());
        let end = (start + limit).min(st.events.len());
        (st.events[start..end].to_vec(), end < st.events.len())
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(usize, Value)> {
        self.events_tx.subscribe()
    }

    fn push_event(&self, mut ev: Value) {
        let mut st = self.state.lock().unwrap();
        let seq = st.events.len();
        if let Some(obj) = ev.as_object_mut() {
            obj.insert("seq".into(), json!(seq));
            obj.insert("job_id".into(), json!(self.job_id));
        }
        if ev.get("type").and_then(Value::as_str) == Some("document_created") {
            if let Some(did) = ev.get("document_id").and_then(Value::as_str) {
                st.document_id = did.to_string();
            }
        }
        st.events.push(ev.clone());
        let _ = self.events_tx.send((seq, ev));
    }
}

#[derive(Default)]
pub struct JobManager {
    jobs: Mutex<HashMap<(String, String), Arc<AgentJob>>>,
}

pub struct StartJobOpts {
    pub message: String,
    pub image_ids: Vec<String>,
    pub file_refs: Vec<String>,
    pub llm_config: Option<Map<String, Value>>,
    pub permission_mode: Option<String>,
    pub command_mode: Option<String>,
    pub effort: Option<String>,
    pub target_widget_id: Option<String>,
    pub target_subcard: Option<Value>,
    pub revision: Option<String>,
    pub active_global_filters: Map<String, Value>,
    pub session_id: String,
    pub mode: String,
}

impl JobManager {
    pub fn get_job(&self, project_id: &str, session_id: &str) -> Option<Arc<AgentJob>> {
        self.jobs
            .lock()
            .unwrap()
            .get(&(project_id.to_string(), session_id.to_string()))
            .cloned()
    }

    pub fn get_job_summary(&self, project_id: &str, session_id: &str) -> Option<Value> {
        self.get_job(project_id, session_id).map(|j| j.to_summary())
    }

    pub fn list_jobs(&self) -> Vec<Value> {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .map(|j| j.to_summary())
            .collect()
    }

    pub fn running_jobs(&self) -> Vec<Value> {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .filter(|j| j.is_running())
            .map(|j| j.to_summary())
            .collect()
    }

    pub fn start_job(
        &self,
        ws: Workspace,
        project: ProjectPaths,
        opts: StartJobOpts,
    ) -> HarnessResult<Arc<AgentJob>> {
        let sid = if opts.session_id.is_empty() || opts.session_id == "new" {
            Uuid::new_v4().simple().to_string()
        } else {
            opts.session_id.clone()
        };

        if let Some(existing) = self.get_job(&project.project_id, &sid) {
            if existing.is_running() {
                return Err(HarnessError::new("该会话已有运行中的任务，请等待完成或发送引导消息。"));
            }
        }

        let journal = Journal::new(project.clone(), &sid);
        let snap = journal.snapshot();
        let meta = &snap["meta"];
        let history = snap["history"].as_array().cloned().unwrap_or_default();

        let (eff_perm, _) = permission(&project);
        let session_perm = meta
            .get("permission_mode")
            .and_then(Value::as_str)
            .filter(|m| matches!(*m, "strict" | "auto_write" | "full"))
            .map(String::from);
        let perm = opts.permission_mode.or(session_perm).unwrap_or(eff_perm);
        let eff = opts
            .effort
            .or_else(|| meta.get("effort").and_then(Value::as_str).map(String::from))
            .unwrap_or_else(|| "default".to_string());

        let llm_override = opts.llm_config.or_else(|| {
            meta.get("planner")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(model_ref)
        });

        let mut turn_scope = None;
        let mut effective_mode = opts.mode.clone();
        if let Some(ref twid) = opts.target_widget_id {
            effective_mode = "patch_widget".to_string();
            let mut scope_obj = Map::new();
            scope_obj.insert("target_widget_id".into(), json!(twid));
            if let Some(ref sub) = opts.target_subcard {
                scope_obj.insert("target_subcard".into(), sub.clone());
            }
            if let Some(ref rev) = opts.revision {
                scope_obj.insert("revision".into(), json!(rev));
            }
            scope_obj.insert(
                "active_global_filters".into(),
                Value::Object(opts.active_global_filters.clone()),
            );
            turn_scope = Some(Value::Object(scope_obj));
        }

        let mut cmd_mode = opts.command_mode.unwrap_or_else(|| "normal".to_string());
        let mut clean_msg = opts.message.trim().to_string();
        if let Some(rest) = clean_msg.strip_prefix("/plan") {
            cmd_mode = "plan".into();
            clean_msg = rest.trim().to_string();
        } else if let Some(rest) = clean_msg.strip_prefix("/grill-me") {
            cmd_mode = "grill".into();
            clean_msg = rest.trim().to_string();
        } else if let Some(rest) = clean_msg.strip_prefix("/goal") {
            cmd_mode = "goal".into();
            clean_msg = rest.trim().to_string();
        }

        let job_id = format!("job_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let _ = journal.append(json!({
            "kind": "turn_start",
            "turn_id": job_id,
            "message": opts.message,
            "image_ids": opts.image_ids,
            "file_refs": opts.file_refs,
        }));

        let (tx, _) = broadcast::channel(512);
        let job = Arc::new(AgentJob {
            job_id: job_id.clone(),
            project_id: project.project_id.clone(),
            session_id: sid.clone(),
            started_at: utc_now_iso(),
            state: Mutex::new(JobState {
                status: "running".into(),
                document_id: project.document_id.clone(),
                finished_at: None,
                events: Vec::new(),
                pending_prompts: HashMap::new(),
                steering: Vec::new(),
                abort_handle: None,
            }),
            events_tx: tx,
        });

        self.jobs
            .lock()
            .unwrap()
            .insert((project.project_id.clone(), sid.clone()), job.clone());

        let job_for_task = job.clone();
        let ws_for_task = ws.clone();
        let proj_for_task = project.clone();
        let sid_for_task = sid.clone();

        let handle = tokio::spawn(async move {
            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<Value>();
            let job_prompt = job_for_task.clone();
            let prompt_fn = Arc::new(move |kind: String, payload: Value| {
                let job_inner = job_prompt.clone();
                Box::pin(async move {
                    let pid = format!("prm_{}", &Uuid::new_v4().simple().to_string()[..10]);
                    let (ptx, prx) = oneshot::channel();
                    job_inner
                        .state
                        .lock()
                        .unwrap()
                        .pending_prompts
                        .insert(pid.clone(), ptx);
                    let mut ev = payload.as_object().cloned().unwrap_or_default();
                    ev.insert("type".into(), json!(kind));
                    ev.insert("prompt_id".into(), json!(pid));
                    job_inner.push_event(Value::Object(ev));
                    prx.await.unwrap_or_else(|_| json!({"cancelled": true}))
                }) as std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>>
            });

            let job_steer = job_for_task.clone();
            let steer_fn = Arc::new(move || {
                let mut st = job_steer.state.lock().unwrap();
                std::mem::take(&mut st.steering)
            });

            let runner_handle = tokio::spawn(run_agent_turn_stream(
                TurnParams {
                    workspace: ws_for_task.clone(),
                    project: proj_for_task.clone(),
                    session_id: sid_for_task.clone(),
                    job_id: job_for_task.job_id.clone(),
                    user_message: if clean_msg.is_empty() { opts.message.clone() } else { clean_msg },
                    image_ids: opts.image_ids,
                    file_refs: opts.file_refs,
                    effort: eff,
                    history,
                    llm_override,
                    permission_mode: perm,
                    mode: effective_mode,
                    command_mode: cmd_mode,
                    turn_scope,
                },
                ev_tx,
                Some(prompt_fn),
                Some(steer_fn),
            ));

            let mut final_done: Option<Value> = None;
            while let Some(ev) = ev_rx.recv().await {
                if ev.get("type").and_then(Value::as_str) == Some("done") {
                    final_done = Some(ev.clone());
                }
                if ev.get("type").and_then(Value::as_str) == Some("document_created") {
                    if let Some(did) = ev.get("document_id").and_then(Value::as_str) {
                        let _ = Journal::new(proj_for_task.clone(), &sid_for_task).adopt_document(did);
                    }
                }
                job_for_task.push_event(ev);
            }
            let _ = runner_handle.await;

            let done_val = final_done.unwrap_or_else(|| {
                json!({
                    "type": "done",
                    "status": "ok",
                    "assistant_message": "",
                    "tool_calls": [],
                    "at": utc_now_iso(),
                })
            });
            let status_str = done_val
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("ok")
                .to_string();
            let _ = Journal::new(proj_for_task.clone(), &sid_for_task).append(json!({
                "kind": "turn_end",
                "turn_id": job_for_task.job_id,
                "status": status_str,
                "assistant_message": done_val.get("assistant_message").cloned().unwrap_or(json!("")),
                "tool_calls": done_val.get("tool_calls").cloned().unwrap_or(json!([])),
                "model": done_val.get("model").cloned().unwrap_or(Value::Null),
            }));
            {
                let mut st = job_for_task.state.lock().unwrap();
                st.status = if status_str == "ok" { "completed".into() } else { status_str };
                st.finished_at = Some(utc_now_iso());
            }
            emit_event(
                &ws_for_task,
                "chat_updated",
                json!({"project_id": proj_for_task.project_id, "session_id": sid_for_task}),
            );
        });

        job.state.lock().unwrap().abort_handle = Some(handle.abort_handle());
        Ok(job)
    }

    pub fn submit_user_answer(
        &self,
        project_id: &str,
        session_id: &str,
        prompt_id: Option<&str>,
        answer: Value,
    ) -> HarnessResult<Value> {
        let job = self
            .get_job(project_id, session_id)
            .ok_or_else(|| HarnessError::not_found("当前会话无运行中任务"))?;
        let mut st = job.state.lock().unwrap();
        let tx = if let Some(pid) = prompt_id {
            st.pending_prompts.remove(pid)
        } else {
            st.pending_prompts
                .keys()
                .next()
                .cloned()
                .and_then(|k| st.pending_prompts.remove(&k))
        };
        let Some(sender) = tx else {
            return Err(HarnessError::not_found("交互问题已过期或已回答"));
        };
        let _ = sender.send(answer);
        Ok(json!({"status": "ok"}))
    }

    pub fn cancel_job(
        &self,
        project_id: &str,
        session_id: &str,
        job_id: Option<&str>,
    ) -> HarnessResult<Value> {
        let Some(job) = self.get_job(project_id, session_id) else {
            return Ok(json!({"status": "none"}));
        };
        if let Some(jid) = job_id {
            if job.job_id != jid {
                return Ok(json!({"status": "mismatch"}));
            }
        }
        {
            let mut st = job.state.lock().unwrap();
            if let Some(ah) = st.abort_handle.take() {
                ah.abort();
            }
            st.status = "cancelled".into();
            st.finished_at = Some(utc_now_iso());
            for (_, tx) in st.pending_prompts.drain() {
                let _ = tx.send(json!({"cancelled": true}));
            }
        }
        job.push_event(json!({
            "type": "done",
            "status": "cancelled",
            "assistant_message": "任务已取消。",
            "tool_calls": [],
            "at": utc_now_iso(),
        }));
        Ok(json!({"status": "cancelled", "job_id": job.job_id}))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enqueue(
        &self,
        _ws: &Workspace,
        project: &ProjectPaths,
        session_id: &str,
        message: &str,
        permission_mode: Option<String>,
        file_refs: Vec<String>,
        effort: Option<String>,
        target_widget_id: Option<String>,
        target_subcard: Option<Value>,
        revision: Option<String>,
    ) -> HarnessResult<Value> {
        let journal = Journal::new(project.clone(), session_id);
        let mut item = Map::new();
        item.insert("message".into(), json!(message));
        item.insert("file_refs".into(), json!(file_refs));
        if let Some(pm) = permission_mode {
            item.insert("permission_mode".into(), json!(pm));
        }
        if let Some(ef) = effort {
            item.insert("effort".into(), json!(ef));
        }
        if let Some(tw) = target_widget_id {
            item.insert("target_widget_id".into(), json!(tw));
        }
        if let Some(ts) = target_subcard {
            item.insert("target_subcard".into(), ts);
        }
        if let Some(rev) = revision {
            item.insert("revision".into(), json!(rev));
        }
        let queued = journal.enqueue_item(item)?;
        Ok(json!({"status": "ok", "queued": queued}))
    }

    pub fn withdraw(
        &self,
        project: &ProjectPaths,
        session_id: &str,
        queue_id: &str,
    ) -> HarnessResult<Value> {
        Journal::new(project.clone(), session_id).remove_queued(queue_id)?;
        Ok(json!({"status": "ok", "queue_id": queue_id}))
    }

    pub fn send_queued_now(
        &self,
        ws: Workspace,
        project: ProjectPaths,
        session_id: &str,
        queue_id: &str,
    ) -> HarnessResult<Value> {
        let journal = Journal::new(project.clone(), session_id);
        journal.prioritize_queued(queue_id)?;
        if self
            .get_job(&project.project_id, session_id)
            .is_some_and(|j| j.is_running())
        {
            return Ok(json!({"status": "prioritized", "queue_id": queue_id}));
        }
        if let Some(item) = journal.consume_queued()? {
            let job = self.start_job(
                ws,
                project,
                StartJobOpts {
                    message: item.get("message").and_then(Value::as_str).unwrap_or("").to_string(),
                    image_ids: Vec::new(),
                    file_refs: item
                        .get("file_refs")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                        .unwrap_or_default(),
                    llm_config: None,
                    permission_mode: item.get("permission_mode").and_then(Value::as_str).map(String::from),
                    command_mode: None,
                    effort: item.get("effort").and_then(Value::as_str).map(String::from),
                    target_widget_id: item.get("target_widget_id").and_then(Value::as_str).map(String::from),
                    target_subcard: item.get("target_subcard").cloned(),
                    revision: item.get("revision").and_then(Value::as_str).map(String::from),
                    active_global_filters: Map::new(),
                    session_id: session_id.to_string(),
                    mode: "full".into(),
                },
            )?;
            return Ok(json!({"status": "started", "job": job.to_summary()}));
        }
        Ok(json!({"status": "ok"}))
    }

    pub fn steer(
        &self,
        _ws: &Workspace,
        project: &ProjectPaths,
        session_id: &str,
        message: &str,
        file_refs: Vec<String>,
    ) -> HarnessResult<Value> {
        let Some(job) = self.get_job(&project.project_id, session_id) else {
            return Err(HarnessError::not_found("当前会话无运行中任务"));
        };
        if !job.is_running() {
            return Err(HarnessError::new("当前任务已结束"));
        }
        let full = if file_refs.is_empty() {
            message.to_string()
        } else {
            format!(
                "{message}\n用户引用的文件或目录：{}",
                serde_json::to_string(&file_refs).unwrap_or_default()
            )
        };
        job.state.lock().unwrap().steering.push(full);
        job.push_event(json!({"type": "steering_received", "message": message}));
        Ok(json!({"status": "ok", "job_id": job.job_id}))
    }
}

pub fn global_job_manager() -> &'static JobManager {
    static JM: OnceLock<JobManager> = OnceLock::new();
    JM.get_or_init(JobManager::default)
}
