"""Trusted HTML is a client-only decision. Its bridge is always document-scoped."""

import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from bi_harness.core.errors import HarnessError
from bi_harness.page import board_assets, changes, documents, models
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


@pytest.fixture
def html_board(isolated_workspace, tmp_path):
    ws = isolated_workspace
    local = tmp_path / "synth"
    local.mkdir()
    p = ws.open_folder(local, initialize=True)
    board = documents.create_draft(
        ws,
        p,
        "Test",
        [],
        [
            {"type": "html", "id": "h", "title": "App", "html": "<strong>Test</strong>"},
            {"type": "text", "id": "t", "title": "Label", "text": "Test"},
        ],
    )
    d = documents.document(p, board["document_id"])
    route = f"/api/projects/{p.project_id}/documents/{d.document_id}/html"
    client = TestClient(create_app(ws))
    script = changes.get_widget(PageManager(ws, d), "h")

    def call(op, expect=200, **args):
        res = client.post(route, json={"op": op, "args": args, "card_id": "h", "card_revision": script["revision"]})
        assert res.status_code == expect, res.text
        if expect == 200:
            return res.json()["value"]

    return ws, d, call


def test_html_card_edits_revision_and_undo(html_board):
    ws, d, call = html_board
    model = call("model")
    assert "path" not in model
    call("create", spec={"type": "card", "title": "Parent", "id": "parent"}, revision=model["revision"])
    call("create", expect=409, spec={"type": "card", "title": "Stale", "id": "stale"}, revision=model["revision"])
    before = call("node", id="t")
    call("update", id="t", patch={"text": "New"}, revision=before["revision"])
    call("update", expect=409, id="t", patch={"text": "Old"}, revision=before["revision"])
    assert call("node", id="t")["widget"]["text"] == "New"
    changes.replay(PageManager(ws, d))
    assert call("node", id="t")["widget"]["text"] == "Test"
    call("tree", id="t", action="move", parent_id="parent", revision=before["revision"])
    assert call("node", id="t")["widget"]["parent_id"] == "parent"
    call("save", expect=422)
    call("update", id="h", revision=call("node")["revision"], patch={"html": "changed"})
    call("board", expect=409)


def test_html_data_write_query_history_no_implicit_embedding(html_board, tmp_path):
    ws, d, call = html_board
    pm = PageManager(ws, d)
    csv = d.root / "synth.csv"
    csv.write_text("x\n42\n")
    models.ingest(ws, d, csv, "sales")
    assert call("query", query={"view": "sales", "columns": ["x"]})["rows"] == [{"x": 42}]
    revision = call("model")["revision"]
    call("dataset", expect=400, name="sales", rows=[{"x": 3}], revision=revision)
    created = call("dataset", name="annotations", rows=[{"x": 84}], revision=revision)
    call("view", name="totals", sql="select sum(x) as n from annotations", revision=created["revision"])
    assert call("query", query={"view": "totals", "columns": ["n"]})["rows"] == [{"n": 84}]
    changes.replay(pm)
    assert "totals" not in call("model")["datasets"]
    changes.replay(pm)
    assert call("model")["datasets"] == ["sales"]
    changes.replay(pm, redo=True)
    changes.replay(pm, redo=True)
    assert call("query", query={"view": "totals", "columns": ["n"]})["rows"] == [{"n": 84}]
    target = tmp_path / "report.bihx"
    documents.save(ws, d, target)
    with zipfile.ZipFile(target) as z:
        assert not any(n.startswith("datasets/") for n in z.namelist())
    saved = target.read_bytes()
    call("dataset", name="annotations", rows=[{"x": 98}], revision=call("board")["revision"])
    assert call("query", query={"view": "totals", "columns": ["n"]})["rows"] == [{"n": 98}]
    assert target.read_bytes() == saved


def test_image_assets_round_trip_and_dedupe(html_board, tmp_path):
    ws, d, _ = html_board
    src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    pm = PageManager(ws, d)
    for ident in ["first", "second"]:
        changes.edit(pm, ident, {"type": "image", "src": src, "title": "Img"}, create=True)
    dest = tmp_path / "image.bihx"
    documents.save(ws, d, dest)
    with zipfile.ZipFile(dest) as archive:
        assert len([f for f in archive.namelist() if f.startswith("assets/")]) == 1
        page = json.loads(archive.read("dashboard.json"))
        with pytest.raises(HarnessError):
            board_assets.restore(page, lambda _: b"bad")
    opened = documents.open_file(ws, dest)
    peer = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    assert PageManager(ws, peer).find_widget("first")["src"] == src


def test_agent_database_reference_and_pack_approvals(html_board):
    import sqlite3
    from contextlib import closing
    from dataclasses import replace

    from bi_harness.agent.approvals import ApprovalBroker
    from bi_harness.agent.runner import dispatch_tool, _all_openai_tools

    ws, d, _ = html_board
    source = d.root / "annual.db"
    with closing(sqlite3.connect(source)) as con:
        con.execute("create table sales(n int)")
        con.execute("insert into sales values (345)")
        con.commit()
    inspect = dispatch_tool(ws, replace(d, document_id=""), "external_inspect", {"path": "annual.db"})
    assert inspect["tables"][0]["source_table"] == "sales"
    state = dispatch_tool(ws, d, "external_status", {})
    after = dispatch_tool(
        ws, d, "external_add", {"path": "annual.db", "tables": inspect["tables"], "revision": state["revision"]}
    )
    assert after["sources"][0]["mode"] == "reference" and "path" not in after["sources"][0]
    assert dispatch_tool(ws, d, "external_pack", {"mode": "snapshot", "revision": "stale"})["error"]
    assert (
        dispatch_tool(ws, d, "external_pack", {"mode": "snapshot", "revision": after["revision"]})["sources"][0]["mode"]
        == "snapshot"
    )
    assert ApprovalBroker().needs_approval(d.project_id, "external_pack", "full")
    tools = {t["function"]["name"]: t["function"]["parameters"] for t in _all_openai_tools()}
    assert "source_table" in tools["data_ingest"]["properties"] and tools["data_ingest"]["required"] == [
        "source",
        "table_name",
    ]
