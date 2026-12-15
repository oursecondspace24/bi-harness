"""Document scoped audits run against immutable BIHX snapshots."""

from __future__ import annotations

import asyncio
import hashlib
import json

import duckdb
from typer.testing import CliRunner

from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.cli.main import app
from bi_harness.core.global_config import save_global_settings
from bi_harness.mcp_server.server import create_mcp_server
from bi_harness.page import documents, models


def _sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_document_audits_are_read_only_and_scoped_to_the_selected_document(
    isolated_workspace, tmp_path, monkeypatch
):
    ws = isolated_workspace
    folder = tmp_path / "audit-project"
    folder.mkdir()
    p = ws.open_folder(folder, initialize=True)
    board = documents.create_draft(ws, p, "Audit fixture", [])
    d = documents.document(p, board["document_id"])
    (p.root / "left.csv").write_text(
        "order_id,amount,product_line\nORD-1,100,core\nORD-2,70,plus\nORD-3,5,core\n",
        encoding="utf8",
    )
    (p.root / "right.csv").write_text(
        "order_ref,paid_amount,product_line\n1,90,core\n2,70,plus\nPAY-4,12,extra\n",
        encoding="utf8",
    )
    models.ingest(ws, d, "left.csv", "orders")
    models.ingest(ws, d, "right.csv", "payments")

    snapshot_hash = _sha256(d.duckdb_path)
    lineage_bytes = d.lineage_path.read_bytes()
    discovery = discover_relationships(ws, d, tables=["orders", "payments"])
    reconciliation = reconcile_metrics(
        ws,
        d,
        left_relation="orders",
        right_relation="payments",
        key="order_id",
        right_key="order_ref",
        metric="amount",
        right_metric="paid_amount",
        dims=["product_line"],
    )

    assert discovery["project_id"] == p.project_id
    assert discovery["document_id"] == d.document_id
    assert discovery["relationship_count"] == 1
    assert reconciliation["project_id"] == p.project_id
    assert reconciliation["document_id"] == d.document_id
    assert reconciliation["summary"]["mismatched_keys"] == 3
    assert reconciliation["scratch_table"] is None
    assert (d.document_dir / "artifacts" / "audit_discover_latest.json").is_file()
    assert (
        d.document_dir
        / "artifacts"
        / f"reconcile_{reconciliation['reconcile_id']}_report.json"
    ).is_file()
    assert (
        d.document_dir
        / "artifacts"
        / f"reconcile_{reconciliation['reconcile_id']}_diffs.parquet"
    ).is_file()
    with duckdb.connect(":memory:") as con:
        assert (
            con.execute(
                f"SELECT COUNT(*) FROM read_parquet('{reconciliation['diff_parquet_path']}')"
            ).fetchone()[0]
            == 3
        )

    # Document audits may write scoped report files, but never model data,
    # lineage, project legacy storage, or a persistent scratch catalog.
    assert _sha256(d.duckdb_path) == snapshot_hash
    assert d.lineage_path.read_bytes() == lineage_bytes
    assert not d.scratch_duckdb_path.exists()
    assert not p.duckdb_path.exists()

    monkeypatch.setenv("BIH_WORKSPACE", str(ws.root))
    runner = CliRunner()
    cli_discover = runner.invoke(
        app,
        [
            "audit",
            "discover",
            "--project",
            p.project_id,
            "--document-id",
            d.document_id,
            "--tables",
            "orders,payments",
        ],
    )
    assert cli_discover.exit_code == 0, cli_discover.output
    assert json.loads(cli_discover.output)["document_id"] == d.document_id
    cli_reconcile = runner.invoke(
        app,
        [
            "audit",
            "reconcile",
            "--project",
            p.project_id,
            "--document-id",
            d.document_id,
            "--left",
            "orders",
            "--right",
            "payments",
            "--key",
            "order_id",
            "--right-key",
            "order_ref",
            "--metric",
            "amount",
            "--right-metric",
            "paid_amount",
            "--dims",
            "product_line",
        ],
    )
    assert cli_reconcile.exit_code == 0, cli_reconcile.output
    assert json.loads(cli_reconcile.output)["document_id"] == d.document_id

    save_global_settings({"mcp_server": True})
    server = create_mcp_server(ws)

    async def call(name, **kwargs):
        result = await server.call_tool(
            name,
            {"project_id": p.project_id, "document_id": d.document_id, **kwargs},
        )
        return json.loads(result.content[0].text)

    async def mcp_audits():
        found = await call("audit_discover", tables=["orders", "payments"])
        reconciled = await call(
            "audit_reconcile",
            left_relation="orders",
            right_relation="payments",
            key="order_id",
            right_key="order_ref",
            metric="amount",
            right_metric="paid_amount",
            dims=["product_line"],
        )
        return found, reconciled

    mcp_discovery, mcp_reconciliation = asyncio.run(mcp_audits())
    assert mcp_discovery["document_id"] == d.document_id
    assert mcp_reconciliation["document_id"] == d.document_id
    assert mcp_reconciliation["summary"]["mismatched_keys"] == 3
    assert _sha256(d.duckdb_path) == snapshot_hash
    assert d.lineage_path.read_bytes() == lineage_bytes
    assert not d.scratch_duckdb_path.exists()
    assert not p.duckdb_path.exists()
    assert not list(d.document_dir.rglob(".bih-tmp-*"))


def test_document_audit_rejects_folder_without_document(isolated_workspace, tmp_path):
    from bi_harness.core.errors import HarnessError

    ws = isolated_workspace
    folder = tmp_path / "ordinary-folder"
    folder.mkdir()
    project = ws.open_folder(folder)

    try:
        discover_relationships(ws, project)
    except HarnessError as exc:
        assert "document_id" in str(exc)
    else:
        raise AssertionError(
            "folder audit should require an explicitly selected BIHX document"
        )

    assert list(folder.iterdir()) == []
