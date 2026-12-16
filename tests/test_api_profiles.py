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


@pytest.mark.parametrize("named", [False, True])
def test_preview_models_before_save_and_reopen(isolated_workspace, monkeypatch, named):
    ws = isolated_workspace
    api = TestClient(create_app(ws))
    form = {
        "base_url": "http://local.test/v1",
        "protocol": "openai",
        "api_key": "synthetic",
        "model": "proxy",
    }
    calls = []

    def respond(request):
        calls.append(str(request.url))
        data = [
            {
                "id": "proxy",
                "display_name": "Primary",
                "capabilities": {"context_length": 48_000, "reasoning_efforts": ["low", "high"], "vision": False},
            },
            {"id": "other", "max_tokens": 8192, "context_window": True},
        ]
        return httpx.Response(200, json={"data": data})

    mock_http(monkeypatch, respond)
    preview = api.post("/api/llm/models", json=form).json()["models"]
    assert not api.get("/api/llm/providers").json()["providers"]
    assert not api.get("/api/llm/config").json()["configured"]
    data = {**form, "discovered_models": preview}
    if named:
        pid = api.post("/api/llm/providers", json={**data, "name": "Studio example"}).json()["id"]
    else:
        pid = "manual"
        assert api.post("/api/llm/config", json=data).json()["configured"]
    reopened = TestClient(create_app(ws))
    [profile] = reopened.get("/api/llm/providers").json()["providers"]
    assert calls == ["http://local.test/v1/models"]
    assert profile["id"] == pid and profile["models"] == ["proxy", "other"]
    assert profile["display_names"]["proxy"] == "Primary"
    assert profile["efforts"]["proxy"] == ["low", "high"]
    assert profile["context_windows"] == {"proxy": 48_000, "other": 128_000}
    assert profile["advertised_windows"] == {"proxy": 48_000}
    cfg = llm_config.resolve_effective_llm_config(ws)
    assert llm_config.effort_parameters(cfg, "high") == {"reasoning_effort": "high"}
    assert llm_config.supports_images(cfg) is False
    ref = f"{pid}::proxy"

    def check_capacity(value, source):
        usage = estimate_context_usage("q", [], model_id="proxy", model_ref=ref)
        assert (usage["max_tokens"], usage["max_tokens_source"]) == (value, source)

    check_capacity(48_000, "provider")
    for tokens, expected in ((96_000, 96_000), (None, 48_000)):
        saved = reopened.post("/api/llm/context-windows", json={"ref": ref, "tokens": tokens})
        assert saved.json()["effective_tokens"] == expected
        check_capacity(expected, "override" if tokens else "provider")

    # A new account should not inherit old capabilities or ghost model IDs.
    route = "/api/llm/providers" if named else "/api/llm/config"
    assert reopened.post(route, json={"id": pid, "api_key": "new-account"}).is_success
    [updated] = reopened.get("/api/llm/providers").json()["providers"]
    assert updated["models"] == ["proxy"] and not updated["efforts"]["proxy"]
    assert llm_config.supports_images(llm_config.resolve_effective_llm_config(ws)) is None
    check_capacity(128_000, "estimate")


def test_changing_default_provider_preserves_manual_api_and_session_choices(isolated_workspace):
    ws = isolated_workspace
    api = TestClient(create_app(ws))
    manual = {"base_url": "http://manual.test", "protocol": "openai", "api_key": "manual-test", "model": "one"}
    api.post("/api/llm/config", json=manual)
    named = {
        "name": "Demo",
        "base_url": "http://named.test",
        "protocol": "anthropic",
        "api_key": "named-test",
        "model": "two",
    }
    pid = api.post("/api/llm/providers", json=named).json()["id"]
    assert api.post("/api/llm/config", json={"preferred_provider": "missing"}).status_code == 400
    changed = api.post("/api/llm/config", json={"preferred_provider": pid})
    assert changed.json()["active_source"] == pid and changed.json()["model"] == "two"
    assert "named-test" not in changed.text and "manual-test" not in changed.text
    assert llm_config.catalog(ws)[0]["id"] == pid
    assert llm_config.resolve_effective_llm_config(ws, {"provider_id": "manual"}).model == "one"
    assert api.post("/api/llm/providers", json={"id": pid, "name": "Updated", "model": "three"}).is_success
    assert llm_config.resolve_effective_llm_config(ws).model == "three"
    assert llm_config.resolve_effective_llm_config(ws).api_key == "named-test"
    assert api.post("/api/llm/config", json={"preferred_provider": "manual"}).json()["model"] == "one"
    assert llm_config.catalog(ws)[0]["id"] == "manual"
    assert llm_config.resolve_effective_llm_config(ws, {"provider_id": pid, "model": "two"}).model == "two"
    api.post("/api/llm/config", json={"preferred_provider": pid})
    api.post("/api/llm/providers", json={"id": pid, "remove": True})
    assert llm_config.resolve_effective_llm_config(ws).api_key == "manual-test"


def test_malformed_and_late_refresh_cannot_replace_saved_catalog(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    api = TestClient(create_app(ws))
    manual = {"base_url": "http://first.test", "protocol": "openai", "api_key": "synthetic", "model": "one"}
    llm_config.save_llm_settings(ws, {**manual, "discovered_models": ["two"]})
    results = [
        {"error": "unavailable", "data": []},
        {"data": "invalid"},
        {"data": [None, {}]},
        {"data": [{"id": "stale"}]},
    ]

    def respond(_):
        result = results.pop(0)
        if not results:
            next_account = {**manual, "base_url": "http://second.test", "discovered_models": ["three"]}
            llm_config.save_llm_settings(ws, next_account)
        return httpx.Response(200, json=result)

    mock_http(monkeypatch, respond)
    while results:
        assert not api.post("/api/llm/models", json={"provider_id": "manual"}).json()["ok"]
        assert llm_config.catalog(ws)[0]["models"] == ["one", "two" if results else "three"]


@pytest.mark.parametrize("protocol", ["anthropic", "openai"])
def test_llm_probes_do_not_report_http_200_errors_as_success(isolated_workspace, monkeypatch, protocol):
    api = TestClient(create_app(isolated_workspace))
    profile = {"base_url": "http://model.test", "protocol": protocol, "api_key": "test-only", "model": "proxy"}
    api.post("/api/llm/config", json=profile).raise_for_status()
    error = {"error": {"message": "synthetic provider failure"}}
    if protocol == "anthropic":
        success = {"content": [{"type": "text", "text": "OK"}]}
        chunk = {"delta": {"text": "partial"}}
        failure = "event: error\ndata: " + json.dumps(error)
    else:
        success = {"choices": [{"message": {"content": "OK"}}]}
        chunk = {"choices": [{"delta": {"content": "partial"}}]}
        failure = "data: " + json.dumps(error)
    replies = iter([error, {}, success])

    def respond(req):
        if json.loads(req.content).get("stream"):
            return httpx.Response(200, text=f"data: {json.dumps(chunk)}\n\n{failure}\n\ndata: [DONE]")
        return httpx.Response(200, json=next(replies))

    mock_http(monkeypatch, respond)
    for expected in ("服务商返回错误", "未收到模型回复"):
        ping = api.post("/api/llm/test", json={"provider_id": "manual"}).json()
        assert not ping["ok"] and expected in ping["error"]
    assert api.post("/api/llm/test", json={"provider_id": "manual"}).json()["reply_preview"] == "OK"
    result = api.post("/api/llm/benchmark", json={"ref": "manual::proxy"}).json()
    assert not result["ok"] and "错误" in result["error"] and "ttft_ms" not in result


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
async def test_gap_skill_with_saved_anthropic_api_creates_editable_draft(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("compare")
    with open_project_db(p) as db:
        db.execute("create table actual as select 9 as value")
        db.execute("create table expected as select 6 as value")
    llm_config.save_llm_settings(
        ws,
        {
            "protocol": "anthropic",
            "base_url": "http://local.test",
            "model": "synthetic[1m]",
            "api_key": "test-only-value",
        },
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
        assert str(req.url) == "http://local.test/v1/messages"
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
