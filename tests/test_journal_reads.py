"""Journal read projection and cross-reader consistency on synthetic session data."""

import json
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.sessions import Journal, QueueConsumed
from bi_harness.server.app import create_app


def turn(journal, text):
    journal.append("message", {"role": "user", "content": text}, text)
    journal.append("message", {"role": "assistant", "content": "reply " + text}, text)


def checkpoint(journal, summary, count):
    journal.append("checkpoint", {"summary": {"role": "assistant", "content": summary}, "count": count})


def replays(monkeypatch):
    counts = Counter()
    original = Journal.events

    def events(self, *args, **kw):
        if self.path.is_file():
            counts[self.sid] += 1
        yield from original(self, *args, **kw)

    monkeypatch.setattr(Journal, "events", events)
    return counts


def test_single_pass_compaction_and_isolated_return_values(isolated_workspace, monkeypatch):
    project = isolated_workspace.init_project("projection")
    j = Journal(project, "sales")
    turn(j, "one")
    turn(j, "two")
    checkpoint(j, "first summary", 2)
    turn(j, "three")
    checkpoint(j, "combined summary", 3)
    j.append("queued", {"id": "q", "message": "later", "file_refs": ["a.md"]}, "q")
    other = Journal(project, "other")
    turn(other, "side")
    count = replays(monkeypatch)
    snapshot = j.snapshot()
    assert [m["content"] for m in snapshot["history"]] == ["combined summary", "three", "reply three"]
    assert len(snapshot["messages"]) == 6 and snapshot["messages"][0]["content"] == "one"
    assert j.view(context=True)["messages"] == snapshot["history"] == j.history()
    assert j.view()["messages"] == snapshot["messages"]
    assert len(j.list(current=snapshot)) == 2
    snapshot["queued"][0]["file_refs"].clear()
    snapshot["messages"][0]["content"] = "mutated"
    snapshot["history"][0]["content"] = "mutated"
    for item in j.list():
        item["title"] = "mutated"
    assert j.view()["queued"][0]["file_refs"] == ["a.md"]
    assert j.view()["messages"][0]["content"] == "one" and j.history()[0]["content"] == "combined summary"
    assert {item["title"] for item in j.list()} == {"one", "side"}
    assert count == {"sales": 1, "other": 1}


def test_overview_replays_active_session_only_once(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("overview_reads")
    active = Journal(p, "active")
    turn(active, "sale")
    checkpoint(active, "summary", 2)
    turn(Journal(p, "background"), "trend")
    count = replays(monkeypatch)
    client = TestClient(create_app(ws))
    url = "/api/projects/overview_reads/overview?session_id=active"
    for iteration in (1, 2):
        result = client.get(url)
        assert result.is_success, result.text
        data = result.json()
        assert [m["content"] for m in data["chat_history"]] == ["sale", "reply sale"]
        assert data["context_usage"]["message_count"] == 1
        assert {s["title"] for s in data["sessions"]} == {"sale", "trend"}
        assert count == {"active": iteration, "background": 1}


def test_stamp_tracks_external_checkpoint_and_queue_consume(isolated_workspace):
    p = isolated_workspace.init_project("journal_stamp")
    reader = Journal(p, "team")
    writer = Journal(p, "team")
    turn(writer, "first")
    writer.append("queued", {"id": "q", "message": "later"}, "q")
    old = reader.snapshot()
    assert old["queued"] and len(old["history"]) == 2
    # An independent append can bypass this process and the disposable SQLite index.
    prior = reader.path.read_bytes()
    external = {
        "session_id": "team",
        "turn_id": None,
        "seq": 4,
        "at": "2025-01-01T12:00:00Z",
        "type": "checkpoint",
        "data": {"summary": {"role": "assistant", "content": "summary"}, "count": 2},
    }
    with reader.path.open("ab") as fp:
        fp.write((json.dumps(external) + "\n").encode())
    assert reader.history() == [external["data"]["summary"]]
    assert len(reader.view()["messages"]) == 2
    writer.consume_queued("q")
    with pytest.raises(QueueConsumed):
        reader.consume_queued("q", {"role": "user", "content": "never"})
    assert not reader.view()["queued"]
    assert reader.path.read_bytes().startswith(prior)
    assert [e["seq"] for e in reader.events()] == [1, 2, 3, 4, 5]
    assert len(old["history"]) == 2 and old["queued"][0]["message"] == "later"


def test_cached_legacy_and_user_unbind_take_precedence(isolated_workspace):
    p = isolated_workspace.init_project("adoption")
    j = Journal(p)
    assert not j.history()
    p.chat_history_path.write_text(json.dumps([{"role": "user", "content": "old"}]), encoding="utf8")
    assert j.history()[0]["content"] == "old"
    p.chat_history_path.write_text(json.dumps([{"role": "user", "content": "new legacy"}]), encoding="utf8")
    assert j.history()[0]["content"] == "new legacy"
    before = p.chat_history_path.read_bytes()
    j.append("meta", {"document_id": "a"})
    assert j.snapshot()["meta"]["document_id"] == "a"
    Journal(p).update({"document_id": ""})
    assert j.adopt_document("a", "b") is False
    assert j.view()["meta"]["document_id"] == "" and j.history()[0]["content"] == "new legacy"
    assert p.chat_history_path.read_bytes() == before


def test_reconciling_stale_overviews_is_idempotent(isolated_workspace):
    p = isolated_workspace.init_project("stale")
    first = Journal(p)
    first.append("message", {"role": "user", "content": "interrupted"}, "t")
    first.append("queued", {"message": "waiting", "id": "q"}, "q")
    readers = [Journal(p), Journal(p)]
    ids = [j.snapshot()["unfinished"] for j in readers]
    barrier = Barrier(2)

    def recover(index):
        barrier.wait(timeout=3)
        readers[index].interrupt_unfinished(ids[index])

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(recover, range(2)))
    state = first.snapshot()
    assert not state["unfinished"] and state["queued"][0]["paused"]
    assert len(state["messages"]) == 2 and state["messages"][-1]["status"] == "interrupted"
