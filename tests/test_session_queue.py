"""Regression tests for append-only session dispatch and orchestration. No live model calls."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from bi_harness.agent import runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.llm_config import save_llm_settings
from bi_harness.agent.sessions import Journal, current_permission, current_session
from bi_harness.core.storage import RevisionConflict
from bi_harness.page import documents


def test_queue_has_one_durable_transition(isolated_workspace):
    p = isolated_workspace.init_project("race")
    j = Journal(p)
    j.append("queued", {"id": "q", "message": "next"}, "q")
    before = j.path.read_bytes()
    start = Barrier(2)

    def consume(start_job):
        request = {"role": "user", "content": "next"} if start_job else None
        start.wait(timeout=3)
        try:
            Journal(p).consume_queued("q", request)
            return True
        except RevisionConflict:
            return False

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sum(pool.map(consume, [True, False])) == 1
    assert j.path.read_bytes().startswith(before)
    assert [e["seq"] for e in j.events()] == [1, 2]
    assert not j.view()["queued"]
    # Deleting the disposable index cannot resurrect a consumed request.
    (j.root / "index.sqlite3").unlink()
    with pytest.raises(RevisionConflict):
        Journal(p).consume_queued("q")
    j.update({"pinned": True})
    assert [e["seq"] for e in j.events()] == [1, 2, 3]


@pytest.mark.asyncio
async def test_queue_fifo_scope_and_external_withdrawal(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("fifo")
    doc = documents.document(p, documents.create_draft(ws, p, "b", [])["document_id"])
    mgr = AgentJobManager()
    runs = []

    async def run(workspace, project, *, user_message, history, **kw):
        assert project.document_id == workspace.get_project(p.project_id).document_id
        runs.append((user_message, project.document_id, current_session.get(), current_permission.get(), len(history)))
        yield {"type": "done", "assistant_message": "ok"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    first = mgr.start_job(ws, p, session_id="s", message="first")
    withdrawn = mgr.enqueue(ws, p, "s", "do not run")
    # Another reader can withdraw even if this scheduler still has the queued item in memory.
    assert AgentJobManager().withdraw(p, "s", withdrawn["id"]) == withdrawn
    second = mgr.enqueue(ws, doc, "s", "second", "auto_write")
    third = mgr.enqueue(ws, p, "s", "third")
    await first.task
    async with asyncio.timeout(3):
        while True:
            latest = mgr.get_job("fifo", "s")
            await latest.task
            if latest is mgr.get_job("fifo", "s"):
                break
    assert latest.job_id == third["id"] and latest.status == "done"
    assert runs == [
        ("first", "", "s", "strict", 0),
        ("second", doc.document_id, "s", "auto_write", 2),
        ("third", "", "s", "strict", 4),
    ]
    with pytest.raises(RevisionConflict):
        mgr.withdraw(p, "s", second["id"])
    assert not Journal(p, "s").view()["queued"]


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["stop", "error", "truncated", "missing_board"])
async def test_pause_does_not_restart_or_leak_into_context(isolated_workspace, reason):
    ws = isolated_workspace
    p = ws.init_project("pause")
    mgr = AgentJobManager()
    journal = Journal(p)

    async def run(*args, **kw):
        if reason == "stop":
            await asyncio.Event().wait()
        elif reason == "error":
            raise RuntimeError("simulated")
        elif reason == "truncated":
            yield {"type": "assistant_delta", "delta": "partial"}
        else:
            yield {"type": "done", "assistant_message": "done"}

    job = mgr.start_job(ws, p, message="first", runner_fn=run)
    target = p
    if reason == "missing_board":
        target = documents.document(p, documents.create_draft(ws, p, "draft", [])["document_id"])
    q = mgr.enqueue(ws, target, "default", "wait")
    if reason == "missing_board":
        (target.document_dir / "local.json").unlink()
    if reason == "stop":
        await asyncio.sleep(0)
        assert mgr.cancel_job("pause", job_id=job.job_id)["ok"]
        with pytest.raises(RevisionConflict):
            mgr.enqueue(ws, p, "default", "late")
    await asyncio.wait_for(job.task, timeout=3)
    assert job.status == {"stop": "cancelled", "missing_board": "done"}.get(reason, "error")
    assert journal.view()["queued"] == [{**q, "paused": True}]
    assert not journal.view()["unfinished"]

    async def independent(*args, **kw):
        assert all(m["content"] != "wait" for m in kw["history"])
        yield {"type": "done", "assistant_message": "ok"}

    later = mgr.start_job(ws, p, message="independent", runner_fn=independent)
    await later.task
    assert later.status == "done" and later is mgr.get_job("pause")
    assert AgentJobManager().withdraw(p, "default", q["id"])["message"] == "wait"
    assert not journal.view()["queued"]


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["corrected", "rejected", "interrupted"])
async def test_orchestration_does_not_replay_successful_write(isolated_workspace, monkeypatch, outcome):
    ws = isolated_workspace
    p = ws.init_project("retry")
    save_llm_settings(ws, {"mode": "manual", "model": "sample", "base_url": "http://localhost", "api_key": "test-only"})
    Journal(p).update({"orchestrate": True, "planner": "manual::sample"})
    calls = []

    async def run(*args, **kw):
        if runner.worker_mode.get():
            yield {"type": "done", "status": "ok", "assistant_message": "plan"}
            return
        calls.append(kw["user_message"])
        error = {"tool": "mock", "error": True}
        ok = {"tool": "mock", "error": False}
        trace = (
            [error, ok]
            if outcome == "corrected"
            else [ok, {**error, "result_preview": "USER_REJECTED"}]
            if outcome == "rejected"
            else [ok]
        )
        yield {
            "type": "done",
            "status": "error" if outcome == "interrupted" else "ok",
            "tool_calls": trace,
            "assistant_message": "end",
        }

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    job = AgentJobManager().start_job(ws, p, message="execute")
    await job.task
    assert len(calls) == 1
    assert job.status == ("done" if outcome == "corrected" else "error")


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["cancelled", "failed"])
async def test_no_parent_publish_if_no_worker_completed(isolated_workspace, monkeypatch, outcome):
    ws = isolated_workspace
    p = ws.init_project("swarmcancel")
    save_llm_settings(ws, {"mode": "manual", "model": "sample", "base_url": "http://localhost", "api_key": "test-only"})
    mgr = AgentJobManager()
    started = asyncio.Event()

    async def run(*args, **kw):
        if not runner.worker_mode.get():
            pytest.fail("cancelled proposal was sent to publishing stage")
        if "JSON 数组" in kw["user_message"]:
            yield {"type": "done", "status": "ok", "assistant_message": '[{"task":"only","model":"manual::sample"}]'}
        else:
            started.set()
            if outcome == "failed":
                raise RuntimeError("worker failed")
            await asyncio.Event().wait()

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    job = mgr.start_job(ws, p, message="/swarm check")
    async with asyncio.timeout(3):
        while not job.pending_prompt:
            await asyncio.sleep(0)
        mgr.submit_user_answer("swarmcancel", answer={"approved": True})
        await started.wait()
        if outcome == "cancelled":
            job.workers["0"].cancel()
        else:
            while not job.pending_prompt:
                await asyncio.sleep(0)
            assert job.pending_prompt.kind == "plan_approval"
            mgr.submit_user_answer("swarmcancel", answer={"approved": False})
        await job.task
    assert job.status == ("cancelled" if outcome == "cancelled" else "error")
    assert not job.workers
