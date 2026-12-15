"""Lightweight in-process + cross-process SSE event broadcaster for Studio hot-reload."""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from contextlib import closing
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


def _preview_db(workspace: Workspace):
    return workspace.data_dir / ".studio-runtime" / "preview.sqlite3"


def request_document_preview(workspace: Workspace, project_id: str, document_id: str, session_id: str | None) -> bool:
    """Send an ID-only intent from stdio MCP, without sharing a desktop sidecar's connection."""
    path = _preview_db(workspace)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS previews (id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "project TEXT, session TEXT, document TEXT, created REAL)"
            )
            now = time.time()
            db.execute(
                "DELETE FROM previews WHERE created < ? OR (project=? AND session IS ?)",
                (now - 15, project_id, session_id),
            )
            db.execute(
                "INSERT INTO previews(project,session,document,created) VALUES (?,?,?,?)",
                (project_id, session_id, document_id, now),
            )
        return True
    except (OSError, sqlite3.Error):
        # Importing an existing file still succeeds when no preview can be requested.
        return False


def take_document_preview(workspace: Workspace, project_id: str, session_id: str, connected_at: float):
    """Only one matching, already connected Studio window may consume the request."""
    path = _preview_db(workspace)
    if not path.is_file():
        return None
    try:
        with closing(sqlite3.connect(path, timeout=0.1)) as db, db:
            row = db.execute(
                "SELECT id,document FROM previews WHERE project=? AND (session IS NULL OR session=?) "
                "AND created>=? ORDER BY id LIMIT 1",
                (project_id, session_id, max(connected_at, time.time() - 15)),
            ).fetchone()
            if row and db.execute("DELETE FROM previews WHERE id=?", (row[0],)).rowcount:
                return {
                    "type": "document_open",
                    "payload": {"project_id": project_id, "session_id": session_id, "document_id": row[1]},
                }
    except sqlite3.Error:
        # A concurrent writer can be retried on the next poll.
        return None
    return None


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
