"""Per-session append-only journals. The SQLite index is disposable, never the transcript."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from functools import lru_cache
from typing import Any

from bi_harness.agent.llm_config import check_effort
from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import load_global_settings
from bi_harness.core.state import StateManager
from bi_harness.core.storage import RevisionConflict
from bi_harness.core.workspace import ProjectPaths, utc_now_iso

current_session = ContextVar("current_session", default="default")
current_permission = ContextVar("current_permission", default="strict")
DEFAULT = {
    "title": "新会话",
    "pinned": False,
    "archived": False,
    "planner": "",
    "document_id": "",
    "effort": "default",
}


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
        # Full transcripts are request-local. Do not keep every historical revision
        # in a process-wide LRU, especially for long-running desktop sessions.
        self._cached = None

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
                self._cached = None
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

    def consume_queued(self, qid: str, message: dict | None = None, *, allow_paused: bool = False):
        """A queue item has exactly one durable transition: withdrawn OR started."""
        with self._lock() as write:
            pending = next((q for q in self._projection()["queued"] if q["id"] == qid), None)
            if pending is None:
                raise QueueConsumed("消息已执行或已撤回")
            if message is None:
                write("withdrawn", {}, qid)
            else:
                if pending.get("paused") and not allow_paused:
                    raise RevisionConflict("队列已暂停，请撤回后重新发送")
                write("message", message, qid)
            return pending

    def prioritize_queued(self, qid: str):
        """Move one item to the front without changing its paused state."""
        with self._lock() as write:
            pending = next((q for q in self._projection()["queued"] if q["id"] == qid), None)
            if pending is None:
                raise QueueConsumed("消息已执行或已撤回")
            write("queue_priority", {}, qid)
            return pending

    def checkpoint(
        self, summary: dict[str, Any], count: int, expected_history: list[dict[str, Any]], *, allow_appended=False
    ) -> None:
        """Commit an exact snapshot, or just the pre-turn prefix for an active job."""
        if type(count) is not int or not 0 < count <= len(expected_history):
            raise HarnessError("会话压缩范围无效")
        with self._lock() as write:
            current = self._projection()["history"]
            if allow_appended:
                current = current[: len(expected_history)]
            if current != expected_history:
                raise RevisionConflict("会话历史已变化，请重新压缩。")
            write("checkpoint", {"summary": summary, "count": count})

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

    def _stamp(self):
        source = self.path
        if self.sid == "default" and not source.is_file():
            source = self.project.chat_history_path
        try:
            stat = source.stat()
        except FileNotFoundError:
            return None
        return source, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns

    def _projection(self):
        stamp = self._stamp()
        cached = self._cached
        if cached is not None and cached[0] == stamp:
            return cached[1]
        meta = {**DEFAULT, "session_id": self.sid}
        messages = []
        pending = {}
        active = {}
        if not self.path.exists() and self.sid == "default" and self.project.chat_history_path.exists():
            messages = json.loads(self.project.chat_history_path.read_text(encoding="utf8"))
        # Until the first checkpoint both views share the same sequence. Thereafter
        # counts refer to the compacted sequence, not the complete UI transcript.
        history = messages
        for ev in self.events():
            kind, d, tid = ev["type"], ev["data"], ev["turn_id"]
            meta["updated_at"] = ev["at"]
            if kind == "import":
                messages = list(d)
                history = messages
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
            elif kind in ("queue_priority", "queue_promoted"):
                record = pending.pop(tid, None)
                if record is not None:
                    if kind == "queue_promoted":  # Older logs combined priority and resume.
                        record.pop("paused", None)
                    pending = {tid: record, **pending}
            elif kind == "message":
                pending.pop(tid, None)
                messages.append(d)
                if history is not messages:
                    history.append(d)
                if d["role"] == "user":
                    if meta["title"] == "新会话":
                        meta["title"] = d["content"][:40]
                    active[tid] = d
                else:
                    active.pop(tid, None)
                    if d.get("status") in ("cancelled", "error", "interrupted"):
                        for record in pending.values():
                            record["paused"] = True
            elif kind == "checkpoint":
                history = [d["summary"], *history[d["count"] :]]
        # Drop retired multi-agent session controls from old append-only journals.
        for key in ("orchestrate", "executor", "worker", "executor_effort", "worker_effort"):
            meta.pop(key, None)
        if str(meta.get("planner") or "").startswith("claude::"):
            meta["planner"] = "manual::" + str(meta["planner"])[len("claude::") :]
        view = {
            "meta": meta,
            "messages": messages,
            "history": history,
            "queued": list(pending.values()),
            "unfinished": list(active),
        }
        if stamp == self._stamp():
            self._cached = (stamp, view)
        return view

    def snapshot(self):
        """Return timeline and model history as of one replay of the session journal."""
        return deepcopy(self._projection())

    def view(self, *, context=False):
        view = self._projection().copy()
        history = view.pop("history")
        if context:
            view["messages"] = history
        return deepcopy(view)

    def history(self):
        return deepcopy(self._projection()["history"])

    def interrupt_unfinished(self, turn_ids):
        """Recheck stale overview snapshots under the same lock as the terminal write."""
        if not turn_ids:
            return
        from bi_harness.agent.tool_history import tool_history

        with self._lock() as write:
            requested = set(turn_ids)
            receipts = {tid: [] for tid in self._projection()["unfinished"] if tid in requested}
            if not receipts:
                return
            # Only a crashed turn needs this additional pass. Do not replay
            # commands, reissue approvals or mutate an already-finalized turn.
            for event in self.events():
                if event["type"] == "activity" and event["turn_id"] in receipts:
                    receipts[event["turn_id"]].append(event["data"])
            for tid, activity in receipts.items():
                write(
                    "message",
                    {
                        "role": "assistant",
                        "job_id": tid,
                        "content": "任务因应用退出而中断，未自动重试。",
                        "status": "interrupted",
                        "tool_calls": tool_history(activity, [], "interrupted"),
                        "at": utc_now_iso(),
                    },
                    tid,
                )

    def adopt_document(self, previous, document_id):
        """Only move the binding if the user has not selected another board in the meantime."""
        with self._lock() as write:
            if self._projection()["meta"]["document_id"] != previous:
                return False
            if previous != document_id:
                write("meta", {"document_id": document_id})
            return True

    def update(self, patch: dict[str, Any]):
        patch = {k: v for k, v in patch.items() if k in DEFAULT and isinstance(v, type(DEFAULT[k]))}
        if "effort" in patch:
            check_effort(patch["effort"])
        if patch.get("document_id"):
            from bi_harness.page.documents import document

            document(self.project, patch["document_id"])
        if "title" in patch:
            patch["title"] = patch["title"].strip()[:100] or "新会话"
        # The initial empty composer is not a transcript. A failed first send may
        # be retried using the same id without adding placeholder messages.
        if patch:
            self.append("meta", patch)
        return dict(self._projection()["meta"])

    def list(self, *, current=None):
        ids = {"default"}
        if self.root.exists():
            ids.update(p.parent.name for p in self.root.glob("*/events.jsonl"))
        ids.discard("new")

        def summary(sid):
            if sid == self.sid and (current is not None or self._cached is not None):
                meta = _visible_meta(current if current is not None else self._projection())
                return dict(meta) if meta else None
            return Journal(self.project, sid)._summary()

        return sorted(
            (meta for s in ids if (meta := summary(s)) is not None),
            key=lambda m: (m["pinned"], m.get("updated_at", ""), m["session_id"]),
            reverse=True,
        )

    def _summary(self):
        meta = _cached_meta(self.project, self.sid, self._stamp())
        return dict(meta) if meta else None


def _visible_meta(view):
    meta = view["meta"]
    if view["messages"] or view["queued"]:
        return meta
    if meta["session_id"] != "default" and (meta["pinned"] or meta["title"] != DEFAULT["title"]):
        return meta
    return None


@lru_cache(maxsize=256)
def _cached_meta(project, sid, stamp):
    # Do not replay every inactive transcript when the sidebar polls the project.
    return _visible_meta(Journal(project, sid)._projection())
