"""A missing decision is never a user rejection or an implicit grant."""

import json

import pytest

from bi_harness.agent import runner
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER as broker
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.page import documents


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,args",
    [
        ("sql_run", {"sql": "SELECT 42"}),
        ("skill_install", {"source": "incoming"}),
        ("preview_click", {"widget_id": "card"}),
    ],
)
async def test_timed_out_approval_halts_batch_before_retry(isolated_workspace, monkeypatch, name, args):
    ws = isolated_workspace
    project = ws.init_project("approval-timeout")
    document_id = documents.create_draft(ws, project, "Test", [])["document_id"]
    project = documents.document(project, document_id)
    calls = []
    discarded = []
    original = broker.wait_for_decision

    async def expire(item):
        assert not broker.resolve(item.approval_id, decision="timeout")["ok"]
        return await original(item, timeout_sec=0)

    async def model(*_):
        calls.append("model")
        assert len(calls) == 1, "approval timeout retried"
        tools = [
            {"id": str(i), "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
            for i in range(2)
        ]
        yield {"kind": "step_complete", "tool_calls": tools}

    async def execute(*_):
        calls.append("executed")
        return {"status": "ok"}

    def preview(*_):
        return {"name": "gap", "overwrite": False, "scope": "user", "token": "test"}

    monkeypatch.setattr(broker, "wait_for_decision", expire)
    monkeypatch.setattr(runner, "_stream_openai_step", model)
    monkeypatch.setattr(runner, "_execute_tool_async", execute)
    monkeypatch.setattr(runner.registry, "preview", preview)
    monkeypatch.setattr(runner.registry, "install", lambda *_: calls.append("installed"))
    monkeypatch.setattr(runner.registry, "discard", discarded.append)
    manager = AgentJobManager()
    job = manager.start_job(
        ws,
        project,
        session_id="timeout",
        message="test",
        permission_mode="strict",
        llm_config={"api_key": "test-only", "base_url": "http://mock.test/v1", "model": "mock"},
    )
    await job.task
    assert calls == ["model"]
    assert discarded == (["test"] if name == "skill_install" else [])
    [request] = [e["approval"] for e in job.events if e["type"] == "approval_required"]
    assert not broker.resolve(request["approval_id"], decision="allow_once")["ok"]
    assert not broker.list_pending(project.project_id, session_id="timeout")
    assert [e["decision"] for e in job.events if e["type"] == "approval_resolved"] == ["timeout"]
    assert [e["ok"] for e in job.events if e["type"] == "tool_result"] == [False]
    assert all(e["type"] != "preview_request" for e in job.events)
    final = Journal(project, "timeout").view()["messages"][-1]
    assert job.status == "error" and "审批超时" in final["content"]
    assert "拒绝" not in json.dumps(final, ensure_ascii=False)
    [step] = final["tool_calls"]
    assert step["decision"] == "timeout" and step["error"]
