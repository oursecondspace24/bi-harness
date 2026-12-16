//! Native Rust JSON-RPC 2.0 MCP Server (stdio transport), 100% wire-compatible with
//! Python `mcp.ClientSession`, Claude Code, and OpenAI Codex.

pub mod tools;

use std::io::{self, BufRead, Write};

use bih_agent::build_system_prompt;
use bih_core::{load_global_settings, HarnessError, HarnessResult, Workspace};
use serde_json::{json, Value};

fn rpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        },
    })
}

/// Handle a single decoded JSON-RPC 2.0 request/notification.
/// Returns `None` for notifications (messages without an `id`).
pub fn handle_rpc_message(ws: &Workspace, msg: &Value) -> Option<Value> {
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let id = msg.get("id").cloned();

    // JSON-RPC notifications have no "id" and must receive no response.
    let Some(id) = id else {
        return None;
    };

    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2024-11-05");
            Some(rpc_result(
                id,
                json!({
                    "protocolVersion": client_ver,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "prompts": { "listChanged": false },
                    },
                    "serverInfo": {
                        "name": tools::SERVER_NAME,
                        "version": tools::SERVER_VERSION,
                    },
                    "instructions": tools::SERVER_INSTRUCTIONS,
                }),
            ))
        }

        "ping" => Some(rpc_result(id, json!({}))),

        "tools/list" => Some(rpc_result(id, json!({ "tools": tools::list_tools_schema() }))),

        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = tools::call_tool(ws, tool_name, &arguments);
            Some(rpc_result(id, result))
        }

        "prompts/list" => Some(rpc_result(
            id,
            json!({
                "prompts": [
                    {
                        "name": "bi_harness_system_prompt",
                        "description": "Return the BI Harness Studio Agent System Prompt with live runtime context.",
                        "arguments": [
                            {
                                "name": "project_id",
                                "description": "Optional project identifier",
                                "required": false,
                            }
                        ]
                    }
                ]
            }),
        )),

        "prompts/get" => {
            if !load_global_settings()
                .get("mcp_server")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return Some(rpc_error(id, -32603, "MCP Server 已关闭"));
            }
            let prompt_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            if prompt_name != "bi_harness_system_prompt" {
                return Some(rpc_error(
                    id,
                    -32602,
                    format!("Unknown prompt: {prompt_name}"),
                ));
            }
            let pid = params
                .get("arguments")
                .and_then(|a| a.get("project_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let proj = match pid {
                Some(p) => match ws.get_project(p) {
                    Ok(pp) => Some(pp),
                    Err(e) => return Some(rpc_error(id, -32603, e.message)),
                },
                None => None,
            };
            let text = build_system_prompt(ws, proj.as_ref(), "bi", "direct");
            Some(rpc_result(
                id,
                json!({
                    "description": "Return the BI Harness Studio Agent System Prompt with live runtime context.",
                    "messages": [
                        {
                            "role": "user",
                            "content": { "type": "text", "text": text }
                        }
                    ]
                }),
            ))
        }

        "resources/list" => Some(rpc_result(id, json!({ "resources": [] }))),
        "resources/templates/list" => Some(rpc_result(id, json!({ "resourceTemplates": [] }))),

        other => Some(rpc_error(id, -32601, format!("Method not found: {other}"))),
    }
}

/// Run the MCP JSON-RPC 2.0 server over newline-delimited stdin/stdout.
pub fn run_stdio_mcp_server(ws: Workspace) -> HarnessResult<()> {
    if !load_global_settings()
        .get("mcp_server")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Err(HarnessError::new("MCP Server 已关闭，请在设置中开启"));
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err_resp = rpc_error(Value::Null, -32700, format!("Parse error: {e}"));
                let _ = serde_json::to_writer(&mut out, &err_resp);
                let _ = writeln!(out);
                let _ = out.flush();
                continue;
            }
        };
        if let Some(resp) = handle_rpc_message(&ws, &msg) {
            serde_json::to_writer(&mut out, &resp)
                .map_err(|e| HarnessError::new(format!("MCP write error: {e}")))?;
            writeln!(out).map_err(|e| HarnessError::new(format!("MCP write error: {e}")))?;
            out.flush()
                .map_err(|e| HarnessError::new(format!("MCP flush error: {e}")))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_schema_has_all_52_tools_and_document_open_contract() {
        let list = tools::list_tools_schema();
        assert_eq!(list.len(), 52);
        let doc_open = list
            .iter()
            .find(|t| t["name"] == "document_open")
            .expect("document_open present");
        assert_eq!(doc_open["inputSchema"]["type"], "object");
        let req = doc_open["inputSchema"]["required"].as_array().unwrap();
        assert!(req.iter().any(|v| v == "project_id"));
        assert!(req.iter().any(|v| v == "path"));
        assert_eq!(doc_open["inputSchema"]["properties"]["path"]["type"], "string");
    }

    #[test]
    fn mcp_initialize_exposes_document_open_instructions() {
        let ws = Workspace::new(None);
        let resp = handle_rpc_message(
            &ws,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2024-11-05" }
            }),
        )
        .unwrap();
        assert_eq!(resp["result"]["serverInfo"]["name"], "bi-harness-studio");
        assert!(resp["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("document_open"));
    }
}
