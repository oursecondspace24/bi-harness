"""Existing BIHX files should open in Studio through both native and external agents."""

import asyncio
import json
import time
from unittest.mock import AsyncMock

import httpx
import pytest

from bi_harness.agent import llm_config, runner
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.sessions import Journal
from bi_harness.core.events import take_document_preview
from bi_harness.core.global_config import save_global_settings
from bi_harness.core.workspace import Workspace
from bi_harness.mcp_server.server import create_mcp_server
from bi_harness.page import documents
from bi_harness.server.app import create_app


@pytest.fixture
def package(isolated_workspace):
    ws = isolated_workspace
    source = ws.init_project("source")
    target = ws.init_project("destination")
    draft = documents.create_draft(
        ws, source, "收入差异", [], [{"type": "text", "id": "note", "title": "说明", "text": "demo"}]
    )
    name = "实际 vs 预算.bihx"
    documents.save(ws, documents.document(source, draft["document_id"]), str(target.root / name))
    return ws, target, name, draft["document_id"]


@pytest.mark.asyncio
async def test_native_open_switches_one_chat_and_subsequent_tool_scope(package, monkeypatch):
    ws, p, name, did = package
    previous = documents.create_draft(ws, p, "其他看板", [])["document_id"]
    for sid in ("current", "other"):
        Journal(p, sid).update({"document_id": previous})
    llm_config.save_llm_settings(
        ws, {"mode": "manual", "api_key": "synthetic", "base_url": "http://model.test/v1", "model": "demo"}
    )
    calls = []

    async def step(client, url, headers, payload):
        messages = payload["messages"]
        calls.append(messages[0]["content"])
        if len(calls) == 1:
            assert "document_open" in {item["function"]["name"] for item in payload["tools"]}
            assert "document_open" in calls[0] and previous in calls[0]
            tool, args = "document_open", {"path": name}
        elif len(calls) == 2:
            result = json.loads(messages[-1]["content"])
            assert result["document_id"] == did and "path" not in result
            assert did in calls[1] and previous not in calls[1]
            tool, args = "widget_get", {"widget_id": "note"}
        else:
            assert json.loads(messages[-1]["content"])["widget"]["text"] == "demo"
            yield {"kind": "step_complete", "tool_calls": []}
            return
        call = {"id": tool, "type": "function", "function": {"name": tool, "arguments": json.dumps(args)}}
        yield {"kind": "step_complete", "tool_calls": [call]}

    monkeypatch.setattr(runner, "_stream_openai_step", step)
    job = AgentJobManager().start_job(
        ws, p, message="打开看板", file_refs=[name], session_id="current", permission_mode="auto_write"
    )
    await job.task
    assert job.status == "done" and len(calls) == 3, job.events[-2:]
    assert any(e["type"] == "document_created" and e["document_id"] == did and e["adopted"] for e in job.events)
    assert Journal(p, "current").view()["meta"]["document_id"] == did
    assert Journal(p, "other").view()["meta"]["document_id"] == previous
    assert runner.dispatch_tool(ws, p, "document_open", {"path": "unknown.bihx"})["error"]
    assert len(documents.listing(p)) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("sid", ["chat", "new"])
@pytest.mark.parametrize("tool", ["document_open", "document_create"])
async def test_mcp_open_reaches_only_matching_studio_event_stream(package, sid, tool):
    ws, p, name, did = package
    if sid != "new":
        Journal(p, sid).update({"title": "已有会话"})
    save_global_settings({"mcp_server": True})
    server = create_mcp_server(Workspace(ws.root))
    app = create_app(ws)
    sse = next(route.endpoint for route in app.routes if getattr(route, "path", None) == "/api/events")
    request = AsyncMock()
    request.is_disconnected.return_value = False
    start = time.time()
    stream = (await sse(request, project_id=p.project_id, session_id=sid)).body_iterator
    try:
        assert "connected" in await anext(stream)
        args = {"path": name} if tool == "document_open" else {"title": "收入差异"}
        args["project_id"] = p.project_id
        if sid != "new":
            args["session_id"] = sid
        silent = json.loads((await server.call_tool(tool, {**args, "reveal": False})).content[0].text)
        assert not silent["preview_requested"]
        assert take_document_preview(ws, p.project_id, sid, start) is None
        opened = json.loads((await server.call_tool(tool, args)).content[0].text)
        assert opened["preview_requested"]
        if tool == "document_create":
            did = opened["document_id"]
            assert did != silent["document_id"] and opened["dirty"] and not opened["path"]
        assert take_document_preview(ws, "source", sid, start) is None
        if "session_id" in args:
            assert take_document_preview(ws, p.project_id, "other", start) is None
        event = await asyncio.wait_for(anext(stream), timeout=2)
        assert json.loads(event.removeprefix("data: ")) == {
            "type": "document_open",
            "payload": {"project_id": p.project_id, "session_id": sid, "document_id": did},
        }
        assert take_document_preview(ws, p.project_id, sid, start) is None
        assert not Journal(p, sid).view()["meta"]["document_id"]  # Only the UI commits the binding.
    finally:
        await stream.aclose()

    # Follow the receiving window's actual routes, including DocumentScope for a journal-free draft.
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://studio.test") as api:
        root = f"/api/projects/{p.project_id}"
        if sid != "new":
            (await api.patch(f"{root}/sessions/{sid}", json={"document_id": did})).raise_for_status()
        response = await api.get(f"{root}/documents/{did}/overview", params={"session_id": sid})
        overview = response.raise_for_status().json()
        assert overview["session"]["session_id"] == sid
        assert overview["document_id"] == did and overview["page"]["title"] == "收入差异"
        if sid == "new":
            assert not Journal(p, sid).path.exists()
            assert not overview["session"]["document_id"]
        else:
            assert overview["session"]["document_id"] == did
