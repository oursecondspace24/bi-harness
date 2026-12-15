"""Two-phase HITL state gate and server-side Scoped Patch write-lock manager."""

from __future__ import annotations

import json
import uuid
from typing import Any

from bi_harness.core.errors import PhaseGateLockedError, ScopeLockViolationError
from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import ProjectPaths, utc_now_iso

PHASE_1_TEMPLATES = {"explore", "reconcile"}
PHASE_2_TEMPLATES = {"monitor", "deepdive"}


class StateManager:
    """Enforces Phase 1 -> HITL Gate -> Phase 2 and Scoped Patch boundaries."""

    def __init__(self, project: ProjectPaths) -> None:
        self.project = project

    def load_state(self) -> dict[str, Any]:
        if not self.project.state_path.exists():
            return {
                "project_id": self.project.project_id,
                "title": self.project.root.name,
                "description": "",
                "phase": "phase_1_discovery",
                "layout": self.project.layout,
                "folder_path": str(self.project.root),
                "initialized": False,
                "inherit_global_calibers": True,
                "permission_mode": "inherit",
                "enabled_skills": [],
                "gate_request": None,
                "history": [],
            }
        data = json.loads(self.project.state_path.read_text(encoding="utf-8"))
        data.setdefault("layout", self.project.layout)
        data.setdefault("folder_path", str(self.project.root))
        data.setdefault("initialized", True)
        data.setdefault("inherit_global_calibers", True)
        data.setdefault("permission_mode", "inherit")
        return data

    def save_state(self, state: dict[str, Any]) -> dict[str, Any]:
        state["updated_at"] = utc_now_iso()
        state["initialized"] = True
        self.project.state_path.parent.mkdir(parents=True, exist_ok=True)
        replace_json(self.project.state_path, state)
        return state

    def get_phase(self) -> str:
        return self.load_state().get("phase", "phase_1_discovery")

    def get_decisions(self) -> dict[str, Any] | None:
        if not self.project.decisions_path.exists():
            return None
        return json.loads(self.project.decisions_path.read_text(encoding="utf-8"))

    def request_gate(
        self,
        *,
        summary_markdown: str,
        checklist: list[dict[str, Any]] | None = None,
        proposed_decisions: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        state = self.load_state()
        now = utc_now_iso()
        req = {
            "requested_at": now,
            "summary_markdown": summary_markdown,
            "checklist": checklist or [],
            "proposed_decisions": proposed_decisions or [],
        }
        state["phase"] = "phase_1_gate_pending"
        state["gate_request"] = req
        state.setdefault("history", []).append({"at": now, "event": "gate_requested"})
        return self.save_state(state)

    def approve_gate(
        self,
        *,
        decisions: dict[str, Any] | None = None,
        approved_by: str = "analyst",
        skipped: bool = False,
        note: str = "",
    ) -> dict[str, Any]:
        state = self.load_state()
        now = utc_now_iso()
        decision_doc = {
            "project_id": self.project.project_id,
            "approved_at": now,
            "approved_by": approved_by,
            "skipped": skipped,
            "note": note,
            "decisions": decisions or {},
        }
        replace_json(self.project.decisions_path, decision_doc)
        state["phase"] = "phase_2_modeling"
        state.setdefault("history", []).append(
            {"at": now, "event": "gate_approved", "skipped": skipped, "approved_by": approved_by}
        )
        self.save_state(state)
        return {"state": state, "decisions": decision_doc}

    def reset_to_phase_1(self, reason: str = "") -> dict[str, Any]:
        state = self.load_state()
        now = utc_now_iso()
        state["phase"] = "phase_1_discovery"
        state.setdefault("history", []).append({"at": now, "event": "reset_phase_1", "reason": reason})
        return self.save_state(state)

    # --- Hard Phase Gate Checks ---

    def enforce_template_allowed(self, template: str, *, template_phase: str | None = None) -> None:
        phase = self.get_phase()
        requires_p2 = (template in PHASE_2_TEMPLATES) or (template_phase == "phase_2")
        if phase != "phase_2_modeling" and requires_p2:
            raise PhaseGateLockedError(
                f"Cannot initialize Phase 2 template '{template}' while project is in '{phase}'. "
                "Complete Phase 1 data profiling & reconciliation, render an 'explore' or 'reconcile' page, "
                "submit a confirmation checklist via `gate request`, and unlock via GUI confirmation or `bih gate approve`.",
                details={
                    "current_phase": phase,
                    "requested_template": template,
                    "allowed_templates_in_current_phase": sorted(PHASE_1_TEMPLATES),
                },
            )

    def enforce_view_layer_allowed(self, view_name: str) -> None:
        phase = self.get_phase()
        lower = view_name.lower()
        if phase != "phase_2_modeling" and lower.startswith("mart_"):
            raise PhaseGateLockedError(
                f"Cannot create/update mart-layer view '{view_name}' while project is in '{phase}'. "
                "Phase 1 allows raw exploration and diagnostic views (e.g. `stg_*`, `diag_*`, `audit_*`), "
                "but `mart_*` business presentation views require Phase 1->2 gate approval first.",
                details={
                    "current_phase": phase,
                    "blocked_view": view_name,
                    "hint": "Unlock Phase 2 via GUI confirmation dialog or `bih gate approve --decisions '{...}'` (or `--skip`).",
                },
            )

    # --- Scoped Patch Lock Management ---

    def get_patch_lock(self) -> dict[str, Any] | None:
        if not self.project.patch_lock_path.exists():
            return None
        data = json.loads(self.project.patch_lock_path.read_text(encoding="utf-8"))
        if data.get("status") != "active":
            return None
        return data

    def create_patch_lock(
        self,
        *,
        target_widget_id: str,
        current_widget_spec: dict[str, Any],
        view_schema: dict[str, Any] | None,
        allowed_views: list[str],
        active_global_filters: dict[str, Any],
        user_instruction: str,
        turn_id: str | None = None,
    ) -> dict[str, Any]:
        now = utc_now_iso()
        if self.get_patch_lock():
            raise ScopeLockViolationError("已有定向任务正在执行")
        from bi_harness.page.sections import adapt_section_cards
        from bi_harness.page.tree import subtree_ids

        allowed = [target_widget_id]
        if self.project.page_path.exists():
            page = json.loads(self.project.page_path.read_text(encoding="utf8"))
            allowed = subtree_ids(adapt_section_cards(page), target_widget_id)
        lock = {
            "turn_id": turn_id,
            "lock_id": f"patch_{uuid.uuid4().hex[:10]}",
            "mode": "patch_widget",
            "status": "active",
            "created_at": now,
            "target_widget_id": target_widget_id,
            "allowed_widgets": allowed,
            "allowed_views": sorted(set(allowed_views)),
            "current_widget_spec": current_widget_spec,
            "view_schema": view_schema,
            "active_global_filters": active_global_filters,
            "user_instruction": user_instruction,
        }
        replace_json(self.project.patch_lock_path, lock)
        return lock

    def release_patch_lock(self, *, summary: str = "") -> dict[str, Any]:
        if not self.project.patch_lock_path.exists():
            return {"status": "none"}
        data = json.loads(self.project.patch_lock_path.read_text(encoding="utf-8"))
        data["status"] = "released"
        data["released_at"] = utc_now_iso()
        data["summary"] = summary
        replace_json(self.project.patch_lock_path, data)
        return data

    def enforce_patch_scope_for_widget(self, widget_id: str) -> None:
        lock = self.get_patch_lock()
        if not lock:
            return
        from bi_harness.page.changes import active_turn

        if lock.get("turn_id") and lock["turn_id"] != active_turn.get():
            raise ScopeLockViolationError("该任务正在编辑组件，请完成或取消后再修改。")
        if widget_id not in lock.get("allowed_widgets", []):
            raise ScopeLockViolationError(
                f"Scoped Patch Mode is active for widget '{lock['target_widget_id']}'. "
                f"Modifications to widget '{widget_id}' are blocked until the patch lock is released.",
                details={"lock_id": lock["lock_id"], "allowed_widgets": lock["allowed_widgets"]},
            )

    def enforce_patch_scope_for_page_init(self) -> None:
        lock = self.get_patch_lock()
        if lock:
            raise ScopeLockViolationError(
                f"Scoped Patch Mode is active for widget '{lock['target_widget_id']}'. "
                "Re-initializing the page or changing global theme/template is blocked.",
                details={"lock_id": lock["lock_id"], "target_widget_id": lock["target_widget_id"]},
            )

    def enforce_patch_scope_for_view(self, view_name: str) -> None:
        lock = self.get_patch_lock()
        if not lock:
            return
        allowed = set(lock.get("allowed_views", []))
        if lock.get("turn_id") or view_name not in allowed:
            raise ScopeLockViolationError(
                f"Scoped Patch Mode is active for widget '{lock['target_widget_id']}'. "
                f"Updating unrelated view '{view_name}' is blocked (allowed: {sorted(allowed)}).",
                details={"lock_id": lock["lock_id"], "allowed_views": sorted(allowed)},
            )

    def set_enabled_skills(self, skill_names: list[str]) -> dict[str, Any]:
        state = self.load_state()
        state["enabled_skills"] = sorted(set(skill_names))
        return self.save_state(state)

    def update_metadata(self, *, title: str | None = None, description: str | None = None) -> dict[str, Any]:
        state = self.load_state()
        if title is not None:
            state["title"] = title
        if description is not None:
            state["description"] = description
        return self.save_state(state)
