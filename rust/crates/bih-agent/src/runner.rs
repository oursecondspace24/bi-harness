//! Streaming OpenAI & Anthropic Tool-Calling Agent Runner + `/btw` isolated side question.
//! Mirrors `bi_harness.agent.runner`.

use crate::approvals::{classify_tool_category, global_approval_broker};
use crate::compactor::{compact_chat_history, estimate_context_usage};
use crate::llm_config::{
    context_window_ref, effort_parameters, llm_auth_headers, output_limit,
    resolve_effective_llm_config, supports_images, ResolvedLLMConfig,
};
use crate::mcp_client::{call_external_mcp_tool, get_cached_mcp_tools};
use crate::preview::{self, PreviewTurn, PREVIEW_TOOLS};
use crate::prompt_builder::build_system_prompt;
use bih_core::env::sanitized_subprocess_env;
use bih_core::{
    emit_event, utc_now_iso, HarnessError, ProjectLayout, ProjectPaths, StateManager, Workspace,
};
use bih_db::conn::{get_relation_schema, open_project_db, quote_ident, validate_ident};
use bih_db::views::list_views;
use bih_domains::{
    discover_relationships, reconcile_metrics, run_python_sandbox, search_workspace_memory,
    AssetManager, ContextManager, DirectorySandbox, ExploreManager, ProjectMemoryManager,
    SkillManager, SourceManager,
};
use bih_page::{
    changes, documents, export::{export_with_options, ExportOptions}, external, get_block_schema, list_all_schemas, models,
    CatalogManager, PageManager,
};
use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

pub fn openai_tool_schemas() -> Vec<Value> {
    let mut tools = vec![
        tool_def("context_index", "Read shared/INDEX.md global knowledge summary.", json!({"type": "object", "properties": {}})),
        tool_def("skill_list", "List installed domain skills.", json!({"type": "object", "properties": {}})),
        tool_def("skill_load", "Load SKILL.md methodology for a domain skill.", json!({"type": "object", "properties": {"skill_name": {"type": "string"}}, "required": ["skill_name"]})),
        tool_def("skill_run", "Run a deterministic skill audit `<skill>:<cmd>`.", json!({"type": "object", "properties": {"command": {"type": "string"}, "args": {"type": "object"}}, "required": ["command"]})),
        tool_def("audit_discover", "Discover cross-table join keys and overlap ratios.", json!({"type": "object", "properties": {"tables": {"type": "array", "items": {"type": "string"}}}})),
        tool_def("audit_reconcile", "Reconcile metrics across two tables/views.", json!({"type": "object", "properties": {"left_relation": {"type": "string"}, "right_relation": {"type": "string"}, "key": {"type": "string"}, "metric": {"type": "string"}, "right_key": {"type": "string"}, "right_metric": {"type": "string"}, "dims": {"type": "array", "items": {"type": "string"}}, "ignore_zero_diff": {"type": "boolean"}}, "required": ["left_relation", "right_relation", "key", "metric"]})),
        tool_def("view_upsert", "Create/replace a DuckDB view with contract headers.", json!({"type": "object", "properties": {"view_name": {"type": "string"}, "sql_text": {"type": "string"}, "strict": {"type": "boolean"}}, "required": ["view_name", "sql_text"]})),
        tool_def("view_list", "List saved DuckDB views and schemas.", json!({"type": "object", "properties": {}})),
        tool_def("schema_list", "List available themes and preset block types.", json!({"type": "object", "properties": {}})),
        tool_def("schema_block", "Fetch JSON Schema for a block type.", json!({"type": "object", "properties": {"block_type": {"type": "string"}}, "required": ["block_type"]})),
        tool_def("page_inspect", "Inspect current page.json and widgets.", json!({"type": "object", "properties": {}})),
        tool_def("page_init", "Initialize page skeleton with template and theme.", json!({"type": "object", "properties": {"template": {"type": "string"}, "theme": {"type": "string"}, "title": {"type": "string"}, "subtitle": {"type": "string"}}, "required": ["template", "theme"]})),
        tool_def("widget_get", "Read a card by ID with revision and subtree_revision.", json!({"type": "object", "properties": {"widget_id": {"type": "string"}}, "required": ["widget_id"]})),
        tool_def("widget_upsert", "Add or replace a widget by ID.", json!({"type": "object", "properties": {"widget_id": {"type": "string"}, "spec": {"type": "object"}}, "required": ["widget_id", "spec"]})),
        tool_def("widget_patch", "Apply JSON Merge Patch to an existing widget.", json!({"type": "object", "properties": {"widget_id": {"type": "string"}, "patch": {"type": "object"}}, "required": ["widget_id", "patch"]})),
        tool_def("widget_tree", "Move, copy or delete a card subtree.", json!({"type": "object", "properties": {"widget_id": {"type": "string"}, "action": {"type": "string", "enum": ["move", "copy", "delete"]}, "parent_id": {"type": "string"}, "index": {"type": "integer"}, "subtree_revision": {"type": "string"}}, "required": ["widget_id", "action", "subtree_revision"]})),
        tool_def("insight_set", "Set markdown content for a named insight slot.", json!({"type": "object", "properties": {"slot_id": {"type": "string"}, "markdown": {"type": "string"}}, "required": ["slot_id", "markdown"]})),
        tool_def("gate_request", "Submit Phase 1 confirmation checklist.", json!({"type": "object", "properties": {"summary_markdown": {"type": "string"}, "proposed_decisions": {"type": "array", "items": {"type": "object"}}}, "required": ["summary_markdown"]})),
        tool_def("context_propose", "Submit shared knowledge proposal.", json!({"type": "object", "properties": {"proposal_type": {"type": "string"}, "title": {"type": "string"}, "content": {"type": "string"}}, "required": ["proposal_type", "title", "content"]})),
        tool_def("source_list", "List Explore sources.", json!({"type": "object", "properties": {}})),
        tool_def("source_preview", "Preview an Explore source.", json!({"type": "object", "properties": {"source_id": {"type": "string"}, "sheet": {"type": "string"}, "limit": {"type": "integer"}}, "required": ["source_id"]})),
        tool_def("source_materialize", "Materialize selected sources into DuckDB.", json!({"type": "object", "properties": {"specs": {"type": "array", "items": {"type": "object"}}}, "required": ["specs"]})),
        tool_def("explore_render", "Render an inline Explore card.", json!({"type": "object", "properties": {"kind": {"type": "string"}, "title": {"type": "string"}, "payload": {"type": "object"}, "subtitle": {"type": "string"}, "source_ref": {"type": "string"}}, "required": ["kind", "title", "payload"]})),
        tool_def("asset_list", "List project image assets.", json!({"type": "object", "properties": {}})),
        tool_def("asset_update_notes", "Update extracted notes on an image asset.", json!({"type": "object", "properties": {"asset_id": {"type": "string"}, "extracted_notes": {"type": "string"}, "pin_to_memory": {"type": "boolean"}}, "required": ["asset_id", "extracted_notes"]})),
        tool_def("memory_read", "Read project memory and calibers.", json!({"type": "object", "properties": {}})),
        tool_def("memory_upsert_caliber", "Upsert metric caliber in project memory.", json!({"type": "object", "properties": {"metric": {"type": "string"}, "confirmed_formula": {"type": "string"}, "diff_summary": {"type": "string"}, "status": {"type": "string"}}, "required": ["metric"]})),
        tool_def("memory_search", "Search across project memories and shared knowledge.", json!({"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]})),
        tool_def("fs_tree", "List files inside workspace folder.", json!({"type": "object", "properties": {"max_depth": {"type": "integer"}}})),
        tool_def("fs_read", "Read a text/code file.", json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]})),
        tool_def("fs_write", "Write a text/code file.", json!({"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}, "required": ["path", "content"]})),
        tool_def("fs_edit", "Replace a targeted text block in a file.", json!({"type": "object", "properties": {"path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}}, "required": ["path", "old_text", "new_text"]})),
        tool_def("fs_glob", "Find files matching a glob pattern.", json!({"type": "object", "properties": {"pattern": {"type": "string"}}, "required": ["pattern"]})),
        tool_def("fs_grep", "Search text/regex across files.", json!({"type": "object", "properties": {"query": {"type": "string"}, "glob_pattern": {"type": "string"}}, "required": ["query"]})),
        tool_def("data_preview_path", "Zero-copy preview any CSV/Excel/Parquet/JSON file.", json!({"type": "object", "properties": {"path": {"type": "string"}, "sheet": {"type": "string"}, "limit": {"type": "integer"}}, "required": ["path"]})),
        tool_def("sql_run", "Execute DuckDB SQL query.", json!({"type": "object", "properties": {"sql": {"type": "string"}, "limit": {"type": "integer"}}, "required": ["sql"]})),
        tool_def("py_run_file", "Run a Python snippet or script.", json!({"type": "object", "properties": {"code": {"type": "string"}, "path": {"type": "string"}}})),
        tool_def("data_ingest", "Import a local data file into the current board draft.", json!({"type": "object", "properties": {"source": {"type": "string"}, "table_name": {"type": "string"}, "sheet_name": {"type": "string"}, "source_table": {"type": "string"}, "source_schema": {"type": "string"}}, "required": ["source", "table_name"]})),
        tool_def("dataset_schema", "Get local relations and schemas.", json!({"type": "object", "properties": {}})),
        tool_def("aggregate", "Read-only single-table aggregation.", json!({"type": "object", "properties": {"dataset": {"type": "string"}, "column": {"type": "string"}, "op": {"type": "string", "enum": ["sum", "count", "count_distinct", "min", "max", "avg"]}}, "required": ["dataset", "column", "op"]})),
        tool_def("document_open", "Open an existing .bihx dashboard in Studio preview.", json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]})),
        tool_def("dashboard_draft", "Create an interactive BIHX draft.", json!({"type": "object", "properties": {"title": {"type": "string"}, "datasets": {"type": "array", "items": {"type": "string"}}, "widgets": {"type": "array", "items": {"type": "object"}}}, "required": ["title", "datasets", "widgets"]})),
        tool_def("terminal_run", "Execute a local terminal command.", json!({"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]})),
        tool_def("external_status", "Read external source bindings.", json!({"type": "object", "properties": {}})),
        tool_def("external_inspect", "Inspect tables/sheets in a local file.", json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]})),
        tool_def("external_add", "Reference external tables/sheets in current board.", json!({"type": "object", "properties": {"path": {"type": "string"}, "tables": {"type": "array", "items": {"type": "object"}}, "revision": {"type": "string"}}, "required": ["path", "tables", "revision"]})),
        tool_def("external_refresh", "Refresh external references.", json!({"type": "object", "properties": {"source_ids": {"type": "array", "items": {"type": "string"}}, "revision": {"type": "string"}}, "required": ["revision"]})),
        tool_def("external_pack", "Change external packaging mode (reference/snapshot/file).", json!({"type": "object", "properties": {"mode": {"type": "string", "enum": ["reference", "snapshot", "file"]}, "source_ids": {"type": "array", "items": {"type": "string"}}, "revision": {"type": "string"}}, "required": ["mode", "revision"]})),
        tool_def("external_relink", "Relink external source file or directory.", json!({"type": "object", "properties": {"path": {"type": "string"}, "source_id": {"type": "string"}, "directory": {"type": "boolean"}, "revision": {"type": "string"}}, "required": ["path", "revision"]})),
        tool_def("catalog_list", "List BI themes, templates, modules, and components.", json!({"type": "object", "properties": {}})),
        tool_def("ask_user_choice", "Pause and ask the user ONE clear choice question.", json!({"type": "object", "properties": {"question": {"type": "string"}, "options": {"type": "array", "items": {"type": "string"}}, "allow_multi": {"type": "boolean"}, "context_note": {"type": "string"}}, "required": ["question", "options"]})),
        tool_def("emit_plan", "Present a structured implementation plan for approval.", json!({"type": "object", "properties": {"title": {"type": "string"}, "summary": {"type": "string"}, "steps": {"type": "array", "items": {"type": "string"}}, "affected_files": {"type": "array", "items": {"type": "string"}}, "verification_items": {"type": "array", "items": {"type": "string"}}}, "required": ["title", "steps"]})),
        tool_def("goal_checklist_update", "Update live goal milestone checklist.", json!({"type": "object", "properties": {"items": {"type": "array", "items": {"type": "object"}}}, "required": ["items"]})),
    ];
    tools.extend(preview::tool_schemas());
    for (_, list) in get_cached_mcp_tools(false) {
        if let Some(arr) = list.as_array() {
            for mt in arr {
                let full_name = mt.get("full_name").and_then(Value::as_str).unwrap_or("");
                let srv = mt.get("server").and_then(Value::as_str).unwrap_or("mcp");
                let desc = mt
                    .get("description")
                    .and_then(Value::as_str)
                    .or_else(|| mt.get("name").and_then(Value::as_str))
                    .unwrap_or("");
                let schema = mt
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                if !full_name.is_empty() {
                    tools.push(tool_def(full_name, &format!("[MCP:{srv}] {desc}"), schema));
                }
            }
        }
    }
    tools
}

fn tool_def(name: &str, desc: &str, params: Value) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": name,
            "description": desc,
            "parameters": params,
        }
    })
}

fn to_anthropic_tools(openai_tools: &[Value]) -> Vec<Value> {
    openai_tools
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(json!({
                "name": f.get("name")?,
                "description": f.get("description").cloned().unwrap_or(json!("")),
                "input_schema": f.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            }))
        })
        .collect()
}

pub fn dispatch_tool_sync(
    ws: &Workspace,
    project: &ProjectPaths,
    name: &str,
    args: &Value,
    turn_id: Option<&str>,
) -> Value {
    let run = || -> Result<Value, HarnessError> {
        let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
        let opt_s = |k: &str| args.get(k).and_then(Value::as_str);

        match name {
            "context_index" => Ok(ContextManager::new(ws).read_index()),
            "context_propose" => ContextManager::new(ws).propose(
                s("proposal_type"),
                s("title"),
                s("content"),
                Some(&project.project_id),
            ),
            "skill_list" => Ok(json!({"skills": SkillManager::new(ws, Some(project)).list_skills()})),
            "skill_load" => SkillManager::new(ws, Some(project)).load_skill(s("skill_name")),
            "skill_run" => SkillManager::new(ws, Some(project)).run_skill_audit(
                project,
                s("command"),
                args.get("args"),
            ),
            "audit_discover" => {
                let tbls: Option<Vec<String>> = args.get("tables").and_then(Value::as_array).map(|a| {
                    a.iter().filter_map(Value::as_str).map(String::from).collect()
                });
                discover_relationships(ws, project, tbls.as_deref())
            }
            "audit_reconcile" => {
                let dims: Option<Vec<String>> = args.get("dims").and_then(Value::as_array).map(|a| {
                    a.iter().filter_map(Value::as_str).map(String::from).collect()
                });
                reconcile_metrics(
                    ws,
                    project,
                    s("left_relation"),
                    s("right_relation"),
                    s("key"),
                    s("metric"),
                    opt_s("right_key"),
                    opt_s("right_metric"),
                    dims.as_deref(),
                    args.get("ignore_zero_diff").and_then(Value::as_bool).unwrap_or(false),
                )
            }
            "aggregate" => {
                let ds = s("dataset");
                let col = s("column");
                let op = s("op");
                let con = open_project_db(project, true)?;
                let schema = get_relation_schema(&con, ds)?;
                if !schema.iter().any(|c| c.name == col)
                    || !matches!(op, "sum" | "count" | "count_distinct" | "min" | "max" | "avg")
                {
                    return Err(HarnessError::new("未知字段或聚合函数"));
                }
                let expr = if op == "count_distinct" {
                    format!("count(distinct {})", quote_ident(col))
                } else {
                    format!("{op}({})", quote_ident(col))
                };
                let qr = bih_db::conn::query_json(
                    &con,
                    &format!("SELECT {expr} AS v FROM {}", quote_ident(ds)),
                    1,
                )?;
                let val = qr.rows.first().and_then(|r| r.get("v")).cloned().unwrap_or(Value::Null);
                Ok(json!({"value": val}))
            }
            "dataset_schema" => {
                if project.document_id.is_empty() && project.layout == ProjectLayout::Folder {
                    return Ok(json!({"datasets": []}));
                }
                Ok(json!({"datasets": documents::schema(project)?}))
            }
            "document_open" => {
                let path = DirectorySandbox::new(ws, project.clone()).resolve_safe_path(s("path"), false)?;
                documents::open_file(ws, &path, Some(project))
            }
            "dashboard_draft" => {
                let title = s("title");
                let widgets = args
                    .get("widgets")
                    .and_then(Value::as_array)
                    .ok_or_else(|| HarnessError::new("请提供看板名称和组件列表"))?;
                if title.trim().is_empty() {
                    return Err(HarnessError::new("请提供看板名称和组件列表"));
                }
                let ds: Vec<String> = args
                    .get("datasets")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                    .unwrap_or_default();
                documents::create_draft(ws, project, Some(title), &ds, Some(widgets), false)
            }
            "data_ingest" => {
                let src = DirectorySandbox::new(ws, project.clone()).resolve_safe_path(s("source"), false)?;
                let tbl = validate_ident(s("table_name"), "table name")?.to_string();
                let doc = if !project.document_id.is_empty() {
                    project.clone()
                } else {
                    let draft = documents::create_draft(ws, project, Some("未命名看板"), &[], None, false)?;
                    let did = draft["document_id"].as_str().unwrap_or("");
                    documents::document(project, did)?
                };
                models::ingest(
                    ws,
                    &doc,
                    &src.to_string_lossy(),
                    &tbl,
                    opt_s("sheet_name"),
                    "replace",
                    None,
                    None,
                    opt_s("source_table"),
                    opt_s("source_schema"),
                )
            }
            "view_upsert" => {
                let vname = validate_ident(s("view_name"), "view name")?.to_string();
                let sql = s("sql_text");
                let strict = args.get("strict").and_then(Value::as_bool).unwrap_or(false);
                let doc = if !project.document_id.is_empty() {
                    project.clone()
                } else {
                    let draft = documents::create_draft(ws, project, Some("未命名看板"), &[], None, false)?;
                    let did = draft["document_id"].as_str().unwrap_or("");
                    documents::document(project, did)?
                };
                models::upsert(ws, &doc, &vname, sql, strict, None)
            }
            "view_list" => Ok(json!({"views": list_views(project)?})),
            "schema_list" => Ok(list_all_schemas()),
            "schema_block" => get_block_schema(s("block_type")),
            "page_inspect" => PageManager::new(ws, project.clone()).inspect_page(),
            "page_init" => {
                if project.page_path().exists() {
                    return Err(HarnessError::new("当前页面已存在；请编辑组件或创建独立草稿"));
                }
                PageManager::new(ws, project.clone()).init_page(
                    s("template"),
                    s("theme"),
                    opt_s("title"),
                    opt_s("subtitle"),
                    None,
                    None,
                    None,
                    None,
                    None,
                )
            }
            "widget_get" => changes::get_widget(&PageManager::new(ws, project.clone()), s("widget_id")),
            "widget_upsert" => {
                let mut pm = PageManager::new(ws, project.clone()).with_turn(turn_id.map(String::from));
                let spec = args.get("spec").cloned().unwrap_or_else(|| json!({}));
                pm.upsert_widget(s("widget_id"), &spec, Some(&Map::new()))
            }
            "widget_patch" => {
                let mut pm = PageManager::new(ws, project.clone()).with_turn(turn_id.map(String::from));
                let patch = args.get("patch").cloned().unwrap_or_else(|| json!({}));
                pm.patch_widget(s("widget_id"), &patch, Some(&Map::new()))
            }
            "widget_tree" => {
                let mut pm = PageManager::new(ws, project.clone()).with_turn(turn_id.map(String::from));
                let info = changes::get_widget(&pm, s("widget_id"))?;
                let rev = info["revision"].as_str().unwrap_or("");
                changes::tree_edit(
                    &mut pm,
                    s("action"),
                    s("widget_id"),
                    rev,
                    opt_s("parent_id"),
                    args.get("index").and_then(Value::as_u64).map(|n| n as usize),
                    opt_s("subtree_revision"),
                )
            }
            "insight_set" => PageManager::new(ws, project.clone()).set_insight(s("slot_id"), s("markdown")),
            "gate_request" => {
                let proposed = args.get("proposed_decisions").and_then(Value::as_array).cloned();
                let st = StateManager::new(project.clone()).request_gate(s("summary_markdown"), None, proposed)?;
                emit_event(ws, "gate_changed", json!({"project_id": project.project_id, "phase": st["phase"]}));
                Ok(json!({"status": "ok", "state": st}))
            }
            "py_run" => {
                let script = DirectorySandbox::new(ws, project.clone()).resolve_safe_path(s("script_path"), false)?;
                run_python_sandbox(ws, project, &script, s("hypothesis"))
            }
            "page_export" => export_with_options(
                ws,
                project,
                None,
                &ExportOptions {
                    mode: opt_s("mode").unwrap_or("snapshot").into(),
                    wasm_runtime: opt_s("wasm_runtime").unwrap_or("inline").into(),
                    with_lineage: args["with_lineage"].as_bool().unwrap_or(false),
                    ..Default::default()
                },
            ),
            "source_list" => Ok(json!({"sources": SourceManager::new(ws, project.clone()).list_sources()})),
            "source_preview" => SourceManager::new(ws, project.clone()).preview_source(
                s("source_id"),
                opt_s("sheet"),
                args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize,
                0,
            ),
            "source_materialize" => {
                let specs = args.get("specs").and_then(Value::as_array).cloned().unwrap_or_default();
                SourceManager::new(ws, project.clone()).materialize_sources(&specs)
            }
            "explore_render" => ExploreManager::new(ws, project.clone()).render_card(
                s("kind"),
                s("title"),
                args.get("payload").cloned().unwrap_or_else(|| json!({})),
                s("subtitle"),
                s("source_ref"),
                opt_s("card_id"),
            ),
            "asset_list" => Ok(json!({"assets": AssetManager::new(ws, project.clone()).list_assets(None)})),
            "asset_update_notes" => AssetManager::new(ws, project.clone()).update_asset_notes(
                s("asset_id"),
                opt_s("tag"),
                opt_s("caption"),
                opt_s("extracted_notes"),
                args.get("pin_to_memory").and_then(Value::as_bool).unwrap_or(false),
            ),
            "memory_read" => Ok(ProjectMemoryManager::new(ws, project.clone()).read_memory()),
            "memory_upsert_caliber" => ProjectMemoryManager::new(ws, project.clone()).upsert_caliber(
                s("metric"),
                s("confirmed_formula"),
                args.get("candidates").and_then(Value::as_array).cloned(),
                s("diff_summary"),
                opt_s("status").unwrap_or("draft"),
                s("source_ref"),
                None,
            ),
            "memory_search" => Ok(search_workspace_memory(ws, s("query"), Some(&project.project_id))),
            "fs_tree" => DirectorySandbox::new(ws, project.clone())
                .list_tree(false, args.get("max_depth").and_then(Value::as_u64).unwrap_or(4) as usize),
            "fs_read" => DirectorySandbox::new(ws, project.clone()).read_file(s("path")),
            "fs_write" => DirectorySandbox::new(ws, project.clone()).write_file(s("path"), s("content"), None, false),
            "fs_edit" => DirectorySandbox::new(ws, project.clone()).edit_file(s("path"), s("old_text"), s("new_text"), None),
            "fs_glob" => DirectorySandbox::new(ws, project.clone()).glob_files(s("pattern")),
            "fs_grep" => DirectorySandbox::new(ws, project.clone()).grep_files(s("query"), opt_s("glob_pattern").unwrap_or("*")),
            "data_preview_path" => DirectorySandbox::new(ws, project.clone()).preview_data_file(
                s("path"),
                opt_s("sheet"),
                args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize,
            ),
            "sql_run" => DirectorySandbox::new(ws, project.clone()).run_sql(
                s("sql"),
                args.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize,
                !project.document_id.is_empty() || project.layout == ProjectLayout::Folder,
                false,
            ),
            "py_run_file" => DirectorySandbox::new(ws, project.clone()).run_python(s("code"), opt_s("path"), 60),
            "catalog_list" => Ok(CatalogManager::new(ws, Some(project)).list_all()),
            "external_status" => external::status(ws, project),
            "external_inspect" => external::inspect_source(ws, project, s("path")),
            "external_add" => {
                let tables = args.get("tables").and_then(Value::as_array).cloned().unwrap_or_default();
                external::add(ws, project, s("path"), &tables, opt_s("revision"))
            }
            "external_refresh" => {
                let ids: Option<Vec<String>> = args.get("source_ids").and_then(Value::as_array).map(|a| {
                    a.iter().filter_map(Value::as_str).map(String::from).collect()
                });
                external::refresh(ws, project, ids.as_deref(), opt_s("revision"))
            }
            "external_pack" => {
                let ids: Option<Vec<String>> = args.get("source_ids").and_then(Value::as_array).map(|a| {
                    a.iter().filter_map(Value::as_str).map(String::from).collect()
                });
                external::pack(ws, project, s("mode"), ids.as_deref(), opt_s("revision"))
            }
            "external_relink" => {
                let is_dir = args.get("directory").and_then(Value::as_bool).unwrap_or(false);
                if is_dir {
                    external::relink(ws, project, None, None, Some(s("path")), opt_s("revision"))
                } else {
                    external::relink(ws, project, opt_s("source_id"), Some(s("path")), None, opt_s("revision"))
                }
            }
            _ => Ok(json!({"error": true, "code": "UNKNOWN_TOOL", "message": format!("Unknown tool '{name}'.")})),
        }
    };

    match run() {
        Ok(v) => v,
        Err(e) => serde_json::to_value(e.to_payload()).unwrap_or_else(|_| json!({"error": true, "message": e.message})),
    }
}

async fn run_terminal_command(cwd: &Path, command: &str) -> Value {
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(command)
        .current_dir(cwd)
        .env_clear()
        .envs(sanitized_subprocess_env(None))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    match tokio::time::timeout(Duration::from_secs(120), cmd.output()).await {
        Ok(Ok(out)) => {
            let stdout: String = String::from_utf8_lossy(&out.stdout).chars().take(32_000).collect();
            let stderr: String = String::from_utf8_lossy(&out.stderr).chars().take(16_000).collect();
            let code = out.status.code().unwrap_or(-1);
            json!({
                "status": if code == 0 { "ok" } else { "error" },
                "exit_code": code,
                "stdout": stdout,
                "stderr": stderr,
            })
        }
        Ok(Err(e)) => json!({"error": true, "message": format!("终端命令执行失败: {e}")}),
        Err(_) => json!({"error": true, "message": "终端命令超时（120 秒）"}),
    }
}

fn canvas_targets_for_tool(tool_name: &str) -> Vec<&'static str> {
    match tool_name {
        "page_init" | "insight_set" | "widget_upsert" | "widget_patch" | "widget_tree" => vec!["bi"],
        "explore_render" | "asset_update_notes" => vec!["explore"],
        "view_upsert" | "data_ingest" | "source_materialize" | "external_add" | "external_pack"
        | "external_refresh" | "external_relink" => vec!["relations", "bi", "files"],
        "fs_write" | "fs_edit" => vec!["files"],
        "memory_upsert_caliber" => vec!["memory"],
        "py_run" | "py_run_file" | "sql_run" => vec!["relations", "explore", "files"],
        "gate_request" => vec!["bi", "explore"],
        _ => Vec::new(),
    }
}

fn effort_rejected(status: u16, detail: &str, params: &Map<String, Value>) -> bool {
    if status != 400 && status != 422 {
        return false;
    }
    let low = detail.to_ascii_lowercase();
    let fields: &[&str] = if params.contains_key("reasoning_effort") {
        &["reasoning_effort"]
    } else {
        &["output_config", "thinking", "budget_tokens"]
    };
    let mentions_field = fields.iter().any(|f| low.contains(f));
    let mentions_reject = [
        "unsupported",
        "not supported",
        "does not support",
        "unknown parameter",
        "unknown field",
        "extra inputs are not permitted",
        "unrecognized request argument",
        "not allowed",
        "不支持",
    ]
    .iter()
    .any(|p| low.contains(p));
    mentions_field && mentions_reject
}

pub struct TurnParams {
    pub workspace: Workspace,
    pub project: ProjectPaths,
    pub session_id: String,
    pub job_id: String,
    pub user_message: String,
    pub image_ids: Vec<String>,
    pub file_refs: Vec<String>,
    pub effort: String,
    pub history: Vec<Value>,
    pub llm_override: Option<Map<String, Value>>,
    pub permission_mode: String,
    pub mode: String,
    pub command_mode: String,
    pub turn_scope: Option<Value>,
}

pub type PromptRequester = Arc<
    dyn Fn(String, Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>>
        + Send
        + Sync,
>;
pub type SteeringDrainer = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

pub async fn run_agent_turn_stream(
    params: TurnParams,
    emit: mpsc::UnboundedSender<Value>,
    on_user_prompt: Option<PromptRequester>,
    drain_steering: Option<SteeringDrainer>,
) {
    let ws = params.workspace;
    let mut project = params.project;
    let Some(cfg) = resolve_effective_llm_config(Some(&ws), params.llm_override.as_ref()) else {
        let msg = "当前模型不可用。请在「设置 → 模型与服务商」配置接口，或在输入框中选择其他模型。";
        let _ = emit.send(json!({"type": "assistant_delta", "delta": msg}));
        let _ = emit.send(json!({
            "type": "done",
            "status": "unconfigured",
            "assistant_message": msg,
            "tool_calls": [],
            "at": utc_now_iso(),
        }));
        return;
    };

    let context_ref = context_window_ref(Some(&cfg));
    let mut turn_instructions = String::new();
    if params.user_message.contains('/') {
        let manager = SkillManager::new(&ws, Some(&project));
        for name in crate::slash::selected_skills(&params.user_message, &manager.list_skills()) {
            if let Ok(skill) = manager.load_skill(name) {
                if let Some(markdown) = skill["skill_md"].as_str() {
                    turn_instructions.push('\n');
                    turn_instructions.push_str(markdown);
                }
            }
        }
    }
    if let Some(ref scope) = params.turn_scope {
        if scope["target_widget_id"].is_string() {
            turn_instructions.push_str("\n只可修改引用卡片及其子项，不能移动到范围外。定向修改上下文：");
        } else {
            turn_instructions.push_str("\n当前看板筛选条件：");
        }
        turn_instructions.push_str(&scope.to_string());
    }

    let mut system_prompt =
        build_system_prompt(&ws, Some(&project), &params.mode, &params.command_mode)
            + &turn_instructions;

    let user_text = if params.file_refs.is_empty() {
        params.user_message.clone()
    } else {
        format!(
            "{}\n用户引用的文件或目录（仅路径，按需使用读取工具）：{}",
            params.user_message,
            serde_json::to_string(&params.file_refs).unwrap_or_default()
        )
    };

    let mut effort_params = effort_parameters(&cfg, &params.effort);
    if params.effort != "default" && effort_params.is_empty() {
        let _ = emit.send(json!({
            "type": "effort_fallback",
            "model": cfg.model,
            "effort": params.effort,
            "message": format!("{} 不支持当前思考强度，本轮使用模型默认值。", cfg.model),
        }));
    }

    let vision = supports_images(&cfg);
    if !params.image_ids.is_empty() && vision == Some(false) {
        let msg = format!("当前模型 {} 不支持图片输入，请切换到视觉模型。", cfg.model);
        let _ = emit.send(json!({"type": "assistant_delta", "delta": msg}));
        let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": msg, "tool_calls": []}));
        return;
    }

    let mut working_history = params.history.clone();
    let current_input = json!({"role": "user", "content": user_text});
    let mut all_for_usage = working_history.clone();
    all_for_usage.push(current_input.clone());
    let usage = estimate_context_usage(&system_prompt, &all_for_usage, &cfg.model, context_ref.as_deref(), 75);
    let _ = emit.send(json!({"type": "context_usage", "usage": usage}));

    if usage["should_auto_compact"].as_bool() == Some(true) && working_history.len() > 1 {
        let _ = emit.send(json!({
            "type": "status",
            "step": 0,
            "model": cfg.model,
            "message": format!("上下文已达 {}%，正在自动摘要压缩历史上下文...", usage["usage_pct"]),
        }));
        if let Ok(comp) = compact_chat_history(
            &ws,
            &project,
            &working_history,
            Some(&cfg),
            "自动上下文压缩",
            4,
            &system_prompt,
            true,
            true,
            &params.session_id,
            context_ref.as_deref(),
        )
        .await
        {
            if let Some(ch) = comp.get("compacted_history").and_then(Value::as_array) {
                working_history = ch.clone();
            }
            let _ = emit.send(json!({
                "type": "context_compacted",
                "auto": true,
                "archived_count": comp["archived_count"],
                "before_tokens": comp["before_tokens"],
                "after_tokens": comp["after_tokens"],
                "saved_pct": comp["saved_pct"],
                "summary": comp["summary"],
            }));
        }
    }

    let is_anthropic = cfg.protocol == "anthropic";
    let mut messages: Vec<Value> = if is_anthropic {
        Vec::new()
    } else {
        vec![json!({"role": "system", "content": system_prompt})]
    };
    for h in &working_history {
        let role = h.get("role").and_then(Value::as_str).unwrap_or("");
        let content = h.get("content").and_then(Value::as_str).unwrap_or("");
        if matches!(role, "user" | "assistant") && !content.is_empty() {
            messages.push(json!({"role": role, "content": content}));
        }
    }

    if !params.image_ids.is_empty() {
        let am = AssetManager::new(&ws, project.clone());
        let mut parts = vec![json!({"type": "text", "text": user_text})];
        for aid in &params.image_ids {
            if let Ok((mime, b64, meta)) = am.get_asset_base64(aid) {
                parts.push(json!({"type": "text", "text": format!("[Attached Image asset_id={aid}, file={}]", meta["filename"].as_str().unwrap_or(""))}));
                if is_anthropic {
                    parts.push(json!({"type": "image", "source": {"type": "base64", "media_type": mime, "data": b64}}));
                } else {
                    parts.push(json!({"type": "image_url", "image_url": {"url": format!("data:{mime};base64,{b64}")}}));
                }
            }
        }
        messages.push(json!({"role": "user", "content": parts}));
    } else {
        messages.push(json!({"role": "user", "content": user_text}));
    }

    let base = cfg.base_url.trim_end_matches('/');
    let url = if is_anthropic {
        if base.ends_with("/v1") { format!("{base}/messages") } else { format!("{base}/v1/messages") }
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    };

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("初始化 HTTP 客户端失败：{e}");
            let _ = emit.send(json!({"type": "assistant_delta", "delta": msg}));
            let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": msg, "tool_calls": [], "at": utc_now_iso()}));
            return;
        }
    };

    let mut tool_trace: Vec<Value> = Vec::new();
    let mut full_assistant_parts: Vec<String> = Vec::new();
    let mut consecutive_errors = 0usize;
    let mut plan_approved = params.command_mode != "plan";
    let mut preview_turn: Option<Arc<PreviewTurn>> = None;
    let max_turns = 40usize;

    for step_idx in 0..max_turns {
        if let Some(ref drain) = drain_steering {
            for s_msg in drain() {
                messages.push(json!({"role": "user", "content": s_msg}));
            }
        }
        let mode_badge = match params.command_mode.as_str() {
            "plan" => "规划",
            "grill" => "对齐",
            "goal" => "目标闭环",
            _ => "思考",
        };
        let _ = emit.send(json!({
            "type": "status",
            "phase": "model",
            "step": step_idx + 1,
            "model": cfg.model,
            "message": format!("{mode_badge}中（模型交互第 {} 轮 · {}）...", step_idx + 1, cfg.model),
        }));

        let all_tools = openai_tool_schemas();
        let mut payload = Map::new();
        payload.insert("model".into(), json!(cfg.model));
        payload.insert("messages".into(), Value::Array(messages.clone()));
        payload.insert("stream".into(), json!(true));
        if is_anthropic {
            payload.insert("max_tokens".into(), json!(4096));
            payload.insert("system".into(), json!(system_prompt));
            payload.insert("tools".into(), Value::Array(to_anthropic_tools(&all_tools)));
        } else {
            payload.insert("tools".into(), Value::Array(all_tools));
            payload.insert("tool_choice".into(), json!("auto"));
        }

        let mut req_payload = payload.clone();
        for (k, v) in &effort_params {
            req_payload.insert(k.clone(), v.clone());
        }

        let mut resp = match client
            .post(&url)
            .headers(llm_auth_headers(&cfg, true))
            .json(&Value::Object(req_payload))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let err_msg = format!("模型请求失败（{e}）：请检查本地 API 服务或模型设置后重试。");
                let _ = emit.send(json!({"type": "assistant_delta", "delta": err_msg}));
                let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": err_msg, "tool_calls": tool_trace, "at": utc_now_iso()}));
                return;
            }
        };

        if !resp.status().is_success() {
            let status_code = resp.status().as_u16();
            let err_body = resp.text().await.unwrap_or_default();
            if step_idx == 0 && !effort_params.is_empty() && effort_rejected(status_code, &err_body, &effort_params) {
                effort_params.clear();
                let _ = emit.send(json!({
                    "type": "effort_fallback",
                    "model": cfg.model,
                    "effort": params.effort,
                    "message": format!("{} 接口拒绝指定思考强度，已改用模型默认值重试一次。", cfg.model),
                }));
                match client
                    .post(&url)
                    .headers(llm_auth_headers(&cfg, true))
                    .json(&Value::Object(payload))
                    .send()
                    .await
                {
                    Ok(r2) if r2.status().is_success() => resp = r2,
                    Ok(r2) => {
                        let sc2 = r2.status().as_u16();
                        let b2 = r2.text().await.unwrap_or_default();
                        let err_msg = format!("模型接口返回 HTTP {sc2}（{}）：{}", cfg.model, b2.chars().take(300).collect::<String>());
                        let _ = emit.send(json!({"type": "assistant_delta", "delta": err_msg}));
                        let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": err_msg, "tool_calls": tool_trace, "at": utc_now_iso()}));
                        return;
                    }
                    Err(e) => {
                        let err_msg = format!("模型请求失败：{e}");
                        let _ = emit.send(json!({"type": "assistant_delta", "delta": err_msg}));
                        let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": err_msg, "tool_calls": tool_trace, "at": utc_now_iso()}));
                        return;
                    }
                }
            } else {
                let err_msg = format!(
                    "模型接口返回 HTTP {status_code}（{}）：{}",
                    cfg.model,
                    err_body.chars().take(300).collect::<String>()
                );
                let _ = emit.send(json!({"type": "assistant_delta", "delta": err_msg}));
                let _ = emit.send(json!({"type": "done", "status": "error", "assistant_message": err_msg, "tool_calls": tool_trace, "at": utc_now_iso()}));
                return;
            }
        }

        let mut step_text = String::new();
        let mut pending_tool_calls: Vec<(String, String, Value)> = Vec::new();
        let mut raw_assistant_blocks: Vec<Value> = Vec::new();

        if is_anthropic {
            let mut blocks: BTreeMap<usize, Value> = BTreeMap::new();
            let mut json_bufs: HashMap<usize, String> = HashMap::new();
            let mut line_buf = String::new();
            let mut stream = resp.bytes_stream();
            while let Some(Ok(bytes)) = stream.next().await {
                line_buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = line_buf.find('\n') {
                    let line = line_buf[..pos].trim().to_string();
                    line_buf.drain(..=pos);
                    let Some(raw) = line.strip_prefix("data:").map(str::trim) else { continue; };
                    if raw.is_empty() || raw == "[DONE]" { continue; }
                    let Ok(ev) = serde_json::from_str::<Value>(raw) else { continue; };
                    let etype = ev.get("type").and_then(Value::as_str).unwrap_or("");
                    let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    match etype {
                        "content_block_start" => {
                            if let Some(cb) = ev.get("content_block") {
                                let ctype = cb.get("type").and_then(Value::as_str).unwrap_or("");
                                if ctype == "text" {
                                    let t = cb.get("text").and_then(Value::as_str).unwrap_or("");
                                    blocks.insert(idx, json!({"type": "text", "text": t}));
                                    if !t.is_empty() {
                                        step_text.push_str(t);
                                        let _ = emit.send(json!({"type": "assistant_delta", "delta": t}));
                                    }
                                } else if ctype == "tool_use" {
                                    blocks.insert(idx, json!({
                                        "type": "tool_use",
                                        "id": cb.get("id").and_then(Value::as_str).unwrap_or("tu"),
                                        "name": cb.get("name").and_then(Value::as_str).unwrap_or(""),
                                        "input": cb.get("input").cloned().unwrap_or_else(|| json!({})),
                                    }));
                                    json_bufs.insert(idx, String::new());
                                } else if ctype == "thinking" || ctype == "redacted_thinking" {
                                    blocks.insert(idx, cb.clone());
                                }
                            }
                        }
                        "content_block_delta" => {
                            if let Some(delta) = ev.get("delta") {
                                let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                                if dtype == "text_delta" {
                                    let t = delta.get("text").and_then(Value::as_str).unwrap_or("");
                                    if !t.is_empty() {
                                        step_text.push_str(t);
                                        if let Some(b) = blocks.get_mut(&idx) {
                                            let prev = b["text"].as_str().unwrap_or("").to_string();
                                            b["text"] = json!(prev + t);
                                        }
                                        let _ = emit.send(json!({"type": "assistant_delta", "delta": t}));
                                    }
                                } else if dtype == "thinking_delta" {
                                    let t = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                                    if !t.is_empty() {
                                        if let Some(b) = blocks.get_mut(&idx) {
                                            let prev = b["thinking"].as_str().unwrap_or("").to_string();
                                            b["thinking"] = json!(prev + t);
                                        }
                                        let _ = emit.send(json!({"type": "reasoning_delta", "delta": t}));
                                    }
                                } else if dtype == "signature_delta" {
                                    let s = delta.get("signature").and_then(Value::as_str).unwrap_or("");
                                    if let Some(b) = blocks.get_mut(&idx) {
                                        let prev = b["signature"].as_str().unwrap_or("").to_string();
                                        b["signature"] = json!(prev + s);
                                    }
                                } else if dtype == "input_json_delta" {
                                    if let Some(p) = delta.get("partial_json").and_then(Value::as_str) {
                                        json_bufs.entry(idx).or_default().push_str(p);
                                    }
                                }
                            }
                        }
                        "content_block_stop" => {
                            if let Some(b) = blocks.get_mut(&idx) {
                                if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                                    if let Some(raw_j) = json_bufs.get(&idx) {
                                        if let Ok(parsed) = serde_json::from_str::<Value>(raw_j.trim()) {
                                            b["input"] = parsed;
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            for (_, b) in blocks {
                if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                    pending_tool_calls.push((
                        b["id"].as_str().unwrap_or("").to_string(),
                        b["name"].as_str().unwrap_or("").to_string(),
                        b["input"].clone(),
                    ));
                }
                raw_assistant_blocks.push(b);
            }
        } else {
            let mut tc_map: BTreeMap<usize, (String, String, String)> = BTreeMap::new();
            let mut line_buf = String::new();
            let mut stream = resp.bytes_stream();
            while let Some(Ok(bytes)) = stream.next().await {
                line_buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = line_buf.find('\n') {
                    let line = line_buf[..pos].trim().to_string();
                    line_buf.drain(..=pos);
                    let Some(raw) = line.strip_prefix("data:").map(str::trim) else { continue; };
                    if raw.is_empty() || raw == "[DONE]" { continue; }
                    let Ok(ev) = serde_json::from_str::<Value>(raw) else { continue; };
                    let Some(delta) = ev.get("choices").and_then(|c| c.get(0)).and_then(|c| c.get("delta")) else { continue; };
                    for rk in ["reasoning_summary", "reasoning_content", "reasoning", "thinking"] {
                        if let Some(rt) = delta.get(rk).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            let _ = emit.send(json!({"type": "reasoning_delta", "delta": rt}));
                            break;
                        }
                    }
                    if let Some(c) = delta.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        step_text.push_str(c);
                        let _ = emit.send(json!({"type": "assistant_delta", "delta": c}));
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                            let entry = tc_map.entry(idx).or_insert_with(|| (format!("call_{idx}"), String::new(), String::new()));
                            if let Some(id) = tc.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                entry.0 = id.to_string();
                            }
                            if let Some(fn_obj) = tc.get("function") {
                                if let Some(n) = fn_obj.get("name").and_then(Value::as_str) {
                                    entry.1.push_str(n);
                                }
                                if let Some(a) = fn_obj.get("arguments").and_then(Value::as_str) {
                                    entry.2.push_str(a);
                                }
                            }
                        }
                    }
                }
            }
            for (_, (id, name, args_str)) in tc_map {
                let parsed: Value = serde_json::from_str(&args_str).unwrap_or_else(|_| json!({}));
                raw_assistant_blocks.push(json!({
                    "id": id,
                    "type": "function",
                    "function": {"name": name, "arguments": args_str},
                }));
                pending_tool_calls.push((id, name, parsed));
            }
        }

        if !step_text.trim().is_empty() {
            full_assistant_parts.push(step_text.trim().to_string());
        }

        if pending_tool_calls.is_empty() {
            if let Some(ref drain) = drain_steering {
                let incoming = drain();
                if !incoming.is_empty() {
                    if !step_text.trim().is_empty() {
                        messages.push(json!({"role": "assistant", "content": step_text.trim()}));
                    }
                    for m in incoming {
                        messages.push(json!({"role": "user", "content": m}));
                    }
                    continue;
                }
            }
            let final_msg = full_assistant_parts.join("\n\n");
            let _ = emit.send(json!({
                "type": "done",
                "status": "ok",
                "assistant_message": final_msg,
                "tool_calls": tool_trace,
                "model": cfg.model,
                "protocol": cfg.protocol,
                "at": utc_now_iso(),
            }));
            if let Some(pt) = preview_turn {
                pt.close();
            }
            return;
        }

        if is_anthropic {
            messages.push(json!({"role": "assistant", "content": raw_assistant_blocks}));
        } else {
            messages.push(json!({
                "role": "assistant",
                "content": if step_text.is_empty() { Value::Null } else { json!(step_text) },
                "tool_calls": raw_assistant_blocks,
            }));
        }

        let mut anth_tool_results = Vec::new();
        for (tc_id, fn_name, fn_args) in pending_tool_calls {
            let cat = classify_tool_category(&fn_name);
            let _ = emit.send(json!({
                "type": "tool_start",
                "tool": fn_name,
                "category": cat,
                "args_preview": fn_args.to_string().chars().take(240).collect::<String>(),
            }));

            let mut approved = true;
            let result: Value = if fn_name == "goal_checklist_update" {
                let items = fn_args.get("items").cloned().unwrap_or_else(|| json!([]));
                let _ = emit.send(json!({"type": "goal_checklist", "items": items}));
                json!({"status": "ok", "items": items})
            } else if fn_name == "ask_user_choice" {
                let q_payload = json!({
                    "question": fn_args.get("question").and_then(Value::as_str).unwrap_or(""),
                    "options": fn_args.get("options").cloned().unwrap_or_else(|| json!([])),
                    "allow_multi": fn_args.get("allow_multi").and_then(Value::as_bool).unwrap_or(false),
                    "context_note": fn_args.get("context_note").and_then(Value::as_str).unwrap_or(""),
                });
                if let Some(ref ask) = on_user_prompt {
                    let ans = ask("grill_question".into(), q_payload).await;
                    json!({"status": "ok", "user_answer": ans})
                } else {
                    let _ = emit.send(json!({"type": "grill_question", "prompt_id": "inline", "question": q_payload["question"], "options": q_payload["options"]}));
                    json!({"status": "ok", "note": "已向用户展示问题卡片"})
                }
            } else if fn_name == "emit_plan" {
                let p_payload = json!({
                    "title": fn_args.get("title").and_then(Value::as_str).unwrap_or("实施计划"),
                    "summary": fn_args.get("summary").and_then(Value::as_str).unwrap_or(""),
                    "steps": fn_args.get("steps").cloned().unwrap_or_else(|| json!([])),
                    "affected_files": fn_args.get("affected_files").cloned().unwrap_or_else(|| json!([])),
                    "verification_items": fn_args.get("verification_items").cloned().unwrap_or_else(|| json!([])),
                });
                if let Some(ref ask) = on_user_prompt {
                    let ans = ask("plan_approval".into(), p_payload).await;
                    if ans.get("approved").and_then(Value::as_bool) == Some(true) {
                        plan_approved = true;
                        json!({"status": "approved", "message": "用户已批准实施计划，请立即按步骤执行并验证。"})
                    } else {
                        json!({"status": "revision_requested", "message": format!("用户要求调整计划：{}", ans.get("note").and_then(Value::as_str).unwrap_or(""))})
                    }
                } else {
                    json!({"status": "presented"})
                }
            } else if params.command_mode == "plan" && !plan_approved && cat != "read" {
                approved = false;
                json!({"error": true, "code": "PLAN_MODE_READ_ONLY", "message": format!("当前处于 `/plan` 只读规划模式，批准前禁止执行 `{fn_name}`。")})
            } else if PREVIEW_TOOLS.contains(&fn_name.as_str()) {
                match preview::validate_command(&fn_name, &fn_args) {
                    Err(e) => json!({"error": true, "message": e.message}),
                    Ok(()) => {
                        let pt = preview_turn
                            .get_or_insert_with(|| {
                                PreviewTurn::register(
                                    &project.project_id,
                                    &params.session_id,
                                    &project.document_id,
                                    &params.job_id,
                                )
                            })
                            .clone();
                        let mut granted = pt.is_granted();
                        if !granted {
                            let (req, rx) = global_approval_broker().create_request(
                                &project.project_id,
                                &params.session_id,
                                &fn_name,
                                &format!("允许本轮截取/检查看板预览（{}）？", cfg.model),
                                fn_args.clone(),
                                "",
                                true,
                            );
                            pt.set_expected_approval(&req.approval_id);
                            let _ = emit.send(json!({"type": "approval_required", "approval": req.to_public()}));
                            let dec = global_approval_broker()
                                .wait_for_decision(&req.approval_id, rx, 180)
                                .await;
                            let _ = emit.send(json!({"type": "approval_resolved", "approval_id": req.approval_id, "decision": dec["decision"]}));
                            granted = dec.get("decision").and_then(Value::as_str) == Some("allow_once");
                        }
                        if !granted {
                            approved = false;
                            json!({"error": true, "code": "USER_REJECTED", "message": "未获得本轮预览授权。"})
                        } else {
                            let cur = changes::cursor(&project).unwrap_or(0);
                            let (ev, rx) = pt.issue(&fn_name, &fn_args, cur);
                            let _ = emit.send(ev);
                            let am = AssetManager::new(&ws, project.clone());
                            match PreviewTurn::await_result(rx, &fn_name, &am).await {
                                Ok(v) => v,
                                Err(e) => json!({"error": true, "message": e.message}),
                            }
                        }
                    }
                }
            } else {
                // HITL Approval check
                let mut rejected_msg: Option<String> = None;
                if global_approval_broker().needs_approval(
                    &project.project_id,
                    &params.session_id,
                    &fn_name,
                    &params.permission_mode,
                ) {
                    let summary = format!("执行工具 `{fn_name}`");
                    let diff_prev = serde_json::to_string_pretty(&fn_args)
                        .unwrap_or_default()
                        .chars()
                        .take(1500)
                        .collect::<String>();
                    let (req, rx) = global_approval_broker().create_request(
                        &project.project_id,
                        &params.session_id,
                        &fn_name,
                        &summary,
                        fn_args.clone(),
                        &diff_prev,
                        false,
                    );
                    let _ = emit.send(json!({"type": "approval_required", "approval": req.to_public()}));
                    let dec = global_approval_broker()
                        .wait_for_decision(&req.approval_id, rx, 180)
                        .await;
                    let decision_str = dec.get("decision").and_then(Value::as_str).unwrap_or("reject");
                    let _ = emit.send(json!({"type": "approval_resolved", "approval_id": req.approval_id, "decision": decision_str}));
                    if !matches!(decision_str, "allow_once" | "allow_category_session") {
                        approved = false;
                        rejected_msg = Some(
                            dec.get("feedback")
                                .and_then(Value::as_str)
                                .unwrap_or("用户拒绝执行此操作。")
                                .to_string(),
                        );
                    }
                }
                if let Some(rej) = rejected_msg {
                    json!({"error": true, "code": "USER_REJECTED", "message": format!("用户拒绝了 `{fn_name}` 的执行：{rej}")})
                } else if fn_name == "terminal_run" {
                    let cmd_str = fn_args.get("command").and_then(Value::as_str).unwrap_or("");
                    run_terminal_command(&project.root, cmd_str).await
                } else if let Some(rest) = fn_name.strip_prefix("mcp__") {
                    if let Some((srv, tname)) = rest.split_once("__") {
                        call_external_mcp_tool(srv, tname, &fn_args).await
                    } else {
                        json!({"error": true, "message": "无效 MCP 工具名"})
                    }
                } else {
                    let ws_c = ws.clone();
                    let proj_c = project.clone();
                    let fn_c = fn_name.clone();
                    let args_c = fn_args.clone();
                    let tid = params.job_id.clone();
                    tokio::task::spawn_blocking(move || {
                        dispatch_tool_sync(&ws_c, &proj_c, &fn_c, &args_c, Some(&tid))
                    })
                    .await
                    .unwrap_or_else(|e| json!({"error": true, "message": e.to_string()}))
                }
            };

            if matches!(
                fn_name.as_str(),
                "document_open" | "dashboard_draft" | "data_ingest" | "view_upsert" | "source_materialize"
            ) {
                if let Some(did) = result.get("document_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    if project.document_id != did {
                        if let Ok(next_doc) = documents::document(&project, did) {
                            project = next_doc;
                            system_prompt = build_system_prompt(&ws, Some(&project), &params.mode, &params.command_mode)
                                + &turn_instructions;
                            if !is_anthropic && !messages.is_empty() {
                                messages[0] = json!({"role": "system", "content": system_prompt});
                            }
                        }
                        let _ = emit.send(json!({"type": "document_created", "document_id": did}));
                    }
                }
            }

            let is_err = result.get("error").and_then(Value::as_bool) == Some(true)
                || result.get("status").and_then(Value::as_str) == Some("error");
            consecutive_errors = if is_err && approved { consecutive_errors + 1 } else { 0 };
            tool_trace.push(json!({
                "tool": fn_name,
                "args": fn_args,
                "error": is_err,
                "result_preview": result.to_string().chars().take(300).collect::<String>(),
            }));
            let _ = emit.send(json!({
                "type": "tool_result",
                "tool": fn_name,
                "category": cat,
                "ok": !is_err,
                "preview": result.get("message").or_else(|| result.get("status")).unwrap_or(&result).to_string().chars().take(260).collect::<String>(),
                "images": result.get("images").cloned().unwrap_or_else(|| json!([])),
                "tables": result.get("tables").cloned().unwrap_or_else(|| json!([])),
            }));

            if !is_err {
                let targets = canvas_targets_for_tool(&fn_name);
                if !targets.is_empty() {
                    emit_event(
                        &ws,
                        "canvas_refresh",
                        json!({"project_id": project.project_id, "targets": targets, "tool": fn_name}),
                    );
                    let _ = emit.send(json!({"type": "canvas_refresh", "targets": targets, "tool": fn_name}));
                }
            }

            let serialized: String = result.to_string().chars().take(12_000).collect();
            if is_anthropic {
                anth_tool_results.push(json!({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "content": serialized,
                    "is_error": is_err,
                }));
            } else {
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": tc_id,
                    "content": serialized,
                }));
            }

            if consecutive_errors >= 3 {
                let stop_msg = format!(
                    "已触发 3 次连续工具校验/执行失败止损机制，最后报错：{}。",
                    result.get("message").and_then(Value::as_str).unwrap_or("执行失败")
                );
                let _ = emit.send(json!({"type": "assistant_delta", "delta": format!("\n\n{stop_msg}")}));
                let _ = emit.send(json!({
                    "type": "done",
                    "status": "stopped_3_strike",
                    "assistant_message": stop_msg,
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": cfg.protocol,
                    "at": utc_now_iso(),
                }));
                if let Some(pt) = preview_turn {
                    pt.close();
                }
                return;
            }
        }

        if is_anthropic {
            messages.push(json!({"role": "user", "content": anth_tool_results}));
        }
    }

    if let Some(pt) = preview_turn {
        pt.close();
    }
    let max_msg = format!("已达到本次模型交互上限（{max_turns} 轮）。已完成的操作和结果已保留。");
    let _ = emit.send(json!({"type": "assistant_delta", "delta": format!("\n\n{max_msg}")}));
    let _ = emit.send(json!({
        "type": "done",
        "status": "max_turns",
        "assistant_message": max_msg,
        "tool_calls": tool_trace,
        "at": utc_now_iso(),
    }));
}

pub async fn run_btw_question(
    ws: &Workspace,
    project: &ProjectPaths,
    question: &str,
    history: &[Value],
    llm_override: Option<&Map<String, Value>>,
    effort: &str,
) -> Value {
    let Some(cfg) = resolve_effective_llm_config(Some(ws), llm_override) else {
        return json!({
            "status": "unconfigured",
            "question": question,
            "answer": "尚未配置可用模型，请先在左下角「⚙️ 设置」中连接本地 API 或手动填写凭证。",
            "at": utc_now_iso(),
        });
    };
    let sys_prompt = format!(
        "{}\n## `/btw` Side Question Mode\nAnswer concisely and directly without mutating anything.",
        build_system_prompt(ws, Some(project), "full", "normal")
    );
    let is_anth = cfg.protocol == "anthropic";
    let mut msgs: Vec<Value> = if is_anth {
        Vec::new()
    } else {
        vec![json!({"role": "system", "content": sys_prompt})]
    };
    let tail_start = history.len().saturating_sub(8);
    for h in &history[tail_start..] {
        let role = h.get("role").and_then(Value::as_str).unwrap_or("");
        let content = h.get("content").and_then(Value::as_str).unwrap_or("");
        if matches!(role, "user" | "assistant") && !content.is_empty() {
            msgs.push(json!({"role": role, "content": content.chars().take(2000).collect::<String>()}));
        }
    }
    msgs.push(json!({"role": "user", "content": format!("[/btw 旁路快问] {question}")}));

    let base = cfg.base_url.trim_end_matches('/');
    let url = if is_anth {
        if base.ends_with("/v1") { format!("{base}/messages") } else { format!("{base}/v1/messages") }
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    };
    let mut payload = Map::new();
    payload.insert("model".into(), json!(cfg.model));
    for (k, v) in output_limit(&cfg, 1024) {
        payload.insert(k, v);
    }
    payload.insert("messages".into(), Value::Array(msgs));
    if is_anth {
        payload.insert("system".into(), json!(sys_prompt));
    }
    let eparams = effort_parameters(&cfg, effort);
    let mut req_payload = payload.clone();
    for (k, v) in &eparams {
        req_payload.insert(k.clone(), v.clone());
    }

    let client = match reqwest::Client::builder().timeout(Duration::from_secs(45)).build() {
        Ok(c) => c,
        Err(e) => return json!({"status": "error", "question": question, "answer": format!("旁路快问失败：{e}"), "isolated": true, "at": utc_now_iso()}),
    };
    let mut resp = match client.post(&url).headers(llm_auth_headers(&cfg, true)).json(&Value::Object(req_payload)).send().await {
        Ok(r) => r,
        Err(e) => return json!({"status": "error", "question": question, "answer": format!("旁路快问失败：{e}"), "isolated": true, "at": utc_now_iso()}),
    };
    if !resp.status().is_success() && !eparams.is_empty() {
        let sc = resp.status().as_u16();
        let txt = resp.text().await.unwrap_or_default();
        if effort_rejected(sc, &txt, &eparams) {
            match client.post(&url).headers(llm_auth_headers(&cfg, true)).json(&Value::Object(payload)).send().await {
                Ok(r2) => resp = r2,
                Err(e) => return json!({"status": "error", "question": question, "answer": format!("旁路快问失败：{e}"), "isolated": true, "at": utc_now_iso()}),
            }
        } else {
            return json!({"status": "error", "question": question, "answer": format!("旁路快问失败：HTTP {sc}"), "isolated": true, "at": utc_now_iso()});
        }
    }
    let data: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return json!({"status": "error", "question": question, "answer": format!("旁路快问失败：{e}"), "isolated": true, "at": utc_now_iso()}),
    };
    let answer = if is_anth {
        data.get("content")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|b| b.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default()
    } else {
        data.get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("message"))
            .and_then(|m| m.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    json!({
        "status": "ok",
        "question": question,
        "answer": if answer.trim().is_empty() { "（模型未返回内容）" } else { answer.trim() },
        "model": cfg.model,
        "protocol": cfg.protocol,
        "isolated": true,
        "at": utc_now_iso(),
    })
}

pub fn _unused_runner_refs(_: oneshot::Sender<()>, _: HashSet<String>, _: ResolvedLLMConfig, _: Uuid) {}
