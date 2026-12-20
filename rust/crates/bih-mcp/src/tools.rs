//! Complete 52-tool registry and dispatcher for BI Harness Studio MCP Server.

use bih_core::{
    emit_event, load_global_settings, request_document_preview, HarnessError, HarnessResult,
    StateManager, Workspace,
};
use bih_db::{ingest_data, list_views, upsert_view};
use bih_domains::{
    discover_relationships, reconcile_metrics, run_python_sandbox, search_workspace_memory,
    AssetManager, ContextManager, DataDocManager, DirectorySandbox, ExploreManager,
    ProjectMemoryManager, SkillManager, SourceManager,
};
use bih_page::{
    changes, documents, export::{export_with_options, ExportOptions}, external, get_block_schema, list_all_schemas, models,
    PageManager,
};
use serde_json::{json, Value};

pub const SERVER_NAME: &str = "bi-harness-studio";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const SERVER_INSTRUCTIONS: &str =
    "Open existing .bihx dashboards inside BI Harness Studio with document_open, not by unzipping, \
     hosting or opening index.html in a browser. Use project_list to select the project and document_create \
     for new dashboards. Use the returned document_id with document_read and widget_get. \
     Save only when explicitly requested.";

fn prop_str(desc: &str) -> Value {
    json!({ "type": "string", "description": desc })
}
fn prop_bool(desc: &str) -> Value {
    json!({ "type": "boolean", "description": desc })
}
fn prop_int(desc: &str) -> Value {
    json!({ "type": "integer", "description": desc })
}
fn prop_obj(desc: &str) -> Value {
    json!({ "type": "object", "description": desc })
}
fn prop_str_arr(desc: &str) -> Value {
    json!({ "type": "array", "items": { "type": "string" }, "description": desc })
}
fn prop_obj_arr(desc: &str) -> Value {
    json!({ "type": "array", "items": { "type": "object" }, "description": desc })
}

fn tool_def(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": properties,
    });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    json!({
        "name": name,
        "description": description,
        "inputSchema": schema,
    })
}

pub fn list_tools_schema() -> Vec<Value> {
    vec![
        tool_def(
            "project_list",
            "List known projects, recent folders and standalone BIHX documents for explicit selection.",
            json!({}),
            &[],
        ),
        tool_def(
            "project_init",
            "Initialize an isolated project directory in Phase 1 discovery mode.",
            json!({
                "project_id": prop_str("Unique project identifier"),
                "title": prop_str("Optional human-readable title"),
                "description": prop_str("Optional description"),
            }),
            &["project_id"],
        ),
        tool_def(
            "data_ingest",
            "Import a project-relative file into the selected document. Pass its current revision.",
            json!({
                "source": prop_str("Project-relative file path"),
                "table_name": prop_str("Target DuckDB table name"),
                "project_id": prop_str("Project identifier"),
                "sheet_name": prop_str("Optional Excel sheet name"),
                "document_id": prop_str("Target BIHX document ID"),
                "mode": prop_str("Ingest mode (replace|append)"),
                "revision": prop_str("Current document revision for optimistic lock"),
                "source_table": prop_str("Optional source table for DuckDB/SQLite files"),
                "source_schema": prop_str("Optional source schema for DuckDB files"),
            }),
            &["source", "table_name"],
        ),
        tool_def(
            "view_upsert",
            "Create/replace a document-local view with contract checks (@grain, @parent, @conserve).",
            json!({
                "view_name": prop_str("Target view name"),
                "sql_text": prop_str("View SQL text"),
                "sql_file": prop_str("Project-relative path to SQL file"),
                "strict": prop_bool("Fail on contract audit warning"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Target BIHX document ID"),
                "revision": prop_str("Current document revision"),
            }),
            &["view_name"],
        ),
        tool_def(
            "view_list",
            "List saved DuckDB views and their contract metadata.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Target BIHX document ID"),
            }),
            &[],
        ),
        tool_def(
            "audit_discover",
            "Run blind multi-table key collision (exact + dirty-key cleaned), cardinality, fan-out, orphan & interval overlap audit.",
            json!({
                "tables": prop_str_arr("Optional list of table names"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Target BIHX document ID"),
            }),
            &[],
        ),
        tool_def(
            "audit_reconcile",
            "Reconcile metrics across two tables/views and return total diff, top slices, root causes, and sample keys.",
            json!({
                "left_relation": prop_str("Left table or view name"),
                "right_relation": prop_str("Right table or view name"),
                "key": prop_str("Join key column on left relation"),
                "metric": prop_str("Metric column on left relation"),
                "right_key": prop_str("Optional join key column on right relation"),
                "right_metric": prop_str("Optional metric column on right relation"),
                "dims": prop_str_arr("Optional slice dimensions"),
                "ignore_zero_diff": prop_bool("Omit slices with zero diff"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Target BIHX document ID"),
            }),
            &["left_relation", "right_relation", "key", "metric"],
        ),
        tool_def(
            "py_run",
            "Execute an exploration script in the controlled Python sandbox (read-only main DB, rw scratch DB, stdout circuit breaker).",
            json!({
                "script_path": prop_str("Project-relative Python script path"),
                "hypothesis": prop_str("Hypothesis being tested"),
                "project_id": prop_str("Project identifier"),
            }),
            &["script_path", "hypothesis"],
        ),
        tool_def(
            "skill_list",
            "List installed domain skills metadata index.",
            json!({}),
            &[],
        ),
        tool_def(
            "skill_load",
            "Load complete SKILL.md methodology and macros for a domain skill.",
            json!({
                "skill_name": prop_str("Skill name"),
            }),
            &["skill_name"],
        ),
        tool_def(
            "skill_run",
            "Execute a deterministic domain skill audit `<skill_name>:<audit_cmd>`.",
            json!({
                "command": prop_str("Skill command in <skill_name>:<audit_cmd> format"),
                "args": prop_obj("Optional JSON arguments for the audit command"),
                "project_id": prop_str("Project identifier"),
            }),
            &["command"],
        ),
        tool_def(
            "schema_list",
            "List available themes, templates, and preset block types.",
            json!({}),
            &[],
        ),
        tool_def(
            "schema_block",
            "Read JSON Schema, global filter rules, and minimal example for a preset block type.",
            json!({
                "block_type": prop_str("Widget block type"),
            }),
            &["block_type"],
        ),
        tool_def(
            "page_inspect",
            "Inspect current page.json configuration, widgets, insights, phase, and active patch lock.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Target BIHX document ID"),
            }),
            &[],
        ),
        tool_def(
            "page_init",
            "Initialize or reset the page skeleton with a preset template and theme.",
            json!({
                "template": prop_str("Template ID"),
                "theme": prop_str("Theme ID"),
                "title": prop_str("Page title"),
                "subtitle": prop_str("Page subtitle"),
                "global_filters": prop_obj_arr("Optional global filter definitions"),
                "project_id": prop_str("Project identifier"),
            }),
            &["template", "theme"],
        ),
        tool_def(
            "document_list",
            "List open BIHX documents in a project.",
            json!({
                "project_id": prop_str("Project identifier"),
            }),
            &["project_id"],
        ),
        tool_def(
            "document_create",
            "Create a draft and request a preview in an open Studio window for this project. Use datasets only for existing legacy tables, not filenames. Pass session_id to target a chat or reveal=false to create silently. preview_requested is not display confirmation.",
            json!({
                "project_id": prop_str("Project identifier"),
                "title": prop_str("Dashboard title"),
                "datasets": prop_str_arr("Optional legacy dataset names"),
                "widgets": prop_obj_arr("Optional initial widgets"),
                "legacy": prop_bool("Allow importing legacy project tables"),
                "session_id": prop_str("Optional target Studio session ID"),
                "reveal": prop_bool("Request preview in Studio window (default true)"),
            }),
            &["project_id", "title"],
        ),
        tool_def(
            "document_model",
            "Inspect document-local schemas, SQL, dependencies, lineage and revision.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["project_id", "document_id"],
        ),
        tool_def(
            "document_open",
            "Open an existing .bihx in BI Harness Studio, not a browser. Use a project or mounted path. Request a preview in one already open window of this project. Pass session_id to target an active chat, or reveal=false to import without switching. preview_requested is not a display confirmation; if Studio is closed, open the file in BI Harness Studio.",
            json!({
                "project_id": prop_str("Project identifier"),
                "path": prop_str("Project-relative or mounted path to .bihx file"),
                "session_id": prop_str("Optional target Studio session ID"),
                "reveal": prop_bool("Request preview in Studio window (default true)"),
            }),
            &["project_id", "path"],
        ),
        tool_def(
            "widget_get",
            "Get a widget specification, its revision, subtree_revision and child revisions.",
            json!({
                "project_id": prop_str("Project identifier"),
                "widget_id": prop_str("Widget ID"),
                "document_id": prop_str("Document ID"),
            }),
            &["project_id", "widget_id"],
        ),
        tool_def(
            "widget_upsert",
            "Create or replace a widget specification.",
            json!({
                "project_id": prop_str("Project identifier"),
                "widget_id": prop_str("Widget ID"),
                "spec": prop_obj("Full widget specification"),
                "document_id": prop_str("Document ID"),
                "revision": prop_str("Current widget revision when replacing"),
            }),
            &["project_id", "widget_id", "spec"],
        ),
        tool_def(
            "widget_patch",
            "Apply a deep-merge JSON patch to an existing widget with revision check.",
            json!({
                "project_id": prop_str("Project identifier"),
                "widget_id": prop_str("Widget ID"),
                "revision": prop_str("Current widget revision"),
                "patch": prop_obj("Partial widget fields to patch"),
                "document_id": prop_str("Document ID"),
            }),
            &["project_id", "widget_id", "revision", "patch"],
        ),
        tool_def(
            "widget_tree",
            "Move, copy or delete a subtree. Use widget_get's revision and subtree_revision. Index is zero-based.",
            json!({
                "project_id": prop_str("Project identifier"),
                "action": prop_str("Tree action (move|copy|delete)"),
                "widget_id": prop_str("Target widget ID"),
                "revision": prop_str("Current widget revision"),
                "document_id": prop_str("Document ID"),
                "parent_id": prop_str("Optional new parent widget ID"),
                "index": prop_int("Optional zero-based insertion index"),
                "subtree_revision": prop_str("Subtree revision from widget_get"),
            }),
            &["project_id", "action", "widget_id", "revision"],
        ),
        tool_def(
            "document_read",
            "Read the draft and document revision required for document_save. The fixed hero_card is the dashboard heading, not a section_card. To change the page title or subtitle use its actual ID with widget_get and widget_patch.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["project_id", "document_id"],
        ),
        tool_def(
            "document_save",
            "Save the document draft to a .bihx archive file.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
                "revision": prop_str("Current document revision"),
                "path": prop_str("Optional project-relative output .bihx path"),
                "datasets": prop_str_arr("Optional subset of datasets to embed"),
            }),
            &["project_id", "document_id", "revision"],
        ),
        tool_def(
            "document_external",
            "External data: status, inspect, add, relink (one source), relink_directory, refresh or pack. Use inspect before add. Pack modes: reference, snapshot, file (includes entire file).",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
                "action": prop_str("status|inspect|add|relink|relink_directory|refresh|pack"),
                "path": prop_str("Source file or directory path"),
                "tables": prop_obj_arr("Table import specifications for add"),
                "source_ids": prop_str_arr("Target source IDs"),
                "mode": prop_str("Pack mode: reference|snapshot|file"),
                "revision": prop_str("Current document revision"),
            }),
            &["project_id", "document_id"],
        ),
        tool_def(
            "document_refresh",
            "Refresh document-local datasets and views.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
                "revision": prop_str("Current document revision"),
            }),
            &["project_id", "document_id"],
        ),
        tool_def(
            "insight_set",
            "Update markdown content in a named insight slot.",
            json!({
                "slot_id": prop_str("Insight slot ID"),
                "markdown": prop_str("Markdown text"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["slot_id", "markdown"],
        ),
        tool_def(
            "page_export",
            "Export page to standalone offline HTML (`snapshot` or `wasm` with column pruning & PII guard).",
            json!({
                "mode": prop_str("Export mode (snapshot|wasm)"),
                "with_lineage": prop_bool("Include lineage metadata"),
                "wasm_runtime": prop_str("WASM runtime packaging (inline|cdn)"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &[],
        ),
        tool_def(
            "doc_list",
            "List all structured dataset documentation contracts (`docs/*.json`) in the project.",
            json!({ "project_id": prop_str("Project identifier") }),
            &[],
        ),
        tool_def(
            "doc_inspect",
            "Inspect a dataset documentation contract by doc_id.",
            json!({
                "doc_id": prop_str("Document contract ID"),
                "project_id": prop_str("Project identifier"),
            }),
            &["doc_id"],
        ),
        tool_def(
            "doc_upsert",
            "Validate and upsert a structured 8-section dataset documentation contract (`DataDocSpec`).",
            json!({
                "spec": prop_obj("DataDoc specification payload"),
                "doc_id": prop_str("Optional document contract ID"),
                "project_id": prop_str("Project identifier"),
            }),
            &["spec"],
        ),
        tool_def(
            "doc_export",
            "Export a dataset documentation contract to a standalone 8-section interactive HTML file.",
            json!({
                "doc_id": prop_str("Document contract ID"),
                "output_path": prop_str("Optional project-relative output HTML path"),
                "project_id": prop_str("Project identifier"),
            }),
            &["doc_id"],
        ),
        tool_def(
            "doc_export_all",
            "Export all dataset documentation contracts in the project to standalone HTML files.",
            json!({
                "output_dir": prop_str("Optional project-relative output directory"),
                "project_id": prop_str("Project identifier"),
            }),
            &[],
        ),
        tool_def(
            "context_index",
            "Read read-only shared/INDEX.md summary.",
            json!({}),
            &[],
        ),
        tool_def(
            "context_propose",
            "Submit a shared knowledge proposal (`glossary|entity|relation|macro|trap|finding`) for human approval.",
            json!({
                "proposal_type": prop_str("glossary|entity|relation|macro|trap|finding"),
                "title": prop_str("Proposal title"),
                "content": prop_str("Proposal content"),
                "project_id": prop_str("Project identifier"),
            }),
            &["proposal_type", "title", "content"],
        ),
        tool_def(
            "gate_status",
            "Return current project Phase (phase_1_discovery / phase_1_gate_pending / phase_2_modeling) and decisions.",
            json!({ "project_id": prop_str("Project identifier") }),
            &[],
        ),
        tool_def(
            "gate_request",
            "Submit Phase 1 confirmation checklist to GUI and wait for analyst approval before Phase 2.",
            json!({
                "summary_markdown": prop_str("Summary markdown"),
                "proposed_decisions": prop_obj_arr("Proposed decisions"),
                "project_id": prop_str("Project identifier"),
            }),
            &["summary_markdown"],
        ),
        tool_def(
            "source_add",
            "Register an Excel/CSV/Parquet/JSON file for zero-table Explore (by reference or copied into sources/).",
            json!({
                "path": prop_str("Project-relative file path"),
                "copy": prop_bool("Copy file into sources/"),
                "description": prop_str("Description"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["path"],
        ),
        tool_def(
            "source_list",
            "List raw Explore sources, Excel sheet names, and BI materialization status.",
            json!({
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &[],
        ),
        tool_def(
            "source_preview",
            "Zero-table on-the-fly preview of any Excel sheet or CSV/Parquet/JSON file with quick column health badges.",
            json!({
                "source_id": prop_str("Source ID"),
                "sheet": prop_str("Optional Excel sheet name"),
                "limit": prop_int("Max rows"),
                "offset": prop_int("Row offset"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["source_id"],
        ),
        tool_def(
            "source_materialize",
            "BI stage: truly create/refresh physical DuckDB tables from selected sources/sheets.",
            json!({
                "specs": prop_obj_arr("Materialization specs"),
                "project_id": prop_str("Project identifier"),
                "document_id": prop_str("Document ID"),
            }),
            &["specs"],
        ),
        tool_def(
            "explore_render",
            "Render a zero-table Explore card (`table`, `chart`, `caliber_diff`, `note`, `image_ref`) directly in Studio GUI.",
            json!({
                "kind": prop_str("table|chart|caliber_diff|note|image_ref"),
                "title": prop_str("Card title"),
                "payload": prop_obj("Card payload"),
                "subtitle": prop_str("Optional subtitle"),
                "source_ref": prop_str("Optional source reference"),
                "card_id": prop_str("Optional existing card ID"),
                "project_id": prop_str("Project identifier"),
            }),
            &["kind", "title", "payload"],
        ),
        tool_def(
            "explore_list",
            "List all Explore Feed cards in the project.",
            json!({ "project_id": prop_str("Project identifier") }),
            &[],
        ),
        tool_def(
            "explore_pin",
            "Pin an Explore card (e.g. caliber_diff or finding) into Tier-2 Project Memory.",
            json!({
                "card_id": prop_str("Card ID"),
                "project_id": prop_str("Project identifier"),
            }),
            &["card_id"],
        ),
        tool_def(
            "asset_list",
            "List persistent image assets (screenshots, legacy boards, caliber docs, style refs) with local paths.",
            json!({
                "tag": prop_str("Optional tag filter"),
                "project_id": prop_str("Project identifier"),
            }),
            &[],
        ),
        tool_def(
            "asset_read_image",
            "Return an uploaded/pasted project image directly as native MCP ImageContent + metadata for visual inspection.",
            json!({
                "asset_id": prop_str("Asset ID"),
                "project_id": prop_str("Project identifier"),
            }),
            &["asset_id"],
        ),
        tool_def(
            "asset_update_notes",
            "Persist extracted baseline numbers or caliber notes from a screenshot back to asset metadata & Project Memory.",
            json!({
                "asset_id": prop_str("Asset ID"),
                "extracted_notes": prop_str("Extracted notes"),
                "caption": prop_str("Optional caption"),
                "tag": prop_str("Optional tag"),
                "pin_to_memory": prop_bool("Pin to Project Memory"),
                "project_id": prop_str("Project identifier"),
            }),
            &["asset_id", "extracted_notes"],
        ),
        tool_def(
            "memory_read",
            "Read Tier-2 Project Memory (`MEMORY.md`, structured caliber ledger `calibers.json`, and pinned notes).",
            json!({ "project_id": prop_str("Project identifier") }),
            &[],
        ),
        tool_def(
            "memory_upsert_caliber",
            "Create or update a metric entry in the structured Project Caliber Ledger (`calibers.json`) and refresh `MEMORY.md`.",
            json!({
                "metric": prop_str("Metric name"),
                "confirmed_formula": prop_str("Confirmed formula"),
                "candidates": prop_obj_arr("Candidate definitions"),
                "diff_summary": prop_str("Diff summary"),
                "status": prop_str("draft|confirmed"),
                "source_ref": prop_str("Source reference"),
                "project_id": prop_str("Project identifier"),
            }),
            &["metric"],
        ),
        tool_def(
            "memory_add_note",
            "Save a persistent Markdown note into `memory/notes/` and refresh `MEMORY.md`.",
            json!({
                "title": prop_str("Note title"),
                "content": prop_str("Markdown content"),
                "tags": prop_str_arr("Optional tags"),
                "source_ref": prop_str("Source reference"),
                "project_id": prop_str("Project identifier"),
            }),
            &["title", "content"],
        ),
        tool_def(
            "memory_search",
            "Search across Project Memories, Caliber Ledgers, Explore Cards, and Global `shared/` knowledge.",
            json!({
                "query": prop_str("Search query"),
                "project_id": prop_str("Optional project identifier"),
            }),
            &["query"],
        ),
    ]
}

fn s_req<'a>(args: &'a Value, key: &str) -> HarnessResult<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new(format!("缺少必填参数: {key}")))
}

fn s_opt<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn s_opt_nonempty<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn b_opt(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn str_vec_opt(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect()
    })
}

fn obj_vec_opt(args: &Value, key: &str) -> Option<Vec<Value>> {
    args.get(key).and_then(Value::as_array).cloned()
}

fn format_err_json(err: &HarnessError) -> String {
    serde_json::to_string_pretty(&err.to_payload()).unwrap_or_else(|_| {
        json!({"error": true, "code": err.code, "message": err.message}).to_string()
    })
}

fn format_ok_json(val: &Value) -> String {
    serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string())
}

fn text_content_result(text: String, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
}

pub fn call_tool(ws: &Workspace, name: &str, args: &Value) -> Value {
    if !load_global_settings()
        .get("mcp_server")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return text_content_result("MCP Server 已关闭".to_string(), true);
    }

    if name == "asset_read_image" {
        let res: HarnessResult<Value> = (|| {
            let asset_id = s_req(args, "asset_id")?;
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let (mime, b64, meta) = AssetManager::new(ws, p).get_asset_base64(asset_id)?;
            Ok(json!({
                "content": [
                    { "type": "text", "text": serde_json::to_string(&meta).unwrap_or_default() },
                    { "type": "image", "data": b64, "mimeType": mime },
                ],
                "isError": false,
            }))
        })();
        return match res {
            Ok(v) => v,
            Err(e) => text_content_result(format_err_json(&e), false),
        };
    }

    match dispatch_json_tool(ws, name, args) {
        Ok(val) => text_content_result(format_ok_json(&val), false),
        Err(err) => text_content_result(format_err_json(&err), false),
    }
}

fn dispatch_json_tool(ws: &Workspace, name: &str, args: &Value) -> HarnessResult<Value> {
    match name {
        "project_list" => Ok(json!({ "projects": ws.discover_projects() })),

        "project_init" => {
            let pid = s_req(args, "project_id")?;
            let p = ws.init_project(pid, s_opt(args, "title"), s_opt(args, "description").unwrap_or(""))?;
            Ok(json!({
                "status": "ok",
                "project_id": p.project_id,
                "root": p.root.to_string_lossy(),
            }))
        }

        "data_ingest" => {
            let source = s_req(args, "source")?;
            let table_name = s_req(args, "table_name")?;
            let pid = s_opt_nonempty(args, "project_id");
            let did = s_opt(args, "document_id").unwrap_or("");
            let p = models::scope(ws, pid, did)?;
            let src = DirectorySandbox::new(ws, p.clone()).resolve_safe_path(source, false)?;
            if !p.document_id.is_empty() {
                models::ingest(
                    ws,
                    &p,
                    &src.to_string_lossy(),
                    table_name,
                    s_opt(args, "sheet_name"),
                    s_opt(args, "mode").unwrap_or("replace"),
                    s_opt(args, "revision"),
                    None,
                    s_opt(args, "source_table"),
                    s_opt(args, "source_schema"),
                )
            } else {
                ingest_data(&p, &src, table_name, s_opt(args, "sheet_name"))
            }
        }

        "view_upsert" => {
            let view_name = s_req(args, "view_name")?;
            let pid = s_opt_nonempty(args, "project_id");
            let did = s_opt(args, "document_id").unwrap_or("");
            let strict = b_opt(args, "strict", false);
            let p = models::scope(ws, pid, did)?;
            let sql_file_path = match s_opt_nonempty(args, "sql_file") {
                Some(rel) => Some(DirectorySandbox::new(ws, p.clone()).resolve_safe_path(rel, false)?),
                None => None,
            };
            if !p.document_id.is_empty() {
                let sql_owned = if let Some(ref f) = sql_file_path {
                    std::fs::read_to_string(f)?
                } else {
                    s_opt(args, "sql_text")
                        .ok_or_else(|| HarnessError::new("缺少 sql_text 或 sql_file"))?
                        .to_string()
                };
                models::upsert(ws, &p, view_name, &sql_owned, strict, s_opt(args, "revision"))
            } else {
                upsert_view(
                    ws,
                    &p,
                    view_name,
                    s_opt(args, "sql_text"),
                    sql_file_path.as_deref(),
                    strict,
                )
            }
        }

        "view_list" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            Ok(json!({ "views": list_views(&p)? }))
        }

        "audit_discover" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            let tables = str_vec_opt(args, "tables");
            discover_relationships(ws, &p, tables.as_deref())
        }

        "audit_reconcile" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            let dims = str_vec_opt(args, "dims");
            reconcile_metrics(
                ws,
                &p,
                s_req(args, "left_relation")?,
                s_req(args, "right_relation")?,
                s_req(args, "key")?,
                s_req(args, "metric")?,
                s_opt(args, "right_key"),
                s_opt(args, "right_metric"),
                dims.as_deref(),
                b_opt(args, "ignore_zero_diff", false),
            )
        }

        "py_run" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let safe_script = DirectorySandbox::new(ws, p.clone())
                .resolve_safe_path(s_req(args, "script_path")?, false)?;
            run_python_sandbox(ws, &p, &safe_script, s_req(args, "hypothesis")?)
        }

        "skill_list" => Ok(json!({ "skills": SkillManager::new(ws, None).list_skills() })),

        "skill_load" => SkillManager::new(ws, None).load_skill(s_req(args, "skill_name")?),

        "skill_run" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            SkillManager::new(ws, Some(&p)).run_skill_audit(
                &p,
                s_req(args, "command")?,
                args.get("args"),
            )
        }

        "schema_list" => Ok(list_all_schemas()),

        "schema_block" => get_block_schema(s_req(args, "block_type")?),

        "page_inspect" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            PageManager::new(ws, p).inspect_page()
        }

        "page_init" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            PageManager::new(ws, p).init_page(
                s_req(args, "template")?,
                s_req(args, "theme")?,
                s_opt(args, "title"),
                s_opt(args, "subtitle"),
                None,
                None,
                None,
                None,
                obj_vec_opt(args, "global_filters"),
            )
        }

        "document_list" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            Ok(Value::Array(documents::listing(&p)?))
        }

        "document_create" => {
            let pid = s_req(args, "project_id")?;
            let title = s_req(args, "title")?;
            let p = ws.get_project(pid)?;
            let datasets = str_vec_opt(args, "datasets").unwrap_or_default();
            let widgets = obj_vec_opt(args, "widgets");
            let legacy = b_opt(args, "legacy", false);
            let session_id = s_opt_nonempty(args, "session_id");
            let reveal = b_opt(args, "reveal", true);
            let mut board = documents::create_draft(
                ws,
                &p,
                Some(title),
                &datasets,
                widgets.as_deref(),
                legacy,
            )?;
            let did = board
                .get("document_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let preview_requested =
                reveal && request_document_preview(ws, &p.project_id, &did, session_id);
            if let Some(obj) = board.as_object_mut() {
                obj.insert("preview_requested".into(), json!(preview_requested));
            }
            Ok(board)
        }

        "document_model" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let d = documents::document(&p, s_req(args, "document_id")?)?;
            models::describe(&d)
        }

        "document_open" => {
            let pid = s_req(args, "project_id")?;
            let path = s_req(args, "path")?;
            let p = ws.get_project(pid)?;
            let safe = DirectorySandbox::new(ws, p.clone()).resolve_safe_path(path, false)?;
            let session_id = s_opt_nonempty(args, "session_id");
            let reveal = b_opt(args, "reveal", true);
            let mut board = documents::open_file(ws, &safe, Some(&p))?;
            let did = board
                .get("document_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let preview_requested =
                reveal && request_document_preview(ws, &p.project_id, &did, session_id);
            if let Some(obj) = board.as_object_mut() {
                obj.insert("preview_requested".into(), json!(preview_requested));
            }
            Ok(board)
        }

        "widget_get" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let did = s_opt(args, "document_id").unwrap_or("");
            let target = if did.is_empty() {
                p
            } else {
                documents::document(&p, did)?
            };
            let pm = PageManager::new(ws, target);
            changes::get_widget(&pm, s_req(args, "widget_id")?)
        }

        "widget_upsert" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let did = s_opt(args, "document_id").unwrap_or("");
            let target = if did.is_empty() {
                p
            } else {
                documents::document(&p, did)?
            };
            let mut pm = PageManager::new(ws, target);
            let wid = s_req(args, "widget_id")?;
            let spec = args
                .get("spec")
                .ok_or_else(|| HarnessError::new("缺少必填参数: spec"))?;
            let revision = s_opt_nonempty(args, "revision");
            changes::edit(&mut pm, wid, spec, revision, revision.is_none(), None, true)
        }

        "widget_patch" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let did = s_opt(args, "document_id").unwrap_or("");
            let target = if did.is_empty() {
                p
            } else {
                documents::document(&p, did)?
            };
            let mut pm = PageManager::new(ws, target);
            let wid = s_req(args, "widget_id")?;
            let revision = s_req(args, "revision")?;
            let patch = args
                .get("patch")
                .ok_or_else(|| HarnessError::new("缺少必填参数: patch"))?;
            changes::edit(&mut pm, wid, patch, Some(revision), false, None, false)
        }

        "widget_tree" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let did = s_opt(args, "document_id").unwrap_or("");
            let target = if did.is_empty() {
                p
            } else {
                documents::document(&p, did)?
            };
            let mut pm = PageManager::new(ws, target);
            let action = s_req(args, "action")?;
            let wid = s_req(args, "widget_id")?;
            let revision = s_req(args, "revision")?;
            let parent_id = s_opt(args, "parent_id");
            let index = args
                .get("index")
                .and_then(Value::as_u64)
                .map(|u| u as usize);
            let subtree_revision = s_opt_nonempty(args, "subtree_revision");
            changes::tree_edit(&mut pm, action, wid, revision, parent_id, index, subtree_revision)
        }

        "document_read" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let d = documents::document(&p, s_req(args, "document_id")?)?;
            let pm = PageManager::new(ws, d.clone());
            let _ = changes::open_changes_db(&d, true)?;
            let mut out = pm.inspect_page()?;
            let info = documents::info(&d)?;
            if let (Some(dst), Some(src)) = (out.as_object_mut(), info.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            Ok(out)
        }

        "document_save" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let d = documents::document(&p, s_req(args, "document_id")?)?;
            let revision = s_req(args, "revision")?;
            let safe_path = match s_opt(args, "path") {
                Some(raw) => Some(DirectorySandbox::new(ws, d.clone()).resolve_safe_path(raw, false)?),
                None => None,
            };
            let datasets = str_vec_opt(args, "datasets");
            documents::save_with_datasets(
                ws,
                &d,
                safe_path.as_deref(),
                Some(revision),
                datasets.as_deref(),
            )
        }

        "document_external" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let d = documents::document(&p, s_req(args, "document_id")?)?;
            let action = s_opt(args, "action").unwrap_or("status");
            let source_ids = str_vec_opt(args, "source_ids");
            let revision = s_opt_nonempty(args, "revision");
            let mut status = match action {
                "status" => external::status(ws, &d)?,
                "pack" => external::pack(
                    ws,
                    &d,
                    s_opt(args, "mode").unwrap_or("reference"),
                    source_ids.as_deref(),
                    revision,
                )?,
                "refresh" => external::refresh(ws, &d, source_ids.as_deref(), revision)?,
                _ => {
                    let allow_root = action == "relink_directory";
                    let safe = DirectorySandbox::new(ws, d.clone())
                        .resolve_safe_path(s_opt(args, "path").unwrap_or(""), allow_root)?;
                    let safe_str = safe.to_string_lossy().to_string();
                    match action {
                        "inspect" => external::inspect_source(ws, &d, &safe_str)?,
                        "add" => {
                            let tables = obj_vec_opt(args, "tables").unwrap_or_default();
                            external::add(ws, &d, &safe_str, &tables, revision)?
                        }
                        "relink_directory" => {
                            external::relink(ws, &d, None, None, Some(&safe_str), revision)?
                        }
                        "relink" => {
                            let ids = source_ids.unwrap_or_default();
                            if ids.len() != 1 {
                                return Err(HarnessError::new(
                                    "未知操作，单文件重连请指定一个 source_id",
                                ));
                            }
                            external::relink(
                                ws,
                                &d,
                                Some(&ids[0]),
                                Some(&safe_str),
                                None,
                                revision,
                            )?
                        }
                        _ => {
                            return Err(HarnessError::new(
                                "未知操作，单文件重连请指定一个 source_id",
                            ));
                        }
                    }
                }
            };
            if let Some(arr) = status.get_mut("sources").and_then(Value::as_array_mut) {
                for item in arr {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("path");
                    }
                }
            }
            Ok(status)
        }

        "document_refresh" => {
            let p = ws.get_project(s_req(args, "project_id")?)?;
            let d = documents::document(&p, s_req(args, "document_id")?)?;
            documents::refresh(ws, &d, s_opt_nonempty(args, "revision"))
        }

        "insight_set" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            PageManager::new(ws, p)
                .set_insight(s_req(args, "slot_id")?, s_req(args, "markdown")?)
        }

        "page_export" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            export_with_options(ws, &p, None, &ExportOptions {
                mode: s_opt(args, "mode").unwrap_or("snapshot").into(),
                wasm_runtime: s_opt(args, "wasm_runtime").unwrap_or("inline").into(),
                with_lineage: b_opt(args, "with_lineage", false),
                ..Default::default()
            })
        }

        "doc_list" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            Ok(json!({ "docs": DataDocManager::new(ws, p).list_docs() }))
        }

        "doc_inspect" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            DataDocManager::new(ws, p).inspect_doc(s_req(args, "doc_id")?)
        }

        "doc_upsert" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let spec = args
                .get("spec")
                .ok_or_else(|| HarnessError::new("缺少必填参数: spec"))?;
            DataDocManager::new(ws, p).upsert_doc(spec, s_opt_nonempty(args, "doc_id"))
        }

        "doc_export" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let safe_out = match s_opt_nonempty(args, "output_path") {
                Some(raw) => Some(DirectorySandbox::new(ws, p.clone()).resolve_safe_path(raw, false)?),
                None => None,
            };
            DataDocManager::new(ws, p).export_doc(s_req(args, "doc_id")?, safe_out.as_deref())
        }

        "doc_export_all" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let safe_dir = match s_opt_nonempty(args, "output_dir") {
                Some(raw) => Some(DirectorySandbox::new(ws, p.clone()).resolve_safe_path(raw, true)?),
                None => None,
            };
            DataDocManager::new(ws, p).export_all_docs(safe_dir.as_deref())
        }

        "context_index" => Ok(ContextManager::new(ws).read_index()),

        "context_propose" => ContextManager::new(ws).propose(
            s_req(args, "proposal_type")?,
            s_req(args, "title")?,
            s_req(args, "content")?,
            s_opt_nonempty(args, "project_id"),
        ),

        "gate_status" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let sm = StateManager::new(p);
            Ok(json!({
                "state": sm.load_state(),
                "decisions": sm.get_decisions(),
            }))
        }

        "gate_request" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            let pid = p.project_id.clone();
            let sm = StateManager::new(p);
            let st = sm.request_gate(
                s_req(args, "summary_markdown")?,
                None,
                obj_vec_opt(args, "proposed_decisions"),
            )?;
            emit_event(
                ws,
                "gate_changed",
                json!({ "project_id": pid, "phase": st.get("phase") }),
            );
            Ok(json!({ "status": "ok", "state": st }))
        }

        "source_add" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            let safe = DirectorySandbox::new(ws, p.clone())
                .resolve_safe_path(s_req(args, "path")?, false)?;
            SourceManager::new(ws, p).register_local_path(
                &safe,
                b_opt(args, "copy", false),
                s_opt(args, "description").unwrap_or(""),
            )
        }

        "source_list" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            Ok(json!({ "sources": SourceManager::new(ws, p).list_sources() }))
        }

        "source_preview" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(80) as usize;
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            SourceManager::new(ws, p).preview_source(
                s_req(args, "source_id")?,
                s_opt(args, "sheet"),
                limit,
                offset,
            )
        }

        "source_materialize" => {
            let p = models::scope(
                ws,
                s_opt_nonempty(args, "project_id"),
                s_opt(args, "document_id").unwrap_or(""),
            )?;
            let specs = obj_vec_opt(args, "specs").unwrap_or_default();
            SourceManager::new(ws, p).materialize_sources(&specs)
        }

        "explore_render" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            ExploreManager::new(ws, p).render_card(
                s_req(args, "kind")?,
                s_req(args, "title")?,
                args.get("payload").cloned().unwrap_or_else(|| json!({})),
                s_opt(args, "subtitle").unwrap_or(""),
                s_opt(args, "source_ref").unwrap_or(""),
                s_opt_nonempty(args, "card_id"),
            )
        }

        "explore_list" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            Ok(json!({ "cards": ExploreManager::new(ws, p).list_cards() }))
        }

        "explore_pin" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            ExploreManager::new(ws, p).pin_card_to_memory(s_req(args, "card_id")?)
        }

        "asset_list" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            Ok(json!({ "assets": AssetManager::new(ws, p).list_assets(s_opt(args, "tag")) }))
        }

        "asset_update_notes" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            AssetManager::new(ws, p).update_asset_notes(
                s_req(args, "asset_id")?,
                s_opt(args, "tag"),
                s_opt(args, "caption"),
                Some(s_req(args, "extracted_notes")?),
                b_opt(args, "pin_to_memory", false),
            )
        }

        "memory_read" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            Ok(ProjectMemoryManager::new(ws, p).read_memory())
        }

        "memory_upsert_caliber" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            ProjectMemoryManager::new(ws, p).upsert_caliber(
                s_req(args, "metric")?,
                s_opt(args, "confirmed_formula").unwrap_or(""),
                obj_vec_opt(args, "candidates"),
                s_opt(args, "diff_summary").unwrap_or(""),
                s_opt(args, "status").unwrap_or("draft"),
                s_opt(args, "source_ref").unwrap_or(""),
                None,
            )
        }

        "memory_add_note" => {
            let p = ws.get_project_opt(s_opt_nonempty(args, "project_id"))?;
            ProjectMemoryManager::new(ws, p).add_note(
                s_req(args, "title")?,
                s_req(args, "content")?,
                str_vec_opt(args, "tags"),
                s_opt(args, "source_ref").unwrap_or(""),
            )
        }

        "memory_search" => Ok(search_workspace_memory(
            ws,
            s_req(args, "query")?,
            s_opt_nonempty(args, "project_id"),
        )),

        other => Err(HarnessError::not_found(format!("未知 MCP 工具: {other}"))),
    }
}
