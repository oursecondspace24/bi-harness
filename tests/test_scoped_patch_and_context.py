"""Tests for Scoped Patch server-side write locking and read-only `shared/` governance."""

from __future__ import annotations

import pytest

from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import ScopeLockViolationError
from bi_harness.core.state import StateManager
from bi_harness.page.manager import PageManager
from bi_harness.views.manager import upsert_view


def test_scoped_patch_write_lock_enforces_widget_and_view_boundaries(saas_project):
    ws, proj, _ = saas_project
    sm = StateManager(proj)
    sm.approve_gate(skipped=True)

    upsert_view(ws, proj, view_name="mart_v1", sql_text="SELECT product_line, order_amount FROM raw_orders")
    upsert_view(ws, proj, view_name="mart_v2", sql_text="SELECT channel, order_amount FROM raw_orders")

    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief")
    pm.upsert_widget(
        widget_id="w_a",
        spec={
            "id": "w_a",
            "type": "data_table",
            "title": "Table A",
            "query": {"view": "mart_v1", "columns": ["product_line", "order_amount"], "limit": 5},
        },
    )
    pm.upsert_widget(
        widget_id="w_b",
        spec={
            "id": "w_b",
            "type": "data_table",
            "title": "Table B",
            "query": {"view": "mart_v2", "columns": ["channel", "order_amount"], "limit": 5},
        },
    )

    # Activate Scoped Patch Lock on `w_a` (allowed view: `mart_v1`)
    lock = sm.create_patch_lock(
        target_widget_id="w_a",
        current_widget_spec=pm.inspect_page()["page"]["widgets"][0],
        view_schema={"view": "mart_v1", "columns": []},
        allowed_views=["mart_v1"],
        active_global_filters={},
        user_instruction="把标题改成产品线明细表",
    )
    assert lock["status"] == "active"

    # Modifying `w_b` is BLOCKED
    with pytest.raises(ScopeLockViolationError):
        pm.patch_widget(widget_id="w_b", patch={"title": "Illegal edit"})

    # Modifying global theme or re-init page is BLOCKED
    with pytest.raises(ScopeLockViolationError):
        pm.set_theme("dark_cockpit")
    with pytest.raises(ScopeLockViolationError):
        pm.init_page(template="deepdive", theme="exec_brief")

    # Modifying unrelated view `mart_v2` is BLOCKED
    with pytest.raises(ScopeLockViolationError):
        upsert_view(ws, proj, view_name="mart_v2", sql_text="SELECT channel FROM raw_orders")

    # Modifying allowed target widget `w_a` SUCCEEDS
    patched = pm.patch_widget(widget_id="w_a", patch={"title": "产品线明细表"})
    assert patched["widget"]["title"] == "产品线明细表"

    # After release, normal edits resume
    sm.release_patch_lock(summary="Done")
    pm.set_theme("dark_cockpit")
    assert pm.inspect_page()["theme"] == "dark_cockpit"


def test_shared_context_proposal_does_not_mutate_shared_until_approved(isolated_workspace):
    cm = ContextManager(isolated_workspace)
    before_index = cm.read_index()["content"]

    prop_res = cm.propose(
        proposal_type="trap",
        title="支付流水丢ORD前缀与分期膨胀坑点",
        content="raw_payments.order_ref 丢失 ORD- 前缀且存在 1:N 分期实付，必须先标准化键再按订单号预聚合。",
        project_id="saas_demo",
    )
    pid = prop_res["proposal"]["proposal_id"]
    assert prop_res["status"] == "pending_approval"

    # Before approval, shared/INDEX.md and shared/traps/ remain untouched
    assert cm.read_index()["content"] == before_index
    assert list((isolated_workspace.shared_dir / "traps").glob("*.md")) == []

    # After approval, file is merged & INDEX.md regenerated
    approved = cm.approve_proposal(pid, reviewer="lead_analyst")
    assert approved["status"] == "approved"
    after_index = cm.read_index()["content"]
    assert "支付流水丢ORD前缀与分期膨胀坑点" in after_index
    assert len(list((isolated_workspace.shared_dir / "traps").glob("*.md"))) == 1
