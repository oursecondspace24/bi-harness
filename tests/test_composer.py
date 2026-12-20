"""Synthetic API fixtures only. No project data or remote traffic."""

import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import llm_config, runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.core.errors import HarnessError
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import documents
from bi_harness.server.app import create_app


def synthetic_provider(ws, model="gpt-5.2", protocol="openai"):
    llm_config.save_llm_settings(
        ws,
        {
            "mode": "manual",
            "model": model,
            "protocol": protocol,
            "api_key": "test-only",
            "base_url": "http://synthetic.test/v1",
        },
    )


def mock_http(monkeypatch, respond):
    real = httpx.AsyncClient
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=transport, **kw))


def test_default_send_mode_syncs_to_new_and_existing_chats_after_restart(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("send-mode")
    Journal(p, "existing").update({"title": "已有会话"})
    api = TestClient(create_app(ws))
    settings = "/api/settings/global"
    overview = "/api/projects/send-mode/overview"

    def check(client, mode):
        assert client.get(settings).json()["settings"]["default_send_mode"] == mode
        for sid in ("new", "existing"):
            assert client.get(overview, params={"session_id": sid}).json()["default_send_mode"] == mode

    check(api, "steer")
    assert api.post(settings, json={"default_send_mode": "queue"}).json()["settings"]["default_send_mode"] == "queue"
    restarted = TestClient(create_app(ws))
    check(restarted, "queue")
    assert restarted.post(settings, json={"default_send_mode": "steer"}).is_success
    check(api, "steer")
    assert not Journal(p, "new").path.exists()


def test_btw_uses_unsent_draft_settings_without_creating_a_session(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws, "gpt-4o-mini")
    p = ws.init_project("btw")
    calls = []

    def respond(req):
        calls.append(json.loads(req.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    mock_http(monkeypatch, respond)
    api = TestClient(create_app(ws))
    result = api.post(
        "/api/projects/btw/chat/btw?session_id=new",
        json={"question": "side question", "planner": "manual::gpt-5.4", "effort": "xhigh"},
    ).json()
    assert result["isolated"] and result["answer"] == "ok"
    [call] = calls
    assert call["model"] == "gpt-5.4" and call["reasoning_effort"] == "xhigh"
    assert call["max_completion_tokens"] == 1024 and "temperature" not in call and "max_tokens" not in call
    assert not Journal(p, "new").path.exists() and not Journal(p).list()


def test_model_efforts_and_overrides(isolated_workspace):
    ws = isolated_workspace
    synthetic_provider(ws, "custom")
    api = TestClient(create_app(ws))

    def provider():
        return api.get("/api/llm/providers").json()["providers"][0]

    assert provider()["efforts"]["custom"] == []
    ref = {"ref": "manual::custom"}
    assert api.post("/api/llm/efforts", json={**ref, "levels": ["medium", "low"]}).json()["levels"] == ["low", "medium"]
    assert provider()["effort_overrides"]["custom"] == ["low", "medium"]
    assert api.post("/api/llm/efforts", json={**ref, "levels": ["invalid"]}).status_code == 400
    assert api.post("/api/llm/efforts", json={**ref, "levels": None}).json()["levels"] == []
    assert provider()["effort_overrides"] == {}
    synthetic_provider(ws, "claude-opus-4-6", "anthropic")
    cfg = llm_config.resolve_effective_llm_config(ws)
    assert llm_config.effort_parameters(cfg, "max") == {
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "max"},
    }
    assert llm_config.effort_parameters(cfg, "xhigh") == {
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "xhigh"},
    }
    cfg.model = "claude-sonnet-4-5"
    params = llm_config.effort_parameters(cfg, "medium")
    assert params["thinking"]["type"] == "enabled" and params["max_tokens"] > params["thinking"]["budget_tokens"]
    xhigh_params = llm_config.effort_parameters(cfg, "xhigh")
    assert xhigh_params["thinking"]["budget_tokens"] == 16384
    # Unknown Anthropic/proxy models default to low/medium/high/xhigh opt-in levels.
    synthetic_provider(ws, "custom-anthropic-proxy", "anthropic")
    p_anth = api.get("/api/llm/providers").json()["providers"][0]
    assert p_anth["effort_options"]["custom-anthropic-proxy"]["automatic"] == ["low", "medium", "high", "xhigh"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "detail", "attempts"),
    [
        (400, "unsupported parameter reasoning_effort", 2),
        (400, "temperature not supported", 1),
        (429, "reasoning_effort not supported", 1),
    ],
)
async def test_effort_retries_only_explicit_parameter_rejection(
    isolated_workspace, monkeypatch, status, detail, attempts
):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("effort")
    calls = []

    def respond(req):
        body = json.loads(req.content)
        calls.append(body)
        if len(calls) == 1:
            return httpx.Response(status, json={"error": {"message": detail}})
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    mock_http(monkeypatch, respond)
    events = [e async for e in runner.run_agent_turn_stream(ws, p, user_message="hello", effort="high")]
    assert calls[0]["reasoning_effort"] == "high" and "temperature" not in calls[0]
    assert len(calls) == attempts
    assert sum(e["type"] == "effort_fallback" for e in events) == attempts - 1
    if attempts == 2:
        assert "reasoning_effort" not in calls[-1] and events[-1]["status"] == "ok"
    else:
        assert events[-1]["status"] == "error"


@pytest.mark.asyncio
async def test_turn_limit_counts_model_requests_and_keeps_completed_tool_calls(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("turn-limit")
    requests = []

    async def model_step(client, url, headers, payload):
        requests.append(payload)
        yield {
            "kind": "step_complete",
            "content": "",
            "tool_calls": [
                {"id": "call-1", "function": {"name": "schema_list", "arguments": "{}"}},
                {"id": "call-2", "function": {"name": "schema_list", "arguments": "{}"}},
            ],
        }

    monkeypatch.setattr(runner, "_stream_openai_step", model_step)
    events = [
        event
        async for event in runner.run_agent_turn_stream(
            ws, p, user_message="inspect schema", max_turns=1
        )
    ]
    done = events[-1]
    assert len(requests) == 1
    assert len(done["tool_calls"]) == 2
    assert done["status"] == "max_turns"
    assert "已达到本次模型交互上限（1 轮）" in done["assistant_message"]
    assert "每轮是一次模型请求" in done["assistant_message"]
    assert "多个工具调用" in done["assistant_message"]
    assert "已完成的操作和结果已保留" in done["assistant_message"]


@pytest.mark.asyncio
async def test_runner_has_no_default_model_request_ceiling(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("unbounded-turn")
    requests = []

    async def model_step(client, url, headers, payload):
        requests.append(payload)
        if len(requests) <= 13:
            yield {
                "kind": "step_complete",
                "content": "",
                "tool_calls": [
                    {
                        "id": f"call-{len(requests)}",
                        "function": {"name": "schema_list", "arguments": "{}"},
                    }
                ],
            }
        else:
            yield {"kind": "text_delta", "delta": "Finished after extended work."}
            yield {"kind": "step_complete", "content": "Finished after extended work.", "tool_calls": []}

    monkeypatch.setattr(runner, "_stream_openai_step", model_step)
    events = [event async for event in runner.run_agent_turn_stream(ws, p, user_message="long task")]

    assert len(requests) == 14
    assert events[-1]["status"] == "ok"
    assert "Finished after extended work." in events[-1]["assistant_message"]
    status_messages = [event["message"] for event in events if event["type"] == "status"]
    assert any("模型交互第 13 轮" in message for message in status_messages)


@pytest.mark.asyncio
async def test_runner_preserves_more_than_sixteen_short_history_messages(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("short-history")
    history = [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"prior message {i}"} for i in range(22)
    ]
    Journal(p, "work").append("import", history)
    calls = []

    def respond(req):
        calls.append(json.loads(req.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": "done"}}]})

    mock_http(monkeypatch, respond)
    job = AgentJobManager().start_job(ws, p, session_id="work", message="continue")
    await job.task
    assert job.status == "done"
    [request] = calls
    assert request["messages"][1:] == [*history, {"role": "user", "content": "continue"}]
    assert not any(event["type"] == "context_compacted" for event in job.events)


@pytest.mark.asyncio
async def test_auto_compaction_delivers_prompt_and_concurrent_steer_once_without_rewriting_log(
    isolated_workspace, monkeypatch
):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("compact-steer")
    journal = Journal(p, "analysis")
    history = [
        {"role": "user", "content": "历史口径：" + "旧" * 190_000},
        {"role": "assistant", "content": "已确认历史口径"},
        {"role": "user", "content": "问题一"},
        {"role": "assistant", "content": "回答一"},
        {"role": "user", "content": "问题二"},
        {"role": "assistant", "content": "回答二"},
    ]
    for index, message in enumerate(history):
        journal.append("message", message, f"prior-{index // 2}")
    original = journal.path.read_bytes()
    prompt, steer, answer = "本轮对比预算", "另按地区拆分", "已完成地区对比"
    summarizing, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def respond(req):
        body = json.loads(req.content)
        calls.append(body)
        if not body.get("stream"):
            summarizing.set()
            await release.wait()
            content = "历史口径摘要"
        else:
            content = answer
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    mock_http(monkeypatch, respond)
    manager = AgentJobManager()
    job = manager.start_job(ws, p, session_id=journal.sid, message=prompt)
    try:
        await asyncio.wait_for(summarizing.wait(), 5)
        assert manager.steer(ws, p, journal.sid, steer)["job_id"] == job.job_id
    finally:
        release.set()
        await asyncio.wait_for(job.task, 5)

    assert job.status == "done"
    summary_request, model_request = calls
    transcript = summary_request["messages"][0]["content"]
    assert "已确认历史口径" in transcript and prompt not in transcript and steer not in transcript
    assert sum(e["type"] == "steering_applied" for e in job.events) == 1
    assert sum(e["type"] == "context_compacted" for e in job.events) == 1

    # Replay from disk: the model gets the checkpoint, while the timeline keeps every original message.
    assert journal.path.read_bytes().startswith(original)
    replay = Journal(p, journal.sid)
    [checkpoint] = [event["data"] for event in replay.events() if event["type"] == "checkpoint"]
    assert checkpoint["count"] == 2 and "历史口径摘要" in checkpoint["summary"]["content"]
    view = replay.snapshot()
    assert not view["unfinished"] and view["messages"][: len(history)] == history
    assert [m["content"] for m in view["messages"][len(history) :]] == [prompt, steer, answer]
    assert view["history"] == [checkpoint["summary"], *view["messages"][2:]]
    assert model_request["messages"][1:] == [
        {"role": m["role"], "content": m["content"]} for m in view["history"][:-1]
    ]


@pytest.mark.asyncio
async def test_large_tool_result_triggers_default_compaction_and_continues_without_replay(
    isolated_workspace, monkeypatch
):
    from bi_harness.core.global_config import save_model_context_window

    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("auto-compact-tool")
    save_model_context_window("manual::gpt-5.2", 16_000)
    monkeypatch.setattr(runner, "build_system_prompt", lambda *a, **kw: "test")
    requests, tools = [], []

    async def large_result(_ws, _p, tool, _args):
        tools.append(tool)
        return {"output": "报" * 12_000, "exit_code": 0}

    def respond(req):
        body = json.loads(req.content)
        requests.append(body)
        if not body.get("stream"):
            # The local fallback should preserve the goal even if the summary service is unavailable.
            return httpx.Response(503)
        if len(requests) == 1:
            call = {"id": "cmd", "function": {"name": "terminal_run", "arguments": '{"command":"echo report"}'}}
            return httpx.Response(200, json={"choices": [{"message": {"tool_calls": [call]}}]})
        return httpx.Response(200, json={"choices": [{"message": {"content": "已核对"}}]})

    monkeypatch.setattr(runner, "_execute_tool_async", large_result)
    mock_http(monkeypatch, respond)
    job = AgentJobManager().start_job(ws, p, message="核对月度报表", permission_mode="full")
    await job.task
    assert job.status == "done" and tools == ["terminal_run"]
    [compaction] = [ev for ev in job.events if ev["type"] == "context_compacted"]
    assert compaction["auto"] and compaction["during_job"]
    assert compaction["before_tokens"] >= 12_000 > compaction["after_tokens"]
    assert [bool(body.get("stream")) for body in requests] == [True, False, True]
    assert "核对月度报表" in requests[-1]["messages"][-1]["content"]
    assert Journal(p).history()[-1]["tool_calls"][0]["exit_code"] == 0


@pytest.mark.asyncio
async def test_runner_compacts_context_during_an_unbounded_job(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("long-context")
    requests = []

    async def fake_compact(workspace, project, history, **kwargs):
        summary = "已读取数据表并保留任务目标。"
        compacted_history = [
            {
                "role": "assistant",
                "kind": "compacted_summary",
                "content": f"<compacted_summary>{summary}</compacted_summary>",
            }
        ]
        return {
            "compacted_history": compacted_history,
            "summary": summary,
            "archived_count": len(history),
            "before_tokens": 500,
            "after_tokens": 100,
            "saved_pct": 80.0,
            "usage": runner.estimate_context_usage(
                kwargs["system_prompt"], compacted_history, model_id="gpt-5.2", auto_compact_threshold=1
            ),
        }

    async def model_step(client, url, headers, payload):
        requests.append(payload)
        if len(requests) == 1:
            yield {
                "kind": "step_complete",
                "content": "",
                "tool_calls": [{"id": "call", "function": {"name": "schema_list", "arguments": "{}"}}],
            }
        else:
            yield {"kind": "text_delta", "delta": "Done."}
            yield {"kind": "step_complete", "content": "Done.", "tool_calls": []}

    monkeypatch.setattr(runner, "compact_chat_history", fake_compact)
    monkeypatch.setattr(runner, "_stream_openai_step", model_step)
    events = [
        event
        async for event in runner.run_agent_turn_stream(
            ws, p, user_message="long task", auto_compact_threshold=1
        )
    ]

    assert events[-1]["status"] == "ok"
    assert any(event.get("during_job") for event in events if event["type"] == "context_compacted")
    assert len(requests) == 2
    assert "已读取数据表并保留任务目标" in requests[1]["messages"][-1]["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize("message", ["hello", "/goal finish this"])
async def test_agent_jobs_have_no_fixed_model_interaction_budget(isolated_workspace, message):
    ws = isolated_workspace
    p = ws.init_project("turn-budget")
    received = []

    async def run(*args, **kwargs):
        received.append((kwargs["command_mode"], kwargs["max_turns"]))
        yield {"type": "done", "status": "ok", "assistant_message": "done"}

    job = AgentJobManager().start_job(ws, p, message=message, runner_fn=run)
    await job.task
    assert received == [("goal" if message.startswith("/goal") else "normal", None)]
    assert job.max_turns is None


@pytest.mark.asyncio
async def test_anthropic_shares_only_display_text_not_opaque_blocks(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws, "claude-opus-4-6", "anthropic")
    p = ws.init_project("tool")
    events = [
        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "thinking_delta", "thinking": "synthetic-marker"},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "signature_delta", "signature": "synthetic-signature"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "content_block_start",
            "index": 1,
            "content_block": {"type": "redacted_thinking", "data": "opaque-value"},
        },
        {"type": "content_block_stop", "index": 1},
        {
            "type": "content_block_start",
            "index": 2,
            "content_block": {"type": "tool_use", "id": "test", "name": "schema_list", "input": {}},
        },
        {"type": "content_block_stop", "index": 2},
    ]

    def respond(req):
        body = json.loads(req.content)
        assert body["output_config"]["effort"] == "high" and "temperature" not in body
        if len(body["messages"]) == 1:
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text="".join("data: " + json.dumps(ev) + "\n\n" for ev in events),
            )
        assert body["messages"][-2]["content"][0] == {
            "type": "thinking",
            "thinking": "synthetic-marker",
            "signature": "synthetic-signature",
        }
        assert body["messages"][-2]["content"][1] == {"type": "redacted_thinking", "data": "opaque-value"}
        return httpx.Response(
            200,
            json={
                "content": [
                    {"type": "thinking", "thinking": "second step", "signature": "more-opaque-data"},
                    {"type": "redacted_thinking", "data": "opaque-value", "thinking": "not-visible"},
                    {"type": "text", "text": "done"},
                ]
            },
        )

    mock_http(monkeypatch, respond)
    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="hello", effort="high")
    await job.task
    assert job.status == "done" and job.events[-1]["assistant_message"] == "done"
    visible = "synthetic-marker\n\nsecond step"
    assert "".join(ev["delta"] for ev in job.events if ev["type"] == "reasoning_delta") == visible
    assert Journal(p).view()["messages"][-1]["reasoning_summary"] == visible
    for output in [str(job.events), Journal(p).path.read_text()]:
        for hidden in ("synthetic-signature", "opaque-value", "not-visible", "more-opaque-data"):
            assert hidden not in output


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [True, False])
async def test_returned_reasoning_is_visible_but_not_part_of_future_prompts(isolated_workspace, monkeypatch, stream):
    ws = isolated_workspace
    p = ws.init_project("visible")
    synthetic_provider(ws)
    calls = []

    def respond(req):
        calls.append(json.loads(req.content)["messages"])
        if len(calls) > 1:
            return httpx.Response(200, json={"choices": [{"message": {"content": "next"}}]})
        if stream:
            chunks = [
                {"reasoning_content": "检查"},
                {"reasoning": "粒"},
                {"reasoning": {"summary": [
                    {"type": "summary_text", "text": "度", "signature": "opaque-marker"},
                    {"type": "encrypted", "text": "opaque-marker"},
                ]}},
                {"reasoning_details": [{"type": "reasoning.encrypted", "data": "opaque-marker"}]},
                {"reasoning_summary": "。", "reasoning_content": "duplicate", "content": "结果"},
            ]
            data = "".join("data: " + json.dumps({"choices": [{"delta": d}]}) + "\n\n" for d in chunks)
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=data + "data: [DONE]\n\n")
        msg = {
            "reasoning_details": [
                {"type": "reasoning.summary", "summary": "检查粒度。", "signature": "opaque-marker"},
                {"type": "reasoning.encrypted", "data": "opaque-marker"},
            ],
            "content": "结果",
        }
        return httpx.Response(200, json={"choices": [{"message": msg}]})

    mock_http(monkeypatch, respond)
    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="分析")
    await job.task
    assert job.status == "done"
    replay = [event async for event in mgr.subscribe(p.project_id)]
    assert "".join(e["delta"] for e in replay if e["type"] == "reasoning_delta") == "检查粒度。"
    log = Journal(p)
    msg = log.view()["messages"][-1]
    assert msg["content"] == "结果" and msg["reasoning_summary"] == "检查粒度。"
    assert "opaque-marker" not in str(replay) + log.path.read_text("utf8")
    assert not any(e["data"].get("type") == "reasoning_delta" for e in log.events() if e["type"] == "activity")
    job2 = mgr.start_job(ws, p, message="继续")
    await job2.task
    assert job2.status == "done" and calls[-1][-2] == {"role": "assistant", "content": "结果"}
    assert "检查粒度。" not in str(calls[-1])
    assert "reasoning_summary" not in Journal(p).view()["messages"][-1]


def test_mentions_primary_and_mounted_roots(isolated_workspace, tmp_path):
    ws = isolated_workspace
    root = tmp_path / "project"
    extra = tmp_path / "attachments"
    extra.mkdir()
    root.mkdir()
    (root / "my data.csv").write_text("not-included")
    (extra / "Result").mkdir()
    (extra / "Result" / "data.md").write_text("not-included")
    p = ws.open_folder(root, initialize=True)
    p = ws.update_extra_dirs(p, [str(extra)])
    api = TestClient(create_app(ws))
    result = api.get(f"/api/projects/{p.project_id}/mentions?q=data")
    assert result.is_success and "not-included" not in result.text
    assert {e["path"] for e in result.json()["paths"]} == {"my data.csv", "@attachments/Result/data.md"}
    assert api.get(f"/api/projects/{p.project_id}/mentions?q=Result").json()["paths"][0]["kind"] == "dir"
    sandbox = DirectorySandbox(ws, p)
    assert sandbox.file_references(["my data.csv", "@attachments/Result", "my data.csv"]) == [
        "my data.csv",
        "@attachments/Result",
    ]
    with pytest.raises(HarnessError):
        sandbox.file_references(["missing.txt"])


@pytest.mark.asyncio
async def test_queued_context_frozen_and_withdrawn_refs(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws)
    p = ws.init_project("freeze")
    a, b = [documents.create_draft(ws, p, title, [])["document_id"] for title in ("first", "second")]
    j = Journal(p)
    j.update({"planner": "manual::gpt-5.2", "effort": "medium", "document_id": a})
    (p.root / "sales.csv").write_text("synthetic-only")
    runs = []
    seen_filters = []

    async def run(_, project, **kw):
        seen_filters.append(kw["active_global_filters"])
        runs.append(
            (project.document_id, kw["user_message"], kw["file_refs"], kw["effort"], kw["llm_override"]["model"])
        )
        yield {"type": "done", "assistant_message": "done"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    manager = AgentJobManager()
    filters = {"region": ["华北"]}
    first = manager.start_job(ws, p, message="first", filters=filters)
    filters["region"].append("华南")
    q = manager.enqueue(ws, p, "default", "wait", file_refs=["sales.csv"], effort="high", filters=filters)
    filters["region"].clear()
    assert j.view()["queued"][0]["active_global_filters"] == {"region": ["华北", "华南"]}
    copy = manager.enqueue(ws, p, "default", "withdraw", file_refs=["sales.csv"])
    assert manager.withdraw(p, "default", copy["id"])["file_refs"] == ["sales.csv"]
    j.update({"planner": "manual::new", "document_id": b, "effort": "low"})
    await first.task
    second = manager.get_job(p.project_id)
    assert second.job_id == q["id"]
    await second.task
    assert seen_filters == [{"region": ["华北"]}, {"region": ["华北", "华南"]}]
    assert runs == [(a, "first", [], "medium", "gpt-5.2"), (a, "wait", ["sales.csv"], "high", "gpt-5.2")]
    assert j.view()["meta"]["document_id"] == b
    assert "synthetic-only" not in j.path.read_text()
    assert j.history()[-2]["file_refs"] == ["sales.csv"]


@pytest.mark.asyncio
async def test_adopt_created_board_if_user_has_not_switched(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("created")
    did = documents.create_draft(ws, p, "Created", [])["document_id"]

    async def run(*args, **kw):
        yield {"type": "document_created", "document_id": did}
        assert ws.get_project(p.project_id).document_id == did
        yield {"type": "done", "assistant_message": "done"}

    manager = AgentJobManager()
    job = manager.start_job(ws, p, message="create", runner_fn=run)
    await job.task
    assert job.status == "done" and job.to_summary()["document_id"] == did
    assert Journal(p).view()["meta"]["document_id"] == did


@pytest.mark.asyncio
async def test_sessions_api_ignores_retired_agent_roles_and_keeps_queue_context(isolated_workspace, monkeypatch):
    from bi_harness.server import app, harness

    ws = isolated_workspace
    p = ws.init_project("composeapi")
    (p.root / "orders.md").write_text("no-implicit-content")
    manager = AgentJobManager()
    monkeypatch.setattr(app, "GLOBAL_JOB_MANAGER", manager)
    monkeypatch.setattr(harness, "jobs", manager)
    synthetic_provider(ws)
    did = documents.create_draft(ws, p, "Test", [])["document_id"]
    root = "/api/projects/composeapi"
    calls = []
    started = asyncio.Event()
    release = asyncio.Event()

    async def simulated(*args, **kwargs):
        calls.append((kwargs["user_message"], kwargs["command_mode"], kwargs["effort"]))
        if len(calls) == 1:
            started.set()
            await release.wait()
        yield {"type": "done", "status": "ok", "assistant_message": "report"}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(ws)), base_url="http://studio.test"
    ) as api:
        monkeypatch.setattr(runner, "run_agent_turn_stream", simulated)
        info = await api.get(root + "/overview?session_id=new")
        assert info.is_success and not Journal(p, "new").path.exists()
        settings = {
            "orchestrate": True,
            "planner": "manual::gpt-5.2",
            "executor": "manual::gpt-5.4",
            "worker": "manual::gpt-5.4",
            "document_id": did,
            "effort": "high",
            "executor_effort": "medium",
            "worker_effort": "low",
        }
        created = (await api.post(root + "/sessions", json=settings)).json()
        sid = created["session_id"]
        assert created["planner"] == "manual::gpt-5.2" and created["effort"] == "high" and sid != "new"
        assert not any(key in created for key in ("orchestrate", "executor", "worker", "executor_effort", "worker_effort"))
        assert (await api.get(root + "/overview", params={"session_id": sid})).json()["document_id"] == did
        start = (
            await api.post(
                root + "/agent/start", json={"session_id": sid, "message": "/swarm orders", "file_refs": ["orders.md"]}
            )
        ).json()["job"]
        assert start["document_id"] == did
        assert start["max_turns"] is None
        job = manager.get_job(p.project_id, sid)
        await asyncio.wait_for(started.wait(), 3)
        queue = root + "/sessions/" + sid + "/queue"
        pending = (
            await api.post(
                queue,
                json={
                    "message": "next", "file_refs": ["orders.md"], "effort": "xhigh",
                    "active_global_filters": {"region": "华北"},
                },
            )
        ).json()
        assert pending["active_global_filters"] == {"region": "华北"}
        assert pending["options"]["effort"] == "xhigh" and pending["document_id"] == did
        assert (await api.delete(queue + "/" + pending["id"])).json()["file_refs"] == ["orders.md"]
        assert (await api.delete(queue + "/" + pending["id"])).status_code == 409
        assert (await api.patch(root + "/sessions/" + sid, json={"worker_effort": "unknown"})).is_success
        release.set()
        await asyncio.wait_for(job.task, 3)
        assert job.status == "done", job.events
        assert len(calls) == 1 and calls[0][1:] == ("normal", "high")
        assert not job.pending_prompt
        assert not any(event["type"] in ("swarm_plan", "worker") for event in job.events)
        assert "no-implicit-content" not in Journal(p, sid).path.read_text()


def test_empty_composer_and_failed_first_send_do_not_leave_sidebar_entries(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("empty")
    api = TestClient(create_app(ws))
    root = "/api/projects/empty"

    def listed():
        return [entry["session_id"] for entry in api.get(root + "/sessions").json()["sessions"]]

    assert not listed()
    Journal(p).update({"effort": "medium"})
    assert not listed()
    assert api.post(root + "/agent/start", json={"session_id": "new", "message": "test"}).status_code == 400
    assert not Journal(p, "new").path.exists()
    created = api.post(root + "/sessions", json={"effort": "low"}).json()
    sid = created["session_id"]
    assert (
        api.post(
            root + "/agent/start", json={"session_id": sid, "message": "oops", "file_refs": ["missing.csv"]}
        ).status_code
        == 404
    )
    assert not Journal(p, sid).history() and not listed()
    assert api.delete(root + "/sessions/" + sid + "/queue/missing").status_code == 409
    assert not listed()
    Journal(p, sid).append("message", {"role": "user", "content": "real"}, "turn")
    assert listed() == [sid]
    legacy = ws.init_project("legacy")
    legacy.chat_history_path.write_text(json.dumps([{"role": "user", "content": "prior"}]))
    assert [m["session_id"] for m in Journal(legacy).list()] == ["default"]


def test_refresh_honors_explicit_levels_and_manual_priority(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    synthetic_provider(ws, "proxy")

    def models(request):
        assert request.url.path == "/v1/models"
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "proxy",
                        "display_name": "My proxy",
                        "capabilities": {"reasoning_efforts": ["low", "high", "other"]},
                    },
                    {"id": "gpt-5.2", "supports_reasoning_effort": False},
                ]
            },
        )

    mock_http(monkeypatch, models)
    client = TestClient(create_app(ws))
    assert client.post("/api/llm/models", json={"provider_id": "manual"}).is_success
    provider = client.get("/api/llm/providers").json()["providers"][0]
    assert provider["display_names"]["proxy"] == "My proxy"
    assert provider["efforts"] == {"proxy": ["low", "high"], "gpt-5.2": []}
    assert client.post("/api/llm/efforts", json={"ref": "manual::proxy", "levels": ["medium"]}).is_success
    cfg = llm_config.resolve_effective_llm_config(ws)
    assert llm_config.effort_parameters(cfg, "medium") == {"reasoning_effort": "medium"}
    assert llm_config.effort_parameters(cfg, "high") == {}
    reset = client.post("/api/llm/efforts", json={"ref": "manual::proxy", "levels": None})
    assert reset.json()["levels"] == ["low", "high"]
