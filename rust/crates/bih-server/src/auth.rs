//! Sidecar bearer-token authentication, localhost Host/Origin/Content-Type guards,
//! and pre-routing `DocumentScope` URI rewriting Tower layer.

use crate::state::{AppState, ScopedDocument};
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::OnceLock;
use std::task::{Context, Poll};
use tower::{Layer, Service};

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn upload_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^/api/projects/[^/]+(?:/documents/[a-f0-9]{32})?/(?:sources|assets|files)/upload$",
        )
        .unwrap()
    })
}

fn html_no_query_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^/api/projects/[^/]+(?:/documents/[a-f0-9]{32})?/(?:files/raw|exports/[^/]+|docs/[^/]+/preview)$",
        )
        .unwrap()
    })
}

fn document_scope_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^/api/projects/([^/]+)/documents/([a-f0-9]{32})(/(?:overview|changes|widgets|canvas|relations|theme|query_all|export|agent|chat|catalog|sources|materialize|files/(?:run-sql|run-python|preview-data|ingest-to-db))(?:/.*)?)$",
        )
        .unwrap()
    })
}

fn extract_host(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('[') {
        if let Some(end) = trimmed.find(']') {
            return trimmed[1..end].to_string();
        }
        return trimmed;
    }
    trimmed.split(':').next().unwrap_or("").to_string()
}

fn is_allowed_host(host_header: &str) -> bool {
    let bare = extract_host(host_header);
    matches!(
        bare.as_str(),
        "127.0.0.1" | "localhost" | "::1" | "testserver"
    )
}

fn normalize_netloc(scheme: &str, netloc: &str) -> String {
    let n = netloc.trim().to_ascii_lowercase();
    if scheme == "http" && n.ends_with(":80") {
        return n[..n.len() - 3].to_string();
    }
    if scheme == "https" && n.ends_with(":443") {
        return n[..n.len() - 4].to_string();
    }
    n
}

fn is_allowed_origin(origin: &str, host_header: &str) -> bool {
    let cleaned = origin.trim().to_ascii_lowercase();
    let cleaned = cleaned.trim_end_matches('/');
    if cleaned.is_empty() || cleaned == "null" {
        return false;
    }
    if matches!(
        cleaned,
        "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "http://localhost:5173"
            | "http://127.0.0.1:5173"
    ) {
        return true;
    }
    for (scheme, prefix) in [("http", "http://"), ("https", "https://")] {
        if let Some(rest) = cleaned.strip_prefix(prefix) {
            let netloc = rest.split('/').next().unwrap_or("");
            if !netloc.is_empty() {
                if !host_header.is_empty()
                    && normalize_netloc(scheme, netloc) == normalize_netloc("http", host_header)
                {
                    return true;
                }
                let bare = extract_host(netloc);
                if matches!(bare.as_str(), "127.0.0.1" | "localhost" | "::1") {
                    return true;
                }
            }
        }
    }
    false
}

/// Check if client is loopback (supports live ConnectInfo and in-process unit test requests).
pub fn is_loopback_request(
    connect_info: Option<&ConnectInfo<SocketAddr>>,
    headers: &axum::http::HeaderMap,
) -> bool {
    if let Some(ConnectInfo(addr)) = connect_info {
        return addr.ip().is_loopback();
    }
    // Fallback for in-memory `tower::ServiceExt::oneshot` tests without ConnectInfo
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(is_allowed_host)
}

/// Reject DNS rebinding Host headers, cross-origin CSRF, and non-JSON mutating API requests.
pub async fn local_security_middleware(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    if method == Method::OPTIONS {
        return next.run(req).await;
    }
    let path = req.uri().path().to_string();
    let host_header = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if !host_header.is_empty() && !is_allowed_host(&host_header) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error": true, "message": "Forbidden host header"})),
        )
            .into_response();
    }

    let is_mutating = matches!(
        method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    if path.starts_with("/api/") || is_mutating {
        let origin = req
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        if let Some(orig) = origin {
            if !is_allowed_origin(orig, &host_header) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({"error": true, "message": "Forbidden origin"})),
                )
                    .into_response();
            }
        }
        let sec_fetch = req
            .headers()
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if is_mutating && sec_fetch == "cross-site" {
            if !origin.is_some_and(|o| is_allowed_origin(o, &host_header)) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({"error": true, "message": "Forbidden cross-site request"})),
                )
                    .into_response();
            }
        }
    }

    if matches!(method, Method::POST | Method::PUT | Method::PATCH)
        && path.starts_with("/api/")
        && !upload_path_re().is_match(&path)
    {
        let raw_ct = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let ct = raw_ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        let content_len = req
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim();
        let has_body = req.headers().contains_key(header::TRANSFER_ENCODING)
            || content_len.parse::<u64>().is_ok_and(|n| n > 0);
        if !ct.is_empty() {
            if ct != "application/json" && !ct.ends_with("+json") {
                return (
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    Json(json!({"error": true, "message": "Content-Type must be application/json"})),
                )
                    .into_response();
            }
        } else if has_body {
            return (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                Json(json!({"error": true, "message": "Content-Type must be application/json"})),
            )
                .into_response();
        }
    }

    next.run(req).await
}

fn extract_query_param<'a>(query: &'a str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key && !v.is_empty() {
                return Some(percent_decode(v));
            }
        }
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Enforce sidecar bearer token on `/api/*`; allow `?token=` on GET/HEAD except HTML preview endpoints.
pub async fn sidecar_auth_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let Some(expected) = state.auth_token.as_deref() else {
        return next.run(req).await;
    };
    let method = req.method();
    let path = req.uri().path();
    if method == Method::OPTIONS || path == "/api/health" || !path.starts_with("/api/") {
        return next.run(req).await;
    }

    let bearer_ok = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|hdr| {
            if hdr.len() >= 7 && hdr[..7].eq_ignore_ascii_case("bearer ") {
                Some(hdr[7..].trim())
            } else {
                None
            }
        })
        .is_some_and(|tok| !tok.is_empty() && ct_eq(tok.as_bytes(), expected.as_bytes()));

    let query_ok = !bearer_ok
        && matches!(*method, Method::GET | Method::HEAD)
        && !html_no_query_token_re().is_match(path)
        && req
            .uri()
            .query()
            .and_then(|q| extract_query_param(q, "token"))
            .is_some_and(|tok| !tok.is_empty() && ct_eq(tok.as_bytes(), expected.as_bytes()));

    if !bearer_ok && !query_ok {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": true, "message": "Unauthorized sidecar token"})),
        )
            .into_response();
    }

    next.run(req).await
}

/// Pre-routing Tower Layer matching Python's `DocumentScope` ASGI middleware.
/// Rewrites `/api/projects/{pid}/documents/{did}/{sub}` to `/api/projects/{pid}/{sub}`
/// and attaches `ScopedDocument { project_id, document_id }` in request extensions.
#[derive(Clone, Default)]
pub struct DocumentScopeLayer;

impl<S> Layer<S> for DocumentScopeLayer {
    type Service = DocumentScopeService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        DocumentScopeService { inner }
    }
}

#[derive(Clone)]
pub struct DocumentScopeService<S> {
    inner: S,
}

impl<S> Service<Request<Body>> for DocumentScopeService<S>
where
    S: Service<Request<Body>>,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = S::Future;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, mut req: Request<Body>) -> Self::Future {
        let orig_path = req.uri().path().to_string();
        if let Some(caps) = document_scope_re().captures(&orig_path) {
            let pid = caps.get(1).unwrap().as_str().to_string();
            let did = caps.get(2).unwrap().as_str().to_string();
            let rest = caps.get(3).unwrap().as_str();
            let new_path = format!("/api/projects/{pid}{rest}");
            let path_and_query = match req.uri().query() {
                Some(q) => format!("{new_path}?{q}"),
                None => new_path,
            };
            if let Ok(new_uri) = path_and_query.parse::<Uri>() {
                *req.uri_mut() = new_uri;
                req.extensions_mut().insert(ScopedDocument {
                    project_id: pid,
                    document_id: did,
                });
            }
        }
        self.inner.call(req)
    }
}
