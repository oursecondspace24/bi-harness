//! Built-in Agent runtime: LLM provider config, streaming OpenAI/Anthropic runner,
//! session journal, HITL approvals, preview RPC, context compaction, MCP client, and job manager.

pub mod approvals;
pub mod compactor;
pub mod job_manager;
pub mod llm_config;
pub mod mcp_client;
pub mod preview;
pub mod prompt_builder;
pub mod runner;
pub mod sessions;
mod slash;

pub use approvals::{classify_tool_category, global_approval_broker, ApprovalBroker};
pub use compactor::{
    compact_chat_history, estimate_context_usage, estimate_history_tokens, get_model_context_window,
};
pub use job_manager::{global_job_manager, AgentJob, JobManager, StartJobOpts};
pub use llm_config::{
    benchmark, catalog, context_window_ref, effort_parameters, fetch_remote_models,
    get_public_llm_status, llm_auth_headers, model_ref, resolve_effective_llm_config, save_efforts,
    save_llm_settings, save_provider, supports_images, test_llm_connection, ResolvedLLMConfig,
};
pub use mcp_client::{call_external_mcp_tool, discover_mcp_server_tools, get_cached_mcp_tools};
pub use preview::{active_previews, get_active_preview, PreviewTurn};
pub use prompt_builder::build_system_prompt;
pub use runner::{dispatch_tool_sync, run_agent_turn_stream, run_btw_question};
pub use sessions::{permission, Journal};
