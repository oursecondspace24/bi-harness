//! In-process pub/sub event bus + cross-process MCP preview request queue
//! mirroring `bi_harness.core.events`.

use crate::workspace::{utc_now_iso, Workspace};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
    pub at: String,
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<ServerEvent>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(256)
    }
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity.max(16));
        Self { tx }
    }

    pub fn publish(&self, kind: impl Into<String>, payload: Value) {
        let ev = ServerEvent {
            kind: kind.into(),
            payload,
            at: utc_now_iso(),
        };
        let _ = self.tx.send(ev);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ServerEvent> {
        self.tx.subscribe()
    }
}

static GLOBAL_BUS: OnceLock<EventBus> = OnceLock::new();
static IS_LOCAL_SERVER: AtomicBool = AtomicBool::new(false);

pub fn global_event_bus() -> &'static EventBus {
    GLOBAL_BUS.get_or_init(|| EventBus::new(256))
}

pub fn set_local_server(enabled: bool) {
    IS_LOCAL_SERVER.store(enabled, Ordering::Relaxed);
}

pub fn is_local_server() -> bool {
    IS_LOCAL_SERVER.load(Ordering::Relaxed)
}

pub fn emit_event(_workspace: &Workspace, event_type: &str, payload: Value) {
    global_event_bus().publish(event_type, payload);
}

fn preview_db_path(workspace: &Workspace) -> PathBuf {
    workspace
        .data_dir
        .join(".studio-runtime")
        .join("preview.sqlite3")
}

fn now_epoch_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Send an ID-only preview intent from stdio MCP, without sharing a desktop sidecar's connection.
pub fn request_document_preview(
    workspace: &Workspace,
    project_id: &str,
    document_id: &str,
    session_id: Option<&str>,
) -> bool {
    let path = preview_db_path(workspace);
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let Ok(db) = Connection::open(&path) else {
        return false;
    };
    let _ = db.busy_timeout(Duration::from_millis(500));
    if db
        .execute(
            "CREATE TABLE IF NOT EXISTS previews (\
             id INTEGER PRIMARY KEY AUTOINCREMENT, \
             project TEXT, session TEXT, document TEXT, created REAL)",
            [],
        )
        .is_err()
    {
        return false;
    }
    let now = now_epoch_secs();
    let _ = db.execute(
        "DELETE FROM previews WHERE created < ?1 OR (project = ?2 AND session IS ?3)",
        params![now - 15.0, project_id, session_id],
    );
    db.execute(
        "INSERT INTO previews(project, session, document, created) VALUES (?1, ?2, ?3, ?4)",
        params![project_id, session_id, document_id, now],
    )
    .is_ok()
}

/// Only one matching, already connected Studio window may consume the request.
pub fn take_document_preview(
    workspace: &Workspace,
    project_id: &str,
    session_id: &str,
    connected_at: f64,
) -> Option<Value> {
    let path = preview_db_path(workspace);
    if !path.is_file() {
        return None;
    }
    let db = Connection::open(&path).ok()?;
    let _ = db.busy_timeout(Duration::from_millis(100));
    let cutoff = connected_at.max(now_epoch_secs() - 15.0);
    let row: Option<(i64, String)> = db
        .query_row(
            "SELECT id, document FROM previews \
             WHERE project = ?1 AND (session IS NULL OR session = ?2) AND created >= ?3 \
             ORDER BY id LIMIT 1",
            params![project_id, session_id, cutoff],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    if let Some((id, doc_id)) = row {
        if db
            .execute("DELETE FROM previews WHERE id = ?1", params![id])
            .unwrap_or(0)
            > 0
        {
            return Some(json!({
                "type": "document_open",
                "payload": {
                    "project_id": project_id,
                    "session_id": session_id,
                    "document_id": doc_id,
                }
            }));
        }
    }
    None
}
