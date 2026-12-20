"""Tests for static HTML exporter: PII guard, size circuit breaker, snapshot mode, and wasm column pruning."""

from __future__ import annotations

from pathlib import Path
import pytest

from bi_harness.core.errors import PIIGuardError, SizeCircuitBreakerError
from bi_harness.core.state import StateManager
from bi_harness.export.exporter import export_page
from bi_harness.page.manager import PageManager
from bi_harness.views.manager import upsert_view


def test_export_pii_guard_blocks_email_column_and_succeeds_after_pruning(saas_project):
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(skipped=True)

    # View containing PII `contact_email`
    upsert_view(
        ws,
        proj,
        view_name="mart_with_pii",
        sql_text="SELECT account_id, account_name, plan_tier, contact_email FROM raw_accounts",
    )
    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="导出测试看板")
    pm.upsert_widget(
        widget_id="w_acc",
        spec={
            "id": "w_acc",
            "type": "data_table",
            "title": "客户明细",
            "query": {"view": "mart_with_pii", "columns": ["account_id", "contact_email"], "limit": 20},
        },
    )

    # Must block due to PII column `contact_email`
    with pytest.raises(PIIGuardError) as exc_info:
        export_page(ws, proj, mode="snapshot")
    assert any(f["column"] == "contact_email" for f in exc_info.value.details["pii_findings"])

    # Clean mart view without PII exports cleanly in BOTH snapshot and wasm modes
    upsert_view(
        ws,
        proj,
        view_name="mart_clean_orders",
        sql_text="""
            SELECT
                saas_clean_order_id(order_id) AS order_id,
                saas_clean_account_id(account_id) AS account_id,
                CAST(order_date AS DATE) AS order_date,
                STRFTIME(CAST(order_date AS DATE), '%Y-%m') AS order_month,
                product_line,
                channel,
                order_amount AS net_amount,
                saas_is_paid_order(order_amount, order_status) AS is_paid_order
            FROM raw_orders
        """,
    )
    pm.init_page(
        template="monitor",
        theme="exec_brief",
        title="干净经营看板",
        global_filters=[
            {"id": "date_range", "label": "时间范围", "type": "date_range", "default": {"start": "2026-01-01", "end": "2026-06-30"}}
        ],
    )
    pm.upsert_widget(
        widget_id="w_kpi",
        spec={
            "id": "w_kpi",
            "type": "kpi_strip",
            "title": "核心 KPI",
            "query": {
                "view": "mart_clean_orders",
                "measures": [
                    {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                    {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
                ],
                "filter_bindings": {"date_range": "order_date"},
            },
            "items": [
                {"label": "净收入", "field": "net_gmv", "format": "currency", "featured": True},
                {"label": "付费企业数", "field": "paid_accounts", "format": "integer"},
            ],
        },
    )

    # 1. Snapshot mode (real built shell.html)
    snap = export_page(ws, proj, mode="snapshot", with_lineage=True)
    snap_path = Path(snap["output_path"])
    assert snap_path.exists()
    html_text = snap_path.read_text(encoding="utf-8")
    assert "window.__BI_HARNESS_EXPORT__" in html_text
    assert "/*__BI_HARNESS_PAYLOAD__*/" not in html_text
    assert "干净经营看板" in html_text

    # 2. WASM mode verifies exact column pruning (does NOT include unused `channel` / `product_line` / `order_month`)
    wasm_cdn = export_page(ws, proj, mode="wasm", wasm_runtime="cdn", with_lineage=True)
    pruned_cols = set(wasm_cdn["pruned_views"]["mart_clean_orders"])
    assert {"account_id", "net_amount", "is_paid_order", "order_date"}.issubset(pruned_cols)
    assert "channel" not in pruned_cols
    assert "product_line" not in pruned_cols
    assert Path(wasm_cdn["output_path"]).exists()

    # 3. WASM inline mode packages gzipped DuckDB-WASM assets cleanly
    wasm_inline = export_page(ws, proj, mode="wasm", wasm_runtime="inline")
    assert Path(wasm_inline["output_path"]).exists()
    assert 10.0 < wasm_inline["file_size_mb"] < 25.0

    # 4. Size circuit breaker triggers cleanly on tight max_data_mb
    with pytest.raises(SizeCircuitBreakerError):
        export_page(ws, proj, mode="wasm", wasm_runtime="cdn", max_data_mb=0.0001)


def test_wasm_count_only_does_not_copy_source_columns(saas_project, tmp_path):
    import base64
    import json

    import duckdb

    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(skipped=True)
    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="账号统计")
    pm.upsert_widget(
        widget_id="counts",
        spec={
            "type": "data_table",
            "title": "账号数量",
            "query": {"view": "raw_accounts", "measures": [{"op": "count", "alias": "total"}]},
        },
    )
    result = export_page(ws, proj, mode="wasm", wasm_runtime="cdn")
    assert result["pruned_views"] == {"raw_accounts": []}
    html = Path(result["output_path"]).read_text(encoding="utf-8")
    body = html.split("window.__BI_HARNESS_EXPORT__ = ", 1)[1]
    payload, _ = json.JSONDecoder().raw_decode(body)
    parquet = tmp_path / "counts.parquet"
    parquet.write_bytes(base64.b64decode(payload["wasm_parquets"]["raw_accounts"]["parquet_b64"]))
    with duckdb.connect(":memory:") as db:
        table = db.read_parquet(str(parquet))
        assert table.columns == ["__bih_row"]
        count = db.execute("SELECT count(*) FROM read_parquet(?)", [str(parquet)]).fetchone()[0]
        assert count == payload["snapshots"]["counts"]["rows"][0]["total"] > 0
