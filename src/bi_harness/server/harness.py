"""Session and document resources; no mutable process-wide 'current page'."""

from __future__ import annotations

import re
import uuid

from fastapi import APIRouter

from bi_harness.agent.job_manager import GLOBAL_JOB_MANAGER as jobs
from bi_harness.agent.llm_config import benchmark, catalog, save_provider
from bi_harness.agent.sessions import Journal
from bi_harness.core.errors import HarnessError
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import documents, external, models


class DocumentScope:
    # Route the existing canvas API through a request-local document binding.
    pattern = re.compile(
        r"^/api/projects/([^/]+)/documents/([a-f0-9]{32})"
        r"(/(?:overview|changes|widgets|canvas|relations|theme|query_all|export|agent|chat|catalog|sources|materialize"
        r"|files/(?:run-sql|run-python|preview-data|ingest-to-db))(?:/.*)?)$"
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
        return {"providers": catalog(ws, with_capabilities=True)}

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
        if sid == "new":
            raise HarnessError("请先创建会话")
        return Journal(ws.get_project(pid), sid).update(body)

    @api.get("/projects/{pid}/sessions/{sid}/events")
    def events(pid: str, sid: str, after: int = 0):
        return {"events": list(Journal(ws.get_project(pid), sid).events(after))}

    @api.post("/projects/{pid}/sessions/{sid}/queue")
    async def enqueue(pid: str, sid: str, body: dict):
        p = ws.get_project(pid)
        if body.get("document_id"):
            p = documents.document(p, body["document_id"])
        return jobs.enqueue(
            ws,
            p,
            sid,
            body.get("message", ""),
            body.get("permission_mode"),
            file_refs=body.get("file_refs", []),
            effort=body.get("effort"),
            filters=body.get("active_global_filters"),
            target_widget_id=body.get("target_widget_id"),
            target_subcard=body.get("target_subcard"),
            revision=body.get("revision"),
        )

    @api.delete("/projects/{pid}/sessions/{sid}/queue/{qid}")
    async def withdraw(pid: str, sid: str, qid: str):
        return jobs.withdraw(ws.get_project(pid), sid, qid)

    @api.post("/projects/{pid}/sessions/{sid}/queue/{qid}/send-now")
    async def send_queued_now(pid: str, sid: str, qid: str):
        return jobs.send_queued_now(ws, ws.get_project(pid), sid, qid)

    @api.post("/projects/{pid}/sessions/{sid}/steer")
    async def steer(pid: str, sid: str, body: dict):
        return jobs.steer(
            ws,
            ws.get_project(pid),
            sid,
            body.get("message", ""),
            file_refs=body.get("file_refs", []),
            document_id=body.get("document_id"),
        )

    @api.get("/projects/{pid}/documents")
    def listing(pid: str):
        return {"documents": documents.listing(ws.get_project(pid))}

    @api.get("/projects/{pid}/legacy/relations")
    def legacy_relations(pid: str):
        """Only used when the user explicitly chooses to import Studio 3.0 data."""
        p = ws.get_project(pid)
        if not p.is_initialized or not p.duckdb_path.is_file():
            return {"relations": []}
        return {"relations": documents.schema(p)}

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
        return documents.save(
            ws,
            documents.document(ws.get_project(pid), did),
            body.get("path"),
            body.get("revision"),
            body.get("datasets"),
        )

    @api.get("/projects/{pid}/documents/{did}/model")
    def model(pid: str, did: str):
        return models.describe(documents.document(ws.get_project(pid), did))

    @api.post("/projects/{pid}/documents/{did}/ingest")
    def ingest(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        source = DirectorySandbox(ws, d).resolve_safe_path(body.get("source", ""))
        return models.ingest(
            ws,
            d,
            str(source),
            body.get("table_name", ""),
            body.get("sheet_name"),
            body.get("mode", "replace"),
            body.get("revision"),
            source_table=body.get("source_table"),
            source_schema=body.get("source_schema"),
        )

    @api.get("/projects/{pid}/documents/{did}/external")
    def external_status(pid: str, did: str):
        return external.status(ws, documents.document(ws.get_project(pid), did))

    @api.post("/projects/{pid}/documents/{did}/external/inspect")
    def external_inspect(pid: str, did: str, body: dict):
        return external.inspect_source(ws, documents.document(ws.get_project(pid), did), body.get("path"))

    @api.post("/projects/{pid}/documents/{did}/external/add")
    def external_add(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        return external.add(ws, d, body.get("path"), body.get("tables"), body.get("revision"))

    @api.post("/projects/{pid}/documents/{did}/external/pack")
    def external_pack(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        return external.pack(ws, d, body.get("mode"), body.get("source_ids"), body.get("revision"))

    @api.post("/projects/{pid}/documents/{did}/external/refresh")
    def external_refresh(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        return external.refresh(ws, d, body.get("source_ids"), body.get("revision"))

    @api.post("/projects/{pid}/documents/{did}/external/relink")
    def external_relink(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        return external.relink(
            ws,
            d,
            source_id=body.get("source_id"),
            path=body.get("path"),
            directory=body.get("directory"),
            revision=body.get("revision"),
        )

    @api.post("/projects/{pid}/documents/{did}/views")
    def view(pid: str, did: str, body: dict):
        d = documents.document(ws.get_project(pid), did)
        return models.upsert(
            ws, d, body.get("view_name", ""), body.get("sql_text", ""), body.get("strict", False), body.get("revision")
        )

    @api.post("/projects/{pid}/documents/{did}/refresh")
    def refresh(pid: str, did: str, body: dict | None = None):
        return documents.refresh(documents.document(ws.get_project(pid), did), (body or {}).get("revision"))

    return api
