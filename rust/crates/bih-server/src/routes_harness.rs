//! LLM configuration & composer routes, session journals & queues, and BIHX document/model/external routes.

use crate::state::{run_blocking, ApiResult, AppState};
use axum::extract::{Path as AxumPath, Query, State};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use bih_agent::{
    benchmark, catalog, fetch_remote_models, get_model_context_window, get_public_llm_status,
    global_approval_broker, global_job_manager, save_efforts, save_llm_settings, save_provider,
    test_llm_connection, Journal,
};
use bih_core::{load_model_context_windows, save_model_context_window, HarnessError};
use bih_domains::DirectorySandbox;
use bih_page::{documents, external, models};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::path::Path;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        // LLM config & composer
        .route("/api/llm/config", get(get_llm_config).post(post_llm_config))
        .route("/api/llm/models", post(post_llm_models))
        .route("/api/llm/test", post(post_llm_test))
        .route(
            "/api/llm/providers",
            get(get_llm_providers).post(post_llm_provider),
        )
        .route("/api/llm/benchmark", post(post_llm_benchmark))
        .route("/api/llm/efforts", post(post_llm_efforts))
        .route(
            "/api/llm/context-windows",
            get(get_context_windows).post(post_context_window),
        )
        .route("/api/projects/{pid}/mentions", get(project_mentions))
        // Sessions & queues
        .route(
            "/api/projects/{pid}/sessions",
            get(list_sessions).post(create_session),
        )
        .route("/api/projects/{pid}/sessions/{sid}", patch(update_session))
        .route(
            "/api/projects/{pid}/sessions/{sid}/events",
            get(session_events),
        )
        .route(
            "/api/projects/{pid}/sessions/{sid}/queue",
            post(session_enqueue),
        )
        .route(
            "/api/projects/{pid}/sessions/{sid}/queue/{qid}",
            delete(session_withdraw),
        )
        .route(
            "/api/projects/{pid}/sessions/{sid}/queue/{qid}/send-now",
            post(session_send_now),
        )
        .route(
            "/api/projects/{pid}/sessions/{sid}/steer",
            post(session_steer),
        )
        .route(
            "/api/projects/{pid}/sessions/{sid}/approvals/clear",
            post(session_clear_approvals),
        )
        // Documents, models, external sources
        .route(
            "/api/projects/{pid}/documents",
            get(list_documents).post(create_document),
        )
        .route(
            "/api/projects/{pid}/legacy/relations",
            get(legacy_relations),
        )
        .route("/api/documents/open", post(open_document_file))
        .route(
            "/api/projects/{pid}/documents/{did}/save",
            post(save_document),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/model",
            get(document_model),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/ingest",
            post(document_ingest),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external",
            get(document_external_status),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external/inspect",
            post(document_external_inspect),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external/add",
            post(document_external_add),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external/pack",
            post(document_external_pack),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external/refresh",
            post(document_external_refresh),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/external/relink",
            post(document_external_relink),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/views",
            post(document_upsert_view),
        )
        .route(
            "/api/projects/{pid}/documents/{did}/refresh",
            post(document_refresh),
        )
}

async fn get_llm_config(State(state): State<AppState>) -> Json<Value> {
    Json(get_public_llm_status(Some(&state.workspace)))
}

async fn post_llm_config(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let map = body.as_object().cloned().unwrap_or_default();
    let res = run_blocking(move || save_llm_settings(&ws, &map)).await?;
    Ok(Json(res))
}

async fn post_llm_models(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let over = body.and_then(|b| b.0.as_object().cloned()).filter(|m| !m.is_empty());
    Json(fetch_remote_models(&state.workspace, over.as_ref()).await)
}

async fn post_llm_test(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let over = body.and_then(|b| b.0.as_object().cloned()).filter(|m| !m.is_empty());
    Json(test_llm_connection(&state.workspace, over.as_ref()).await)
}

async fn get_llm_providers(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "providers": catalog(&state.workspace, true) }))
}

async fn post_llm_provider(Json(body): Json<Value>) -> ApiResult<Value> {
    let map = body.as_object().cloned().unwrap_or_default();
    Ok(Json(save_provider(&map)?))
}

#[derive(Deserialize, Default)]
struct BenchmarkBody {
    #[serde(default, rename = "ref")]
    model_ref: String,
}

async fn post_llm_benchmark(
    State(state): State<AppState>,
    Json(body): Json<BenchmarkBody>,
) -> Json<Value> {
    Json(benchmark(&state.workspace, &body.model_ref).await)
}

#[derive(Deserialize)]
struct EffortBody {
    #[serde(rename = "ref")]
    model_ref: String,
    levels: Option<Vec<String>>,
    default_effort: Option<String>,
}

async fn post_llm_efforts(
    State(state): State<AppState>,
    Json(body): Json<EffortBody>,
) -> ApiResult<Value> {
    let res = save_efforts(
        &state.workspace,
        &body.model_ref,
        body.levels,
        body.default_effort.as_deref(),
    )?;
    Ok(Json(res))
}

async fn get_context_windows() -> Json<Value> {
    Json(json!({ "overrides": load_model_context_windows() }))
}

#[derive(Deserialize)]
struct ContextWindowBody {
    #[serde(rename = "ref")]
    model_ref: String,
    tokens: Option<i64>,
}

async fn post_context_window(Json(body): Json<ContextWindowBody>) -> ApiResult<Value> {
    let r = body.model_ref.trim();
    let Some((provider_id, model_id)) = r.split_once("::") else {
        return Err(HarnessError::new("请使用 provider::model 格式指定模型").into());
    };
    if provider_id.trim().is_empty()
        || model_id.trim().is_empty()
        || r.len() > 512
        || r.chars().any(|c| (c as u32) < 32)
    {
        return Err(HarnessError::new("请使用 provider::model 格式指定模型").into());
    }
    if let Some(t) = body.tokens {
        if t <= 0 {
            return Err(
                HarnessError::new("上下文窗口必须是正整数，或传 null 恢复估算值").into(),
            );
        }
    }
    let overrides = save_model_context_window(r, body.tokens);
    let effective = get_model_context_window(model_id, Some(r));
    Ok(Json(json!({
        "status": "ok",
        "ref": r,
        "tokens": body.tokens,
        "effective_tokens": effective,
        "overrides": overrides,
    })))
}

#[derive(Deserialize, Default)]
struct MentionsQuery {
    #[serde(default)]
    q: String,
    #[serde(default = "default_mentions_limit")]
    limit: usize,
}
fn default_mentions_limit() -> usize {
    20
}

async fn project_mentions(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
    Query(q): Query<MentionsQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let limit = q.limit.clamp(1, 40);
    let query_str: String = q.q.chars().take(256).collect();
    let paths = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        Ok(DirectorySandbox::new(&ws, p).search_paths(&query_str, limit))
    })
    .await?;
    Ok(Json(json!({ "paths": paths })))
}

async fn list_sessions(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sessions = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        Ok(Journal::new(p, "default").list(None))
    })
    .await?;
    Ok(Json(json!({ "sessions": sessions })))
}

async fn create_session(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let patch = body.as_object().cloned().unwrap_or_default();
    let out = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        let sid = Uuid::new_v4().simple().to_string();
        Journal::new(p, sid).update(&patch)
    })
    .await?;
    Ok(Json(out))
}

async fn update_session(
    State(state): State<AppState>,
    AxumPath((pid, sid)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    if sid == "new" {
        return Err(HarnessError::new("请先创建会话").into());
    }
    let ws = state.workspace.clone();
    let patch = body.as_object().cloned().unwrap_or_default();
    let out = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        Journal::new(p, sid).update(&patch)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct AfterQuery {
    #[serde(default)]
    after: usize,
}

async fn session_events(
    State(state): State<AppState>,
    AxumPath((pid, sid)): AxumPath<(String, String)>,
    Query(q): Query<AfterQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let events = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        Ok(Journal::new(p, sid).events(q.after))
    })
    .await?;
    Ok(Json(json!({ "events": events })))
}

async fn session_enqueue(
    State(state): State<AppState>,
    AxumPath((pid, sid)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let mut p = ws.get_project(&pid)?;
        if let Some(did) = body
            .get("document_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            p = documents::document(&p, did)?;
        }
        let message = body.get("message").and_then(Value::as_str).unwrap_or("");
        let permission_mode = body
            .get("permission_mode")
            .and_then(Value::as_str)
            .map(String::from);
        let file_refs: Vec<String> = body
            .get("file_refs")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let effort = body.get("effort").and_then(Value::as_str).map(String::from);
        let target_widget_id = body
            .get("target_widget_id")
            .and_then(Value::as_str)
            .map(String::from);
        let target_subcard = body.get("target_subcard").cloned().filter(|v| !v.is_null());
        let revision = body
            .get("revision")
            .and_then(Value::as_str)
            .map(String::from);
        global_job_manager().enqueue(
            &ws,
            &p,
            &sid,
            message,
            permission_mode,
            file_refs,
            effort,
            target_widget_id,
            target_subcard,
            revision,
            body.get("active_global_filters")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
        )
    })
    .await?;
    Ok(Json(out))
}

async fn session_withdraw(
    State(state): State<AppState>,
    AxumPath((pid, sid, qid)): AxumPath<(String, String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        global_job_manager().withdraw(&p, &sid, &qid)
    })
    .await?;
    Ok(Json(out))
}

async fn session_send_now(
    State(state): State<AppState>,
    AxumPath((pid, sid, qid)): AxumPath<(String, String, String)>,
) -> ApiResult<Value> {
    let ws = (*state.workspace).clone();
    let p = ws.get_project(&pid)?;
    let out = global_job_manager().send_queued_now(ws, p, &sid, &qid)?;
    Ok(Json(out))
}

async fn session_steer(
    State(state): State<AppState>,
    AxumPath((pid, sid)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let mut p = ws.get_project(&pid)?;
        if let Some(did) = body
            .get("document_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            p = documents::document(&p, did)?;
        }
        let message = body.get("message").and_then(Value::as_str).unwrap_or("");
        let file_refs: Vec<String> = body
            .get("file_refs")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        global_job_manager().steer(&ws, &p, &sid, message, file_refs)
    })
    .await?;
    Ok(Json(out))
}

async fn session_clear_approvals(
    AxumPath((pid, sid)): AxumPath<(String, String)>,
) -> Json<Value> {
    global_approval_broker().clear_session_allows(&pid, Some(&sid));
    Json(json!({ "ok": true }))
}

async fn list_documents(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let docs = run_blocking(move || documents::listing(&ws.get_project(&pid)?)).await?;
    Ok(Json(json!({ "documents": docs })))
}

async fn legacy_relations(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let rels = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        if !p.is_initialized() || !p.duckdb_path().is_file() {
            return Ok(Vec::new());
        }
        documents::schema(&p)
    })
    .await?;
    Ok(Json(json!({ "relations": rels })))
}

async fn create_document(
    State(state): State<AppState>,
    AxumPath(pid): AxumPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.get_project(&pid)?;
        let title = body.get("title").and_then(Value::as_str);
        let datasets: Vec<String> = body
            .get("datasets")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let widgets = body.get("widgets").and_then(Value::as_array).cloned();
        let legacy = body.get("legacy").and_then(Value::as_bool).unwrap_or(false);
        let target_path = body
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let created = documents::create_draft(&ws, &p, title, &datasets, widgets.as_deref(), legacy)?;
        if let Some(tp) = target_path {
            let did = created
                .get("document_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !did.is_empty() {
                let d = documents::document(&p, did)?;
                let rel = if tp.to_ascii_lowercase().ends_with(".bihx") {
                    tp
                } else {
                    format!("{tp}.bihx")
                };
                return documents::save_with_datasets(&ws, &d, Some(Path::new(&rel)), None, None);
            }
        }
        Ok(created)
    })
    .await?;
    Ok(Json(out))
}

async fn open_document_file(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let path_str = body
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("缺少 path 参数"))?;
        let proj = match body
            .get("project_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        documents::open_file(&ws, Path::new(path_str), proj.as_ref())
    })
    .await?;
    Ok(Json(out))
}

async fn save_document(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let target = body
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        let revision = body.get("revision").and_then(Value::as_str);
        let datasets: Option<Vec<String>> = body.get("datasets").and_then(Value::as_array).map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        });
        documents::save_with_datasets(&ws, &d, target, revision, datasets.as_deref())
    })
    .await?;
    Ok(Json(out))
}

async fn document_model(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        models::describe(&d)
    })
    .await?;
    Ok(Json(out))
}

async fn document_ingest(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let src_raw = body.get("source").and_then(Value::as_str).unwrap_or("");
        let src = DirectorySandbox::new(&ws, d.clone()).resolve_safe_path(src_raw, false)?;
        let table_name = body.get("table_name").and_then(Value::as_str).unwrap_or("");
        let sheet_name = body.get("sheet_name").and_then(Value::as_str);
        let mode = body
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("replace");
        let revision = body.get("revision").and_then(Value::as_str);
        let source_table = body.get("source_table").and_then(Value::as_str);
        let source_schema = body.get("source_schema").and_then(Value::as_str);
        models::ingest(
            &ws,
            &d,
            &src.to_string_lossy(),
            table_name,
            sheet_name,
            mode,
            revision,
            None,
            source_table,
            source_schema,
        )
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_status(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        external::status(&ws, &d)
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_inspect(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        external::inspect_source(&ws, &d, path)
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_add(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        let tables = body
            .get("tables")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let revision = body.get("revision").and_then(Value::as_str);
        external::add(&ws, &d, path, &tables, revision)
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_pack(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let mode = body
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("reference");
        let source_ids: Option<Vec<String>> = body.get("source_ids").and_then(Value::as_array).map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        });
        let revision = body.get("revision").and_then(Value::as_str);
        external::pack(&ws, &d, mode, source_ids.as_deref(), revision)
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_refresh(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let source_ids: Option<Vec<String>> = body.get("source_ids").and_then(Value::as_array).map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        });
        let revision = body.get("revision").and_then(Value::as_str);
        external::refresh(&ws, &d, source_ids.as_deref(), revision)
    })
    .await?;
    Ok(Json(out))
}

async fn document_external_relink(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        external::relink(
            &ws,
            &d,
            body.get("source_id").and_then(Value::as_str),
            body.get("path").and_then(Value::as_str),
            body.get("directory").and_then(Value::as_str),
            body.get("revision").and_then(Value::as_str),
        )
    })
    .await?;
    Ok(Json(out))
}

async fn document_upsert_view(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let view_name = body.get("view_name").and_then(Value::as_str).unwrap_or("");
        let sql_text = body.get("sql_text").and_then(Value::as_str).unwrap_or("");
        let strict = body.get("strict").and_then(Value::as_bool).unwrap_or(false);
        let revision = body.get("revision").and_then(Value::as_str);
        models::upsert(&ws, &d, view_name, sql_text, strict, revision)
    })
    .await?;
    Ok(Json(out))
}

async fn document_refresh(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    body: Option<Json<Value>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let rev = body.and_then(|b| {
        b.0.get("revision")
            .and_then(Value::as_str)
            .map(String::from)
    });
    let out = run_blocking(move || {
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        documents::refresh(&ws, &d, rev.as_deref())
    })
    .await?;
    Ok(Json(out))
}

pub fn _unused_map_ref(_: Map<String, Value>) {}
