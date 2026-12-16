"""Synthetic model calls exercising live events, decisions and durable chat history."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import runner
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.agent.job_manager import AgentJob, AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.agent.tool_history import display_text, terminal_result
from bi_harness.server.app import create_app


def start(ws, monkeypatch, *specs, permission="strict", message="test"):
    p = ws.init_project("trace")
    mgr = AgentJobManager()
    calls = [
        {"id": f"call{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
        for i, (name, args) in enumerate(specs)
    ]

    async def step(client, url, headers, payload):
        if payload["messages"][-1]["role"] == "user":
            yield {"kind": "step_complete", "tool_calls": calls}
        else:
            yield {"kind": "text_delta", "delta": "done"}
            yield {"kind": "step_complete", "tool_calls": []}

    monkeypatch.setattr(runner, "_stream_openai_step", step)
    job = mgr.start_job(
        ws,
        p,
        session_id="chat",
        message=message,
        permission_mode=permission,
        llm_config={"api_key": "test-only", "base_url": "http://mock.test/v1", "model": "mock"},
    )
    return p, mgr, job


def history(ws, p, job):
    latest = Journal(p, "chat").view()["messages"][-1]
    assert latest["role"] == "assistant" and latest["job_id"] == job.job_id
    assert latest["tool_calls"] == job.events[-1]["tool_calls"]
    recovered = TestClient(create_app(ws)).get(f"/api/projects/{p.project_id}/overview?session_id=chat")
    assert recovered.json()["chat_history"][-1] == latest
    return latest["tool_calls"]


@pytest.mark.asyncio
async def test_commands_and_approval_decisions_on_replay(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    commands = ["echo sales", "exit 7", "echo should-not-run"]
    p, mgr, job = start(ws, monkeypatch, *(("terminal_run", {"command": cmd}) for cmd in commands))
    answers = iter(["allow_once", "allow_once", "reject"])
    async with asyncio.timeout(10):
        async for ev in mgr.subscribe(p.project_id, session_id="chat"):
            if ev["type"] == "approval_required":
                decision = next(answers)
                approval = ev["approval"]
                assert approval["diff_preview"] == approval["args"]["command"]
                feedback = "请仅分析已有数据" if decision == "reject" else ""
                assert GLOBAL_APPROVAL_BROKER.resolve(approval["approval_id"], decision=decision, feedback=feedback)[
                    "ok"
                ]
        await job.task
    assert job.status == "done"
    assert [ev["command"] for ev in job.events if ev["type"] == "tool_start"] == commands
    results = [ev for ev in job.events if ev["type"] == "tool_result"]
    assert [ev["ok"] for ev in results] == [True, False, False]
    assert [ev["exit_code"] for ev in results] == [0, 7, None]
    assert results[0]["output"].strip() == "sales" and not results[0]["truncated"]
    calls = history(ws, p, job)
    assert [c["command"] for c in calls] == commands
    assert [c["exit_code"] for c in calls] == [0, 7, None]
    assert [c["decision"] for c in calls] == ["allow_once", "allow_once", "reject"]
    assert [c["error"] for c in calls] == [False, True, True]
    assert calls[0]["output"].strip() == "sales"
    assert calls[2]["feedback"] == "请仅分析已有数据" and calls[2]["output"] == ""
    assert "拒绝" in calls[2]["message"]


@pytest.mark.asyncio
async def test_each_grill_reply_including_cancel_is_attached_to_its_question(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    questions = [
        {"question": "汇总周期？", "options": ["日", "周"], "context_note": "趋势统计"},
        {"question": "分析维度？", "options": ["地区", "商品"], "allow_multi": True},
        {"question": "是否继续？", "options": ["是", "否"]},
    ]
    answers = [
        {"selected": "周", "custom": "周一开始"},
        {"selected": ["地区", "商品"]},
        {"cancelled": True, "text": "取消本轮"},
    ]
    p, mgr, job = start(ws, monkeypatch, *(("ask_user_choice", q) for q in questions), message="/grill-me 销售分析")
    prompts = []
    async with asyncio.timeout(10):
        async for ev in mgr.subscribe(p.project_id, session_id="chat"):
            if ev["type"] == "grill_question":
                assert ev["question"] == questions[len(prompts)]["question"]
                answer = answers[len(prompts)]
                prompts.append(ev["prompt_id"])
                assert mgr.submit_user_answer(p.project_id, session_id="chat", prompt_id=prompts[-1], answer=answer)[
                    "ok"
                ]
        await job.task
    assert job.status == "cancelled"
    calls = history(ws, p, job)
    assert [c["prompt_id"] for c in calls] == prompts
    assert [c["question"] for c in calls] == [q["question"] for q in questions]
    assert [c["answer"] for c in calls] == answers
    assert [ev["prompt_id"] for ev in job.events if ev["type"] == "user_prompt_resolved"] == prompts
    assert calls[0]["context_note"] == "趋势统计" and calls[1]["allow_multi"]
    assert calls[1]["options"] == ["地区", "商品"]
    assert [c["error"] for c in calls] == [False, False, True] and calls[-1]["cancelled"]


@pytest.mark.asyncio
@pytest.mark.parametrize("answer_first", [True, False])
async def test_prompt_answer_and_stop_in_the_same_tick(isolated_workspace, monkeypatch, answer_first):
    ws = isolated_workspace
    p, mgr, job = start(ws, monkeypatch, ("ask_user_choice", {"question": "周期？", "options": ["日", "周"]}))
    log = Journal(p, "chat")
    answer = {"selected": "周"}

    def resolved():
        return [
            ev["data"]["answer"]
            for ev in log.events()
            if ev["type"] == "activity" and ev["data"].get("type") == "user_prompt_resolved"
        ]

    async with asyncio.timeout(10):
        async for event in mgr.subscribe(p.project_id, session_id="chat"):
            if event["type"] != "grill_question":
                continue
            params = {"session_id": "chat", "prompt_id": event["prompt_id"], "answer": answer}
            if answer_first:
                assert mgr.submit_user_answer(p.project_id, **params)["ok"]
                assert resolved() == [answer]
                assert not mgr.submit_user_answer(p.project_id, **params)["ok"]
            assert mgr.cancel_job(p.project_id, session_id="chat")["ok"]
            assert not mgr.submit_user_answer(p.project_id, **params)["ok"]
        await job.task
    assert job.status == "cancelled"
    [choice] = history(ws, p, job)
    assert resolved() == ([answer] if answer_first else [])
    assert choice.get("answer") == (answer if answer_first else None)
    assert choice["error"] is not answer_first


@pytest.mark.asyncio
async def test_saved_reasoning_masks_credentials_across_chunks_and_ignores_non_text(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("summary")
    mgr = AgentJobManager()

    async def stream(*args, **kwargs):
        for delta in ("检查 API_", None, "KEY=synthetic-", {"opaque": "hidden"}, "value 成功"):
            yield {"type": "reasoning_delta", "delta": delta}
        yield {"type": "reasoning_delta"}
        yield {"type": "done", "status": "ok", "assistant_message": "已检查"}

    job = mgr.start_job(ws, p, session_id="chat", message="test", runner_fn=stream)
    await job.task
    assert job.status == "done"
    log = Journal(p, "chat")
    assert log.view()["messages"][-1]["reasoning_summary"] == "检查 API_KEY=••• 成功"
    saved = log.path.read_text(encoding="utf8")
    assert "synthetic" not in saved and "hidden" not in saved


@pytest.mark.asyncio
@pytest.mark.parametrize("approved", [True, False])
async def test_plan_gate_saves_the_presented_plan_and_decision(isolated_workspace, monkeypatch, approved):
    plan = {
        "title": "核对预算",
        "summary": "比较月收入",
        "steps": ["汇总", "对比"],
        "affected_files": ["收入.bihx"],
        "verification_items": ["核对明细"],
    }
    answer = {"approved": approved, "note": "只看本年"}
    p, mgr, job = start(isolated_workspace, monkeypatch, ("emit_plan", plan), message="/plan 收入")
    async with asyncio.timeout(10):
        async for ev in mgr.subscribe(p.project_id, session_id="chat"):
            if ev["type"] == "plan_approval":
                assert mgr.submit_user_answer(
                    p.project_id, session_id="chat", prompt_id=ev["prompt_id"], answer=answer
                )["ok"]
        await job.task
    [call] = history(isolated_workspace, p, job)
    assert call["tool"] == "emit_plan" and call["plan"] == plan and call["answer"] == answer


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_abort_before_result_does_not_claim_success_or_lose_previous_tools(
    isolated_workspace, monkeypatch, cancel
):
    ws = isolated_workspace
    p, mgr, job = start(
        ws,
        monkeypatch,
        ("schema_list", {"not_persisted": "arbitrary-input"}),
        ("terminal_run", {"command": "echo planned"}),
        permission="strict" if cancel else "full",
    )

    async def fake_tool(_ws, _p, name, _args):
        if name == "terminal_run":
            raise RuntimeError("synthetic failure")
        return {"status": "ok", "extra": "arbitrary-output"}

    monkeypatch.setattr(runner, "_execute_tool_async", fake_tool)
    async with asyncio.timeout(10):
        async for ev in mgr.subscribe(p.project_id, session_id="chat"):
            if ev["type"] == "approval_required":
                assert mgr.cancel_job(p.project_id, session_id="chat", job_id=job.job_id)["ok"]
        await job.task
    assert job.status == ("cancelled" if cancel else "error")
    previous, stopped = history(ws, p, job)
    assert previous == {"tool": "schema_list", "error": False}
    assert stopped["command"] == "echo planned" and stopped["exit_code"] is None
    assert stopped["error"] and stopped["cancelled" if cancel else "interrupted"]
    assert "arbitrary-" not in Journal(p, "chat").path.read_text(encoding="utf8")


@pytest.mark.asyncio
async def test_only_approval_keeps_exact_command_and_display_output_is_limited(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    raw = "example --token 'synthetic secret' --format text"
    p, mgr, job = start(ws, monkeypatch, ("terminal_run", {"command": raw}))

    async def fake_tool(_ws, _p, _name, args):
        assert args["command"] == raw
        return {"exit_code": 0, "output": "z" * 12000 + " API_KEY=synthetic-value\nSuccess"}

    monkeypatch.setattr(runner, "_execute_tool_async", fake_tool)
    async with asyncio.timeout(10):
        async for event in mgr.subscribe(p.project_id, session_id="chat"):
            if event["type"] == "approval_required":
                approval = event["approval"]
                assert approval["diff_preview"] == raw
                assert GLOBAL_APPROVAL_BROKER.resolve(approval["approval_id"], decision="allow_once")["ok"]
            else:
                assert "synthetic" not in json.dumps(event)
        await job.task
    [call] = history(ws, p, job)
    assert call["command"].endswith(" --format text")
    assert len(call["output"]) <= 8000 and call["output"].endswith("Success") and call["truncated"]
    assert "synthetic" not in Journal(p, "chat").path.read_text(encoding="utf8")
    assert terminal_result({"error": True, "message": "命令超时"})["exit_code"] is None


def test_common_terminal_values_are_masked_but_questions_about_tokens_stay_readable():
    for sample in (
        "OPENAI_API_KEY=synthetic",
        "request --password 'synthetic value'",
        "authorization: Bearer synthetic",
        "https://user:synthetic@host/path",
        '{"access_token":"synthetic"}',
    ):
        assert "synthetic" not in display_text(sample)
    question = "如何查看 token 占用率和 token usage？"
    assert display_text(question) == question


def test_studio_receipts_do_not_inflate_context_capacity():
    from bi_harness.agent.compactor import estimate_history_tokens

    receipt = {"tool": "terminal_run", "error": False}
    small = {"role": "assistant", "content": "done", "tool_calls": [receipt]}
    large = {
        **small,
        "reasoning_summary": "summary" * 5000,
        "tool_calls": [{**receipt, "exit_code": 0, "command": "echo ok", "output": "z" * 8000}],
    }
    assert estimate_history_tokens([small]) == estimate_history_tokens([large])


def test_crash_recovers_only_the_unfinished_turn_without_restarting_commands(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("recovery")
    log = Journal(p, "chat")
    log.append("message", {"role": "user", "content": "prior"}, "old")
    log.append("activity", {"type": "tool_start", "tool": "terminal_run", "command": "echo old"}, "old")
    log.append("message", {"role": "assistant", "content": "prior result"}, "old")
    log.append("message", {"role": "user", "content": "analyse"}, "active")
    job = AgentJob("active", p.project_id, "recovery", "analyse", session_id="chat", journal=log)
    job.push_event({"type": "tool_start", "tool": "ask_user_choice"})
    job.push_event({"type": "grill_question", "prompt_id": "q1", "question": "按日还是按周？", "options": ["日", "周"]})
    job.push_event(
        {"type": "user_prompt_resolved", "prompt_id": "q1", "kind": "grill_question", "answer": {"selected": "日"}}
    )
    job.push_event({"type": "tool_result", "tool": "ask_user_choice", "ok": True})
    job.push_event({"type": "tool_start", "tool": "terminal_run", "command": "echo checked"})
    job.push_event({"type": "approval_resolved", "decision": "allow_once"})
    job.push_event({"type": "tool_result", "tool": "terminal_run", "ok": True, "exit_code": 0, "output": "x" * 700})
    job.push_event({"type": "tool_start", "tool": "terminal_run", "command": "echo pending"})
    job.push_event({"type": "approval_required", "approval": {"args": {"unrelated": "not-in-log"}}})
    initial = log.path.read_bytes()
    client = TestClient(create_app(ws))
    url = f"/api/projects/{p.project_id}/overview?session_id=chat"
    message = client.get(url).json()["chat_history"][-1]
    assert message["status"] == "interrupted" and message["job_id"] == "active"
    choice, completed, stopped = message["tool_calls"]
    assert choice["question"] == "按日还是按周？" and choice["answer"]["selected"] == "日"
    assert completed["decision"] == "allow_once" and completed["exit_code"] == 0 and not completed["error"]
    assert completed["output"] == "x" * 512 and completed["truncated"]
    assert stopped["command"] == "echo pending" and stopped["interrupted"] and stopped["error"]
    assert stopped["exit_code"] is None
    restored = log.path.read_bytes()
    assert restored.startswith(initial) and b"not-in-log" not in restored
    assert client.get(url).json()["chat_history"][-1] == message and log.path.read_bytes() == restored
