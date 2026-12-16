"""Check gateway aliases against a synthetic model, never a workstation endpoint."""

import json

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import llm_config, runner
from bi_harness.server.app import create_app

ALIAS = "gpt-6.3-astra-baidu-oneapi"
REF = "manual::" + ALIAS


@pytest.fixture
def gateway(isolated_workspace):
    ws = isolated_workspace
    llm_config.save_llm_settings(
        ws,
        {"model": ALIAS, "protocol": "openai", "api_key": "fixture", "base_url": "http://synthetic.test/v1"},
    )
    return ws, TestClient(create_app(ws)), llm_config.resolve_effective_llm_config(ws)


@pytest.mark.asyncio
async def test_unknown_gateway_only_sends_effort_on_opt_in_and_retries_rejection(gateway, monkeypatch):
    ws, api, cfg = gateway
    p = ws.init_project("gateway")
    alias = api.get("/api/llm/providers").json()["providers"][0]
    assert alias["efforts"][ALIAS] == []
    assert alias["effort_options"][ALIAS]["unverified"]
    assert "high" in alias["effort_options"][ALIAS]["automatic"]
    assert llm_config.effort_parameters(cfg, "default") == {}
    calls = []

    async def steps(client, url, headers, payload):
        calls.append(payload)
        if len(calls) == 1:
            yield {"kind": "http_error", "status": 422, "detail": "unsupported parameter reasoning_effort"}
        else:
            yield {"kind": "step_complete", "content": "ok", "tool_calls": []}

    monkeypatch.setattr(runner, "_stream_openai_step", steps)
    events = [e async for e in runner.run_agent_turn_stream(ws, p, user_message="hello", effort="high")]
    assert len(calls) == 2 and calls[0]["reasoning_effort"] == "high" and "reasoning_effort" not in calls[1]
    assert any(e["type"] == "effort_fallback" for e in events)


def test_alias_default_is_provider_scoped_and_explicit_levels_take_priority(gateway):
    ws, api, cfg = gateway
    endpoint = "/api/llm/efforts"
    response = api.post(endpoint, json={"ref": REF, "levels": None, "default_effort": "high"})
    assert response.status_code == 200 and response.json()["default_effort"] == "high"
    assert llm_config.effort_parameters(cfg, "default") == {"reasoning_effort": "high"}
    assert llm_config.effort_parameters(cfg, "low") == {"reasoning_effort": "low"}
    other = llm_config.ResolvedLLMConfig("fixture", cfg.base_url, ALIAS, "openai", "other")
    assert llm_config.effort_parameters(other, "default") == {}
    llm_config.cache_models("manual", [{"id": ALIAS, "efforts": []}])
    assert llm_config.effort_parameters(cfg, "high") == {}
    assert llm_config.effort_parameters(cfg, "default") == {}
    item = llm_config.catalog(ws, with_capabilities=True)[0]["effort_options"][ALIAS]
    assert not item["automatic"] and not item["unverified"] and item["default"] == "default"
    bad = api.post(endpoint, json={"ref": REF, "levels": [], "default_effort": "high"})
    assert bad.status_code == 400
    assert api.post(endpoint, json={"ref": REF, "levels": ["low"], "default_effort": "low"}).is_success
    assert llm_config.effort_parameters(cfg, "default") == {"reasoning_effort": "low"}
    assert llm_config.effort_parameters(cfg, "medium") == {}


def test_legacy_levels_survive_setting_model_default(gateway):
    ws, api, cfg = gateway
    previous = {"openai:" + REF: ["medium"]}
    llm_config._provider_file().with_name("efforts.json").write_text(json.dumps(previous), encoding="utf8")
    assert llm_config.effort_parameters(cfg, "high") == {}
    assert llm_config.effort_parameters(cfg, "medium") == {"reasoning_effort": "medium"}
    assert llm_config.effort_parameters(cfg, "default") == {}
    assert api.post("/api/llm/efforts", json={"ref": REF, "levels": ["medium"], "default_effort": "medium"}).is_success
    assert llm_config.effort_parameters(cfg, "default") == {"reasoning_effort": "medium"}
    assert api.post("/api/llm/efforts", json={"ref": REF, "levels": []}).is_success
    assert llm_config.effort_parameters(cfg, "default") == {}
    assert llm_config.effort_parameters(cfg, "medium") == {}
