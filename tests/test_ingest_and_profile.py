"""Tests for multi-format data ingestion (CSV/XLSX) and automated single-table profiling."""

from __future__ import annotations

from pathlib import Path

from bi_harness.core.workspace import Workspace
from bi_harness.data.ingest import ingest_data


def test_ingest_csv_and_xlsx_detects_all_planted_anomalies(isolated_workspace: Workspace, tmp_path: Path):
    from examples.saas_dirty_dataset.generate import generate_dataset

    data_dir = tmp_path / "raw"
    generate_dataset(data_dir, seed=42)
    proj = isolated_workspace.init_project("prof_test")

    # 1. Accounts CSV: test accounts & dirty whitespace
    acc_res = ingest_data(isolated_workspace, proj, source=str(data_dir / "raw_accounts.csv"), table_name="raw_accounts")
    acc_prof = acc_res["profile"]
    assert acc_prof["row_count"] == 180
    acc_kinds = {f["kind"] for f in acc_prof["noise_findings"]}
    assert "dirty_whitespace" in acc_kinds
    assert "test_or_internal_noise" in acc_kinds

    # 2. Orders CSV: duplicate PK retries, negative refunds, zero trials, 3-day date gap
    ord_res = ingest_data(isolated_workspace, proj, source=str(data_dir / "raw_orders.csv"), table_name="raw_orders")
    ord_prof = ord_res["profile"]
    assert ord_prof["row_count"] == 1200
    pk = next(p for p in ord_prof["candidate_primary_keys"] if p["column"] == "order_id")
    assert pk["is_unique"] is False
    assert pk["duplicate_excess_rows"] == 18
    assert len(pk["duplicate_key_samples"]) <= 10

    tc = next(t for t in ord_prof["time_continuity"] if t["column"] == "order_date")
    assert tc["missing_day_count"] == 3
    assert set(tc["missing_days_sample"]) == {"2026-04-12", "2026-04-13", "2026-04-14"}

    ord_kinds = {f["kind"] for f in ord_prof["noise_findings"]}
    assert {"zero_values", "negative_values", "date_partition_gap"}.issubset(ord_kinds)

    # 3. Payments XLSX: Excel ingestion works cleanly
    pay_res = ingest_data(isolated_workspace, proj, source=str(data_dir / "raw_payments.xlsx"), table_name="raw_payments")
    assert pay_res["profile"]["row_count"] == 1562

    # 4. Entitlements CSV: future dates detected
    ent_res = ingest_data(isolated_workspace, proj, source=str(data_dir / "raw_entitlements.csv"), table_name="raw_entitlements")
    ent_tc = next(t for t in ent_res["profile"]["time_continuity"] if t["column"] == "start_date")
    assert ent_tc["future_date_count"] == 4
