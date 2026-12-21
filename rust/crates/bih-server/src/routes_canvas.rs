//! Canvas display, optimistic-concurrency widget mutations, SSE change feed,
//! semantic widget query execution, theme switch, and HTML card bridge.

use crate::state::{resolve_scoped_project, run_blocking, ApiError, ApiResult, AppState, ScopedDocument};
use axum::extract::{Extension, Path as AxumPath, Query, State};
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use bih_core::HarnessError;
use bih_db::{get_relation_schema, open_project_db_opts};
use bih_page::{changes, documents, external, html_data, models, CatalogManager, PageManager};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::convert::Infallible;
use std::time::Duration;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/projects/{project_id}/canvas/display",
            get(canvas_display),
        )
        .route(
            "/api/projects/{project_id}/canvas/create",
            post(canvas_create),
        )
        .route(
            "/api/projects/{project_id}/canvas/info",
            patch(canvas_update_info),
        )
        .route(
            "/api/projects/{project_id}/changes/check",
            get(changes_check),
        )
        .route(
            "/api/projects/{project_id}/changes/undo",
            post(changes_undo),
        )
        .route(
            "/api/projects/{project_id}/changes/redo",
            post(changes_redo),
        )
        .route(
            "/api/projects/{project_id}/changes/stream",
            get(changes_stream),
        )
        .route("/api/projects/{project_id}/widgets", post(widget_insert))
        .route(
            "/api/projects/{project_id}/widgets/tree",
            post(widget_tree_edit),
        )
        .route(
            "/api/projects/{project_id}/widgets/reorder",
            post(widget_reorder),
        )
        .route(
            "/api/projects/{project_id}/widgets/{widget_id}",
            get(widget_read).patch(widget_patch).delete(widget_delete),
        )
        .route(
            "/api/projects/{project_id}/widgets/{widget_id}/query",
            post(widget_query),
        )
        .route("/api/projects/{project_id}/query_all", post(query_all))
        .route(
            "/api/projects/{project_id}/relations/{name}/schema",
            get(relation_schema),
        )
        .route("/api/projects/{project_id}/theme", post(switch_theme))
        .route(
            "/api/projects/{pid}/documents/{did}/html",
            post(html_card_bridge),
        )
}

async fn canvas_display(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        if p.document_id.is_empty() || p.document_dir().join(".creating").exists() {
            return Err(HarnessError::not_found("看板不存在"));
        }
        let cursor = changes::cursor(&p)?;
        let spec = PageManager::new(&ws, p.clone()).load_page()?;
        let catalog = CatalogManager::new(&ws, Some(&p));
        let mt_path = p.metric_tree_path();
        let metric_tree: Value = if spec["metric_tree"].is_object() {
            spec["metric_tree"].clone()
        } else if mt_path.is_file() {
            std::fs::read_to_string(&mt_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        Ok(json!({
            "project_id": p.project_id,
            "document_id": p.document_id,
            "page": spec,
            "change_cursor": cursor,
            "metadata_revision": changes::metadata_revision(Some(&spec))?,
            "revisions": changes::revisions(Some(&spec))?,
            "history": {},
            "metric_tree": metric_tree,
            "catalog": {
                "custom_themes": catalog.load_bucket("themes"),
                "components": catalog.load_bucket("components"),
            },
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn canvas_create(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let _ = changes::open_changes_db(&p, true)?;
        if p.page_path().exists() {
            return Err(HarnessError::revision_conflict("看板已经存在，请重新载入。"));
        }
        let mut pm = PageManager::new(&ws, p);
        pm.init_page(
            "monitor",
            "exec_brief",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct CanvasInfoBody {
    metadata_revision: String,
    title: String,
    subtitle: String,
    org_badge: String,
    caliber_note: String,
    data_range: String,
}

async fn canvas_update_info(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<CanvasInfoBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let _ = changes::open_changes_db(&p, true)?;
        let mut pm = PageManager::new(&ws, p);
        let current = pm.load_page()?;
        if changes::metadata_revision(Some(&current))? != body.metadata_revision {
            return Err(HarnessError::revision_conflict(
                "看板信息已变更，请重新打开并核对。",
            ));
        }
        if body.title.trim().is_empty() {
            return Err(HarnessError::new("看板标题不能为空。"));
        }
        pm.set_meta(
            Some(&body.title),
            Some(&body.subtitle),
            Some(&body.org_badge),
            None,
            Some(&body.data_range),
            Some(&body.caliber_note),
            None,
            None,
            None,
        )
    })
    .await?;
    Ok(Json(out))
}

async fn changes_check(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let pm = PageManager::new(&ws, p);
        let spec = pm.load_page_or_none()?;
        let rev = changes::revisions(spec.as_ref())?;
        let order: Vec<String> = rev.keys().cloned().collect();
        Ok(json!({
            "revisions": rev,
            "order": order,
            "metadata_revision": changes::metadata_revision(spec.as_ref())?,
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn widget_read(
    State(state): State<AppState>,
    AxumPath((project_id, widget_id)): AxumPath<(String, String)>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let pm = PageManager::new(&ws, p);
        changes::get_widget(&pm, &widget_id)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct MutationBody {
    patch: Value,
    revision: String,
    #[serde(default)]
    active_global_filters: Map<String, Value>,
    #[serde(default)]
    replace: bool,
}

async fn widget_patch(
    State(state): State<AppState>,
    AxumPath((project_id, widget_id)): AxumPath<(String, String)>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<MutationBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        changes::edit(
            &mut pm,
            &widget_id,
            &body.patch,
            Some(&body.revision),
            false,
            Some(&body.active_global_filters),
            body.replace,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct InsertBody {
    spec: Value,
    #[serde(default)]
    active_global_filters: Map<String, Value>,
}

async fn widget_insert(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<InsertBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        let wid = format!("w_{}", Uuid::new_v4().simple());
        changes::edit(
            &mut pm,
            &wid,
            &body.spec,
            None,
            true,
            Some(&body.active_global_filters),
            false,
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct DeleteWidgetQuery {
    revision: String,
}

async fn widget_delete(
    State(state): State<AppState>,
    AxumPath((project_id, widget_id)): AxumPath<(String, String)>,
    Query(q): Query<DeleteWidgetQuery>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let _ = changes::open_changes_db(&p, true)?;
        let mut pm = PageManager::new(&ws, p);
        let item = changes::get_widget(&pm, &widget_id)?;
        changes::check_revision(&item["widget"], Some(&q.revision))?;
        let rev_count = item
            .get("revisions")
            .and_then(Value::as_object)
            .map(|m| m.len())
            .unwrap_or(0);
        if rev_count > 1 {
            return Err(HarnessError::revision_conflict(
                "删除含子项的卡片需确认整棵子树。",
            ));
        }
        pm.delete_widget(&widget_id)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct TreeEditBody {
    widget_id: String,
    action: String,
    revision: String,
    parent_id: Option<String>,
    index: Option<usize>,
    subtree_revision: Option<String>,
}

async fn widget_tree_edit(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<TreeEditBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        changes::tree_edit(
            &mut pm,
            &body.action,
            &body.widget_id,
            &body.revision,
            body.parent_id.as_deref(),
            body.index,
            body.subtree_revision.as_deref(),
        )
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct MoveBody {
    widget_id: String,
    target: String,
    revision: String,
    #[serde(default)]
    after: bool,
}

async fn widget_reorder(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<MoveBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        changes::move_widget(&mut pm, &body.widget_id, &body.target, &body.revision, body.after)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct HistoryBody {
    group_id: Option<String>,
}

async fn changes_undo(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    body: Option<Json<HistoryBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let gid = body.and_then(|b| b.0.group_id);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        changes::replay(&mut pm, false, gid.as_deref())
    })
    .await?;
    Ok(Json(out))
}

async fn changes_redo(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let mut pm = PageManager::new(&ws, p);
        changes::replay(&mut pm, true, None)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct ChangesStreamQuery {
    #[serde(default)]
    after: i64,
}

async fn changes_stream(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    Query(q): Query<ChangesStreamQuery>,
    headers: HeaderMap,
    scoped: Option<Extension<ScopedDocument>>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let project = run_blocking(move || resolve_scoped_project(&ws, &project_id, sc.as_ref())).await?;

    let initial_cursor = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(q.after);

    let stream = futures_util::stream::unfold(
        (project, initial_cursor, 0u64),
        |(project, mut cursor, mut idle)| async move {
            loop {
                let p_clone = project.clone();
                let batch_res =
                    tokio::task::spawn_blocking(move || changes::feed(&p_clone, cursor)).await;
                if let Ok(Ok(mut batch)) = batch_res {
                    let has_events = batch
                        .get("events")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    let is_reset = batch
                        .get("reset")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if has_events || is_reset {
                        if let Some(c) = batch.get("cursor").and_then(Value::as_i64) {
                            cursor = c;
                        }
                        idle = 0;
                        let p_hist = project.clone();
                        if let Ok(Ok(hist)) =
                            tokio::task::spawn_blocking(move || changes::history_state(&p_hist))
                                .await
                        {
                            if let Some(obj) = batch.as_object_mut() {
                                obj.insert("history".into(), hist);
                            }
                        }
                        let data = serde_json::to_string(&batch).unwrap_or_else(|_| "{}".into());
                        let ev = Event::default().id(cursor.to_string()).data(data);
                        tokio::time::sleep(Duration::from_millis(180)).await;
                        return Some((Ok(ev), (project, cursor, idle)));
                    }
                }
                if idle % 60 == 0 {
                    idle += 1;
                    tokio::time::sleep(Duration::from_millis(180)).await;
                    return Some((Ok(Event::default().comment("ready")), (project, cursor, idle)));
                }
                idle += 1;
                tokio::time::sleep(Duration::from_millis(180)).await;
            }
        },
    );

    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("ready")))
}

#[derive(Deserialize, Default)]
struct QueryRequestBody {
    #[serde(default)]
    active_global_filters: Map<String, Value>,
}

async fn widget_query(
    State(state): State<AppState>,
    AxumPath((project_id, widget_id)): AxumPath<(String, String)>,
    scoped: Option<Extension<ScopedDocument>>,
    body: Option<Json<QueryRequestBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let filters = body.map(|b| b.0.active_global_filters).unwrap_or_default();
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let pm = PageManager::new(&ws, p);
        pm.query_widget_data(&widget_id, Some(&filters), None, None, None)
    })
    .await?;
    Ok(Json(out))
}

async fn query_all(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    body: Option<Json<QueryRequestBody>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let filters = body.map(|b| b.0.active_global_filters).unwrap_or_default();
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let pm = PageManager::new(&ws, p.clone());
        let insp = pm.inspect_page()?;
        let Some(page) = insp.get("page").filter(|v| !v.is_null()) else {
            return Ok(json!({ "results": {} }));
        };
        let missing: Vec<String> = if !p.document_id.is_empty() {
            documents::info(&p)?
                .get("missing")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let con = open_project_db_opts(&p, true, true)?;
        let mut results = Map::new();
        if let Some(widgets) = page.get("widgets").and_then(Value::as_array) {
            for w in widgets {
                let wid = w.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                if wid.is_empty() {
                    continue;
                }
                if let Some(m) = external::missing_result(w, &missing) {
                    results.insert(wid, m);
                    continue;
                }
                match pm.query_widget_data(&wid, Some(&filters), Some(&con), Some(w), Some(page)) {
                    Ok(res) => {
                        results.insert(wid, res);
                    }
                    Err(e) => {
                        results.insert(
                            wid.clone(),
                            json!({ "widget_id": wid, "error": e.message }),
                        );
                    }
                }
            }
        }
        Ok(json!({ "results": results }))
    })
    .await?;
    Ok(Json(out))
}

async fn relation_schema(
    State(state): State<AppState>,
    AxumPath((project_id, name)): AxumPath<(String, String)>,
    scoped: Option<Extension<ScopedDocument>>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        let con = open_project_db_opts(&p, true, true)?;
        let cols = get_relation_schema(&con, &name)
            .map_err(|e| HarnessError::new(format!("读取字段失败：{}", e.message)))?;
        Ok(json!({ "columns": cols }))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ThemeSwitchBody {
    theme: String,
}

async fn switch_theme(
    State(state): State<AppState>,
    AxumPath(project_id): AxumPath<String>,
    scoped: Option<Extension<ScopedDocument>>,
    Json(body): Json<ThemeSwitchBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let sc = scoped.map(|e| e.0);
    let out = run_blocking(move || {
        let p = resolve_scoped_project(&ws, &project_id, sc.as_ref())?;
        PageManager::new(&ws, p).set_theme(&body.theme)
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct HtmlCardCallBody {
    card_id: String,
    card_revision: String,
    op: String,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    filters: Map<String, Value>,
}

async fn html_card_bridge(
    State(state): State<AppState>,
    AxumPath((pid, did)): AxumPath<(String, String)>,
    Json(body): Json<HtmlCardCallBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        if body.card_revision.is_empty() {
            return Err(HarnessError::new("HTML 卡片操作参数无效"));
        }
        let d = documents::document(&ws.get_project(&pid)?, &did)?;
        let _ = changes::open_changes_db(&d, true)?;
        let mut pm = PageManager::new(&ws, d.clone());
        let card = changes::get_widget(&pm, &body.card_id)?;
        if card["widget"].get("type").and_then(Value::as_str) != Some("html")
            || card.get("revision").and_then(Value::as_str) != Some(body.card_revision.as_str())
        {
            return Err(HarnessError::revision_conflict("HTML 卡片已变更"));
        }
        let args = &body.args;
        let val = match body.op.as_str() {
            "node" => {
                let target_id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&body.card_id);
                changes::get_widget(&pm, target_id)?
            }
            "board" => {
                let page = pm.load_page()?;
                let rev = documents::info(&d)?["revision"].clone();
                json!({
                    "title": page.get("title").cloned().unwrap_or(json!("")),
                    "widgets": page.get("widgets").cloned().unwrap_or(json!([])),
                    "filters": body.filters,
                    "revision": rev,
                })
            }
            "model" => {
                let model = models::describe(&d)?;
                let mut picked = Map::new();
                for k in ["relations", "views", "datasets", "missing", "revision", "data_date"] {
                    if let Some(v) = model.get(k) {
                        picked.insert(k.into(), v.clone());
                    }
                }
                Value::Object(picked)
            }
            "query" => {
                let mut q = args
                    .get("query")
                    .cloned()
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                if let Some(obj) = q.as_object_mut() {
                    let lim = obj
                        .get("limit")
                        .and_then(Value::as_i64)
                        .unwrap_or(10000)
                        .clamp(1, 10000);
                    obj.insert("limit".into(), json!(lim));
                }
                let eff_filters = match args.get("filters") {
                    Some(Value::Object(m)) => m.clone(),
                    Some(_) => return Err(HarnessError::new("筛选值无效")),
                    None => body.filters.clone(),
                };
                let candidate = json!({ "type": "html", "query": q });
                pm.query_widget_data(
                    &body.card_id,
                    Some(&eff_filters),
                    None,
                    Some(&candidate),
                    None,
                )?
            }
            "dataset" | "view" => {
                let rev = args
                    .get("revision")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                if rev.is_none() {
                    return Err(HarnessError::revision_conflict("写入需要传入当前版本"));
                }
                html_data::modify(&ws, &d, &body.op, args)?
            }
            "tree" => {
                let rev = args
                    .get("revision")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::revision_conflict("写入需要传入当前版本"))?;
                let action = args
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                changes::tree_edit(
                    &mut pm,
                    action,
                    id,
                    rev,
                    args.get("parent_id").and_then(Value::as_str),
                    args.get("index").and_then(Value::as_u64).map(|u| u as usize),
                    args.get("subtree_revision").and_then(Value::as_str),
                )?
            }
            "create" => {
                let rev = args
                    .get("revision")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::revision_conflict("写入需要传入当前版本"))?;
                if documents::info(&d)?.get("revision").and_then(Value::as_str) != Some(rev) {
                    return Err(HarnessError::revision_conflict("看板已变更"));
                }
                let spec = args
                    .get("spec")
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                let wid = spec
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("w_{}", Uuid::new_v4().simple()));
                changes::edit(&mut pm, &wid, spec, None, true, Some(&body.filters), false)?
            }
            "update" => {
                let rev = args
                    .get("revision")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HarnessError::revision_conflict("写入需要传入当前版本"))?;
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                let patch = args
                    .get("patch")
                    .ok_or_else(|| HarnessError::new("HTML 卡片操作参数无效"))?;
                changes::edit(
                    &mut pm,
                    id,
                    patch,
                    Some(rev),
                    false,
                    Some(&body.filters),
                    false,
                )?
            }
            _ => return Err(HarnessError::new("HTML 卡片操作参数无效")),
        };
        Ok(json!({ "value": val }))
    })
    .await?;
    Ok(Json(out))
}
