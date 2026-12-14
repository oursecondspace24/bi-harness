"""Background concurrent multi-workbench AgentJobManager with event replay and mid-turn interaction.

Key design invariants:
- Each workbench (`project_id`) runs its Agent turn in an independent background `asyncio.Task`.
- Switching away from a workbench (or closing an SSE connection) NEVER cancels the running task.
- Switching back subscribes with `after_seq=N`, replaying missed events and seamlessly attaching to live tokens.
- Supports interactive mid-turn pauses for `/grill-me` clickable choice cards and `/plan` approval gates.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable

from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.page import changes
from bi_harness.page.manager import PageManager
from bi_harness.core.storage import replace_json
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.global_config import load_global_settings
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import (
    ProjectPaths,
    Workspace,
    ensure_project_runtime_initialized,
    utc_now_iso,
)


TERMINAL_STATUSES = {"done", "error", "cancelled"}


def parse_slash_command(raw_message: str) -> tuple[str, str]:
    """Detect leading Harness slash command (`/plan`, `/grill-me`, `/goal`, `/compact`, `/btw`)."""
    text = (raw_message or "").strip()
    lower = text.lower()
    for prefix, mode in (
        ("/grill-me", "grill"),
        ("/plan", "plan"),
        ("/goal", "goal"),
        ("/compact", "compact"),
        ("/btw", "btw"),
    ):
        if lower == prefix or lower.startswith(prefix + " ") or lower.startswith(prefix + "\n"):
            rest = text[len(prefix) :].strip()
            return mode, rest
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
    max_steps: int = 12
    model: str = ""
    goal_checklist: list[dict[str, Any]] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    target_widget_id: str | None = None
    external: bool = False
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
            "target_widget_id": self.target_widget_id,
            "source": "external" if self.external else "builtin",
            "partial": self.partial,
            "status": self.status,
            "command_mode": self.command_mode,
            "user_message": self.user_message[:140],
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "step_index": self.step_index,
            "max_steps": self.max_steps,
            "model": self.model,
            "event_count": len(self.events),
            "pending_prompt": self.pending_prompt.to_public() if self.pending_prompt else None,
            "goal_checklist": self.goal_checklist,
        }


class AgentJobManager:
    """In-process registry managing background Agent turns across multiple workbenches concurrently."""

    def __init__(self) -> None:
        self._jobs: dict[str, AgentJob] = {}  # project_id -> latest AgentJob

    def get_job(self, project_id: str) -> AgentJob | None:
        return self._jobs.get(project_id)

    def get_job_summary(self, project_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(project_id)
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
        llm_config: dict[str, Any] | None = None,
        permission_mode: str | None = None,
        command_mode: str | None = None,
        mode: str = "full",
        target_widget_id: str | None = None,
        filters: dict | None = None,
        revision: str | None = None,
        external: bool = False,
        runner_fn: Callable[..., AsyncIterator[dict[str, Any]]] | None = None,
    ) -> AgentJob:
        existing = self._jobs.get(project.project_id)
        if existing and existing.status not in TERMINAL_STATUSES:
            raise HarnessError(
                "当前工作台已有 Agent 任务正在后台执行。你可以等待完成、点击停止按钮，或使用 `/btw <问题>` 进行不中断任务的旁路快问。"
            )

        if external and not target_widget_id:
            raise HarnessError("请先引用一个组件")
        if StateManager(project).get_patch_lock():
            raise HarnessError("请先完成或释放当前定向任务")
        ensure_project_runtime_initialized(project)
        parsed_cmd, cleaned_msg = parse_slash_command(message)
        eff_cmd = command_mode or (parsed_cmd if parsed_cmd in ("plan", "grill", "goal") else "normal")
        eff_message = cleaned_msg if (parsed_cmd in ("plan", "grill", "goal") and cleaned_msg) else message.strip()
        if not eff_message:
            eff_message = message.strip()

        sm = StateManager(project)
        st = sm.load_state()
        perm = (
            permission_mode
            or st.get("permission_mode")
            or load_global_settings().get("default_permission_mode")
            or "strict"
        )
        project_title = str(st.get("title") or project.root.name or project.project_id)

        history = (
            json.loads(project.chat_history_path.read_text(encoding="utf-8"))
            if project.chat_history_path.exists()
            else []
        )
        gid = f"job_{uuid.uuid4().hex[:12]}"
        history.append(
            {
                "role": "user",
                "target_widget_id": target_widget_id,
                "job_id": gid,
                "content": message,
                "command_mode": eff_cmd,
                "image_ids": image_ids or [],
                "at": utc_now_iso(),
            }
        )
        if target_widget_id:
            changes.begin_turn(
                PageManager(workspace, project),
                gid,
                target_widget_id,
                message,
                filters or {},
                image_ids or [],
                external,
                revision,
            )
            mode = "patch_widget"
        try:
            replace_json(project.chat_history_path, history)
        except Exception:
            if target_widget_id:
                sm.release_patch_lock(summary="无法写入会话")
            raise

        max_steps = 25 if eff_cmd == "goal" else 12
        job = AgentJob(
            job_id=gid,
            target_widget_id=target_widget_id,
            external=external,
            project_id=project.project_id,
            project_title=project_title,
            user_message=message,
            command_mode=eff_cmd,
            status="running",
            max_steps=max_steps,
        )
        self._jobs[project.project_id] = job
        self._broadcast_status(workspace, job)

        job.task = asyncio.create_task(
            self._execute_job(
                workspace=workspace,
                project=project,
                job=job,
                user_message=eff_message,
                image_ids=image_ids or [],
                prior_history=history[:-1],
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
        user_message: str,
        image_ids: list[str],
        prior_history: list[dict[str, Any]],
        llm_config: dict[str, Any] | None,
        permission_mode: str,
        mode: str,
        runner_fn: Callable[..., AsyncIterator[dict[str, Any]]] | None,
    ) -> None:
        from bi_harness.agent.runner import run_agent_turn_stream

        async def external_stream(ws, proj, **kwargs):
            pm = PageManager(ws, proj)
            yield {"type": "handoff", "ticket_id": job.job_id}
            seen = 0
            claimed = False
            while True:
                t = await asyncio.to_thread(changes.ticket, proj, job.job_id)
                if not claimed and t["stage"] != "pending":
                    claimed = True
                    yield {"type": "status", "message": "外部 Agent 已领取工单"}
                for msg in t["messages"][seen:]:
                    yield {"type": "status", "message": msg}
                    seen += 1
                if t["stage"] == "waiting":
                    ans = await _on_user_prompt(
                        "grill_question",
                        {"question": t["question"], "options": t["options"]},
                    )
                    if ans.get("cancelled"):
                        raise asyncio.CancelledError()
                    await asyncio.to_thread(
                        changes.external_step,
                        pm,
                        job.job_id,
                        "answer",
                        prompt_id=t["prompt_id"],
                        answer=ans,
                    )
                elif t["stage"] in ("done", "failed", "cancelled"):
                    yield {
                        "type": "done",
                        "status": "ok" if t["stage"] == "done" else "error",
                        "assistant_message": t.get("summary", "工单已结束"),
                    }
                    return
                await asyncio.sleep(0.35)

        stream_fn = external_stream if job.external else (runner_fn or run_agent_turn_stream)

        async def _on_user_prompt(kind: str, payload: dict[str, Any], timeout_sec: float = 600.0) -> dict[str, Any]:
            pid = f"prm_{uuid.uuid4().hex[:8]}"
            prompt = PendingUserPrompt(prompt_id=pid, project_id=project.project_id, kind=kind, payload=payload)
            job.pending_prompt = prompt
            job.status = "waiting_user"
            job.push_event({"type": kind, "prompt_id": pid, **payload})
            self._broadcast_status(workspace, job)
            try:
                await asyncio.wait_for(prompt.event.wait(), timeout=timeout_sec)
            except asyncio.TimeoutError:
                prompt.answer = {
                    "approved": False,
                    "cancelled": True,
                    "text": "等待用户回复超时，已停止继续。",
                }
            finally:
                job.pending_prompt = None
                if job.status == "waiting_user":
                    job.status = "running"
                self._broadcast_status(workspace, job)
            if job.cancel_requested:
                raise asyncio.CancelledError()
            job.push_event(
                {
                    "type": "user_prompt_resolved",
                    "prompt_id": pid,
                    "kind": kind,
                    "answer": prompt.answer or {},
                }
            )
            return prompt.answer or {}

        turn_token = changes.active_turn.set(job.job_id)
        final_msg = ""
        final_tools: list[dict[str, Any]] = []
        final_status = "ok"
        try:
            if job.cancel_requested:
                raise asyncio.CancelledError()
            job.push_event(
                {
                    "type": "job_started",
                    "command_mode": job.command_mode,
                    "max_steps": job.max_steps,
                }
            )
            async for ev in stream_fn(
                workspace,
                project,
                user_message=user_message,
                image_ids=image_ids,
                history=prior_history,
                llm_override=llm_config,
                permission_mode=permission_mode,
                mode=mode,
                command_mode=job.command_mode,
                max_steps=job.max_steps,
                on_user_prompt=_on_user_prompt,
            ):
                etype = ev.get("type")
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

            job.status = "done" if final_status == "ok" else "error"
        except asyncio.CancelledError:
            job.status = "cancelled"
            final_msg = final_msg or "任务已被用户手动中止。"

        except Exception as exc:
            job.status = "error"
            final_msg = f"后台 Agent 执行异常：{exc}"

        finally:
            job.pending_prompt = None
            job.finished_at = utc_now_iso()
            changes.active_turn.reset(turn_token)
            try:
                with changes.database(project, write=True) as db:
                    modified = bool(db.execute("SELECT 1 FROM changes WHERE gid=?", (job.job_id,)).fetchone())
                    if modified and job.status != "done":
                        job.partial = True
                        final_msg = "部分完成 · 已保留成功步骤，可撤销整轮。" + final_msg
                    if job.target_widget_id:
                        sm = StateManager(project)
                        if (sm.get_patch_lock() or {}).get("turn_id") == job.job_id:
                            if job.external and job.status == "cancelled":
                                changes.external_step(
                                    PageManager(workspace, project),
                                    job.job_id,
                                    "cancel",
                                )
                            sm.release_patch_lock(summary=final_msg[:500])
            except Exception as exc:
                modified = False
                job.status = "error"
                final_msg += f" 清理工单失败：{exc}"
            # Persist assistant result into chat_history.json (re-read latest in case auto-compact ran!)
            try:
                latest_hist = (
                    json.loads(project.chat_history_path.read_text(encoding="utf-8"))
                    if project.chat_history_path.exists()
                    else []
                )
                latest_hist.append(
                    {
                        "role": "assistant",
                        "change_group": job.job_id if modified else None,
                        "target_widget_id": job.target_widget_id,
                        "content": final_msg,
                        "tool_calls": final_tools,
                        "status": job.status,
                        "command_mode": job.command_mode,
                        "goal_checklist": job.goal_checklist or None,
                        "at": utc_now_iso(),
                    }
                )
                replace_json(project.chat_history_path, latest_hist)
                emit_event(workspace, "chat_updated", {"project_id": project.project_id})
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

    async def subscribe(
        self, project_id: str, *, after_seq: int = 0, job_id: str | None = None
    ) -> AsyncIterator[dict[str, Any]]:
        # A wake-up is not a message: slow consumers always resume from the log.
        job = self._jobs.get(project_id)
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
            await job.changed.wait()

    def submit_user_answer(
        self,
        project_id: str,
        *,
        prompt_id: str | None = None,
        answer: dict[str, Any],
    ) -> dict[str, Any]:
        job = self._jobs.get(project_id)
        if not job or not job.pending_prompt or job.pending_prompt.event.is_set():
            return {"ok": False, "error": "当前没有等待回复的交互卡片。"}
        if prompt_id and job.pending_prompt.prompt_id != prompt_id:
            return {"ok": False, "error": f"Prompt ID mismatch ({prompt_id})."}
        job.pending_prompt.answer = answer
        job.pending_prompt.event.set()
        return {"ok": True, "prompt_id": job.pending_prompt.prompt_id}

    def cancel_job(self, project_id: str) -> dict[str, Any]:
        job = self._jobs.get(project_id)
        if not job or job.status in TERMINAL_STATUSES:
            return {"ok": False, "message": "当前没有正在运行的后台任务。"}
        if not job.cancel_requested:
            job.cancel_requested = True
            # Before first execution Task.cancel() would skip the entire finally
            # block. In that case let the entry check release the scope instead.
            if job.events and job.task and not job.task.done():
                job.task.cancel()
            for apr in GLOBAL_APPROVAL_BROKER.list_pending(project_id):
                GLOBAL_APPROVAL_BROKER.resolve(apr["approval_id"], decision="reject", feedback="任务已取消")
        return {"ok": True, "job_id": job.job_id, "project_id": project_id}


GLOBAL_JOB_MANAGER = AgentJobManager()
