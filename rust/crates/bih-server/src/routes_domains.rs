//! Core domain, overview, SSE events, files, sources, explore, assets, memory, docs,
//! catalog, export, preview RPC, approvals, agent jobs, chat, and static SPA routes.

use crate::auth::is_loopback_request;
use crate::state::{
    guess_mime, preview_headers, resolve_scoped_project, run_blocking, url_encode_segment,
    ApiError, ApiResult, AppState, PreviewTicket, ScopedDocument, PREVIEW_TICKET_TTL_SECS,
};
use axum::body::Body;
use axum::extract::{ConnectInfo, Extension, Multipart, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bih_agent::{
    build_system_prompt, compact_chat_history, context_window_ref, estimate_context_usage,
    get_active_preview, get_public_llm_status, global_approval_broker, global_job_manager,
    model_ref, permission, resolve_effective_llm_config, run_btw_question, Journal, StartJobOpts,
};
use bih_core::{
    emit_event, ensure_project_runtime_initialized, global_event_bus, is_standalone_root,
    load_global_settings, load_ui_state, remove_recent_workspace, save_ui_state,
    take_document_preview, utc_now_iso, HarnessError, ProjectLayout, ProjectPaths, StateManager,
    Workspace,
};
use bih_db::{
    get_relation_schema, ingest_data, list_relations, list_views, open_project_db, query_json,
    suggest_table_name, validate_readonly_query,
};
use bih_domains::{
    search_workspace_memory, AssetManager, ContextManager, DataDocManager, DirectorySandbox,
    ExploreManager, ProjectMemoryManager, SkillManager, SourceManager, VALID_IMAGE_TAGS,
};
use bih_page::{
    changes, documents, export_page, get_block_schema, list_all_schemas, models, CatalogManager,
    PageManager,
};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/internal/notify", post(internal_notify))
        .route("/api/events", get(sse_events))
        .route("/api/schemas", get(api_schemas))
        .route("/api/schemas/{block_type}", get(api_schema_block))
        .route("/api/skills", get(api_skills))
        .route("/api/projects", get(list_projects).post(create_project))
        .route("/api/projects/{project_id}", delete(remove_project))
        .route("/api/projects/{project_id}/overview", get(project_overview))
        .route("/api/projects/{project_id}/relations", get(project_relations))
        .route("/api/projects/{project_id}/sql", post(project_sql))
        // Sources & materialize
        .route("/api/projects/{project_id}/sources", get(list_sources))
        .route(
            "/api/projects/{project_id}/sources/upload",
            post(upload_source),
        )
        .route(
            "/api/projects/{project_id}/sources/{source_id}/preview",
            get(preview_source),
        )
        .route(
            "/api/projects/{project_id}/materialize",
            post(materialize_sources),
        )
        // Explore feed
        .route(
            "/api/projects/{project_id}/explore/cards",
            get(list_explore_cards).post(render_explore_card),
        )
        .route(
            "/api/projects/{project_id}/explore/cards/{card_id}",
            delete(delete_explore_card),
        )
        .route(
            "/api/projects/{project_id}/explore/cards/{card_id}/pin",
            post(pin_explore_card),
        )
        // Assets
        .route("/api/projects/{project_id}/assets", get(list_assets))
        .route(
            "/api/projects/{project_id}/assets/upload",
            post(upload_asset),
        )
        .route(
            "/api/projects/{project_id}/assets/{asset_id}/file",
            get(serve_asset_file),
        )
        .route(
            "/api/projects/{project_id}/assets/{asset_id}/notes",
            post(update_asset_notes),
        )
        // Memory
        .route("/api/projects/{project_id}/memory", get(read_memory))
        .route(
            "/api/projects/{project_id}/memory/manual",
            post(update_manual_memory),
        )
        .route(
            "/api/projects/{project_id}/memory/calibers",
            post(upsert_caliber),
        )
        .route(
            "/api/projects/{project_id}/memory/calibers/{caliber_id}/promote",
            post(promote_caliber),
        )
        .route(
            "/api/projects/{project_id}/memory/notes",
            post(add_memory_note),
        )
        .route("/api/memory/search", get(memory_search))
        // Gate & Patch Lock
        .route("/api/projects/{project_id}/gate/approve", post(gate_approve))
        .route(
            "/api/projects/{project_id}/patch/release",
            post(patch_release),
        )
        // Shared context
        .route("/api/context/index", get(context_index))
        .route("/api/context/proposals", get(context_proposals))
        .route(
            "/api/context/proposals/{proposal_id}/approve",
            post(context_approve),
        )
        .route(
            "/api/context/proposals/{proposal_id}/reject",
            post(context_reject),
        )
        // Export & preview tickets
        .route("/api/projects/{project_id}/export", post(api_export))
        .route(
            "/api/projects/{project_id}/exports/{filename}",
            get(download_export),
        )
        .route("/api/preview-tickets", post(create_preview_ticket))
        .route("/preview-doc/{ticket}/{filename}", get(serve_preview_ticket))
        // Data Docs
        .route("/api/projects/{project_id}/docs", get(list_docs))
        .route(
            "/api/projects/{project_id}/docs/export-all",
            post(export_all_docs),
        )
        .route(
            "/api/projects/{project_id}/docs/{doc_id}",
            get(inspect_doc).put(upsert_doc).delete(delete_doc),
        )
        .route(
            "/api/projects/{project_id}/docs/{doc_id}/preview",
            get(preview_doc),
        )
        .route(
            "/api/projects/{project_id}/docs/{doc_id}/export",
            post(export_doc),
        )
        // Project settings, dirs, files, fs-notify
        .route(
            "/api/projects/{project_id}/settings",
            post(update_folder_settings),
        )
        .route("/api/projects/{project_id}/dirs", post(update_extra_dirs))
        .route("/api/projects/{project_id}/fs-notify", post(fs_notify))
        .route("/api/projects/{project_id}/files/tree", get(files_tree))
        .route("/api/projects/{project_id}/files/read", get(files_read))
        .route("/api/projects/{project_id}/files/write", post(files_write))
        .route("/api/projects/{project_id}/files/mkdir", post(files_mkdir))
        .route("/api/projects/{project_id}/files/delete", post(files_delete))
        .route("/api/projects/{project_id}/files/upload", post(files_upload))
        .route(
            "/api/projects/{project_id}/files/preview-data",
            post(files_preview_data),
        )
        .route(
            "/api/projects/{project_id}/files/run-sql",
            post(files_run_sql),
        )
        .route(
            "/api/projects/{project_id}/files/run-python",
            post(files_run_python),
        )
        .route(
            "/api/projects/{project_id}/files/ingest-to-db",
            post(files_ingest_to_db),
        )
        .route("/api/projects/{project_id}/files/reveal", post(files_reveal))
        .route(
            "/api/projects/{project_id}/files/inspect-db",
            get(files_inspect_db),
        )
        .route("/api/projects/{project_id}/files/raw", get(files_raw))
        // 4-Layer Catalog
        .route("/api/catalog", get(get_catalog))
        .route("/api/catalog/{kind}", post(upsert_catalog_item))
        .route(
            "/api/catalog/{kind}/{item_id}",
            delete(delete_catalog_item),
        )
        .route(
            "/api/projects/{project_id}/catalog/apply-module",
            post(apply_catalog_module),
        )
        // Approvals & Preview RPC
        .route("/api/approvals", get(list_approvals))
        .route("/api/approvals/{approval_id}", post(resolve_approval))
        .route("/api/preview/grant/{approval_id}", post(preview_grant))
        .route("/api/preview/revoke", post(preview_revoke))
        .route("/api/preview/claim/{request_id}", post(preview_claim))
        .route("/api/preview/complete/{request_id}", post(preview_complete))
        // Agent jobs & Chat
        .route("/api/agent/jobs", get(list_agent_jobs))
        .route("/api/projects/{project_id}/agent/start", post(agent_start))
        .route("/api/projects/{project_id}/agent/events", get(agent_events))
        .route("/api/projects/{project_id}/agent/stream", get(agent_stream))
        .route(
            "/api/projects/{project_id}/agent/answer",
            post(agent_answer),
        )
        .route(
            "/api/projects/{project_id}/agent/cancel",
            post(agent_cancel),
        )
        .route("/api/projects/{project_id}/chat", post(chat_sync))
        .route("/api/projects/{project_id}/chat/stream", post(chat_stream))
        .route("/api/projects/{project_id}/chat/btw", post(chat_btw))
        .route(
            "/api/projects/{project_id}/chat/compact",
            post(chat_compact),
        )
        .route("/api/projects/{project_id}/chat/usage", get(chat_usage))
        // Static SPA fallback
        .route("/assets/{*path}", get(serve_studio_asset))
        .fallback(get(serve_spa_fallback))
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    let configured = resolve_effective_llm_config(Some(&state.workspace), None).is_some();
    Json(json!({
        "status": "ok",
        "workspace": state.workspace.root.to_string_lossy(),
        "builtin_llm_configured": configured,
        "engine": "rust",
    }))
}

#[derive(Deserialize)]
struct NotifyPayload {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    payload: Value,
}

async fn internal_notify(Json(body): Json<NotifyPayload>) -> Json<Value> {
    global_event_bus().publish(body.kind, body.payload);
    Json(json!({ "ok": true }))
}

#[derive(Deserialize, Default)]
struct EventsQuery {
    #[serde(default)]
    project_id: String,
    #[serde(default)]
    session_id: String,
}

async fn sse_events(
    State(state): State<AppState>,
    Query(q): Query<EventsQuery>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let ws = state.workspace.clone();
    let rx = global_event_bus().subscribe();
    let connected_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let scoped = !q.project_id.is_empty() && !q.session_id.is_empty();
    let pid = q.project_id;
    let sid = q.session_id;

    let stream = futures_util::stream::unfold(
        (ws, rx, true, scoped, pid, sid, connected_at, Instant::now()),
        |(ws, mut rx, mut first, scoped, pid, sid, connected_at, mut next_preview)| async move {
            if first {
                first = false;
                let data = json!({ "type": "connected", "at": utc_now_iso() }).to_string();
                return Some((
                    Ok(Event::default().data(data)),
                    (ws, rx, first, scoped, pid, sid, connected_at, next_preview),
                ));
            }
            loop {
                if scoped && Instant::now() >= next_preview {
                    next_preview = Instant::now() + Duration::from_millis(500);
                    let ws_c = ws.clone();
                    let pid_c = pid.clone();
                    let sid_c = sid.clone();
                    if let Ok(Some(preview)) = tokio::task::spawn_blocking(move || {
                        take_document_preview(&ws_c, &pid_c, &sid_c, connected_at)
                    })
                    .await
                    {
                        let data = serde_json::to_string(&preview).unwrap_or_else(|_| "{}".into());
                        return Some((
                            Ok(Event::default().data(data)),
                            (ws, rx, first, scoped, pid, sid, connected_at, next_preview),
                        ));
                    }
                }
                let wait = if scoped {
                    Duration::from_millis(500)
                } else {
                    Duration::from_secs(20)
                };
                match tokio::time::timeout(wait, rx.recv()).await {
                    Ok(Ok(ev)) => {
                        let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
                        return Some((
                            Ok(Event::default().data(data)),
                            (ws, rx, first, scoped, pid, sid, connected_at, next_preview),
                        ));
                    }
                    Ok(Err(RecvError::Lagged(_))) => continue,
                    Ok(Err(RecvError::Closed)) => return None,
                    Err(_) => {
                        if !scoped {
                            return Some((
                                Ok(Event::default().comment("keepalive")),
                                (ws, rx, first, scoped, pid, sid, connected_at, next_preview),
                            ));
                        }
                    }
                }
            }
        },
    );

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("keepalive"),
    )
}

async fn api_schemas() -> Json<Value> {
    Json(list_all_schemas())
}

async fn api_schema_block(AxumPath(block_type): AxumPath<String>) -> ApiResult<Value> {
    Ok(Json(get_block_schema(&block_type)?))
}

async fn api_skills(State(state): State<AppState>) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let skills = run_blocking(move || Ok(SkillManager::new(&ws, None).list_skills())).await?;
    Ok(Json(json!({ "skills": skills })))
}

async fn list_projects(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "projects": state.workspace.list_projects() }))
}

#[derive(Deserialize)]
struct ProjectCreateBody {
    project_id: String,
    title: Option<String>,
    #[serde(default)]
    description: String,
}

async fn create_project(
    State(state): State<AppState>,
    Json(body): Json<ProjectCreateBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let proj = run_blocking(move || {
        ws.init_project(&body.project_id, body.title.as_deref(), &body.description)
    })
    .await?;
    emit_event(
        &state.workspace,
        "project_created",
        json!({ "project_id": proj.project_id }),
    );
    Ok(Json(json!({
        "status": "ok",
        "project_id": proj.project_id,
    })))
}

async fn remove_project(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let pid = project_id.clone();
    let out = run_blocking(move || {
        // Resolve path if registered so we remove both folder_id and path from recent list.
        // NEVER delete user's real mounted folder on disk!
        if let Ok(proj) = ws.get_project(&pid) {
            let root_str = proj.root.to_string_lossy().to_string();
            let _ = remove_recent_workspace(&root_str);
            if is_standalone_root(&proj.root) {
                let _ = std::fs::remove_dir_all(&proj.root);
            } else if proj.root.starts_with(&ws.projects_dir) && proj.root != ws.projects_dir {
                let _ = std::fs::remove_dir_all(&proj.root);
            }
        }
        let workspaces = remove_recent_workspace(&pid);
        let ui = load_ui_state();
        if ui.get("last_project_id").and_then(Value::as_str) == Some(pid.as_str()) {
            let mut patch = Map::new();
            patch.insert("last_project_id".into(), Value::Null);
            save_ui_state(&patch);
        }
        emit_event(&ws, "project_removed", json!({ "project_id": pid }));
        Ok(json!({
            "status": "ok",
            "removed": pid,
            "workspaces": workspaces,
            "projects": ws.list_projects(),
        }))
    })
    .await?;
    Ok(Json(out))
}

fn context_usage_model(
    ws: &Workspace,
    planner_ref: &str,
    fallback_model: &str,
) -> (String, Option<String>) {
    let selection = if planner_ref.is_empty() {
        Map::new()
    } else {
        model_ref(planner_ref)
    };
    let over = if selection.is_empty() {
        None
    } else {
        Some(&selection)
    };
    let cfg = resolve_effective_llm_config(Some(ws), over);
    let model_id = selection
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| cfg.as_ref().map(|c| c.model.clone()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_model.to_string());
    let configured_ref = if selection
        .get("provider_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        Some(planner_ref.to_string())
    } else {
        context_window_ref(cfg.as_ref())
    };
    (model_id, configured_ref)
}

#[derive(Deserialize)]
struct SessionQuery {
    #[serde(default = "default_session_id")]
    session_id: String,
}
fn default_session_id() -> String {
    "default".into()
}

fn build_project_snapshot(
    ws: &Workspace,
    mut p: ProjectPaths,
    journal: &Journal,
    view: &Value,
    session_id: &str,
) -> bih_core::HarnessResult<Value> {
    if p.document_id.is_empty() && session_id != "new" {
        if let Some(bound) = view["meta"]
            .get("document_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            if p.runtime_dir()
                .join("documents")
                .join(bound)
                .join("local.json")
                .is_file()
            {
                if let Ok(doc_p) = documents::document(&p, bound) {
                    p = doc_p;
                }
            }
        }
    }
    let sm = StateManager::new(p.clone());
    let pm = PageManager::new(ws, p.clone());
    let mut relations: Vec<Value> = Vec::new();
    let mut views_list: Vec<Value> = Vec::new();
    if (!p.document_id.is_empty() || p.layout == ProjectLayout::Legacy) && p.duckdb_path().is_file()
    {
        if let Ok(con) = open_project_db(&p, true) {
            if let Ok(rels) = list_relations(&con) {
                relations = rels
                    .into_iter()
                    .map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
                    .collect();
            }
        }
        views_list = list_views(&p).unwrap_or_default();
    }
    let lineage: Value = if p.lineage_path().is_file() {
        std::fs::read_to_string(p.lineage_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({ "nodes": [], "edges": [] }))
    } else {
        json!({ "nodes": [], "edges": [] })
    };
    let chat_history = view["messages"].clone();
    let (base_perm, base_origin) = permission(&p);
    let session_perm = view["meta"]
        .get("permission_mode")
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "strict" | "auto_write" | "full"));
    let (effective_perm, perm_origin) = if let Some(sp) = session_perm {
        (sp.to_string(), "session".to_string())
    } else {
        (base_perm, base_origin)
    };
    let metric_tree: Value = if p.metric_tree_path().is_file() {
        std::fs::read_to_string(p.metric_tree_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let initialized = p.is_initialized();
    let data_docs = if initialized && p.docs_dir().exists() {
        DataDocManager::new(ws, p.clone()).list_docs()
    } else {
        Vec::new()
    };
    let sources = if initialized || p.sources_manifest_path().is_file() {
        SourceManager::new(ws, p.clone()).list_sources()
    } else {
        Vec::new()
    };
    let assets = if initialized || p.assets_manifest_path().is_file() {
        AssetManager::new(ws, p.clone()).list_assets(None)
    } else {
        Vec::new()
    };
    let explore_cards = if initialized || p.explore_cards_path().is_file() {
        ExploreManager::new(ws, p.clone()).list_cards()
    } else {
        Vec::new()
    };
    let memory_data = if initialized || p.memory_md_path().is_file() || p.calibers_path().is_file()
    {
        ProjectMemoryManager::new(ws, p.clone()).read_memory()
    } else {
        json!({ "memory_md": "", "manual_notes": "", "calibers": [], "notes": [] })
    };
    let cursor = changes::cursor(&p)?;
    let page = pm
        .inspect_page()?
        .get("page")
        .cloned()
        .unwrap_or(Value::Null);
    let page_opt = if page.is_null() { None } else { Some(&page) };
    let sys_prompt_prev = build_system_prompt(ws, Some(&p), "bi", "direct");
    let llm_status = get_public_llm_status(Some(ws));
    let planner = view["meta"]
        .get("planner")
        .and_then(Value::as_str)
        .unwrap_or("");
    let fallback_model = llm_status
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("");
    let (model_id, ctx_ref) = context_usage_model(ws, planner, fallback_model);
    let history_vec = view["history"].as_array().cloned().unwrap_or_default();
    let ctx_usage = estimate_context_usage(
        &sys_prompt_prev,
        &history_vec,
        &model_id,
        ctx_ref.as_deref(),
        0,
    );
    let mut state = sm.load_state();
    let boards = documents::listing(&p)?;
    let standalone = is_standalone_root(&p.root);
    if standalone {
        if let Some(first) = boards.first() {
            let fname = first
                .get("path")
                .and_then(Value::as_str)
                .and_then(|s| Path::new(s).file_name())
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .or_else(|| first.get("title").and_then(Value::as_str))
                .unwrap_or("");
            if let Some(sobj) = state.as_object_mut() {
                sobj.insert("title".into(), json!(fname));
            }
        }
    }
    let extra_dirs: Vec<String> = p
        .extra_roots
        .iter()
        .map(|d| d.to_string_lossy().to_string())
        .collect();
    let global_cfg = load_global_settings();
    let default_send_mode = global_cfg
        .get("default_send_mode")
        .and_then(Value::as_str)
        .unwrap_or("steer")
        .to_string();
    let default_planner = global_cfg
        .get("default_planner")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let default_effort = global_cfg
        .get("default_effort")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();

    Ok(json!({
        "project_id": p.project_id,
        "standalone": standalone,
        "folder_path": p.root.to_string_lossy(),
        "extra_dirs": extra_dirs,
        "layout": p.layout.as_str(),
        "initialized": initialized,
        "legacy_page_available": initialized && p.root.join("page.json").is_file(),
        "state": state,
        "decisions": sm.get_decisions(),
        "patch_lock": sm.get_patch_lock(),
        "page": page,
        "change_cursor": cursor,
        "metadata_revision": changes::metadata_revision(page_opt)?,
        "revisions": changes::revisions(page_opt)?,
        "history": changes::history_state(&p)?,
        "catalog": CatalogManager::new(ws, Some(&p)).list_all(),
        "metric_tree": metric_tree,
        "data_docs": data_docs,
        "relations": relations,
        "views": views_list,
        "skills": SkillManager::new(ws, Some(&p)).list_skills(),
        "sources": sources,
        "assets": assets,
        "image_tags": VALID_IMAGE_TAGS,
        "explore_cards": explore_cards,
        "memory": memory_data,
        "lineage": lineage,
        "chat_history": chat_history,
        "session": view["meta"],
        "sessions": journal.list(Some(view)),
        "queued": view["queued"],
        "default_send_mode": default_send_mode,
        "default_planner": default_planner,
        "default_effort": default_effort,
        "document_id": p.document_id,
        "documents": boards,
        "permission": effective_perm,
        "permission_source": perm_origin,
        "context_usage": ctx_usage,
        "system_prompt_preview": sys_prompt_prev,
        "builtin_llm_configured": llm_status.get("configured").and_then(Value::as_bool).unwrap_or(false),
        "llm_status": llm_status,
    }))
}

async fn project_overview(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let sid = q.session_id;
    let pid_c = project_id.clone();
    let mut data = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &pid_c, sc.as_ref())?;
        let journal = Journal::new(p.clone(), sid.clone());
        let mut job = global_job_manager().get_job_summary(&pid_c, &sid);
        let mut snapshot = Value::Null;
        for _ in 0..2 {
            let mut view = journal.snapshot();
            if !view["unfinished"].is_null() && global_job_manager().get_job(&pid_c, &sid).is_none()
            {
                let _ = journal.interrupt_unfinished(&view["unfinished"]);
                view = journal.snapshot();
            }
            snapshot = build_project_snapshot(&ws, p.clone(), &journal, &view, &sid)?;
            let next_job = global_job_manager().get_job_summary(&pid_c, &sid);
            let same = ["job_id", "status", "document_id"].iter().all(|k| {
                job.as_ref().and_then(|j| j.get(*k)) == next_job.as_ref().and_then(|j| j.get(*k))
            });
            job = next_job;
            if same {
                break;
            }
        }
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("active_job".into(), job.unwrap_or(Value::Null));
            obj.insert(
                "pending_approvals".into(),
                json!(global_approval_broker().list_pending(Some(&pid_c), Some(&sid))),
            );
        }
        Ok(snapshot)
    })
    .await?;
    let _ = &mut data;
    Ok(Json(data))
}

async fn project_relations(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let relations = run_blocking(move || {
        let proj = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let con = open_project_db(&proj, true)?;
        let rels = list_relations(&con)?;
        let mut detailed = Vec::with_capacity(rels.len());
        for rel in rels {
            let columns = get_relation_schema(&con, &rel.name).unwrap_or_default();
            detailed.push(json!({
                "name": rel.name,
                "kind": rel.kind,
                "columns": columns
            }));
        }
        Ok(detailed)
    })
    .await?;
    Ok(Json(json!({ "relations": relations })))
}

#[derive(Deserialize)]
struct SqlQueryBody {
    sql: String,
    #[serde(default = "default_sql_limit")]
    limit: usize,
}
fn default_sql_limit() -> usize {
    500
}

async fn project_sql(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<SqlQueryBody>,
) -> ApiResult<Value> {
    validate_readonly_query(&body.sql)?;
    let max_rows = body.limit.clamp(1, 5000);
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let proj = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let con = open_project_db(&proj, true)?;
        let res = query_json(&con, &body.sql, max_rows)?;
        Ok(json!(res))
    })
    .await?;
    Ok(Json(out))
}

// --- Sources & Materialize ---

async fn list_sources(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let sources = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        Ok(SourceManager::new(&ws, p).list_sources())
    })
    .await?;
    Ok(Json(json!({ "sources": sources })))
}

async fn upload_source(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    mut multipart: Multipart,
) -> ApiResult<Value> {
    let mut filename = "upload.csv".to_string();
    let mut data: Option<Vec<u8>> = None;
    let mut description = String::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| HarnessError::new(format!("解析上传表单失败: {e}")))?
    {
        match field.name() {
            Some("file") => {
                if let Some(f) = field.file_name() {
                    filename = f.to_string();
                }
                data = Some(
                    field
                        .bytes()
                        .await
                        .map_err(|e| HarnessError::new(format!("读取上传文件失败: {e}")))?
                        .to_vec(),
                );
            }
            Some("description") => {
                description = field.text().await.unwrap_or_default();
            }
            _ => {}
        }
    }
    let bytes = data.ok_or_else(|| HarnessError::new("缺少上传文件"))?;
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let entry = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        SourceManager::new(&ws, p).add_uploaded_file(&filename, &bytes, &description)
    })
    .await?;
    Ok(Json(json!({ "status": "ok", "source": entry })))
}

#[derive(Deserialize, Default)]
struct SourcePreviewQuery {
    sheet: Option<String>,
    #[serde(default = "default_preview_limit")]
    limit: usize,
    #[serde(default)]
    offset: usize,
}
fn default_preview_limit() -> usize {
    80
}

async fn preview_source(
    State(state): State<AppState>,
    AxumPath((project_id, source_id)): AxumPath<(String, String)>,
    Query(q): Query<SourcePreviewQuery>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        SourceManager::new(&ws, p).preview_source(
            &source_id,
            q.sheet.as_deref(),
            q.limit,
            q.offset,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct MaterializeBody {
    #[serde(default)]
    specs: Vec<Value>,
    #[serde(default = "default_true")]
    unlock_phase_2: bool,
    #[serde(default)]
    decisions: Value,
    #[serde(default)]
    note: String,
}
fn default_true() -> bool {
    true
}

async fn materialize_sources(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<MaterializeBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mat_res = if !p.document_id.is_empty() && !body.specs.is_empty() {
            let mgr = SourceManager::new(&ws, p.clone());
            let _ = changes::open_changes_db(&p, true)?;
            let sources = mgr.list_sources();
            let by_id: HashMap<String, Value> = sources
                .into_iter()
                .filter_map(|s| {
                    let id = s.get("source_id").and_then(Value::as_str)?.to_string();
                    Some((id, s))
                })
                .collect();
            let mut tasks = Vec::new();
            for spec in &body.specs {
                let sid = spec.get("source_id").and_then(Value::as_str).unwrap_or("");
                let src = by_id
                    .get(sid)
                    .ok_or_else(|| HarnessError::new("当前看板不存在该数据源"))?;
                let fname = src.get("filename").and_then(Value::as_str).unwrap_or("data");
                let sheet = spec.get("sheet").and_then(Value::as_str);
                let tname = spec
                    .get("table_name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| suggest_table_name(fname, sheet));
                let file_path = mgr.resolve_source_file(src)?;
                let mut task = spec.as_object().cloned().unwrap_or_default();
                task.insert("table_name".into(), json!(tname));
                task.insert("source".into(), json!(file_path.to_string_lossy()));
                task.insert("sheet_name".into(), json!(sheet));
                task.insert("filename".into(), json!(fname));
                tasks.push(Value::Object(task));
            }
            models::mutate(
                &ws,
                &p,
                models::MutateOpts {
                    specs: Some(tasks),
                    ..Default::default()
                },
            )?
        } else if !body.specs.is_empty() && p.layout == ProjectLayout::Folder {
            return Err(HarnessError::new("请先选择看板，再导入数据。"));
        } else if !body.specs.is_empty() {
            SourceManager::new(&ws, p.clone()).materialize_sources(&body.specs)?
        } else {
            json!({ "materialized": [] })
        };

        let mut gate_res = Value::Null;
        if body.unlock_phase_2 && p.document_id.is_empty() {
            let note = if body.note.is_empty() {
                "BI 建表向导确认口径并物化数据源"
            } else {
                &body.note
            };
            gate_res = StateManager::new(p.clone()).approve_gate(
                Some(body.decisions),
                "analyst",
                false,
                note,
            )?;
            let _ = ProjectMemoryManager::new(&ws, p).refresh_memory_md();
            emit_event(
                &ws,
                "gate_changed",
                json!({ "project_id": project_id, "phase": "phase_2_modeling" }),
            );
        }
        Ok(json!({
            "status": "ok",
            "materialized": mat_res.get("materialized").cloned().unwrap_or_else(|| json!([])),
            "gate": gate_res,
        }))
    })
    .await?;
    Ok(Json(out))
}

// --- Explore Feed ---

async fn list_explore_cards(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let cards = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        Ok(ExploreManager::new(&ws, p).list_cards())
    })
    .await?;
    Ok(Json(json!({ "cards": cards })))
}

#[derive(Deserialize)]
struct ExploreCardBody {
    kind: String,
    title: String,
    payload: Value,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    source_ref: String,
    card_id: Option<String>,
}

async fn render_explore_card(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<ExploreCardBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ExploreManager::new(&ws, p).render_card(
            &body.kind,
            &body.title,
            body.payload,
            &body.subtitle,
            &body.source_ref,
            body.card_id.as_deref(),
        )
    })
    .await?;
    Ok(Json(out))
}

async fn delete_explore_card(
    State(state): State<AppState>,
    AxumPath((project_id, card_id)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ExploreManager::new(&ws, p).delete_card(&card_id)
    })
    .await?;
    Ok(Json(out))
}

async fn pin_explore_card(
    State(state): State<AppState>,
    AxumPath((project_id, card_id)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ExploreManager::new(&ws, p).pin_card_to_memory(&card_id)
    })
    .await?;
    Ok(Json(out))
}

// --- Assets ---

#[derive(Deserialize, Default)]
struct AssetTagQuery {
    tag: Option<String>,
}

async fn list_assets(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<AssetTagQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let assets = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        Ok(AssetManager::new(&ws, p).list_assets(q.tag.as_deref()))
    })
    .await?;
    Ok(Json(json!({ "assets": assets, "tags": VALID_IMAGE_TAGS })))
}

async fn upload_asset(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    mut multipart: Multipart,
) -> ApiResult<Value> {
    let mut filename = "pasted_image.png".to_string();
    let mut data: Option<Vec<u8>> = None;
    let mut tag = "other".to_string();
    let mut caption = String::new();
    let mut extracted_notes = String::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| HarnessError::new(format!("解析图片上传失败: {e}")))?
    {
        match field.name() {
            Some("file") => {
                if let Some(f) = field.file_name() {
                    filename = f.to_string();
                }
                data = Some(
                    field
                        .bytes()
                        .await
                        .map_err(|e| HarnessError::new(format!("读取图片失败: {e}")))?
                        .to_vec(),
                );
            }
            Some("tag") => tag = field.text().await.unwrap_or_else(|_| "other".into()),
            Some("caption") => caption = field.text().await.unwrap_or_default(),
            Some("extracted_notes") => extracted_notes = field.text().await.unwrap_or_default(),
            _ => {}
        }
    }
    let bytes = data.ok_or_else(|| HarnessError::new("缺少上传图片"))?;
    let ws = state.workspace.clone();
    let entry = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        AssetManager::new(&ws, p).save_image(&filename, &bytes, &tag, &caption, &extracted_notes)
    })
    .await?;
    Ok(Json(json!({ "status": "ok", "asset": entry })))
}

async fn serve_asset_file(
    State(state): State<AppState>,
    AxumPath((project_id, asset_id)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    let ws = state.workspace.clone();
    let (bytes, mime) = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let (path, mime) = AssetManager::new(&ws, p).get_asset_path(&asset_id)?;
        let raw = std::fs::read(&path)?;
        Ok((raw, mime))
    })
    .await?;
    let mut headers = HeaderMap::new();
    if let Ok(ct) = HeaderValue::from_str(&mime) {
        headers.insert(header::CONTENT_TYPE, ct);
    }
    Ok((StatusCode::OK, headers, bytes).into_response())
}

#[derive(Deserialize)]
struct AssetNotesBody {
    tag: Option<String>,
    caption: Option<String>,
    extracted_notes: Option<String>,
    #[serde(default)]
    pin_to_memory: bool,
}

async fn update_asset_notes(
    State(state): State<AppState>,
    AxumPath((project_id, asset_id)): AxumPath<(String, String)>,
    Json(body): Json<AssetNotesBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let asset = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        AssetManager::new(&ws, p).update_asset_notes(
            &asset_id,
            body.tag.as_deref(),
            body.caption.as_deref(),
            body.extracted_notes.as_deref(),
            body.pin_to_memory,
        )
    })
    .await?;
    Ok(Json(json!({ "status": "ok", "asset": asset })))
}

// --- Memory ---

async fn read_memory(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        Ok(ProjectMemoryManager::new(&ws, p).read_memory())
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ManualMemoryBody {
    manual_notes: String,
}

async fn update_manual_memory(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<ManualMemoryBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ProjectMemoryManager::new(&ws, p).update_manual_notes(&body.manual_notes)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct CaliberBody {
    metric: String,
    #[serde(default)]
    confirmed_formula: String,
    candidates: Option<Vec<Value>>,
    #[serde(default)]
    diff_summary: String,
    #[serde(default = "default_draft")]
    status: String,
    #[serde(default)]
    source_ref: String,
    caliber_id: Option<String>,
}
fn default_draft() -> String {
    "draft".into()
}

async fn upsert_caliber(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<CaliberBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let caliber = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ProjectMemoryManager::new(&ws, p).upsert_caliber(
            &body.metric,
            &body.confirmed_formula,
            body.candidates,
            &body.diff_summary,
            &body.status,
            &body.source_ref,
            body.caliber_id.as_deref(),
        )
    })
    .await?;
    Ok(Json(json!({ "status": "ok", "caliber": caliber })))
}

async fn promote_caliber(
    State(state): State<AppState>,
    AxumPath((project_id, caliber_id)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ProjectMemoryManager::new(&ws, p).promote_caliber_to_shared(&caliber_id)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct MemoryNoteBody {
    title: String,
    content: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    source_ref: String,
}

async fn add_memory_note(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<MemoryNoteBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let note = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        ProjectMemoryManager::new(&ws, p).add_note(
            &body.title,
            &body.content,
            Some(body.tags),
            &body.source_ref,
        )
    })
    .await?;
    Ok(Json(json!({ "status": "ok", "note": note })))
}

#[derive(Deserialize)]
struct MemorySearchQuery {
    q: String,
    project_id: Option<String>,
}

async fn memory_search(
    State(state): State<AppState>,
    Query(q): Query<MemorySearchQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out =
        run_blocking(move || Ok(search_workspace_memory(&ws, &q.q, q.project_id.as_deref())))
            .await?;
    Ok(Json(out))
}

// --- Gate & Patch Lock ---

#[derive(Deserialize, Default)]
struct GateApproveBody {
    #[serde(default)]
    decisions: Value,
    #[serde(default = "default_analyst")]
    approved_by: String,
    #[serde(default)]
    skipped: bool,
    #[serde(default)]
    note: String,
}
fn default_analyst() -> String {
    "analyst".into()
}

async fn gate_approve(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<GateApproveBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let res = StateManager::new(p).approve_gate(
            Some(body.decisions),
            &body.approved_by,
            body.skipped,
            &body.note,
        )?;
        emit_event(
            &ws,
            "gate_changed",
            json!({ "project_id": project_id, "phase": "phase_2_modeling" }),
        );
        let mut obj = res.as_object().cloned().unwrap_or_default();
        obj.insert("status".into(), json!("ok"));
        Ok(Value::Object(obj))
    })
    .await?;
    Ok(Json(out))
}

async fn patch_release(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let _ = changes::open_changes_db(&p, true)?;
        let sm = StateManager::new(p);
        if let Some(lock) = sm.get_patch_lock() {
            if let Some(tid) = lock.get("turn_id").and_then(Value::as_str) {
                if let Some(running) = global_job_manager().get_job(&project_id, "default") {
                    if running.job_id == tid && running.is_running() {
                        return Err(HarnessError::new("请先停止当前任务。"));
                    }
                }
            }
        }
        let res = sm.release_patch_lock("Released manually from GUI")?;
        emit_event(
            &ws,
            "patch_lock_changed",
            json!({ "project_id": project_id, "lock": Value::Null }),
        );
        Ok(json!({ "status": "ok", "released": res }))
    })
    .await?;
    Ok(Json(out))
}

// --- Shared Context Governance ---

async fn context_index(State(state): State<AppState>) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || Ok(ContextManager::new(&ws).read_index())).await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct ProposalQuery {
    status: Option<String>,
}

async fn context_proposals(
    State(state): State<AppState>,
    Query(q): Query<ProposalQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let proposals =
        run_blocking(move || Ok(ContextManager::new(&ws).list_proposals(q.status.as_deref())))
            .await?;
    Ok(Json(json!({ "proposals": proposals })))
}

#[derive(Deserialize, Default)]
struct ProposalDecisionBody {
    #[serde(default = "default_analyst")]
    reviewer: String,
    #[serde(default)]
    reason: String,
}

async fn context_approve(
    State(state): State<AppState>,
    AxumPath(proposal_id): AxumPath<String>,
    body: Option<Json<ProposalDecisionBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let reviewer = body.map(|b| b.0.reviewer).unwrap_or_else(default_analyst);
    let out = run_blocking(move || ContextManager::new(&ws).approve_proposal(&proposal_id, &reviewer))
        .await?;
    Ok(Json(out))
}

async fn context_reject(
    State(state): State<AppState>,
    AxumPath(proposal_id): AxumPath<String>,
    body: Option<Json<ProposalDecisionBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let reason = body.map(|b| b.0.reason).unwrap_or_default();
    let out = run_blocking(move || ContextManager::new(&ws).reject_proposal(&proposal_id, &reason))
        .await?;
    Ok(Json(out))
}

// --- Export & Preview Tickets ---

#[derive(Deserialize, Default)]
struct ExportBody {
    #[serde(default = "default_snapshot_mode")]
    mode: String,
}
fn default_snapshot_mode() -> String {
    "snapshot".into()
}

async fn api_export(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    body: Option<Json<ExportBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let mode = body.map(|b| b.0.mode).unwrap_or_else(default_snapshot_mode);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        export_page(&ws, &p, &mode, None)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct PreviewFlagQuery {
    #[serde(default)]
    preview: bool,
}

async fn download_export(
    State(state): State<AppState>,
    AxumPath((project_id, filename)): AxumPath<(String, String)>,
    Query(q): Query<PreviewFlagQuery>,
    scoped: Option<Extension<ScopedDocument>>,
) -> Result<Response, ApiError> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let (bytes, safe_name) = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let safe = Path::new(&filename)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("export.html")
            .to_string();
        let mut target = p.exports_dir().join(&safe);
        if !target.is_file() {
            let alt = p.artifacts_dir().join("exports").join(&safe);
            if alt.is_file() {
                target = alt;
            }
        }
        if !target.is_file() {
            return Err(HarnessError::not_found("Export file not found"));
        }
        Ok((std::fs::read(&target)?, safe))
    })
    .await?;
    if q.preview {
        let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(65536)]).into_owned();
        let mut hdrs = preview_headers(&sample);
        hdrs.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        return Ok((StatusCode::OK, hdrs, bytes).into_response());
    }
    let mut hdrs = HeaderMap::new();
    hdrs.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    if let Ok(cd) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\"")) {
        hdrs.insert(header::CONTENT_DISPOSITION, cd);
    }
    hdrs.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    hdrs.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((StatusCode::OK, hdrs, bytes).into_response())
}

#[derive(Deserialize)]
struct PreviewTicketBody {
    project_id: String,
    kind: String,
    filename: Option<String>,
    doc_id: Option<String>,
    path: Option<String>,
    #[serde(default)]
    download: bool,
}

async fn create_preview_ticket(
    State(state): State<AppState>,
    Json(body): Json<PreviewTicketBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let entry_info = run_blocking(move || {
        let p = ws.get_project(&body.project_id)?;
        let mut target_path: Option<PathBuf> = None;
        let mut doc_id: Option<String> = None;
        let safe_name: String;
        match body.kind.as_str() {
            "export" => {
                let fname = body
                    .filename
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::new("Missing filename"))?;
                safe_name = Path::new(fname)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("preview.html")
                    .to_string();
                let mut target = p.exports_dir().join(&safe_name);
                if !target.is_file() {
                    let alt = p.artifacts_dir().join("exports").join(&safe_name);
                    if alt.is_file() {
                        target = alt;
                    }
                }
                if !target.is_file() {
                    return Err(HarnessError::not_found("Export file not found"));
                }
                target_path = Some(std::fs::canonicalize(&target).unwrap_or(target));
            }
            "doc" => {
                let did = body
                    .doc_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::new("Missing doc_id"))?;
                DataDocManager::new(&ws, p.clone()).inspect_doc(did)?;
                doc_id = Some(did.to_string());
                let base = Path::new(did)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("doc");
                safe_name = format!("{base}.html");
            }
            "file" => {
                let raw = body
                    .path
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::new("Missing path"))?;
                let target = DirectorySandbox::new(&ws, p.clone()).resolve_safe_path(raw, false)?;
                if !target.is_file() {
                    return Err(HarnessError::not_found(format!("File not found: {raw}")));
                }
                safe_name = target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file.html")
                    .to_string();
                target_path = Some(std::fs::canonicalize(&target).unwrap_or(target));
            }
            other => return Err(HarnessError::new(format!("Unknown preview kind: {other}"))),
        }
        Ok(PreviewTicket {
            project_id: p.project_id,
            kind: body.kind,
            safe_name,
            target_path,
            doc_id,
            download: body.download,
            expires_at: Instant::now() + Duration::from_secs(PREVIEW_TICKET_TTL_SECS),
        })
    })
    .await?;

    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let safe_name = entry_info.safe_name.clone();
    state.prune_preview_tickets();
    state
        .preview_tickets
        .lock()
        .unwrap()
        .insert(ticket.clone(), entry_info);
    Ok(Json(json!({
        "ticket": ticket,
        "url": format!("/preview-doc/{ticket}/{}", url_encode_segment(&safe_name)),
        "expires_in": PREVIEW_TICKET_TTL_SECS,
    })))
}

async fn serve_preview_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    AxumPath((ticket, filename)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    if !is_loopback_request(connect_info.as_ref().map(|e| &e.0), &headers) {
        return Err(HarnessError::not_found("Not found").into());
    }
    state.prune_preview_tickets();
    let entry = state
        .preview_tickets
        .lock()
        .unwrap()
        .get(&ticket)
        .cloned();
    let Some(entry) = entry.filter(|e| e.safe_name == filename) else {
        return Err(HarnessError::not_found("Preview link expired or not found").into());
    };
    if entry.kind == "doc" {
        if let Some(doc_id) = entry.doc_id {
            let ws = state.workspace.clone();
            let pid = entry.project_id.clone();
            let html = run_blocking(move || {
                let p = ws.get_project(&pid)?;
                let (_, html) = DataDocManager::new(&ws, p).render_html(&doc_id)?;
                Ok(html)
            })
            .await?;
            if entry.download {
                let mut hdrs = HeaderMap::new();
                hdrs.insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/html; charset=utf-8"),
                );
                if let Ok(cd) = HeaderValue::from_str(&format!(
                    "attachment; filename=\"{}\"",
                    entry.safe_name
                )) {
                    hdrs.insert(header::CONTENT_DISPOSITION, cd);
                }
                hdrs.insert(
                    "x-content-type-options",
                    HeaderValue::from_static("nosniff"),
                );
                hdrs.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return Ok((StatusCode::OK, hdrs, html).into_response());
            }
            let hdrs = preview_headers(&html);
            return Ok((StatusCode::OK, hdrs, Html(html)).into_response());
        }
    }
    let Some(target) = entry.target_path.filter(|p| p.is_file()) else {
        return Err(HarnessError::not_found("Preview file not found").into());
    };
    let bytes = std::fs::read(&target).map_err(HarnessError::from)?;
    if entry.download {
        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        if let Ok(cd) = HeaderValue::from_str(&format!(
            "attachment; filename=\"{}\"",
            entry.safe_name
        )) {
            hdrs.insert(header::CONTENT_DISPOSITION, cd);
        }
        hdrs.insert(
            "x-content-type-options",
            HeaderValue::from_static("nosniff"),
        );
        hdrs.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok((StatusCode::OK, hdrs, bytes).into_response());
    }
    let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(65536)]).into_owned();
    let mut hdrs = preview_headers(&sample);
    hdrs.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    Ok((StatusCode::OK, hdrs, bytes).into_response())
}

// --- Data Docs ---

async fn list_docs(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let docs = run_blocking(move || Ok(DataDocManager::new(&ws, ws.get_project(&project_id)?).list_docs()))
        .await?;
    Ok(Json(json!({ "docs": docs })))
}

async fn inspect_doc(
    State(state): State<AppState>,
    AxumPath((project_id, doc_id)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        DataDocManager::new(&ws, ws.get_project(&project_id)?).inspect_doc(&doc_id)
    })
    .await?;
    Ok(Json(out))
}

async fn upsert_doc(
    State(state): State<AppState>,
    AxumPath((project_id, doc_id)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        DataDocManager::new(&ws, ws.get_project(&project_id)?).upsert_doc(&body, Some(&doc_id))
    })
    .await?;
    Ok(Json(out))
}

async fn delete_doc(
    State(state): State<AppState>,
    AxumPath((project_id, doc_id)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        DataDocManager::new(&ws, ws.get_project(&project_id)?).delete_doc(&doc_id)
    })
    .await?;
    Ok(Json(out))
}

async fn preview_doc(
    State(state): State<AppState>,
    AxumPath((project_id, doc_id)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    let ws = state.workspace.clone();
    let html = run_blocking(move || {
        let (_, html) = DataDocManager::new(&ws, ws.get_project(&project_id)?).render_html(&doc_id)?;
        Ok(html)
    })
    .await?;
    let hdrs = preview_headers(&html);
    Ok((StatusCode::OK, hdrs, Html(html)).into_response())
}

async fn export_doc(
    State(state): State<AppState>,
    AxumPath((project_id, doc_id)): AxumPath<(String, String)>,
    body: Option<Json<Value>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out_path = body.and_then(|b| {
        b.0.get("output_path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
    });
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let safe = match out_path {
            Some(ref raw) => Some(DirectorySandbox::new(&ws, p.clone()).resolve_safe_path(raw, false)?),
            None => None,
        };
        DataDocManager::new(&ws, p).export_doc(&doc_id, safe.as_deref())
    })
    .await?;
    Ok(Json(out))
}

async fn export_all_docs(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out_dir = body.and_then(|b| {
        b.0.get("output_dir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
    });
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let safe = match out_dir {
            Some(ref raw) => Some(DirectorySandbox::new(&ws, p.clone()).resolve_safe_path(raw, true)?),
            None => None,
        };
        DataDocManager::new(&ws, p).export_all_docs(safe.as_deref())
    })
    .await?;
    Ok(Json(out))
}

// --- Project settings, dirs, files, fs-notify ---

#[derive(Deserialize)]
struct FolderSettingsBody {
    inherit_global_calibers: Option<bool>,
    permission_mode: Option<String>,
    #[serde(default)]
    initialize: bool,
}

async fn update_folder_settings(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<FolderSettingsBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        if body.initialize && !p.is_initialized() {
            ensure_project_runtime_initialized(&p, None, "")?;
        }
        let sm = StateManager::new(p.clone());
        let mut st = sm.load_state();
        if let Some(inh) = body.inherit_global_calibers {
            st["inherit_global_calibers"] = json!(inh);
        }
        if let Some(ref pm) = body.permission_mode {
            if matches!(pm.as_str(), "strict" | "auto_write" | "full" | "inherit") {
                st["permission_mode"] = json!(pm);
                if pm == "strict" {
                    global_approval_broker().clear_session_allows(&project_id, None);
                }
            }
        }
        if p.is_initialized()
            || body.initialize
            || body.inherit_global_calibers.is_some()
            || body.permission_mode.is_some()
        {
            ensure_project_runtime_initialized(&p, None, "")?;
            sm.save_state(st.clone())?;
        }
        emit_event(
            &ws,
            "settings_changed",
            json!({ "project_id": project_id, "state": st }),
        );
        Ok(json!({ "status": "ok", "state": st }))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct UpdateExtraDirsBody {
    extra_dirs: Vec<String>,
}

async fn update_extra_dirs(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<UpdateExtraDirsBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        for d in &body.extra_dirs {
            let expanded = bih_core::expand_tilde(Path::new(d));
            if !expanded.is_dir() || std::fs::read_dir(&expanded).is_err() {
                return Err(HarnessError::new("请选择存在且可读写的附加目录"));
            }
        }
        let updated = ws.update_extra_dirs(&p, &body.extra_dirs)?;
        let extra: Vec<String> = updated
            .extra_roots
            .iter()
            .map(|d| d.to_string_lossy().to_string())
            .collect();
        emit_event(
            &ws,
            "files_changed",
            json!({ "project_id": project_id, "extra_dirs": extra }),
        );
        Ok(json!({
            "status": "ok",
            "project_id": project_id,
            "root": updated.root.to_string_lossy(),
            "extra_dirs": extra,
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn fs_notify(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let paths = body
        .and_then(|b| b.0.get("paths").cloned())
        .unwrap_or_else(|| json!([]));
    emit_event(
        &state.workspace,
        "files_changed",
        json!({ "project_id": project_id, "paths": paths }),
    );
    Json(json!({ "ok": true }))
}

#[derive(Deserialize, Default)]
struct FilesTreeQuery {
    #[serde(default)]
    include_hidden: bool,
}

async fn files_tree(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<FilesTreeQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).list_tree(q.include_hidden, 6)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn files_read(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<PathQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).read_file(&q.path)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct FileWriteBody {
    revision: Option<String>,
    #[serde(default)]
    create: bool,
    path: String,
    content: String,
}

async fn files_write(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<FileWriteBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).write_file(
            &body.path,
            &body.content,
            body.revision.as_deref(),
            body.create,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct FilePathBody {
    path: String,
}

async fn files_mkdir(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<FilePathBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).mkdir(&body.path)
    })
    .await?;
    Ok(Json(out))
}

async fn files_delete(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<FilePathBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).delete_path(&body.path)
    })
    .await?;
    Ok(Json(out))
}

async fn files_upload(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    mut multipart: Multipart,
) -> ApiResult<Value> {
    let mut filename = "upload.csv".to_string();
    let mut data: Option<Vec<u8>> = None;
    let mut subdir = String::new();
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| HarnessError::new(format!("解析文件上传失败: {e}")))?
    {
        match field.name() {
            Some("file") => {
                if let Some(f) = field.file_name() {
                    filename = f.to_string();
                }
                data = Some(
                    field
                        .bytes()
                        .await
                        .map_err(|e| HarnessError::new(format!("读取上传文件失败: {e}")))?
                        .to_vec(),
                );
            }
            Some("subdir") => subdir = field.text().await.unwrap_or_default(),
            _ => {}
        }
    }
    let raw = data.ok_or_else(|| HarnessError::new("缺少上传文件"))?;
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let sb = DirectorySandbox::new(&ws, p);
        let fname = Path::new(&filename)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("upload.csv");
        let sub = subdir.trim_matches('/');
        let rel = if sub.is_empty() {
            fname.to_string()
        } else {
            format!("{sub}/{fname}")
        };
        let target = sb.resolve_safe_path(&rel, false)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, &raw)?;
        let rel_out = sb.rel_posix(&target);
        emit_event(
            &ws,
            "files_changed",
            json!({ "project_id": project_id, "path": rel_out, "action": "upload" }),
        );
        Ok(json!({ "status": "ok", "path": rel_out, "bytes": raw.len() }))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct DataPreviewBody {
    path: String,
    sheet: Option<String>,
    #[serde(default = "default_data_preview_limit")]
    limit: usize,
}
fn default_data_preview_limit() -> usize {
    100
}

async fn files_preview_data(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<DataPreviewBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        DirectorySandbox::new(&ws, p).preview_data_file(
            &body.path,
            body.sheet.as_deref(),
            body.limit,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct RunSqlBody {
    sql: String,
    #[serde(default = "default_sql_limit")]
    limit: usize,
    #[serde(default)]
    read_only: bool,
    #[serde(default)]
    file_preview: bool,
}

async fn files_run_sql(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<RunSqlBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let eff_ro = body.read_only || !p.document_id.is_empty() || p.layout == ProjectLayout::Folder;
        DirectorySandbox::new(&ws, p).run_sql(&body.sql, body.limit, eff_ro, body.file_preview)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct RunPythonBody {
    #[serde(default)]
    code: String,
    path: Option<String>,
    #[serde(default = "default_py_timeout")]
    timeout_sec: u64,
}
fn default_py_timeout() -> u64 {
    60
}

async fn files_run_python(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<RunPythonBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        DirectorySandbox::new(&ws, p).run_python(
            &body.code,
            body.path.as_deref(),
            body.timeout_sec,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct IngestFolderFileBody {
    path: String,
    table_name: String,
    sheet: Option<String>,
    #[serde(default = "default_replace_mode")]
    mode: String,
}
fn default_replace_mode() -> String {
    "replace".into()
}

async fn files_ingest_to_db(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<IngestFolderFileBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let abs_target =
            DirectorySandbox::new(&ws, p.clone()).resolve_safe_path(&body.path, false)?;
        if !p.document_id.is_empty() {
            return models::ingest(
                &ws,
                &p,
                &abs_target.to_string_lossy(),
                &body.table_name,
                body.sheet.as_deref(),
                &body.mode,
                None,
                None,
                None,
                None,
            );
        }
        if p.layout == ProjectLayout::Folder {
            return Err(HarnessError::new("请先创建或选择看板"));
        }
        ensure_project_runtime_initialized(&p, None, "")?;
        let res = ingest_data(&p, &abs_target, &body.table_name, body.sheet.as_deref())?;
        emit_event(
            &ws,
            "relations_changed",
            json!({ "project_id": project_id, "table": body.table_name }),
        );
        Ok(res)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct RevealBody {
    #[serde(default)]
    path: String,
    #[serde(default = "default_finder")]
    target: String,
}
fn default_finder() -> String {
    "finder".into()
}

async fn files_reveal(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Json(body): Json<RevealBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let sb = DirectorySandbox::new(&ws, p.clone());
        let target = if body.path.is_empty() {
            p.root.clone()
        } else {
            sb.resolve_safe_path(&body.path, true)?
        };
        let spawned = if body.target == "vscode" {
            Command::new("code").arg(&target).spawn()
        } else if cfg!(target_os = "macos") {
            if target.is_file() {
                Command::new("open").arg("-R").arg(&target).spawn()
            } else {
                Command::new("open").arg(&target).spawn()
            }
        } else {
            let dir = if target.is_dir() {
                target.as_path()
            } else {
                target.parent().unwrap_or(target.as_path())
            };
            Command::new("xdg-open").arg(dir).spawn()
        };
        match spawned {
            Ok(_) => Ok(json!({ "status": "ok", "path": target.to_string_lossy() })),
            Err(e) => Ok(json!({ "status": "error", "message": e.to_string() })),
        }
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct InspectDbQuery {
    path: String,
    table: Option<String>,
}

async fn files_inspect_db(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<InspectDbQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        DirectorySandbox::new(&ws, p).inspect_duckdb_file(&q.path, q.table.as_deref())
    })
    .await?;
    Ok(Json(out))
}

async fn files_raw(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<PathQuery>,
) -> Result<Response, ApiError> {
    let ws = state.workspace.clone();
    let (bytes, mime, name, sandboxed) = run_blocking(move || {
        let p = ws.get_project(&project_id)?;
        let target = DirectorySandbox::new(&ws, p).resolve_safe_path(&q.path, false)?;
        if !target.is_file() {
            return Err(HarnessError::not_found(format!("File not found: {}", q.path)));
        }
        let mime = guess_mime(&target);
        let ext = target
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let sandboxed = matches!(ext.as_str(), "html" | "htm" | "xhtml" | "svg")
            || matches!(
                mime,
                "text/html; charset=utf-8" | "application/xhtml+xml" | "image/svg+xml"
            );
        let name = target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        Ok((std::fs::read(&target)?, mime, name, sandboxed))
    })
    .await?;

    let mut hdrs = HeaderMap::new();
    hdrs.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    hdrs.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    hdrs.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if sandboxed {
        hdrs.insert(
            "content-security-policy",
            HeaderValue::from_static("sandbox; default-src 'none'"),
        );
        if let Ok(cd) = HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")) {
            hdrs.insert(header::CONTENT_DISPOSITION, cd);
        }
    }
    Ok((StatusCode::OK, hdrs, bytes).into_response())
}

// --- 4-Layer Catalog ---

#[derive(Deserialize, Default)]
struct OptProjectQuery {
    project_id: Option<String>,
}

async fn get_catalog(
    State(state): State<AppState>,
    Query(q): Query<OptProjectQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let proj = match q.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        Ok(CatalogManager::new(&ws, proj.as_ref()).list_all())
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct CatalogUpsertBody {
    spec: Value,
    #[serde(default = "default_global_scope")]
    scope: String,
    project_id: Option<String>,
}
fn default_global_scope() -> String {
    "global".into()
}

async fn upsert_catalog_item(
    State(state): State<AppState>,
    AxumPath(kind): AxumPath<String>,
    Json(body): Json<CatalogUpsertBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let proj = match body.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        let cm = CatalogManager::new(&ws, proj.as_ref());
        let scope = if body.scope == "project" && proj.is_some() {
            "project"
        } else {
            "global"
        };
        match kind.as_str() {
            "themes" => cm.upsert_theme(&body.spec, scope),
            "templates" => cm.upsert_template(&body.spec, scope),
            "modules" => cm.upsert_module(&body.spec, scope),
            "components" => cm.upsert_component(&body.spec, scope),
            _ => Err(HarnessError::new(format!("Unknown catalog kind '{kind}'"))),
        }
    })
    .await?;
    Ok(Json(out))
}

async fn delete_catalog_item(
    State(state): State<AppState>,
    AxumPath((kind, item_id)): AxumPath<(String, String)>,
    Query(q): Query<OptProjectQuery>,
) -> ApiResult<Value> {
    if !matches!(
        kind.as_str(),
        "themes" | "templates" | "modules" | "components"
    ) {
        return Err(HarnessError::new(format!("Unknown catalog kind '{kind}'")).into());
    }
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let proj = match q.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        CatalogManager::new(&ws, proj.as_ref()).delete_item(&kind, &item_id)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ApplyModuleBody {
    module_id: String,
    section: Option<String>,
    section_title: Option<String>,
    #[serde(default)]
    id_prefix: String,
    #[serde(default)]
    param_overrides: Map<String, Value>,
}

async fn apply_catalog_module(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<ApplyModuleBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let widgets = CatalogManager::new(&ws, Some(&p)).instantiate_module(
            &body.module_id,
            body.section.as_deref(),
            body.section_title.as_deref(),
            &body.id_prefix,
            Some(&body.param_overrides),
        )?;
        let inserted = PageManager::new(&ws, p).insert_widgets(&widgets, None)?;
        emit_event(
            &ws,
            "canvas_refresh",
            json!({
                "project_id": project_id,
                "targets": ["bi"],
                "tool": "catalog_apply_module",
            }),
        );
        Ok(json!({
            "status": "ok",
            "module_id": body.module_id,
            "inserted_widget_ids": inserted,
        }))
    })
    .await?;
    Ok(Json(out))
}

// --- Approvals & Preview RPC ---

async fn list_approvals(Query(q): Query<OptProjectQuery>) -> Json<Value> {
    Json(json!({
        "pending": global_approval_broker().list_pending(q.project_id.as_deref(), None),
    }))
}

#[derive(Deserialize)]
struct ApprovalDecisionBody {
    decision: String,
    #[serde(default)]
    feedback: String,
}

async fn resolve_approval(
    AxumPath(approval_id): AxumPath<String>,
    Json(body): Json<ApprovalDecisionBody>,
) -> ApiResult<Value> {
    Ok(Json(global_approval_broker().resolve(
        &approval_id,
        &body.decision,
        &body.feedback,
    )?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewBindingBody {
    project_id: String,
    session_id: String,
    document_id: String,
    job_id: String,
    instance: String,
}

impl PreviewBindingBody {
    fn validate(&self) -> Result<(), ApiError> {
        if self.instance.len() < 32 || self.instance.len() > 64 {
            return Err(HarnessError::new("无效的预览窗口标识").into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewReplyBody {
    project_id: String,
    session_id: String,
    document_id: String,
    job_id: String,
    instance: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    png: String,
    #[serde(default)]
    details: Value,
}

async fn preview_grant(
    AxumPath(approval_id): AxumPath<String>,
    Json(body): Json<PreviewBindingBody>,
) -> ApiResult<Value> {
    body.validate()?;
    let turn = get_active_preview(
        &body.job_id,
        &body.project_id,
        &body.session_id,
        &body.document_id,
    )?;
    turn.grant(&approval_id, &body.instance)?;
    Ok(Json(json!({ "ok": true })))
}

async fn preview_revoke(Json(body): Json<PreviewBindingBody>) -> ApiResult<Value> {
    body.validate()?;
    let turn = get_active_preview(
        &body.job_id,
        &body.project_id,
        &body.session_id,
        &body.document_id,
    )?;
    turn.revoke(&body.instance)?;
    Ok(Json(json!({ "ok": true })))
}

async fn preview_claim(
    AxumPath(request_id): AxumPath<String>,
    Json(body): Json<PreviewBindingBody>,
) -> ApiResult<Value> {
    body.validate()?;
    let turn = get_active_preview(
        &body.job_id,
        &body.project_id,
        &body.session_id,
        &body.document_id,
    )?;
    Ok(Json(turn.claim(&body.instance, &request_id)?))
}

async fn preview_complete(
    AxumPath(request_id): AxumPath<String>,
    Json(body): Json<PreviewReplyBody>,
) -> ApiResult<Value> {
    if body.instance.len() < 32
        || body.instance.len() > 64
        || body.error.len() > 240
        || body.png.len() > 16 * 1024 * 1024
    {
        return Err(HarnessError::new("预览结果参数无效").into());
    }
    let turn = get_active_preview(
        &body.job_id,
        &body.project_id,
        &body.session_id,
        &body.document_id,
    )?;
    turn.complete(
        &body.instance,
        &request_id,
        json!({
            "error": body.error,
            "png": body.png,
            "details": body.details,
        }),
    )?;
    Ok(Json(json!({ "ok": true })))
}

// --- Agent Jobs & Chat ---

async fn list_agent_jobs() -> Json<Value> {
    Json(json!({
        "jobs": global_job_manager().list_jobs(),
        "running": global_job_manager().running_jobs(),
    }))
}

#[derive(Deserialize)]
struct AgentStartBody {
    #[serde(default)]
    file_refs: Vec<String>,
    effort: Option<String>,
    target_widget_id: Option<String>,
    target_subcard: Option<Value>,
    revision: Option<String>,
    #[serde(default)]
    active_global_filters: Map<String, Value>,
    #[serde(default = "default_session_id")]
    session_id: String,
    message: String,
    #[serde(default)]
    image_ids: Vec<String>,
    llm_config: Option<Map<String, Value>>,
    permission_mode: Option<String>,
    command_mode: Option<String>,
    #[serde(default = "default_full_mode")]
    mode: String,
}
fn default_full_mode() -> String {
    "full".into()
}

async fn agent_start(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<AgentStartBody>,
) -> ApiResult<Value> {
    let ws = (*state.workspace).clone();
    let sc = scoped.map(|e| e.0);
    let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
    let job = global_job_manager().start_job(
        ws,
        p,
        StartJobOpts {
            message: body.message,
            image_ids: body.image_ids,
            file_refs: body.file_refs,
            llm_config: body.llm_config,
            permission_mode: body.permission_mode,
            command_mode: body.command_mode,
            effort: body.effort,
            target_widget_id: body.target_widget_id,
            target_subcard: body.target_subcard,
            revision: body.revision,
            active_global_filters: body.active_global_filters,
            session_id: body.session_id,
            mode: body.mode,
        },
    )?;
    Ok(Json(json!({ "status": "ok", "job": job.to_summary() })))
}

#[derive(Deserialize)]
struct AgentEventsQuery {
    job_id: String,
    session_id: String,
    #[serde(default)]
    after_seq: usize,
}

async fn agent_events(
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<AgentEventsQuery>,
) -> Result<Response, ApiError> {
    let Some(job) = global_job_manager().get_job(&project_id, &q.session_id) else {
        return Err(HarnessError::new("任务已切换").with_status(409).into());
    };
    if job.job_id != q.job_id {
        return Err(HarnessError::new("任务已切换").with_status(409).into());
    }
    let (events, more) = job.events_slice(q.after_seq, 128);
    let body = serde_json::to_string(&json!({ "events": events, "more": more }))
        .unwrap_or_else(|_| "{}".into());
    let mut hdrs = HeaderMap::new();
    hdrs.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    hdrs.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((StatusCode::OK, hdrs, body).into_response())
}

#[derive(Deserialize)]
struct AgentStreamQuery {
    #[serde(default)]
    after_seq: usize,
    job_id: Option<String>,
    #[serde(default = "default_session_id")]
    session_id: String,
}

fn job_sse_stream(
    job: std::sync::Arc<bih_agent::AgentJob>,
    after_seq: usize,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = job.subscribe();
    let (backlog, _) = job.events_slice(after_seq, 4096);
    let last_sent = if backlog.is_empty() {
        after_seq
    } else {
        after_seq + backlog.len()
    };
    let backlog_iter = std::collections::VecDeque::from(backlog);

    let stream = futures_util::stream::unfold(
        (job, rx, backlog_iter, last_sent),
        |(job, mut rx, mut backlog, mut next_seq)| async move {
            if let Some(ev) = backlog.pop_front() {
                let is_end = matches!(
                    ev.get("type").and_then(Value::as_str),
                    Some("done" | "error" | "cancelled")
                );
                let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
                if is_end && backlog.is_empty() && !job.is_running() {
                    // Emit final event then let next tick close cleanly
                }
                return Some((
                    Ok(Event::default().data(data)),
                    (job, rx, backlog, next_seq),
                ));
            }
            if !job.is_running() {
                let (tail, _) = job.events_slice(next_seq, 128);
                if tail.is_empty() {
                    return None;
                }
                next_seq += tail.len();
                backlog.extend(tail);
                if let Some(ev) = backlog.pop_front() {
                    let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
                    return Some((
                        Ok(Event::default().data(data)),
                        (job, rx, backlog, next_seq),
                    ));
                }
                return None;
            }
            loop {
                match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await {
                    Ok(Ok((seq, ev))) => {
                        if seq < next_seq {
                            continue;
                        }
                        next_seq = seq + 1;
                        let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
                        return Some((
                            Ok(Event::default().data(data)),
                            (job, rx, backlog, next_seq),
                        ));
                    }
                    Ok(Err(RecvError::Lagged(_))) => {
                        let (catchup, _) = job.events_slice(next_seq, 256);
                        if !catchup.is_empty() {
                            next_seq += catchup.len();
                            backlog.extend(catchup);
                            if let Some(ev) = backlog.pop_front() {
                                let data =
                                    serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
                                return Some((
                                    Ok(Event::default().data(data)),
                                    (job, rx, backlog, next_seq),
                                ));
                            }
                        }
                    }
                    Ok(Err(RecvError::Closed)) => return None,
                    Err(_) => {
                        if !job.is_running() {
                            return None;
                        }
                        return Some((
                            Ok(Event::default().comment("keepalive")),
                            (job, rx, backlog, next_seq),
                        ));
                    }
                }
            }
        },
    );

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}

async fn agent_stream(
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<AgentStreamQuery>,
) -> Result<Response, ApiError> {
    let job_opt = global_job_manager().get_job(&project_id, &q.session_id);
    if let Some(ref jid) = q.job_id {
        if job_opt.as_ref().map(|j| j.job_id.as_str()) != Some(jid.as_str()) {
            return Err(HarnessError::new("任务已切换").with_status(409).into());
        }
    }
    let Some(job) = job_opt else {
        let empty = futures_util::stream::empty::<Result<Event, Infallible>>();
        return Ok(Sse::new(empty).into_response());
    };
    let mut resp = job_sse_stream(job, q.after_seq).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    resp.headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(resp)
}

#[derive(Deserialize)]
struct AgentAnswerBody {
    prompt_id: Option<String>,
    #[serde(default)]
    answer: Value,
}

async fn agent_answer(
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    Json(body): Json<AgentAnswerBody>,
) -> ApiResult<Value> {
    Ok(Json(global_job_manager().submit_user_answer(
        &project_id,
        &q.session_id,
        body.prompt_id.as_deref(),
        body.answer,
    )?))
}

#[derive(Deserialize)]
struct AgentCancelQuery {
    #[serde(default = "default_session_id")]
    session_id: String,
    job_id: Option<String>,
}

async fn agent_cancel(
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<AgentCancelQuery>,
) -> ApiResult<Value> {
    Ok(Json(global_job_manager().cancel_job(
        &project_id,
        &q.session_id,
        q.job_id.as_deref(),
    )?))
}

#[derive(Deserialize)]
struct ChatTurnBody {
    message: String,
    #[serde(default)]
    image_ids: Vec<String>,
    llm_config: Option<Map<String, Value>>,
}

async fn chat_sync(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<ChatTurnBody>,
) -> ApiResult<Value> {
    let ws = (*state.workspace).clone();
    let sc = scoped.map(|e| e.0);
    let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
    let job = global_job_manager().start_job(
        ws,
        p,
        StartJobOpts {
            message: body.message,
            image_ids: body.image_ids,
            file_refs: Vec::new(),
            llm_config: body.llm_config,
            permission_mode: None,
            command_mode: None,
            effort: None,
            target_widget_id: None,
            target_subcard: None,
            revision: None,
            active_global_filters: Map::new(),
            session_id: q.session_id,
            mode: "full".into(),
        },
    )?;
    let mut rx = job.subscribe();
    while job.is_running() {
        let _ = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await;
    }
    let (all, _) = job.events_slice(0, 10000);
    Ok(Json(all.into_iter().last().unwrap_or_else(|| json!({}))))
}

#[derive(Deserialize)]
struct StreamChatBody {
    message: String,
    #[serde(default)]
    image_ids: Vec<String>,
    llm_config: Option<Map<String, Value>>,
    permission_mode: Option<String>,
    #[serde(default = "default_full_mode")]
    mode: String,
}

async fn chat_stream(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<StreamChatBody>,
) -> Result<Response, ApiError> {
    let ws = (*state.workspace).clone();
    let sc = scoped.map(|e| e.0);
    let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
    let job = global_job_manager().start_job(
        ws,
        p,
        StartJobOpts {
            message: body.message,
            image_ids: body.image_ids,
            file_refs: Vec::new(),
            llm_config: body.llm_config,
            permission_mode: body.permission_mode,
            command_mode: None,
            effort: None,
            target_widget_id: None,
            target_subcard: None,
            revision: None,
            active_global_filters: Map::new(),
            session_id: q.session_id,
            mode: body.mode,
        },
    )?;
    Ok(job_sse_stream(job, 0).into_response())
}

#[derive(Deserialize)]
struct BtwBody {
    question: String,
    llm_config: Option<Map<String, Value>>,
    planner: Option<String>,
    effort: Option<String>,
}

async fn chat_btw(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<BtwBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let sid = q.session_id;
    let (p, snapshot) = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let snap = Journal::new(p.clone(), sid).snapshot();
        Ok((p, snap))
    })
    .await?;
    let meta = &snapshot["meta"];
    let planner = body
        .planner
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| meta.get("planner").and_then(Value::as_str))
        .unwrap_or("");
    let llm_override = body.llm_config.or_else(|| {
        let m = model_ref(planner);
        if m.is_empty() {
            None
        } else {
            Some(m)
        }
    });
    let effort = body
        .effort
        .as_deref()
        .or_else(|| meta.get("effort").and_then(Value::as_str))
        .unwrap_or("");
    let history = snapshot["history"].as_array().cloned().unwrap_or_default();
    Ok(Json(
        run_btw_question(
            &state.workspace,
            &p,
            &body.question,
            &history,
            llm_override.as_ref(),
            effort,
        )
        .await,
    ))
}

#[derive(Deserialize, Default)]
struct CompactBody {
    #[serde(default)]
    focus_note: String,
    llm_config: Option<Map<String, Value>>,
    #[serde(default = "default_keep_recent")]
    keep_recent: usize,
}
fn default_keep_recent() -> usize {
    4
}

async fn chat_compact(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<CompactBody>,
) -> ApiResult<Value> {
    if let Some(active) = global_job_manager().get_job(&project_id, &q.session_id) {
        if active.is_running() {
            return Err(HarnessError::new("请等待当前任务完成后再压缩会话。").into());
        }
    }
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let sid = q.session_id.clone();
    let pid_c = project_id.clone();
    let (p, snapshot) = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &pid_c, sc.as_ref())?;
        ensure_project_runtime_initialized(&p, None, "")?;
        let snap = Journal::new(p.clone(), sid).snapshot();
        Ok((p, snap))
    })
    .await?;
    let planner = snapshot["meta"]
        .get("planner")
        .and_then(Value::as_str)
        .unwrap_or("");
    let over = body.llm_config.or_else(|| {
        let m = model_ref(planner);
        if m.is_empty() {
            None
        } else {
            Some(m)
        }
    });
    let llm_cfg = resolve_effective_llm_config(Some(&state.workspace), over.as_ref());
    let sys_prompt = build_system_prompt(&state.workspace, Some(&p), "bi", "direct");
    let history = snapshot["history"].as_array().cloned().unwrap_or_default();
    let mref = context_window_ref(llm_cfg.as_ref());
    let res = compact_chat_history(
        &state.workspace,
        &p,
        &history,
        llm_cfg.as_ref(),
        &body.focus_note,
        body.keep_recent,
        &sys_prompt,
        true,
        &q.session_id,
        mref.as_deref(),
    )
    .await?;
    if res.get("status").and_then(Value::as_str) == Some("ok") {
        emit_event(
            &state.workspace,
            "chat_updated",
            json!({
                "project_id": project_id,
                "session_id": q.session_id,
                "compacted": true,
            }),
        );
    }
    Ok(Json(res))
}

async fn chat_usage(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<SessionQuery>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let journal = Journal::new(p.clone(), q.session_id);
        let history = journal.history();
        let llm_status = get_public_llm_status(Some(&ws));
        let sys_prompt = build_system_prompt(&ws, Some(&p), "bi", "direct");
        let planner = journal.view()["meta"]
            .get("planner")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let fallback_model = llm_status
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("");
        let (model_id, ctx_ref) = context_usage_model(&ws, &planner, fallback_model);
        Ok(json!({
            "usage": estimate_context_usage(&sys_prompt, &history, &model_id, ctx_ref.as_deref(), 0),
        }))
    })
    .await?;
    Ok(Json(out))
}

// --- Static Frozen Studio UI ---

async fn serve_studio_asset(
    State(state): State<AppState>,
    AxumPath(rel): AxumPath<String>,
) -> Response {
    let base = state
        .workspace
        .root
        .join("bi-shell")
        .join("dist")
        .join("studio")
        .join("assets");
    let Ok(base_canon) = std::fs::canonicalize(&base) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    let target = base.join(&rel);
    let Ok(target_canon) = std::fs::canonicalize(&target) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    if !target_canon.starts_with(&base_canon) || !target_canon.is_file() {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    match std::fs::read(&target_canon) {
        Ok(bytes) => {
            let mut hdrs = HeaderMap::new();
            hdrs.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(guess_mime(&target_canon)),
            );
            (StatusCode::OK, hdrs, bytes).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn serve_spa_fallback(State(state): State<AppState>, req: axum::extract::Request<Body>) -> Response {
    let path = req.uri().path();
    if path.starts_with("/api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": true, "message": "API route not found" })),
        )
            .into_response();
    }
    let index_html = state
        .workspace
        .root
        .join("bi-shell")
        .join("dist")
        .join("studio")
        .join("index.html");
    if index_html.is_file() {
        if let Ok(bytes) = std::fs::read(&index_html) {
            let mut hdrs = HeaderMap::new();
            hdrs.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            return (StatusCode::OK, hdrs, bytes).into_response();
        }
    }
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": true, "message": "Studio UI index.html not built yet" })),
    )
        .into_response()
}
