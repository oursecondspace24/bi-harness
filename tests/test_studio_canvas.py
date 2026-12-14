"""Exercise the same HTTP, stream and cross-process contracts used by Studio."""

import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.job_manager import AgentJob, AgentJobManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.page import changes
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app
from bi_harness.mcp_server.server import create_mcp_server


@pytest.fixture
def board(isolated_workspace, monkeypatch, tmp_path):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "home"))
    ws = isolated_workspace
    p = ws.init_project("canvas")
    pm = PageManager(ws, p)
    pm.init_page(template="explore", theme="exec_brief")
    for wid in ["a", "b", "c"]:
        pm.upsert_widget(
            widget_id=wid,
            spec={"type": "data_table", "title": wid, "rows": [{"value": 1}], "section": "00" if wid != "c" else "01"},
        )
    with TestClient(create_app(ws)) as api:
        yield ws, p, pm, api


base = "/api/projects/canvas"


def test_preserve_drafts_and_conflicts(board):
    ws, p, pm, c = board
    for content, editable in [(b"x" * 512000, True), (b"x" * 511999 + "尾巴".encode(), False), (b"\x00binary", False)]:
        (p.root / "test.sql").write_bytes(content)
        data = c.get(base + "/files/read?path=test.sql").json()
        assert data["editable"] == editable
    url = base + "/files/write"
    assert c.post(url, json={"path": "test.sql", "content": "", "create": True}).status_code == 409
    assert c.post(url, json={"path": "test.sql", "content": "", "revision": "old"}).status_code == 409
    assert (p.root / "test.sql").read_bytes() == b"\x00binary"


def test_component_crud_revisions_and_move(board, monkeypatch):
    ws, p, pm, c = board

    def unexpected(*args, **kwargs):
        raise AssertionError("display changed but data queried")

    monkeypatch.setattr(PageManager, "query_widget_data", unexpected)
    url = base + "/widgets/a"
    rev = c.get(url).json()["revision"]
    cursor = changes.cursor(p)
    r = c.patch(url, json={"patch": {"title": "changed"}, "revision": rev})
    assert r.status_code == 200, r.text
    ev = changes.feed(p, cursor)["events"]
    assert len(ev) == 1 and ev[0]["refresh"] == "display"
    assert c.patch(url, json={"patch": {"title": "stale"}, "revision": rev}).status_code == 409
    assert c.post(
        base + "/widgets/reorder",
        json={"revision": r.json()["revision"], "widget_id": "a", "target": "c", "after": True},
    ).is_success
    assert [w["id"] for w in pm._load_page()["widgets"]] == ["b", "c", "a"]
    assert changes.get_widget(pm, "a")["widget"]["section"] == "01"
    assert c.post(base + "/changes/undo").is_success
    assert [w["id"] for w in pm._load_page()["widgets"]] == ["a", "b", "c"]
    assert c.post(base + "/changes/redo").is_success
    created = c.post(
        base + "/widgets", json={"spec": {"type": "insight_markdown", "title": "New", "markdown": "Hi"}}
    ).json()
    wid = created["widget"]["id"]
    assert c.delete(base + "/widgets/" + wid, params={"revision": created["revision"]}).is_success
    assert c.get(base + "/widgets/" + wid).status_code == 404
    assert c.post(base + "/changes/undo").is_success and c.get(base + "/widgets/" + wid).is_success
    with pytest.raises(HarnessError):
        pm.reorder_widgets(order=["a", "a"])


def test_query_rejected_before_publish(board):
    ws, p, pm, c = board
    before = p.page_path.read_bytes()
    url = base + "/widgets/a"
    rev = c.get(url).json()["revision"]
    r = c.patch(url, json={"revision": rev, "patch": {"query": {"view": "does_not_exist"}}})
    assert r.status_code == 400
    assert p.page_path.read_bytes() == before


@pytest.mark.asyncio
async def test_replay_race_and_backpressure():
    mgr = AgentJobManager()
    job = AgentJob("j", "p", "title", "msg")
    mgr._jobs["p"] = job
    job.push_event({"type": "job_started"})
    stream = mgr.subscribe("p")
    assert (await anext(stream))["seq"] == 1
    for _ in range(800):
        job.push_event({"type": "assistant_delta", "delta": "abc"})
    job.push_event({"type": "done"})
    job.status = "done"
    job.close_subscribers()
    assert [e["seq"] async for e in stream] == list(range(2, 803))
    assert [e["seq"] async for e in mgr.subscribe("p", after_seq=800)] == [801, 802]


@pytest.mark.asyncio
async def test_external_turn_mcp_and_group_undo(board):
    ws, p, pm, c = board
    other = Workspace(ws.root)
    srv = create_mcp_server(other)
    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="update", target_widget_id="a", external=True)
    tid = job.job_id

    async def call(name, **kw):
        res = await srv.call_tool(name, {"project_id": "canvas", "ticket_id": tid, **kw})
        return json.loads((res.content if hasattr(res, "content") else res)[0].text)

    try:
        async with asyncio.timeout(6):
            assert (await call("patch_claim"))["stage"] == "running"
            assert (await call("patch_claim"))["error"]
            assert (await call("widget_patch", widget_id="b", patch={"title": "bad"}))["error"]
            assert (await call("patch_progress", message="mapping"))["stage"] == "running"
            assert (await call("patch_ask_user", question="which?", options=["x", "y"]))["stage"] == "waiting"
            while not job.pending_prompt:
                await asyncio.sleep(0.02)
            mgr.submit_user_answer("canvas", prompt_id=job.pending_prompt.prompt_id, answer={"selected": "x"})
            while (await call("patch_get_answer"))["stage"] == "waiting":
                await asyncio.sleep(0.05)
            assert (await call("patch_get_answer"))["answer"]["selected"] == "x"
            for name in ["one", "two"]:
                res = await call("widget_patch", widget_id="a", patch={"title": name})
                assert res["group_id"] == tid, res
            assert (await call("patch_finish", summary="finished"))["stage"] == "done"
            await job.task
            assert job.status == "done" and not StateManager(p).get_patch_lock()
            pm.patch_widget(widget_id="b", patch={"title": "other"})
            changes.replay(pm, group=tid)
            assert changes.get_widget(pm, "a")["widget"]["title"] == "a"
            assert changes.get_widget(pm, "b")["widget"]["title"] == "other"
            changes.replay(pm, redo=True)
            assert changes.get_widget(pm, "a")["widget"]["title"] == "two"
    finally:
        if not job.task.done():
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)


@pytest.mark.asyncio
async def test_failure_keeps_successful_steps(board):
    ws, p, pm, c = board

    async def fake(*args, **kwargs):
        pm.patch_widget(widget_id="a", patch={"title": "one"})
        pm.patch_widget(widget_id="a", patch={"title": "two"})
        raise RuntimeError("step three failed")
        yield {}

    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="go", target_widget_id="a", runner_fn=fake)
    await job.task
    assert job.partial and job.status == "error" and not StateManager(p).get_patch_lock()
    assert changes.get_widget(pm, "a")["widget"]["title"] == "two"
    changes.replay(pm)
    assert changes.get_widget(pm, "a")["widget"]["title"] == "a"


def test_sparse_legacy_patch_preserves_all_query_fields(board, monkeypatch):
    _, p, pm, c = board
    spec = pm._load_page()
    widget = spec["widgets"][0]
    widget["query"] = {
        "view": "v",
        "sql_query": "SELECT * FROM v",
        "filter_defaults": {"region": "全部"},
        "extension": {"old": 1},
    }
    widget["columns"] = [{"field": "region", "label": "区域", "extension": True}]
    p.page_path.write_text(json.dumps(spec))

    def unexpected(*a, **kw):
        raise AssertionError("display edit queried data")

    monkeypatch.setattr(PageManager, "query_widget_data", unexpected)
    url = base + "/widgets/a"
    rev = c.get(url).json()["revision"]
    cursor = changes.cursor(p)
    r = c.patch(url, json={"revision": rev, "patch": {"title": "new"}})
    assert r.is_success and r.json()["widget"] == {**widget, "title": "new"}
    assert changes.feed(p, cursor)["events"][0]["refresh"] == "display"
    assert c.get(base + "/changes/check").json()["revisions"]["a"] == r.json()["revision"]
    assert c.patch(url, json={"revision": r.json()["revision"], "patch": {"fold_group": "bad"}}).status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize("immediate", [True, False])
async def test_cancel_releases_lock_without_next_step(board, immediate):
    ws, p, pm, c = board
    ran = []

    async def wait_for_decision(*args, **kwargs):
        ran.append("started")
        await kwargs["on_user_prompt"]("grill_question", {"question": "go?"})
        ran.append("continued")
        yield {"type": "done"}

    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="go", target_widget_id="a", runner_fn=wait_for_decision)
    if not immediate:
        await asyncio.sleep(0)
        assert job.pending_prompt
    assert mgr.cancel_job("canvas")["ok"]
    await asyncio.wait_for(job.task, timeout=2)
    assert ran == ([] if immediate else ["started"])
    assert job.status == "cancelled" and not StateManager(p).get_patch_lock()
    assert job.events[-1]["type"] == "cancelled"


def test_validation_result_reused_and_export_matches_selection(board):
    from bi_harness.data.duckdb_conn import open_project_db

    ws, p, pm, c = board
    with open_project_db(p) as con:
        con.execute("CREATE TABLE sales(region VARCHAR,total INT); INSERT INTO sales VALUES ('east',1),('west',2)")
    pm.set_global_filters([{"type": "select", "id": "region", "label": "区域", "default": "east"}])
    filters = {"region": "west"}
    url = base + "/widgets/a"
    rev = c.get(url).json()["revision"]
    r = c.patch(url, json={"revision": rev, "patch": {"query": {"view": "sales"}}, "active_global_filters": filters})
    assert r.json()["result"]["rows"] == [{"region": "west", "total": 2}]
    assert (
        c.post(base + "/query_all", json={"active_global_filters": filters}).json()["results"]["a"]
        == r.json()["result"]
    )
    r = c.post(base + "/export", json={"mode": "snapshot", "active_global_filters": filters})
    assert r.is_success, r.text
    text = Path(r.json()["output_path"]).read_text()
    assert '"default_filters": {"region": "west"}' in text and '"region": "west", "total": 2' in text
    assert "studio-frame" not in text and "cdx-composer-input" not in text


def test_board_creation_respects_phase_and_cannot_reset(board):
    ws, _, _, c = board
    p = ws.init_project("new")
    url = "/api/projects/new/canvas/create"
    assert c.post(url).status_code == 409
    assert not p.page_path.exists()
    StateManager(p).approve_gate(skipped=True)
    assert c.post(url).json()["page"]["widgets"] == []
    assert c.post(url).status_code == 409


@pytest.mark.asyncio
async def test_mcp_stdio_handoff_between_processes(board):
    import sys
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    ws, p, pm, _ = board
    manager = AgentJobManager()
    job = manager.start_job(ws, p, message="edit", target_widget_id="a", external=True)
    args = {"ticket_id": job.job_id, "project_id": p.project_id}
    conf = StdioServerParameters(
        command=sys.executable,
        args=["-m", "bi_harness.cli.main", "mcp"],
        env={
            "BIH_WORKSPACE": str(ws.root),
            "BIH_HOME": str(ws.root / "home"),
            "HOME": str(ws.root),
            "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
        },
    )
    try:
        async with asyncio.timeout(15):
            async with stdio_client(conf) as (rd, wr), ClientSession(rd, wr) as client:
                await client.initialize()

                async def call(name, **extra):
                    res = await client.call_tool(name, arguments={**args, **extra})
                    return json.loads(res.content[0].text)

                assert (await call("patch_claim"))["stage"] == "running"
                assert (await call("widget_patch", widget_id="a", patch={"title": "stdio"}))["group_id"] == job.job_id
                assert (await call("patch_finish", summary="done"))["stage"] == "done"
            await job.task
        assert job.status == "done" and changes.get_widget(pm, "a")["widget"]["title"] == "stdio"
        changes.replay(pm)
        assert changes.get_widget(pm, "a")["widget"]["title"] == "a"
    finally:
        if not job.task.done():
            manager.cancel_job(p.project_id)
            await job.task


def test_page_info_reorder_and_module_history(board):
    ws, p, pm, c = board
    cursor = changes.cursor(p)
    body = {
        "title": "Hello",
        "subtitle": "",
        "org_badge": "",
        "data_range": "",
        "caliber_note": "",
        "metadata_revision": changes.metadata_revision(pm._load_page()),
    }
    assert c.patch(base + "/canvas/info", json=body).is_success
    assert c.patch(base + "/canvas/info", json=body).status_code == 409
    assert changes.feed(p, cursor)["events"][0]["kind"] == "display"
    changes.replay(pm)
    assert pm._load_page()["title"] != "Hello"
    changes.replay(pm, redo=True)
    assert pm._load_page()["title"] == "Hello"
    pm.reorder_widgets(order=["b", "c", "a"])
    changes.replay(pm)
    assert list(changes.index(pm._load_page())) == ["a", "b", "c"]
    items = [{"id": k, "type": "data_table", "title": k} for k in ("n1", "n2")]
    pm.insert_widgets(items)
    changes.replay(pm)
    assert list(changes.index(pm._load_page())) == ["a", "b", "c"]
    changes.replay(pm, redo=True)
    assert list(changes.index(pm._load_page())) == ["a", "b", "c", "n1", "n2"]
    with pytest.raises(HarnessError):
        pm.insert_widgets(items)
