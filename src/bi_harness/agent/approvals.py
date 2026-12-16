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
    "data_profile",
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
    "view_upsert",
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
    "data_ingest",
    "source_materialize",
    "gate_request",
    "catalog_upsert_theme",
    "catalog_upsert_template",
    "catalog_upsert_module",
    "catalog_upsert_component",
    "catalog_apply_module",
}

EXEC_TOOLS = {
    "external_pack",
    "external_add",
    "external_relink",
    "external_refresh",
    "py_run",
    "py_run_file",
    "sql_run",
    "skill_run",
    "terminal_run",
    "view_upsert",
    "source_materialize",
    "data_ingest",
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
    if tool_name in EXEC_TOOLS:
        return "exec"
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
            "created_at": self.created_at,
            "decision": self.decision,
            "feedback": self.feedback,
        }


class ApprovalBroker:
    """In-process async approval broker shared by SSE chat turns and REST resolve endpoints."""

    def __init__(self) -> None:
        self._pending: dict[str, PendingApproval] = {}
        # project_id -> set of categories auto-allowed for current session
        self._session_allow: dict[tuple[str, str], set[str]] = {}

    def needs_approval(self, project_id: str, tool_name: str, permission_mode: str = "strict") -> bool:
        cat = classify_tool_category(tool_name)
        if cat in {"skill_install", "preview"} or tool_name == "external_pack":
            return True
        if cat == "read":
            return False
        if permission_mode in ("full", "auto_all"):
            return False
        if cat in self._session_allow.get((project_id, current_session.get()), set()):
            return False
        if permission_mode == "auto_write" and cat == "write" and tool_name != "fs_delete":
            return False
        return True

    def clear_session_allows(self, project_id: str) -> None:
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
    ) -> PendingApproval:
        aid = f"apr_{uuid.uuid4().hex[:10]}"
        item = PendingApproval(
            approval_id=aid,
            session_id=current_session.get(),
            project_id=project_id,
            tool_name=tool_name,
            category=classify_tool_category(tool_name),
            summary=summary,
            args=args,
            diff_preview=diff_preview,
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
        if item.tool_name in {"skill_install", "external_pack"} and decision == "allow_category_session":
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
