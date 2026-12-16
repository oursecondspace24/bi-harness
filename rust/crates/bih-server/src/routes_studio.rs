//! Studio bootstrap, skills management/download links, workspaces, UI state, global settings & MCP config routes.

use crate::auth::is_loopback_request;
use crate::state::{run_blocking, url_encode_segment, ApiError, ApiResult, AppState};
use axum::extract::{ConnectInfo, Extension, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bih_agent::{discover_mcp_server_tools, get_cached_mcp_tools};
use bih_core::{
    emit_event, existing_home, expand_tilde, get_bih_home, is_standalone_root,
    list_recent_workspaces, load_global_settings, load_mcp_servers, load_ui_state,
    remove_recent_workspace, save_global_settings, save_mcp_servers, save_ui_state,
    standalone_files, HarnessError,
};
use bih_domains::{
    change_skill, discard_staged, download_skill_archive, install_staged, inventory,
    issue_skill_link, preview_install, revoke_links, SkillManager,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

const RELEASE_MANIFEST: &str =
    "https://github.com/oursecondspace24/bi-harness/releases/latest/download/latest.json";

/// Resolve a path cleanly even when trailing segments don't exist yet (fixes macOS `/var` -> `/private/var`).
fn resolve_path_even_missing(p: &Path) -> PathBuf {
    let expanded = expand_tilde(p);
    if let Ok(canon) = std::fs::canonicalize(&expanded) {
        return canon;
    }
    let abs = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(expanded)
    };
    let mut existing = abs.clone();
    let mut tail = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            tail.push(name.to_os_string());
        } else {
            break;
        }
        if !existing.pop() {
            break;
        }
    }
    let mut base = std::fs::canonicalize(&existing).unwrap_or(existing);
    for seg in tail.into_iter().rev() {
        base.push(seg);
    }
    base
}

pub fn documents_folder() -> PathBuf {
    if let Ok(over) = std::env::var("BIH_DOCUMENTS_DIR") {
        let trimmed = over.trim();
        if !trimmed.is_empty() {
            return resolve_path_even_missing(Path::new(trimmed));
        }
    }
    resolve_path_even_missing(&existing_home().join("Documents"))
}

pub fn default_project_path() -> PathBuf {
    if let Some(custom) = load_global_settings()
        .get("default_project_dir")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return resolve_path_even_missing(Path::new(custom));
    }
    documents_folder().join("BI Harness")
}

fn dir_is_rw(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    std::fs::read_dir(dir).is_ok()
}

fn effective_port(state: &AppState, headers: &HeaderMap) -> u16 {
    let p = state.port();
    if p != 0 && p != 80 {
        return p;
    }
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        if let Some((_, port_str)) = host.rsplit_once(':') {
            if let Ok(parsed) = port_str.parse::<u16>() {
                return parsed;
            }
        }
    }
    if p == 0 {
        80
    } else {
        p
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/studio/update-check", get(studio_update_check))
        .route("/api/studio/standalone", get(studio_standalone))
        .route("/api/studio/bootstrap", post(studio_bootstrap))
        .route("/api/studio/projects", post(studio_create_project))
        .route("/api/studio/default-project", post(studio_default_project))
        .route("/api/skills/manage", get(skills_manage))
        .route("/api/skills/preview", post(skills_preview))
        .route("/api/skills/install", post(skills_install))
        .route("/api/skills/discard", post(skills_discard))
        .route("/api/skills/change", post(skills_change))
        .route("/api/skills/link", post(skills_link))
        .route("/api/skills/revoke", post(skills_revoke))
        .route("/skills/{name}/{key_zip}", get(skills_download))
        .route("/api/ui-state", get(get_ui_state).post(post_ui_state))
        .route(
            "/api/settings/global",
            get(get_global_settings).post(post_global_settings),
        )
        .route(
            "/api/workspaces/recent",
            get(get_recent_workspaces).delete(delete_recent_workspace),
        )
        .route("/api/workspaces/open", post(open_workspace_folder))
        .route("/api/workspaces/browse-dirs", post(browse_dirs))
        .route("/api/workspaces/create-multi", post(create_multi_dir))
        .route(
            "/api/mcp/servers",
            get(list_mcp_servers).post(post_mcp_servers),
        )
        .route("/api/mcp/connection-config", get(mcp_connection_config))
        .route(
            "/api/mcp/servers/{server_name}/discover",
            post(discover_mcp_server),
        )
}

async fn studio_update_check() -> ApiResult<Value> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| {
            HarnessError::new("暂时无法获取正式更新清单。")
                .with_code("UPDATE_CHECK_FAILED")
                .with_status(502)
        })?;
    let resp = client.get(RELEASE_MANIFEST).send().await.map_err(|_| {
        HarnessError::new("暂时无法获取正式更新清单。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
    })?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Json(json!({ "version": Value::Null, "available": false })));
    }
    if !resp.status().is_success() {
        return Err(HarnessError::new("暂时无法获取正式更新清单。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
            .into());
    }
    let bytes = resp.bytes().await.map_err(|_| {
        HarnessError::new("暂时无法获取正式更新清单。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
    })?;
    if bytes.len() > 256 * 1024 {
        return Err(HarnessError::new("更新清单过大。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
            .into());
    }
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| {
        HarnessError::new("更新清单格式不正确。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
    })?;
    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            HarnessError::new("更新清单缺少有效的正式版本号。")
                .with_code("UPDATE_CHECK_FAILED")
                .with_status(502)
        })?;
    let parse_ver = |v: &str| -> Option<(u64, u64, u64)> {
        let parts: Vec<&str> = v.split('.').collect();
        if parts.len() != 3 {
            return None;
        }
        Some((
            parts[0].parse().ok()?,
            parts[1].parse().ok()?,
            parts[2].parse().ok()?,
        ))
    };
    let remote = parse_ver(version).ok_or_else(|| {
        HarnessError::new("更新清单缺少有效的正式版本号。")
            .with_code("UPDATE_CHECK_FAILED")
            .with_status(502)
    })?;
    let current = parse_ver(env!("CARGO_PKG_VERSION")).unwrap_or((0, 0, 0));
    Ok(Json(json!({
        "version": version,
        "available": remote > current,
    })))
}

async fn studio_standalone() -> ApiResult<Value> {
    let items = run_blocking(|| {
        let mut rows: Vec<(u128, Value)> = Vec::new();
        for (root, info, file) in standalone_files() {
            let did = info
                .get("document_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let pid = info
                .get("project_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let folder = root.join(".bih").join("documents").join(did);
            let m1 = std::fs::metadata(folder.join("page.json"))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos());
            let m2 = std::fs::metadata(folder.join("local.json"))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos());
            let Some(modified) = m1.into_iter().chain(m2).max() else {
                continue;
            };
            let exists = file.is_file();
            let title = file
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            rows.push((
                modified,
                json!({
                    "project_id": pid,
                    "document_id": did,
                    "title": title,
                    "path": file.to_string_lossy(),
                    "exists": exists,
                }),
            ));
        }
        rows.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>())
    })
    .await?;
    Ok(Json(json!({ "documents": items })))
}

#[derive(Deserialize, Default)]
struct BootstrapQuery {
    #[serde(default)]
    explicit: bool,
}

async fn studio_bootstrap(
    State(state): State<AppState>,
    Query(q): Query<BootstrapQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let initial_folder = state.initial_folder.clone();
    let explicit = q.explicit;
    let payload = run_blocking(move || {
        let root = default_project_path();
        let prefs = load_ui_state();
        let mut warning = String::new();
        let mut preferred = String::new();

        if !explicit && initial_folder.is_none() {
            if let Some(prev) = prefs
                .get("last_project_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                if let Ok(previous) = ws.get_project(prev) {
                    if dir_is_rw(&previous.root) && !is_standalone_root(&previous.root) {
                        preferred = previous.project_id;
                    }
                }
            }
            if preferred.is_empty() {
                let settings = load_global_settings();
                let has_custom = settings
                    .get("default_project_dir")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let res: Result<String, ()> = (|| {
                    if !has_custom {
                        std::fs::create_dir_all(&root).map_err(|_| ())?;
                    }
                    if !dir_is_rw(&root) {
                        return Err(());
                    }
                    let resolved = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
                    let resolved_str = resolved.to_string_lossy().to_string();
                    let recent = list_recent_workspaces();
                    let already_recent = recent
                        .iter()
                        .any(|x| x.get("path").and_then(Value::as_str) == Some(resolved_str.as_str()));
                    let p = ws
                        .open_folder_opts(&resolved, false, !already_recent)
                        .map_err(|_| ())?;
                    Ok(p.project_id)
                })();
                match res {
                    Ok(pid) => preferred = pid,
                    Err(_) => {
                        warning = "默认项目目录不可用。请打开可写的目录并在设置中更改默认项目。".to_string();
                    }
                }
            }
        }
        let default_root_str = std::fs::canonicalize(&root)
            .unwrap_or(root)
            .to_string_lossy()
            .to_string();
        Ok(json!({
            "project_id": preferred,
            "initial_folder": initial_folder,
            "default_root": default_root_str,
            "ui_state": prefs,
            "recent": list_recent_workspaces(),
            "warning": warning,
        }))
    })
    .await?;
    Ok(Json(payload))
}

#[derive(Deserialize)]
struct ProjectSpecBody {
    #[serde(default)]
    parent: String,
    name: String,
}

async fn studio_create_project(
    State(state): State<AppState>,
    Json(body): Json<ProjectSpecBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let payload = run_blocking(move || {
        let parent = if !body.parent.trim().is_empty() {
            resolve_path_even_missing(Path::new(body.parent.trim()))
        } else {
            default_project_path()
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(documents_folder)
        };
        let name = body.name.trim();
        let bad = name.is_empty()
            || name == "."
            || name == ".."
            || name.ends_with('.')
            || name.chars().any(|c| {
                matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 32
            });
        if bad {
            return Err(HarnessError::new("请输入有效的文件夹名称"));
        }
        let folder = parent.join(name);
        if folder.exists() {
            return Err(HarnessError::new("文件夹已存在，请直接打开或选择其他名称"));
        }
        std::fs::create_dir(&folder)
            .map_err(|_| HarnessError::new("创建失败，请检查父目录和写入权限"))?;
        let p = ws.open_folder(&folder, false)?;
        emit_event(&ws, "workspace_opened", json!({ "project_id": p.project_id }));
        Ok(json!({
            "project_id": p.project_id,
            "recent": list_recent_workspaces(),
            "path": p.root.to_string_lossy(),
        }))
    })
    .await?;
    Ok(Json(payload))
}

#[derive(Deserialize)]
struct DefaultProjectBody {
    path: String,
}

async fn studio_default_project(
    State(state): State<AppState>,
    Json(body): Json<DefaultProjectBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let payload = run_blocking(move || {
        let directory = body.path.trim();
        let folder = if !directory.is_empty() {
            resolve_path_even_missing(Path::new(directory))
        } else {
            documents_folder().join("BI Harness")
        };
        if !directory.is_empty() && !dir_is_rw(&folder) {
            return Err(HarnessError::new("请选择可写的本地文件夹"));
        }
        if !directory.is_empty() {
            let p = ws.open_folder(&folder, false)?;
            emit_event(&ws, "workspace_opened", json!({ "project_id": p.project_id }));
        }
        let mut patch = Map::new();
        patch.insert(
            "default_project_dir".into(),
            json!(if directory.is_empty() {
                String::new()
            } else {
                folder.to_string_lossy().to_string()
            }),
        );
        save_global_settings(&patch);
        Ok(json!({ "default_root": folder.to_string_lossy() }))
    })
    .await?;
    Ok(Json(payload))
}

#[derive(Deserialize, Default)]
struct OptProjectQuery {
    project_id: Option<String>,
}

async fn skills_manage(
    State(state): State<AppState>,
    Query(q): Query<OptProjectQuery>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let skills = run_blocking(move || {
        let proj = match q.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        Ok(inventory(&ws, proj.as_ref()))
    })
    .await?;
    Ok(Json(json!({ "skills": skills })))
}

#[derive(Deserialize)]
struct SkillPreviewBody {
    project_id: Option<String>,
    #[serde(default = "default_user_scope")]
    scope: String,
    source: String,
    #[serde(default, rename = "ref")]
    git_ref: String,
    #[serde(default)]
    subdir: String,
}
fn default_user_scope() -> String {
    "user".into()
}

async fn skills_preview(
    State(state): State<AppState>,
    Json(body): Json<SkillPreviewBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let res = run_blocking(move || {
        let proj = match body.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        preview_install(
            &ws,
            proj.as_ref(),
            &body.source,
            &body.scope,
            &body.git_ref,
            &body.subdir,
        )
    })
    .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct TicketBody {
    token: String,
}

async fn skills_install(
    State(state): State<AppState>,
    Json(body): Json<TicketBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let res = run_blocking(move || {
        let r = install_staged(&ws, &body.token)?;
        emit_event(&ws, "skills_changed", json!({}));
        Ok(r)
    })
    .await?;
    Ok(Json(res))
}

async fn skills_discard(Json(body): Json<TicketBody>) -> ApiResult<Value> {
    discard_staged(&body.token);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct SkillChangeBody {
    project_id: Option<String>,
    #[serde(default = "default_user_scope")]
    scope: String,
    id: String,
    action: String,
}

async fn skills_change(
    State(state): State<AppState>,
    Json(body): Json<SkillChangeBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let res = run_blocking(move || {
        let proj = match body.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        let r = change_skill(&ws, proj.as_ref(), &body.id, &body.action, &body.scope)?;
        emit_event(&ws, "skills_changed", json!({}));
        Ok(r)
    })
    .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct SkillSelectionBody {
    id: String,
    project_id: Option<String>,
}

async fn skills_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    Json(body): Json<SkillSelectionBody>,
) -> ApiResult<Value> {
    if !is_loopback_request(connect_info.as_ref().map(|e| &e.0), &headers) {
        return Err(HarnessError::not_found("仅限本机").into());
    }
    let port = effective_port(&state, &headers);
    let ws = state.workspace.clone();
    let res = run_blocking(move || {
        let proj = match body.project_id.as_deref().filter(|s| !s.is_empty()) {
            Some(pid) => Some(ws.get_project(pid)?),
            None => None,
        };
        issue_skill_link(&ws, proj, &body.id, port)
    })
    .await?;
    Ok(Json(res))
}

async fn skills_revoke(
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    Json(body): Json<SkillSelectionBody>,
) -> ApiResult<Value> {
    if !is_loopback_request(connect_info.as_ref().map(|e| &e.0), &headers) {
        return Err(HarnessError::not_found("仅限本机").into());
    }
    revoke_links(Some(&body.id), false);
    Ok(Json(json!({ "ok": true })))
}

async fn skills_download(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    AxumPath((name, key_zip)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    if !is_loopback_request(connect_info.as_ref().map(|e| &e.0), &headers) {
        return Err(HarnessError::not_found("仅限本机").into());
    }
    let key = key_zip
        .strip_suffix(".zip")
        .ok_or_else(|| HarnessError::not_found("技能链接无效或已过期，请重新生成"))?
        .to_string();
    let port = effective_port(&state, &headers);
    let ws = state.workspace.clone();
    let name_for_archive = name.clone();
    let bytes = run_blocking(move || download_skill_archive(&ws, &name_for_archive, &key, port))
        .await?;
    let disp = format!(
        "attachment; filename*=UTF-8''{}.zip",
        url_encode_segment(&name)
    );
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    if let Ok(v) = HeaderValue::from_str(&disp) {
        resp_headers.insert(header::CONTENT_DISPOSITION, v);
    }
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp_headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

async fn get_ui_state() -> Json<Value> {
    Json(json!({ "ui_state": load_ui_state() }))
}

async fn post_ui_state(Json(body): Json<Value>) -> Json<Value> {
    let patch = body.as_object().cloned().unwrap_or_default();
    let saved = save_ui_state(&patch);
    Json(json!({ "status": "ok", "ui_state": saved }))
}

async fn get_global_settings(State(state): State<AppState>) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        Ok(json!({
            "settings": load_global_settings(),
            "skills": SkillManager::new(&ws, None).list_skills(),
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn post_global_settings(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let patch = body.as_object().cloned().unwrap_or_default();
        let saved = save_global_settings(&patch);
        let _ = get_cached_mcp_tools(patch.contains_key("mcp_client"));
        if patch.contains_key("external_skills") {
            revoke_links(None, true);
        }
        if patch.contains_key("external_skills") || patch.contains_key("shared_knowledge_dir") {
            emit_event(&ws, "skills_changed", json!({}));
        }
        Ok(json!({
            "status": "ok",
            "settings": saved,
            "skills": SkillManager::new(&ws, None).list_skills(),
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn get_recent_workspaces(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "workspaces": list_recent_workspaces(),
        "default_root": state.workspace.root.to_string_lossy(),
    }))
}

#[derive(Deserialize)]
struct RemoveRecentQuery {
    path: String,
}

async fn delete_recent_workspace(Query(q): Query<RemoveRecentQuery>) -> Json<Value> {
    Json(json!({ "workspaces": remove_recent_workspace(&q.path) }))
}

#[derive(Deserialize)]
struct OpenFolderBody {
    path: String,
    #[serde(default)]
    initialize: bool,
}

async fn open_workspace_folder(
    State(state): State<AppState>,
    Json(body): Json<OpenFolderBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.open_folder_opts(Path::new(&body.path), body.initialize, true)?;
        let path_str = p.root.to_string_lossy().to_string();
        let name = p
            .root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        emit_event(
            &ws,
            "workspace_opened",
            json!({
                "project_id": p.project_id,
                "path": path_str,
                "layout": p.layout.as_str(),
            }),
        );
        Ok(json!({
            "status": "ok",
            "project_id": p.project_id,
            "path": path_str,
            "name": name,
            "layout": p.layout.as_str(),
            "initialized": p.is_initialized(),
            "recent": list_recent_workspaces(),
        }))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize, Default)]
struct BrowseDirsBody {
    #[serde(default)]
    path: String,
}

async fn browse_dirs(Json(body): Json<BrowseDirsBody>) -> ApiResult<Value> {
    let out = run_blocking(move || {
        let mut target = if !body.path.trim().is_empty() {
            resolve_path_even_missing(Path::new(body.path.trim()))
        } else {
            existing_home()
        };
        if !target.is_dir() {
            target = existing_home();
        }
        let mut dirs: Vec<Value> = Vec::new();
        let mut data_files = 0usize;
        if let Ok(rd) = std::fs::read_dir(&target) {
            let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            entries.sort_by(|a, b| {
                a.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .cmp(
                        &b.file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase(),
                    )
            });
            for child in entries {
                let Some(name) = child.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if name.starts_with('.') {
                    continue;
                }
                if child.is_dir() {
                    let is_bih = child.join(".bih").is_dir() || child.join("state.json").is_file();
                    dirs.push(json!({
                        "name": name,
                        "path": child.to_string_lossy(),
                        "is_bih": is_bih,
                    }));
                } else if let Some(ext) = child.extension().and_then(|e| e.to_str()) {
                    if matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "csv" | "xlsx" | "xls" | "parquet"
                    ) {
                        data_files += 1;
                    }
                }
            }
        }
        dirs.truncate(200);
        let parent = target
            .parent()
            .filter(|p| *p != target.as_path())
            .map(|p| p.to_string_lossy().to_string());
        Ok(json!({
            "current": target.to_string_lossy(),
            "parent": parent,
            "data_file_count": data_files,
            "dirs": dirs,
        }))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct CreateMultiDirBody {
    title: String,
    dirs: Vec<String>,
    #[serde(default)]
    description: String,
}

async fn create_multi_dir(
    State(state): State<AppState>,
    Json(body): Json<CreateMultiDirBody>,
) -> ApiResult<Value> {
    let ws = state.workspace.clone();
    let out = run_blocking(move || {
        let p = ws.create_multi_dir_workspace(&body.title, &body.dirs, &body.description)?;
        let extra: Vec<String> = p
            .extra_roots
            .iter()
            .map(|d| d.to_string_lossy().to_string())
            .collect();
        emit_event(
            &ws,
            "workspace_opened",
            json!({
                "project_id": p.project_id,
                "path": p.root.to_string_lossy(),
                "extra_dirs": extra,
                "layout": p.layout.as_str(),
            }),
        );
        Ok(json!({
            "status": "ok",
            "project_id": p.project_id,
            "title": body.title,
            "path": p.root.to_string_lossy(),
            "extra_dirs": extra,
            "layout": p.layout.as_str(),
            "recent": list_recent_workspaces(),
        }))
    })
    .await?;
    Ok(Json(out))
}

async fn list_mcp_servers() -> Json<Value> {
    Json(json!({
        "servers": load_mcp_servers(true),
        "cached_tools": get_cached_mcp_tools(false),
    }))
}

async fn post_mcp_servers(Json(body): Json<Value>) -> Json<Value> {
    let servers = body
        .get("servers")
        .and_then(Value::as_object)
        .or_else(|| body.as_object())
        .cloned()
        .unwrap_or_default();
    let saved = save_mcp_servers(&servers);
    let cached = get_cached_mcp_tools(true);
    Json(json!({
        "status": "ok",
        "servers": saved,
        "cached_tools": cached,
    }))
}

async fn mcp_connection_config(State(state): State<AppState>) -> Json<Value> {
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::canonicalize(&p).ok().or(Some(p)))
        .unwrap_or_else(|| PathBuf::from("bih-server"));
    let enabled = load_global_settings()
        .get("mcp_server")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Json(json!({
        "enabled": enabled,
        "command": exe.to_string_lossy(),
        "args": ["mcp"],
        "env": {
            "BIH_WORKSPACE": state.workspace.root.to_string_lossy(),
            "BIH_DATA_DIR": state.workspace.data_dir.to_string_lossy(),
            "BIH_HOME": get_bih_home().to_string_lossy(),
        },
    }))
}

async fn discover_mcp_server(AxumPath(server_name): AxumPath<String>) -> Json<Value> {
    Json(discover_mcp_server_tools(&server_name).await)
}
