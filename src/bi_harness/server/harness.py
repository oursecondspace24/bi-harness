"""Session and document resources; no mutable process-wide 'current page'."""

from __future__ import annotations

import re
import uuid

from fastapi import APIRouter

from bi_harness.agent.job_manager import GLOBAL_JOB_MANAGER as jobs
from bi_harness.agent.llm_config import benchmark, catalog, save_provider
from bi_harness.agent.sessions import Journal
from bi_harness.core.errors import HarnessError
from bi_harness.page import documents


class DocumentScope:
    # Route the existing canvas API through a request-local document binding.
    pattern = re.compile(
        r"^/api/projects/([^/]+)/documents/([a-f0-9]{32})(/(?:overview|changes|widgets|canvas|relations|theme|query_all|export|agent|chat|catalog)(?:/.*)?)$"
    )

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        match = self.pattern.match(scope.get("path", ""))
        if not match:
            return await self.app(scope, receive, send)
        pid, did, rest = match.groups()
        token = documents.selected.set((pid, did))
        try:
            await self.app({**scope, "path": "/api/projects/" + pid + rest}, receive, send)
        finally:
            documents.selected.reset(token)


def router(ws):
    api = APIRouter(prefix="/api")

    @api.get("/llm/providers")
    def providers():
        return {"providers": catalog(ws)}

    @api.post("/llm/providers")
    def provider(body: dict):
        return save_provider(body)

    @api.post("/llm/benchmark")
    async def speed(body: dict):
        return await benchmark(ws, body.get("ref", ""))

    @api.get("/projects/{pid}/sessions")
    def sessions(pid: str):
        return {"sessions": Journal(ws.get_project(pid)).list()}

    @api.post("/projects/{pid}/sessions")
    def create(pid: str, body: dict):
        return Journal(ws.get_project(pid), uuid.uuid4().hex).update(body)

    @api.patch("/projects/{pid}/sessions/{sid}")
    def update(pid: str, sid: str, body: dict):
        return Journal(ws.get_project(pid), sid).update(body)

    @api.get("/projects/{pid}/sessions/{sid}/events")
    def events(pid: str, sid: str, after: int = 0):
        return {"events": list(Journal(ws.get_project(pid), sid).events(after))}

    @api.post("/projects/{pid}/sessions/{sid}/queue")
    async def enqueue(pid: str, sid: str, body: dict):
        p = ws.get_project(pid)
        if body.get("document_id"):
            p = documents.document(p, body["document_id"])
        return jobs.enqueue(ws, p, sid, body.get("message", ""), body.get("permission_mode"))

    @api.delete("/projects/{pid}/sessions/{sid}/queue/{qid}")
    async def withdraw(pid: str, sid: str, qid: str):
        return jobs.withdraw(ws.get_project(pid), sid, qid)

    @api.post("/projects/{pid}/sessions/{sid}/workers/{worker}/cancel")
    async def cancel_worker(pid: str, sid: str, worker: str, body: dict):
        job = jobs.get_job(pid, sid)
        if not job or job.job_id != body.get("job_id") or worker not in job.workers:
            raise HarnessError("任务已结束")
        job.workers[worker].cancel()
        return {"ok": True}

    @api.get("/projects/{pid}/documents")
    def listing(pid: str):
        return {"documents": documents.listing(ws.get_project(pid))}

    @api.post("/projects/{pid}/documents")
    def create_draft(pid: str, body: dict):
        return documents.create_draft(
            ws,
            ws.get_project(pid),
            body.get("title"),
            body.get("datasets", []),
            body.get("widgets"),
            body.get("legacy", False),
        )

    @api.post("/documents/open")
    def open_file(body: dict):
        return documents.open_file(
            ws, body["path"], ws.get_project(body["project_id"]) if body.get("project_id") else None
        )

    @api.post("/projects/{pid}/documents/{did}/save")
    def save(pid: str, did: str, body: dict):
        return documents.save(ws, documents.document(ws.get_project(pid), did), body.get("path"), body.get("revision"))

    @api.post("/projects/{pid}/documents/{did}/refresh")
    def refresh(pid: str, did: str):
        return documents.refresh(documents.document(ws.get_project(pid), did))

    return api
