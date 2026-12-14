"""Exercise BIHX against synthetic, isolated project snapshots."""

from __future__ import annotations

import shutil

import pytest

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import changes, documents
from bi_harness.page.manager import PageManager


@pytest.fixture()
def board(isolated_workspace):
    ws = isolated_workspace
    project = ws.init_project("sales")
    with open_project_db(project) as db:
        db.execute("CREATE TABLE orders AS SELECT 100 AS amount")
        db.execute("CREATE VIEW targets AS SELECT 200 AS amount")
    draft = documents.create_draft(
        ws,
        project,
        "Sales",
        ["orders", "targets"],
        [
            {
                "type": "data_table",
                "id": "summary",
                "title": "Sales",
                "query": {"view": "orders", "columns": ["amount"]},
            },
        ],
    )
    return ws, project, documents.document(project, draft["document_id"])


def amount(d):
    with open_project_db(d, read_only=True) as db:
        return db.execute("SELECT amount FROM orders").fetchone()[0]


@pytest.mark.parametrize(
    "sql",
    [
        "DROP VIEW targets",
        "CREATE OR REPLACE VIEW targets AS SELECT 200 AS renamed",
        "CREATE OR REPLACE VIEW targets AS SELECT '200' AS amount",
        "CREATE OR REPLACE VIEW targets AS SELECT 200 AS amount, 1 AS extra",
    ],
)
def test_reject_partial_or_incompatible_refresh(board, sql):
    ws, p, d = board
    pm = PageManager(ws, d)
    pm.patch_widget(widget_id="summary", patch={"title": "Local changes"})
    original = documents.info(d)
    cursor = changes.cursor(d)
    with open_project_db(p) as db:
        db.execute("UPDATE orders SET amount=110")
        db.execute(sql)
    with pytest.raises(HarnessError, match="保留快照"):
        documents.refresh(d)
    assert changes.cursor(d) == cursor and documents.info(d) == original
    assert amount(d) == 100 and pm.find_widget("summary")["title"] == "Local changes"


def test_dataset_refresh_only_invalidates_changed_bindings(board, tmp_path):
    ws, p, d = board
    saved = documents.save(ws, d, str(tmp_path / "orders.bihx"))
    cursor = changes.cursor(d)
    assert documents.refresh(d) == saved
    assert changes.cursor(d) == cursor
    with open_project_db(p) as db:
        db.execute("UPDATE orders SET amount=110")
    with open_project_db(d, read_only=True) as old_snapshot:
        latest = documents.refresh(d)
        assert old_snapshot.execute("SELECT amount FROM orders").fetchone()[0] == 100
        assert amount(d) == 110
    assert latest["dirty"] and latest["revision"] != saved["revision"]
    assert changes.feed(d, cursor)["events"] == [{"kind": "datasets", "names": ["orders"], "seq": cursor + 1}]
    with pytest.raises(RevisionConflict):
        documents.save(ws, d, revision=saved["revision"])
    with open_project_db(p) as db:
        db.execute("UPDATE orders SET amount=120")
    documents.refresh(d)
    assert amount(d) == 120 and list(d.document_dir.glob("*.duckdb")) == [d.duckdb_path]
    opened = documents.open_file(ws, saved["path"])
    standalone = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    assert not opened["can_refresh"] and amount(standalone) == 100


def test_metadata_write_failure_keeps_previous_snapshot(board, monkeypatch):
    _, p, d = board
    original = documents.info(d)
    with open_project_db(p) as db:
        db.execute("UPDATE orders SET amount=110")

    def fail(*args):
        raise OSError("write failed")

    monkeypatch.setattr(documents, "replace_json", fail)
    with pytest.raises(HarnessError):
        documents.refresh(d)
    assert documents.info(d) == original
    assert amount(d) == 100 and list(d.document_dir.glob("*.duckdb")) == [d.duckdb_path]


def test_copied_packages_keep_local_identity_and_conflict_checks(board, tmp_path):
    ws, p, d = board
    path = tmp_path / "orders.bihx"
    clone = tmp_path / "clone.bihx"
    documents.save(ws, d, str(path))
    shutil.copyfile(path, clone)
    copy = documents.open_file(ws, str(clone), p)
    assert copy["document_id"] != d.document_id
    PageManager(ws, d).set_meta(title="External edit")
    documents.save(ws, d)
    shutil.copyfile(path, clone)
    updated = documents.open_file(ws, str(clone), p)
    assert updated["title"] == "External edit" and updated["document_id"] == copy["document_id"]
    assert len(documents.listing(p)) == 2
    clone_draft = documents.document(p, copy["document_id"])
    PageManager(ws, clone_draft).set_meta(title="Unpublished")
    clone.write_bytes(b"external change")
    with pytest.raises(RevisionConflict):
        documents.open_file(ws, str(clone), p)
    clone.unlink()
    with pytest.raises(RevisionConflict):
        documents.save(ws, clone_draft)
    assert not clone.exists() and documents.info(clone_draft)["title"] == "Unpublished"


def test_noninteractive_widget_patch_checks_changed_query_before_publish(board):
    ws, _, d = board
    pm = PageManager(ws, d)
    original = changes.get_widget(pm, "summary")
    cursor = changes.cursor(d)
    with pytest.raises(HarnessError, match="保留原组件"):
        changes.edit(pm, "summary", {"query": {"columns": ["unknown"]}}, revision=original["revision"])
    assert changes.get_widget(pm, "summary") == original and changes.cursor(d) == cursor
    updated = changes.edit(pm, "summary", {"query": {"view": "targets"}}, revision=original["revision"])
    assert "result" not in updated
    assert changes.feed(d, cursor)["events"][0]["refresh"] == "data"


def test_bihx_carries_only_referenced_component_in_document_scope(board, tmp_path):
    from bi_harness.page.catalog import CatalogManager

    ws, p, d = board
    catalog = CatalogManager(ws, p)
    for cid in ["sales_card", "unrelated_card"]:
        catalog.upsert_component(
            {"id": cid, "name": cid, "layout": {"kind": "text", "template": "Sales"}}, scope="project"
        )
    PageManager(ws, d).upsert_widget(
        widget_id="card", spec={"type": "custom_component", "component_id": "sales_card", "title": "Sales"}
    )
    path = tmp_path / "card.bihx"
    documents.save(ws, d, str(path))
    opened = documents.open_file(ws, str(path))
    standalone = ws.get_project(opened["project_id"])
    restored = documents.document(standalone, opened["document_id"])
    assert CatalogManager(ws, restored).get_component("sales_card")["layout"]["template"] == "Sales"
    assert CatalogManager(ws, restored).get_component("unrelated_card") is None
    assert CatalogManager(ws, standalone).get_component("sales_card") is None
