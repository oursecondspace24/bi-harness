"""Local FastAPI server with SSE live hot-reload, semantic query API, HITL gate, Scoped Patch & Export."""

from __future__ import annotations

import asyncio
import hmac
import json
import mimetypes
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from ipaddress import ip_address
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qs, quote, urlsplit

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    Response,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from bi_harness import __version__
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.agent.compactor import compact_chat_history, estimate_context_usage
from bi_harness.agent.job_manager import GLOBAL_JOB_MANAGER
from bi_harness.agent.llm_config import (
    context_window_ref,
    fetch_remote_models,
    get_public_llm_status,
    model_ref,
    resolve_effective_llm_config,
    save_llm_settings,
    test_llm_connection,
)
from bi_harness.agent.mcp_client import discover_mcp_server_tools, get_cached_mcp_tools
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.agent.runner import run_btw_question
from bi_harness.agent.sessions import Journal, permission
from bi_harness.assets.manager import VALID_IMAGE_TAGS, AssetManager
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import GLOBAL_EVENT_BUS, emit_event, take_document_preview
from bi_harness.core.global_config import (
    get_bih_home,
    list_recent_workspaces,
    load_global_settings,
    load_mcp_servers,
    load_ui_state,
    remove_recent_workspace,
    save_global_settings,
    save_mcp_servers,
    save_ui_state,
)
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import (
    Workspace,
    ensure_project_runtime_initialized,
    utc_now_iso,
)
from bi_harness.data.duckdb_conn import (
    list_relations,
    open_project_db,
)
from bi_harness.data.ingest import ingest_data
from bi_harness.doc.manager import DataDocManager
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page import changes, documents, models
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.server import composer, html_cards, studio
from bi_harness.server.canvas import router as canvas_router
from bi_harness.server.harness import DocumentScope
from bi_harness.server.harness import router as harness_router
from bi_harness.server.preview import preview_router
from bi_harness.skills.manager import SkillManager
from bi_harness.skills import downloads
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views


class NotifyPayload(BaseModel):
    type: str
    payload: dict[str, Any] = {}


class QueryRequest(BaseModel):
    active_global_filters: dict[str, Any] = {}


class GateApproveRequest(BaseModel):
    decisions: dict[str, Any] = {}
    approved_by: str = "analyst"
    skipped: bool = False
    note: str = ""


class ChatTurnRequest(BaseModel):
    message: str
    image_ids: list[str] = []
    llm_config: dict[str, Any] | None = None


class ExploreCardRequest(BaseModel):
    kind: str
    title: str
    payload: dict[str, Any]
    subtitle: str = ""
    source_ref: str = ""
    card_id: str | None = None


class MaterializeAndPromoteRequest(BaseModel):
    specs: list[dict[str, Any]] = []
    unlock_phase_2: bool = True
    decisions: dict[str, Any] = {}
    note: str = ""


class AssetNotesRequest(BaseModel):
    tag: str | None = None
    caption: str | None = None
    extracted_notes: str | None = None
    pin_to_memory: bool = False


class MemoryManualUpdateRequest(BaseModel):
    manual_notes: str


class CaliberUpsertRequest(BaseModel):
    metric: str
    confirmed_formula: str = ""
    candidates: list[dict[str, Any]] | None = None
    diff_summary: str = ""
    status: str = "draft"
    source_ref: str = ""
    caliber_id: str | None = None


class MemoryNoteCreateRequest(BaseModel):
    title: str
    content: str
    tags: list[str] = []
    source_ref: str = ""


class ExportRequest(BaseModel):
    active_global_filters: dict[str, Any] | None = None
    mode: str = "snapshot"
    with_lineage: bool = True
    wasm_runtime: str = "inline"
    allow_pii: bool = False


class ThemeSwitchRequest(BaseModel):
    theme: str


class ProposalDecisionRequest(BaseModel):
    reviewer: str = "analyst"
    reason: str = ""


class ProjectCreateRequest(BaseModel):
    project_id: str
    title: str | None = None
    description: str = ""


class OpenFolderRequest(BaseModel):
    path: str
    initialize: bool = False


class BrowseDirsRequest(BaseModel):
    path: str = ""


class FileWriteRequest(BaseModel):
    revision: str | None = None
    create: bool = False
    path: str
    content: str


class FilePathRequest(BaseModel):
    path: str


class DataPreviewRequest(BaseModel):
    path: str
    sheet: str | None = None
    limit: int = 100


class RunSqlRequest(BaseModel):
    sql: str
    limit: int = 500
    read_only: bool = False
    file_preview: bool = False


class RunPythonRequest(BaseModel):
    code: str = ""
    path: str | None = None
    timeout_sec: int = 60


class IngestFolderFileRequest(BaseModel):
    path: str
    table_name: str
    sheet: str | None = None
    mode: str = "replace"


class RevealRequest(BaseModel):
    path: str = ""
    target: str = "finder"  # finder | vscode


class FolderSettingsRequest(BaseModel):
    inherit_global_calibers: bool | None = None
    permission_mode: str | None = None
    initialize: bool = False


class StreamChatRequest(BaseModel):
    message: str
    image_ids: list[str] = []
    llm_config: dict[str, Any] | None = None
    permission_mode: str | None = None
    mode: str = "full"


class ApprovalDecisionRequest(BaseModel):
    decision: str  # allow_once | allow_category_session | reject
    feedback: str = ""


class CreateMultiDirWorkspaceRequest(BaseModel):
    title: str
    dirs: list[str]
    description: str = ""


class UpdateExtraDirsRequest(BaseModel):
    extra_dirs: list[str]


class CatalogUpsertRequest(BaseModel):
    spec: dict[str, Any]
    scope: str = "global"  # global | project
    project_id: str | None = None


class CatalogApplyModuleRequest(BaseModel):
    module_id: str
    section: str | None = None
    section_title: str | None = None
    id_prefix: str = ""
    param_overrides: dict[str, str] = {}


class AgentStartRequest(BaseModel):
    file_refs: list[str] = []
    effort: str | None = None
    target_widget_id: str | None = None
    target_subcard: dict[str, Any] | None = None
    revision: str | None = None
    active_global_filters: dict[str, Any] = {}
    session_id: str = "default"
    message: str
    image_ids: list[str] = []
    llm_config: dict[str, Any] | None = None
    permission_mode: str | None = None
    command_mode: str | None = None  # normal | plan | grill | goal
    mode: str = "full"


class AgentAnswerRequest(BaseModel):
    prompt_id: str | None = None
    answer: dict[str, Any] = {}


class BtwRequest(BaseModel):
    question: str
    llm_config: dict[str, Any] | None = None
    planner: str | None = None
    effort: str | None = None


class CompactRequest(BaseModel):
    focus_note: str = ""
    llm_config: dict[str, Any] | None = None
    keep_recent: int = 4


class PreviewTicketRequest(BaseModel):
    project_id: str
    kind: Literal["export", "doc", "file"]
    filename: str | None = None
    doc_id: str | None = None
    path: str | None = None
    download: bool = False


_ALLOWED_EXPLICIT_ORIGINS = frozenset(
    {
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    }
)
_UPLOAD_PATH_RE = re.compile(r"^/api/projects/[^/]+(?:/documents/[a-f0-9]{32})?/(?:sources|assets|files)/upload$")
_HTML_NO_QUERY_TOKEN_RE = re.compile(
    r"^/api/projects/[^/]+(?:/documents/[a-f0-9]{32})?/(?:files/raw|exports/[^/]+|docs/[^/]+/preview)$"
)
_PREVIEW_TICKET_TTL_SEC = 180.0
_PREVIEW_TICKET_MAX = 128


@dataclass(frozen=True)
class _PreviewTicket:
    project_id: str
    kind: str
    safe_name: str
    target_path: Path | None
    doc_id: str | None
    download: bool
    expires_at: float


def _extract_host(raw: str) -> str:
    raw = raw.strip().lower()
    if not raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        return raw[1:end] if end != -1 else raw
    return raw.split(":", 1)[0]


def _normalize_netloc(scheme: str, netloc: str) -> str:
    netloc = netloc.strip().lower()
    if scheme == "http" and netloc.endswith(":80"):
        return netloc[:-3]
    if scheme == "https" and netloc.endswith(":443"):
        return netloc[:-4]
    return netloc


def _is_allowed_host(scope: dict[str, Any], host_header: str) -> bool:
    host = _extract_host(host_header)
    if host in ("127.0.0.1", "localhost", "::1"):
        return True
    client = scope.get("client")
    client_host = str(client[0]) if client else ""
    server = scope.get("server")
    if host == "testserver" and client_host == "testclient":
        return True
    if server and server[1] is None and host == str(server[0]).lower():
        return True
    return False


def _is_allowed_origin(origin: str, host_header: str, req_scheme: str) -> bool:
    cleaned = origin.strip().lower().rstrip("/")
    if not cleaned or cleaned == "null":
        return False
    if cleaned in _ALLOWED_EXPLICIT_ORIGINS:
        return True
    parsed = urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    return _normalize_netloc(parsed.scheme, parsed.netloc) == _normalize_netloc(req_scheme, host_header)


def _is_loopback_client(request: Request) -> bool:
    host = request.client.host if request.client else ""
    if host == "testclient":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def _preview_csp(html_sample: bytes | str = "") -> str:
    text = html_sample.decode("utf-8", errors="ignore") if isinstance(html_sample, bytes) else html_sample
    cdn = " https://cdn.jsdelivr.net" if "cdn.jsdelivr.net" in text else ""
    return (
        "sandbox allow-scripts allow-downloads allow-popups; "
        "default-src 'none'; "
        f"script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:{cdn}; "
        f"worker-src blob:{cdn}; "
        f"style-src 'unsafe-inline'{cdn}; "
        "img-src data: blob:; "
        f"font-src data:{cdn}; "
        f"connect-src data: blob:{cdn}; "
        "frame-src 'none'; object-src 'none'; base-uri 'none'"
    )


def _preview_headers(html_sample: bytes | str = "") -> dict[str, str]:
    return {
        "Content-Security-Policy": _preview_csp(html_sample),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
    }


class _LocalSecurityMiddleware:
    """Block DNS rebinding, cross-origin CSRF, and CORS-simple non-JSON POSTs on local API routes."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        method = str(scope.get("method") or "GET").upper()
        if method == "OPTIONS":
            return await self.app(scope, receive, send)
        path = str(scope.get("path") or "")
        headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers") or []}
        host_header = headers.get("host", "")
        if not _is_allowed_host(scope, host_header):
            resp = JSONResponse(status_code=403, content={"error": True, "message": "Forbidden host header"})
            await resp(scope, receive, send)
            return

        is_mutating = method in ("POST", "PUT", "PATCH", "DELETE")
        if path.startswith("/api/") or is_mutating:
            origin = headers.get("origin")
            req_scheme = str(scope.get("scheme") or "http").lower()
            if origin is not None and not _is_allowed_origin(origin, host_header, req_scheme):
                resp = JSONResponse(status_code=403, content={"error": True, "message": "Forbidden origin"})
                await resp(scope, receive, send)
                return
            sec_fetch_site = headers.get("sec-fetch-site", "").strip().lower()
            if is_mutating and sec_fetch_site == "cross-site":
                if not origin or not _is_allowed_origin(origin, host_header, req_scheme):
                    resp = JSONResponse(
                        status_code=403, content={"error": True, "message": "Forbidden cross-site request"}
                    )
                    await resp(scope, receive, send)
                    return

        if method in ("POST", "PUT", "PATCH") and path.startswith("/api/") and not _UPLOAD_PATH_RE.match(path):
            raw_ct = headers.get("content-type", "")
            ct = raw_ct.split(";", 1)[0].strip().lower()
            content_len = headers.get("content-length", "").strip()
            has_body = bool(headers.get("transfer-encoding")) or (content_len.isdigit() and int(content_len) > 0)
            if ct:
                if ct != "application/json" and not ct.endswith("+json"):
                    resp = JSONResponse(
                        status_code=415,
                        content={"error": True, "message": "Content-Type must be application/json"},
                    )
                    await resp(scope, receive, send)
                    return
            elif has_body:
                resp = JSONResponse(
                    status_code=415,
                    content={"error": True, "message": "Content-Type must be application/json"},
                )
                await resp(scope, receive, send)
                return

        return await self.app(scope, receive, send)


class _SidecarAuthMiddleware:
    """Require constant-time sidecar Bearer token on /api/*; forbid ?token= on HTML endpoints."""

    def __init__(self, app, token: str):
        self.app = app
        self.token = token

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        method = str(scope.get("method") or "GET").upper()
        path = str(scope.get("path") or "")
        if method == "OPTIONS" or path == "/api/health" or not path.startswith("/api/"):
            return await self.app(scope, receive, send)
        headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers") or []}
        hdr = headers.get("authorization", "")
        bearer = hdr[7:].strip() if hdr.lower().startswith("bearer ") else ""
        bearer_ok = bool(bearer) and hmac.compare_digest(bearer, self.token)
        query_ok = False
        if not bearer_ok and method in ("GET", "HEAD") and not _HTML_NO_QUERY_TOKEN_RE.match(path):
            qs = parse_qs((scope.get("query_string") or b"").decode("latin1"), keep_blank_values=False)
            qtok = (qs.get("token") or [""])[0]
            query_ok = bool(qtok) and hmac.compare_digest(qtok, self.token)
        if not bearer_ok and not query_ok:
            resp = JSONResponse(status_code=401, content={"error": True, "message": "Unauthorized sidecar token"})
            await resp(scope, receive, send)
            return
        return await self.app(scope, receive, send)


def _context_usage_model(ws: Workspace, planner_ref: str, fallback_model: str = "") -> tuple[str, str | None]:
    selection = model_ref(planner_ref) if planner_ref else {}
    cfg = resolve_effective_llm_config(ws, selection or None)
    model_id = str(selection.get("model") or (cfg.model if cfg else fallback_model) or "")
    configured_ref = planner_ref if selection.get("provider_id") else context_window_ref(cfg)
    return model_id, configured_ref


def create_app(
    workspace: Workspace | None = None, *, auth_token: str | None = None, initial_folder: str | None = None
) -> FastAPI:
    ws = workspace or Workspace()
    effective_token = auth_token if auth_token is not None else os.environ.get("BIH_AUTH_TOKEN", "").strip()
    app = FastAPI(title="BI Harness Studio", version=__version__)

    app.include_router(studio.router(ws, initial_folder))
    app.include_router(composer.router(ws))
    app.include_router(downloads.router(ws))
    app.include_router(canvas_router(ws))
    app.include_router(harness_router(ws))
    app.include_router(preview_router())
    app.include_router(html_cards.router(ws))
    app.add_middleware(DocumentScope)
    if effective_token:
        app.add_middleware(_SidecarAuthMiddleware, token=effective_token)
    app.add_middleware(_LocalSecurityMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    preview_tickets: dict[str, _PreviewTicket] = {}
    preview_tickets_lock = threading.Lock()

    def _prune_preview_tickets(now: float) -> None:
        expired = [k for k, v in preview_tickets.items() if v.expires_at <= now]
        for k in expired:
            preview_tickets.pop(k, None)
        while len(preview_tickets) >= _PREVIEW_TICKET_MAX:
            oldest = next(iter(preview_tickets))
            preview_tickets.pop(oldest, None)

    @app.exception_handler(HarnessError)
    async def harness_error_handler(_request: Request, exc: HarnessError):
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())

    # --- Internal CLI->Server SSE notify bridge ---
    @app.post("/api/internal/notify")
    async def internal_notify(body: NotifyPayload):
        GLOBAL_EVENT_BUS.publish_sync(body.type, body.payload)
        return {"ok": True}

    @app.get("/api/events")
    async def sse_events(request: Request, project_id: str = "", session_id: str = ""):
        queue = GLOBAL_EVENT_BUS.subscribe()
        connected_at = time.time()

        async def event_stream():
            scoped = bool(project_id and session_id)
            next_preview = time.monotonic()
            next_keepalive = next_preview + 20
            try:
                yield f"data: {json.dumps({'type': 'connected', 'at': utc_now_iso()})}\n\n"
                while True:
                    if await request.is_disconnected():
                        break
                    if scoped and time.monotonic() >= next_preview:
                        next_preview = time.monotonic() + 0.5
                        preview = await asyncio.to_thread(
                            take_document_preview, ws, project_id, session_id, connected_at
                        )
                        if preview:
                            yield f"data: {json.dumps(preview)}\n\n"
                    try:
                        ev = await asyncio.wait_for(queue.get(), timeout=0.5 if scoped else 20.0)
                        yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                    except asyncio.TimeoutError:
                        if time.monotonic() >= next_keepalive:
                            next_keepalive = time.monotonic() + 20
                            yield ": keepalive\n\n"
            finally:
                GLOBAL_EVENT_BUS.unsubscribe(queue)

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    # --- Workspace / Projects / Schemas / Skills ---
    @app.get("/api/health")
    def health():
        return {
            "status": "ok",
            "workspace": str(ws.root),
            "builtin_llm_configured": resolve_effective_llm_config(ws) is not None,
        }

    # --- Built-in LLM Provider Configuration ---
    @app.get("/api/llm/config")
    def api_get_llm_config():
        return get_public_llm_status(ws)

    @app.post("/api/llm/config")
    async def api_save_llm_config(request: Request):
        body = await request.json()
        return save_llm_settings(ws, body if isinstance(body, dict) else {})

    @app.post("/api/llm/models")
    async def api_fetch_llm_models(request: Request):
        try:
            body = await request.json()
        except Exception:
            body = {}
        return await fetch_remote_models(ws, body if isinstance(body, dict) and body else None)

    @app.post("/api/llm/test")
    async def api_test_llm(request: Request):
        try:
            body = await request.json()
        except Exception:
            body = {}
        return await test_llm_connection(ws, body if isinstance(body, dict) and body else None)

    @app.get("/api/schemas")
    def api_schemas():
        return list_all_schemas()

    @app.get("/api/schemas/{block_type}")
    def api_schema_block(block_type: str):
        return get_block_schema(block_type)

    @app.get("/api/skills")
    def api_skills():
        return {"skills": SkillManager(ws).list_skills()}

    @app.get("/api/projects")
    def api_projects():
        return {"projects": ws.list_projects()}

    @app.post("/api/projects")
    def api_create_project(body: ProjectCreateRequest):
        p = ws.init_project(body.project_id, title=body.title, description=body.description)
        emit_event(ws, "project_created", {"project_id": p.project_id})
        return {"status": "ok", "project_id": p.project_id}

    @app.get("/api/projects/{project_id}/overview")
    async def api_project_overview(project_id: str, session_id: str = "default"):
        p = ws.get_project(project_id)
        journal = Journal(p, session_id)
        # Journal replay, catalog and DuckDB reads must not block another session's SSE stream.
        # Retry once if a turn started, completed or created a document during those reads.
        job = GLOBAL_JOB_MANAGER.get_job_summary(project_id, session_id)
        for _ in range(2):
            view = await asyncio.to_thread(journal.snapshot)
            if view["unfinished"] and not GLOBAL_JOB_MANAGER.get_job(project_id, session_id):
                await asyncio.to_thread(journal.interrupt_unfinished, view["unfinished"])
                view = await asyncio.to_thread(journal.snapshot)
            data = await asyncio.to_thread(_project_snapshot, p, journal, view)
            previous, job = job, GLOBAL_JOB_MANAGER.get_job_summary(project_id, session_id)
            if all((previous or {}).get(k) == (job or {}).get(k) for k in ("job_id", "status", "document_id")):
                break
        data["active_job"] = job
        data["pending_approvals"] = GLOBAL_APPROVAL_BROKER.list_pending(project_id, session_id)
        return data

    def _project_snapshot(p, journal, view):
        # A session binding survives hiding the preview and a full restart. Explicit document
        # routes (including a switch in progress) must win over the journal's previous selection.
        if not p.document_id and journal.sid != "new":
            bound = view["meta"].get("document_id")
            if bound and (p.runtime_dir / "documents" / bound / "local.json").is_file():
                p = documents.document(p, bound)
        sm = StateManager(p)
        pm = PageManager(ws, p)
        relations: list[dict[str, Any]] = []
        views: list[dict[str, Any]] = []
        if (p.document_id or p.layout == "legacy") and p.duckdb_path.exists():
            with open_project_db(p, read_only=True) as con:
                relations = list_relations(con)
            views = list_views(p)
        lineage = (
            json.loads(p.lineage_path.read_text(encoding="utf-8"))
            if p.lineage_path.exists()
            else {"nodes": [], "edges": []}
        )
        chat_history = view["messages"]
        effective, origin = permission(p)
        mt_path = p.metric_tree_path
        metric_tree = json.loads(mt_path.read_text(encoding="utf-8")) if mt_path.exists() else None
        data_docs = DataDocManager(ws, p).list_docs() if p.is_initialized and p.docs_dir.exists() else []
        initialized = p.is_initialized
        sources = SourceManager(ws, p).list_sources() if (initialized or p.sources_manifest_path.exists()) else []
        assets = AssetManager(ws, p).list_assets() if (initialized or p.assets_manifest_path.exists()) else []
        explore_cards = ExploreManager(ws, p).list_cards() if (initialized or p.explore_cards_path.exists()) else []
        memory_data = (
            ProjectMemoryManager(ws, p).read_memory()
            if (initialized or p.memory_md_path.exists() or p.calibers_path.exists())
            else {"memory_md": "", "manual_notes": "", "calibers": [], "notes": []}
        )
        cursor = changes.cursor(p)
        page = pm.inspect_page().get("page")
        sys_prompt_prev = build_system_prompt(ws, p)
        llm_status = get_public_llm_status(ws)
        model_id, context_ref = _context_usage_model(
            ws,
            str(view["meta"].get("planner") or ""),
            str(llm_status.get("model") or ""),
        )
        ctx_usage = estimate_context_usage(
            sys_prompt_prev,
            view["history"],
            model_id=model_id,
            model_ref=context_ref,
        )
        state = sm.load_state()
        boards = documents.listing(p)
        standalone = studio.standalone(p.root)
        if standalone and boards:
            state["title"] = Path(boards[0]["path"]).name or boards[0]["title"]
        return {
            "project_id": p.project_id,
            "standalone": standalone,
            "folder_path": str(p.root),
            "extra_dirs": [str(d) for d in p.extra_roots],
            "layout": p.layout,
            "initialized": initialized,
            "legacy_page_available": initialized and (p.root / "page.json").is_file(),
            "state": state,
            "decisions": sm.get_decisions(),
            "patch_lock": sm.get_patch_lock(),
            "page": page,
            "change_cursor": cursor,
            "metadata_revision": changes.metadata_revision(page),
            "revisions": changes.revisions(page),
            "history": changes.history_state(p),
            "catalog": CatalogManager(ws, p).list_all(),
            "metric_tree": metric_tree,
            "data_docs": data_docs,
            "relations": relations,
            "views": views,
            "skills": SkillManager(ws, p).list_skills(),
            "sources": sources,
            "assets": assets,
            "image_tags": VALID_IMAGE_TAGS,
            "explore_cards": explore_cards,
            "memory": memory_data,
            "lineage": lineage,
            "chat_history": chat_history,
            "session": view["meta"],
            "sessions": journal.list(current=view),
            "queued": view["queued"],
            "default_send_mode": load_global_settings()["default_send_mode"],
            "document_id": p.document_id,
            "documents": boards,
            "permission": effective,
            "permission_source": origin,
            "context_usage": ctx_usage,
            "system_prompt_preview": sys_prompt_prev,
            "builtin_llm_configured": llm_status["configured"],
            "llm_status": llm_status,
        }

    # --- V2 Explore-Stage Sources (Zero-Table Preview) & BI Materialization ---
    @app.get("/api/projects/{project_id}/sources")
    def api_list_sources(project_id: str):
        p = ws.get_project(project_id)
        return {"sources": SourceManager(ws, p).list_sources()}

    @app.post("/api/projects/{project_id}/sources/upload")
    async def api_upload_source(
        project_id: str,
        file: UploadFile = File(...),
        description: str = Form(""),
    ):
        p = ws.get_project(project_id)
        data = await file.read()
        entry = SourceManager(ws, p).add_uploaded_file(
            filename=file.filename or "upload.csv",
            data_bytes=data,
            description=description,
        )
        return {"status": "ok", "source": entry}

    @app.get("/api/projects/{project_id}/sources/{source_id}/preview")
    def api_preview_source(
        project_id: str,
        source_id: str,
        sheet: str | None = None,
        limit: int = 80,
        offset: int = 0,
    ):
        p = ws.get_project(project_id)
        return SourceManager(ws, p).preview_source(source_id=source_id, sheet=sheet, limit=limit, offset=offset)

    @app.post("/api/projects/{project_id}/materialize")
    def api_materialize_and_promote(project_id: str, body: MaterializeAndPromoteRequest):
        p = ws.get_project(project_id)
        if p.document_id and body.specs:
            mat_res = models.materialize(ws, p, body.specs)
        elif body.specs and p.layout == "folder":
            raise HarnessError("请先选择看板，再导入数据。")
        else:
            mat_res = SourceManager(ws, p).materialize_sources(body.specs) if body.specs else {"materialized": []}
        gate_res = None
        if body.unlock_phase_2 and not p.document_id:
            gate_res = StateManager(p).approve_gate(
                decisions=body.decisions,
                approved_by="analyst",
                skipped=False,
                note=body.note or "BI 建表向导确认口径并物化数据源",
            )
            ProjectMemoryManager(ws, p).refresh_memory_md()
            emit_event(ws, "gate_changed", {"project_id": project_id, "phase": "phase_2_modeling"})
        return {"status": "ok", "materialized": mat_res.get("materialized", []), "gate": gate_res}

    # --- V2 Zero-Table Explore Feed ---
    @app.get("/api/projects/{project_id}/explore/cards")
    def api_list_explore_cards(project_id: str):
        p = ws.get_project(project_id)
        return {"cards": ExploreManager(ws, p).list_cards()}

    @app.post("/api/projects/{project_id}/explore/cards")
    def api_render_explore_card(project_id: str, body: ExploreCardRequest):
        p = ws.get_project(project_id)
        return ExploreManager(ws, p).render_card(
            kind=body.kind,
            title=body.title,
            payload=body.payload,
            subtitle=body.subtitle,
            source_ref=body.source_ref,
            card_id=body.card_id,
        )

    @app.delete("/api/projects/{project_id}/explore/cards/{card_id}")
    def api_delete_explore_card(project_id: str, card_id: str):
        p = ws.get_project(project_id)
        return ExploreManager(ws, p).delete_card(card_id)

    @app.post("/api/projects/{project_id}/explore/cards/{card_id}/pin")
    def api_pin_explore_card(project_id: str, card_id: str):
        p = ws.get_project(project_id)
        return ExploreManager(ws, p).pin_card_to_memory(card_id)

    # --- V2 Persistent Multimodal Image Assets ---
    @app.get("/api/projects/{project_id}/assets")
    def api_list_assets(project_id: str, tag: str | None = None):
        p = ws.get_project(project_id)
        return {"assets": AssetManager(ws, p).list_assets(tag=tag), "tags": VALID_IMAGE_TAGS}

    @app.post("/api/projects/{project_id}/assets/upload")
    async def api_upload_image_asset(
        project_id: str,
        file: UploadFile = File(...),
        tag: str = Form("other"),
        caption: str = Form(""),
        extracted_notes: str = Form(""),
    ):
        p = ws.get_project(project_id)
        data = await file.read()
        entry = AssetManager(ws, p).save_image(
            filename=file.filename or "pasted_image.png",
            data_bytes=data,
            tag=tag,
            caption=caption,
            extracted_notes=extracted_notes,
        )
        return {"status": "ok", "asset": entry}

    @app.get("/api/projects/{project_id}/assets/{asset_id}/file")
    def api_serve_asset_file(project_id: str, asset_id: str):
        p = ws.get_project(project_id)
        path, mime = AssetManager(ws, p).get_asset_path(asset_id)
        return FileResponse(path, media_type=mime)

    @app.post("/api/projects/{project_id}/assets/{asset_id}/notes")
    def api_update_asset_notes(project_id: str, asset_id: str, body: AssetNotesRequest):
        p = ws.get_project(project_id)
        return {
            "status": "ok",
            "asset": AssetManager(ws, p).update_asset_notes(
                asset_id=asset_id,
                tag=body.tag,
                caption=body.caption,
                extracted_notes=body.extracted_notes,
                pin_to_memory=body.pin_to_memory,
            ),
        }

    # --- V2 Three-Tier Project Memory & Cross-Project Search ---
    @app.get("/api/projects/{project_id}/memory")
    def api_read_memory(project_id: str):
        p = ws.get_project(project_id)
        return ProjectMemoryManager(ws, p).read_memory()

    @app.post("/api/projects/{project_id}/memory/manual")
    def api_update_manual_memory(project_id: str, body: MemoryManualUpdateRequest):
        p = ws.get_project(project_id)
        return ProjectMemoryManager(ws, p).update_manual_notes(body.manual_notes)

    @app.post("/api/projects/{project_id}/memory/calibers")
    def api_upsert_caliber(project_id: str, body: CaliberUpsertRequest):
        p = ws.get_project(project_id)
        return {
            "status": "ok",
            "caliber": ProjectMemoryManager(ws, p).upsert_caliber(
                metric=body.metric,
                confirmed_formula=body.confirmed_formula,
                candidates=body.candidates,
                diff_summary=body.diff_summary,
                status=body.status,
                source_ref=body.source_ref,
                caliber_id=body.caliber_id,
            ),
        }

    @app.post("/api/projects/{project_id}/memory/calibers/{caliber_id}/promote")
    def api_promote_caliber(project_id: str, caliber_id: str):
        p = ws.get_project(project_id)
        return ProjectMemoryManager(ws, p).promote_caliber_to_shared(caliber_id)

    @app.post("/api/projects/{project_id}/memory/notes")
    def api_add_memory_note(project_id: str, body: MemoryNoteCreateRequest):
        p = ws.get_project(project_id)
        return {
            "status": "ok",
            "note": ProjectMemoryManager(ws, p).add_note(
                title=body.title, content=body.content, tags=body.tags, source_ref=body.source_ref
            ),
        }

    @app.get("/api/memory/search")
    def api_memory_search(q: str, project_id: str | None = None):
        return search_workspace_memory(ws, q, project_id=project_id)

    # --- Widget Query Execution (Global Filter Pushdown) ---
    @app.post("/api/projects/{project_id}/widgets/{widget_id}/query")
    def api_query_widget(project_id: str, widget_id: str, body: QueryRequest):
        p = ws.get_project(project_id)
        pm = PageManager(ws, p)
        try:
            return pm.query_widget_data(widget_id, body.active_global_filters)
        except HarnessError:
            raise
        except Exception as exc:
            raise HarnessError(str(exc)) from exc

    @app.post("/api/projects/{project_id}/query_all")
    def api_query_all_widgets(project_id: str, body: QueryRequest):
        p = ws.get_project(project_id)
        pm = PageManager(ws, p)
        insp = pm.inspect_page()
        page = insp.get("page")
        if not page:
            return {"results": {}}
        from bi_harness.page import documents, external

        missing = documents.info(p)["missing"] if p.document_id else []
        results: dict[str, Any] = {}
        with open_project_db(p, read_only=True, attach_scratch=True) as con:
            for w in page.get("widgets", []):
                try:
                    results[w["id"]] = external.missing_result(w, missing) or pm.query_widget_data(
                        w["id"], body.active_global_filters, con=con, candidate=w, snapshot=page
                    )
                except Exception as exc:
                    results[w["id"]] = {"widget_id": w["id"], "error": str(exc)}
        return {"results": results}

    @app.post("/api/projects/{project_id}/theme")
    def api_switch_theme(project_id: str, body: ThemeSwitchRequest):
        p = ws.get_project(project_id)
        return PageManager(ws, p).set_theme(body.theme)

    # --- Phase 1 -> Phase 2 Gate Approval ---
    @app.post("/api/projects/{project_id}/gate/approve")
    def api_gate_approve(project_id: str, body: GateApproveRequest):
        p = ws.get_project(project_id)
        res = StateManager(p).approve_gate(
            decisions=body.decisions,
            approved_by=body.approved_by,
            skipped=body.skipped,
            note=body.note,
        )
        emit_event(ws, "gate_changed", {"project_id": project_id, "phase": "phase_2_modeling"})
        return {"status": "ok", **res}

    # Recovery only: allow a user to clear old Studio 2 project locks.
    @app.post("/api/projects/{project_id}/patch/release")
    def api_patch_release(project_id: str):
        p = ws.get_project(project_id)
        with changes.database(p, write=True):
            lock = StateManager(p).get_patch_lock()
            running = GLOBAL_JOB_MANAGER.get_job(project_id)
            if (
                lock
                and lock.get("turn_id")
                and running
                and lock["turn_id"] == running.job_id
                and not running.finished_at
            ):
                raise HarnessError("请先停止当前任务。")
            res = StateManager(p).release_patch_lock(summary="Released manually from GUI")
        emit_event(ws, "patch_lock_changed", {"project_id": project_id, "lock": None})
        return {"status": "ok", "released": res}

    # --- Built-in Optional Multimodal Chat Turn (Full persistent history) ---
    @app.post("/api/projects/{project_id}/chat")
    async def api_chat(project_id: str, body: ChatTurnRequest, session_id: str = "default"):
        job = GLOBAL_JOB_MANAGER.start_job(
            ws,
            ws.get_project(project_id),
            message=body.message,
            image_ids=body.image_ids,
            llm_config=body.llm_config,
            session_id=session_id,
        )
        await job.task
        return job.events[-1]

    # --- Shared Context Governance ---
    @app.get("/api/context/index")
    def api_context_index():
        return ContextManager(ws).read_index()

    @app.get("/api/context/proposals")
    def api_context_proposals(status: str | None = None):
        return {"proposals": ContextManager(ws).list_proposals(status=status)}

    @app.post("/api/context/proposals/{proposal_id}/approve")
    def api_context_approve(proposal_id: str, body: ProposalDecisionRequest):
        return ContextManager(ws).approve_proposal(proposal_id, reviewer=body.reviewer)

    @app.post("/api/context/proposals/{proposal_id}/reject")
    def api_context_reject(proposal_id: str, body: ProposalDecisionRequest):
        return ContextManager(ws).reject_proposal(proposal_id, reason=body.reason)

    # --- Static HTML Export & Download ---
    @app.post("/api/projects/{project_id}/export")
    def api_export(project_id: str, body: ExportRequest):
        p = ws.get_project(project_id)
        return export_page(
            ws,
            p,
            mode=body.mode,
            with_lineage=body.with_lineage,
            wasm_runtime=body.wasm_runtime,
            allow_pii=body.allow_pii,
            active_global_filters=body.active_global_filters,
        )

    @app.get("/api/projects/{project_id}/exports/{filename}")
    def api_download_export(project_id: str, filename: str, preview: bool = False):
        p = ws.get_project(project_id)
        safe_name = Path(filename).name
        target = p.exports_dir / safe_name
        if not target.exists():
            alt = p.artifacts_dir / "exports" / safe_name
            if alt.exists():
                target = alt
        if not target.exists():
            raise HTTPException(status_code=404, detail="Export file not found")
        if preview:
            sample = target.read_bytes()[:65536]
            return FileResponse(target, media_type="text/html", headers=_preview_headers(sample))
        return FileResponse(
            target,
            media_type="text/html",
            filename=safe_name,
            headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
        )

    @app.post("/api/preview-tickets")
    def api_create_preview_ticket(body: PreviewTicketRequest):
        p = ws.get_project(body.project_id)
        target_path: Path | None = None
        doc_id: str | None = None
        safe_name = "preview.html"
        if body.kind == "export":
            if not body.filename:
                raise HTTPException(status_code=400, detail="Missing filename")
            safe_name = Path(body.filename).name
            target = p.exports_dir / safe_name
            if not target.exists():
                alt = p.artifacts_dir / "exports" / safe_name
                if alt.exists():
                    target = alt
            if not target.is_file():
                raise HTTPException(status_code=404, detail="Export file not found")
            target_path = target.resolve()
        elif body.kind == "doc":
            if not body.doc_id:
                raise HTTPException(status_code=400, detail="Missing doc_id")
            DataDocManager(ws, p).inspect_doc(body.doc_id)
            doc_id = body.doc_id
            safe_name = f"{Path(body.doc_id).name}.html"
        elif body.kind == "file":
            if not body.path:
                raise HTTPException(status_code=400, detail="Missing path")
            target = DirectorySandbox(ws, p).resolve_safe_path(body.path)
            if not target.is_file():
                raise HTTPException(status_code=404, detail=f"File not found: {body.path}")
            target_path = target.resolve()
            safe_name = target.name
        ticket = secrets.token_urlsafe(24)
        now = time.monotonic()
        with preview_tickets_lock:
            _prune_preview_tickets(now)
            preview_tickets[ticket] = _PreviewTicket(
                project_id=p.project_id,
                kind=body.kind,
                safe_name=safe_name,
                target_path=target_path,
                doc_id=doc_id,
                download=body.download,
                expires_at=now + _PREVIEW_TICKET_TTL_SEC,
            )
        return {
            "ticket": ticket,
            "url": f"/preview-doc/{ticket}/{quote(safe_name)}",
            "expires_in": int(_PREVIEW_TICKET_TTL_SEC),
        }

    @app.get("/preview-doc/{ticket}/{filename}")
    def api_serve_preview_ticket(ticket: str, filename: str, request: Request):
        if not _is_loopback_client(request):
            raise HTTPException(status_code=404, detail="Not found")
        now = time.monotonic()
        with preview_tickets_lock:
            _prune_preview_tickets(now)
            entry = preview_tickets.get(ticket)
        if entry is None or entry.safe_name != filename:
            raise HTTPException(status_code=404, detail="Preview link expired or not found")
        if entry.kind == "doc" and entry.doc_id:
            p = ws.get_project(entry.project_id)
            _, html_text = DataDocManager(ws, p).render_html(entry.doc_id)
            if entry.download:
                return Response(
                    content=html_text.encode("utf-8"),
                    media_type="text/html; charset=utf-8",
                    headers={
                        "Content-Disposition": f'attachment; filename="{entry.safe_name}"',
                        "X-Content-Type-Options": "nosniff",
                        "Cache-Control": "no-store",
                    },
                )
            return HTMLResponse(content=html_text, headers=_preview_headers(html_text))
        target = entry.target_path
        if target is None or not target.is_file():
            raise HTTPException(status_code=404, detail="Preview file not found")
        if entry.download:
            return FileResponse(
                target,
                media_type="text/html",
                filename=entry.safe_name,
                headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
            )
        sample = target.read_bytes()[:65536]
        return FileResponse(target, media_type="text/html", headers=_preview_headers(sample))

    # --- Dataset Documentation (`data-doc`) CRUD, Preview & Export ---
    @app.get("/api/projects/{project_id}/docs")
    def api_list_docs(project_id: str):
        p = ws.get_project(project_id)
        return {"docs": DataDocManager(ws, p).list_docs()}

    @app.get("/api/projects/{project_id}/docs/{doc_id}")
    def api_inspect_doc(project_id: str, doc_id: str):
        p = ws.get_project(project_id)
        return DataDocManager(ws, p).inspect_doc(doc_id)

    @app.put("/api/projects/{project_id}/docs/{doc_id}")
    async def api_upsert_doc(project_id: str, doc_id: str, request: Request):
        p = ws.get_project(project_id)
        body = await request.json()
        return DataDocManager(ws, p).upsert_doc(payload=body, doc_id=doc_id)

    @app.delete("/api/projects/{project_id}/docs/{doc_id}")
    def api_delete_doc(project_id: str, doc_id: str):
        p = ws.get_project(project_id)
        return DataDocManager(ws, p).delete_doc(doc_id)

    @app.get("/api/projects/{project_id}/docs/{doc_id}/preview")
    def api_preview_doc(project_id: str, doc_id: str):
        p = ws.get_project(project_id)
        _, html_text = DataDocManager(ws, p).render_html(doc_id)
        return HTMLResponse(content=html_text, headers=_preview_headers(html_text))

    @app.post("/api/projects/{project_id}/docs/{doc_id}/export")
    async def api_export_doc(project_id: str, doc_id: str, request: Request):
        p = ws.get_project(project_id)
        try:
            body = await request.json()
        except Exception:
            body = {}
        out_path = body.get("output_path") if isinstance(body, dict) else None
        if out_path:
            out_path = str(DirectorySandbox(ws, p).resolve_safe_path(str(out_path)))
        return DataDocManager(ws, p).export_doc(doc_id, output_path=out_path)

    @app.post("/api/projects/{project_id}/docs/export-all")
    async def api_export_all_docs(project_id: str, request: Request):
        p = ws.get_project(project_id)
        try:
            body = await request.json()
        except Exception:
            body = {}
        out_dir = body.get("output_dir") if isinstance(body, dict) else None
        if out_dir:
            out_dir = str(DirectorySandbox(ws, p).resolve_safe_path(str(out_dir), allow_root=True))
        return DataDocManager(ws, p).export_all_docs(output_dir=out_dir)

    # --- V4 Open-Folder Workspaces, Global Settings, MCP, Directory Sandbox & Streaming Chat ---

    @app.get("/api/workspaces/recent")
    def api_recent_workspaces():
        return {"workspaces": list_recent_workspaces(), "default_root": str(ws.root)}

    @app.post("/api/workspaces/open")
    def api_open_workspace_folder(body: OpenFolderRequest):
        p = ws.open_folder(body.path, initialize=body.initialize, record_recent=True)
        emit_event(ws, "workspace_opened", {"project_id": p.project_id, "path": str(p.root), "layout": p.layout})
        return {
            "status": "ok",
            "project_id": p.project_id,
            "path": str(p.root),
            "name": p.root.name,
            "layout": p.layout,
            "initialized": p.is_initialized,
            "recent": list_recent_workspaces(),
        }

    @app.delete("/api/workspaces/recent")
    def api_remove_recent_workspace(path: str):
        return {"workspaces": remove_recent_workspace(path)}

    @app.post("/api/workspaces/browse-dirs")
    def api_browse_dirs(body: BrowseDirsRequest):
        """Lightweight local directory browser for browser-mode Open Folder picker."""
        target = Path(body.path).expanduser().resolve() if body.path.strip() else Path.home()
        if not target.exists() or not target.is_dir():
            target = Path.home()
        dirs: list[dict[str, Any]] = []
        data_files = 0
        try:
            for child in sorted(target.iterdir(), key=lambda x: x.name.lower()):
                if child.name.startswith("."):
                    continue
                if child.is_dir():
                    is_bih = (child / ".bih").is_dir() or (child / "state.json").exists()
                    dirs.append({"name": child.name, "path": str(child), "is_bih": is_bih})
                elif child.suffix.lower() in (".csv", ".xlsx", ".xls", ".parquet"):
                    data_files += 1
        except PermissionError:
            pass
        return {
            "current": str(target),
            "parent": str(target.parent) if target.parent != target else None,
            "data_file_count": data_files,
            "dirs": dirs[:200],
        }

    @app.get("/api/settings/global")
    def api_get_global_settings():
        return {
            "settings": load_global_settings(),
            "skills": SkillManager(ws).list_skills(),
        }

    @app.post("/api/settings/global")
    async def api_save_global_settings(request: Request):
        body = await request.json()
        body = body if isinstance(body, dict) else {}
        saved = save_global_settings(body)
        get_cached_mcp_tools(changed="mcp_client" in body)
        if "external_skills" in body:
            downloads.revoke(external_only=True)
        if "external_skills" in body or "shared_knowledge_dir" in body:
            emit_event(ws, "skills_changed", {})
        return {"status": "ok", "settings": saved, "skills": SkillManager(ws).list_skills()}

    @app.get("/api/mcp/servers")
    def api_list_mcp_servers():
        return {
            "servers": load_mcp_servers(mask_secrets=True),
            "cached_tools": get_cached_mcp_tools(),
        }

    @app.get("/api/mcp/connection-config")
    def api_mcp_connection_config():
        # Resolving a venv's python symlink would launch the base interpreter without our dependencies.
        executable = Path(sys.executable).absolute()
        bundled = bool(getattr(sys, "frozen", False)) or executable.name.startswith("bih-server")
        return {
            "enabled": bool(load_global_settings()["mcp_server"]),
            "command": str(executable),
            "args": ["mcp"] if bundled else ["-m", "bi_harness.cli.main", "mcp"],
            "env": {
                "BIH_WORKSPACE": str(ws.root),
                "BIH_DATA_DIR": str(ws.data_dir),
                "BIH_HOME": str(get_bih_home()),
            },
        }

    @app.post("/api/mcp/servers")
    async def api_save_mcp_servers(request: Request):
        body = await request.json()
        servers = body.get("servers", body) if isinstance(body, dict) else {}
        saved = save_mcp_servers(servers if isinstance(servers, dict) else {})
        return {"status": "ok", "servers": saved, "cached_tools": get_cached_mcp_tools(changed=True)}

    @app.post("/api/mcp/servers/{server_name}/discover")
    async def api_discover_mcp_server(server_name: str):
        return await discover_mcp_server_tools(server_name)

    @app.post("/api/projects/{project_id}/settings")
    def api_update_folder_settings(project_id: str, body: FolderSettingsRequest):
        p = ws.get_project(project_id)
        if body.initialize and not p.is_initialized:
            ensure_project_runtime_initialized(p)
        sm = StateManager(p)
        st = sm.load_state()
        if body.inherit_global_calibers is not None:
            st["inherit_global_calibers"] = bool(body.inherit_global_calibers)
        if body.permission_mode in ("strict", "auto_write", "full", "inherit"):
            st["permission_mode"] = body.permission_mode
            if body.permission_mode == "strict":
                GLOBAL_APPROVAL_BROKER.clear_session_allows(project_id)
        if (
            p.is_initialized
            or body.initialize
            or body.inherit_global_calibers is not None
            or body.permission_mode is not None
        ):
            ensure_project_runtime_initialized(p)
            sm.save_state(st)
        emit_event(ws, "settings_changed", {"project_id": project_id, "state": st})
        return {"status": "ok", "state": st}

    @app.get("/api/projects/{project_id}/files/tree")
    def api_files_tree(project_id: str, include_hidden: bool = False):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).list_tree(include_hidden=include_hidden)

    @app.get("/api/projects/{project_id}/files/read")
    def api_files_read(project_id: str, path: str):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).read_file(path)

    @app.post("/api/projects/{project_id}/files/write")
    def api_files_write(project_id: str, body: FileWriteRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).write_file(body.path, body.content, revision=body.revision, create=body.create)

    @app.post("/api/projects/{project_id}/files/mkdir")
    def api_files_mkdir(project_id: str, body: FilePathRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).mkdir(body.path)

    @app.post("/api/projects/{project_id}/files/delete")
    def api_files_delete(project_id: str, body: FilePathRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).delete_path(body.path)

    @app.post("/api/projects/{project_id}/files/upload")
    async def api_files_upload(
        project_id: str,
        file: UploadFile = File(...),
        subdir: str = Form(""),
    ):
        p = ws.get_project(project_id)
        sb = DirectorySandbox(ws, p)
        fname = Path(file.filename or "upload.csv").name
        rel = f"{subdir.strip('/')}/{fname}" if subdir.strip("/") else fname
        target = sb.resolve_safe_path(rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        raw = await file.read()
        target.write_bytes(raw)
        emit_event(ws, "files_changed", {"project_id": project_id, "path": sb.rel_posix(target), "action": "upload"})
        return {"status": "ok", "path": sb.rel_posix(target), "bytes": len(raw)}

    @app.post("/api/projects/{project_id}/files/preview-data")
    def api_files_preview_data(project_id: str, body: DataPreviewRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).preview_data_file(body.path, sheet=body.sheet, limit=body.limit)

    @app.post("/api/projects/{project_id}/files/run-sql")
    def api_files_run_sql(project_id: str, body: RunSqlRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).run_sql(
            body.sql,
            limit=body.limit,
            read_only=body.read_only or bool(p.document_id) or p.layout == "folder",
            file_preview=body.file_preview,
        )

    @app.post("/api/projects/{project_id}/files/run-python")
    def api_files_run_python(project_id: str, body: RunPythonRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).run_python(body.code, rel_path=body.path, timeout_sec=body.timeout_sec)

    @app.post("/api/projects/{project_id}/files/ingest-to-db")
    def api_files_ingest_to_db(project_id: str, body: IngestFolderFileRequest):
        p = ws.get_project(project_id)
        sb = DirectorySandbox(ws, p)
        abs_target = sb.resolve_safe_path(body.path)
        if p.document_id:
            return models.ingest(ws, p, str(abs_target), body.table_name, body.sheet, body.mode)
        if p.layout == "folder":
            raise HarnessError("请先创建或选择看板")
        ensure_project_runtime_initialized(p)
        res = ingest_data(ws, p, source=str(abs_target), table_name=body.table_name, sheet_name=body.sheet)
        emit_event(ws, "relations_changed", {"project_id": project_id, "table": body.table_name})
        return res

    @app.post("/api/projects/{project_id}/files/reveal")
    def api_files_reveal(project_id: str, body: RevealRequest):
        p = ws.get_project(project_id)
        sb = DirectorySandbox(ws, p)
        target = sb.resolve_safe_path(body.path, allow_root=True) if body.path else p.root
        try:
            if body.target == "vscode":
                subprocess.Popen(["code", str(target)])
            elif sys.platform == "darwin":
                if target.is_file():
                    subprocess.Popen(["open", "-R", str(target)])
                else:
                    subprocess.Popen(["open", str(target)])
            elif sys.platform.startswith("linux"):
                subprocess.Popen(["xdg-open", str(target if target.is_dir() else target.parent)])
            elif sys.platform == "win32":
                os.startfile(str(target if target.is_dir() else target.parent))
            return {"status": "ok", "path": str(target)}
        except Exception as exc:
            return {"status": "error", "message": str(exc)}

    @app.post("/api/projects/{project_id}/fs-notify")
    async def api_fs_notify(project_id: str, request: Request):
        try:
            body = await request.json()
        except Exception:
            body = {}
        emit_event(ws, "files_changed", {"project_id": project_id, "paths": body.get("paths", [])})
        return {"ok": True}

    @app.get("/api/approvals")
    def api_list_approvals(project_id: str | None = None):
        return {"pending": GLOBAL_APPROVAL_BROKER.list_pending(project_id)}

    @app.post("/api/approvals/{approval_id}")
    async def api_resolve_approval(approval_id: str, body: ApprovalDecisionRequest):
        return GLOBAL_APPROVAL_BROKER.resolve(approval_id, decision=body.decision, feedback=body.feedback)

    @app.post("/api/projects/{project_id}/sessions/{session_id}/approvals/clear")
    def api_clear_session_approvals(project_id: str, session_id: str):
        GLOBAL_APPROVAL_BROKER.clear_session_allows(project_id, session_id=session_id)
        return {"ok": True}

    @app.post("/api/projects/{project_id}/chat/stream")
    async def api_chat_stream(project_id: str, body: StreamChatRequest, request: Request, session_id: str = "default"):
        job = GLOBAL_JOB_MANAGER.start_job(
            ws,
            ws.get_project(project_id),
            message=body.message,
            image_ids=body.image_ids,
            llm_config=body.llm_config,
            session_id=session_id,
            permission_mode=body.permission_mode,
        )

        async def stream():
            async for ev in GLOBAL_JOB_MANAGER.subscribe(
                project_id, session_id=session_id, job_id=job.job_id, heartbeat_sec=15.0
            ):
                if await request.is_disconnected():
                    break
                if ev is None:
                    yield ": keepalive\n\n"
                    continue
                yield f"data: {json.dumps(ev, ensure_ascii=False, default=str)}\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream")

    # --- V5 UI State Persistence, Multi-Dir Workspaces, Catalog, Background Jobs & Slash Commands ---

    @app.get("/api/ui-state")
    def api_get_ui_state():
        return {"ui_state": load_ui_state()}

    @app.post("/api/ui-state")
    async def api_save_ui_state(request: Request):
        body = await request.json()
        saved = save_ui_state(body if isinstance(body, dict) else {})
        return {"status": "ok", "ui_state": saved}

    @app.post("/api/workspaces/create-multi")
    def api_create_multi_dir_workspace(body: CreateMultiDirWorkspaceRequest):
        p = ws.create_multi_dir_workspace(
            title=body.title,
            dirs=body.dirs,
            description=body.description,
        )
        emit_event(
            ws,
            "workspace_opened",
            {
                "project_id": p.project_id,
                "path": str(p.root),
                "extra_dirs": [str(d) for d in p.extra_roots],
                "layout": p.layout,
            },
        )
        return {
            "status": "ok",
            "project_id": p.project_id,
            "title": body.title,
            "path": str(p.root),
            "extra_dirs": [str(d) for d in p.extra_roots],
            "layout": p.layout,
            "recent": list_recent_workspaces(),
        }

    @app.post("/api/projects/{project_id}/dirs")
    def api_update_project_extra_dirs(project_id: str, body: UpdateExtraDirsRequest):
        p = ws.get_project(project_id)
        if any(
            not Path(x).expanduser().is_dir() or not os.access(Path(x).expanduser(), os.W_OK | os.R_OK)
            for x in body.extra_dirs
        ):
            raise HarnessError("请选择存在且可读写的附加目录")
        updated = ws.update_extra_dirs(p, body.extra_dirs)
        emit_event(
            ws,
            "files_changed",
            {"project_id": project_id, "extra_dirs": [str(d) for d in updated.extra_roots]},
        )
        return {
            "status": "ok",
            "project_id": project_id,
            "root": str(updated.root),
            "extra_dirs": [str(d) for d in updated.extra_roots],
        }

    @app.get("/api/projects/{project_id}/files/inspect-db")
    def api_files_inspect_db(project_id: str, path: str, table: str | None = None):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).inspect_duckdb_file(path, table)

    @app.get("/api/projects/{project_id}/files/raw")
    def api_files_raw(project_id: str, path: str):
        p = ws.get_project(project_id)
        sb = DirectorySandbox(ws, p)
        target = sb.resolve_safe_path(path)
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail=f"File not found: {path}")
        mime, _ = mimetypes.guess_type(str(target))
        effective_mime = mime or "application/octet-stream"
        headers = {"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"}
        if target.suffix.lower() in (".html", ".htm", ".xhtml", ".svg") or effective_mime in (
            "text/html",
            "application/xhtml+xml",
            "image/svg+xml",
        ):
            headers["Content-Security-Policy"] = "sandbox; default-src 'none'"
            return FileResponse(target, media_type=effective_mime, filename=target.name, headers=headers)
        return FileResponse(target, media_type=effective_mime, headers=headers)

    # --- V5 4-Layer Declarative BI Catalog ---

    @app.get("/api/catalog")
    def api_get_catalog(project_id: str | None = None):
        proj = ws.get_project(project_id) if project_id else None
        return CatalogManager(ws, proj).list_all()

    @app.post("/api/catalog/{kind}")
    def api_upsert_catalog_item(kind: str, body: CatalogUpsertRequest):
        proj = ws.get_project(body.project_id) if body.project_id else None
        cm = CatalogManager(ws, proj)
        scope = "project" if body.scope == "project" and proj is not None else "global"
        if kind == "themes":
            return cm.upsert_theme(body.spec, scope=scope)
        if kind == "templates":
            return cm.upsert_template(body.spec, scope=scope)
        if kind == "modules":
            return cm.upsert_module(body.spec, scope=scope)
        if kind == "components":
            return cm.upsert_component(body.spec, scope=scope)
        raise HTTPException(status_code=400, detail=f"Unknown catalog kind '{kind}'")

    @app.delete("/api/catalog/{kind}/{item_id}")
    def api_delete_catalog_item(kind: str, item_id: str, project_id: str | None = None):
        if kind not in ("themes", "templates", "modules", "components"):
            raise HTTPException(status_code=400, detail=f"Unknown catalog kind '{kind}'")
        proj = ws.get_project(project_id) if project_id else None
        return CatalogManager(ws, proj).delete_item(kind, item_id)  # type: ignore[arg-type]

    @app.post("/api/projects/{project_id}/catalog/apply-module")
    def api_apply_catalog_module(project_id: str, body: CatalogApplyModuleRequest):
        p = ws.get_project(project_id)
        widgets = CatalogManager(ws, p).instantiate_module(
            body.module_id,
            section=body.section,
            section_title=body.section_title,
            id_prefix=body.id_prefix,
            param_overrides=body.param_overrides,
        )
        pm = PageManager(ws, p)
        inserted = pm.insert_widgets(widgets)
        emit_event(ws, "canvas_refresh", {"project_id": project_id, "targets": ["bi"], "tool": "catalog_apply_module"})
        return {"status": "ok", "module_id": body.module_id, "inserted_widget_ids": inserted}

    # --- V5 Background Multi-Workbench Agent Jobs & Harness Slash Commands ---

    @app.get("/api/agent/jobs")
    def api_list_agent_jobs():
        return {
            "jobs": GLOBAL_JOB_MANAGER.list_jobs(),
            "running": GLOBAL_JOB_MANAGER.running_jobs(),
        }

    @app.post("/api/projects/{project_id}/agent/start")
    async def api_agent_start(project_id: str, body: AgentStartRequest):
        p = ws.get_project(project_id)
        job = GLOBAL_JOB_MANAGER.start_job(
            ws,
            p,
            message=body.message,
            image_ids=body.image_ids,
            llm_config=body.llm_config,
            permission_mode=body.permission_mode,
            command_mode=body.command_mode,
            file_refs=body.file_refs,
            effort=body.effort,
            target_widget_id=body.target_widget_id,
            target_subcard=body.target_subcard,
            revision=body.revision,
            filters=body.active_global_filters,
            session_id=body.session_id,
            mode=body.mode,
        )
        return {"status": "ok", "job": job.to_summary()}

    @app.get("/api/projects/{project_id}/agent/events")
    async def api_agent_events(project_id: str, job_id: str, session_id: str, after_seq: int = 0):
        """Bounded catch-up for webviews buffering the last SSE frame while a tool waits for input."""
        job = GLOBAL_JOB_MANAGER.get_job(project_id, session_id)
        if not job or job.job_id != job_id:
            raise HTTPException(status_code=409, detail="任务已切换")
        start = max(0, after_seq)
        events = job.events[start : start + 128]
        batch = {"events": events, "more": start + len(events) < len(job.events)}
        return Response(
            json.dumps(batch, ensure_ascii=False, default=str),
            media_type="application/json",
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/projects/{project_id}/agent/stream")
    async def api_agent_stream(
        project_id: str, request: Request, after_seq: int = 0, job_id: str | None = None, session_id: str = "default"
    ):
        job = GLOBAL_JOB_MANAGER.get_job(project_id, session_id)
        if job_id and (not job or job.job_id != job_id):
            raise HTTPException(status_code=409, detail="任务已切换")

        async def _sse():
            async for ev in GLOBAL_JOB_MANAGER.subscribe(
                project_id, session_id=session_id, after_seq=after_seq, job_id=job_id, heartbeat_sec=15.0
            ):
                if await request.is_disconnected():
                    break
                if ev is None:
                    yield ": keepalive\n\n"
                    continue
                yield f"data: {json.dumps(ev, ensure_ascii=False, default=str)}\n\n"

        return StreamingResponse(
            _sse(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/projects/{project_id}/agent/answer")
    async def api_agent_answer(project_id: str, body: AgentAnswerRequest, session_id: str = "default"):
        return GLOBAL_JOB_MANAGER.submit_user_answer(
            project_id,
            prompt_id=body.prompt_id,
            session_id=session_id,
            answer=body.answer,
        )

    @app.post("/api/projects/{project_id}/agent/cancel")
    async def api_agent_cancel(project_id: str, session_id: str = "default", job_id: str | None = None):
        return GLOBAL_JOB_MANAGER.cancel_job(project_id, session_id, job_id)

    @app.post("/api/projects/{project_id}/chat/btw")
    async def api_chat_btw(project_id: str, body: BtwRequest, session_id: str = "default"):
        """Isolated `/btw` side question — never mutates chat_history.json or blocks active background jobs."""
        p = ws.get_project(project_id)
        snapshot = await asyncio.to_thread(Journal(p, session_id).snapshot)
        meta = snapshot["meta"]
        return await run_btw_question(
            ws,
            p,
            question=body.question,
            history=snapshot["history"],
            llm_override=body.llm_config or model_ref(body.planner or meta["planner"]),
            effort=body.effort or meta["effort"],
        )

    @app.post("/api/projects/{project_id}/chat/compact")
    async def api_chat_compact(project_id: str, body: CompactRequest, session_id: str = "default"):
        active = GLOBAL_JOB_MANAGER.get_job(project_id, session_id)
        if active and active.task and not active.task.done():
            raise HarnessError("请等待当前任务完成后再压缩会话。")
        p = ws.get_project(project_id)
        ensure_project_runtime_initialized(p)
        journal = Journal(p, session_id)
        snapshot = await asyncio.to_thread(journal.snapshot)
        llm_cfg = resolve_effective_llm_config(ws, body.llm_config or model_ref(snapshot["meta"]["planner"]))
        sys_prompt = build_system_prompt(ws, p)
        res = await compact_chat_history(
            ws,
            p,
            snapshot["history"],
            llm_cfg=llm_cfg,
            focus_note=body.focus_note,
            keep_recent=body.keep_recent,
            system_prompt=sys_prompt,
            persist=True,
            session_id=session_id,
            model_ref=context_window_ref(llm_cfg),
        )
        if res["status"] == "ok":
            emit_event(ws, "chat_updated", {"project_id": project_id, "session_id": session_id, "compacted": True})
        return res

    @app.get("/api/projects/{project_id}/chat/usage")
    def api_chat_usage(project_id: str, session_id: str = "default"):
        p = ws.get_project(project_id)
        journal = Journal(p, session_id)
        history = journal.history()
        llm_status = get_public_llm_status(ws)
        sys_prompt = build_system_prompt(ws, p)
        model_id, context_ref = _context_usage_model(
            ws,
            str(journal.view()["meta"].get("planner") or ""),
            str(llm_status.get("model") or ""),
        )
        return {
            "usage": estimate_context_usage(
                sys_prompt,
                history,
                model_id=model_id,
                model_ref=context_ref,
            )
        }

    # --- Static Frozen Studio UI Mount ---
    studio_dist = ws.root / "bi-shell" / "dist" / "studio"
    if studio_dist.exists():
        assets_dir = studio_dist / "assets"
        if assets_dir.exists():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="studio_assets")

        @app.get("/{full_path:path}")
        def serve_spa(full_path: str):
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="API route not found")
            index_html = studio_dist / "index.html"
            if index_html.exists():
                return FileResponse(index_html)
            raise HTTPException(status_code=404, detail="Studio UI index.html not built yet")

    return app
