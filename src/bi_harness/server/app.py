"""Local FastAPI server with SSE live hot-reload, semantic query API, HITL gate, Scoped Patch & Export."""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER
from bi_harness.agent.compactor import compact_chat_history, estimate_context_usage
from bi_harness.agent.job_manager import GLOBAL_JOB_MANAGER
from bi_harness.agent.llm_config import (
    fetch_remote_models,
    get_public_llm_status,
    resolve_effective_llm_config,
    save_llm_settings,
    test_llm_connection,
)
from bi_harness.agent.mcp_client import discover_mcp_server_tools, get_cached_mcp_tools
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.agent.runner import run_agent_turn, run_agent_turn_stream, run_btw_question
from bi_harness.assets.manager import VALID_IMAGE_TAGS, AssetManager
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import GLOBAL_EVENT_BUS, emit_event
from bi_harness.core.global_config import (
    import_local_cli_mcp_servers,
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
from bi_harness.data.duckdb_conn import get_relation_schema, list_relations, open_project_db
from bi_harness.data.ingest import ingest_data
from bi_harness.doc.manager import DataDocManager
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page.catalog import CatalogManager
from bi_harness.page import changes
from bi_harness.server.canvas import router as canvas_router
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.skills.manager import SkillManager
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


class PatchLockRequest(BaseModel):
    target_widget_id: str
    user_instruction: str
    active_global_filters: dict[str, Any] = {}
    image_ids: list[str] = []
    run_builtin_llm: bool = False
    llm_config: dict[str, Any] | None = None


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
    target_widget_id: str | None = None
    revision: str | None = None
    active_global_filters: dict[str, Any] = {}
    source: str = "builtin"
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


class CompactRequest(BaseModel):
    focus_note: str = ""
    llm_config: dict[str, Any] | None = None
    keep_recent: int = 4


def create_app(workspace: Workspace | None = None, *, auth_token: str | None = None) -> FastAPI:
    ws = workspace or Workspace()
    effective_token = auth_token if auth_token is not None else os.environ.get("BIH_AUTH_TOKEN", "").strip()
    app = FastAPI(title="BI Harness Studio", version="0.5.0")

    app.include_router(canvas_router(ws))
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    if effective_token:

        @app.middleware("http")
        async def _verify_sidecar_token(request: Request, call_next):
            path = request.url.path
            if request.method == "OPTIONS" or path == "/api/health" or not path.startswith("/api/"):
                return await call_next(request)
            hdr = request.headers.get("authorization") or ""
            qtok = request.query_params.get("token") or ""
            bearer = hdr[7:].strip() if hdr.lower().startswith("bearer ") else ""
            if bearer != effective_token and qtok != effective_token:
                return JSONResponse(status_code=401, content={"error": True, "message": "Unauthorized sidecar token"})
            return await call_next(request)

    @app.exception_handler(HarnessError)
    async def harness_error_handler(_request: Request, exc: HarnessError):
        return JSONResponse(status_code=exc.status_code, content=exc.to_dict())

    # --- Internal CLI->Server SSE notify bridge ---
    @app.post("/api/internal/notify")
    async def internal_notify(body: NotifyPayload):
        GLOBAL_EVENT_BUS.publish_sync(body.type, body.payload)
        return {"ok": True}

    @app.get("/api/events")
    async def sse_events(request: Request):
        queue = GLOBAL_EVENT_BUS.subscribe()

        async def event_stream():
            try:
                yield f"data: {json.dumps({'type': 'connected', 'at': utc_now_iso()})}\n\n"
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        ev = await asyncio.wait_for(queue.get(), timeout=20.0)
                        yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                    except asyncio.TimeoutError:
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

    # --- Built-in LLM Provider Configuration (Claude Code local proxy + Manual) ---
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
    def api_project_overview(project_id: str):
        p = ws.get_project(project_id)
        sm = StateManager(p)
        pm = PageManager(ws, p)
        relations: list[dict[str, Any]] = []
        views: list[dict[str, Any]] = []
        if p.duckdb_path.exists():
            with open_project_db(p, read_only=True) as con:
                relations = list_relations(con)
            views = list_views(p)
        lineage = (
            json.loads(p.lineage_path.read_text(encoding="utf-8"))
            if p.lineage_path.exists()
            else {"nodes": [], "edges": []}
        )
        chat_history = (
            json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        )
        mt_path = p.root / "metric_tree.json"
        metric_tree = json.loads(mt_path.read_text(encoding="utf-8")) if mt_path.exists() else None
        data_docs = DataDocManager(ws, p).list_docs() if p.docs_dir.exists() else []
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
        ctx_usage = estimate_context_usage(
            sys_prompt_prev,
            chat_history,
            model_id=str(llm_status.get("model") or ""),
        )
        return {
            "project_id": project_id,
            "folder_path": str(p.root),
            "extra_dirs": [str(d) for d in p.extra_roots],
            "layout": p.layout,
            "initialized": initialized,
            "state": sm.load_state(),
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
            "context_usage": ctx_usage,
            "active_job": GLOBAL_JOB_MANAGER.get_job_summary(project_id),
            "pending_approvals": GLOBAL_APPROVAL_BROKER.list_pending(project_id),
            "system_prompt_preview": sys_prompt_prev,
            "builtin_llm_configured": resolve_effective_llm_config(ws) is not None,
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
        mat_res = SourceManager(ws, p).materialize_sources(body.specs) if body.specs else {"materialized": []}
        gate_res = None
        if body.unlock_phase_2:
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
        results: dict[str, Any] = {}
        with open_project_db(p, read_only=True, attach_scratch=True) as con:
            for w in page.get("widgets", []):
                try:
                    results[w["id"]] = pm.query_widget_data(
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

    # --- Scoped Patch Mode (GUI Click-to-Patch) ---
    @app.post("/api/projects/{project_id}/patch/start")
    async def api_patch_start(project_id: str, body: PatchLockRequest):
        p = ws.get_project(project_id)
        sm = StateManager(p)
        if body.run_builtin_llm:
            # Maintain the old synchronous response shape, using the same
            # lifecycle, interaction and history coordinator as /agent/start.
            job = GLOBAL_JOB_MANAGER.start_job(
                ws,
                p,
                message=body.user_instruction,
                image_ids=body.image_ids,
                llm_config=body.llm_config,
                target_widget_id=body.target_widget_id,
                filters=body.active_global_filters,
            )
            lock = sm.get_patch_lock()
            await asyncio.shield(job.task)
            return {"status": "ok", "patch_lock": lock, "agent_result": job.events[-1]}

        # Compatibility for clients that still use patch_get_active without tickets.
        with changes.database(p, write=True):
            widget = changes.get_widget(PageManager(ws, p), body.target_widget_id)["widget"]
            view = (widget.get("query") or {}).get("view")
            schema = None
            if view:
                with open_project_db(p, read_only=True, attach_scratch=True) as con:
                    schema = {"view": view, "columns": get_relation_schema(con, view)}
            lock = sm.create_patch_lock(
                target_widget_id=body.target_widget_id,
                current_widget_spec=widget,
                view_schema=schema,
                allowed_views=[],
                active_global_filters=body.active_global_filters,
                user_instruction=body.user_instruction,
            )
        emit_event(ws, "patch_lock_changed", {"project_id": project_id, "lock": lock})
        return {"status": "ok", "patch_lock": lock, "agent_result": None}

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
    async def api_chat(project_id: str, body: ChatTurnRequest):
        p = ws.get_project(project_id)
        history = json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        res = await run_agent_turn(
            ws,
            p,
            user_message=body.message,
            image_ids=body.image_ids,
            history=history,
            llm_override=body.llm_config,
        )
        history.append(
            {
                "role": "user",
                "content": body.message,
                "image_ids": body.image_ids,
                "at": utc_now_iso(),
            }
        )
        history.append(
            {
                "role": "assistant",
                "content": res.get("assistant_message", ""),
                "tool_calls": res.get("tool_calls", []),
                "status": res.get("status"),
                "at": utc_now_iso(),
            }
        )
        p.chat_history_path.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
        return res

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
            return FileResponse(target, media_type="text/html")
        return FileResponse(target, media_type="text/html", filename=safe_name)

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
        return HTMLResponse(content=html_text)

    @app.post("/api/projects/{project_id}/docs/{doc_id}/export")
    async def api_export_doc(project_id: str, doc_id: str, request: Request):
        p = ws.get_project(project_id)
        try:
            body = await request.json()
        except Exception:
            body = {}
        out_path = body.get("output_path") if isinstance(body, dict) else None
        return DataDocManager(ws, p).export_doc(doc_id, output_path=out_path)

    @app.post("/api/projects/{project_id}/docs/export-all")
    async def api_export_all_docs(project_id: str, request: Request):
        p = ws.get_project(project_id)
        try:
            body = await request.json()
        except Exception:
            body = {}
        out_dir = body.get("output_dir") if isinstance(body, dict) else None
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
                    is_bih = (
                        (child / ".bih").is_dir()
                        or (child / "state.json").exists()
                        or (child / "workspace.duckdb").exists()
                    )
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
        saved = save_global_settings(body if isinstance(body, dict) else {})
        return {"status": "ok", "settings": saved, "skills": SkillManager(ws).list_skills()}

    @app.get("/api/mcp/servers")
    def api_list_mcp_servers():
        return {
            "servers": load_mcp_servers(mask_secrets=True),
            "cached_tools": get_cached_mcp_tools(),
        }

    @app.post("/api/mcp/servers")
    async def api_save_mcp_servers(request: Request):
        body = await request.json()
        servers = body.get("servers", body) if isinstance(body, dict) else {}
        saved = save_mcp_servers(servers if isinstance(servers, dict) else {})
        return {"status": "ok", "servers": saved}

    @app.post("/api/mcp/import-local")
    def api_import_local_mcp():
        return import_local_cli_mcp_servers()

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
        if body.permission_mode in ("strict", "auto_write", "auto_all"):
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
        return DirectorySandbox(ws, p).run_sql(body.sql, limit=body.limit, read_only=body.read_only)

    @app.post("/api/projects/{project_id}/files/run-python")
    def api_files_run_python(project_id: str, body: RunPythonRequest):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).run_python(body.code, rel_path=body.path, timeout_sec=body.timeout_sec)

    @app.post("/api/projects/{project_id}/files/ingest-to-db")
    def api_files_ingest_to_db(project_id: str, body: IngestFolderFileRequest):
        p = ws.get_project(project_id)
        ensure_project_runtime_initialized(p)
        sb = DirectorySandbox(ws, p)
        abs_target = sb.resolve_safe_path(body.path)
        res = ingest_data(ws, p, source=str(abs_target), table_name=body.table_name, sheet=body.sheet, mode=body.mode)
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

    @app.post("/api/projects/{project_id}/chat/stream")
    async def api_chat_stream(project_id: str, body: StreamChatRequest):
        """Real-time SSE streaming Agent turn with live token output, HITL approvals & live GUI canvas rendering."""
        p = ws.get_project(project_id)
        ensure_project_runtime_initialized(p)
        history = json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        sm = StateManager(p)
        st = sm.load_state()
        perm = (
            body.permission_mode
            or st.get("permission_mode")
            or load_global_settings().get("default_permission_mode")
            or "strict"
        )

        history.append(
            {
                "role": "user",
                "content": body.message,
                "image_ids": body.image_ids or [],
                "at": utc_now_iso(),
            }
        )
        p.chat_history_path.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")

        async def _sse_gen():
            final_msg = ""
            final_tools: list[dict[str, Any]] = []
            async for ev in run_agent_turn_stream(
                ws,
                p,
                user_message=body.message,
                image_ids=body.image_ids,
                history=history[:-1],
                llm_override=body.llm_config,
                permission_mode=perm,
                mode=body.mode,
            ):
                if ev.get("type") == "done":
                    final_msg = str(ev.get("assistant_message") or "")
                    final_tools = list(ev.get("tool_calls") or [])
                yield f"data: {json.dumps(ev, ensure_ascii=False, default=str)}\n\n"

            history.append(
                {
                    "role": "assistant",
                    "content": final_msg,
                    "tool_calls": final_tools,
                    "at": utc_now_iso(),
                }
            )
            p.chat_history_path.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
            emit_event(ws, "chat_updated", {"project_id": project_id})

        return StreamingResponse(
            _sse_gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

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
    def api_files_inspect_db(project_id: str, path: str):
        p = ws.get_project(project_id)
        return DirectorySandbox(ws, p).inspect_duckdb_file(path)

    @app.get("/api/projects/{project_id}/files/raw")
    def api_files_raw(project_id: str, path: str):
        p = ws.get_project(project_id)
        sb = DirectorySandbox(ws, p)
        target = sb.resolve_safe_path(path)
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail=f"File not found: {path}")
        mime, _ = mimetypes.guess_type(str(target))
        return FileResponse(target, media_type=mime or "application/octet-stream")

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
            target_widget_id=body.target_widget_id,
            revision=body.revision,
            filters=body.active_global_filters,
            external=body.source == "external",
            mode=body.mode,
        )
        return {"status": "ok", "job": job.to_summary()}

    @app.get("/api/projects/{project_id}/agent/stream")
    async def api_agent_stream(project_id: str, request: Request, after_seq: int = 0, job_id: str | None = None):
        job = GLOBAL_JOB_MANAGER.get_job(project_id)
        if job_id and (not job or job.job_id != job_id):
            raise HTTPException(status_code=409, detail="任务已切换")

        async def _sse():
            async for ev in GLOBAL_JOB_MANAGER.subscribe(project_id, after_seq=after_seq, job_id=job_id):
                if await request.is_disconnected():
                    break
                yield f"data: {json.dumps(ev, ensure_ascii=False, default=str)}\n\n"

        return StreamingResponse(
            _sse(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/projects/{project_id}/agent/answer")
    async def api_agent_answer(project_id: str, body: AgentAnswerRequest):
        return GLOBAL_JOB_MANAGER.submit_user_answer(
            project_id,
            prompt_id=body.prompt_id,
            answer=body.answer,
        )

    @app.post("/api/projects/{project_id}/agent/cancel")
    async def api_agent_cancel(project_id: str):
        return GLOBAL_JOB_MANAGER.cancel_job(project_id)

    @app.post("/api/projects/{project_id}/chat/btw")
    async def api_chat_btw(project_id: str, body: BtwRequest):
        """Isolated `/btw` side question — never mutates chat_history.json or blocks active background jobs."""
        p = ws.get_project(project_id)
        history = json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        return await run_btw_question(
            ws,
            p,
            question=body.question,
            history=history,
            llm_override=body.llm_config,
        )

    @app.post("/api/projects/{project_id}/chat/compact")
    async def api_chat_compact(project_id: str, body: CompactRequest):
        p = ws.get_project(project_id)
        ensure_project_runtime_initialized(p)
        history = json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        llm_cfg = resolve_effective_llm_config(ws, body.llm_config)
        sys_prompt = build_system_prompt(ws, p)
        res = await compact_chat_history(
            ws,
            p,
            history,
            llm_cfg=llm_cfg,
            focus_note=body.focus_note,
            keep_recent=body.keep_recent,
            system_prompt=sys_prompt,
            persist=True,
        )
        emit_event(ws, "chat_updated", {"project_id": project_id, "compacted": True})
        return res

    @app.get("/api/projects/{project_id}/chat/usage")
    def api_chat_usage(project_id: str):
        p = ws.get_project(project_id)
        history = json.loads(p.chat_history_path.read_text(encoding="utf-8")) if p.chat_history_path.exists() else []
        llm_status = get_public_llm_status(ws)
        sys_prompt = build_system_prompt(ws, p)
        return {
            "usage": estimate_context_usage(
                sys_prompt,
                history,
                model_id=str(llm_status.get("model") or ""),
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
