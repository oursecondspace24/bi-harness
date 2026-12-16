//! Core primitives for BI Harness: errors, atomic storage, environment sanitization,
//! global config, two-phase HITL state/lock, SSE event bus, and multi-project workspace resolution.

pub mod env;
pub mod errors;
pub mod events;
pub mod global_config;
pub mod macros;
pub mod state;
pub mod storage;
pub mod workspace;

pub use errors::{HarnessError, HarnessResult};
pub use events::{
    emit_event, global_event_bus, is_local_server, request_document_preview, set_local_server,
    take_document_preview, EventBus, ServerEvent,
};
pub use global_config::{
    ensure_global_layout, existing_home, get_bih_home, get_effective_global_shared_dir,
    get_effective_global_skills_dirs, get_global_catalog_dir, list_recent_workspaces,
    load_global_settings, load_mcp_servers, load_model_context_windows, load_ui_state,
    make_folder_id, record_recent_workspace, remove_recent_workspace, save_global_settings,
    save_mcp_servers, save_model_context_window, save_ui_state,
};
pub use state::StateManager;
pub use storage::{fingerprint_bytes, fingerprint_json, replace_json, replace_text};
pub use workspace::{
    ensure_project_runtime_initialized, expand_tilde, find_workspace_root, is_standalone_root,
    standalone_files, standalone_home, utc_now_iso, ProjectLayout, ProjectPaths, ProjectSummary,
    Workspace,
};
