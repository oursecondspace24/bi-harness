"""A display window reads one live draft without participating in a Studio session."""

import json

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.sessions import Journal
from bi_harness.page import changes, documents
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


@pytest.fixture
def display_board(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("display")
    draft = documents.create_draft(
        ws,
        p,
        "副屏",
        [],
        [{"type": "text", "id": "note", "title": "说明", "text": "demo"}],
    )
    d = documents.document(p, draft["document_id"])
    with TestClient(create_app(ws)) as client:
        yield ws, p, d, client, f"/api/projects/display/documents/{d.document_id}"


def test_display_pins_unsaved_draft_without_replaying_session(
    display_board, monkeypatch
):
    ws, p, d, client, base = display_board
    other = documents.create_draft(ws, p, "主屏", [])
    journal = Journal(p)
    journal.update({"document_id": other["document_id"]})
    before = journal.path.read_bytes()
    ws.init_project("active")
    d.metric_tree_path.write_text('{"nodes": []}', encoding="utf-8")
    meta = d.document_dir / "local.json"
    data = json.loads(meta.read_text(encoding="utf-8"))
    data.update(themes=[{"id": "board_theme"}], components=[{"id": "board_card"}])
    meta.write_text(json.dumps(data), encoding="utf-8")

    def no_session(*args, **kwargs):
        pytest.fail("display must not read or recover chat sessions")

    monkeypatch.setattr(Journal, "__init__", no_session)
    res = client.get(base + "/canvas/display")
    assert res.status_code == 200, res.text
    display = res.json()
    assert (
        display["document_id"] == d.document_id
        and display["project_id"] == p.project_id
    )
    assert display["page"]["title"] == "副屏"
    assert display["metric_tree"] == {"nodes": []}
    assert display["catalog"] == {
        "custom_themes": [{"id": "board_theme", "scope": "document"}],
        "components": [{"id": "board_card", "scope": "document"}],
    }
    assert (
        not {
            "chat_history",
            "session",
            "system_prompt_preview",
            "llm_status",
            "memory",
            "documents",
        }
        & display.keys()
    )
    manifest = client.get(base + "/changes/check").json()
    assert display["metadata_revision"] == manifest["metadata_revision"]
    assert display["revisions"] == manifest["revisions"]
    assert display["change_cursor"] == changes.cursor(d)
    assert journal.path.read_bytes() == before
    assert (
        ws.get_project().project_id == "active"
        and not ws.get_project("display").document_id
    )


def test_display_rejects_missing_or_wrong_document_even_with_legacy_page(display_board):
    ws, p, d, client, base = display_board
    PageManager(ws, p).init_page(template="explore", theme="exec_brief")
    ws.init_project("other")
    for prefix in (
        "/api/projects/display",
        "/api/projects/display/documents/not-a-document",
        "/api/projects/display/documents/" + "0" * 32,
        f"/api/projects/other/documents/{d.document_id}",
        f"/api/projects/unknown/documents/{d.document_id}",
    ):
        assert client.get(prefix + "/canvas/display").status_code == 404
    (d.document_dir / ".creating").touch()
    assert client.get(base + "/canvas/display").status_code == 404


def test_display_cursor_covers_edits_during_initial_read(display_board, monkeypatch):
    _, _, d, client, base = display_board
    read = PageManager._load_page

    def read_during_edit(pm):
        snapshot = read(pm)
        monkeypatch.setattr(PageManager, "_load_page", read)
        pm.set_meta(title="已更新")
        return snapshot

    monkeypatch.setattr(PageManager, "_load_page", read_during_edit)
    display = client.get(base + "/canvas/display").json()
    assert display["page"]["title"] == "副屏"
    batch = changes.feed(d, display["change_cursor"])
    assert any(
        event.get("fields", {}).get("title") == "已更新" for event in batch["events"]
    )
    assert client.get(base + "/canvas/display").json()["page"]["title"] == "已更新"
