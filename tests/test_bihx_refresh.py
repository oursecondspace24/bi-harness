"""Exercise BIHX against synthetic, isolated project snapshots."""

from __future__ import annotations

import shutil
import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict, fingerprint
from bi_harness.core.global_config import save_global_settings
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import changes, documents
from bi_harness.page.manager import PageManager
from bi_harness.page.sections import section_card_id
from bi_harness.server.app import create_app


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


@pytest.fixture
def legacy_package(board, tmp_path):
    """Rebuild a pre-card-tree BIHX with the original page-level heading metadata."""
    ws, _, draft = board
    package = tmp_path / "legacy-source.bihx"
    documents.save(ws, draft, str(package))

    legacy = tmp_path / "legacy.bihx"
    with zipfile.ZipFile(package) as source:
        members = {name: source.read(name) for name in source.namelist()}
    page = json.loads(members["dashboard.json"])
    page.update(title="收入差异分析", subtitle="按月对比")
    headings = {w["id"] for w in page["widgets"] if w.get("section_card") or w.get("hero_card")}
    for widget in page["widgets"]:
        if widget.get("parent_id") in headings:
            widget.pop("parent_id")
    page["widgets"] = [w for w in page["widgets"] if w["id"] not in headings]
    snapshot = json.loads(members["snapshot.json"])
    for heading_id in headings:
        snapshot["snapshots"].pop(heading_id)
    manifest = json.loads(members["manifest.json"])
    for name, value in (("dashboard.json", page), ("snapshot.json", snapshot)):
        raw = json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8")
        members[name] = raw
        manifest["sha256"][name] = fingerprint(raw)
    members["manifest.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    with zipfile.ZipFile(legacy, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as target:
        for name, raw in members.items():
            target.writestr(name, raw)
    return legacy


@pytest.mark.asyncio
async def test_legacy_bihx_hero_card_patch_roundtrips_page_heading(board, legacy_package, tmp_path):
    from bi_harness.mcp_server.server import create_mcp_server

    ws, project, _ = board
    with zipfile.ZipFile(legacy_package) as archive:
        assert not any(w.get("hero_card") for w in json.loads(archive.read("dashboard.json"))["widgets"])
    opened = documents.open_file(ws, legacy_package, project)
    doc = documents.document(project, opened["document_id"])
    before = doc.page_path.read_bytes()
    save_global_settings({"mcp_server": True})
    mcp = create_mcp_server(ws)
    scope = {"project_id": project.project_id, "document_id": doc.document_id}

    async def call(name, **args):
        result = await mcp.call_tool(name, {**scope, **args})
        data = json.loads(result.content[0].text)
        assert not data.get("error"), data
        return data

    page = (await call("document_read"))["page"]
    [hero] = [w for w in page["widgets"] if w.get("hero_card")]
    assert hero["type"] == "card" and hero["id"] == "__bih_hero" and not hero.get("parent_id")
    assert hero["title"] == page["title"] == "收入差异分析"
    assert hero["subtitle"] == page["subtitle"] == "按月对比"
    item = await call("widget_get", widget_id=hero["id"])
    assert item["widget"] == hero and doc.page_path.read_bytes() == before
    patch = {"title": "季度收入差异", "subtitle": "实际与预算", "style": {"padding": 28}}
    changed = await call("widget_patch", widget_id=hero["id"], revision=item["revision"], patch=patch)
    assert changed["revision"] != item["revision"]
    with pytest.raises(RevisionConflict):
        changes.edit(PageManager(ws, doc), hero["id"], {"title": "过期更新"}, revision=item["revision"])

    current = await call("document_read")
    assert current["title"] == current["page"]["title"] == patch["title"]
    target = project.root / "hero-edited.bihx"
    await call("document_save", revision=current["revision"], path=str(target))
    with zipfile.ZipFile(target) as archive:
        packaged = json.loads(archive.read("dashboard.json"))
        assert hero["id"] in json.loads(archive.read("snapshot.json"))["snapshots"]

    # Import into a separate runtime so reopening cannot satisfy the check from the edited draft.
    reopened = documents.open_file(ws, target)
    assert reopened["project_id"] != project.project_id and reopened["title"] == patch["title"]
    restored = documents.document(ws.get_project(reopened["project_id"]), reopened["document_id"])
    for page in (current["page"], packaged, PageManager(ws, restored).inspect_page()["page"]):
        [heading] = [w for w in page["widgets"] if w.get("hero_card")]
        assert heading["id"] == hero["id"] and heading["style"]["padding"] == 28
        assert heading["title"] == page["title"] == patch["title"]
        assert heading["subtitle"] == page["subtitle"] == patch["subtitle"]
        assert next(w for w in page["widgets"] if w["id"] == "summary")["title"] == "Sales"


@pytest.mark.asyncio
@pytest.mark.parametrize("leaf_id", ["summary", "__bih_hero"])
async def test_hero_targeted_agent_job_can_only_edit_the_page_heading(board, monkeypatch, leaf_id):
    from bi_harness.agent import llm_config, runner
    from bi_harness.agent.job_manager import AgentJobManager

    ws, _, doc = board
    if leaf_id != "summary":
        # Old drafts could already use the preferred heading ID for an ordinary data widget.
        legacy = json.loads(doc.page_path.read_bytes())
        legacy["widgets"] = [w for w in legacy["widgets"] if not w.get("hero_card")]
        next(w for w in legacy["widgets"] if w["id"] == "summary")["id"] = leaf_id
        doc.page_path.write_text(json.dumps(legacy), encoding="utf-8")
    pm = PageManager(ws, doc)
    widgets = pm.inspect_page()["page"]["widgets"]
    [hero_id] = [w["id"] for w in widgets if w.get("hero_card")]
    assert hero_id == ("__bih_hero_1" if leaf_id == "__bih_hero" else "__bih_hero")
    section_id = next(w["id"] for w in widgets if w.get("section_card"))
    before = changes.get_widget(pm, hero_id)
    llm_config.save_llm_settings(
        ws, {"mode": "manual", "base_url": "http://synthetic.test/v1", "model": "demo", "api_key": "test-only"}
    )

    async def model_step(client, url, headers, payload):
        if payload["messages"][-1]["role"] == "tool":
            yield {"kind": "text_delta", "delta": "已修改标题"}
            yield {"kind": "step_complete", "tool_calls": []}
            return
        calls = []
        for wid in (hero_id, section_id, leaf_id):
            args = {"widget_id": wid, "patch": {"title": "Revised heading"}}
            fn = {"name": "widget_patch", "arguments": json.dumps(args)}
            calls.append({"id": "patch-" + wid, "type": "function", "function": fn})
        yield {"kind": "step_complete", "tool_calls": calls}

    monkeypatch.setattr(runner, "_stream_openai_step", model_step)
    job = AgentJobManager().start_job(
        ws,
        doc,
        message="仅修改看板主标题",
        target_widget_id=hero_id,
        revision=before["revision"],
        permission_mode="auto_write",
    )
    await job.task
    assert job.status == "done", job.events[-1]
    assert [event["ok"] for event in job.events if event["type"] == "tool_result"] == [True, False, False]
    page = pm.inspect_page()["page"]
    assert page["title"] == pm.find_widget(hero_id)["title"] == "Revised heading"
    assert [w for w in page["widgets"] if w["id"] != hero_id] == [w for w in widgets if w["id"] != hero_id]


@pytest.mark.asyncio
async def test_legacy_bihx_section_heading_is_read_only_card_and_api_target(board, tmp_path, legacy_package):
    """Legacy section headings get stable widget IDs without rewriting on open/read."""
    from bi_harness.mcp_server.server import create_mcp_server

    ws, project, _ = board
    opened = documents.open_file(ws, legacy_package, project)
    doc = documents.document(project, opened["document_id"])
    pm = PageManager(ws, doc)
    original_page_bytes = doc.page_path.read_bytes()
    section_id = section_card_id("00")

    # Read surfaces expose a real container and widget APIs resolve its stable ID.
    inspected = pm.inspect_page()["page"]
    assert next(w for w in inspected["widgets"] if w["id"] == section_id)["section_card"] is True
    assert doc.page_path.read_bytes() == original_page_bytes
    item = changes.get_widget(pm, section_id)
    assert item["widget"]["type"] == "card"
    assert "summary" in item["revisions"]

    with TestClient(create_app(ws)) as api:
        route = f"/api/projects/{project.project_id}/documents/{doc.document_id}/widgets/{section_id}"
        response = api.get(route)
        assert response.status_code == 200, response.text
        assert response.json()["widget"]["section_card"] is True

    save_global_settings({"mcp_server": True})
    mcp = create_mcp_server(ws)
    response = await mcp.call_tool(
        "widget_get",
        {"project_id": project.project_id, "document_id": doc.document_id, "widget_id": section_id},
    )
    assert json.loads(response.content[0].text)["widget"]["id"] == section_id
    assert doc.page_path.read_bytes() == original_page_bytes

    migrated_package = tmp_path / "migrated.bihx"
    documents.save(ws, doc, str(migrated_package))
    with zipfile.ZipFile(migrated_package) as archive:
        packaged_page = json.loads(archive.read("dashboard.json"))
    assert any(w.get("section_card") and w["id"] == section_id for w in packaged_page["widgets"])
    assert doc.page_path.read_bytes() == original_page_bytes

    # An explicit widget edit persists the adapter, preserving all original leaf IDs.
    changes.edit(pm, section_id, {"title": "分区收入差异"}, revision=item["revision"])
    saved_page = json.loads(doc.page_path.read_text("utf-8"))
    saved_section = next(w for w in saved_page["widgets"] if w["id"] == section_id)
    assert saved_section["title"] == "分区收入差异"
    assert saved_page["title"] == next(w["title"] for w in saved_page["widgets"] if w.get("hero_card")) == "收入差异分析"
    assert next(w for w in saved_page["widgets"] if w["id"] == "summary")["parent_id"] == section_id
