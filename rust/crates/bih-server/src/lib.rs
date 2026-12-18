//! BI Harness native Rust HTTP/SSE server library (100% wire-compatible with Python FastAPI backend).
#![recursion_limit = "256"]

pub mod auth;
pub mod routes_canvas;
pub mod routes_domains;
pub mod routes_harness;
pub mod routes_studio;
pub mod state;

use crate::auth::{DocumentScopeLayer, DocumentScopeService};
use crate::state::AppState;
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderName, HeaderValue, Method};
use axum::{middleware, Router};
use bih_core::Workspace;
use tower::Layer;
use tower_http::cors::CorsLayer;

pub fn build_app(
    workspace: Workspace,
    auth_token: Option<String>,
    initial_folder: Option<String>,
) -> (DocumentScopeService<Router>, AppState) {
    let state = AppState::new(workspace, auth_token, initial_folder);

    let allowed_origins = [
        HeaderValue::from_static("tauri://localhost"),
        HeaderValue::from_static("http://tauri.localhost"),
        HeaderValue::from_static("https://tauri.localhost"),
        HeaderValue::from_static("http://localhost:5173"),
        HeaderValue::from_static("http://127.0.0.1:5173"),
    ];

    let cors = CorsLayer::new()
        .allow_origin(allowed_origins)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderName::from_static("x-requested-with"),
            HeaderName::from_static("x-card-name"),
            HeaderName::from_static("last-event-id"),
        ])
        .allow_credentials(true);

    let router = Router::new()
        .merge(routes_studio::routes())
        .merge(routes_canvas::routes())
        .merge(routes_harness::routes())
        .merge(routes_domains::routes())
        .with_state(state.clone())
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::sidecar_auth_middleware,
        ))
        .layer(middleware::from_fn(auth::local_security_middleware))
        .layer(cors);

    let service = DocumentScopeLayer.layer(router);
    (service, state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use bih_db::{ingest_file, open_project_db};
    use serde_json::Value;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_projects_auth_sql_and_document_scope_work() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(dir.path()));
        let (app, _st) = build_app(ws.clone(), Some("secret-token".into()), None);

        // Health is reachable without token
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .header("host", "127.0.0.1:8765")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Unauthorized without token
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header("host", "127.0.0.1:8765")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // DNS rebinding Host rejected
        let bad_host = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .header("host", "evil.example.com")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

        // Create project with bearer token
        let created = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects")
                    .header("host", "127.0.0.1:8765")
                    .header("authorization", "Bearer secret-token")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"project_id":"demo_rust","title":"Rust 演示项目"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(created.status(), StatusCode::OK);

        // Seed CSV into project DuckDB and query via POST /sql
        let proj = ws.get_project("demo_rust").unwrap();
        let csv_path = dir.path().join("sales.csv");
        std::fs::write(&csv_path, "dept,gmv\n电销,1000\n自售,2500\n").unwrap();
        {
            let con = open_project_db(&proj, false).unwrap();
            ingest_file(&con, &csv_path, "sales", None).unwrap();
        }

        let sql_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects/demo_rust/sql")
                    .header("host", "127.0.0.1:8765")
                    .header("authorization", "Bearer secret-token")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sql":"SELECT SUM(gmv) AS total FROM sales"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sql_ok.status(), StatusCode::OK);
        let body_bytes = axum::body::to_bytes(sql_ok.into_body(), 1024 * 64)
            .await
            .unwrap();
        let parsed: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(parsed["rows"][0]["total"], 3500);

        // Destructive SQL rejected with 403 SANDBOX_VIOLATION
        let sql_bad = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects/demo_rust/sql")
                    .header("host", "127.0.0.1:8765")
                    .header("authorization", "Bearer secret-token")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"sql":"DROP TABLE sales"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sql_bad.status(), StatusCode::FORBIDDEN);

        // DocumentScope rewrite test: create draft & read /canvas/display through scoped URL
        let draft_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects/demo_rust/documents")
                    .header("host", "127.0.0.1:8765")
                    .header("authorization", "Bearer secret-token")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"title":"Scoped Board"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(draft_resp.status(), StatusCode::OK);
        let draft_bytes = axum::body::to_bytes(draft_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let draft: Value = serde_json::from_slice(&draft_bytes).unwrap();
        let did = draft["document_id"].as_str().unwrap();

        let disp_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/projects/demo_rust/documents/{did}/canvas/display"
                    ))
                    .header("host", "127.0.0.1:8765")
                    .header("authorization", "Bearer secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(disp_resp.status(), StatusCode::OK);
        let disp_bytes = axum::body::to_bytes(disp_resp.into_body(), 1024 * 64)
            .await
            .unwrap();
        let disp: Value = serde_json::from_slice(&disp_bytes).unwrap();
        assert_eq!(disp["document_id"], did);
        assert_eq!(disp["page"]["title"], "Scoped Board");
        assert!(disp.get("session").is_none());
        assert!(disp.get("chat_history").is_none());
    }
}
