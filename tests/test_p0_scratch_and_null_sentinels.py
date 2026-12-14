"""P0 regression tests: scratch.duckdb double-ATTACH safety & TDA/Hive null sentinel ingestion."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.core.state import StateManager
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.data.ingest import ingest_data, parse_null_strings_option
from bi_harness.export.exporter import export_page
from bi_harness.page.manager import PageManager
from bi_harness.views.manager import upsert_view


def test_reconcile_then_wasm_export_no_scratch_collision(saas_project):
    """Running `audit reconcile` (creating scratch.duckdb) immediately before `page export --mode wasm` must never fail."""
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(decisions={"basis": "net"}, skipped=True)

    upsert_view(
        ws,
        proj,
        view_name="mart_sales_p0",
        sql_text="""
        -- @description: Clean mart view for P0 export regression
        -- @grain: order_id
        SELECT
            UPPER(TRIM(order_id)) AS order_id,
            COALESCE(TRY_CAST(order_amount AS DOUBLE), 0.0) AS order_amount,
            CAST(order_date AS VARCHAR) AS order_date
        FROM raw_orders
        """,
    )

    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="P0 Scratch Export Regression")
    pm.upsert_widget(
        widget_id="w_kpi_p0",
        spec={
            "type": "kpi_strip",
            "title": "Core KPI",
            "section": "00",
            "span": 12,
            "query": {
                "view": "mart_sales_p0",
                "measures": [{"alias": "total_amt", "op": "sum", "column": "order_amount", "round": 2}],
            },
            "items": [{"label": "Total", "field": "total_amt", "format": "currency"}],
        },
    )

    # 1. Reconcile creates scratch.duckdb
    rec = reconcile_metrics(
        ws,
        proj,
        left_relation="raw_orders",
        right_relation="mart_sales_p0",
        key="order_id",
        metric="order_amount",
    )
    assert rec["status"] == "ok"
    assert proj.scratch_duckdb_path.exists()

    # 2. Immediately export wasm (previously triggered `database with name "scratch" already exists`)
    exp = export_page(ws, proj, mode="wasm", wasm_runtime="cdn")
    assert exp["status"] == "ok"
    assert Path(exp["output_path"]).exists()

    # 3. Run reconcile a second time + nested open_project_db(attach_scratch=True) + second export
    rec2 = reconcile_metrics(
        ws,
        proj,
        left_relation="raw_orders",
        right_relation="mart_sales_p0",
        key="order_id",
        metric="order_amount",
    )
    assert rec2["status"] == "ok"

    with open_project_db(proj, read_only=True, attach_scratch=True) as con1:
        with open_project_db(proj, read_only=True, attach_scratch=True) as con2:
            dbs = [r[0] for r in con2.execute("SELECT database_name FROM duckdb_databases()").fetchall()]
            assert "scratch" in dbs
            assert con1.execute("SELECT COUNT(*) FROM mart_sales_p0").fetchone()[0] > 0

    exp2 = export_page(ws, proj, mode="wasm", wasm_runtime="cdn")
    assert exp2["status"] == "ok"


def test_cli_reconcile_then_wasm_export(saas_project):
    """CLI end-to-end: `bih audit reconcile` followed immediately by `bih page export --mode wasm`."""
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(decisions={}, skipped=True)
    upsert_view(
        ws,
        proj,
        view_name="mart_cli_p0",
        sql_text="SELECT UPPER(TRIM(order_id)) AS order_id, COALESCE(TRY_CAST(order_amount AS DOUBLE), 0.0) AS order_amount FROM raw_orders",
    )
    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="CLI P0")
    pm.upsert_widget(
        widget_id="w_cli_kpi",
        spec={
            "type": "kpi_strip",
            "title": "CLI KPI",
            "section": "00",
            "span": 12,
            "query": {
                "view": "mart_cli_p0",
                "measures": [{"alias": "amt", "op": "sum", "column": "order_amount", "round": 2}],
            },
            "items": [{"label": "Amt", "field": "amt", "format": "currency"}],
        },
    )

    env = {"BIH_WORKSPACE": str(ws.root)}
    r1 = subprocess.run(
        [
            sys.executable,
            "-m",
            "bi_harness.cli.main",
            "audit",
            "reconcile",
            "--left",
            "raw_orders",
            "--right",
            "mart_cli_p0",
            "--key",
            "order_id",
            "--metric",
            "order_amount",
            "-p",
            proj.project_id,
        ],
        capture_output=True,
        text=True,
        env={**__import__("os").environ, **env},
        check=False,
    )
    assert r1.returncode == 0, r1.stdout + r1.stderr

    r2 = subprocess.run(
        [
            sys.executable,
            "-m",
            "bi_harness.cli.main",
            "page",
            "export",
            "--mode",
            "wasm",
            "--wasm-runtime",
            "cdn",
            "-p",
            proj.project_id,
        ],
        capture_output=True,
        text=True,
        env={**__import__("os").environ, **env},
        check=False,
    )
    assert r2.returncode == 0, r2.stdout + r2.stderr
    payload = json.loads(r2.stdout)
    assert payload["status"] == "ok"


def test_ingest_tda_hive_null_sentinels_and_profile(isolated_workspace, tmp_path):
    """TDA/Hive sentinels (`""` literal two quotes, \\N, \\\\N, empty string) must convert to SQL NULL and report both counts."""
    proj = isolated_workspace.init_project("tda_null_test", title="TDA Null Sentinel Test")

    csv_path = tmp_path / "tda_export.csv"
    # Note: RFC-4180 `""""""` unescapes to literal two double quotes `""` (exact format exported by TDA)
    csv_path.write_text(
        "\n".join(
            [
                "cid,org_name,amount,renew_day,code_str",
                '101,"""""",100.5,"""""",00123',
                r"102,\N,200.0,\N,00456",
                r"103,\\N,,2026-11-20,00789",
                '104,"",300.0,2026-11-21,"""""\"'.replace('\\"', '"'),
                "105,Acme Corp,400.5,2026-11-22,00999",
                '106,,"""""" ,2026-11-23,01000',
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    res = ingest_data(isolated_workspace, proj, source=str(csv_path), table_name="raw_tda")
    prof = res["profile"]
    cols = {c["name"]: c for c in prof["columns"]}

    # org_name: 5 out of 6 rows are sentinels ("", \N, \\N, "", blank) -> null_count == 5, sentinel_empty_count == 5
    assert cols["org_name"]["null_count"] == 5
    assert cols["org_name"]["sentinel_empty_count"] == 5
    assert cols["org_name"]["null_rate"] > 0.8

    # amount: 2 out of 6 rows are sentinels (empty, "") -> retyped back to DOUBLE with real NULLs!
    assert cols["amount"]["null_count"] == 2
    assert cols["amount"]["sentinel_empty_count"] == 2
    assert "DOUBLE" in cols["amount"]["type"].upper()
    assert abs(cols["amount"]["numeric"]["sum"] - 1001.0) < 1e-6

    # renew_day: 2 sentinels ("", \N) -> retyped cleanly to DATE!
    assert cols["renew_day"]["null_count"] == 2
    assert cols["renew_day"]["sentinel_empty_count"] == 2
    assert "DATE" in cols["renew_day"]["type"].upper()

    # code_str: leading-zero strings like '00123' must stay VARCHAR (never corrupted to int)
    assert "VARCHAR" in cols["code_str"]["type"].upper()
    assert cols["code_str"]["null_count"] == 1
    assert cols["code_str"]["sentinel_empty_count"] == 1

    # Custom --null-strings option
    custom_csv = tmp_path / "custom_nulls.csv"
    custom_csv.write_text("id,val\n1,NA\n2,N/A\n3,42\n", encoding="utf-8")
    res_custom = ingest_data(
        isolated_workspace,
        proj,
        source=str(custom_csv),
        table_name="raw_custom",
        null_strings=parse_null_strings_option("NA,N/A"),
    )
    c_val = {c["name"]: c for c in res_custom["profile"]["columns"]}["val"]
    assert c_val["null_count"] == 2
    assert c_val["sentinel_empty_count"] == 2

    # Disabling null conversion (`--null-strings none`) must flag remaining sentinels instead of reporting false health
    res_none = ingest_data(
        isolated_workspace,
        proj,
        source=str(csv_path),
        table_name="raw_tda_raw",
        null_strings=parse_null_strings_option("none"),
    )
    none_kinds = {f["kind"] for f in res_none["profile"]["noise_findings"]}
    assert "sentinel_empty_strings" in none_kinds
    none_org = {c["name"]: c for c in res_none["profile"]["columns"]}["org_name"]
    assert none_org["sentinel_empty_count"] == 5

    # audit discover must NOT falsely match two tables on literal "" or \N keys
    t1 = tmp_path / "t1.csv"
    t2 = tmp_path / "t2.csv"
    t1.write_text('order_id,v\n""""""",1\n\\N,2\nA1,3\n'.replace('"""""""', '""""""'), encoding="utf-8")
    t2.write_text('order_id,v\n""""""",9\n\\N,8\nB9,7\n'.replace('"""""""', '""""""'), encoding="utf-8")
    ingest_data(isolated_workspace, proj, source=str(t1), table_name="raw_s1", null_strings=[])
    ingest_data(isolated_workspace, proj, source=str(t2), table_name="raw_s2", null_strings=[])
    disc = discover_relationships(isolated_workspace, proj, tables=["raw_s1", "raw_s2"])
    assert disc["relationship_count"] == 0
