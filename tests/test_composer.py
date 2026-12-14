"""Synthetic API fixtures only. No project data or remote traffic."""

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
    assert llm_config.effort_parameters(cfg, "xhigh") == {}
    cfg.model = "claude-sonnet-4-5"
    params = llm_config.effort_parameters(cfg, "medium")
    assert params["thinking"]["type"] == "enabled" and params["max_tokens"] > params["thinking"]["budget_tokens"]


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
async def test_anthropic_opaque_blocks_remain_in_single_tool_loop(isolated_workspace, monkeypatch):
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
            "content_block": {"type": "tool_use", "id": "test", "name": "schema_list", "input": {}},
        },
        {"type": "content_block_stop", "index": 1},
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
        return httpx.Response(200, json={"content": [{"type": "text", "text": "done"}]})

    mock_http(monkeypatch, respond)
    mgr = AgentJobManager()
    job = mgr.start_job(ws, p, message="hello", effort="high")
    await job.task
    assert job.status == "done" and job.events[-1]["assistant_message"] == "done"
    for output in [str(job.events), Journal(p).path.read_text()]:
        assert "synthetic-marker" not in output and "synthetic-signature" not in output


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

    async def run(_, project, **kw):
        runs.append(
            (project.document_id, kw["user_message"], kw["file_refs"], kw["effort"], kw["llm_override"]["model"])
        )
        yield {"type": "done", "assistant_message": "done"}

    monkeypatch.setattr(runner, "run_agent_turn_stream", run)
    manager = AgentJobManager()
    first = manager.start_job(ws, p, message="first")
    q = manager.enqueue(ws, p, "default", "wait", file_refs=["sales.csv"], effort="high")
    copy = manager.enqueue(ws, p, "default", "withdraw", file_refs=["sales.csv"])
    assert manager.withdraw(p, "default", copy["id"])["file_refs"] == ["sales.csv"]
    j.update({"planner": "manual::new", "document_id": b, "effort": "low"})
    await first.task
    second = manager.get_job(p.project_id)
    assert second.job_id == q["id"]
    await second.task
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
async def test_sessions_api_swarm_freezes_models_paths_and_role_efforts(isolated_workspace, monkeypatch):
    import asyncio

    from bi_harness.server import app, harness

    ws = isolated_workspace
    p = ws.init_project("composeapi")
    (p.root / "orders.md").write_text("no-implicit-content")
    manager = AgentJobManager()
    monkeypatch.setattr(app, "GLOBAL_JOB_MANAGER", manager)
    monkeypatch.setattr(harness, "jobs", manager)
    synthetic_provider(ws)
    llm_config.cache_models("manual", [{"id": "gpt-5.4", "label": "Fast"}])
    did = documents.create_draft(ws, p, "Test", [])["document_id"]
    root = "/api/projects/composeapi"
    calls = []

    def respond(request):
        body = json.loads(request.content)
        prompt = body["messages"][-1]["content"]
        assert "orders.md" in prompt and "no-implicit-content" not in prompt
        calls.append((body["model"], body.get("reasoning_effort")))
        text = "report"
        if "JSON 数组" in prompt:
            text = json.dumps(
                [
                    {"role": "analysis", "task": "totals", "model": "manual::gpt-5.4"},
                    {"role": "check", "task": "check", "model": "manual::gpt-5.4"},
                ]
            )
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}]})

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(ws)), base_url="http://studio.test"
    ) as api:
        mock_http(monkeypatch, respond)
        info = await api.get(root + "/overview?session_id=new")
        assert info.is_success and not Journal(p, "new").path.exists()
        settings = {
            "orchestrate": True,
            "planner": "manual::gpt-5.2",
            "executor": "manual::gpt-5.4",
            "document_id": did,
            "effort": "high",
            "executor_effort": "medium",
            "worker_effort": "low",
        }
        created = (await api.post(root + "/sessions", json=settings)).json()
        sid = created["session_id"]
        assert all(created[k] == v for k, v in settings.items()) and sid != "new"
        assert (await api.patch(root + "/sessions/" + sid, json={"worker_effort": "unknown"})).status_code == 400
        assert (await api.get(root + "/overview", params={"session_id": sid})).json()["document_id"] == did
        start = (
            await api.post(
                root + "/agent/start", json={"session_id": sid, "message": "/swarm orders", "file_refs": ["orders.md"]}
            )
        ).json()["job"]
        assert start["document_id"] == did
        job = manager.get_job(p.project_id, sid)
        async with asyncio.timeout(5):
            while not job.pending_prompt and not job.task.done():
                await asyncio.sleep(0)
            assert job.pending_prompt is not None, job.events
            tasks = job.pending_prompt.payload["tasks"]
            assert all(t["effort"] == "low" for t in tasks)
            queue = root + "/sessions/" + sid + "/queue"
            pending = (
                await api.post(queue, json={"message": "next", "file_refs": ["orders.md"], "effort": "xhigh"})
            ).json()
            assert pending["options"]["effort"] == "xhigh" and pending["document_id"] == did
            assert (await api.delete(queue + "/" + pending["id"])).json()["file_refs"] == ["orders.md"]
            assert (await api.delete(queue + "/" + pending["id"])).status_code == 409
            assert (
                await api.patch(root + "/sessions/" + sid, json={"worker_effort": "high", "executor_effort": "low"})
            ).is_success
            answer = {"approved": True, "tasks": [tasks[0], {**tasks[1], "effort": "xhigh"}]}
            assert (await api.post(root + "/agent/answer", params={"session_id": sid}, json={"answer": answer})).json()[
                "ok"
            ]
            await job.task
        assert job.status == "done", job.events
        assert calls[0] == ("gpt-5.2", "high")
        assert sorted(calls[1:3]) == [("gpt-5.4", "low"), ("gpt-5.4", "xhigh")]
        assert calls[3:] == [("gpt-5.2", "high"), ("gpt-5.4", "medium")]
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
