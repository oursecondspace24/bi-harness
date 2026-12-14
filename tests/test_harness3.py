import asyncio
import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.core.storage import RevisionConflict
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import changes, documents
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


@pytest.mark.asyncio
async def test_independent_sessions_and_queue(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("parallel")
    mgr = AgentJobManager()

    async def wait(*args, **kw):
        await kw["on_user_prompt"]("grill_question", {"question": "Continue?"})
        yield {"type": "done", "assistant_message": "OK"}

    a, b = [mgr.start_job(ws, p, message=s, session_id=s, runner_fn=wait) for s in ("a", "b")]
    await asyncio.sleep(0)
    q = mgr.enqueue(ws, p, "a", "next")
    assert mgr.withdraw(p, "a", q["id"]) == q
    with pytest.raises(RevisionConflict):
        mgr.withdraw(p, "a", q["id"])
    mgr.cancel_job("parallel", "a")
    mgr.submit_user_answer("parallel", session_id="b", answer={"selected": "yes"})
    await asyncio.gather(a.task, b.task)
    assert (a.status, b.status) == ("cancelled", "done")
    j = Journal(p, "b")
    assert [x["content"] for x in j.history()] == ["b", "OK"]
    with j.path.open("ab") as f:
        f.write(b'{"partial"')
    original = j.path.read_bytes()
    j.update({"pinned": True})
    assert j.path.read_bytes().startswith(original) and j.view()["meta"]["pinned"]
    assert [e["seq"] for e in j.events()] == list(range(1, len(list(j.events())) + 1))


def test_document_roundtrip_and_index(isolated_workspace, tmp_path, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("boards")
    with open_project_db(p) as db:
        db.execute("create table sales as select 3 as n, 42 as unused")
    widgets = [
        {"type": "data_table", "title": str(i), "query": {"view": "sales", "columns": ["n"]}} for i in range(100)
    ]
    a = documents.create_draft(ws, p, "Sales", ["sales"], widgets)
    b = documents.create_draft(ws, p, "Separate", [])
    assert a["document_id"] != b["document_id"]
    client = TestClient(create_app(ws))
    base = "/api/projects/boards/documents/" + a["document_id"]
    view = client.get(base + "/overview").json()
    wid = view["page"]["widgets"][80]["id"]
    target = base + "/widgets/" + wid
    with monkeypatch.context() as m:
        m.setattr(PageManager, "query_widget_data", lambda *a, **kw: pytest.fail("visual edit queried data"))
        result = client.patch(target, json={"revision": view["revisions"][wid], "patch": {"title": "Changed"}})
        assert result.status_code == 200, result.text
    d = documents.document(p, a["document_id"])
    assert changes.get_widget(PageManager(ws, d), wid)["widget"]["title"] == "Changed"
    assert not p.page_path.exists()
    path = tmp_path / "report.bihx"
    documents.save(ws, d, str(path))
    with zipfile.ZipFile(path) as z:
        assert {
            "dashboard.json",
            "manifest.json",
            "datasets/sales.parquet",
            "runtime/duckdb.wasm",
            "runtime/parquet.wasm",
            "runtime/dashboard.css",
            "runtime/dashboard.js",
        } <= set(z.namelist())
        assert "unused" in json.loads(z.read("manifest.json"))["datasets"][0]["columns"]
        assert str(tmp_path) not in z.read("manifest.json").decode()
    opened = documents.open_file(ws, str(path))
    assert not opened["dirty"]
    other = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    with open_project_db(other, read_only=True) as db:
        assert db.execute("select * from sales").fetchone() == (3, 42)
    path.write_bytes(b"changed externally")
    with pytest.raises(RevisionConflict):
        documents.save(ws, d)


@pytest.mark.asyncio
async def test_swarm_and_orchestrator_handoffs(isolated_workspace, monkeypatch):
    from bi_harness.agent import runner
    from bi_harness.agent.llm_config import save_llm_settings
    from bi_harness.core.global_config import save_global_settings

    ws = isolated_workspace
    p = ws.init_project("team")
    mgr = AgentJobManager()
    save_global_settings({"swarm_concurrency": 1, "swarm_limit": 3})
    save_llm_settings(
        ws,
        {
            "mode": "manual",
            "model": "plan",
            "custom_models": ["fast"],
            "api_key": "test-only",
            "base_url": "http://localhost",
        },
    )
    journal = Journal(p)
    journal.update({"orchestrate": True, "planner": "manual::plan", "executor": "manual::fast"})
    running = 0
    peak = 0
    executions = 0

    async def simulation(*a, **kw):
        nonlocal running, peak, executions
        if runner.worker_mode.get():
            assert "terminal_run" not in [t["function"]["name"] for t in runner._all_openai_tools()]
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.01)
            running -= 1
            response = (
                json.dumps([{"task": "A", "model": "manual::fast"}, {"task": "B", "model": "manual::fast"}])
                if "JSON 数组" in kw["user_message"]
                else "plan"
            )
            yield {"type": "done", "status": "ok", "assistant_message": response}
            return
        executions += 1
        assert kw["llm_override"]["model"] == "fast"
        yield {
            "type": "done",
            "status": "ok",
            "tool_calls": [{"error": executions < 3, "tool": "mock"}],
            "assistant_message": "result",
        }

    monkeypatch.setattr(runner, "run_agent_turn_stream", simulation)
    job = mgr.start_job(ws, p, message="/swarm compose")
    async with asyncio.timeout(4):
        while not job.pending_prompt and not job.task.done():
            await asyncio.sleep(0.01)
        assert job.pending_prompt.kind == "swarm_plan"
        assert not job.workers
        mgr.submit_user_answer("team", answer={"approved": True})
        await job.task
    assert job.status == "done" and executions == 3 and peak == 1
    assert len([ev for ev in job.events if ev["type"] == "worker" and ev["state"] == "done"]) == 2
    assert journal.history()[-1]["content"] == "result"


def test_migration_permissions_and_readonly_analysis(isolated_workspace):
    from bi_harness.agent.approvals import ApprovalBroker
    from bi_harness.agent.runner import dispatch_tool
    from bi_harness.agent.sessions import permission
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.core.state import StateManager

    ws = isolated_workspace
    p = ws.init_project("modes")
    save_global_settings({"default_permission_mode": "full"})
    assert permission(p) == ("full", "global")
    sm = StateManager(p)
    sm.save_state({**sm.load_state(), "permission_mode": "auto_all"})
    assert permission(p) == ("strict", "project")
    assert permission(p, "auto_write") == ("auto_write", "session")
    broker = ApprovalBroker()
    assert broker.needs_approval("modes", "terminal_run", "auto_write")
    assert not broker.needs_approval("modes", "aggregate", "auto_write")
    with open_project_db(p) as db:
        db.execute("create table sales as select 2 as n union all select 3")
    assert dispatch_tool(ws, p, "aggregate", {"op": "sum", "column": "n", "dataset": "sales"}) == {"value": 5}


def test_refresh_and_document_mcp(isolated_workspace, tmp_path):
    from bi_harness.core.global_config import save_global_settings
    from bi_harness.mcp_server.server import create_mcp_server

    ws = isolated_workspace
    p = ws.init_project("refresh")
    with open_project_db(p) as db:
        db.execute("create table sales as select 2 as n")
    save_global_settings({"mcp_server": True})
    srv = create_mcp_server(ws)

    async def tool(name, **args):
        response = await srv.call_tool(name, {"project_id": "refresh", **args})
        return json.loads(response.content[0].text)

    async def scenario():
        board = await tool(
            "document_create",
            title="demo",
            datasets=["sales"],
            widgets=[{"type": "data_table", "title": "sales", "query": {"view": "sales", "columns": ["n"]}}],
        )
        did = board["document_id"]
        d = documents.document(p, did)
        doc = await tool("document_read", document_id=did)
        assert doc["revision"] == board["revision"]
        wid = doc["widgets"][0]["id"]
        widget = await tool("widget_get", document_id=did, widget_id=wid)
        change = await tool(
            "widget_patch", document_id=did, widget_id=wid, revision=widget["revision"], patch={"title": "v2"}
        )
        assert change["widget"]["title"] == "v2"
        assert not list(p.root.glob("*.bihx"))
        fresh = await tool("document_read", document_id=did)
        assert fresh["revision"] == (await tool("document_list"))[0]["revision"] != doc["revision"]
        await tool("document_save", document_id=did, revision=fresh["revision"], path="test.bihx")
        assert (p.root / "test.bihx").exists()
        with open_project_db(p) as db:
            db.execute("update sales set n=12")
        assert (await tool("document_refresh", document_id=did))["dirty"]
        with open_project_db(d, read_only=True) as db:
            assert db.execute("select n from sales").fetchone() == (12,)

    asyncio.run(scenario())
