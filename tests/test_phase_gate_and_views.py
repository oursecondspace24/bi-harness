"""Tests for Phase 1->2 hard state gate, view SQL contract headers, macro loading, and lineage."""

from __future__ import annotations

import json
import pytest

from bi_harness.core.errors import ContractViolationError, PhaseGateLockedError
from bi_harness.core.state import StateManager
from bi_harness.page.manager import PageManager
from bi_harness.views.manager import upsert_view


def test_phase_1_hard_gate_blocks_mart_views_and_phase_2_templates(saas_project):
    ws, proj, _ = saas_project
    pm = PageManager(ws, proj)

    # Phase 1 templates work
    init_res = pm.init_page(template="explore", theme="audit_sheet")
    assert init_res["page"]["template"] == "explore"

    # Phase 2 template is HARD BLOCKED
    with pytest.raises(PhaseGateLockedError):
        pm.init_page(template="monitor", theme="exec_brief")

    # mart_* view is HARD BLOCKED in Phase 1
    with pytest.raises(PhaseGateLockedError):
        upsert_view(ws, proj, view_name="mart_orders", sql_text="SELECT * FROM raw_orders")

    # stg_* view IS allowed in Phase 1
    stg_sql = """
-- @grain: order_id
-- @parent: raw_orders
-- @description: Deduplicated orders staging view using skill macros
WITH ranked AS (
    SELECT
        saas_clean_order_id(order_id) AS order_id,
        saas_clean_account_id(account_id) AS account_id,
        CAST(order_date AS DATE) AS order_date,
        product_line,
        channel,
        order_type,
        order_status,
        order_amount,
        ROW_NUMBER() OVER (PARTITION BY saas_clean_order_id(order_id) ORDER BY updated_at DESC) AS rn
    FROM raw_orders
)
SELECT * EXCLUDE (rn) FROM ranked WHERE rn = 1
"""
    stg_res = upsert_view(ws, proj, view_name="stg_orders", sql_text=stg_sql)
    assert stg_res["audit"]["grain"]["is_unique"] is True
    assert stg_res["row_count"] == 1182  # 1200 - 18 duplicate rows

    # Submit gate request and approve
    sm = StateManager(proj)
    sm.request_gate(summary_markdown="Phase 1 体检完成，请确认剔除测试账号。")
    assert sm.get_phase() == "phase_1_gate_pending"

    sm.approve_gate(decisions={"exclude_test_accounts": True, "dedup_orders": True})
    assert sm.get_phase() == "phase_2_modeling"
    assert proj.decisions_path.exists()

    # Now Phase 2 template and mart_* view succeed!
    mon_res = pm.init_page(template="monitor", theme="exec_brief")
    assert mon_res["page"]["template"] == "monitor"

    mart_sql = """
-- @grain: order_id
-- @parent: stg_orders
-- @conserve: sum(order_amount)
SELECT * FROM stg_orders
"""
    mart_res = upsert_view(ws, proj, view_name="mart_orders_exact", sql_text=mart_sql, strict=True)
    assert mart_res["audit"]["passed"] is True
    assert mart_res["audit"]["conservation"][0]["conserved"] is True

    # Verify lineage.json recorded derivation edge stg_orders -> mart_orders_exact
    lineage = json.loads(proj.lineage_path.read_text(encoding="utf-8"))
    assert any(e["source"] == "stg_orders" and e["target"] == "mart_orders_exact" for e in lineage["edges"])


def test_view_strict_contract_rollback_and_scratch_block(saas_project):
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(skipped=True)

    # Fan-out / non-unique grain view must fail under strict=True and roll back
    bad_fanout_sql = """
-- @grain: order_id
-- @parent: raw_orders
-- @conserve: sum(order_amount)
SELECT o.order_id, o.order_amount, p.payment_id
FROM raw_orders o
LEFT JOIN raw_payments p
  ON saas_clean_order_id(o.order_id) = saas_clean_order_id(p.order_ref)
"""
    with pytest.raises(ContractViolationError):
        upsert_view(ws, proj, view_name="mart_bad_fanout", sql_text=bad_fanout_sql, strict=True)

    # mart_* depending on scratch.* must be strictly blocked
    with pytest.raises(ContractViolationError):
        upsert_view(ws, proj, view_name="mart_from_scratch", sql_text="SELECT * FROM scratch.tmp_tbl")
