"""Read-only, cross-process CLI/MCP project discovery, using synthetic projects only."""

import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.global_config import get_bih_home, list_recent_workspaces, remove_recent_workspace
from bi_harness.core.workspace import Workspace
from bi_harness.page import documents
from bi_harness.server.app import create_app


def tiny_runtime(_ws, folder):
    # These registry tests need valid archives, not the JS build and heavy WASM assets.
    (folder / "runtime").mkdir()
    for filename in documents._RUNTIME_FILES | {"runtime/parquet.wasm"}:
        (folder / filename).write_bytes(b"fixture")


def test_discovery_on_empty_install_never_initializes_directories(isolated_workspace, tmp_path):
    ws = isolated_workspace
    assert not (tmp_path / "home").exists()
    assert ws.discover_projects() == []
    assert not (tmp_path / "home").exists() and not ws.projects_dir.exists()


def test_discovery_unifies_legacy_and_recent_without_opening_user_content(isolated_workspace, tmp_path, monkeypatch):
    ws = isolated_workspace
    legacy = ws.init_project("existing", title="Legacy")
    ws.open_folder(legacy.root)  # also in recent_workspaces; should not count twice
    folder = tmp_path / "月度数据"
    folder.mkdir()
    opened = ws.open_folder(folder)
    before = list_recent_workspaces()
    fresh = Workspace(ws.root)
    original = Path.read_text

    def read_metadata_only(path, *args, **kwargs):
        assert path in {legacy.state_path, ws.active_project_file, get_bih_home() / "recent_workspaces.json"}
        return original(path, *args, **kwargs)

    with monkeypatch.context() as context:
        context.setattr(Path, "read_text", read_metadata_only)
        items = fresh.discover_projects()
    assert len(items) == 2 and str(tmp_path) not in json.dumps(items)
    assert [(i["project_id"], i["title"], i["layout"], i["is_active"]) for i in items] == [
        (legacy.project_id, "Legacy", "legacy", True),
        (opened.project_id, folder.name, "folder", False),
    ]
    assert fresh.get_project(opened.project_id).root == folder.resolve()
    assert list(folder.iterdir()) == []
    assert [p["project_id"] for p in fresh.list_projects()] == [legacy.project_id]
    assert list_recent_workspaces() == before


def test_removed_missing_and_unregistered_folders_stay_out_of_discovery(isolated_workspace, tmp_path):
    ws = isolated_workspace
    removed, missing, temporary = (tmp_path / name for name in ("removed", "missing", "temporary"))
    for folder in (removed, missing, temporary):
        folder.mkdir()
    saved = ws.open_folder(removed, initialize=True)
    ws.open_folder(missing)
    ws.open_folder(temporary, initialize=True, record_recent=False)
    missing.rmdir()
    remove_recent_workspace(saved.project_id)
    assert ws.discover_projects() == Workspace(ws.root).discover_projects() == []


def test_standalone_is_addressable_after_restart_without_reopening_the_archive(
    isolated_workspace, tmp_path, monkeypatch
):
    import asyncio

    ws = isolated_workspace
    source = ws.init_project("source")
    folder = tmp_path / "folder project"
    folder.mkdir()
    opened_folder = ws.open_folder(folder)
    draft = documents.create_draft(ws, source, "Synthetic", [])
    board = documents.document(source, draft["document_id"])
    path = tmp_path / "销售 BI.bihx"

    monkeypatch.setattr(documents, "_runtime", tiny_runtime)
    documents.save(ws, board, str(path))
    opened = documents.open_file(ws, path)
    pid = opened["project_id"]
    assert documents.open_file(ws, path)["project_id"] == pid
    path.unlink()  # The local draft, not the original external package, is the project.
    fresh = Workspace(ws.root)
    restored = fresh.get_project(pid)  # Cold lookup must not require a preceding list.
    assert documents.document(restored, opened["document_id"]).page_path.is_file()
    assert restored.root.parent == get_bih_home() / "standalone"
    assert {record["folder_id"] for record in list_recent_workspaces()} == {opened_folder.project_id}
    items = Workspace(ws.root).discover_projects()
    assert len(items) == 3 and str(tmp_path) not in json.dumps(items)
    standalone = [item for item in items if item["standalone"]]
    assert len(standalone) == 1
    assert standalone[0]["project_id"] == pid and standalone[0]["document_id"] == opened["document_id"]
    assert standalone[0]["title"] == path.name
    assert [p["project_id"] for p in fresh.list_projects()] == [source.project_id]
    assert [record["project_id"] if "project_id" in record else record["folder_id"] for record in items] == [
        source.project_id,
        opened_folder.project_id,
        pid,
    ]
    assert {record["folder_id"] for record in list_recent_workspaces()} == {opened_folder.project_id}

    # Exercise the actual public listing entry points after a cold Workspace
    # instance has resolved the standalone ID, as the CLI and MCP processes do.
    from typer.testing import CliRunner

    from bi_harness.cli.main import app
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.mcp_server.server import create_mcp_server

    monkeypatch.setenv("BIH_WORKSPACE", str(ws.root))
    cli = CliRunner().invoke(app, ["project", "list"])
    assert cli.exit_code == 0, cli.output
    cli_projects = json.loads(cli.output)["projects"]
    assert [item["project_id"] for item in cli_projects] == [item["project_id"] for item in items]

    save_global_settings({"mcp_server": True})
    server = create_mcp_server(Workspace(ws.root))

    async def mcp_projects():
        tools = await server.list_tools()
        assert "project_list" in {tool.name for tool in tools}
        result = await server.call_tool("project_list", {})
        return json.loads(result.content[0].text)["projects"]

    assert asyncio.run(mcp_projects()) == cli_projects


def test_unpublished_standalone_is_not_discoverable(isolated_workspace, tmp_path):
    ws = isolated_workspace
    path = tmp_path / "unfinished.bihx"
    path.write_bytes(b"not a package")
    with pytest.raises(HarnessError):
        documents.open_file(ws, path)
    [root] = (get_bih_home() / "standalone").iterdir()
    fresh = Workspace(ws.root)
    assert fresh.discover_projects() == []
    with pytest.raises(NotFoundError):
        fresh.get_project(json.loads((root / ".bih/state.json").read_text("utf8"))["project_id"])
    assert TestClient(create_app(fresh)).get("/api/studio/standalone").json()["documents"] == []


def test_studio_can_recover_same_name_boards_and_sessions_without_opening_the_original(
    isolated_workspace, tmp_path, monkeypatch
):
    from bi_harness.page.manager import PageManager

    ws = isolated_workspace
    monkeypatch.setattr(documents, "_runtime", tiny_runtime)
    author = ws.init_project("author")
    draft = documents.document(author, documents.create_draft(ws, author, "销售", [])["document_id"])
    a, b = [tmp_path / path / "销售.bihx" for path in ("地区甲", "地区乙")]
    a.parent.mkdir()
    b.parent.mkdir()
    documents.save(ws, draft, a)
    shutil.copyfile(a, b)
    first, second = [documents.open_file(ws, path) for path in (a, b)]
    pid, did = first["project_id"], first["document_id"]
    assert pid != second["project_id"] and did == second["document_id"]
    first_board = documents.document(ws.get_project(pid), did)
    PageManager(ws, first_board).set_meta(title="未另存的修改")
    repeated = documents.open_file(ws, a)
    assert repeated["dirty"] and repeated["title"] == "未另存的修改"
    assert len(documents.listing(first_board)) == 1 and documents.open_file(ws, b)["title"] == "销售"
    root = f"/api/projects/{pid}"
    sid = (
        TestClient(create_app(ws))
        .post(root + "/sessions", json={"title": "上月分析", "document_id": did})
        .json()["session_id"]
    )
    a.write_bytes(b"changed elsewhere")
    b.rename(tmp_path / "已移动.bihx")
    cold = TestClient(create_app(Workspace(ws.root)))
    assert cold.post("/api/documents/open", json={"path": str(a)}).status_code == 409
    assert cold.post("/api/documents/open", json={"path": str(b)}).status_code == 404
    items = cold.get("/api/studio/standalone").json()["documents"]
    assert {(i["project_id"], i["path"], i["exists"]) for i in items} == {
        (pid, str(a.resolve()), True),
        (second["project_id"], str(b.resolve()), False),
    }
    assert {i["title"] for i in items} == {a.name} and list_recent_workspaces() == []
    restored = cold.get(root + f"/overview?session_id={sid}").json()
    assert restored["page"]["title"] == "未另存的修改" and restored["session"]["title"] == "上月分析"
    assert cold.get(root + f"/documents/{did}/overview?session_id=new").json()["page"]["title"] == "未另存的修改"


def test_standalone_save_as_keeps_local_reference_data_and_prefers_original_runtime_on_collision(
    isolated_workspace, tmp_path, monkeypatch
):
    from bi_harness.page import external, models
    from bi_harness.page.manager import PageManager

    ws = isolated_workspace
    monkeypatch.setattr(documents, "_runtime", tiny_runtime)
    source = ws.init_project("source")
    draft = documents.document(source, documents.create_draft(ws, source, "销售", [])["document_id"])
    data = source.root / "sales.csv"
    data.write_text("amount\n303\n")
    models.ingest(ws, draft, data, "sales")
    PageManager(ws, draft).upsert_widget(
        widget_id="sales",
        spec={"type": "data_table", "title": "销售额", "query": {"view": "sales", "columns": ["amount"]}},
    )
    a, b = tmp_path / "原件.bihx", tmp_path / "另存.bihx"
    documents.save(ws, draft, a)
    opened = documents.open_file(ws, a)
    pid, did = opened["project_id"], opened["document_id"]
    local = documents.document(ws.get_project(pid), did)
    external.relink(ws, local, source_id=external.status(ws, local)["sources"][0]["source_id"], path=data)
    client = TestClient(create_app(ws))
    root = f"/api/projects/{pid}"
    client.post(root + "/sessions", json={"title": "分析", "document_id": did}).raise_for_status()
    doc = root + "/documents/" + did
    client.post(doc + "/save", json={"path": str(b)}).raise_for_status()
    cold = TestClient(create_app(Workspace(ws.root)))
    reopened = cold.post("/api/documents/open", json={"path": str(b)}).json()
    assert (reopened["project_id"], reopened["document_id"]) == (pid, did)
    assert cold.post(doc + "/query_all", json={}).json()["results"]["sales"]["rows"] == [{"amount": 303}]
    assert cold.get(root + "/sessions").json()["sessions"][0]["title"] == "分析"
    assert cold.get("/api/studio/standalone").json()["documents"][0]["path"] == str(b.resolve())
    # Opening the original after Save As must keep both drafts reachable in the sidebar.
    original = cold.post("/api/documents/open", json={"path": str(a)}).json()
    assert original["document_id"] != did
    rows = cold.get("/api/studio/standalone").json()["documents"]
    assert {(r["path"], r["document_id"]) for r in rows} == {
        (str(b.resolve()), did),
        (str(a.resolve()), original["document_id"]),
    }
    assert list_recent_workspaces() == []
    # Simulate an older installation that already opened B in its own path-based runtime.
    from bi_harness.core.storage import fingerprint

    original_home = get_bih_home() / "standalone" / fingerprint(str(b.resolve()))[:24]
    original_home.mkdir()
    other = ws.open_folder(original_home, initialize=True, record_recent=False)
    documents.open_file(ws, b, other)
    assert documents.open_file(Workspace(ws.root), b)["project_id"] == other.project_id
    assert cold.post(doc + "/query_all", json={}).json()["results"]["sales"]["rows"] == [{"amount": 303}]
