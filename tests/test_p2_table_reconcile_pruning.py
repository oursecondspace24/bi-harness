"""P2 tests: DataTable download_filename, composite-key & ignore-zero-diff reconcile, and extra_views SQLGlot pruning."""

from __future__ import annotations

import json
import os
import subprocess
import sys

import duckdb

from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.core.state import StateManager
from bi_harness.data.ingest import ingest_data
from bi_harness.export.exporter import export_page
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import validate_widget_spec
from bi_harness.views.manager import upsert_view


def test_data_table_download_filename_schema():
    spec = validate_widget_spec(
        {
            "id": "w_dt_p2",
            "type": "data_table",
            "title": "续费明细表",
            "download_filename": "renewal_detail.csv",
            "columns": [{"field": "period", "label": "周期", "format": "text"}],
        }
    )
    assert spec["download_filename"] == "renewal_detail.csv"


def test_reconcile_composite_keys_and_ignore_zero_diff(isolated_workspace, tmp_path):
    """Composite keys (a,b,c) and --ignore-zero-diff accurately filter zero-amount orphans from diffs."""
    proj = isolated_workspace.init_project("p2_reconcile", title="P2 Reconcile")

    l_csv = tmp_path / "left_comp.csv"
    r_csv = tmp_path / "right_comp.csv"
    l_csv.write_text(
        "\n".join(
            [
                "cid,renew_day,mode,dept,amt",
                "C1,2026-10-01,pkg,电销,1000.0",
                "C2,2026-10-02,pkg,自售,500.0",
                "C3,2026-10-03,npkg,区域,0.0",  # Zero-amount orphan on left only
                "C4,2026-10-04,pkg,电销,300.0",  # Real value mismatch vs right
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    r_csv.write_text(
        "\n".join(
            [
                "acct_id,due_date,pkg_mode,dept,paid_amt",
                "C1,2026-10-01,pkg,电销,1000.0",
                "C2,2026-10-02,pkg,自售,500.0",
                "C4,2026-10-04,pkg,电销,250.0",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    ingest_data(isolated_workspace, proj, source=str(l_csv), table_name="raw_l")
    ingest_data(isolated_workspace, proj, source=str(r_csv), table_name="raw_r")

    # 1. Default (ignore_zero_diff=False): C3 (0.0 orphan) and C4 (50.0 mismatch) both counted as mismatched
    rec_default = reconcile_metrics(
        isolated_workspace,
        proj,
        left_relation="raw_l",
        right_relation="raw_r",
        key="cid,renew_day,mode",
        right_key="acct_id,due_date,pkg_mode",
        metric="amt",
        right_metric="paid_amt",
        dims=["dept"],
        key_norm="trim_upper",
        ignore_zero_diff=False,
    )
    assert rec_default["summary"]["total_keys"] == 4
    assert rec_default["summary"]["matched_keys"] == 2
    assert rec_default["summary"]["mismatched_keys"] == 2
    assert rec_default["summary"]["zero_diff_orphan_count"] == 1
    assert "LEFT_ONLY_ORPHAN" in rec_default["sample_keys_by_cause"]

    # 2. With ignore_zero_diff=True: C3 is treated as MATCHED and excluded from diffs.parquet & slices
    rec_clean = reconcile_metrics(
        isolated_workspace,
        proj,
        left_relation="raw_l",
        right_relation="raw_r",
        key="cid,renew_day,mode",
        right_key="acct_id,due_date,pkg_mode",
        metric="amt",
        right_metric="paid_amt",
        dims=["dept"],
        key_norm="trim_upper",
        ignore_zero_diff=True,
    )
    assert rec_clean["summary"]["matched_keys"] == 3
    assert rec_clean["summary"]["mismatched_keys"] == 1
    assert rec_clean["summary"]["zero_diff_orphan_count"] == 1
    assert "LEFT_ONLY_ORPHAN" not in rec_clean["sample_keys_by_cause"]
    assert list(rec_clean["sample_keys_by_cause"].keys()) == ["VALUE_MISMATCH"]
    assert len(rec_clean["top_diff_slices"]) == 1
    assert rec_clean["top_diff_slices"][0]["dims"]["dept"] == "电销"

    # Verify diffs.parquet has only the 1 non-zero diff row
    con = duckdb.connect(":memory:")
    diff_rows = con.execute(
        f"SELECT norm_key, diff_amount FROM read_parquet('{rec_clean['diff_parquet_path']}')"
    ).fetchall()
    con.close()
    assert len(diff_rows) == 1
    assert diff_rows[0][0] == "C4|2026-10-04|PKG"
    assert abs(diff_rows[0][1] - 50.0) < 1e-6

    # 3. CLI `--key` composite + `--ignore-zero-diff`
    env = {**os.environ, "BIH_WORKSPACE": str(isolated_workspace.root)}
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "bi_harness.cli.main",
            "audit",
            "reconcile",
            "--left",
            "raw_l",
            "--right",
            "raw_r",
            "--key",
            "cid,renew_day,mode",
            "--right-key",
            "acct_id,due_date,pkg_mode",
            "--metric",
            "amt",
            "--right-metric",
            "paid_amt",
            "--key-norm",
            "trim_upper",
            "--ignore-zero-diff",
            "-p",
            proj.project_id,
        ],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    cli_out = json.loads(proc.stdout)
    assert cli_out["summary"]["mismatched_keys"] == 1
    assert cli_out["ignore_zero_diff"] is True


def test_exporter_prunes_extra_view_columns_and_avoids_false_pii(isolated_workspace, tmp_path):
    """SQLGlot column pruning on extra_views drops unreferenced columns (including unused PII columns)."""
    proj = isolated_workspace.init_project("p2_pruning", title="P2 ExtraView Pruning")
    StateManager(proj).approve_gate(decisions={}, skipped=True)

    main_csv = tmp_path / "main.csv"
    extra_csv = tmp_path / "extra.csv"
    main_csv.write_text("d,dept,rev\n2026-11-01,SMB,1000\n2026-11-02,ENT,2000\n", encoding="utf-8")
    extra_csv.write_text(
        "d,dept,pay_amt,unused_blob,customer_phone\n"
        "2026-11-01,SMB,900,huge_unused_text_1,13800138000\n"
        "2026-11-02,ENT,1800,huge_unused_text_2,13900139000\n",
        encoding="utf-8",
    )
    ingest_data(isolated_workspace, proj, source=str(main_csv), table_name="raw_main")
    ingest_data(isolated_workspace, proj, source=str(extra_csv), table_name="raw_extra")
    upsert_view(isolated_workspace, proj, view_name="mart_main", sql_text="SELECT * FROM raw_main")
    upsert_view(isolated_workspace, proj, view_name="mart_extra", sql_text="SELECT * FROM raw_extra")

    pm = PageManager(isolated_workspace, proj)
    pm.init_page(
        template="monitor",
        theme="exec_brief",
        title="Pruning Test",
        data_date="2026-11-24",
        global_filters=[{"id": "dept", "label": "部门", "type": "select", "default": "ALL"}],
    )
    pm.upsert_widget(
        widget_id="w_combo",
        spec={
            "type": "kpi_strip",
            "title": "主表+附表汇总",
            "section": "00",
            "span": 12,
            "query": {
                "view": "mart_main",
                "extra_views": ["mart_extra"],
                "filter_bindings": {"dept": "dept"},
                "sql_query": """
                    WITH a AS (SELECT SUM(rev) AS rev FROM mart_main WHERE {{dim_filters}}),
                         b AS (SELECT SUM(e.pay_amt) AS pay FROM mart_extra e WHERE {{dim_filters}})
                    SELECT a.rev, b.pay FROM a CROSS JOIN b
                """,
            },
            "items": [
                {"label": "收入", "field": "rev", "format": "currency"},
                {"label": "实付", "field": "pay", "format": "currency"},
            ],
        },
    )

    # Export with allow_pii=False MUST succeed because `customer_phone` and `unused_blob` are pruned from mart_extra!
    exp = export_page(isolated_workspace, proj, mode="wasm", wasm_runtime="cdn", allow_pii=False)
    assert exp["status"] == "ok"
    assert exp["pii_warnings"] == []
    assert sorted(exp["pruned_views"]["mart_extra"]) == ["dept", "pay_amt"]
    assert "unused_blob" not in exp["pruned_views"]["mart_extra"]
    assert "customer_phone" not in exp["pruned_views"]["mart_extra"]
