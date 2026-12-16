//! Native Tokio stdio JSON-RPC 2.0 MCP client for discovering and calling external MCP servers.
//! Mirrors `bi_harness.agent.mcp_client` with 100% `packaging/smoke.py:81-104` parity.

use bih_core::env::sanitized_subprocess_env;
use bih_core::{load_global_settings, load_mcp_servers, HarnessError, HarnessResult};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

fn tool_cache() -> &'static Mutex<HashMap<String, Vec<Value>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<Value>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn get_cached_mcp_tools(changed: bool) -> Map<String, Value> {
    let settings = load_global_settings();
    let client_enabled = settings
        .get("mcp_client")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let servers = load_mcp_servers(false);
    let mut cache = tool_cache().lock().unwrap();
    if !client_enabled {
        if changed {
            cache.clear();
        }
        return Map::new();
    }
    if changed {
        cache.retain(|srv, _| {
            servers
                .get(srv)
                .and_then(|c| c.get("enabled"))
                .and_then(Value::as_bool)
                == Some(true)
        });
    }
    let mut out = Map::new();
    for (srv, tools) in cache.iter() {
        let enabled = servers
            .get(srv)
            .and_then(|c| c.get("enabled"))
            .and_then(Value::as_bool)
            == Some(true);
        if enabled {
            out.insert(srv.clone(), Value::Array(tools.clone()));
        }
    }
    out
}

async fn run_stdio_rpc(
    command: &str,
    args: &[String],
    extra_env: &HashMap<String, String>,
    method: &str,
    params: Value,
) -> HarnessResult<Value> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .env_clear()
        .envs(sanitized_subprocess_env(Some(extra_env)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| HarnessError::new(format!("启动外部 MCP 进程失败 ({command}): {e}")))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| HarnessError::new("无法打开 MCP stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| HarnessError::new("无法打开 MCP stdout"))?;
    let mut reader = BufReader::new(stdout).lines();

    let send_msg = |msg: &Value| -> String { format!("{}\n", serde_json::to_string(msg).unwrap()) };

    // 1. initialize
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "bi-harness-studio", "version": "0.2.10"}
        }
    });
    stdin
        .write_all(send_msg(&init_req).as_bytes())
        .await
        .map_err(|e| HarnessError::new(e.to_string()))?;
    stdin.flush().await.map_err(|e| HarnessError::new(e.to_string()))?;

    async fn read_id(
        reader: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
        target_id: i64,
    ) -> HarnessResult<Value> {
        let deadline = Duration::from_secs(30);
        tokio::time::timeout(deadline, async {
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                    if v.get("id").and_then(Value::as_i64) == Some(target_id) {
                        return Ok(v);
                    }
                }
            }
            Err(HarnessError::new("MCP 服务端已关闭连接"))
        })
        .await
        .map_err(|_| HarnessError::new("MCP 服务端响应超时"))?
    }

    let init_resp = read_id(&mut reader, 1).await?;
    if let Some(err) = init_resp.get("error") {
        let _ = child.kill().await;
        return Err(HarnessError::new(format!("MCP initialize 失败: {err}")));
    }

    // 2. notifications/initialized
    let notif = json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    });
    stdin
        .write_all(send_msg(&notif).as_bytes())
        .await
        .map_err(|e| HarnessError::new(e.to_string()))?;

    // 3. target request
    let call_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": method,
        "params": params
    });
    stdin
        .write_all(send_msg(&call_req).as_bytes())
        .await
        .map_err(|e| HarnessError::new(e.to_string()))?;
    stdin.flush().await.map_err(|e| HarnessError::new(e.to_string()))?;

    let call_resp = read_id(&mut reader, 2).await;
    drop(stdin);
    let _ = child.kill().await;
    let _ = child.wait().await;

    let resp = call_resp?;
    if let Some(err) = resp.get("error") {
        return Err(HarnessError::new(format!(
            "MCP {method} 返回错误: {}",
            err.get("message")
                .and_then(Value::as_str)
                .unwrap_or(&err.to_string())
        )));
    }
    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

fn load_server_entry(server_name: &str) -> HarnessResult<(String, Vec<String>, HashMap<String, String>)> {
    let settings = load_global_settings();
    if settings.get("mcp_client").and_then(Value::as_bool) != Some(true) {
        return Err(HarnessError::new("外部 MCP 客户端未开启，请在设置中开启"));
    }
    let servers = load_mcp_servers(false);
    let cfg = servers
        .get(server_name)
        .and_then(Value::as_object)
        .ok_or_else(|| HarnessError::not_found(format!("未找到 MCP 服务配置: {server_name}")))?;
    if cfg.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err(HarnessError::new(format!("MCP 服务 '{server_name}' 未启用")));
    }
    let command = cfg
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args: Vec<String> = cfg
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let env_map: HashMap<String, String> = cfg
        .get("env")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();
    Ok((command, args, env_map))
}

pub async fn discover_mcp_server_tools(server_name: &str) -> Value {
    let (command, args, env_map) = match load_server_entry(server_name) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "server": server_name, "tools": [], "error": e.message}),
    };
    match run_stdio_rpc(&command, &args, &env_map, "tools/list", json!({})).await {
        Ok(res) => {
            let raw_tools = res
                .get("tools")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut normalized = Vec::new();
            for t in raw_tools {
                let name = t.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                if name.is_empty() {
                    continue;
                }
                let desc = t
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let schema = t
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                normalized.push(json!({
                    "server": server_name,
                    "name": name,
                    "full_name": format!("mcp__{server_name}__{name}"),
                    "description": desc,
                    "inputSchema": schema,
                }));
            }
            tool_cache()
                .lock()
                .unwrap()
                .insert(server_name.to_string(), normalized.clone());
            json!({
                "ok": true,
                "server": server_name,
                "count": normalized.len(),
                "tools": normalized,
            })
        }
        Err(e) => json!({"ok": false, "server": server_name, "tools": [], "error": e.message}),
    }
}

pub async fn call_external_mcp_tool(
    server_name: &str,
    tool_name: &str,
    arguments: &Value,
) -> Value {
    let (command, args, env_map) = match load_server_entry(server_name) {
        Ok(v) => v,
        Err(e) => return json!({"error": true, "message": e.message}),
    };
    match run_stdio_rpc(
        &command,
        &args,
        &env_map,
        "tools/call",
        json!({"name": tool_name, "arguments": arguments}),
    )
    .await
    {
        Ok(res) => {
            let is_err = res.get("isError").and_then(Value::as_bool).unwrap_or(false);
            let texts: Vec<String> = res
                .get("content")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("text").and_then(Value::as_str).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let combined = texts.join("\n");
            if let Ok(parsed) = serde_json::from_str::<Value>(&combined) {
                return parsed;
            }
            json!({
                "status": if is_err { "error" } else { "ok" },
                "error": is_err,
                "content": combined,
            })
        }
        Err(e) => json!({"error": true, "message": e.message}),
    }
}
