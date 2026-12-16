//! Shared server state, API error mapping, preview tickets, and scoped project resolution.

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bih_core::{HarnessError, HarnessResult, ProjectPaths, Workspace};
use bih_page::documents;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

pub const PREVIEW_TICKET_TTL_SECS: u64 = 180;
pub const PREVIEW_TICKET_MAX: usize = 128;

#[derive(Clone, Debug)]
pub struct ScopedDocument {
    pub project_id: String,
    pub document_id: String,
}

#[derive(Clone, Debug)]
pub struct PreviewTicket {
    pub project_id: String,
    pub kind: String,
    pub safe_name: String,
    pub target_path: Option<PathBuf>,
    pub doc_id: Option<String>,
    pub download: bool,
    pub expires_at: Instant,
}

#[derive(Clone)]
pub struct AppState {
    pub workspace: Arc<Workspace>,
    pub auth_token: Option<String>,
    pub initial_folder: Option<String>,
    pub server_port: Arc<AtomicU16>,
    pub preview_tickets: Arc<Mutex<HashMap<String, PreviewTicket>>>,
}

impl AppState {
    pub fn new(
        workspace: Workspace,
        auth_token: Option<String>,
        initial_folder: Option<String>,
    ) -> Self {
        Self {
            workspace: Arc::new(workspace),
            auth_token: auth_token
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty()),
            initial_folder,
            server_port: Arc::new(AtomicU16::new(80)),
            preview_tickets: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn set_port(&self, port: u16) {
        self.server_port.store(port, Ordering::Relaxed);
    }

    pub fn port(&self) -> u16 {
        self.server_port.load(Ordering::Relaxed)
    }

    pub fn prune_preview_tickets(&self) {
        let now = Instant::now();
        let mut map = self.preview_tickets.lock().unwrap();
        map.retain(|_, v| v.expires_at > now);
        while map.len() >= PREVIEW_TICKET_MAX {
            if let Some(first) = map.keys().next().cloned() {
                map.remove(&first);
            } else {
                break;
            }
        }
    }
}

pub struct ApiError(pub HarnessError);

impl From<HarnessError> for ApiError {
    fn from(value: HarnessError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0.status_code)
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, Json(self.0.to_payload())).into_response()
    }
}

pub type ApiResult<T> = Result<Json<T>, ApiError>;

pub fn resolve_scoped_project(
    ws: &Workspace,
    project_id: &str,
    scoped: Option<&ScopedDocument>,
) -> HarnessResult<ProjectPaths> {
    let p = ws.get_project(project_id)?;
    if let Some(sc) = scoped {
        if sc.project_id == project_id {
            return documents::document(&p, &sc.document_id);
        }
    }
    Ok(p)
}

pub async fn run_blocking<F, T>(f: F) -> Result<T, ApiError>
where
    F: FnOnce() -> HarnessResult<T> + Send + 'static,
    T: Send + 'static,
{
    let res = tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| HarnessError::new(e.to_string()).with_status(500))??;
    Ok(res)
}

pub fn url_encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("xhtml") => "application/xhtml+xml",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("csv") => "text/csv; charset=utf-8",
        Some("tsv") => "text/tab-separated-values; charset=utf-8",
        Some("md" | "txt" | "sql" | "py" | "rs" | "toml" | "yaml" | "yml") => {
            "text/plain; charset=utf-8"
        }
        Some("pdf") => "application/pdf",
        Some("zip" | "bihx") => "application/zip",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}

pub fn preview_csp(sample: &str) -> String {
    let cdn = if sample.contains("cdn.jsdelivr.net") {
        " https://cdn.jsdelivr.net"
    } else {
        ""
    };
    format!(
        "sandbox allow-scripts allow-downloads allow-popups; \
         default-src 'none'; \
         script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:{cdn}; \
         worker-src blob:{cdn}; \
         style-src 'unsafe-inline'{cdn}; \
         img-src data: blob:; \
         font-src data:{cdn}; \
         connect-src data: blob:{cdn}; \
         frame-src 'none'; object-src 'none'; base-uri 'none'"
    )
}

pub fn preview_headers(sample: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Ok(csp) = HeaderValue::from_str(&preview_csp(sample)) {
        headers.insert("content-security-policy", csp);
    }
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers
}
