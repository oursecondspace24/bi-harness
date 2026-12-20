"""Session-isolated tasks with durable event history and live SSE replay."""

from __future__ import annotations

import asyncio
import threading
import uuid
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable

from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.agent.llm_config import catalog, check_effort, model_ref
from bi_harness.agent.sessions import (
    Journal,
    QueueConsumed,
    current_permission,
    current_session,
    permission,
)
from bi_harness.agent.slash import MODES, prompt_tokens
from bi_harness.agent.tool_history import display_text, recovery_fields, tool_history
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.state import StateManager
from bi_harness.core.storage import RevisionConflict
from bi_harness.core.workspace import (
    ProjectPaths,
    Workspace,
    ensure_project_runtime_initialized,
    utc_now_iso,
)
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import changes, documents
from bi_harness.page.manager import PageManager

TERMINAL_STATUSES = {"done", "error", "cancelled"}


def _turn_options(ws, meta, effort, *, resolve_model=True):
    opts = {"planner": meta["planner"], "effort": check_effort(effort if effort is not None else meta["effort"])}
    if resolve_model and not opts["planner"]:
        opts["planner"] = next((p["id"] + "::" + m for p in catalog(ws) for m in p["models"] if m), "")
    return opts


def parse_slash_command(raw_message: str) -> tuple[str, str]:
    """Detect Harness commands, including command tokens selected inside a prompt.

    `/plan`, `/grill-me`, and `/goal` are composer tokens and can appear anywhere
    in the prompt. `/compact` and `/btw` remain leading-only commands because
    they dispatch separate actions in the client.
    """
    text = (raw_message or "").strip()
    lower = text.lower()
    for prefix, mode in (("/compact", "compact"), ("/btw", "btw")):
        if lower == prefix or lower.startswith(prefix + " ") or lower.startswith(prefix + "\n"):
            rest = text[len(prefix) :].strip()
            return mode, rest

    matches = [token for token in prompt_tokens(text) if token[3].lower() in MODES]
    if len(matches) > 1:
        raise HarnessError("一条消息只能使用一个模式指令（/plan、/grill-me 或 /goal）。")
    if matches:
        match = matches[0]
        mode = MODES[match[3].lower()]
        # Remove the selected token from the actual user instruction while
        # preserving its preceding separator and the rest of the prompt.
        start, end = match.span(2)
        if end < len(text) and text[end] in " \t":
            end += 1
        cleaned = (text[:start] + text[end:]).strip()
        return mode, cleaned
    return "normal", text


@dataclass
class PendingUserPrompt:
    prompt_id: str
    project_id: str
    kind: str  # "grill_question" | "plan_approval"
    payload: dict[str, Any]
    created_at: str = field(default_factory=utc_now_iso)
    event: asyncio.Event = field(default_factory=asyncio.Event)
    answer: dict[str, Any] | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "prompt_id": self.prompt_id,
            "project_id": self.project_id,
            "kind": self.kind,
            "payload": self.payload,
            "created_at": self.created_at,
        }


@dataclass
class AgentJob:
    job_id: str
    project_id: str
    project_title: str
    user_message: str
    command_mode: str = "normal"
    status: str = "running"  # running | waiting_approval | waiting_user | done | error | cancelled
    started_at: str = field(default_factory=utc_now_iso)
    finished_at: str | None = None
    step_index: int = 0
    max_turns: int | None = None
    model: str = ""
    effort: str = "default"
    goal_checklist: list[dict[str, Any]] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)
    pending_steering: list[str] = field(default_factory=list)
    accept_steering: bool = True
    steering_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    target_widget_id: str | None = None
    target_subcard: dict[str, str] | None = None
    session_id: str = "default"
    journal: Journal | None = None
    partial: bool = False
    cancel_requested: bool = False
    task: asyncio.Task[Any] | None = None
    pending_prompt: PendingUserPrompt | None = None

    def push_event(self, ev: dict[str, Any]) -> dict[str, Any]:
        stamped = {
            **ev,
            "seq": len(self.events) + 1,
            "job_id": self.job_id,
            "project_id": self.project_id,
            "at": ev.get("at") or utc_now_iso(),
        }
        stamped["session_id"] = self.session_id
        if self.journal and ev.get("type") not in {
            "assistant_delta",
            "reasoning_delta",
            "context_usage",
            "status",
            "done",
            "cancelled",
        }:
            fields = (
                "type",
                "tool",
                "ok",
                "category",
                "prompt_id",
                "kind",
                "decision",
                "state",
                "model",
                "usage",
                "message",
                "effort",
            )
            activity = {k: ev[k] for k in fields if k in ev}
            activity.update(recovery_fields(ev))
            self.journal.append("activity", activity, self.job_id)
        self.events.append(stamped)
        self.changed.set()
        return stamped

    def close_subscribers(self) -> None:
        self.changed.set()

    def to_summary(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "project_id": self.project_id,
            "project_title": self.project_title,
            "document_id": self.journal.project.document_id if self.journal else "",
            "target_widget_id": self.target_widget_id,
            "target_subcard": self.target_subcard,
            "session_id": self.session_id,
            "partial": self.partial,
            "status": self.status,
            "command_mode": self.command_mode,
            "user_message": self.user_message[:140],
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "step_index": self.step_index,
            "max_turns": self.max_turns,
            "model": self.model,
            "effort": self.effort,
            "event_count": len(self.events),
            "pending_prompt": self.pending_prompt.to_public() if self.pending_prompt else None,
            "goal_checklist": self.goal_checklist,
        }


class AgentJobManager:
    """Run sessions concurrently, but dispatch at most one turn per project/session."""

    def __init__(self) -> None:
        self._jobs: dict[str, AgentJob] = {}
        self.queue = {}

    @staticmethod
    def key(project_id, session_id):
        return project_id if session_id == "default" else f"{project_id}:{session_id}"

    @staticmethod
    def _clean_subcard(raw: Any) -> dict[str, str] | None:
        if not isinstance(raw, dict):
            return None
        sid = str(raw.get("id") or "").strip()[:120]
        title = str(raw.get("title") or sid).strip()[:120]
        if not sid and not title:
            return None
        out: dict[str, str] = {"id": sid or title, "title": title or sid}
        summary = str(raw.get("summary") or "").strip()[:800]
        if summary:
            out["summary"] = summary
        return out

    def enqueue(
        self,
        ws,
        project,
        sid,
        message,
        override=None,
        *,
        file_refs=None,
        effort=None,
        filters=None,
        target_widget_id=None,
        target_subcard=None,
        revision=None,
    ):
        key = self.key(project.project_id, sid)
        if not isinstance(message, str) or not message.strip():
            raise HarnessError("请输入消息")
        parse_slash_command(message)
        job = self._jobs.get(key)
        if not job or job.status in TERMINAL_STATUSES or job.cancel_requested:
            raise RevisionConflict("当前会话已空闲，请直接发送")
        meta = Journal(project, sid).view()["meta"]
        if not project.document_id and meta["document_id"]:
            project = documents.document(project, meta["document_id"])
        if filters is not None and not isinstance(filters, dict):
            raise HarnessError("看板筛选条件必须是对象")
        opts = _turn_options(ws, meta, effort)
        if target_widget_id:
            item = changes.get_widget(PageManager(ws, project), target_widget_id)
            changes.check_revision(item["widget"], revision)
            revision = item["revision"]
        clean_subcard = self._clean_subcard(target_subcard) if target_widget_id else None
        qid = uuid.uuid4().hex
        record = {
            "id": qid,
            "message": message,
            "permission": permission(project, override)[0],
            "document_id": project.document_id,
            "active_global_filters": deepcopy(filters or {}),
            "target_widget_id": target_widget_id,
            "target_subcard": clean_subcard,
            "revision": revision,
            "subtree_revision": item["subtree_revision"] if target_widget_id else None,
            "file_refs": DirectorySandbox(ws, project).file_references(file_refs),
            "options": opts,
        }
        Journal(project, sid).append("queued", record, qid)
        self.queue.setdefault(key, []).append((ws, project, sid, record))
        return record

    def withdraw(self, project, sid, qid):
        key = self.key(project.project_id, sid)
        record = Journal(project, sid).consume_queued(qid)
        if key in self.queue:
            self.queue[key] = [item for item in self.queue[key] if item[3]["id"] != qid]
        return record

    def send_queued_now(self, ws, project, sid, qid):
        """Dispatch a queued message immediately, or make it next after the active turn."""
        key = self.key(project.project_id, sid)
        journal = Journal(project, sid)
        pending = next((q for q in journal.view()["queued"] if q["id"] == qid), None)
        if pending is None:
            raise QueueConsumed("消息已执行或已撤回")

        job = self._jobs.get(key)
        active = job and job.status not in TERMINAL_STATUSES
        if active and job.cancel_requested:
            raise RevisionConflict("当前任务正在停止，请稍后再发送。")
        item_project = (
            documents.document(project, pending["document_id"])
            if pending.get("document_id")
            else project
        )
        item = dict(pending)
        item.pop("paused", None)
        if active:
            # The journal includes pending work from earlier runs. Only schedule
            # this request, preserving other explicit sends and the live FIFO.
            journal.prioritize_queued(qid)
            item["_direct_send"] = True
            self.queue[key] = [(ws, item_project, sid, item)] + [
                entry for entry in self.queue.get(key, []) if entry[3]["id"] != qid
            ]
            return {"ok": True, "queued": True, "queue_id": qid, "notice": "当前任务结束后优先发送"}

        # Leave the durable queue entry (including its paused marker) intact
        # until start_job has completed all validation and consumes it.
        started = self.start_job(
            ws,
            item_project,
            session_id=sid,
            message=item["message"],
            queued_id=qid,
            queued_direct=True,
            permission_mode=item["permission"],
            file_refs=item.get("file_refs") or [],
            target_widget_id=item.get("target_widget_id"),
            target_subcard=item.get("target_subcard"),
            revision=item.get("revision"),
            subtree_revision=item.get("subtree_revision"),
            filters=item.get("active_global_filters"),
            frozen_options=item.get("options"),
        )
        return {"ok": True, "queued": False, "job": started.to_summary()}

    def steer(self, ws, project, sid, message, *, file_refs=None, document_id=None):
        """Add a user instruction to an active job for its next model interaction."""
        if not isinstance(message, str) or not message.strip():
            raise HarnessError("请输入消息")
        job = self._jobs.get(self.key(project.project_id, sid))
        if not job:
            raise RevisionConflict("当前任务已结束，请直接发送")
        with job.steering_lock:
            if (
                job.journal is None
                or not job.accept_steering
                or job.status in TERMINAL_STATUSES
                or job.cancel_requested
            ):
                raise RevisionConflict("当前任务已结束，请直接发送")
            # The session may have switched boards while the job kept running.
            # An omitted document targets the job; an explicit unbinding ("")
            # is a distinct destination, not a request to use the session's board.
            project = job.journal.project
            if document_id is not None and document_id != project.document_id:
                raise RevisionConflict("当前看板与运行任务的看板不同，请切回任务看板或改为排队发送。")
            refs = DirectorySandbox(ws, project).file_references(file_refs)
            text = message.strip()
            if refs:
                text += "\n\n引用文件：" + "、".join(refs)
            job.journal.append(
                "message",
                {
                    "role": "user",
                    "job_id": job.job_id,
                    "document_id": project.document_id,
                    "target_widget_id": job.target_widget_id,
                    "content": message.strip(),
                    "file_refs": refs,
                    "command_mode": "normal",
                    "options": {"planner": job.model, "effort": job.effort},
                    "at": utc_now_iso(),
                },
                job.job_id,
            )
            job.pending_steering.append(text)
            job.push_event({"type": "steering_received", "message": message.strip()})
        emit_event(ws, "chat_updated", {"project_id": project.project_id, "session_id": sid})
        return {"ok": True, "job_id": job.job_id}

    def _advance(self, key):
        while self.queue.get(key):
            ws, p, sid, item = self.queue[key][0]
            try:
                if p.document_id:
                    p = documents.document(p, p.document_id)
                self.start_job(
                    ws,
                    p,
                    session_id=sid,
                    message=item["message"],
                    queued_id=item["id"],
                    permission_mode=item["permission"],
                    file_refs=item["file_refs"],
                    target_widget_id=item["target_widget_id"],
                    target_subcard=item.get("target_subcard"),
                    revision=item["revision"],
                    subtree_revision=item.get("subtree_revision"),
                    filters=item.get("active_global_filters"),
                    frozen_options=item["options"],
                    queued_direct=bool(item.get("_direct_send")),
                )
            except QueueConsumed:
                self.queue[key].pop(0)
                continue
            except Exception:
                # Do not let a later, unrelated turn silently retry a failed dispatch.
                ids = [entry[3]["id"] for entry in self.queue.pop(key)]
                Journal(p, sid).append("queue_paused", {"ids": ids}, item["id"])
                return
            self.queue[key].pop(0)
            return
        self.queue.pop(key, None)

    def get_job(self, project_id: str, session_id="default") -> AgentJob | None:
        return self._jobs.get(self.key(project_id, session_id))

    def get_job_summary(self, project_id: str, session_id="default") -> dict[str, Any] | None:
        job = self._jobs.get(self.key(project_id, session_id))
        return job.to_summary() if job else None

    def list_jobs(self) -> list[dict[str, Any]]:
        return [j.to_summary() for j in self._jobs.values()]

    def running_jobs(self) -> list[dict[str, Any]]:
        return [j.to_summary() for j in self._jobs.values() if j.status not in TERMINAL_STATUSES]

    def _broadcast_status(self, workspace: Workspace, job: AgentJob) -> None:
        emit_event(workspace, "agent_job_changed", job.to_summary())

    def start_job(
        self,
        workspace: Workspace,
        project: ProjectPaths,
        *,
        message: str,
        image_ids: list[str] | None = None,
        file_refs: list[str] | None = None,
        effort: str | None = None,
        llm_config: dict[str, Any] | None = None,
        permission_mode: str | None = None,
        command_mode: str | None = None,
        mode: str = "full",
        target_widget_id: str | None = None,
        target_subcard: dict[str, Any] | None = None,
        filters: dict | None = None,
        revision: str | None = None,
        subtree_revision: str | None = None,
        session_id: str = "default",
        queued_id=None,
        queued_direct=False,
        frozen_options=None,
        runner_fn: Callable[..., AsyncIterator[dict[str, Any]]] | None = None,
    ) -> AgentJob:
        if not isinstance(message, str) or not message.strip():
            raise HarnessError("请输入消息")
        if session_id == "new":
            raise HarnessError("请先创建会话再发送消息")
        key = self.key(project.project_id, session_id)
        existing = self._jobs.get(key)
        if existing and existing.status not in TERMINAL_STATUSES:
            raise HarnessError(
                "当前会话已有 Agent 任务正在后台执行。你可以等待完成、点击停止按钮，或使用 `/btw <问题>` 进行不中断任务的旁路快问。"
            )

        ensure_project_runtime_initialized(project)
        parsed_cmd, cleaned_msg = parse_slash_command(message)
        eff_cmd = command_mode or (parsed_cmd if parsed_cmd in ("plan", "grill", "goal") else "normal")
        eff_message = cleaned_msg if (parsed_cmd in ("plan", "grill", "goal") and cleaned_msg) else message.strip()
        if not eff_message:
            eff_message = message.strip()

        sm = StateManager(project)
        st = sm.load_state()
        perm, _ = permission(project, permission_mode)
        journal = Journal(project, session_id)
        view = journal.view(context=True)
        meta = view["meta"]
        if not queued_id and not project.document_id and meta["document_id"]:
            project = documents.document(project, meta["document_id"])
            journal = Journal(project, session_id)
        file_refs = DirectorySandbox(workspace, project).file_references(file_refs)
        options = frozen_options or _turn_options(
            workspace, meta, effort, resolve_model=not llm_config and not runner_fn
        )
        meta = {**meta, **options}
        if not llm_config and meta["planner"]:
            llm_config = model_ref(meta["planner"])
        project_title = str(st.get("title") or project.root.name or project.project_id)

        history = view["messages"]
        gid = queued_id or "job_" + uuid.uuid4().hex
        if target_widget_id:
            item = changes.get_widget(PageManager(workspace, project), target_widget_id)
            changes.check_revision(item["widget"], revision)
            if subtree_revision is not None and item["subtree_revision"] != subtree_revision:
                raise RevisionConflict("引用的子卡片已变更，请重新确认。")
            mode = "patch_widget"
        clean_subcard = self._clean_subcard(target_subcard) if target_widget_id else None
        user = {
            "role": "user",
            "target_widget_id": target_widget_id,
            "target_subcard": clean_subcard,
            "document_id": project.document_id,
            "job_id": gid,
            "content": message,
            "command_mode": eff_cmd,
            "image_ids": image_ids or [],
            "file_refs": file_refs,
            "options": options,
            "at": utc_now_iso(),
        }
        if queued_id:
            journal.consume_queued(gid, user, allow_paused=queued_direct)
        else:
            journal.append("message", user, gid)
        job = AgentJob(
            job_id=gid,
            target_widget_id=target_widget_id,
            target_subcard=clean_subcard,
            journal=journal,
            session_id=session_id,
            project_id=project.project_id,
            project_title=project_title,
            effort=meta["effort"],
            user_message=message,
            command_mode=eff_cmd,
            status="running",
            max_turns=None,
        )
        self._jobs[key] = job
        self._broadcast_status(workspace, job)

        job.task = asyncio.create_task(
            self._execute_job(
                workspace=workspace,
                project=project,
                job=job,
                meta=meta,
                user_message=eff_message,
                image_ids=image_ids or [],
                file_refs=file_refs,
                prior_history=history,
                filters=deepcopy(filters or {}),
                target_revisions=item["revisions"] if target_widget_id else {},
                llm_config=llm_config,
                permission_mode=perm,
                mode=mode,
                runner_fn=runner_fn,
            ),
            name=f"bih-agent-{project.project_id}-{job.job_id}",
        )
        return job

    async def _execute_job(
        self,
        *,
        workspace: Workspace,
        project: ProjectPaths,
        job: AgentJob,
        meta: dict,
        user_message: str,
        image_ids: list[str],
        file_refs: list[str],
        prior_history: list[dict[str, Any]],
        filters: dict[str, Any],
        target_revisions: dict[str, str],
        llm_config: dict[str, Any] | None,
        permission_mode: str,
        mode: str,
        runner_fn: Callable[..., AsyncIterator[dict[str, Any]]] | None,
    ) -> None:
        from bi_harness.agent.runner import run_agent_turn_stream, turn_scope

        current_session.set(job.session_id)
        current_permission.set(permission_mode)
        # The next queued turn inherits its predecessor's task context, which may
        # point at a different board. Bind the document actually selected at enqueue.
        documents.selected.set((project.project_id, project.document_id))
        turn_scope.set(None)
        if job.target_widget_id:
            scope: dict[str, Any] = {
                "target_widget_id": job.target_widget_id,
                "revision": target_revisions[job.target_widget_id],
                "allowed_widgets": list(target_revisions),
                "revisions": target_revisions,
            }
            if job.target_subcard:
                scope["target_subcard"] = job.target_subcard
            turn_scope.set(scope)
        stream_fn = runner_fn or run_agent_turn_stream

        async def _on_user_prompt(kind: str, payload: dict[str, Any]) -> dict[str, Any]:
            pid = f"prm_{uuid.uuid4().hex[:8]}"
            prompt = PendingUserPrompt(prompt_id=pid, project_id=project.project_id, kind=kind, payload=payload)
            job.pending_prompt = prompt
            job.status = "waiting_user"
            job.push_event({"type": kind, "prompt_id": pid, **payload})
            self._broadcast_status(workspace, job)
            try:
                await prompt.event.wait()
            finally:
                job.pending_prompt = None
                if job.status == "waiting_user":
                    job.status = "running"
                self._broadcast_status(workspace, job)
            if job.cancel_requested:
                raise asyncio.CancelledError()
            return prompt.answer or {}

        async def _on_steering(*, final: bool = False) -> list[str]:
            with job.steering_lock:
                messages = list(job.pending_steering)
                job.pending_steering.clear()
                if final and not messages:
                    # Close the acceptance window atomically with the final
                    # empty drain. A late steer receives 409 instead of a
                    # success response for a prompt the finished run cannot use.
                    job.accept_steering = False
            for message in messages:
                job.push_event({"type": "steering_applied", "message": message})
            return messages

        turn_token = changes.active_turn.set(job.job_id)
        final_msg = ""
        final_tools: list[dict[str, Any]] = []
        final_status = None
        try:
            if job.cancel_requested:
                raise asyncio.CancelledError()
            job.push_event(
                {
                    "type": "job_started",
                    "command_mode": job.command_mode,
                    "max_turns": job.max_turns,
                }
            )
            async for ev in stream_fn(
                workspace,
                project,
                user_message=user_message,
                image_ids=image_ids,
                file_refs=file_refs,
                effort=job.effort,
                history=prior_history,
                active_global_filters=filters,
                llm_override=llm_config,
                permission_mode=permission_mode,
                mode=mode,
                command_mode=job.command_mode,
                max_turns=job.max_turns,
                on_user_prompt=_on_user_prompt,
                on_steering=_on_steering,
            ):
                if job.cancel_requested:
                    raise asyncio.CancelledError()
                etype = ev.get("type")
                if etype == "document_created" and ev.get("document_id"):
                    expected_binding = project.document_id
                    project = documents.document(project, ev["document_id"])
                    documents.selected.set((project.project_id, project.document_id))
                    with job.steering_lock:
                        job.journal = Journal(project, job.session_id)
                    ev = {**ev, "adopted": job.journal.adopt_document(expected_binding, project.document_id)}
                    self._broadcast_status(workspace, job)
                if etype == "status" and ev.get("step"):
                    job.step_index = int(ev["step"])
                if ev.get("model"):
                    job.model = str(ev["model"])
                if etype == "approval_required":
                    job.status = "waiting_approval"
                    self._broadcast_status(workspace, job)
                elif etype == "approval_resolved":
                    job.status = "running"
                    self._broadcast_status(workspace, job)
                elif etype == "goal_checklist":
                    job.goal_checklist = list(ev.get("items") or [])
                elif etype == "done":
                    final_msg = str(ev.get("assistant_message") or "")
                    final_tools = list(ev.get("tool_calls") or [])
                    final_status = str(ev.get("status") or "ok")
                    continue
                job.push_event(ev)

            if job.cancel_requested:
                raise asyncio.CancelledError()
            if final_status is None:
                raise HarnessError("模型未返回结束事件，队列已暂停。")
            job.status = "done" if final_status == "ok" else "error"
        except asyncio.CancelledError:
            job.status = "cancelled"
            final_msg = final_msg or "任务已被用户手动中止。"

        except Exception as exc:
            job.status = "error"
            final_msg = f"后台 Agent 执行异常：{exc}"

        finally:
            with job.steering_lock:
                job.accept_steering = False
                deferred_steering = list(job.pending_steering)
                job.pending_steering.clear()
            if deferred_steering:
                for message in deferred_steering:
                    job.push_event({"type": "steering_deferred", "message": message})
                note = (
                    "补充要求已保存到会话记录，但当前任务结束前未能交给模型；"
                    "下一次发送时会随会话上下文带上。"
                )
                final_msg = f"{final_msg}\n\n{note}".strip()
            job.pending_prompt = None
            job.finished_at = utc_now_iso()
            changes.active_turn.reset(turn_token)
            try:
                with changes.database(project, write=True) as db:
                    modified = bool(db.execute("SELECT 1 FROM changes WHERE gid=?", (job.job_id,)).fetchone())
                    if modified and job.status != "done":
                        job.partial = True
                        final_msg = "部分完成 · 已保留成功步骤，可撤销整轮。" + final_msg
            except Exception as exc:
                modified = False
                job.status = "error"
                final_msg += f" 检查变更失败：{exc}"
            try:
                final_tools = tool_history(job.events, final_tools, job.status)
                # Append once per turn, including stopped turns. Deltas remain replayable via SSE.
                # Mask after joining: a credential and even its key can span several chunks.
                summary = display_text(
                    "".join(
                        e["delta"]
                        for e in job.events
                        if e.get("type") == "reasoning_delta" and isinstance(e.get("delta"), str)
                    ).strip()
                )
                job.journal.append(
                    "message",
                    {
                        "role": "assistant",
                        "job_id": job.job_id,
                        "change_group": job.job_id if modified else None,
                        "document_id": project.document_id,
                        "target_widget_id": job.target_widget_id,
                        "content": final_msg,
                        **({"reasoning_summary": summary} if summary else {}),
                        "tool_calls": final_tools,
                        "status": job.status,
                        "command_mode": job.command_mode,
                        "goal_checklist": job.goal_checklist or None,
                        "at": utc_now_iso(),
                    },
                    job.job_id,
                )
                emit_event(workspace, "chat_updated", {"project_id": project.project_id, "session_id": job.session_id})
            except Exception as exc:
                job.status = "error"
                final_msg += f" 会话保存失败：{exc}"
            job.push_event(
                {
                    "type": "cancelled" if job.status == "cancelled" else "done",
                    "status": "ok" if job.status == "done" else job.status,
                    "assistant_message": final_msg,
                    "tool_calls": final_tools,
                    "partial": job.partial,
                }
            )
            self._broadcast_status(workspace, job)
            job.close_subscribers()
            key = self.key(project.project_id, job.session_id)
            if job.status == "done":
                self._advance(key)
            else:
                # A later independent turn must not accidentally execute the stopped queue.
                self.queue.pop(key, None)

    async def subscribe(
        self,
        project_id: str,
        *,
        session_id="default",
        after_seq: int = 0,
        job_id: str | None = None,
        heartbeat_sec: float | None = None,
    ) -> AsyncIterator[dict[str, Any] | None]:
        # A wake-up is not a message: slow consumers always resume from the log.
        job = self._jobs.get(self.key(project_id, session_id))
        if not job or (job_id and job.job_id != job_id):
            return
        cursor = max(0, after_seq)
        while True:
            while cursor < len(job.events):
                event = job.events[cursor]
                cursor += 1
                yield event
                if event.get("type") in ("done", "cancelled"):
                    return
            if job.status in TERMINAL_STATUSES:
                return
            job.changed.clear()
            if cursor < len(job.events):
                continue
            if job.status in TERMINAL_STATUSES:
                return
            if heartbeat_sec is not None:
                try:
                    await asyncio.wait_for(job.changed.wait(), timeout=heartbeat_sec)
                except asyncio.TimeoutError:
                    yield None
            else:
                await job.changed.wait()

    def submit_user_answer(
        self,
        project_id: str,
        *,
        session_id="default",
        prompt_id: str | None = None,
        answer: dict[str, Any],
    ) -> dict[str, Any]:
        job = self._jobs.get(self.key(project_id, session_id))
        if not job or job.cancel_requested or not job.pending_prompt or job.pending_prompt.event.is_set():
            return {"ok": False, "error": "当前没有等待回复的交互卡片。"}
        prompt = job.pending_prompt
        if prompt_id and prompt.prompt_id != prompt_id:
            return {"ok": False, "error": f"Prompt ID mismatch ({prompt_id})."}
        # Persist acceptance before waking the runner. A stop in the same
        # event-loop tick can cancel the waiter before it gets to resume.
        job.push_event(
            {"type": "user_prompt_resolved", "prompt_id": prompt.prompt_id, "kind": prompt.kind, "answer": answer}
        )
        prompt.answer = answer
        prompt.event.set()
        return {"ok": True, "prompt_id": prompt.prompt_id}

    def cancel_job(self, project_id: str, session_id="default", job_id=None) -> dict[str, Any]:
        job = self._jobs.get(self.key(project_id, session_id))
        if not job or (job_id and job.job_id != job_id) or job.status in TERMINAL_STATUSES:
            return {"ok": False, "message": "当前没有正在运行的后台任务。"}
        if not job.cancel_requested:
            job.cancel_requested = True
            # Before first execution Task.cancel() would skip the entire finally
            # block. In that case let the entry check release the scope instead.
            if job.events and job.task and not job.task.done():
                job.task.cancel()
            for apr in GLOBAL_APPROVAL_BROKER.list_pending(project_id, session_id):
                GLOBAL_APPROVAL_BROKER.resolve(apr["approval_id"], decision="reject", feedback="任务已取消")
        return {"ok": True, "job_id": job.job_id, "project_id": project_id}


GLOBAL_JOB_MANAGER = AgentJobManager()
