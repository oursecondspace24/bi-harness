"""Portable BIHX v3: reference privacy, offline portability, relink and rollback."""

import json
import sqlite3
import zipfile
from contextlib import closing

import duckdb
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import documents, external, models
from bi_harness.page.manager import PageManager


@pytest.fixture
def board(isolated_workspace, tmp_path):
    ws = isolated_workspace
    directory = tmp_path / "project"
    directory.mkdir()
    p = ws.open_folder(directory, initialize=True)
    return ws, documents.document(p, documents.create_draft(ws, p, "Test", [])["document_id"])


def opened(ws, path):
    result = documents.open_file(ws, path)
    return documents.document(ws.get_project(result["project_id"]), result["document_id"])


def test_reference_omits_rows_and_derived_results_and_reconnects(board, tmp_path):
    ws, d = board
    file = d.root / "sensitive.csv"
    file.write_text("n,customer\n3,CONFIDENTIAL_CUSTOMER\n")
    models.ingest(ws, d, file, "orders")
    models.upsert(ws, d, "v", "select * from orders")
    models.upsert(ws, d, "summary", "select * from v")
    pm = PageManager(ws, d)
    pm.upsert_widget(
        widget_id="sales",
        spec={"title": "Data", "type": "data_table", "query": {"view": "summary", "columns": ["customer"]}},
    )
    other = d.root / "public.json"
    other.write_text('[{"n":22}]')
    models.ingest(ws, d, other, "public_data")
    pm.upsert_widget(
        widget_id="public",
        spec={"title": "Data", "type": "data_table", "query": {"view": "public_data", "columns": ["n"]}},
    )
    state = external.status(ws, d)
    external.pack(ws, d, "snapshot", [state["sources"][1]["source_id"]], state["revision"])
    with pytest.raises(RevisionConflict):
        external.pack(ws, d, "file", revision=state["revision"])
    package = tmp_path / "mix.bihx"
    documents.save(ws, d, package)
    with zipfile.ZipFile(package) as z:
        assert [n for n in z.namelist() if n.startswith("datasets/")] == ["datasets/public_data.parquet"]
        for name in ["snapshot.json", "sources.json", "manifest.json", "dashboard.json", "model.json"]:
            assert b"CONFIDENTIAL_CUSTOMER" not in z.read(name)
            assert str(d.root).encode() not in z.read(name)
        snaps = json.loads(z.read("snapshot.json"))["snapshots"]
        assert snaps["sales"]["kind"] == "missing"
        assert snaps["public"]["rows"] == [{"n": 22}]
    peer = opened(ws, package)
    assert set(documents.info(peer)["missing"]) == {"summary", "v", "orders"}
    pm = PageManager(ws, peer)
    assert pm.query_widget_data("sales")["kind"] == "missing"
    assert pm.query_widget_data("public")["rows"] == [{"n": 22}]
    sid = external.status(ws, peer)["sources"][0]["source_id"]
    bad = tmp_path / "bad.csv"
    bad.write_text("n,customer,extra\n3,PRIVATE,changed\n")
    before = documents.info(peer)
    with pytest.raises(HarnessError, match="保留快照"):
        external.relink(ws, peer, path=bad, source_id=sid)
    assert documents.info(peer) == before
    external.relink(ws, peer, path=file, source_id=sid)
    assert pm.query_widget_data("sales")["rows"] == [{"customer": "CONFIDENTIAL_CUSTOMER"}]
    file.write_text("n,customer\n4,UPDATED\n")
    external.refresh(ws, peer, [sid])
    assert pm.query_widget_data("sales")["rows"] == [{"customer": "UPDATED"}]
    file.write_text("n,customer\n4,6\n")
    with pytest.raises(HarnessError, match="保留快照"):
        external.refresh(ws, peer, [sid])
    assert pm.query_widget_data("sales")["rows"] == [{"customer": "UPDATED"}]


@pytest.mark.parametrize("extension", ["sqlite", "duckdb"])
def test_database_tables_views_whole_file_once_and_removal(board, tmp_path, extension):
    ws, d = board
    source = d.root / ("warehouse." + extension)
    conn = duckdb.connect(str(source)) if extension == "duckdb" else sqlite3.connect(source)
    with closing(conn) as db:
        db.execute('CREATE TABLE "Sales Data"(sku VARCHAR, price INTEGER)')
        db.execute("INSERT INTO \"Sales Data\" VALUES ('foo',15)")
        db.execute('CREATE VIEW totals AS SELECT sum(price) AS total FROM "Sales Data"')
        db.execute("CREATE TABLE hidden(n INTEGER)")
        db.commit()
    initial = source.read_bytes()
    inspected = external.inspect_source(ws, d, source)
    wanted = [row for row in inspected["tables"] if row["source_table"] != "hidden"]
    assert len(wanted) == 2
    state = external.add(ws, d, source, wanted)
    assert len(state["sources"]) == 1 and not state["embedded"]
    assert source.read_bytes() == initial
    sid = state["sources"][0]["source_id"]
    packed = external.pack(ws, d, "file")
    assert len(packed["embedded"]) == 2 and packed["estimated_bytes"] > len(initial)
    source.unlink()
    path = tmp_path / "shared.bihx"
    documents.save(ws, d, path)
    with zipfile.ZipFile(path) as z:
        assert [p for p in z.namelist() if p.startswith("sources/")] == [f"sources/{sid}.{extension}"]
    restored = opened(ws, path)
    with open_project_db(restored, read_only=True) as db:
        assert db.execute("select total from raw_warehouse_totals").fetchone()[0] == 15
    again = tmp_path / "again.bihx"
    documents.save(ws, restored, again)
    with zipfile.ZipFile(again) as z:
        assert f"sources/{sid}.{extension}" in z.namelist()
    external.pack(ws, restored, "reference")
    documents.save(ws, restored)
    with zipfile.ZipFile(again) as z:
        assert not any(p.startswith(("sources/", "datasets/")) for p in z.namelist())
    with open_project_db(restored, read_only=True) as db:
        assert db.execute("select total from raw_warehouse_totals").fetchone()[0] == 15


def test_http_multiple_excel_sheets_and_directory_reconnect(board, tmp_path):
    from bi_harness.server.app import create_app

    ws, d = board
    workbook = Workbook()
    for name in ["One", "Two"]:
        sheet = workbook.create_sheet(name)
        sheet.append(["key", "amount"])
        sheet.append([name, 5])
    del workbook["Sheet"]
    file = d.root / "sales.xlsx"
    workbook.save(file)
    client = TestClient(create_app(ws))
    root = f"/api/projects/{d.project_id}/documents/{d.document_id}/external"
    tables = client.post(root + "/inspect", json={"path": str(file)}).json()["tables"]
    assert [r["sheet_name"] for r in tables] == ["One", "Two"]
    result = client.post(root + "/add", json={"path": str(file), "tables": tables})
    assert result.is_success, result.text
    assert len(result.json()["sources"]) == 1
    assert client.post(root + "/pack", json={"mode": "snapshot", "revision": "stale"}).status_code == 409
    state = client.get(root).json()
    assert state["sources"][0]["mode"] == "reference"
    path = tmp_path / "ref.bihx"
    documents.save(ws, d, path)
    peer = opened(ws, path)
    assert len(documents.info(peer)["missing"]) == 2
    external.relink(ws, peer, directory=d.root)
    assert not documents.info(peer)["missing"]
    with open_project_db(peer, read_only=True) as con:
        assert con.execute("select amount from raw_sales_two").fetchone()[0] == 5


def test_full_file_is_one_generation_even_if_author_edits_before_save(board, tmp_path):
    ws, d = board
    path = d.root / "sale.csv"
    path.write_text("amount\n1\n")
    models.ingest(ws, d, path, "sales")
    path.write_text("amount\n2\n")
    external.pack(ws, d, "file")
    path.write_text("amount\n3\n")
    package = tmp_path / "snapshot.bihx"
    documents.save(ws, d, package)
    peer = opened(ws, package)
    assert not documents.info(peer)["dirty"]
    with open_project_db(peer, read_only=True) as db:
        assert db.execute("select amount from sales").fetchone()[0] == 2
    with zipfile.ZipFile(package) as z:
        source = json.loads(z.read("sources.json"))["sources"][0]
        assert z.read(source["embedded_path"]) == b"amount\n2\n"
    path.write_text("other\n3\n")
    before = documents.info(d)
    with pytest.raises(HarnessError, match="保留快照"):
        external.refresh(ws, d)
    assert documents.info(d) == before
    documents.save(ws, d)
    with zipfile.ZipFile(package) as z:
        assert z.read(source["embedded_path"]) == b"amount\n2\n"


def test_missing_full_file_cache_is_reported_without_breaking_status(board, tmp_path):
    from bi_harness.core.storage import replace_json

    ws, d = board
    (d.root / "sales.csv").write_text("amount\n2\n")
    models.ingest(ws, d, "sales.csv", "sales")
    external.pack(ws, d, "file")
    meta = models._local(d)
    meta.pop("originals")
    replace_json(d.document_dir / "local.json", meta)

    status = external.status(ws, d)
    assert status["sources"][0]["original_available"] is False
    assert status["sources"][0]["original_bytes"] == 0
    with pytest.raises(HarnessError, match="原文件副本不可用"):
        documents.save(ws, d, tmp_path / "missing-original.bihx")


def test_package_rejects_gapped_append_order(board):
    ws, d = board
    meta = {"datasets": ["orders"], "views": {}}
    package_sources = {
        "sources": [
            {
                "source_id": "src_1",
                "filename": "orders.csv",
                "mode": "reference",
                "tables": [{"table_name": "orders", "order": 1}],
            }
        ]
    }
    with pytest.raises(HarnessError, match="追加顺序"):
        external.read_package(
            d,
            meta,
            None,
            lambda name: json.dumps(package_sources).encode("utf-8"),
            lambda _name, _dest: "",
        )


def test_open_rejects_oversized_json_metadata_before_reading_manifest(board, tmp_path, monkeypatch):
    ws, d = board
    monkeypatch.setattr(documents, "_MAX_JSON_MEMBER_BYTES", 16)
    package = tmp_path / "oversized-metadata.bihx"
    with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("manifest.json", "{}")
        archive.writestr("dashboard.json", " " * 17)

    with pytest.raises(HarnessError, match="JSON 元数据成员"):
        documents.open_file(ws, package, ws.get_project(d.project_id))


def test_append_requires_all_sources_and_relinks_one_at_a_time(board, tmp_path):
    ws, d = board
    for name, n in [("first.csv", 1), ("second.csv", 2)]:
        (d.root / name).write_text(f"n\n{n}\n")
        models.ingest(ws, d, name, "combined", mode="append")
    sources = external.status(ws, d)["sources"]
    assert not external.pack(ws, d, "snapshot", [sources[0]["source_id"]])["embedded"]
    package = tmp_path / "append.bihx"
    documents.save(ws, d, package)
    peer = opened(ws, package)
    for i, src in enumerate(sources):
        state = external.relink(ws, peer, source_id=src["source_id"], path=d.root / src["filename"])
        assert bool(state["missing"]) == (i == 0)
    assert external.pack(ws, peer, "snapshot")["embedded"] == ["combined"]
    with open_project_db(peer, read_only=True) as con:
        assert con.execute("select sum(n) from combined").fetchone()[0] == 3


def test_html_dependencies_hide_transitive_results_and_survive_round_trip(board, tmp_path):
    from bi_harness.core.storage import replace_json

    ws, d = board
    path = d.root / "sensitive.csv"
    path.write_text("amount\n17\n")
    models.ingest(ws, d, path, "base")
    models.ingest(ws, d, path, "script_rows")
    models.upsert(ws, d, "script_sum", "SELECT SUM(amount) AS value FROM script_rows")
    # Reproduce a script-owned materialization, including a downstream SQL view.
    meta = models._local(d)
    meta["files"].pop("script_rows")
    meta["html_dependencies"] = {"script_rows": ["base"]}
    replace_json(d.document_dir / "local.json", meta)
    package = tmp_path / "script.bihx"
    documents.save(ws, d, package, datasets=["base", "script_rows", "script_sum"])
    with zipfile.ZipFile(package) as z:
        assert not any(p.startswith("datasets/") for p in z.namelist())
    peer = opened(ws, package)
    assert models._local(peer)["html_dependencies"] == {"script_rows": ["base"]}
    assert set(documents.info(peer)["missing"]) == {"base", "script_rows", "script_sum"}
    external.pack(ws, d, "snapshot")
    documents.save(ws, d)
    with zipfile.ZipFile(package) as z:
        assert len([p for p in z.namelist() if p.startswith("datasets/")]) == 3


def test_mcp_and_cli_can_manage_same_sources(board, monkeypatch):
    import asyncio
    from typer.testing import CliRunner
    from bi_harness.cli.main import app
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.mcp_server.server import create_mcp_server

    ws, d = board
    (d.root / "sales.csv").write_text("amount\n3\n")
    monkeypatch.setenv("BIH_WORKSPACE", str(ws.root))
    save_global_settings({"mcp_server": True})
    server = create_mcp_server(ws)

    async def invoke(action, **kwargs):
        res = await server.call_tool(
            "document_external", {"project_id": d.project_id, "document_id": d.document_id, "action": action, **kwargs}
        )
        return json.loads(res.content[0].text)

    tables = asyncio.run(invoke("inspect", path="sales.csv"))["tables"]
    state = asyncio.run(invoke("add", path="sales.csv", tables=tables))
    result = CliRunner().invoke(
        app,
        ["board", "external", d.document_id, "-p", d.project_id, "--pack", "snapshot", "--revision", state["revision"]],
    )
    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["embedded"] == ["raw_sales"]
    assert asyncio.run(invoke("status"))["sources"][0]["mode"] == "snapshot"


def test_second_draft_preserves_reference_policy(board, tmp_path):
    ws, d = board
    path = d.root / "orders.csv"
    path.write_text("n\n1\n")
    models.ingest(ws, d, path, "orders")
    models.upsert(ws, d, "totals", "SELECT sum(n) AS n FROM orders")
    with pytest.raises(HarnessError, match="上游"):
        documents.create_draft(ws, d, "Unsafe frozen copy", ["totals"])
    cloned = documents.create_draft(ws, d, "Other", ["orders", "totals"])
    target = documents.document(d, cloned["document_id"])
    assert external.status(ws, target)["sources"][0]["mode"] == "reference"
    package = tmp_path / "copy.bihx"
    documents.save(ws, target, package)
    with zipfile.ZipFile(package) as z:
        assert not any(p.startswith("datasets/") for p in z.namelist())
    external.pack(ws, target, "snapshot")
    assert external.status(ws, d)["sources"][0]["mode"] == "reference"


def test_sqlite_live_wal_backup_includes_committed_rows_only(board, tmp_path):
    ws, d = board
    path = d.root / "live.db"
    with closing(sqlite3.connect(path)) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("CREATE TABLE amounts (n INTEGER)")
        writer.execute("INSERT INTO amounts VALUES (5)")
        writer.commit()
        writer.execute("INSERT INTO amounts VALUES (10)")
        models.ingest(ws, d, path, "sales", source_table="amounts")
        external.pack(ws, d, "file")
        package = tmp_path / "wal.bihx"
        documents.save(ws, d, package)
        with zipfile.ZipFile(package) as archive:
            source = json.loads(archive.read("sources.json"))["sources"][0]
            snapshot = tmp_path / "copy.db"
            snapshot.write_bytes(archive.read(source["embedded_path"]))
        with closing(sqlite3.connect(snapshot)) as reader:
            assert reader.execute("SELECT sum(n) FROM amounts").fetchone()[0] == 5
        assert writer.execute("SELECT sum(n) FROM amounts").fetchone()[0] == 15


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT * FROM query_table('incoming')",
        "SELECT * FROM query('SELECT * FROM incoming')",
        "WITH incoming AS (SELECT * FROM incoming) SELECT * FROM incoming",
        "WITH RECURSIVE incoming AS (SELECT * FROM incoming UNION ALL SELECT * FROM incoming WHERE FALSE) SELECT * FROM incoming",
        "SELECT external_reader() AS value",
    ],
)
def test_indirect_views_never_bypass_reference_on_save_or_clone(board, tmp_path, sql):
    ws, d = board
    (d.root / "private.csv").write_text("value\n724517\n")
    models.ingest(ws, d, "private.csv", "incoming")
    with (ws.root / "shared/macros.sql").open("a") as f:
        f.write("\nCREATE MACRO external_reader() AS (SELECT value FROM incoming LIMIT 1);\n")
    models.upsert(ws, d, "cached_result", sql)
    models.upsert(ws, d, "downstream", "SELECT value FROM cached_result")
    pm = PageManager(ws, d)
    pm.upsert_widget(
        widget_id="chart",
        spec={"type": "data_table", "title": "Projected", "query": {"view": "downstream", "columns": ["value"]}},
    )
    assert pm.query_widget_data("chart")["rows"] == [{"value": 724517}]
    with pytest.raises(HarnessError, match="上游"):
        documents.create_draft(ws, d, "Unsafe", ["cached_result"])
    with pytest.raises(HarnessError, match="上游"):
        documents.save(ws, d, tmp_path / "frozen.bihx", datasets=["cached_result", "downstream"])
    path = tmp_path / "private.bihx"
    documents.save(ws, d, path)
    with zipfile.ZipFile(path) as archive:
        assert not any(name.startswith("datasets/") for name in archive.namelist())
        data = json.loads(archive.read("snapshot.json"))["snapshots"]["chart"]
        assert data["kind"] == "missing" and data["rows"] == []
    peer = opened(ws, path)
    assert set(documents.info(peer)["missing"]) == {"incoming", "cached_result", "downstream"}
    # Snapshot opt-in on the one document does not turn a new clone into a frozen result.
    external.pack(ws, d, "snapshot")
    with pytest.raises(HarnessError, match="上游"):
        documents.create_draft(ws, d, "Unsafe", ["cached_result"])
    new = documents.create_draft(ws, d, "Clone", ["incoming", "cached_result", "downstream"])
    clone = documents.document(d, new["document_id"])
    assert not external.status(ws, clone)["embedded"]
    assert external.status(ws, d)["embedded"] == ["incoming", "cached_result", "downstream"]


def test_precise_cte_keeps_other_source_available_and_shadowed_cte_reconnects(board, tmp_path):
    ws, d = board
    for file, name, value in [("secret.csv", "private_data", 4), ("shared.csv", "public_data", 5)]:
        (d.root / file).write_text(f"value\n{value}\n")
        models.ingest(ws, d, file, name)
    models.upsert(ws, d, "precise", "WITH roots AS (SELECT * FROM public_data) SELECT value + 1 AS value FROM roots")
    models.upsert(ws, d, "shadowed", "WITH private_data AS (SELECT * FROM private_data) SELECT * FROM private_data")
    state = external.status(ws, d)
    public = next(s["source_id"] for s in state["sources"] if s["filename"] == "shared.csv")
    assert external.pack(ws, d, "snapshot", [public])["embedded"] == ["public_data", "precise"]
    path = tmp_path / "mixed.bihx"
    documents.save(ws, d, path)
    peer = opened(ws, path)
    assert set(documents.info(peer)["missing"]) == {"private_data", "shadowed"}
    private = next(s["source_id"] for s in external.status(ws, peer)["sources"] if s["filename"] == "secret.csv")
    external.relink(ws, peer, source_id=private, path=d.root / "secret.csv")
    assert not documents.info(peer)["missing"]
    with open_project_db(peer, read_only=True) as con:
        assert con.execute("SELECT value FROM precise").fetchone()[0] == 6
        assert con.execute("SELECT value FROM shadowed").fetchone()[0] == 4
