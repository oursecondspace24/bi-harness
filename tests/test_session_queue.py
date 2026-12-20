"""Regression tests for append-only session dispatch and orchestration. No live model calls."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from bi_harness.agent import runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal, current_permission, current_session
from bi_harness.core.errors import NotFoundError
from bi_harness.core.storage import RevisionConflict
from bi_harness.page import documents
from bi_harness.page.manager import PageManager


@pytest.fixture
def recorded_turns(monkeypatch):
    messages = []

    async def run(*args, user_message, **kw):
        messages.append(user_message)
        yield {"type": "done", "assistant_message": "ok"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    return messages


async def _drain(mgr, project, sid="s"):
    async with asyncio.timeout(3):
        while True:
            latest = mgr.get_job(project.project_id, sid)
            await latest.task
            if latest is mgr.get_job(project.project_id, sid):
                return latest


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
async def test_steering_uses_job_document_after_session_changes_board(isolated_workspace, monkeypatch):
    import httpx

    from bi_harness.server import app, harness

    ws = isolated_workspace
    p = ws.init_project("steer-boards")
    a, b = [documents.create_draft(ws, p, title, [])["document_id"] for title in ("A", "B")]
    mgr = AgentJobManager()
    monkeypatch.setattr(harness, "jobs", mgr)
    journal = Journal(p, "s")
    journal.update({"document_id": a})
    release = asyncio.Event()
    received = []

    async def run(*args, on_steering, **kwargs):
        await release.wait()
        received.extend(await on_steering())
        yield {"type": "done", "assistant_message": "finished"}

    job = mgr.start_job(ws, p, session_id="s", message="first", runner_fn=run)
    journal.update({"document_id": b})
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app.create_app(ws)), base_url="http://studio.test"
        ) as api:
            url = f"/api/projects/{p.project_id}/sessions/s/steer"
            for doc in (b, ""):
                res = await api.post(url, json={"message": "wrong board", "document_id": doc})
                assert res.status_code == 409
            assert not job.pending_steering
            assert (await api.post(url, json={"message": "implicit"})).is_success
            assert (await api.post(url, json={"message": "explicit", "document_id": a})).is_success
    finally:
        release.set()
        await asyncio.wait_for(job.task, timeout=3)
    assert received == ["implicit", "explicit"]
    view = journal.view()
    assert view["meta"]["document_id"] == b
    assert [(m["content"], m["document_id"]) for m in view["messages"] if m["role"] == "user"] == [
        ("first", a), ("implicit", a), ("explicit", a)
    ]


@pytest.mark.asyncio
async def test_steer_after_final_empty_drain_is_rejected_and_not_lost(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("late-steer")
    mgr = AgentJobManager()
    final_empty_drained = asyncio.Event()
    finish = asyncio.Event()

    async def run(*args, on_steering, **kwargs):
        assert await on_steering(final=True) == []
        final_empty_drained.set()
        await finish.wait()
        yield {"type": "done", "status": "ok", "assistant_message": "finished"}

    job = mgr.start_job(ws, p, session_id="s", message="first", runner_fn=run)
    await asyncio.wait_for(final_empty_drained.wait(), timeout=3)
    with pytest.raises(RevisionConflict, match="当前任务已结束"):
        mgr.steer(ws, p, "s", "instruction after final response")
    finish.set()
    await asyncio.wait_for(job.task, timeout=3)

    assert job.status == "done"
    assert not job.pending_steering
    assert not any(event["type"] == "steering_received" for event in job.events)
    assert all(
        event["data"].get("content") != "instruction after final response"
        for event in Journal(p, "s").events()
        if event["type"] == "message"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("resolution", ["answer", "cancel"])
async def test_interactive_prompt_waits_without_fixed_timeout(isolated_workspace, monkeypatch, resolution):
    from bi_harness.agent import job_manager as job_manager_module

    def reject_timeout(*args, **kwargs):
        raise AssertionError("interactive prompts must not have a fixed timeout")

    monkeypatch.setattr(job_manager_module.asyncio, "wait_for", reject_timeout)
    ws = isolated_workspace
    p = ws.init_project("prompt-waits")
    mgr = AgentJobManager()

    async def run(*args, on_user_prompt, **kwargs):
        answer = await on_user_prompt("grill_question", {"question": "继续吗？", "options": ["继续"]})
        yield {"type": "done", "status": "ok", "assistant_message": str(answer)}

    job = mgr.start_job(ws, p, session_id="s", message="begin", runner_fn=run)
    for _ in range(100):
        if job.pending_prompt:
            break
        await asyncio.sleep(0.001)
    assert job.status == "waiting_user"
    prompt_id = job.pending_prompt.prompt_id

    await asyncio.sleep(0.02)
    assert not job.task.done()
    if resolution == "answer":
        assert mgr.submit_user_answer(
            p.project_id,
            session_id="s",
            prompt_id=prompt_id,
            answer={"selected": "继续"},
        )["ok"]
        await job.task
        assert job.status == "done"
    else:
        assert mgr.cancel_job(p.project_id, session_id="s", job_id=job.job_id)["ok"]
        await job.task
        assert job.status == "cancelled"
    assert job.pending_prompt is None


@pytest.mark.asyncio
async def test_send_queued_now_promotes_next_after_active_turn(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("priority-send")
    mgr = AgentJobManager()
    messages = []
    started = {name: asyncio.Event() for name in ("first", "later", "priority")}
    release = {name: asyncio.Event() for name in ("first", "later", "priority")}

    async def run(workspace, project, *, user_message, **kwargs):
        messages.append(user_message)
        started[user_message].set()
        await release[user_message].wait()
        yield {"type": "done", "assistant_message": f"finished {user_message}"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    first = mgr.start_job(ws, p, session_id="s", message="first")
    await asyncio.wait_for(started["first"].wait(), timeout=3)
    later = mgr.enqueue(ws, p, "s", "later")
    priority = mgr.enqueue(ws, p, "s", "priority")

    response = mgr.send_queued_now(ws, p, "s", priority["id"])
    assert response["queued"] is True
    assert [q["id"] for q in Journal(p, "s").view()["queued"]] == [priority["id"], later["id"]]

    release["first"].set()
    await asyncio.wait_for(first.task, timeout=3)
    await asyncio.wait_for(started["priority"].wait(), timeout=3)
    assert messages == ["first", "priority"]
    release["priority"].set()
    priority_job = mgr.get_job(p.project_id, "s")
    await asyncio.wait_for(priority_job.task, timeout=3)
    await asyncio.wait_for(started["later"].wait(), timeout=3)
    release["later"].set()
    later_job = mgr.get_job(p.project_id, "s")
    await asyncio.wait_for(later_job.task, timeout=3)
    assert messages == ["first", "priority", "later"]
    assert not Journal(p, "s").view()["queued"]


@pytest.mark.asyncio
async def test_send_queued_now_dispatches_paused_item_when_session_is_idle(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("idle-priority")
    mgr = AgentJobManager()
    started = asyncio.Event()

    async def run(workspace, project, *, user_message, **kwargs):
        assert user_message == "paused message"
        assert kwargs["active_global_filters"] == {"region": "华东"}
        started.set()
        yield {"type": "done", "assistant_message": "sent"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    journal = Journal(p, "s")
    record = {
        "id": "q-paused",
        "active_global_filters": {"region": "华东"},
        "message": "paused message",
        "permission": "strict",
        "document_id": "",
        "target_widget_id": None,
        "revision": None,
        "subtree_revision": None,
        "file_refs": [],
        "options": {"planner": "", "effort": "default"},
    }
    journal.append("queued", record, record["id"])
    journal.append("queue_paused", {"ids": [record["id"]]}, record["id"])

    response = mgr.send_queued_now(ws, p, "s", record["id"])
    assert response["queued"] is False
    assert response["job"]["job_id"] == record["id"]
    assert not journal.view()["queued"]
    await asyncio.wait_for(started.wait(), timeout=3)
    job = mgr.get_job(p.project_id, "s")
    await asyncio.wait_for(job.task, timeout=3)
    assert job.status == "done"


@pytest.mark.asyncio
@pytest.mark.parametrize("busy", [False, True])
async def test_direct_send_skips_unrelated_history(isolated_workspace, recorded_turns, busy):
    ws = isolated_workspace
    p = ws.init_project("cold-queue")
    mgr = AgentJobManager()
    journal = Journal(p, "s")
    # After restarting there can be unpaused journal entries but no live queue.
    for qid in ("history", "missing", "selected"):
        record = {
            "id": qid,
            "message": qid,
            "permission": "strict",
            "document_id": "a" * 32 if qid == "missing" else "",
            "target_widget_id": None,
            "revision": None,
            "file_refs": [],
            "options": {"planner": "", "effort": "default"},
        }
        journal.append("queued", record, qid)
    if busy:
        mgr.start_job(ws, p, session_id="s", message="active")
        mgr.enqueue(ws, p, "s", "tail")
    assert mgr.send_queued_now(ws, p, "s", "selected")["queued"] is busy
    before = journal.view()["queued"]
    with pytest.raises(NotFoundError):
        mgr.send_queued_now(ws, p, "s", "missing")
    assert journal.view()["queued"] == before
    await _drain(mgr, p)
    assert recorded_turns == (["active", "selected", "tail"] if busy else ["selected"])
    assert [q["id"] for q in journal.view()["queued"]] == ["history", "missing"]
    assert mgr.withdraw(p, "s", "missing")["message"] == "missing"


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", [False, True])
async def test_multiple_paused_direct_sends_are_kept_until_dispatch_or_stop(isolated_workspace, recorded_turns, stop):
    ws = isolated_workspace
    p = ws.init_project("multi-direct")
    mgr = AgentJobManager()
    journal = Journal(p, "s")
    previous = mgr.start_job(ws, p, session_id="s", message="previous")
    a, b, untouched = [mgr.enqueue(ws, p, "s", msg) for msg in ("a", "b", "untouched")]
    assert mgr.cancel_job(p.project_id, "s")["ok"]
    await previous.task
    mgr.start_job(ws, p, session_id="s", message="active")
    mgr.enqueue(ws, p, "s", "tail")
    for entry in (a, b, b):
        assert mgr.send_queued_now(ws, p, "s", entry["id"])["queued"]
    assert [q["message"] for q in journal.view()["queued"]] == ["b", "a", "untouched", "tail"]
    if stop:
        assert mgr.cancel_job(p.project_id, "s")["ok"]
        with pytest.raises(RevisionConflict):
            mgr.send_queued_now(ws, p, "s", untouched["id"])
    await _drain(mgr, p)
    if stop:
        mgr.start_job(ws, p, session_id="s", message="independent")
        await _drain(mgr, p)
        assert recorded_turns == ["independent"]
        assert [q["message"] for q in journal.view()["queued"]] == ["b", "a", "untouched", "tail"]
        assert mgr.withdraw(p, "s", b["id"])["paused"]
    else:
        assert recorded_turns == ["active", "b", "a", "tail"]
        assert journal.view()["queued"] == [{**untouched, "paused": True}]


@pytest.mark.asyncio
async def test_failed_direct_send_keeps_stale_card_and_tail_paused(isolated_workspace, recorded_turns):
    ws = isolated_workspace
    p = ws.init_project("stale-direct")
    pm = PageManager(ws, p)
    pm.init_page(template="explore", theme="exec_brief")
    pm.insert_widgets([{"id": "card", "title": "Original", "type": "text"}])
    mgr = AgentJobManager()
    journal = Journal(p, "s")
    mgr.start_job(ws, p, session_id="s", message="first")
    tail = mgr.enqueue(ws, p, "s", "tail")
    stale = mgr.enqueue(ws, p, "s", "stale", target_widget_id="card")
    assert mgr.send_queued_now(ws, p, "s", stale["id"])["queued"]
    pm.patch_widget(widget_id="card", patch={"title": "New revision"})
    await _drain(mgr, p)
    with pytest.raises(RevisionConflict):
        mgr.send_queued_now(ws, p, "s", stale["id"])
    mgr.start_job(ws, p, session_id="s", message="independent")
    await _drain(mgr, p)
    assert recorded_turns == ["first", "independent"]
    assert journal.view()["queued"] == [{**q, "paused": True} for q in (stale, tail)]
    assert mgr.withdraw(p, "s", stale["id"])["revision"] == stale["revision"]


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
    latest = await _drain(mgr, p)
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
async def test_legacy_swarm_command_runs_as_one_normal_agent_turn(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("legacy")
    journal = Journal(p)
    journal.update(
        {
            "planner": "claude::legacy-model",
            "orchestrate": True,
            "executor": "manual::other",
            "worker": "manual::other",
            "executor_effort": "high",
            "worker_effort": "low",
        }
    )
    assert journal.view()["meta"]["planner"] == "manual::legacy-model"
    assert not any(k in journal.view()["meta"] for k in ("orchestrate", "executor", "worker"))
    calls = []

    async def run(*args, **kw):
        calls.append((kw["user_message"], kw["command_mode"]))
        yield {"type": "done", "status": "ok", "assistant_message": "one turn"}

    job = AgentJobManager().start_job(ws, p, message="/swarm check", runner_fn=run)
    await job.task
    assert job.status == "done"
    assert calls == [("/swarm check", "normal")]
    assert not any(ev["type"] in ("swarm_plan", "worker") for ev in job.events)
