//! Background multi-workbench Agent Job Manager with live SSE streaming, catch-up events,
//! interactive `/grill-me` & `/plan` prompts, steering, and message queue.
//! Mirrors `bi_harness.agent.job_manager`.

use crate::llm_config::{context_window_ref, model_ref, resolve_effective_llm_config};
use crate::runner::{run_agent_turn_stream, TurnParams};
use crate::sessions::{permission, Journal};
use bih_core::{
    emit_event, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, StateManager, Workspace,
};
use bih_page::{changes, PageManager};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

pub struct AgentJob {
    pub job_id: String,
    pub project_id: String,
    pub session_id: String,
    pub started_at: String,
    journal: Journal,
    project_title: String,
    user_message: String,
    command_mode: String,
    target_widget_id: Option<String>,
    state: Mutex<JobState>,
    events_tx: broadcast::Sender<(usize, Value)>,
}

struct JobState {
    status: String,
    document_id: String,
    finished_at: Option<String>,
    events: Vec<Value>,
    step_index: u64,
    model: Option<String>,
    goal_checklist: Value,
    pending_prompts: HashMap<String, oneshot::Sender<Value>>,
    steering: Vec<String>,
    // Only entries explicitly scheduled during this run can execute automatically.
    pending: VecDeque<String>,
    abort_handle: Option<tokio::task::AbortHandle>,
}

impl AgentJob {
    pub fn to_summary(&self) -> Value {
        self.summary_locked(&self.state.lock().unwrap())
    }

    fn summary_locked(&self, st: &JobState) -> Value {
        json!({
            "job_id": self.job_id,
            "project_id": self.project_id,
            "session_id": self.session_id,
            "status": st.status,
            "project_title": self.project_title,
            "user_message": self.user_message,
            "command_mode": self.command_mode,
            "target_widget_id": self.target_widget_id,
            "step_index": st.step_index,
            "max_turns": 40,
            "model": st.model,
            "goal_checklist": st.goal_checklist,
            "document_id": st.document_id,
            "started_at": self.started_at,
            "finished_at": st.finished_at,
            "event_count": st.events.len(),
        })
    }

    pub fn is_running(&self) -> bool {
        let st = self.state.lock().unwrap();
        st.finished_at.is_none()
    }

    pub fn events_slice(&self, after_seq: usize, limit: usize) -> (Vec<Value>, bool) {
        let st = self.state.lock().unwrap();
        let start = after_seq.min(st.events.len());
        let end = start.saturating_add(limit).min(st.events.len());
        (st.events[start..end].to_vec(), end < st.events.len())
    }

    pub fn last_event(&self) -> Option<Value> {
        self.state.lock().unwrap().events.last().cloned()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(usize, Value)> {
        self.events_tx.subscribe()
    }

    fn push_event(&self, ev: Value) {
        let mut st = self.state.lock().unwrap();
        if st.finished_at.is_none() {
            self.push_locked(&mut st, ev);
        }
    }

    fn push_locked(&self, st: &mut JobState, mut ev: Value) {
        // HTTP and SSE cursors both mean "last seen sequence", initially 0.
        let seq = st.events.len() + 1;
        let notify = matches!(
            ev["type"].as_str(),
            Some(
                "approval_required"
                    | "approval_resolved"
                    | "grill_question"
                    | "plan_approval"
                    | "user_prompt_resolved"
                    | "document_created"
                    | "done"
            )
        );
        match ev["type"].as_str() {
            Some("status") => {
                if let Some(step) = ev["step"].as_u64() {
                    st.step_index = step;
                }
                if let Some(model) = ev["model"].as_str() {
                    st.model = Some(model.to_owned());
                }
            }
            Some("goal_checklist") => st.goal_checklist = ev["items"].clone(),
            Some("approval_required") => st.status = "waiting_approval".into(),
            Some("grill_question" | "plan_approval") => st.status = "waiting_user".into(),
            Some("approval_resolved" | "user_prompt_resolved") => st.status = "running".into(),
            _ => {}
        }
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
        if notify {
            bih_core::global_event_bus().publish("agent_job_changed", self.summary_locked(st));
        }
    }
}

#[derive(Default, Clone)]
pub struct JobManager {
    jobs: Arc<Mutex<HashMap<(String, String), Arc<AgentJob>>>>,
    // Serialize the journal transition with the in-memory scheduler, never the model call.
    dispatch: Arc<Mutex<()>>,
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

fn effective_permission(project: &ProjectPaths, meta: &Value, requested: Option<String>) -> String {
    requested
        .as_deref()
        .into_iter()
        .chain(meta["permission_mode"].as_str())
        .find(|m| matches!(*m, "strict" | "auto_write" | "full"))
        .map(str::to_owned)
        .unwrap_or_else(|| permission(project).0)
}

fn queued_project(project: &ProjectPaths, item: &Value) -> HarnessResult<ProjectPaths> {
    match item["document_id"].as_str().filter(|id| !id.is_empty()) {
        Some(id) => bih_page::documents::document(project, id),
        None => Ok(project.with_document("")),
    }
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

    pub fn recover_if_idle(&self, journal: &Journal, unfinished: &Value) -> HarnessResult<()> {
        let _guard = self.dispatch.lock().unwrap();
        if !self
            .get_job(&journal.project.project_id, &journal.sid)
            .is_some_and(|job| job.is_running())
        {
            journal.interrupt_unfinished(unfinished)?;
        }
        Ok(())
    }

    pub fn start_job(
        &self,
        ws: Workspace,
        project: ProjectPaths,
        opts: StartJobOpts,
    ) -> HarnessResult<Arc<AgentJob>> {
        let _guard = self.dispatch.lock().unwrap();
        self.start_locked(ws, project, opts, None, VecDeque::new())
    }

    fn start_locked(
        &self,
        ws: Workspace,
        project: ProjectPaths,
        opts: StartJobOpts,
        queued: Option<&Value>,
        pending: VecDeque<String>,
    ) -> HarnessResult<Arc<AgentJob>> {
        if opts.message.trim().is_empty() {
            return Err(HarnessError::new("请输入消息"));
        }
        let sid = if opts.session_id.is_empty() || opts.session_id == "new" {
            Uuid::new_v4().simple().to_string()
        } else {
            opts.session_id.clone()
        };

        if let Some(existing) = self.get_job(&project.project_id, &sid) {
            if existing.is_running() {
                return Err(HarnessError::new(
                    "该会话已有运行中的任务，请等待完成或发送引导消息。",
                ));
            }
        }

        let journal = Journal::new(project.clone(), &sid);
        let mut snap = journal.snapshot();
        if !snap["unfinished"].is_null() {
            journal.interrupt_unfinished(&snap["unfinished"])?;
            snap = journal.snapshot();
        }
        let meta = &snap["meta"];
        let history = snap["history"].as_array().cloned().unwrap_or_default();

        let project = match meta["document_id"].as_str().filter(|id| !id.is_empty()) {
            Some(id) if queued.is_none() && project.document_id.is_empty() => {
                bih_page::documents::document(&project, id)?
            }
            _ => project,
        };
        let perm = effective_permission(&project, meta, opts.permission_mode);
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

        let planner = llm_override.as_ref().and_then(|cfg| {
            let model = cfg.get("model")?.as_str()?;
            Some(match cfg.get("provider_id").and_then(Value::as_str) {
                Some(provider) => format!("{provider}::{model}"),
                None => model.to_owned(),
            })
        });

        let mut turn_scope = None;
        let mut effective_mode = opts.mode.clone();
        if let Some(ref twid) = opts.target_widget_id {
            let current = changes::get_widget(&PageManager::new(&ws, project.clone()), twid)?;
            changes::check_revision(&current["widget"], opts.revision.as_deref())?;
            if let Some(expected) = queued.and_then(|q| q["subtree_revision"].as_str()) {
                if current["subtree_revision"] != expected {
                    return Err(HarnessError::revision_conflict(
                        "引用的子卡片已变更，请重新确认。",
                    ));
                }
            }
            effective_mode = "patch_widget".to_string();
            let mut scope_obj = Map::new();
            scope_obj.insert("target_widget_id".into(), json!(twid));
            if let Some(ref sub) = opts.target_subcard {
                scope_obj.insert("target_subcard".into(), sub.clone());
            }
            scope_obj.insert("revision".into(), current["revision"].clone());
            scope_obj.insert(
                "active_global_filters".into(),
                Value::Object(opts.active_global_filters.clone()),
            );
            turn_scope = Some(Value::Object(scope_obj));
        } else if !opts.active_global_filters.is_empty() {
            turn_scope = Some(json!({"active_global_filters": opts.active_global_filters}));
        }

        let (mode, clean_msg) = crate::slash::parse_mode(&opts.message)?;
        let cmd_mode = opts.command_mode.unwrap_or_else(|| mode.to_owned());

        let job_id = format!("job_{}", &Uuid::new_v4().simple().to_string()[..12]);
        journal.append(json!({
            "kind": "turn_start",
            "queue_id": queued.map(|q| &q["id"]),
            "turn_id": job_id,
            "document_id": project.document_id,
            "target_widget_id": opts.target_widget_id,
            "target_subcard": opts.target_subcard,
            "command_mode": cmd_mode,
            "options": {"planner": planner.as_deref().unwrap_or_default(), "effort": eff},
            "message": opts.message,
            "image_ids": opts.image_ids,
            "file_refs": opts.file_refs,
        }))?;

        let (tx, _) = broadcast::channel(512);
        let job = Arc::new(AgentJob {
            job_id: job_id.clone(),
            project_id: project.project_id.clone(),
            session_id: sid.clone(),
            started_at: utc_now_iso(),
            project_title: StateManager::new(project.clone()).load_state()["title"]
                .as_str()
                .unwrap_or(&project.project_id)
                .to_owned(),
            user_message: opts.message.clone(),
            command_mode: cmd_mode.clone(),
            target_widget_id: opts.target_widget_id.clone(),
            journal,
            state: Mutex::new(JobState {
                pending,
                status: "running".into(),
                document_id: project.document_id.clone(),
                finished_at: None,
                events: Vec::new(),
                step_index: 0,
                model: planner,
                goal_checklist: Value::Null,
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
        emit_event(&ws, "agent_job_changed", job.to_summary());

        let job_for_task = job.clone();
        let ws_for_task = ws.clone();
        let proj_for_task = project.clone();
        let sid_for_task = sid.clone();

        let manager = self.clone();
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
                })
                    as std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>>
            });

            let job_steer = job_for_task.clone();
            let steer_fn = Arc::new(move || {
                let mut st = job_steer.state.lock().unwrap();
                std::mem::take(&mut st.steering)
            });

            // Dropping the outer task must cancel its runner as well.
            let mut runner = tokio::task::JoinSet::new();
            runner.spawn(run_agent_turn_stream(
                TurnParams {
                    workspace: ws_for_task.clone(),
                    project: proj_for_task.clone(),
                    session_id: sid_for_task.clone(),
                    job_id: job_for_task.job_id.clone(),
                    user_message: if clean_msg.is_empty() {
                        opts.message.clone()
                    } else {
                        clean_msg
                    },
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
            while let Some(mut ev) = ev_rx.recv().await {
                if ev.get("type").and_then(Value::as_str) == Some("done") {
                    final_done = Some(ev);
                    continue;
                }
                if ev.get("type").and_then(Value::as_str) == Some("document_created") {
                    if let Some(did) = ev.get("document_id").and_then(Value::as_str) {
                        let previous = job_for_task.state.lock().unwrap().document_id.clone();
                        ev["adopted"] = json!(job_for_task
                            .journal
                            .adopt_document(&previous, did)
                            .unwrap_or(false));
                    }
                }
                job_for_task.push_event(ev);
            }
            let _ = runner.join_next().await;
            let _guard = manager.dispatch.lock().unwrap();
            if !job_for_task.is_running() {
                return;
            }

            let mut done_val = final_done.unwrap_or_else(|| {
                json!({
                    "type": "done",
                    "status": "error",
                    "assistant_message": "模型任务意外结束",
                    "tool_calls": [],
                    "at": utc_now_iso(),
                })
            });
            let status_str = done_val
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("ok")
                .to_string();
            let summary = job_for_task.to_summary();
            let saved = job_for_task.journal.append(json!({
                "kind": "turn_end",
                "turn_id": job_for_task.job_id,
                "document_id": summary["document_id"],
                "goal_checklist": summary["goal_checklist"],
                "status": status_str,
                "assistant_message": done_val.get("assistant_message").cloned().unwrap_or(json!("")),
                "tool_calls": done_val.get("tool_calls").cloned().unwrap_or(json!([])),
                "model": done_val.get("model").cloned().unwrap_or(Value::Null),
            }));
            let success = status_str == "ok" && saved.is_ok();
            let mut pending = {
                let mut st = job_for_task.state.lock().unwrap();
                if let Err(err) = saved {
                    done_val["status"] = json!("error");
                    done_val["assistant_message"] = json!(format!(
                        "{}\n\n会话保存失败：{}",
                        done_val["assistant_message"].as_str().unwrap_or_default(),
                        err.message
                    ));
                }
                st.status = if success {
                    "done".into()
                } else {
                    "error".into()
                };
                st.finished_at = Some(utc_now_iso());
                job_for_task.push_locked(&mut st, done_val);
                std::mem::take(&mut st.pending)
            };
            if success {
                while let Some(id) = pending.pop_front() {
                    if job_for_task.journal.queued_item(&id).is_err() {
                        continue;
                    }
                    let result = manager.start_queued_locked(
                        ws_for_task.clone(),
                        &job_for_task.journal,
                        &id,
                        pending,
                    );
                    if let Err(err) = result {
                        let _ = job_for_task
                            .journal
                            .append(json!({"kind":"queue_paused","reason":err.message}));
                    }
                    break;
                }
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
        let pid = prompt_id
            .map(String::from)
            .or_else(|| st.pending_prompts.keys().next().cloned())
            .ok_or_else(|| HarnessError::not_found("交互问题已过期或已回答"))?;
        let sender = st
            .pending_prompts
            .remove(&pid)
            .ok_or_else(|| HarnessError::not_found("交互问题已过期或已回答"))?;
        sender
            .send(answer)
            .map_err(|_| HarnessError::not_found("交互问题已过期或已回答"))?;
        job.push_locked(
            &mut st,
            json!({"type":"user_prompt_resolved", "prompt_id":pid}),
        );
        Ok(json!({"status": "ok"}))
    }

    pub fn cancel_job(
        &self,
        project_id: &str,
        session_id: &str,
        job_id: Option<&str>,
    ) -> HarnessResult<Value> {
        let _guard = self.dispatch.lock().unwrap();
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
            if st.finished_at.is_some() {
                return Ok(json!({"status":"none"}));
            }
            st.pending.clear();
            if let Some(ah) = st.abort_handle.take() {
                ah.abort();
            }
            st.status = "cancelling".into();
            for (_, tx) in st.pending_prompts.drain() {
                let _ = tx.send(json!({"cancelled": true}));
            }
        }
        let mut st = job.state.lock().unwrap();
        let saved = job.journal.append(json!({
            "kind":"turn_end", "turn_id":job.job_id, "status":"cancelled",
            "document_id": st.document_id, "assistant_message":"任务已取消。"
        }));
        st.status = "cancelled".into();
        st.finished_at = Some(utc_now_iso());
        job.push_locked(
            &mut st,
            json!({
                "type": "done",
                "status": "cancelled",
                "assistant_message": "任务已取消。",
                "tool_calls": [],
                "at": utc_now_iso(),
            }),
        );
        saved?;
        Ok(json!({"status": "cancelled", "job_id": job.job_id}))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enqueue(
        &self,
        ws: &Workspace,
        project: &ProjectPaths,
        session_id: &str,
        message: &str,
        permission_mode: Option<String>,
        file_refs: Vec<String>,
        effort: Option<String>,
        target_widget_id: Option<String>,
        target_subcard: Option<Value>,
        revision: Option<String>,
        active_global_filters: Map<String, Value>,
    ) -> HarnessResult<Value> {
        let _guard = self.dispatch.lock().unwrap();
        if message.trim().is_empty() {
            return Err(HarnessError::new("请输入消息"));
        }
        crate::slash::parse_mode(message)?;
        let job = self
            .get_job(&project.project_id, session_id)
            .filter(|j| j.is_running())
            .ok_or_else(|| HarnessError::revision_conflict("当前会话已空闲，请直接发送"))?;
        let journal = &job.journal;
        let meta = &journal.snapshot()["meta"];
        let project = if project.document_id.is_empty() {
            queued_project(project, meta)?
        } else {
            project.clone()
        };
        let perm = effective_permission(&project, meta, permission_mode);
        let effort = effort
            .as_deref()
            .or_else(|| meta["effort"].as_str())
            .unwrap_or("default");
        let planner = meta["planner"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| context_window_ref(resolve_effective_llm_config(Some(ws), None).as_ref()))
            .unwrap_or_default();
        let mut item = Map::new();
        item.insert("document_id".into(), json!(project.document_id));
        item.insert("message".into(), json!(message));
        item.insert("file_refs".into(), json!(file_refs));
        // Keep the Python and native keys in sync for withdrawal and replay.
        item.insert("permission".into(), json!(perm));
        item.insert("permission_mode".into(), json!(perm));
        item.insert(
            "options".into(),
            json!({"planner":planner, "effort":effort}),
        );
        item.insert("target_widget_id".into(), json!(target_widget_id));
        item.insert("effort".into(), json!(effort));
        item.insert(
            "active_global_filters".into(),
            Value::Object(active_global_filters),
        );
        if let Some(tw) = target_widget_id {
            let current = changes::get_widget(&PageManager::new(ws, project), &tw)?;
            changes::check_revision(&current["widget"], revision.as_deref())?;
            item.insert("revision".into(), current["revision"].clone());
            item.insert(
                "subtree_revision".into(),
                current["subtree_revision"].clone(),
            );
            if let Some(ts) = target_subcard {
                item.insert("target_subcard".into(), ts);
            }
        }
        let queued = journal.enqueue_item(item)?;
        job.state
            .lock()
            .unwrap()
            .pending
            .push_back(queued["id"].as_str().unwrap().to_owned());
        Ok(json!({"status": "ok", "queued": queued}))
    }

    pub fn withdraw(
        &self,
        project: &ProjectPaths,
        session_id: &str,
        queue_id: &str,
    ) -> HarnessResult<Value> {
        let _guard = self.dispatch.lock().unwrap();
        let journal = Journal::new(project.clone(), session_id);
        let mut item = journal.queued_item(queue_id)?;
        journal.append(json!({"kind":"queue_remove","queue_id":queue_id}))?;
        if let Some(job) = self.get_job(&project.project_id, session_id) {
            job.state
                .lock()
                .unwrap()
                .pending
                .retain(|id| id != queue_id);
        }
        item["status"] = json!("ok");
        Ok(item)
    }

    pub fn send_queued_now(
        &self,
        ws: Workspace,
        project: ProjectPaths,
        session_id: &str,
        queue_id: &str,
    ) -> HarnessResult<Value> {
        let _guard = self.dispatch.lock().unwrap();
        let journal = Journal::new(project, session_id);
        if let Some(job) = self
            .get_job(&journal.project.project_id, session_id)
            .filter(|j| j.is_running())
        {
            queued_project(&journal.project, &journal.queued_item(queue_id)?)?;
            journal.append(json!({"kind":"queue_prioritize","queue_id":queue_id}))?;
            let mut st = job.state.lock().unwrap();
            st.pending.retain(|id| id != queue_id);
            st.pending.push_front(queue_id.to_owned());
            return Ok(json!({"status":"prioritized","queued":true,"queue_id":queue_id}));
        }
        let job = self.start_queued_locked(ws, &journal, queue_id, VecDeque::new())?;
        Ok(json!({"status":"started","queued":false,"job":job.to_summary()}))
    }

    fn start_queued_locked(
        &self,
        ws: Workspace,
        journal: &Journal,
        queue_id: &str,
        pending: VecDeque<String>,
    ) -> HarnessResult<Arc<AgentJob>> {
        let item = journal.queued_item(queue_id)?;
        let project = queued_project(&journal.project, &item)?;
        self.start_locked(
            ws,
            project,
            StartJobOpts {
                message: item
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                image_ids: Vec::new(),
                file_refs: item
                    .get("file_refs")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default(),
                llm_config: item["options"]["planner"].as_str().map(model_ref),
                permission_mode: item
                    .get("permission_mode")
                    .and_then(Value::as_str)
                    .map(String::from),
                command_mode: None,
                effort: item.get("effort").and_then(Value::as_str).map(String::from),
                target_widget_id: item
                    .get("target_widget_id")
                    .and_then(Value::as_str)
                    .map(String::from),
                target_subcard: item.get("target_subcard").filter(|v| !v.is_null()).cloned(),
                revision: item
                    .get("revision")
                    .and_then(Value::as_str)
                    .map(String::from),
                active_global_filters: item["active_global_filters"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
                session_id: journal.sid.clone(),
                mode: "full".into(),
            },
            Some(&item),
            pending,
        )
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
        let mut state = job.state.lock().unwrap();
        if state.finished_at.is_some() || state.status == "cancelling" {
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
        state.steering.push(full);
        job.push_locked(
            &mut state,
            json!({"type": "steering_received", "message": message}),
        );
        Ok(json!({"status": "ok", "job_id": job.job_id}))
    }
}

pub fn global_job_manager() -> &'static JobManager {
    static JM: OnceLock<JobManager> = OnceLock::new();
    JM.get_or_init(JobManager::default)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn queued_turn_keeps_model_board_filters_and_widget_version() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let p = ws.init_project("frozen", None, "").unwrap();
        let widgets = [json!({"id":"w_text", "type":"text", "title":"销售", "text":"原始"})];
        let board =
            bih_page::documents::create_draft(&ws, &p, None, &[], Some(&widgets), false).unwrap();
        let j = Journal::new(p.clone(), "one");
        let manager = JobManager::default();
        let send = |id: &str| manager.send_queued_now(ws.clone(), p.clone(), "one", id);
        let first = j
            .enqueue_item(json!({"message":"first"}).as_object().unwrap().clone())
            .unwrap();
        send(first["id"].as_str().unwrap()).unwrap();
        j.update(
            json!({
                "document_id":board["document_id"], "planner":"manual::alpha",
                "effort":"high","permission_mode":"auto_write"
            })
            .as_object()
            .unwrap(),
        )
        .unwrap();
        let filters = json!({"region":["华北"]});
        let enqueue = |revision| {
            manager.enqueue(
                &ws,
                &p,
                "one",
                "second",
                None,
                vec![],
                None,
                Some("w_text".into()),
                None,
                revision,
                filters.as_object().unwrap().clone(),
            )
        };
        assert_eq!(enqueue(Some("stale".into())).unwrap_err().status_code, 409);
        let second = enqueue(None).unwrap();
        let qid = second["queued"]["id"].as_str().unwrap();
        j.update(json!({
            "document_id":null, "planner":"manual::beta", "effort":"low","permission_mode":"strict"
        }).as_object().unwrap()).unwrap();
        manager.cancel_job("frozen", "one", None).unwrap();
        let frozen = j.queued_item(qid).unwrap();
        assert_eq!(frozen["active_global_filters"], filters);
        assert_eq!(frozen["permission"], "auto_write");
        assert_eq!(frozen["options"]["planner"], "manual::alpha");
        assert!(frozen["revision"].is_string());
        let job = &send(qid).unwrap()["job"];
        assert_eq!(job["document_id"], board["document_id"]);
        assert_eq!(job["model"], "manual::alpha");
        let user = &j.history()[2];
        assert_eq!(user["job_id"], job["job_id"]);
        assert_eq!(user["options"], frozen["options"]);
        assert_eq!(user["target_widget_id"], "w_text");
        manager.cancel_job("frozen", "one", None).unwrap();
    }

    #[tokio::test]
    async fn event_cursors_survive_receiver_lag_and_terminal_event_is_last() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let p = ws.init_project("cursor", None, "").unwrap();
        let j = Journal::new(p.clone(), "one");
        let manager = JobManager::default();
        let first = j
            .enqueue_item(json!({"message":"hello"}).as_object().unwrap().clone())
            .unwrap();
        manager
            .send_queued_now(ws, p, "one", first["id"].as_str().unwrap())
            .unwrap();
        let job = manager.get_job("cursor", "one").unwrap();
        let mut rx = job.subscribe();
        job.push_event(json!({"type":"approval_required"}));
        assert_eq!(job.to_summary()["status"], "waiting_approval");
        assert!(job.is_running());
        assert_eq!(rx.try_recv().unwrap().0, 1);
        job.push_event(json!({"type":"approval_resolved"}));
        for _ in 0..10000 {
            job.push_event(json!({"type":"assistant_delta","delta":"x"}));
        }
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
        manager.cancel_job("cursor", "one", None).unwrap();
        job.push_event(json!({"type":"late"}));
        let mut cursor = 0;
        loop {
            let (batch, more) = job.events_slice(cursor, 128);
            for ev in batch {
                cursor += 1;
                assert_eq!(ev["seq"], cursor);
                assert_eq!(ev["job_id"], job.job_id);
            }
            if !more {
                break;
            }
        }
        assert_eq!(cursor, 10003);
        assert_eq!(job.last_event().unwrap()["type"], "done");
        assert_eq!(j.history()[1]["status"], "cancelled");
        assert!(!job.is_running());
    }

    // The single-thread runtime never yields to a model request in this test.
    #[tokio::test]
    async fn dispatch_and_withdraw_only_consume_the_requested_item() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(tmp.path()));
        let p = ws.init_project("scheduler", None, "").unwrap();
        let j = Journal::new(p.clone(), "one");
        let manager = JobManager::default();
        let queue = |message: &str| {
            let mut item = Map::new();
            item.insert("message".into(), json!(message));
            let record = j.enqueue_item(item).unwrap();
            assert_eq!(record["id"], record["queue_id"]);
            record["id"].as_str().unwrap().to_owned()
        };
        let first = queue("first");
        let second = queue("second");
        let send = |id: &str| manager.send_queued_now(ws.clone(), p.clone(), "one", id);
        assert_eq!(send("undefined").unwrap_err().status_code, 409);
        assert_eq!(send(&second).unwrap()["queued"], false);
        assert_eq!(j.history()[0]["content"], "second");
        assert_eq!(j.snapshot()["queued"][0]["id"], first);
        assert_eq!(send(&second).unwrap_err().status_code, 409);

        let third = manager
            .enqueue(
                &ws,
                &p,
                "one",
                "third",
                None,
                vec!["sales.csv".into()],
                None,
                None,
                None,
                None,
                Map::new(),
            )
            .unwrap()["queued"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(send(&first).unwrap()["queued"], true);
        let job = manager.get_job("scheduler", "one").unwrap();
        assert_eq!(job.state.lock().unwrap().pending.front(), Some(&first));
        let item = manager.withdraw(&p, "one", &third).unwrap();
        assert_eq!(item["file_refs"], json!(["sales.csv"]));
        assert_eq!(
            manager.withdraw(&p, "one", &third).unwrap_err().status_code,
            409
        );
        assert_eq!(job.state.lock().unwrap().pending.len(), 1);
        manager.cancel_job("scheduler", "one", None).unwrap();
        assert_eq!(j.snapshot()["queued"][0]["paused"], true);
        assert!(j.snapshot()["unfinished"].is_null());
    }
}
