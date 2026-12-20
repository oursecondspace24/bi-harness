//! Context window estimation and chat history compaction.
//! Mirrors `bi_harness.agent.compactor`.

use crate::llm_config::{llm_auth_headers, output_limit, ResolvedLLMConfig};
use bih_core::{load_model_context_windows, utc_now_iso, HarnessResult, ProjectPaths, Workspace};
use serde_json::{json, Value};
use std::time::Duration;

pub fn get_model_context_window(model_id: &str, model_ref: Option<&str>) -> i64 {
    if let Some(mref) = model_ref {
        if let Some(&override_tok) = load_model_context_windows().get(mref) {
            return override_tok;
        }
    }
    let m = model_id.to_ascii_lowercase();
    if m.contains("gemini-2") || m.contains("gemini-1.5") {
        1_000_000
    } else if m.contains("claude") {
        200_000
    } else if m.contains("gpt-5") || m.contains("o3") || m.contains("o4") || m.contains("gpt-4.1") {
        200_000
    } else if m.contains("gpt-4o") || m.contains("gpt-4-turbo") || m.contains("deepseek") || m.contains("qwen") {
        128_000
    } else {
        128_000
    }
}

pub fn estimate_text_tokens(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0i64;
    let mut ascii = 0i64;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            cjk += 1;
        }
    }
    ((ascii as f64 / 3.8) + (cjk as f64 * 1.4)).ceil() as i64
}

pub fn estimate_history_tokens(history: &[Value]) -> i64 {
    let mut total = 0i64;
    for msg in history {
        total += 6;
        if let Some(c) = msg.get("content").and_then(Value::as_str) {
            total += estimate_text_tokens(c);
        } else if let Some(v) = msg.get("content") {
            total += estimate_text_tokens(&v.to_string());
        }
        if let Some(tc) = msg.get("tool_calls").and_then(Value::as_array) {
            for t in tc {
                total += estimate_text_tokens(&t.to_string()) / 2;
            }
        }
    }
    total
}

pub fn estimate_context_usage(
    system_prompt: &str,
    history: &[Value],
    model_id: &str,
    model_ref: Option<&str>,
    auto_compact_threshold: i64,
) -> Value {
    let max_tokens = get_model_context_window(model_id, model_ref).max(4096);
    let system_tokens = estimate_text_tokens(system_prompt);
    let history_tokens = estimate_history_tokens(history);
    let tool_overhead = 2800i64;
    let used_tokens = system_tokens + history_tokens + tool_overhead;
    let usage_pct = ((used_tokens as f64 / max_tokens as f64) * 1000.0).round() / 10.0;
    let should_auto_compact = usage_pct >= auto_compact_threshold as f64;
    json!({
        "model": model_id,
        "max_tokens": max_tokens,
        "system_tokens": system_tokens,
        "history_tokens": history_tokens,
        "used_tokens": used_tokens,
        "usage_pct": usage_pct.min(100.0),
        "auto_compact_threshold": auto_compact_threshold,
        "should_auto_compact": should_auto_compact,
    })
}

fn deterministic_summary(archived: &[Value], focus_note: &str) -> String {
    let mut lines = vec![
        "## 会话摘要（已自动压缩历史上下文）".to_string(),
        if focus_note.is_empty() {
            "保留关键分析口径、数据结论与未完成事项。".to_string()
        } else {
            format!("压缩焦点：{focus_note}")
        },
        String::new(),
    ];
    for (i, msg) in archived.iter().enumerate() {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("assistant");
        let content = msg.get("content").and_then(Value::as_str).unwrap_or("");
        let snippet: String = content.chars().take(260).collect();
        if !snippet.trim().is_empty() {
            lines.push(format!("{}. [{}] {}", i + 1, role, snippet.replace('\n', " ")));
        }
    }
    lines.join("\n")
}

#[allow(clippy::too_many_arguments)]
pub async fn compact_chat_history(
    _ws: &Workspace,
    project: &ProjectPaths,
    history: &[Value],
    llm_cfg: Option<&ResolvedLLMConfig>,
    focus_note: &str,
    keep_recent: usize,
    system_prompt: &str,
    persist: bool,
    allow_appended: bool,
    session_id: &str,
    model_ref: Option<&str>,
) -> HarnessResult<Value> {
    if history.len() <= keep_recent {
        return Ok(json!({
            "status": "skipped",
            "message": "当前对话轮数较少，无需压缩。",
            "archived_count": 0,
            "compacted_history": history,
        }));
    }
    let split = history.len().saturating_sub(keep_recent);
    let archived = &history[..split];
    let recent = &history[split..];
    let before_tokens = estimate_text_tokens(system_prompt) + estimate_history_tokens(history);

    let mut summary = deterministic_summary(archived, focus_note);
    if let Some(cfg) = llm_cfg {
        let prompt = format!(
            "请将以下数据分析对话历史压缩为简洁、结构化的中文工作记忆摘要（保留项目目标、确认口径、表/视图名、已完成改动与待办）。{}\n\n{}",
            if focus_note.is_empty() { String::new() } else { format!("重点保留：{focus_note}") },
            summary.chars().take(12_000).collect::<String>()
        );
        let base = cfg.base_url.trim_end_matches('/');
        let is_anth = cfg.protocol == "anthropic";
        let url = if is_anth {
            if base.ends_with("/v1") { format!("{base}/messages") } else { format!("{base}/v1/messages") }
        } else if base.ends_with("/v1") {
            format!("{base}/chat/completions")
        } else {
            format!("{base}/v1/chat/completions")
        };
        let mut body = serde_json::Map::new();
        body.insert("model".into(), json!(cfg.model));
        for (k, v) in output_limit(cfg, 1024) {
            body.insert(k, v);
        }
        body.insert("messages".into(), json!([{"role": "user", "content": prompt}]));
        if let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
        {
            if let Ok(resp) = client
                .post(&url)
                .headers(llm_auth_headers(cfg, true))
                .json(&Value::Object(body))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        let text = if is_anth {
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
                        if !text.trim().is_empty() {
                            summary = text.trim().to_string();
                        }
                    }
                }
            }
        }
    }

    let summary_msg = json!({
        "role": "assistant",
        "kind": "compacted_summary",
        "content": summary,
        "archived_count": archived.len(),
        "at": utc_now_iso(),
    });
    let mut compacted = vec![summary_msg.clone()];
    compacted.extend(recent.iter().cloned());

    if persist {
        crate::sessions::Journal::new(project.clone(), session_id)
            .checkpoint(summary_msg, archived.len(), history, allow_appended)?;
    }

    let after_tokens = estimate_text_tokens(system_prompt) + estimate_history_tokens(&compacted);
    let saved_pct = if before_tokens > 0 {
        (((before_tokens - after_tokens).max(0) as f64 / before_tokens as f64) * 1000.0).round()
            / 10.0
    } else {
        0.0
    };
    let model_id = llm_cfg.map(|c| c.model.as_str()).unwrap_or("");
    let usage = estimate_context_usage(system_prompt, &compacted, model_id, model_ref, 75);

    Ok(json!({
        "status": "ok",
        "archived_count": archived.len(),
        "before_tokens": before_tokens,
        "after_tokens": after_tokens,
        "saved_pct": saved_pct,
        "summary": summary,
        "compacted_history": compacted,
        "usage": usage,
    }))
}
