"""The UI, MCP and scoped jobs share a single ordered, undoable card tree."""

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.core.errors import HarnessError
from bi_harness.page import changes, tree
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import BLOCK_EXAMPLES, validate_widget_spec
from bi_harness.page.sections import HERO_CARD_ID, adapt_section_cards, section_card_id
from bi_harness.server.app import create_app


@pytest.fixture
def cards(isolated_workspace):
    ws = isolated_workspace
    pm = PageManager(ws, ws.init_project("cards"))
    pm.init_page(template="explore", theme="exec_brief")
    pm.insert_widgets(
        [
            {"id": "outer", "type": "card", "title": "Outer", "style": {"padding": 0}},
            {"id": "aside", "type": "text", "title": "Other"},
            {"id": "inner", "type": "layout", "title": "Inside", "parent_id": "outer", "layout": "tabs"},
            {"id": "data", "type": "data_table", "title": "Data", "rows": [{"a": 1}], "parent_id": "inner"},
            {"id": "end", "type": "text", "title": "End"},
            {"id": "link", "type": "button", "title": "data", "parent_id": "outer", "target_widget_id": "data"},
        ]
    )
    return pm


def operate(pm, key, action, **options):
    item = changes.get_widget(pm, key)
    return changes.tree_edit(pm, action, key, item["revision"], subtree_revision=item["subtree_revision"], **options)


def test_nested_copy_remaps_only_links_and_undo_is_atomic(cards):
    pm = cards
    original = pm._load_page()["widgets"]
    assert tree.subtree_ids(pm._load_page(), "outer") == ["outer", "inner", "data", "link"]
    new = operate(pm, "outer", "copy")
    ids = new["id_map"]
    assert not set(ids).intersection(ids.values())
    assert tree.subtree_ids(pm._load_page(), ids["outer"]) == list(ids.values())
    assert pm.find_widget(ids["link"])["title"] == "data"
    assert pm.find_widget(ids["link"])["target_widget_id"] == ids["data"]
    assert pm.find_widget(ids["data"])["parent_id"] == ids["inner"]
    copied = pm._load_page()["widgets"]
    changes.replay(pm)
    assert pm._load_page()["widgets"] == original
    changes.replay(pm, redo=True)
    assert pm._load_page()["widgets"] == copied
    operate(pm, "outer", "delete")
    assert not pm.find_widget("link") and pm.find_widget("aside")
    changes.replay(pm)
    assert pm._load_page()["widgets"] == copied
    changes.replay(pm, redo=True)
    assert not pm.find_widget("outer") and pm.find_widget(ids["outer"])


def test_container_padding_keeps_reference_hit_area(cards):
    pm = cards
    # The fixture asked for zero padding; the API-facing view must reserve a
    # stable hit area so raw-view holds can target the parent container.
    assert pm.find_widget("outer")["style"]["padding"] == 8
    assert validate_widget_spec(
        {**BLOCK_EXAMPLES["card"], "id": "zero_padding", "style": {"padding": 0}}
    )["style"]["padding"] == 8
    leaf = validate_widget_spec(
        {
            **BLOCK_EXAMPLES["text"],
            "id": "leaf_zero_padding",
            "style": {"padding": 0},
        }
    )
    assert leaf["style"]["padding"] == 0


def test_user_supplied_section_marker_cannot_leave_root_leaves_uncontained():
    marker_id = section_card_id("00")
    page = {
        "widgets": [
            {
                "id": marker_id,
                "type": "card",
                "title": "Imported marker",
                "section": "00",
                "section_card": True,
            },
            {"id": "legacy_leaf", "type": "text", "title": "Legacy", "section": "00"},
        ]
    }
    adapted = adapt_section_cards(page)
    by_id = {widget["id"]: widget for widget in adapted["widgets"]}
    assert by_id["legacy_leaf"]["parent_id"] == marker_id
    assert by_id[marker_id]["type"] == "card"


def test_move_and_invalid_structure_no_partial_writes(cards):
    pm = cards
    before = pm.project.page_path.read_bytes()
    with pytest.raises(HarnessError):
        operate(pm, "outer", "move", parent_id="inner")
    with pytest.raises(HarnessError):
        operate(pm, "data", "move", parent_id="aside")
    with pytest.raises(HarnessError):
        pm.patch_widget(widget_id="inner", patch={"parent_id": "inner"})
    with pytest.raises(HarnessError):
        pm.insert_widgets([{"id": "extra", "title": "new", "type": "text", "parent_id": "missing"}])
    with pytest.raises(HarnessError):
        pm.insert_widgets([{"id": "aside", "title": "new", "type": "text"}])
    with pytest.raises(HarnessError):
        pm.upsert_widget(widget_id="outer", spec={"type": "text", "title": "Not a container"})
    assert pm.project.page_path.read_bytes() == before
    operate(pm, "inner", "move", parent_id=None, index=1)
    assert tree.subtree_ids(pm._load_page(), "outer") == ["outer", "link"]
    assert tree.subtree_ids(pm._load_page(), "inner") == ["inner", "data"]
    moved_page = pm._load_page()
    section = next(w for w in moved_page["widgets"] if w.get("section_card"))
    assert [w["id"] for w in moved_page["widgets"] if w.get("parent_id") == section["id"]] == [
        "outer",
        "aside",
        "end",
    ]
    assert [
        w["id"]
        for w in moved_page["widgets"]
        if not w.get("parent_id")
    ] == [section["id"], "inner", HERO_CARD_ID]
    changes.replay(pm)
    assert pm.find_widget("inner")["parent_id"] == "outer"


def test_hero_has_stable_identity_without_hiding_an_existing_card():
    page = {"title": "实际与预算", "widgets": [
        {"id": HERO_CARD_ID, "type": "text", "title": "Existing", "hero_card": True},
    ]}
    adapted = adapt_section_cards(page)
    assert adapt_section_cards(adapted) == adapted
    by_id = changes.index(adapted)
    assert by_id[HERO_CARD_ID]["title"] == "Existing"
    assert not by_id[HERO_CARD_ID].get("hero_card")
    [header] = [w for w in adapted["widgets"] if w.get("hero_card")]
    assert header["id"] == HERO_CARD_ID + "_1" and header["title"] == page["title"]
    assert len(page["widgets"]) == 1


def test_hero_patch_undo_and_fixed_position(cards):
    pm = cards
    original = pm._load_page()
    header = changes.get_widget(pm, HERO_CARD_ID)
    edit = changes.edit(pm, HERO_CARD_ID, {
        "title": "收入差异分析", "subtitle": "年度", "org_badge": "团队",
        "caliber_note": "税后", "data_range": "2025", "style": {"padding": 0},
    }, revision=header["revision"])
    current = pm._load_page()
    assert current["title"] == "收入差异分析" and current["subtitle"] == "年度"
    assert current["org_badge"] == "团队" and current["caliber_note"] == "税后" and current["data_range"] == "2025"
    assert edit["widget"]["style"]["padding"] == 8
    assert edit["revision"] == changes.get_widget(pm, HERO_CARD_ID)["revision"]
    assert changes.history_state(pm.project)["widget_id"] == HERO_CARD_ID
    changes.replay(pm)
    assert pm._load_page()["widgets"] == original["widgets"] and pm._load_page()["title"] == original["title"]
    changes.replay(pm, redo=True)
    assert pm._load_page()["widgets"] == current["widgets"]
    assert pm._load_page()["title"] == current["title"]
    before = pm.project.page_path.read_bytes()
    for action in ("move", "copy", "delete"):
        with pytest.raises(HarnessError):
            operate(pm, HERO_CARD_ID, action)
    with pytest.raises(HarnessError):
        operate(pm, "outer", "move", parent_id=HERO_CARD_ID)
    for patch in ({"title": " "}, {"hero_card": False}, {"parent_id": "outer"}, {"type": "layout"}):
        with pytest.raises(HarnessError):
            pm.patch_widget(widget_id=HERO_CARD_ID, patch=patch)
    assert pm.project.page_path.read_bytes() == before


@pytest.mark.parametrize("route", ["tree", "reorder"])
def test_cross_section_move_and_replay_publish_final_order(cards, route):
    pm = cards
    pm.insert_widgets(
        [
            {"id": key, "type": "text", "title": key, "section": "01"}
            for key in ("first", "last")
        ]
    )
    original = pm._load_page()["widgets"]
    cursor = changes.cursor(pm.project)

    def assert_feed_matches_page():
        nonlocal cursor
        batch = changes.feed(pm.project, cursor)
        cursor = batch["cursor"]
        events = batch["events"]
        assert {e["widget_id"] for e in events} == {"outer", "inner", "data", "link"}
        assert all(e["refresh"] == "display" for e in events)
        assert not any(e.get("order") for e in events[:-1])
        widgets = pm._load_page()["widgets"]
        assert events[-1]["order"] == [w["id"] for w in widgets]
        return widgets

    if route == "tree":
        operate(pm, "outer", "move", parent_id=section_card_id("01"), index=1)
    else:
        changes.move(pm, "outer", "first", changes.get_widget(pm, "outer")["revision"], after=True)
    moved = assert_feed_matches_page()
    assert [w["id"] for w in moved if w.get("parent_id") == section_card_id("01")] == ["first", "outer", "last"]
    changes.replay(pm)
    assert assert_feed_matches_page() == original
    changes.replay(pm, redo=True)
    assert assert_feed_matches_page() == moved


def test_http_subtree_revision_and_local_display_update(cards, monkeypatch):
    pm = cards

    def unexpected(*a, **kw):
        raise AssertionError("style-only patch should not query")

    monkeypatch.setattr(PageManager, "query_widget_data", unexpected)
    with TestClient(create_app(pm.workspace)) as api:
        base = "/api/projects/cards/widgets/"
        old = api.get(base + "outer").json()
        cursor = changes.cursor(pm.project)
        data = api.get(base + "data").json()
        assert api.patch(
            base + "data", json={"patch": {"style": {"padding": 0, "margin": 12}}, "revision": data["revision"]}
        ).is_success
        (event,) = changes.feed(pm.project, cursor)["events"]
        assert event["refresh"] == "display" and event["widget_id"] == "data"
        assert pm.find_widget("outer")["style"] == {"padding": 8}
        new = api.get(base + "outer").json()
        assert old["revision"] == new["revision"] and old["subtree_revision"] != new["subtree_revision"]
        body = dict(
            action="delete", widget_id="outer", revision=old["revision"], subtree_revision=old["subtree_revision"]
        )
        assert api.post(base + "tree", json=body).status_code == 409
        assert api.delete(base + "outer", params={"revision": old["revision"]}).status_code == 409
        body["subtree_revision"] = new["subtree_revision"]
        assert api.post(base + "tree", json=body).is_success
        assert pm.find_widget("inner") is None


@pytest.mark.asyncio
async def test_parent_scope_frozen_when_dispatching_queue(cards):
    pm = cards
    ws, p = pm.workspace, pm.project
    manager = AgentJobManager()
    scopes = []

    async def run(*a, **kw):
        scopes.append(runner.turn_scope.get())
        yield {"type": "done", "assistant_message": "ok"}

    first = manager.start_job(ws, p, message="parent", target_widget_id="outer", runner_fn=run)
    queue = manager.enqueue(ws, p, "default", "later", target_widget_id="inner")
    pm.patch_widget(widget_id="data", patch={"title": "other window"})
    await first.task
    assert scopes[0]["allowed_widgets"] == ["outer", "inner", "data", "link"]
    assert Journal(p).view()["queued"] == [{**queue, "paused": True}]
    assert manager.withdraw(p, "default", queue["id"])["message"] == "later"
    child = manager.start_job(ws, p, message="child", target_widget_id="data", runner_fn=run)
    await child.task
    assert scopes[-1]["allowed_widgets"] == ["data"]


def test_presets_and_bad_trees():
    for kind in ("card", "layout", "image", "text", "badge", "divider", "input", "html", "button"):
        assert validate_widget_spec(BLOCK_EXAMPLES[kind])["type"] == kind
    with pytest.raises(HarnessError):
        tree.validate_tree(
            {
                "widgets": [
                    {"id": "a", "type": "card", "parent_id": "b"},
                    {"id": "b", "type": "layout", "parent_id": "a"},
                ]
            }
        )


def test_section_card_title_uses_later_specific_title_after_generated_name():
    from bi_harness.page.sections import adapt_section_cards

    page = adapt_section_cards(
        {
            "widgets": [
                {"id": "generic", "type": "text", "title": "Generic", "section": "02"},
                {
                    "id": "specific",
                    "type": "text",
                    "title": "Specific",
                    "section": "02",
                    "section_title": "收入差异分析",
                },
            ]
        }
    )
    section = next(w for w in page["widgets"] if w.get("section_card"))
    assert section["title"] == "收入差异分析"
    assert [w["id"] for w in page["widgets"] if w.get("parent_id") == section["id"]] == ["generic", "specific"]


def test_runner_scope_rechecks_live_tree_and_prevents_parent_escape(cards):
    pm = cards
    item = changes.get_widget(pm, "inner")
    scope = {
        "target_widget_id": "inner",
        "revision": item["revision"],
        "allowed_widgets": list(item["revisions"]),
        "revisions": item["revisions"],
    }
    token = runner.turn_scope.set(scope)
    versions = runner.widget_versions.set(changes.revisions(pm._load_page()))

    def run(name, key, **args):
        return runner.dispatch_tool(pm.workspace, pm.project, name, {"widget_id": key, **args})

    try:
        assert run("widget_patch", "data", patch={"title": "changed"})["status"] == "ok"
        assert run("widget_patch", "data", patch={"style": {"margin": 8}})["status"] == "ok"
        assert run("widget_patch", "outer", patch={"title": "bad"})["code"] == "SCOPE_LOCK_VIOLATION"
        assert run("widget_tree", "data", action="move", parent_id="outer")["code"] == "SCOPE_LOCK_VIOLATION"
        assert run("widget_tree", "inner", action="copy")["code"] == "SCOPE_LOCK_VIOLATION"
        assert run("widget_tree", "data", action="move")["code"] == "SCOPE_LOCK_VIOLATION"
        assert (
            run("widget_upsert", "aside", spec={"type": "text", "title": "bad", "parent_id": "inner"})["code"]
            == "SCOPE_LOCK_VIOLATION"
        )
        assert (
            run("widget_upsert", "new", spec={"type": "card", "title": "Extra", "parent_id": "inner"})["status"] == "ok"
        )
        assert run("widget_tree", "data", action="move", parent_id="new")["status"] == "ok"
        assert pm.find_widget("data")["parent_id"] == "new"
        clone = run("widget_tree", "new", action="copy")
        assert clone["status"] == "ok"
        assert clone["id_map"]["data"] in scope["allowed_widgets"]
        assert run("widget_tree", clone["widget_id"], action="delete")["status"] == "ok"
        assert clone["id_map"]["data"] not in scope["allowed_widgets"]
        pm.patch_widget(widget_id="data", patch={"title": "external change"})
        run("page_inspect", "inner")
        assert run("widget_patch", "inner", patch={"title": "stale"})["code"] == "REVISION_CONFLICT"
        assert pm.find_widget("inner")["title"] == "Inside"
    finally:
        runner.turn_scope.reset(token)
        runner.widget_versions.reset(versions)


@pytest.mark.asyncio
async def test_mcp_tree_copy_and_same_digest_as_cli(cards):
    import json
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.mcp_server.server import create_mcp_server

    pm = cards
    save_global_settings({"mcp_server": True})
    mcp = create_mcp_server(pm.workspace)
    item = changes.get_widget(pm, "outer")
    rsp = await mcp.call_tool(
        "widget_tree",
        {
            "project_id": "cards",
            "widget_id": "outer",
            "action": "copy",
            "revision": item["revision"],
            "subtree_revision": item["subtree_revision"],
        },
    )
    result = json.loads(rsp.content[0].text)
    assert result["status"] == "ok"
    assert result["revisions"] == changes.get_widget(pm, result["widget_id"])["revisions"]


def test_reusable_card_refs_do_not_leak_into_rows_or_original_filter(cards):
    from bi_harness.page.catalog import CatalogManager

    widgets = [
        {"id": "root", "type": "card", "title": "Card"},
        {"id": "flag", "type": "input", "title": "Flag", "parent_id": "root"},
        {
            "id": "data",
            "type": "data_table",
            "title": "Table",
            "parent_id": "root",
            "rows": [{"widget_id": "flag"}],
            "query": {
                "view": "example",
                "filter_bindings": {"flag": "active", "outside": "n"},
                "sql_query": "SELECT {{filter.flag}}",
            },
        },
        {"id": "button", "type": "button", "title": "Jump", "target_widget_id": "data", "parent_id": "root"},
    ]
    cm = CatalogManager(cards.workspace, cards.project)
    cm.upsert_module({"id": "card_set", "name": "Card set", "widgets": widgets}, scope="project")
    root, flag, data, button = cm.instantiate_module("card_set", id_prefix="group")
    assert data["rows"] == [{"widget_id": "flag"}]
    assert data["query"]["filter_bindings"] == {"group_flag": "active", "outside": "n"}
    assert data["query"]["sql_query"] == "SELECT {{filter.group_flag}}"
    assert root["id"] == flag["parent_id"] == data["parent_id"] == button["parent_id"] == "group_root"
    assert button["target_widget_id"] == data["id"] == "group_data"


def test_cli_moves_existing_leaf_into_container(cards, monkeypatch):
    from typer.testing import CliRunner
    from bi_harness.cli import main

    monkeypatch.setattr(main, "Workspace", lambda: cards.workspace)
    revision = changes.get_widget(cards, "aside")["revision"]
    result = CliRunner().invoke(
        main.app,
        [
            "widget",
            "tree",
            "move",
            "--id",
            "aside",
            "--project",
            "cards",
            "--revision",
            revision,
            "--parent-id",
            "inner",
            "--index",
            "0",
        ],
    )
    assert result.exit_code == 0, result.stdout
    assert tree.subtree_ids(cards._load_page(), "inner") == ["inner", "aside", "data"]
