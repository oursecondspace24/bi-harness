"""Per-session append-only journals. The SQLite index is disposable, never the transcript."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import Any

from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import load_global_settings
from bi_harness.core.state import StateManager
from bi_harness.core.storage import RevisionConflict
from bi_harness.core.workspace import ProjectPaths, utc_now_iso

current_session = ContextVar("current_session", default="default")
current_permission = ContextVar("current_permission", default="strict")
DEFAULT = {"title": "新会话", "pinned": False, "archived": False, "orchestrate": False, "planner": "", "executor": ""}


class QueueConsumed(RevisionConflict):
    """A concurrent withdrawal or dispatch has already consumed the pending message."""


def permission(project, override=None):
    stored = StateManager(project).load_state().get("permission_mode")
    for source, mode in [
        ("session", override),
        ("project", stored),
        ("global", load_global_settings()["default_permission_mode"]),
    ]:
        if mode in ("strict", "auto_write", "full"):
            return mode, source
        if mode == "auto_all":  # no silent promotion to unrestricted access
            return "strict", source
    return "strict", "global"


class Journal:
    def __init__(self, project: ProjectPaths, sid: str = "default"):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", sid):
            raise HarnessError("无效会话 ID")
        self.project, self.sid = project, sid
        self.root = project.runtime_dir / "sessions"
        self.path = self.root / sid / "events.jsonl"

    @contextmanager
    def _lock(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.root / "index.sqlite3", timeout=10)
        try:
            db.execute("BEGIN IMMEDIATE")
            db.execute(
                "CREATE TABLE IF NOT EXISTS tails (sid TEXT PRIMARY KEY, seq INTEGER, bytes INTEGER, mtime INTEGER)"
            )
            row = db.execute("SELECT seq,bytes,mtime FROM tails WHERE sid=?", (self.sid,)).fetchone()
            stat = self.path.stat() if self.path.exists() else None
            if not stat or not row or row[1:] != (stat.st_size, stat.st_mtime_ns):
                seq = max((e["seq"] for e in self.events()), default=0)
                if stat and stat.st_size:
                    # Never overwrite a torn final record. Isolate it on its own line.
                    with self.path.open("rb+") as f:
                        f.seek(-1, 2)
                        if f.read(1) != b"\n":
                            f.write(b"\n")
            else:
                seq = row[0]

            def write(kind, data, turn_id=None):
                nonlocal seq
                seq += 1
                event = {
                    "event_id": uuid.uuid4().hex,
                    "session_id": self.sid,
                    "turn_id": turn_id,
                    "seq": seq,
                    "at": utc_now_iso(),
                    "type": kind,
                    "data": data,
                }
                encoded = (json.dumps(event, ensure_ascii=False, default=str) + "\n").encode()
                with self.path.open("ab") as f:
                    f.write(encoded)
                    f.flush()
                    os.fsync(f.fileno())
                return event

            if seq == 0 and self.sid == "default" and self.project.chat_history_path.is_file():
                write("import", json.loads(self.project.chat_history_path.read_text(encoding="utf8")))
            yield write
            if self.path.exists():
                stat = self.path.stat()
                db.execute(
                    "INSERT OR REPLACE INTO tails VALUES (?,?,?,?)", (self.sid, seq, stat.st_size, stat.st_mtime_ns)
                )
            db.commit()
        finally:
            db.close()

    def append(self, kind, data, turn_id=None):
        with self._lock() as write:
            return write(kind, data, turn_id)

    def consume_queued(self, qid: str, message: dict | None = None):
        """A queue item has exactly one durable transition: withdrawn OR started."""
        with self._lock() as write:
            pending = next((q for q in self.view()["queued"] if q["id"] == qid), None)
            if pending is None:
                raise QueueConsumed("消息已执行或已撤回")
            if message is None:
                write("withdrawn", {}, qid)
            else:
                if pending.get("paused"):
                    raise RevisionConflict("队列已暂停，请撤回后重新发送")
                write("message", message, qid)
            return pending

    def events(self, after=0):
        if not self.path.exists():
            return
        with self.path.open("rb") as fp:
            for line in fp:
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(event, dict) and event.get("session_id") == self.sid and event.get("seq", 0) > after:
                    yield event

    def view(self, *, context=False):
        meta = {**DEFAULT, "session_id": self.sid}
        messages = []
        pending = {}
        active = {}
        if not self.path.exists() and self.sid == "default" and self.project.chat_history_path.exists():
            messages = json.loads(self.project.chat_history_path.read_text(encoding="utf8"))
        for ev in self.events():
            kind, d, tid = ev["type"], ev["data"], ev["turn_id"]
            meta["updated_at"] = ev["at"]
            if kind == "import":
                messages = list(d)
            elif kind == "meta":
                meta.update(d)
            elif kind == "queued":
                pending[tid] = d
            elif kind == "withdrawn":
                pending.pop(tid, None)
            elif kind == "queue_paused":
                for qid in d["ids"]:
                    if qid in pending:
                        pending[qid]["paused"] = True
            elif kind == "message":
                pending.pop(tid, None)
                messages.append(d)
                if d["role"] == "user":
                    if meta["title"] == "新会话":
                        meta["title"] = d["content"][:40]
                    active[tid] = d
                else:
                    active.pop(tid, None)
                    if d.get("status") in ("cancelled", "error", "interrupted"):
                        for record in pending.values():
                            record["paused"] = True
            elif kind == "checkpoint" and context:
                messages = [d["summary"], *messages[d["count"] :]]
        return {"meta": meta, "messages": messages, "queued": list(pending.values()), "unfinished": list(active)}

    def history(self):
        return self.view(context=True)["messages"]

    def update(self, patch: dict[str, Any]):
        patch = {k: v for k, v in patch.items() if k in DEFAULT and isinstance(v, type(DEFAULT[k]))}
        if "title" in patch:
            patch["title"] = patch["title"].strip()[:100] or "新会话"
        self.append("meta", patch)
        return self.view()["meta"]

    def list(self):
        ids = {"default"}
        if self.root.exists():
            ids.update(p.parent.name for p in self.root.glob("*/events.jsonl"))
        return sorted(
            (Journal(self.project, s)._summary() for s in ids),
            key=lambda m: (m["pinned"], m.get("updated_at", ""), m["session_id"]),
            reverse=True,
        )

    def _summary(self):
        if not self.path.is_file():
            return self.view()["meta"]
        stat = self.path.stat()
        return dict(_cached_meta(self.project, self.sid, stat.st_size, stat.st_mtime_ns))


@lru_cache(maxsize=256)
def _cached_meta(project, sid, size, mtime_ns):
    # Do not replay every inactive transcript when the sidebar polls the project.
    return Journal(project, sid).view()["meta"]
