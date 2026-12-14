import asyncio
import json
import zipfile
import pytest
from fastapi.testclient import TestClient
from bi_harness.agent.sessions import Journal
from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.core.storage import RevisionConflict
from bi_harness.server.app import create_app
from bi_harness.page import documents, changes
from bi_harness.page.manager import PageManager
from bi_harness.data.duckdb_conn import open_project_db


@pytest.mark.asyncio
async def test_independent_sessions_and_queue(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("parallel")
    mgr = AgentJobManager()

    async def wait(*args, **kw):
        await kw["on_user_prompt"]("grill_question", {"question": "Continue?"})
        yield {"type": "done", "assistant_message": "OK"}

    a, b = [mgr.start_job(ws, p, message=s, session_id=s, runner_fn=wait) for s in ("a", "b")]
    await asyncio.sleep(0)
    q = mgr.enqueue(ws, p, "a", "next")
    assert mgr.withdraw(p, "a", q["id"]) == q
    with pytest.raises(RevisionConflict):
        mgr.withdraw(p, "a", q["id"])
    mgr.cancel_job("parallel", "a")
    mgr.submit_user_answer("parallel", session_id="b", answer={"selected": "yes"})
    await asyncio.gather(a.task, b.task)
    assert (a.status, b.status) == ("cancelled", "done")
    j = Journal(p, "b")
    assert [x["content"] for x in j.history()] == ["b", "OK"]
    with j.path.open("ab") as f:
        f.write(b'{"partial"')
    original = j.path.read_bytes()
    j.update({"pinned": True})
    assert j.path.read_bytes().startswith(original) and j.view()["meta"]["pinned"]
    assert [e["seq"] for e in j.events()] == list(range(1, len(list(j.events())) + 1))


def test_document_roundtrip_and_index(isolated_workspace, tmp_path, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("boards")
    with open_project_db(p) as db:
        db.execute("create table sales as select 3 as n, 42 as unused")
    widgets = [
        {"type": "data_table", "title": str(i), "query": {"view": "sales", "columns": ["n"]}} for i in range(100)
    ]
    a = documents.create_draft(ws, p, "Sales", ["sales"], widgets)
    b = documents.create_draft(ws, p, "Separate", [])
    assert a["document_id"] != b["document_id"]
    client = TestClient(create_app(ws))
    base = "/api/projects/boards/documents/" + a["document_id"]
    view = client.get(base + "/overview").json()
    wid = view["page"]["widgets"][80]["id"]
    target = base + "/widgets/" + wid
    with monkeypatch.context() as m:
        m.setattr(PageManager, "query_widget_data", lambda *a, **kw: pytest.fail("visual edit queried data"))
        result = client.patch(target, json={"revision": view["revisions"][wid], "patch": {"title": "Changed"}})
        assert result.status_code == 200, result.text
    d = documents.document(p, a["document_id"])
    assert changes.get_widget(PageManager(ws, d), wid)["widget"]["title"] == "Changed"
    assert not p.page_path.exists()
    path = tmp_path / "report.bihx"
    documents.save(ws, d, str(path))
    with zipfile.ZipFile(path) as z:
        assert {
            "dashboard.json",
            "manifest.json",
            "datasets/sales.parquet",
            "runtime/duckdb.wasm",
            "runtime/dashboard.css",
            "runtime/dashboard.js",
        } <= set(z.namelist())
        assert "unused" in json.loads(z.read("manifest.json"))["datasets"][0]["columns"]
        assert str(tmp_path) not in z.read("manifest.json").decode()
    opened = documents.open_file(ws, str(path))
    assert not opened["dirty"]
    other = documents.document(ws.get_project(opened["project_id"]), opened["document_id"])
    with open_project_db(other, read_only=True) as db:
        assert db.execute("select * from sales").fetchone() == (3, 42)
    path.write_bytes(b"changed externally")
    with pytest.raises(RevisionConflict):
        documents.save(ws, d)
