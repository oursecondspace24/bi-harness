"""Command receipts shown before execution, after completion and on recovery."""

import asyncio
import json

import pytest

from bi_harness.agent import runner
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.agent.tool_history import recovery_fields, tool_history


@pytest.mark.asyncio
async def test_sql_python_skill_live_approval_and_reopened_session(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    project = ws.init_project("commands")
    query = "SELECT " + " " * 2000 + "'sample-value' AS result"
    code = 'api_key = "synthetic-value"\nprint(42)'
    calls = [
        ("skill_load", {"skill_name": "gap"}),
        ("sql_run", {"sql": query}),
        ("py_run_file", {"code": code, "path": "ignored.py"}),
        ("sql_run", {"sql": "SELECT missing_column"}),
    ]

    async def step(client, url, headers, payload):
        initial = payload["messages"][-1]["role"] == "user"
        tools = [
            {
                "id": f"t{i}",
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }
            for i, (name, args) in enumerate(calls)
        ]
        yield {"kind": "step_complete", "tool_calls": tools if initial else []}

    original = runner._execute_tool_async

    async def execute(ws, p, name, args):
        if name == "skill_load":
            return {"skill_md": "private instructions"}
        if name == "py_run_file":
            assert args["code"] == code
            return {
                "status": "error",
                "returncode": 2,
                "stdout": "42",
                "stderr": "token=synthetic-key",
                "elapsed_ms": 12,
            }
        return await original(ws, p, name, args)

    monkeypatch.setattr(runner, "_stream_openai_step", step)
    monkeypatch.setattr(runner, "_execute_tool_async", execute)
    manager = AgentJobManager()
    job = manager.start_job(
        ws,
        project,
        session_id="chat",
        message="test",
        permission_mode="strict",
        llm_config={
            "api_key": "test-only",
            "base_url": "http://mock.test/v1",
            "model": "mock",
        },
    )
    approvals = []
    async with asyncio.timeout(10):
        async for event in manager.subscribe(project.project_id, session_id="chat"):
            if event["type"] == "approval_required":
                approval = event["approval"]
                approvals.append(approval["diff_preview"])
                assert GLOBAL_APPROVAL_BROKER.resolve(approval["approval_id"], decision="allow_once")["ok"]
            else:
                assert "synthetic-" not in json.dumps(event)
        await job.task
    assert query in approvals and code in approvals
    starts = [e for e in job.events if e["type"] == "tool_start"]
    results = [e for e in job.events if e["type"] == "tool_result"]
    assert [e["command"] for e in starts] == [
        "gap",
        query,
        "api_key = •••\nprint(42)",
        "SELECT missing_column",
    ]
    assert results[1]["ok"] and results[1]["tables"][0]["rows"] == [{"result": "sample-value"}]
    calls = Journal(project, "chat").view()["messages"][-1]["tool_calls"]
    assert calls == job.events[-1]["tool_calls"]
    assert [t["command"] for t in calls] == [e["command"] for e in starts]
    assert calls[1]["row_count"] == 1 and calls[1]["elapsed_ms"] >= 0 and not calls[1]["error"]
    assert calls[2]["exit_code"] == 2 and calls[2]["output"] == "42\ntoken=•••" and calls[2]["error"]
    assert calls[3]["error"] and "missing_column" in calls[3]["message"]
    journal = Journal(project, "chat").path.read_text(encoding="utf8")
    for omitted in ("synthetic-", "private instructions", "ignored.py", '"rows":'):
        assert omitted not in journal


def test_legacy_preview_and_crash_recovery_keep_only_selected_fields():
    start = {"type": "tool_start", "tool": "py_run_file"}
    start.update(recovery_fields({**start, "args_preview": '{"path": "summary.py", "other": "private"}'}))
    [step] = tool_history([start], [], "interrupted")
    assert step["command"] == "summary.py" and step["interrupted"]
    [legacy] = tool_history(
        [],
        [{"tool": "sql_run", "args": {"sql": "SELECT 1", "other": "private"}}],
        "done",
    )
    assert legacy == {"tool": "sql_run", "command": "SELECT 1"}
    assert recovery_fields({"type": "tool_start", "tool": "sql_run", "args_preview": '{"sql": "SELECT'}) == {
        "command": ""
    }
