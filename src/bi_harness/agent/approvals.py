"""Three-tier HITL Tool Approval broker for interactive Analyst Harness sessions."""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass, field
from typing import Any

from bi_harness.agent.sessions import current_session
from bi_harness.core.workspace import utc_now_iso

READ_TOOLS = {
    "external_status",
    "external_inspect",
    "dataset_schema",
    "aggregate",
    "view_list",
    "fs_tree",
    "fs_read",
    "fs_glob",
    "fs_grep",
    "data_preview_path",
    "context_index",
    "memory_read",
    "memory_search",
    "source_list",
    "source_preview",
    "asset_list",
    "explore_list",
    "schema_list",
    "schema_block",
    "page_inspect",
    "widget_get",
    "skill_list",
    "skill_load",
    "audit_discover",
    "audit_reconcile",
    "catalog_list",
    "ask_user_choice",
    "emit_plan",
    "goal_checklist_update",
}

WRITE_TOOLS = {
    "fs_write",
    "fs_edit",
    "fs_delete",
    "page_init",
    "widget_upsert",
    "widget_patch",
    "widget_tree",
    "insight_set",
    "explore_card_add",
    "explore_render",
    "asset_update_notes",
    "memory_upsert_caliber",
    "memory_add_note",
    "gate_request",
    "catalog_upsert_theme",
    "catalog_upsert_template",
    "catalog_upsert_module",
    "catalog_upsert_component",
    "catalog_apply_module",
}

DATA_EXEC_TOOLS = {
    "external_pack",
    "external_add",
    "external_relink",
    "external_refresh",
    "sql_run",
    "skill_run",
    "view_upsert",
    "source_materialize",
    "data_ingest",
}

PYTHON_EXEC_TOOLS = {
    "py_run",
    "py_run_file",
}

SHELL_EXEC_TOOLS = {
    "terminal_run",
}

EXEC_TOOLS = DATA_EXEC_TOOLS | PYTHON_EXEC_TOOLS | SHELL_EXEC_TOOLS

SINGLE_USE_TOOLS = {
    "skill_install",
    "external_pack",
    "terminal_run",
    "fs_delete",
}


def classify_tool_category(tool_name: str) -> str:
    if tool_name.startswith("preview_"):
        return "preview"
    if tool_name == "skill_install":
        return "skill_install"
    if tool_name.startswith("mcp__") or tool_name.startswith("mcp:"):
        return "mcp"
    if tool_name in READ_TOOLS:
        return "read"
    if tool_name in SHELL_EXEC_TOOLS:
        return "shell_exec"
    if tool_name in PYTHON_EXEC_TOOLS:
        return "python_exec"
    if tool_name in DATA_EXEC_TOOLS:
        return "data_exec"
    if tool_name in WRITE_TOOLS:
        return "write"
    return "write"


@dataclass
class PendingApproval:
    approval_id: str
    project_id: str
    tool_name: str
    category: str
    summary: str
    args: dict[str, Any]
    session_id: str = "default"
    diff_preview: str = ""
    single_use: bool = False
    created_at: str = field(default_factory=utc_now_iso)
    decision: str | None = None  # allow_once | allow_category_session | reject | timeout (internal only)
    feedback: str = ""
    event: asyncio.Event = field(default_factory=asyncio.Event)

    def to_public(self) -> dict[str, Any]:
        return {
            "approval_id": self.approval_id,
            "session_id": self.session_id,
            "project_id": self.project_id,
            "tool_name": self.tool_name,
            "category": self.category,
            "summary": self.summary,
            "args": self.args,
            "diff_preview": self.diff_preview,
            "single_use": self.single_use,
            "created_at": self.created_at,
            "decision": self.decision,
            "feedback": self.feedback,
        }


class ApprovalBroker:
    """In-process async approval broker shared by SSE chat turns and REST resolve endpoints."""

    def __init__(self) -> None:
        self._pending: dict[str, PendingApproval] = {}
        # (project_id, session_id) -> set of categories auto-allowed for current session
        self._session_allow: dict[tuple[str, str], set[str]] = {}

    def needs_approval(self, project_id: str, tool_name: str, permission_mode: str = "strict") -> bool:
        cat = classify_tool_category(tool_name)
        if cat in {"skill_install", "preview"} or tool_name == "external_pack":
            return True
        if cat == "read":
            return False
        if permission_mode in ("full", "auto_all"):
            return False
        if tool_name in SINGLE_USE_TOOLS:
            return True
        if cat in self._session_allow.get((project_id, current_session.get()), set()):
            return False
        if permission_mode == "auto_write" and cat == "write":
            return False
        return True

    def clear_session_allows(self, project_id: str, session_id: str | None = None) -> None:
        if session_id is not None:
            self._session_allow.pop((project_id, session_id), None)
            return
        for k in list(self._session_allow):
            if k[0] == project_id:
                self._session_allow.pop(k, None)

    def create_request(
        self,
        *,
        project_id: str,
        tool_name: str,
        summary: str,
        args: dict[str, Any],
        diff_preview: str = "",
        single_use: bool = False,
    ) -> PendingApproval:
        aid = f"apr_{uuid.uuid4().hex[:10]}"
        category = classify_tool_category(tool_name)
        must_single = bool(single_use or tool_name in SINGLE_USE_TOOLS or category in {"skill_install", "preview", "shell_exec"})
        item = PendingApproval(
            approval_id=aid,
            session_id=current_session.get(),
            project_id=project_id,
            tool_name=tool_name,
            category=category,
            summary=summary,
            args=args,
            diff_preview=diff_preview,
            single_use=must_single,
        )
        self._pending[aid] = item
        return item

    async def wait_for_decision(self, item: PendingApproval, timeout_sec: float = 300.0) -> dict[str, Any]:
        try:
            await asyncio.wait_for(item.event.wait(), timeout=timeout_sec)
        except asyncio.TimeoutError:
            # A real decision can arrive at the timeout boundary. Do not undo a
            # grant or reclassify an explicit rejection after resolve() succeeds.
            if not item.event.is_set():
                item.decision = "timeout"
                item.feedback = "审批超时，此操作未执行。"
        finally:
            self._pending.pop(item.approval_id, None)
        return {"decision": item.decision or "reject", "feedback": item.feedback}

    def resolve(
        self, approval_id: str, *, decision: str, feedback: str = "", preview_bound: bool = False
    ) -> dict[str, Any]:
        item = self._pending.get(approval_id)
        if not item or item.event.is_set():
            return {"ok": False, "error": f"Approval '{approval_id}' not found or already resolved."}
        if decision not in ("allow_once", "allow_category_session", "reject"):
            return {"ok": False, "error": f"Invalid decision '{decision}'."}
        if item.category == "preview" and decision != "reject" and (not preview_bound or decision != "allow_once"):
            return {"ok": False, "error": "请在当前预览窗口中授权本轮操作。"}
        if (item.single_use or item.tool_name in SINGLE_USE_TOOLS) and decision == "allow_category_session":
            return {"ok": False, "error": "此操作仅支持单次确认"}
        item.decision = decision
        item.feedback = feedback.strip()
        if decision == "allow_category_session":
            self._session_allow.setdefault((item.project_id, item.session_id), set()).add(item.category)
        item.event.set()
        return {"ok": True, "approval": item.to_public()}

    def list_pending(self, project_id: str | None = None, session_id=None) -> list[dict[str, Any]]:
        out = []
        for item in self._pending.values():
            if (project_id is None or item.project_id == project_id) and (
                session_id is None or item.session_id == session_id
            ):
                out.append(item.to_public())
        return out


GLOBAL_APPROVAL_BROKER = ApprovalBroker()
