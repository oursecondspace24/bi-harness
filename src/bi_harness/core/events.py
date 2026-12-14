"""Lightweight in-process + cross-process SSE event broadcaster for Studio hot-reload."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx

from bi_harness.core.workspace import Workspace, utc_now_iso


class EventBus:
    """In-memory async pub/sub bus used by the running FastAPI Studio server."""

    def __init__(self) -> None:
        self._subscribers: dict[asyncio.Queue, asyncio.AbstractEventLoop] = {}
        self.local_server = False

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=200)
        self._subscribers[q] = asyncio.get_running_loop()
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subscribers.pop(q, None)

    def publish_sync(self, event_type: str, payload: dict[str, Any]) -> None:
        event = {"type": event_type, "at": utc_now_iso(), "payload": payload}

        def offer(q):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass

        for q, loop in self._subscribers.copy().items():
            if not loop.is_closed():
                loop.call_soon_threadsafe(offer, q)


GLOBAL_EVENT_BUS = EventBus()


def emit_event(workspace: Workspace, event_type: str, payload: dict[str, Any]) -> None:
    """Broadcast event in-process AND notify running local Studio server if called from CLI/MCP."""
    GLOBAL_EVENT_BUS.publish_sync(event_type, payload)

    if GLOBAL_EVENT_BUS.local_server or not workspace.server_meta_file.exists():
        return
    try:
        meta = json.loads(workspace.server_meta_file.read_text(encoding="utf-8"))
        url = meta.get("notify_url")
        if not url:
            return
        with httpx.Client(timeout=0.35) as client:
            client.post(url, json={"type": event_type, "payload": payload})
    except Exception:
        # Best-effort notification when CLI runs while server isn't up or port moved
        pass
