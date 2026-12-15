"""Preview authorization, single delivery and actual model image payloads without external services."""

import asyncio
import base64
import json
from dataclasses import replace

import pytest

from bi_harness.agent import preview, runner
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER as broker
from bi_harness.assets.manager import AssetManager
from bi_harness.core.errors import HarnessError
from bi_harness.page import changes
from bi_harness.server.preview import Binding

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
WINDOW = "1" * 32


@pytest.mark.asyncio
async def test_preview_requires_approval_replay_scope_and_revocation():
    turn = preview.PreviewTurn("demo", "s", "board", "job-preview-test")
    req = turn.approval("preview_click", "mock")
    assert broker.needs_approval("demo", "preview_click", "full")
    for decision in ["allow_once", "allow_category_session"]:
        assert not broker.resolve(req.approval_id, decision=decision)["ok"]
    for key in turn.scope:
        with pytest.raises(HarnessError):
            Binding(**{**turn.scope, key: "wrong"}, instance=WINDOW).turn()
    turn.grant(req.approval_id, WINDOW)
    assert (await broker.wait_for_decision(req))["decision"] == "allow_once"
    with pytest.raises(HarnessError):
        turn.grant(req.approval_id, "2" * 32)
    for invalid in [{"url": "example"}, {"x": 1}, {"script": "1"}, {"selector": "body"}]:
        with pytest.raises(HarnessError):
            turn.issue("preview_click", {"widget_id": "a", **invalid})
    event = turn.issue("preview_click", {"widget_id": "a"})
    assert WINDOW not in json.dumps(event)
    rid = event["request_id"]
    with pytest.raises(HarnessError):
        turn.complete(WINDOW, rid, {})
    with pytest.raises(HarnessError):
        turn.claim("wrong window", rid)
    assert turn.claim(WINDOW, rid)["widget_id"] == "a"
    with pytest.raises(HarnessError):
        turn.claim(WINDOW, rid)
    turn.complete(WINDOW, rid, {"details": {"clicked": True}})
    assert (await turn.result(None))["preview"]["clicked"]
    with pytest.raises(HarnessError):
        turn.claim(WINDOW, rid)
    assert turn.approval("preview_locate", "mock") is None
    turn.issue("preview_locate", {"widget_id": "b"})
    turn.close()
    with pytest.raises(HarnessError):
        await turn.result(None)
    with pytest.raises(HarnessError):
        turn.issue("preview_inspect", {"widget_id": "a"})


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol", ["anthropic", "openai"])
async def test_image_for_preview_reaches_model_and_not_logs(isolated_workspace, monkeypatch, protocol):
    ws = isolated_workspace
    project = replace(ws.init_project("preview_turn"), document_id="board")
    manager = AssetManager(ws, project)
    image = manager.save_image(filename="manual.png", data_bytes=base64.b64decode(PNG))
    calls = []

    async def respond(_client, _url, _headers, payload):
        calls.append(payload)
        msgs = payload["messages"]
        anthropic = protocol == "anthropic"
        if len(calls) == 1:
            assert PNG in json.dumps(msgs[-1])
            args = {"widget_id": "sales"}
            if anthropic:
                yield {
                    "kind": "step_complete",
                    "blocks": [{"type": "tool_use", "id": "s1", "name": "preview_screenshot", "input": args}],
                }
            else:
                fn = {"name": "preview_screenshot", "arguments": json.dumps(args)}
                yield {
                    "kind": "step_complete",
                    "content": "",
                    "tool_calls": [{"id": "s1", "function": fn, "type": "function"}],
                }
        else:
            assert msgs[-1]["role"] == "user"
            if anthropic:
                block = msgs[-1]["content"][0]
                assert block["tool_use_id"] == "s1" and block["content"][1]["source"]["data"] == PNG
            else:
                assert msgs[-2]["role"] == "tool" and msgs[-2]["tool_call_id"] == "s1"
                assert msgs[-1]["content"][1]["image_url"]["url"] == "data:image/png;base64," + PNG
            yield {"kind": "http_error", "status": 400, "detail": "Unsupported image " + PNG}

    monkeypatch.setattr(runner, "_stream_" + protocol + "_step", respond)
    turn = changes.active_turn.set("job-" + protocol)
    events = []
    try:
        async with asyncio.timeout(5):
            async for event in runner.run_agent_turn_stream(
                ws,
                project,
                user_message="See this card",
                permission_mode="full",
                image_ids=[image["asset_id"]],
                llm_override={
                    "api_key": "test-only",
                    "protocol": protocol,
                    "base_url": "http://mock.test/v1",
                    "model": "synthetic",
                },
            ):
                events.append(event)
                if event["type"] == "approval_required":
                    req = event["approval"]
                    assert req["category"] == "preview"
                    binding = Binding(**req["args"], instance=WINDOW)
                    binding.turn().grant(req["approval_id"], WINDOW)
                if event["type"] == "preview_request":
                    rid = event["request_id"]
                    assert binding.turn().claim(WINDOW, rid)["tool"] == "preview_screenshot"
                    binding.turn().complete(WINDOW, rid, {"png": PNG})
    finally:
        changes.active_turn.reset(turn)
    assert len(calls) == 2 and len(manager.list_assets()) == 2
    assert PNG not in json.dumps(events)
    assert "视觉模型" in events[-1]["assistant_message"]
    assert events[-1]["tool_calls"][0]["image_ids"] == [manager.list_assets()[0]["asset_id"]]


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["cancel", "timeout"])
async def test_claim_automatically_expires(reason):
    turn = preview.PreviewTurn("demo", "s", "board", "job-expiry-" + reason)
    req = turn.approval("preview_inspect", "mock")
    turn.grant(req.approval_id, WINDOW)
    await broker.wait_for_decision(req)
    rid = turn.issue("preview_inspect", {"widget_id": "sales"})["request_id"]
    turn.claim(WINDOW, rid)
    if reason == "cancel":
        wait = asyncio.create_task(turn.result(None))
        await asyncio.sleep(0)
        wait.cancel()
        with pytest.raises(asyncio.CancelledError):
            await wait
    else:
        turn.deadline = 0
        with pytest.raises(HarnessError):
            await turn.result(None)
    assert turn.closed
    with pytest.raises(HarnessError):
        turn.complete(WINDOW, rid, {"details": {"late": True}})


@pytest.mark.asyncio
async def test_known_text_model_does_not_receive_images(isolated_workspace, monkeypatch):
    from bi_harness.agent import llm_config

    ws = isolated_workspace
    project = ws.init_project("preview_text")
    provider = llm_config.save_provider(
        {
            "name": "test",
            "protocol": "openai",
            "model": "text",
            "api_key": "test-only",
            "base_url": "http://mock.test/v1",
        }
    )["id"]
    caps = llm_config._advertised_vision({"capabilities": {"input_modalities": ["text"]}})
    llm_config.cache_models(provider, [{"id": "text", **caps}])
    assert llm_config.supports_images(llm_config.resolve_effective_llm_config(ws)) is False
    assert llm_config._advertised_vision({"input_modalities": ["text", "image"]}) == {"vision": True}
    assert llm_config._advertised_vision({"id": "unknown"}) == {}

    def unexpected(*args, **kwargs):
        pytest.fail("The API must not be called")

    monkeypatch.setattr(runner, "_stream_openai_step", unexpected)
    events = [
        ev async for ev in runner.run_agent_turn_stream(ws, project, user_message="See this", image_ids=["test-only"])
    ]
    assert "不支持图片" in events[-1]["assistant_message"]
