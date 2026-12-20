"""Studio 3.1 in a clean profile. All model endpoints and input files here are synthetic."""

import asyncio
import json
from pathlib import Path

import duckdb
import httpx
import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import llm_config, runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.core.global_config import (
    get_bih_home,
    load_global_settings,
    load_ui_state,
    save_ui_state,
)
from bi_harness.core.workspace import Workspace
from bi_harness.page import documents
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


@pytest.fixture
def studio(isolated_workspace, tmp_path, monkeypatch):
    docs = tmp_path / "文档"
    monkeypatch.setenv("BIH_DOCUMENTS_DIR", str(docs))
    return TestClient(create_app(isolated_workspace)), docs


def test_default_project_only_when_needed_and_clean_restart(studio, isolated_workspace):
    client, docs = studio
    explicit = client.post("/api/studio/bootstrap?explicit=true").json()
    assert explicit["project_id"] == "" and not docs.exists()
    initial = client.post("/api/studio/bootstrap").json()
    base = "/api/projects/" + initial["project_id"]
    folder = docs / "BI Harness"
    assert Path(initial["default_root"]) == folder and folder.is_dir()
    assert initial["ui_state"]["left_open"] and not initial["ui_state"]["right_open"]
    assert not initial["ui_state"]["preview_open"]
    settings = load_global_settings()
    assert not settings["mcp_client"] and not settings["mcp_server"]
    for _ in range(2):
        start = client.get(base + "/overview?session_id=new").json()
        assert not start["sessions"] and not start["documents"] and not start["relations"]
        assert start["session"]["session_id"] == "new" and not start["document_id"]
    assert list(folder.iterdir()) == []
    assert len(client.post("/api/studio/bootstrap").json()["recent"]) == 1
    other = client.post("/api/studio/projects", json={"name": "December"}).json()
    assert Path(other["path"]) == docs / "December" and list(Path(other["path"]).iterdir()) == []
    for name in ("December", "a/b", " ", ".."):
        assert client.post("/api/studio/projects", json={"name": name}).status_code == 400
    client.post(
        "/api/ui-state", json={"last_project_id": other["project_id"], "preview_width": 551, "left_open": False}
    )
    restarted = TestClient(create_app(Workspace(isolated_workspace.root)))
    new = restarted.post("/api/studio/bootstrap").json()
    assert new["project_id"] == other["project_id"]
    assert new["ui_state"]["preview_width"] == 551 and not new["ui_state"]["left_open"]
    Path(other["path"]).rmdir()
    assert restarted.post("/api/studio/bootstrap").json()["project_id"] == initial["project_id"]


def test_default_folder_and_layout_migration(studio, isolated_workspace, tmp_path):
    client, docs = studio
    (get_bih_home() / "ui_state.json").write_text(
        json.dumps({"left_width": 276, "right_panel": "agent", "right_open": True})
    )
    assert load_ui_state()["left_width"] == 276 and not load_ui_state()["right_open"]
    assert load_ui_state()["right_panel"] == "files"
    assert save_ui_state({"preview_width": 1, "right_width": 2000})["preview_width"] == 360
    assert load_ui_state()["right_width"] == 620
    override = tmp_path / "用户项目"
    endpoint = "/api/studio/default-project"
    assert client.post(endpoint, json={"path": str(override)}).status_code == 400
    override.mkdir()
    assert client.post(endpoint, json={"path": str(override)}).is_success
    init = client.post("/api/studio/bootstrap").json()
    assert isolated_workspace.get_project(init["project_id"]).root == override
    assert not docs.exists() and not list(override.iterdir())
    override.rmdir()
    fallback = client.post("/api/studio/bootstrap").json()
    assert not fallback["project_id"] and fallback["warning"] and not override.exists()
    assert client.post(endpoint, json={"path": ""}).json()["default_root"] == str(docs / "BI Harness")
    assert client.post("/api/studio/bootstrap").json()["project_id"]


def test_folder_cli_and_extra_paths(studio, isolated_workspace, tmp_path):
    client, docs = studio
    main = tmp_path / "work"
    main.mkdir()
    child = tmp_path / "inputs"
    child.mkdir()
    (child / "orders.csv").write_text("region,n\nA,4\nB,2\n")
    initial = TestClient(create_app(isolated_workspace, initial_folder=str(main))).post("/api/studio/bootstrap").json()
    assert initial["initial_folder"] == str(main) and not docs.exists()
    pid = client.post("/api/workspaces/open", json={"path": str(main)}).json()["project_id"]
    base = "/api/projects/" + pid
    assert client.post(base + "/dirs", json={"extra_dirs": ["/invalid-folder-for-studio-test"]}).status_code == 400
    assert client.post(base + "/dirs", json={"extra_dirs": [str(child)]}).json()["extra_dirs"] == [str(child)]
    assert client.get(base + "/mentions?q=orders").json()["paths"][0]["path"] == "@inputs/orders.csv"
    doc = client.post(base + "/documents", json={"title": "A"}).json()
    scope = base + "/documents/" + doc["document_id"]
    imported = client.post(scope + "/files/ingest-to-db", json={"path": "@inputs/orders.csv", "table_name": "sales"})
    assert imported.is_success and imported.json()["row_count"] == 2
    query = {"sql": "SELECT sum(n) AS total FROM sales"}
    assert client.post(scope + "/files/run-sql", json=query).json()["rows"] == [{"total": 6}]
    assert client.post(base + "/files/run-sql", json=query).json()["status"] == "error"
    direct = {"sql": "SELECT n FROM read_csv_auto('@inputs/orders.csv') ORDER BY n", "file_preview": True}
    assert client.post(scope + "/files/run-sql", json=direct).json()["rows"] == [{"n": 2}, {"n": 4}]
    assert not (main / ".bih" / "workspace.duckdb").exists()
    assert client.post(base + "/dirs", json={"extra_dirs": []}).json()["extra_dirs"] == []
    assert client.get(base + "/mentions?q=orders").json()["paths"] == []
    assert (child / "orders.csv").is_file()
    assert client.post(scope + "/files/run-sql", json=query).json()["rows"] == [{"total": 6}]


def test_user_owned_database_reads_only_selected_file(studio):
    client, docs = studio
    pid = client.post("/api/studio/bootstrap").json()["project_id"]
    root = docs / "BI Harness"
    for n in (2, 4):
        with duckdb.connect(str(root / f"{n}.duckdb")) as db:
            db.execute(f'CREATE TABLE "sales 2026" AS SELECT {n} AS n FROM range(130)')
    url = f"/api/projects/{pid}/files/inspect-db"
    info = client.get(url, params={"path": "2.duckdb"}).json()
    assert info["relations"][0]["row_count"] == 130
    result = client.get(url, params={"path": "4.duckdb", "table": "sales 2026"}).json()
    assert result["columns"] == ["n"] and result["rows"] == [[4]] * 100
    assert client.get(url, params={"path": "2.duckdb", "table": "missing"}).status_code == 404
    assert not (root / ".bih").exists()


def test_model_status_never_imports_an_external_client_profile(studio, isolated_workspace, tmp_path, monkeypatch):
    client, _ = studio
    external = tmp_path / ".claude" / "settings.json"
    external.parent.mkdir()
    external.write_text(
        json.dumps(
            {
                "env": {
                    "ANTHROPIC_AUTH_TOKEN": "synthetic-local",
                    "ANTHROPIC_BASE_URL": "http://local.test",
                    "ANTHROPIC_MODEL": "claude-sonnet-4-6[1m]",
                }
            }
        )
    )

    # Even an existence check on a path captured at module import time is unwanted.
    stat = Path.stat

    def check_path(path, *args, **kwargs):
        if path.parts[-2:] == (".claude", "settings.json"):
            pytest.fail("Model discovery probed an external client profile")
        return stat(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", check_path)
    local = isolated_workspace.data_dir / llm_config.LOCAL_LLM_CONFIG_FILE
    assert not client.get("/api/health").json()["builtin_llm_configured"]
    assert client.get("/api/llm/providers").json()["providers"] == []
    status = client.get("/api/llm/config").json()
    assert not status["configured"] and status["mode"] == "manual" and "claude_code" not in status
    assert client.post("/api/llm/config/import-claude-code").status_code in (404, 405)
    assert not local.exists()

    # A saved address without a key is not permission to source one elsewhere.
    partial = json.dumps({"base_url": "http://saved.test/v1", "model": "saved-model"})
    local.write_text(partial)
    status = client.get("/api/llm/config").json()
    assert status["manual"]["base_url"] == "http://saved.test/v1" and not status["manual"]["has_api_key"]
    assert not status["configured"] and local.read_text() == partial
    monkeypatch.setenv("BIH_LLM_API_KEY", "synthetic-env")
    monkeypatch.setenv("BIH_LLM_BASE_URL", "http://env.test/v1")
    monkeypatch.setenv("BIH_LLM_MODEL", "env-model")
    cfg = llm_config.resolve_effective_llm_config(isolated_workspace)
    assert (cfg.source, cfg.base_url, cfg.model) == ("env", "http://env.test/v1", "env-model")
    assert not llm_config.resolve_effective_llm_config(isolated_workspace, {"provider_id": "claude"})
    assert local.read_text() == partial


def test_saved_default_api_and_legacy_session_selection_survive_restart(studio, isolated_workspace):
    client, _ = studio
    manual = {
        "mode": "manual",
        "model": "gpt-5.4",
        "base_url": "http://manual.test/v1",
        "api_key": "synthetic-manual",
        "protocol": "openai",
    }
    updated = client.post("/api/llm/config", json=manual).json()
    assert updated["model"] == "gpt-5.4" and manual["api_key"] not in str(updated)
    restarted = Workspace(isolated_workspace.root)
    assert llm_config.catalog(restarted) == [{"id": "manual", "name": "默认 API", "models": ["gpt-5.4"]}]
    cfg = llm_config.resolve_effective_llm_config(restarted)
    assert (cfg.source, cfg.base_url, cfg.model) == ("manual", manual["base_url"], manual["model"])
    for ref in ("manual::legacy-model", "claude::legacy-model"):
        cfg = llm_config.resolve_effective_llm_config(restarted, llm_config.model_ref(ref))
        assert (cfg.source, cfg.base_url, cfg.model) == ("manual", manual["base_url"], "legacy-model")
    assert llm_config.load_saved_llm_settings(restarted)["model"] == manual["model"]


def test_mcp_connection_config_is_copyable_but_disabled_by_default(studio, isolated_workspace):
    client, _ = studio
    response = client.get("/api/mcp/connection-config")
    assert response.is_success
    config = response.json()
    assert not config["enabled"]
    assert config["command"] and config["args"] and config["env"]["BIH_WORKSPACE"] == str(isolated_workspace.root)
    assert set(config["env"]) == {"BIH_WORKSPACE", "BIH_DATA_DIR", "BIH_HOME"}
    assert client.post("/api/settings/global", json={"mcp_server": True}).is_success
    assert client.get("/api/mcp/connection-config").json()["enabled"]


def test_failed_implicit_draft_is_not_published(studio, isolated_workspace):
    client, docs = studio
    pid = client.post("/api/studio/bootstrap").json()["project_id"]
    p = isolated_workspace.get_project(pid)
    for name, args in [
        ("data_ingest", {}),
        ("data_ingest", {"source": "missing.csv", "table_name": "a"}),
        ("view_upsert", {"view_name": "v", "sql_text": "SELECT * FROM missing"}),
    ]:
        assert runner.dispatch_tool(isolated_workspace, p, name, args).get("error")
        assert not documents.listing(p)
    assert not p.duckdb_path.exists()
    view = runner.dispatch_tool(
        isolated_workspace, p, "view_upsert", {"view_name": "order_count", "sql_text": "SELECT 1 AS n"}
    )
    assert view["datasets"] == ["order_count"] and len(documents.listing(p)) == 1


@pytest.mark.asyncio
async def test_gap_starts_unbound_and_reuses_one_draft(studio, isolated_workspace, monkeypatch):
    client, docs = studio
    ws = isolated_workspace
    pid = client.post("/api/studio/bootstrap").json()["project_id"]
    p = ws.get_project(pid)
    (p.root / "actual.csv").write_text("n\n9\n")
    (p.root / "budget.csv").write_text("n\n4\n")
    llm_config.save_llm_settings(
        ws, {"mode": "manual", "api_key": "synthetic-only", "base_url": "http://model.test/v1", "model": "gpt-5.2"}
    )
    commands = [
        ("data_ingest", {"source": "actual.csv", "table_name": "actual"}),
        ("data_ingest", {"source": "budget.csv", "table_name": "budget"}),
        (
            "view_upsert",
            {"view_name": "mart_gap", "sql_text": "SELECT actual.n - budget.n AS gap FROM actual CROSS JOIN budget"},
        ),
        (
            "dashboard_draft",
            {
                "title": "差异分析",
                "datasets": ["mart_gap"],
                "widgets": [{"type": "data_table", "title": "差异", "query": {"view": "mart_gap", "columns": ["gap"]}}],
            },
        ),
    ]
    calls = []

    def respond(req):
        body = json.loads(req.content)
        calls.append(body["reasoning_effort"])
        if len(calls) == 1:
            assert "差异分析" in body["messages"][0]["content"]
        else:
            assert not json.loads(body["messages"][-1]["content"]).get("error")
        if commands:
            name, args = commands.pop(0)
            msg = {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "t" + str(len(calls)),
                        "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                ],
            }
        else:
            msg = {"role": "assistant", "content": "完成"}
        return httpx.Response(200, json={"choices": [{"message": msg}]})

    original = httpx.AsyncClient
    monkeypatch.setattr(
        runner.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(respond), **kwargs)
    )
    manager = AgentJobManager()
    job = manager.start_job(
        ws,
        p,
        message="/gap 对比",
        file_refs=["actual.csv", "budget.csv"],
        permission_mode="full",
        effort="xhigh",
        session_id="first",
    )
    await job.task
    assert job.status == "done" and len(calls) == 5 and set(calls) == {"xhigh"}, job.events[-2:]
    [board] = documents.listing(p)
    did = board["document_id"]
    assert board["title"] == "差异分析" and board["dirty"] and not board["path"]
    assert Journal(p, "first").view()["meta"]["document_id"] == did
    assert not Journal(p, "second").view()["meta"]["document_id"]
    widget = next(
        w
        for w in PageManager(ws, documents.document(p, did)).inspect_page()["page"]["widgets"]
        if w["type"] == "data_table"
    )
    assert widget["id"].startswith("w_") and widget["query"]["view"] == "mart_gap"
    assert not p.duckdb_path.exists() and not list(p.root.glob("*.bihx"))


@pytest.mark.asyncio
@pytest.mark.parametrize("switch", ["detach", "other"])
async def test_running_job_does_not_rebind_after_manual_navigation(studio, isolated_workspace, switch):
    client, _ = studio
    ws = isolated_workspace
    pid = client.post("/api/studio/bootstrap").json()["project_id"]
    p = ws.get_project(pid)
    a, b, c = [documents.create_draft(ws, p, name, [])["document_id"] for name in ("A", "B", "C")]
    j = Journal(p, "work")
    j.update({"document_id": a})
    ready = asyncio.Event()

    async def run(*args, **kw):
        await ready.wait()
        yield {"type": "document_created", "document_id": b}
        yield {"type": "done", "assistant_message": "done"}

    manager = AgentJobManager()
    job = manager.start_job(ws, p, message="create", session_id="work", runner_fn=run)
    expected = "" if switch == "detach" else c
    j.update({"document_id": expected})
    ready.set()
    await job.task
    assert job.status == "done" and j.view()["meta"]["document_id"] == expected
    assert any(e["type"] == "document_created" and not e["adopted"] for e in job.events)
    assert client.get(f"/api/projects/{pid}/overview?session_id=work").json()["document_id"] == expected


def test_sqlite_sample_and_create_only_import(studio):
    import sqlite3
    from contextlib import closing

    client, docs = studio
    pid = client.post("/api/studio/bootstrap").json()["project_id"]
    root = docs / "BI Harness"
    with closing(sqlite3.connect(root / "sources.sqlite")) as db:
        db.executescript('CREATE TABLE "月度 记录"(n INT, m TEXT); INSERT INTO "月度 记录" VALUES(0, NULL);')
    base = f"/api/projects/{pid}"
    info = client.get(base + "/files/inspect-db", params={"path": "sources.sqlite"}).json()
    assert info["relations"][0]["row_count"] == 1
    sample = client.get(base + "/files/inspect-db", params={"path": "sources.sqlite", "table": "月度 记录"}).json()
    assert sample["rows"] == [[0, None]]
    (root / "input.csv").write_text("n\n42\n", encoding="utf-8")
    did = client.post(base + "/documents", json={"title": "test"}).json()["document_id"]
    url = base + f"/documents/{did}/files/ingest-to-db"
    source = {"path": "input.csv", "table_name": "orders", "mode": "create"}
    assert client.post(url, json=source).json()["row_count"] == 1
    assert 400 <= client.post(url, json=source).status_code < 500
