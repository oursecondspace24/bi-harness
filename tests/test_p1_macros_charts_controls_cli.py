"""P1 tests: {{data_date}} global macros, rate charts, control_bar, CLI governance & view refresh-all."""

from __future__ import annotations

import json
import os
import subprocess
import sys

from bi_harness.core.macros import build_date_macros, expand_date_macros, resolve_dynamic_date_preset
from bi_harness.core.state import StateManager
from bi_harness.page import changes
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import validate_widget_spec
from bi_harness.query.compiler import compile_semantic_query
from bi_harness.views.manager import refresh_all_views, upsert_view


def test_data_date_macros_and_view_refresh_all(saas_project):
    """{{data_date}} macros expand in views & queries, and updating data_date + refresh-all updates materialized views."""
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(decisions={}, skipped=True)
    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="Macro Test", data_date="2026-11-24")

    # Verify macros + dynamic presets
    m = build_date_macros("2026-11-24")
    assert m["data_date"] == "2026-11-24"
    assert m["data_date_month_start"] == "2026-11-01"
    assert m["data_date_ytd_start"] == "2026-01-01"
    assert m["data_date_quarter_start"] == "2026-10-01"
    assert m["data_date_prev_day"] == "2026-11-23"

    assert resolve_dynamic_date_preset("today", "2026-11-24") == {"start": "2026-11-24", "end": "2026-11-24"}
    assert resolve_dynamic_date_preset("last_7d", "2026-11-24") == {"start": "2026-11-18", "end": "2026-11-24"}
    assert resolve_dynamic_date_preset("last_30d", "2026-11-24") == {"start": "2026-10-26", "end": "2026-11-24"}
    assert resolve_dynamic_date_preset("mtd", "2026-11-24") == {"start": "2026-11-01", "end": "2026-11-24"}
    assert resolve_dynamic_date_preset("qtd", "2026-11-24") == {"start": "2026-10-01", "end": "2026-11-24"}
    assert resolve_dynamic_date_preset("ytd", "2026-11-24") == {"start": "2026-01-01", "end": "2026-11-24"}

    assert expand_date_macros("SELECT DATE '{{data_date}}', {{data_date_month_start}}", "2026-11-24") == (
        "SELECT DATE '2026-11-24', '2026-11-01'"
    )

    # Create layered views using {{data_date}} macro (raw template preserved on disk!)
    upsert_view(
        ws,
        proj,
        view_name="stg_orders_macro",
        sql_text="""
        -- @description: Stg orders with data_date macro
        SELECT order_id, order_amount, DATE '{{data_date}}' AS snap_dt
        FROM raw_orders
        """,
    )
    upsert_view(
        ws,
        proj,
        view_name="mart_orders_macro",
        sql_text="""
        -- @description: Materialized mart depending on stg_orders_macro
        -- @materialized: true
        SELECT snap_dt, COUNT(*) AS cnt, ROUND(SUM(order_amount), 2) AS amt
        FROM stg_orders_macro
        GROUP BY 1
        """,
    )
    # Template macro must still exist in saved SQL file!
    assert "{{data_date}}" in (proj.views_dir / "stg_orders_macro.sql").read_text(encoding="utf-8")

    # Update single data_date via set_meta and run refresh_all_views -> topological order stg -> mart!
    pm.set_meta(data_date="2026-11-28")
    assert StateManager(proj).load_state()["data_date"] == "2026-11-28"

    ref = refresh_all_views(ws, proj)
    assert ref["status"] == "ok"
    assert ref["data_date"] == "2026-11-28"
    assert ref["order"].index("stg_orders_macro") < ref["order"].index("mart_orders_macro")

    # Widget query compiler uses data_date (no hardcoded '2026-11-22')
    compiled = compile_semantic_query(
        {
            "view": "mart_orders_macro",
            "sql_query": "SELECT * FROM mart_orders_macro WHERE snap_dt BETWEEN {{date_start}} AND {{date_end}} AND snap_dt <= {{data_date}}",
        },
        [{"name": "snap_dt", "type": "DATE"}, {"name": "cnt", "type": "BIGINT"}, {"name": "amt", "type": "DOUBLE"}],
        active_global_filters={},
        data_date="2026-11-28",
    )
    assert "'2026-11-28'" in compiled.sql
    assert "2026-11-22" not in compiled.sql


def test_rate_chart_schemas_and_control_bar():
    """TrendDualAxis percent/currency formats, HorizontalBar value_mode=rate, and control_bar validate cleanly."""
    trend = validate_widget_spec(
        {
            "id": "w_ren_trend",
            "type": "trend_dual_axis",
            "title": "到期数与续费率趋势",
            "x_field": "period",
            "left_y_format": "currency",
            "right_y_format": "percent",
            "left_series": [{"field": "due_amt", "name": "应续金额", "chart_type": "bar", "value_format": "currency"}],
            "right_series": [{"field": "ren_rate", "name": "续费率", "chart_type": "line", "value_format": "percent"}],
        }
    )
    assert trend["left_y_format"] == "currency"
    assert trend["right_y_format"] == "percent"

    hbar = validate_widget_spec(
        {
            "id": "w_ren_dept",
            "type": "horizontal_bar",
            "title": "分部门续费率",
            "label_field": "dg",
            "value_field": "ren_rate",
            "value_mode": "rate",
        }
    )
    assert hbar["value_mode"] == "rate"

    cbar = validate_widget_spec(
        {
            "id": "w_ctl_s04",
            "type": "control_bar",
            "title": "续费筛选",
            "section": "04",
            "controls": [
                {
                    "id": "s04_ver",
                    "label": "版本",
                    "type": "select",
                    "display": "dropdown",
                    "default": "ALL",
                    "options": [{"label": "全部", "value": "ALL"}, {"label": "高版本", "value": "高版本"}],
                }
            ],
        }
    )
    assert cbar["type"] == "control_bar"
    assert cbar["bare"] is True


def test_cli_governance_loop_commands(saas_project, tmp_path):
    """CLI governance commands: set-meta, set-filters, set-controls, widget reorder/delete, view refresh-all, metric-tree upsert."""
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(decisions={}, skipped=True)
    upsert_view(ws, proj, view_name="stg_g", sql_text="SELECT order_id, order_amount FROM raw_orders")
    upsert_view(ws, proj, view_name="mart_g", sql_text="SELECT COUNT(*) AS cnt, SUM(order_amount) AS amt FROM stg_g")

    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="Gov Test", data_date="2026-11-20")
    for wid in ("w_a", "w_b", "w_c"):
        pm.upsert_widget(
            widget_id=wid,
            spec={"type": "insight_markdown", "title": wid, "section": "01", "markdown": wid},
        )

    env = {**os.environ, "BIH_WORKSPACE": str(ws.root)}

    def run_bih(*args: str) -> dict:
        p = subprocess.run(
            [sys.executable, "-m", "bi_harness.cli.main", *args, "-p", proj.project_id],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        assert p.returncode == 0, p.stdout + p.stderr
        return json.loads(p.stdout)

    # 1. page set-meta
    r_meta = run_bih("page", "set-meta", "--data-date", "2026-11-25", "--title", "Updated Gov Title")
    assert r_meta["data_date"] == "2026-11-25"
    assert r_meta["title"] == "Updated Gov Title"

    # 2. page set-filters
    f_file = tmp_path / "filters.json"
    f_file.write_text(
        json.dumps([{"id": "date_range", "label": "日期", "type": "date_range", "default": "ytd"}]),
        encoding="utf-8",
    )
    r_flt = run_bih("page", "set-filters", "--filters-file", str(f_file))
    assert len(r_flt["global_filters"]) == 1

    # 3. page set-controls
    c_file = tmp_path / "ctls.json"
    c_file.write_text(
        json.dumps(
            [
                {
                    "id": "s01_ver",
                    "label": "版本",
                    "type": "select",
                    "display": "dropdown",
                    "anchor_before_widget_id": "w_b",
                    "options": [{"label": "全部", "value": "ALL"}],
                }
            ]
        ),
        encoding="utf-8",
    )
    r_ctl = run_bih("page", "set-controls", "--section", "01", "--file", str(c_file))
    assert r_ctl["section_controls"]["01"][0]["anchor_before_widget_id"] == "w_b"

    # 4. widget reorder & delete
    r_re = run_bih("widget", "reorder", "--section", "01", "--order", "w_c,w_a,w_b")
    assert r_re["widget_order"] == ["w_c", "w_a", "w_b"]
    previous_group = changes.history_state(proj)["undo"]
    before = pm._load_page()
    r_del = run_bih("widget", "delete", "--id", "w_b")
    assert r_del["deleted"] == "w_b"
    # The fixed header, the section card and the two remaining widgets.
    assert r_del["remaining_count"] == 4
    after = pm._load_page()
    control = before["section_controls"]["01"][0]
    assert after["section_controls"]["01"] == [{k: v for k, v in control.items() if k != "anchor_before_widget_id"}]
    assert changes.replay(pm)["undo"] == previous_group
    restored = pm._load_page()
    assert restored["widgets"] == before["widgets"]
    assert restored["section_controls"] == before["section_controls"]
    changes.replay(pm, redo=True)
    assert pm._load_page()["section_controls"] == after["section_controls"]
    assert pm.find_widget("w_b") is None

    # 5. view refresh-all
    r_ref = run_bih("view", "refresh-all")
    assert r_ref["refreshed_count"] == 2
    assert r_ref["order"] == ["stg_g", "mart_g"]

    # 6. metric-tree upsert (single metric + full)
    m_file = tmp_path / "m_single.json"
    m_file.write_text(
        json.dumps({"name": "续费率", "unit": "%", "nonAdditive": True, "formula": "续费客户数/应续客户数"}),
        encoding="utf-8",
    )
    r_mt = run_bih("metric-tree", "upsert", "--id", "m_ren_rate", "--file", str(m_file))
    assert r_mt["total_metrics"] == 1
    assert r_mt["non_additive"] == 1


def test_subtree_delete_only_unanchors_owned_nodes(isolated_workspace):
    project = isolated_workspace.init_project("anchors")
    pm = PageManager(isolated_workspace, project)
    pm.init_page(template="explore", theme="exec_brief")
    pm.insert_widgets([
        {"id": "parent", "type": "card", "title": "Parent"},
        {"id": "child", "type": "layout", "title": "Nested", "parent_id": "parent"},
        {"id": "leaf", "type": "text", "title": "Leaf", "parent_id": "child"},
        {"id": "sibling", "type": "text", "title": "Sibling", "parent_id": "parent"},
    ])
    ids = ["parent", "child", "leaf", "sibling"]
    pm.set_section_controls(section="00", controls=[
        {"id": f"filter_{key}", "type": "select", "label": key, "anchor_before_widget_id": key}
        for key in ids
    ])
    before = pm._load_page()
    item = changes.get_widget(pm, "child")
    changes.tree_edit(pm, "delete", "child", item["revision"], subtree_revision=item["subtree_revision"])
    after = pm._load_page()
    assert [w["id"] for w in after["widgets"] if not w.get("section_card")] == ["parent", "sibling", "__bih_hero"]
    assert [c.get("anchor_before_widget_id") for c in after["section_controls"]["00"]] == ["parent", None, None, "sibling"]
    changes.replay(pm)
    assert pm._load_page()["section_controls"] == before["section_controls"]
    assert pm._load_page()["widgets"] == before["widgets"]
    changes.replay(pm, redo=True)
    assert pm._load_page()["section_controls"] == after["section_controls"]
