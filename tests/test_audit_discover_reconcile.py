"""Tests for `audit discover`, `audit reconcile`, and `saas-revenue-audit` skill audits."""

from __future__ import annotations

from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.skills.manager import SkillManager


def test_audit_discover_catches_dirty_keys_fanout_orphans_and_overlaps(saas_project):
    ws, proj, _ = saas_project
    res = discover_relationships(ws, proj)
    assert res["status"] == "ok"
    assert res["relationship_count"] >= 3

    # Find raw_orders <-> raw_payments relationship
    op_rel = next(
        r
        for r in res["relationships"]
        if {r["left_table"], r["right_table"]} == {"raw_orders", "raw_payments"}
    )
    assert op_rel["recommended_mode"] == "normalize_strip_prefix"
    # Exact match rate is much lower due to missing ORD- prefix / lowercase / spaces
    assert op_rel["cleaning_match_lift"]["left"] > 0.30 or op_rel["cleaning_match_lift"]["right"] > 0.30
    assert op_rel["recommended"]["cardinality"] in ("1:N", "M:N")
    assert op_rel["requires_pre_aggregation"] is True
    assert op_rel["recommended"]["fan_out_ratio_from_left"] > 1.15
    # Orphan payment samples capped at <= 10
    orphan_samples = (
        op_rel["right_orphan_samples"]
        if op_rel["right_table"] == "raw_payments"
        else op_rel["left_orphan_samples"]
    )
    assert 0 < len(orphan_samples) <= 10

    # Time-interval overlap detection on raw_entitlements
    assert len(res["time_interval_overlaps"]) >= 1
    ent_ov = next(o for o in res["time_interval_overlaps"] if o["table"] == "raw_entitlements")
    assert ent_ov["overlap_pair_count"] >= 15
    assert len(ent_ov["samples"]) <= 10


def test_audit_reconcile_and_domain_skill_audits(saas_project):
    ws, proj, _ = saas_project
    rec = reconcile_metrics(
        ws,
        proj,
        left_relation="raw_orders",
        right_relation="raw_payments",
        key="order_id",
        right_key="order_ref",
        metric="order_amount",
        right_metric="paid_amount",
        dims=["product_line", "channel"],
    )
    assert rec["status"] == "ok"
    assert rec["summary"]["mismatched_keys"] > 0
    causes = {c["root_cause"] for c in rec["root_cause_breakdown"]}
    assert "RIGHT_ONLY_ORPHAN" in causes
    assert "DUPLICATE_KEY_FANOUT" in causes or "VALUE_MISMATCH" in causes
    assert len(rec["top_diff_slices"]) > 0
    for cause, samps in rec["sample_keys_by_cause"].items():
        assert len(samps) <= 10

    # Domain Skill execution
    sm = SkillManager(ws)
    assert any(s["name"] == "saas-revenue-audit" for s in sm.list_skills())
    loaded = sm.load_skill("saas-revenue-audit")
    assert "saas_clean_order_id" in loaded["macros_sql"]

    ov_run = sm.run_skill_audit(proj, command="saas-revenue-audit:check_entitlement_overlap")
    assert ov_run["result"]["overlap_pair_count"] >= 15
    assert ov_run["result"]["future_start_count"] == 4

    three_way = sm.run_skill_audit(proj, command="saas-revenue-audit:check_refund_reconcile")
    assert three_way["result"]["orders_profile"]["duplicate_rows"] == 18
    assert three_way["result"]["three_way_reconciliation"]["payment_orphan_orders"] == 24
