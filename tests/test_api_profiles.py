"""The HTTP transport is synthetic. No live provider, user profile or business data is required."""

import json

import httpx
import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import llm_config, runner
from bi_harness.agent.compactor import estimate_context_usage, estimate_history_tokens
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page import documents
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


def mock_http(monkeypatch, respond):
    real = httpx.AsyncClient
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=transport, **kw))


def test_provider_refresh_and_stream_benchmark(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    client = TestClient(create_app(ws))
    params = {
        "name": "Synthetic",
        "base_url": "http://local.test/v1",
        "protocol": "openai",
        "model": "test-model",
        "api_key": "test-only-value",
        "models": ["expired"],
    }
    pid = client.post("/api/llm/providers", json=params).json()["id"]
    assert llm_config.resolve_effective_llm_config(ws).source == pid
    assert client.get("/api/health").json()["builtin_llm_configured"]

    def respond(req):
        if req.url.path == "/v1/models":
            return httpx.Response(200, json={"data": [{"id": "new"}, {"id": "new"}]})
        assert req.url.path == "/v1/chat/completions"
        body = json.loads(req.content)
        assert body["model"] == "new" and body["stream"] and len(body["messages"]) == 1
        data = ["data: " + json.dumps({"choices": [{"delta": {"content": i}}]}) for i in ["one", "two"]]
        return httpx.Response(200, text="\n\n".join([*data, "data: [DONE]"]))

    mock_http(monkeypatch, respond)
    r = client.post("/api/llm/models", json={"provider_id": pid})
    assert r.json()["count"] == 1
    response = client.get("/api/llm/providers")
    assert params["api_key"] not in response.text
    assert response.json()["providers"][0]["models"] == ["test-model", "new"]
    result = client.post("/api/llm/benchmark", json={"ref": pid + "::new"}).json()
    assert result["ok"] and result["chars"] == 6 and result["latency_ms"] >= result["ttft_ms"]
    assert result["tokens_per_sec"] is None  # No usage metadata: do not invent a rate.
    client.post("/api/llm/providers", json={"id": pid, "remove": True})
    assert not llm_config.resolve_effective_llm_config(ws, {"provider_id": pid})


def test_context_window_override_api_and_usage_estimation(isolated_workspace):
    ws = isolated_workspace
    client = TestClient(create_app(ws))
    provider_id = client.post(
        "/api/llm/providers",
        json={
            "name": "Context Window Test",
            "base_url": "http://local.test/v1",
            "protocol": "openai",
            "model": "gpt-5.2",
            "api_key": "test-only-value",
        },
    ).json()["id"]
    ref = f"{provider_id}::gpt-5.2"

    assert client.get("/api/llm/context-windows").json() == {"overrides": {}}
    saved = client.post("/api/llm/context-windows", json={"ref": ref, "tokens": 90_000})
    assert saved.is_success
    assert saved.json() == {
        "status": "ok",
        "ref": ref,
        "tokens": 90_000,
        "effective_tokens": 90_000,
        "overrides": {ref: 90_000},
    }

    usage = estimate_context_usage("system", [], model_id="gpt-5.2", model_ref=ref)
    assert usage["max_tokens"] == 90_000
    assert usage["max_tokens_source"] == "override"
    assert usage["model_ref"] == ref
    capability = next(
        provider
        for provider in client.get("/api/llm/providers").json()["providers"]
        if provider["id"] == provider_id
    )
    assert capability["context_windows"]["gpt-5.2"] == 90_000
    assert capability["context_window_overrides"]["gpt-5.2"] == 90_000

    removed = client.post("/api/llm/context-windows", json={"ref": ref, "tokens": None})
    assert removed.is_success and removed.json()["effective_tokens"] == 200_000
    fallback = estimate_context_usage("system", [], model_id="gpt-5.2", model_ref=ref)
    assert fallback["max_tokens"] == 200_000
    assert fallback["max_tokens_source"] == "estimate"
    assert client.get("/api/llm/context-windows").json() == {"overrides": {}}
    assert client.post("/api/llm/context-windows", json={"ref": ref, "tokens": True}).status_code == 422
    assert client.post("/api/llm/context-windows", json={"ref": ref, "tokens": 0}).status_code == 400


def test_context_estimator_counts_full_long_tool_call_payload():
    small = estimate_history_tokens(
        [{"role": "assistant", "tool_calls": [{"name": "query", "arguments": {"sql": "SELECT 1"}}]}]
    )
    large = estimate_history_tokens(
        [
            {
                "role": "assistant",
                "tool_calls": [{"name": "query", "arguments": {"sql": "SELECT " + "x" * 12_000}}],
            }
        ]
    )
    assert large - small > 2_500


@pytest.mark.asyncio
async def test_manual_compaction_uses_one_context_override_before_and_after(isolated_workspace, monkeypatch):
    from bi_harness.agent import compactor

    ws = isolated_workspace
    client = TestClient(create_app(ws))
    provider_id = client.post(
        "/api/llm/providers",
        json={
            "name": "Compaction Context Test",
            "base_url": "http://local.test/v1",
            "protocol": "openai",
            "model": "synthetic-model",
            "api_key": "test-only-value",
        },
    ).json()["id"]
    ref = f"{provider_id}::synthetic-model"
    client.post("/api/llm/context-windows", json={"ref": ref, "tokens": 73_000})
    p = ws.init_project("compaction-context")

    usage_samples = []
    estimate = compactor.estimate_context_usage

    def capture(*args, **kwargs):
        usage = estimate(*args, **kwargs)
        usage_samples.append(usage)
        return usage

    monkeypatch.setattr(compactor, "estimate_context_usage", capture)
    result = await compactor.compact_chat_history(
        ws,
        p,
        [{"role": "user", "content": "question"}, {"role": "assistant", "content": "answer"}],
        llm_cfg=None,
        keep_recent=1,
        system_prompt="system",
        persist=False,
        model_ref=ref,
    )
    assert [usage["max_tokens"] for usage in usage_samples] == [73_000, 73_000]
    assert [usage["max_tokens_source"] for usage in usage_samples] == ["override", "override"]
    assert result["usage"]["max_tokens"] == 73_000


@pytest.mark.asyncio
async def test_gap_skill_with_claude_api_creates_editable_draft(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("compare")
    with open_project_db(p) as db:
        db.execute("create table actual as select 9 as value")
        db.execute("create table expected as select 6 as value")
    llm_config.CLAUDE_SETTINGS_PATH.write_text(
        json.dumps(
            {
                "env": {
                    "ANTHROPIC_BASE_URL": "http://local.test",
                    "ANTHROPIC_MODEL": "synthetic[1m]",
                    "ANTHROPIC_AUTH_TOKEN": "dummy",
                }
            }
        )
    )
    assert llm_config.catalog(ws) == [{"id": "manual", "name": "默认 API", "models": ["synthetic"]}]
    spec = {
        "title": "Comparison",
        "datasets": ["actual", "expected"],
        "widgets": [
            {
                "type": "data_table",
                "title": "GAP",
                "query": {
                    "view": "actual",
                    "extra_views": ["expected"],
                    "sql_query": "SELECT a.value - b.value AS gap FROM actual a CROSS JOIN expected b",
                },
            }
        ],
    }

    def respond(req):
        assert req.url.path == "/v1/messages"
        body = json.loads(req.content)
        assert "差异分析" in body["system"] and body["model"] == "synthetic"
        if len(body["messages"]) == 1:
            block = {"type": "tool_use", "id": "draft", "name": "dashboard_draft", "input": spec}
        else:
            assert not body["messages"][-1]["content"][0]["is_error"]
            block = {"type": "text", "text": "草稿已创建"}
        return httpx.Response(200, json={"content": [block]})

    mock_http(monkeypatch, respond)
    events = [
        ev
        async for ev in runner.run_agent_turn_stream(
            ws, p, user_message="/gap actual vs expected", permission_mode="auto_write"
        )
    ]
    assert events[-1]["status"] == "ok"
    did = next(e["document_id"] for e in events if e["type"] == "document_created")
    d = documents.document(p, did)
    pm = PageManager(ws, d)
    widget = next(w for w in pm.inspect_page()["widgets"] if w["type"] == "data_table")
    assert pm.query_widget_data(widget["id"])["rows"] == [{"gap": 3}]
    assert documents.info(d)["dirty"] and not list(p.root.glob("*.bihx"))
    assert runner.dispatch_tool(ws, d, "data_ingest", {})["error"]
    assert runner.dispatch_tool(ws, d, "sql_run", {"sql": "update actual set value=17"})["error"]
    assert pm.query_widget_data(widget["id"])["rows"] == [{"gap": 3}]
