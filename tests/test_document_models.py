"""BIHX 2.0: synthetic file, view, model and lifecycle coverage."""

import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import changes, documents, external, models
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views


@pytest.fixture
def doc(isolated_workspace, tmp_path):
    ws = isolated_workspace
    folder = tmp_path / "budget"
    folder.mkdir()
    (folder / "workspace.duckdb").write_bytes(b"business DB, not BI Harness")
    p = ws.open_folder(folder, initialize=True)
    d = documents.document(p, documents.create_draft(ws, p, "Local", [])["document_id"])
    (p.root / "actual.csv").write_text("region,amount\nEast,3\nWest,7\n", encoding="utf8")
    return ws, p, d


def total(d):
    with open_project_db(d, read_only=True) as con:
        return con.execute("SELECT total FROM mart_sum").fetchone()[0]


def build(ws, d):
    models.ingest(ws, d, "actual.csv", "orders")
    models.upsert(
        ws,
        d,
        "stg_values",
        "-- @grain: region\nSELECT region, amount, safe_rate_pct(amount, 10) AS pct FROM orders",
        strict=True,
    )
    return models.upsert(ws, d, "mart_sum", "-- @description: Total\nSELECT SUM(amount) AS total FROM stg_values")


def test_isolated_models_and_failed_updates(doc):
    ws, p, d = doc
    before_state = p.state_path.read_bytes()
    assert p.layout == "folder"
    assert not p.duckdb_path.exists()
    PageManager(ws, d).set_meta(data_date="2026-11-02")
    initial = build(ws, d)
    assert total(d) == 10
    assert initial["views"][0]["contract"]["grain"] == ["region"]
    assert {r["view"] for r in list_views(d)} == {"stg_values", "mart_sum"}
    assert initial["lineage"]["edges"][1]["source"] == "stg_values"
    assert not p.views_dir.exists() and not p.duckdb_path.exists()
    assert (p.root / "workspace.duckdb").read_bytes() == b"business DB, not BI Harness"
    assert p.state_path.read_bytes() == before_state
    assert d.scratch_duckdb_path != p.scratch_duckdb_path
    other = documents.document(p, documents.create_draft(ws, p, "Other", [])["document_id"])
    assert not models.describe(other)["relations"] and not list_views(other)
    cursor = changes.cursor(d)
    with pytest.raises(HarnessError):
        models.upsert(ws, d, "stg_values", "SELECT * FROM mart_sum")
    with pytest.raises(HarnessError):
        models.upsert(ws, d, "stg_values", "SELECT unknown FROM orders")
    with pytest.raises(RevisionConflict):
        models.ingest(ws, d, "actual.csv", "orders", revision="expired")
    assert changes.cursor(d) == cursor and documents.info(d)["revision"] == initial["revision"]
    (p.root / "actual.csv").write_text("region,amount\nEast,9\nWest,8\n", encoding="utf8")
    latest = documents.refresh(d)
    assert total(d) == 17 and latest["revision"] != initial["revision"]
    assert set(changes.feed(d, cursor)["events"][0]["names"]) == {"orders", "stg_values", "mart_sum"}
    (p.root / "actual.csv").write_text("region,amount\nWest,4\nWest,8\n", encoding="utf8")
    with pytest.raises(HarnessError, match="保留快照"):
        documents.refresh(d)
    assert documents.info(d) == latest and total(d) == 17


def test_model_roundtrip_and_selected_freeze(doc, tmp_path):
    ws, p, d = doc
    build(ws, d)
    PageManager(ws, d).upsert_widget(
        widget_id="summary",
        spec={"type": "data_table", "title": "Total", "query": {"view": "mart_sum", "columns": ["total"]}},
    )
    full, compact = tmp_path / "full.bihx", tmp_path / "compact.bihx"
    external.pack(ws, d, "snapshot")
    documents.save(ws, d, full)
    with zipfile.ZipFile(full) as z:
        assert json.loads(z.read("manifest.json"))["version"] == 3
        model = json.loads(z.read("model.json"))
        assert set(model["macros"]) == {"safe_div", "safe_rate_pct"}
        assert "views/stg_values.sql" in z.namelist() and str(p.root) not in z.read("model.json").decode()
    with pytest.raises(HarnessError, match="组件"):
        documents.save(ws, d, compact, datasets=["orders"])
    documents.save(ws, d, compact, datasets=["mart_sum"])
    with zipfile.ZipFile(compact) as z:
        assert [n for n in z.namelist() if n.startswith(("datasets/", "views/"))] == ["datasets/mart_sum.parquet"]
        assert "stg_values" not in z.read("model.json").decode()
    simple = documents.open_file(ws, compact)
    assert simple["frozen"] == ["mart_sum"] and not simple["can_refresh"]
    assert total(documents.document(ws.get_project(simple["project_id"]), simple["document_id"])) == 10
    (p.root / "actual.csv").unlink()
    opened = documents.open_file(ws, full)
    restored = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    assert total(restored) == 10
    assert not list(restored.sources_dir.glob("*.csv"))
    models.upsert(ws, restored, "mart_sum", "SELECT SUM(amount)+5 AS total FROM stg_values")
    assert total(restored) == 15 and total(d) == 10


def test_document_http_import_and_views(doc):
    ws, p, d = doc
    client = TestClient(create_app(ws))
    root = f"/api/projects/{p.project_id}/documents/{d.document_id}"
    board = client.get(root + "/model").json()
    r = client.post(root + "/ingest", json={"source": "actual.csv", "table_name": "raw", "revision": board["revision"]})
    assert r.is_success, r.text
    sql = {"view_name": "v_sales", "sql_text": "SELECT * FROM raw"}
    assert client.post(root + "/views", json={**sql, "revision": board["revision"]}).status_code == 409
    response = client.post(root + "/views", json=sql)
    assert response.is_success and response.json()["views"][0]["dependencies"] == ["raw"]
    assert client.get(root + "/model").json()["views"][0]["sql_text"] == sql["sql_text"]
    assert client.get(root + "/overview").json()["views"][0]["view"] == "v_sales"
    assert not p.duckdb_path.exists()


def test_document_sources_materialize_and_append(doc):
    ws, p, d = doc
    sm = SourceManager(ws, d)
    item = sm.add_uploaded_file(filename="one.csv", data_bytes=b"n\n1\n2\n")
    plus = sm.add_uploaded_file(filename="two.csv", data_bytes=b"n\n3\n4\n")
    specs = [
        {"source_id": item["source_id"], "table_name": "t"},
        {"source_id": plus["source_id"], "table_name": "t", "mode": "append"},
    ]
    sm.materialize_sources(specs)
    assert not SourceManager(ws, p).list_sources()
    assert sm.list_sources()[0]["materialized_tables"] == {"__default__": "t"}
    documents.refresh(d)
    with open_project_db(d, read_only=True) as db:
        assert db.execute("select sum(n) from t").fetchone()[0] == 10


def test_mcp_and_cli_agree_on_doc(doc, monkeypatch):
    import asyncio

    from typer.testing import CliRunner

    from bi_harness.cli.main import app
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.mcp_server.server import create_mcp_server

    ws, p, d = doc
    monkeypatch.setenv("BIH_WORKSPACE", str(ws.root))
    save_global_settings({"mcp_server": True})
    srv = create_mcp_server(ws)

    async def invoke(name, **args):
        result = await srv.call_tool(name, {"project_id": p.project_id, "document_id": d.document_id, **args})
        return json.loads(result.content[0].text)

    async def scenario():
        board = await invoke("document_model")
        ingested = await invoke("data_ingest", source="actual.csv", table_name="orders", revision=board["revision"])
        assert ingested["datasets"] == ["orders"]
        updated = await invoke(
            "view_upsert",
            view_name="mart_sum",
            sql_text="SELECT SUM(amount) AS total FROM orders",
            revision=ingested["revision"],
        )
        assert updated["views"][0]["dependencies"] == ["orders"]

    asyncio.run(scenario())
    runner = CliRunner()
    r = runner.invoke(app, ["board", "model", d.document_id, "-p", p.project_id])
    assert r.exit_code == 0, r.output
    assert json.loads(r.output)["views"][0]["view"] == "mart_sum"
    assert total(d) == 10


@pytest.mark.parametrize("version", [1, 2])
def test_legacy_snapshot_import_and_cache_rebuild(doc, tmp_path, version):
    ws, _, d = doc
    models.ingest(ws, d, "actual.csv", "orders")
    path = tmp_path / "current.bihx"
    external.pack(ws, d, "snapshot")
    documents.save(ws, d, path, datasets=["orders"])
    legacy = tmp_path / "old.bihx"
    with zipfile.ZipFile(path) as src, zipfile.ZipFile(legacy, "w") as dest:
        manifest = json.loads(src.read("manifest.json"))
        manifest["version"] = version
        if version == 1:
            del manifest["sha256"]["model.json"]
        del manifest["sha256"]["sources.json"]
        for table in manifest["datasets"]:
            del table["embedded"], table["schema"]
        for entry in manifest["sha256"]:
            dest.writestr(entry, src.read(entry))
        dest.writestr("manifest.json", json.dumps(manifest))
    opened = documents.open_file(ws, legacy)
    restored = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    assert not opened["can_refresh"] and not list_views(restored)
    restored.duckdb_path.unlink()
    documents.open_file(ws, legacy)
    with open_project_db(restored, read_only=True) as db:
        assert db.execute("select sum(amount) from orders").fetchone()[0] == 10


def test_mount_and_blank_project_do_not_create_a_project_db(isolated_workspace, tmp_path):
    from dataclasses import replace

    ws = isolated_workspace
    folder = tmp_path / "external"
    folder.mkdir()
    original = folder / "workspace.duckdb"
    original.write_bytes(b"Unrelated DB")
    p = ws.open_folder(folder, initialize=False)
    client = TestClient(create_app(ws))
    for suffix in ("/sources", "/overview", "/documents"):
        r = client.get(f"/api/projects/{p.project_id}{suffix}")
        assert r.is_success, r.text
    assert list(folder.iterdir()) == [original]
    mount = tmp_path / "mounted"
    mount.mkdir()
    p = replace(p, extra_roots=(mount,))
    d = documents.document(p, documents.create_draft(ws, p, "blank", [])["document_id"])
    documents.save(ws, d, "@mounted/test.bihx")
    assert (mount / "test.bihx").is_file()
    assert documents.open_file(ws, "@mounted/test.bihx", p)["document_id"] == d.document_id
    assert not p.duckdb_path.exists()


def test_explicit_old_project_migration_does_not_rewrite_inputs(isolated_workspace):
    from bi_harness.views.manager import upsert_view

    ws = isolated_workspace
    p = ws.init_project("legacy")
    with open_project_db(p) as db:
        db.execute("create table orders as select 2 as amount")
    upsert_view(ws, p, view_name="stg_order", sql_text="select amount from orders")
    PageManager(ws, p).init_page(template="explore", theme="exec_brief")
    original = [p.page_path, p.duckdb_path, p.views_dir / "stg_order.sql", p.state_path]
    before = [f.read_bytes() for f in original]
    migrated = documents.create_draft(ws, p, "migrate", ["orders", "stg_order"], legacy=True)
    d = documents.document(p, migrated["document_id"])
    assert models.describe(d)["views"][0]["dependencies"] == ["orders"]
    models.upsert(ws, d, "stg_order", "select amount+1 as amount from orders")
    assert [f.read_bytes() for f in original] == before


def test_date_rebuild_and_export_are_document_scoped(doc, tmp_path):
    from bi_harness.export.exporter import export_page

    ws, p, d = doc
    original = p.state_path.read_bytes()
    models.upsert(ws, d, "dated", "select DATE '{{data_date}}' as day")
    pm = PageManager(ws, d)
    pm.set_meta(data_date="2026-03-01")
    pm.upsert_widget(
        widget_id="one", spec={"type": "data_table", "title": "Daily", "query": {"view": "dated", "columns": ["day"]}}
    )
    assert pm.query_widget_data("one")["rows"] == [{"day": "2026-03-01"}]
    with pytest.raises(HarnessError):
        pm.set_meta(data_date="invalid-date")
    assert models.describe(d)["data_date"] == "2026-03-01"
    assert p.state_path.read_bytes() == original
    out = tmp_path / "daily.html"
    export_page(ws, d, mode="wasm", output_path=str(out))
    assert out.is_file() and "dated" in out.read_text("utf8")


def test_skill_macro_is_not_executed_from_saved_board(doc, tmp_path):
    from bi_harness.skills import registry

    ws, p, d = doc
    skill = p.local_skills_dir / "pricing"
    skill.mkdir(parents=True)
    (skill / "skill.json").write_text('{"name":"pricing","title":"Pricing"}', encoding="utf8")
    (skill / "macros.sql").write_text("CREATE OR REPLACE MACRO tax(x) AS (x * 2);", encoding="utf8")
    models.upsert(ws, d, "mart_sum", "SELECT tax(4) AS total")
    assert total(d) == 8
    path = tmp_path / "with_pricing.bihx"
    documents.save(ws, d, path)
    opened = documents.open_file(ws, path)
    loaded = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    assert total(loaded) == 8
    with pytest.raises(HarnessError, match="本机宏"):
        documents.refresh(loaded)
    assert total(loaded) == 8
    key = next(i["id"] for i, _ in registry.inventory(ws, p) if i["name"] == "pricing")
    registry.change(ws, p, key, "disable", "project")
    with pytest.raises(HarnessError, match="本机宏"):
        documents.refresh(d)
    assert total(d) == 8


def test_folder_v3_page_and_views_require_explicit_migration(doc):
    ws, p, _ = doc
    folder_page = p.root / "page.json"
    folder_page.write_text(json.dumps({"title": "2026", "widgets": [], "data_date": "2026-08-01"}), encoding="utf8")
    (p.root / "views").mkdir()
    (p.root / "views/q.sql").write_text("select x from raw", encoding="utf8")
    with open_project_db(p) as db:
        db.execute("create table raw as select 7 as x")
        db.execute("create view q as select x from raw")
    client = TestClient(create_app(ws))
    root = f"/api/projects/{p.project_id}"
    overview = client.get(root + "/overview").json()
    assert not overview["relations"] and not overview["views"] and not overview["page"]
    assert overview["legacy_page_available"]
    assert {r["name"] for r in client.get(root + "/legacy/relations").json()["relations"]} == {"raw", "q"}
    board = client.post(root + "/documents", json={"legacy": True, "datasets": ["raw", "q"]}).json()
    current = models.describe(documents.document(p, board["document_id"]))
    assert current["data_date"] == "2026-08-01" and current["views"][0]["view"] == "q"
    assert folder_page.read_text("utf8") == json.dumps({"title": "2026", "widgets": [], "data_date": "2026-08-01"})
