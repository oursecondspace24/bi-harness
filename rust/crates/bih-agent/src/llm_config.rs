//! Built-in LLM provider configuration, model catalog, reasoning efforts (`low/medium/high/xhigh`),
//! remote `/v1/models` discovery, connection test, and streaming TTFT/TPS benchmark.
//! Mirrors `bi_harness.agent.llm_config`.

use crate::compactor::get_model_context_window;
use bih_core::{
    get_bih_home, load_model_context_windows, replace_json, utc_now_iso, HarnessError,
    HarnessResult, Workspace,
};
use futures_util::StreamExt;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const LOCAL_LLM_CONFIG_FILE: &str = ".bih_llm.json";
pub const EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

fn registry_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn hex32_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-f0-9]{32}$").unwrap())
}

fn model_slug_tag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[\d+[kKmM]\]$").unwrap())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLLMConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    pub protocol: String,
    pub source: String,
}

fn provider_file() -> PathBuf {
    get_bih_home().join("providers.json")
}

fn read_json_obj(path: &PathBuf) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

pub fn providers() -> Map<String, Value> {
    read_json_obj(&provider_file())
}

pub fn model_ref(ref_str: &str) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some((pid, model)) = ref_str.split_once("::") {
        m.insert("provider_id".into(), json!(pid));
        m.insert("model".into(), json!(model));
    } else if !ref_str.is_empty() {
        m.insert("model".into(), json!(ref_str));
    }
    m
}

pub fn context_window_ref(cfg: Option<&ResolvedLLMConfig>) -> Option<String> {
    let c = cfg?;
    if c.source == "override" || c.model.is_empty() {
        return None;
    }
    let pid = if c.source == "env" {
        "default"
    } else {
        c.source.as_str()
    };
    if pid.is_empty() {
        None
    } else {
        Some(format!("{pid}::{}", c.model))
    }
}

fn mask_secret(secret: &str) -> String {
    if secret.is_empty() {
        String::new()
    } else if secret.len() <= 8 {
        "*".repeat(secret.len())
    } else {
        "••••••••".to_string()
    }
}

fn clean_model_slug(raw: &str) -> String {
    model_slug_tag_re()
        .replace(raw.trim(), "")
        .trim()
        .to_string()
}

fn is_local_base_url(raw: &str) -> bool {
    let s = raw.trim();
    if !(s.starts_with("http://") || s.starts_with("https://")) {
        return false;
    }
    let without_scheme = s
        .strip_prefix("http://")
        .or_else(|| s.strip_prefix("https://"))
        .unwrap_or("");
    let host_port = without_scheme.split('/').next().unwrap_or("");
    let host = if host_port.starts_with('[') {
        host_port
            .trim_start_matches('[')
            .split(']')
            .next()
            .unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    }
    .to_ascii_lowercase();
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1") || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
            IpAddr::V6(v6) => v6.is_loopback(),
        };
    }
    false
}

pub fn load_saved_llm_settings(ws: Option<&Workspace>) -> Map<String, Value> {
    let Some(w) = ws else {
        return Map::new();
    };
    read_json_obj(&w.data_dir.join(LOCAL_LLM_CONFIG_FILE))
}

fn manual_selection(saved: &Map<String, Value>) -> (String, String) {
    let active = saved
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("manual")
        == "manual";
    let model = saved
        .get("manual_model")
        .or_else(|| if active { saved.get("model") } else { None })
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let proto_raw = saved
        .get("manual_protocol")
        .or_else(|| if active { saved.get("protocol") } else { None })
        .and_then(Value::as_str)
        .unwrap_or("openai");
    let protocol = if matches!(proto_raw, "openai" | "anthropic") {
        proto_raw.to_string()
    } else {
        "openai".to_string()
    };
    (model, protocol)
}

fn is_manual_configured(saved: &Map<String, Value>) -> bool {
    let has_key = saved
        .get("api_key")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if has_key {
        return true;
    }
    let base = saved.get("base_url").and_then(Value::as_str).unwrap_or("");
    let model = saved.get("model").and_then(Value::as_str).unwrap_or("");
    is_local_base_url(base) && !model.is_empty()
}

pub fn llm_auth_headers(cfg: &ResolvedLLMConfig, content_type: bool) -> HeaderMap {
    let mut h = HeaderMap::new();
    if content_type {
        h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }
    if !cfg.api_key.is_empty() {
        if let Ok(v) = HeaderValue::from_str(&format!("Bearer {}", cfg.api_key)) {
            h.insert(AUTHORIZATION, v);
        }
    }
    if cfg.protocol == "anthropic" {
        h.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );
        if !cfg.api_key.is_empty() {
            if let Ok(v) = HeaderValue::from_str(&cfg.api_key) {
                h.insert(HeaderName::from_static("x-api-key"), v);
            }
        }
    }
    h
}

pub fn output_limit(cfg: &ResolvedLLMConfig, tokens: i64) -> Vec<(String, Value)> {
    let low = cfg.model.to_ascii_lowercase();
    let use_completion = cfg.protocol == "openai"
        && (low.starts_with("o1")
            || low.starts_with("o3")
            || low.starts_with("o4")
            || low.starts_with("gpt-5"));
    if use_completion {
        vec![("max_completion_tokens".into(), json!(tokens))]
    } else {
        vec![("max_tokens".into(), json!(tokens))]
    }
}

pub fn supports_images(cfg: &ResolvedLLMConfig) -> Option<bool> {
    let pid = if cfg.source == "env" {
        "default"
    } else {
        cfg.source.as_str()
    };
    let path = provider_file().with_file_name("model_vision.json");
    let map = read_json_obj(&path);
    map.get(pid)
        .and_then(|m| m.get(&cfg.model))
        .and_then(Value::as_bool)
}

pub fn resolve_effective_llm_config(
    ws: Option<&Workspace>,
    override_map: Option<&Map<String, Value>>,
) -> Option<ResolvedLLMConfig> {
    let empty = Map::new();
    let ov = override_map.unwrap_or(&empty);
    let saved = load_saved_llm_settings(ws);
    let (manual_model, manual_protocol) = manual_selection(&saved);

    let has_explicit = ["provider_id", "mode", "base_url", "api_key", "protocol"]
        .iter()
        .any(|k| ov.get(*k).and_then(Value::as_str).is_some_and(|s| !s.is_empty()));

    let mut pid = ov
        .get("provider_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if !has_explicit {
        if let Some(pref) = saved.get("preferred_provider").and_then(Value::as_str) {
            if pref != "manual" && providers().contains_key(pref) {
                pid = Some(pref.to_string());
            }
        }
    }

    let mut eff_ov = ov.clone();
    if let Some(ref p_id) = pid {
        if p_id == "claude" || p_id == "manual" {
            if !is_manual_configured(&saved) {
                return None;
            }
            eff_ov.insert("mode".into(), json!("manual"));
            if eff_ov
                .get("model")
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
            {
                eff_ov.insert("model".into(), json!(manual_model));
            }
        } else if p_id != "default" {
            let all = providers();
            let prov = all.get(p_id)?.as_object()?;
            let model = eff_ov
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| prov.get("model").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            return Some(ResolvedLLMConfig {
                api_key: prov
                    .get("api_key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                base_url: prov
                    .get("base_url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim_end_matches('/')
                    .to_string(),
                model,
                protocol: prov
                    .get("protocol")
                    .and_then(Value::as_str)
                    .unwrap_or("openai")
                    .to_string(),
                source: p_id.clone(),
            });
        }
    }

    let mut mode = eff_ov
        .get("mode")
        .and_then(Value::as_str)
        .or_else(|| saved.get("mode").and_then(Value::as_str))
        .unwrap_or("manual")
        .trim()
        .to_string();
    if pid.as_deref() == Some("default") {
        mode = "env".to_string();
    }

    let saved_url = saved
        .get("base_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/');
    let saved_key = saved
        .get("api_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let ov_url = eff_ov
        .get("base_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/');
    let ov_key = eff_ov
        .get("api_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();

    // 1. Explicit caller override
    if !ov_url.is_empty() {
        let proto_raw = eff_ov
            .get("protocol")
            .and_then(Value::as_str)
            .unwrap_or(&manual_protocol);
        let protocol = if matches!(proto_raw, "anthropic" | "openai") {
            proto_raw.to_string()
        } else {
            "openai".to_string()
        };
        let eff_key = if eff_ov.get("clear_api_key").and_then(Value::as_bool) == Some(true) {
            String::new()
        } else if !ov_key.is_empty() {
            ov_key.to_string()
        } else if !saved_url.is_empty() && ov_url == saved_url {
            saved_key.to_string()
        } else {
            String::new()
        };
        let model = eff_ov
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(if manual_model.is_empty() {
                "gpt-4o-mini"
            } else {
                manual_model.as_str()
            })
            .trim()
            .to_string();
        return Some(ResolvedLLMConfig {
            api_key: eff_key,
            base_url: ov_url.to_string(),
            model,
            protocol,
            source: "override".into(),
        });
    }

    // 2. Persisted .bih_llm.json
    if mode != "env" && (!ov_key.is_empty() || is_manual_configured(&saved)) {
        let proto_raw = eff_ov
            .get("protocol")
            .and_then(Value::as_str)
            .unwrap_or(&manual_protocol);
        let protocol = if matches!(proto_raw, "anthropic" | "openai") {
            proto_raw.to_string()
        } else {
            "openai".to_string()
        };
        let base_url = if !saved_url.is_empty() {
            saved_url.to_string()
        } else if protocol == "anthropic" {
            "https://api.anthropic.com/v1".to_string()
        } else {
            "https://api.openai.com/v1".to_string()
        };
        let model = eff_ov
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(if manual_model.is_empty() {
                "gpt-4o-mini"
            } else {
                manual_model.as_str()
            })
            .trim()
            .to_string();
        return Some(ResolvedLLMConfig {
            api_key: if !ov_key.is_empty() {
                ov_key.to_string()
            } else {
                saved_key.to_string()
            },
            base_url,
            model,
            protocol,
            source: "manual".into(),
        });
    }

    if eff_ov.get("mode").and_then(Value::as_str) == Some("manual") {
        return None;
    }

    // 3. Env var fallback
    let env_key = std::env::var("BIH_LLM_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("OPENAI_API_KEY").ok().filter(|s| !s.is_empty()))
        .or_else(|| std::env::var("ANTHROPIC_API_KEY").ok().filter(|s| !s.is_empty()))
        .unwrap_or_default();
    if !env_key.is_empty() {
        let env_proto = std::env::var("BIH_LLM_PROTOCOL")
            .ok()
            .filter(|s| matches!(s.as_str(), "anthropic" | "openai"))
            .unwrap_or_else(|| {
                if std::env::var("ANTHROPIC_API_KEY").is_ok()
                    && std::env::var("OPENAI_API_KEY").is_err()
                {
                    "anthropic".into()
                } else {
                    "openai".into()
                }
            });
        let anth = env_proto == "anthropic";
        let env_url = std::env::var("BIH_LLM_BASE_URL")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                std::env::var(if anth {
                    "ANTHROPIC_BASE_URL"
                } else {
                    "OPENAI_BASE_URL"
                })
                .ok()
                .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| {
                if anth {
                    "https://api.anthropic.com/v1".into()
                } else {
                    "https://api.openai.com/v1".into()
                }
            })
            .trim_end_matches('/')
            .to_string();
        let env_model = eff_ov
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| std::env::var("BIH_LLM_MODEL").ok().filter(|s| !s.is_empty()))
            .or_else(|| {
                std::env::var(if anth {
                    "ANTHROPIC_MODEL"
                } else {
                    "OPENAI_MODEL"
                })
                .ok()
                .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| {
                if anth {
                    "claude-sonnet-4-6".into()
                } else {
                    "gpt-4o-mini".into()
                }
            });
        return Some(ResolvedLLMConfig {
            api_key: env_key,
            base_url: env_url,
            model: env_model,
            protocol: env_proto,
            source: "env".into(),
        });
    }

    // 4. First named provider fallback
    if eff_ov.get("mode").is_none() && eff_ov.get("provider_id").is_none() {
        let all = providers();
        if let Some(first_pid) = all.keys().next() {
            let mut next_ov = eff_ov;
            next_ov.insert("provider_id".into(), json!(first_pid));
            return resolve_effective_llm_config(ws, Some(&next_ov));
        }
    }
    None
}

pub fn get_public_llm_status(ws: Option<&Workspace>) -> Value {
    let saved = load_saved_llm_settings(ws);
    let eff = resolve_effective_llm_config(ws, None);
    let (manual_model, manual_protocol) = manual_selection(&saved);
    let api_key = saved.get("api_key").and_then(Value::as_str).unwrap_or("");
    json!({
        "configured": eff.as_ref().is_some_and(|c| !c.model.is_empty()),
        "active_source": eff.as_ref().map(|c| c.source.as_str()),
        "mode": "manual",
        "protocol": eff.as_ref().map(|c| c.protocol.as_str()).unwrap_or_else(|| saved.get("protocol").and_then(Value::as_str).unwrap_or("anthropic")),
        "model": eff.as_ref().map(|c| c.model.as_str()).unwrap_or_else(|| saved.get("model").and_then(Value::as_str).unwrap_or("")),
        "manual": {
            "base_url": saved.get("base_url").and_then(Value::as_str).unwrap_or(""),
            "has_api_key": !api_key.is_empty(),
            "key_hint": mask_secret(api_key),
            "protocol": manual_protocol,
            "model": manual_model,
            "custom_models": saved.get("custom_models").cloned().unwrap_or_else(|| json!([])),
        }
    })
}

fn normalize_models_url(base_url: &str) -> String {
    let b = base_url.trim_end_matches('/');
    if b.ends_with("/v1") {
        format!("{b}/models")
    } else {
        format!("{b}/v1/models")
    }
}

fn cache_capabilities(pid: &str, models: &[Value]) {
    for (filename, field) in [
        ("model_names.json", "label"),
        ("model_efforts.json", "efforts"),
        ("model_vision.json", "vision"),
        ("model_capacities.json", "context_window"),
    ] {
        let path = provider_file().with_file_name(filename);
        let mut cached = read_json_obj(&path);
        let mut values = Map::new();
        for m in models {
            if let (Some(id), Some(val)) = (m.get("id").and_then(Value::as_str), m.get(field)) {
                values.insert(id.to_string(), val.clone());
            }
        }
        if !values.is_empty() {
            cached.insert(pid.to_string(), Value::Object(values));
        } else if cached.remove(pid).is_none() {
            continue;
        }
        let _ = replace_json(&path, &Value::Object(cached));
    }
}

fn cache_models(pid: &str, models: &[Value]) {
    cache_capabilities(pid, models);
    let ids: Vec<Value> = models
        .iter()
        .filter_map(|m| {
            m.as_str()
                .map(|s| json!(s))
                .or_else(|| m.get("id").cloned())
        })
        .collect();
    if providers().contains_key(pid) {
        let mut p = Map::new();
        p.insert("id".into(), json!(pid));
        p.insert("models".into(), Value::Array(ids));
        let _ = save_provider_unlocked(&p);
        return;
    }
    let path = provider_file().with_file_name("models.json");
    let mut cached = read_json_obj(&path);
    cached.insert(pid.to_string(), Value::Array(ids));
    let _ = replace_json(&path, &Value::Object(cached));
}

pub fn save_llm_settings(ws: &Workspace, payload: &Map<String, Value>) -> HarnessResult<Value> {
    let _guard = registry_lock().lock().unwrap();
    let mut existing = load_saved_llm_settings(Some(ws));
    if let Some(pref) = payload.get("preferred_provider").and_then(Value::as_str) {
        if pref != "manual" && !providers().contains_key(pref) {
            return Err(HarnessError::new("服务商不存在，请刷新后重试"));
        }
        if pref == "manual" && !is_manual_configured(&existing) {
            return Err(HarnessError::new("尚未配置自定义 API"));
        }
        existing.insert("preferred_provider".into(), json!(pref));
        replace_json(
            &ws.data_dir.join(LOCAL_LLM_CONFIG_FILE),
            &Value::Object(existing),
        )?;
        return Ok(get_public_llm_status(Some(ws)));
    }
    let (prev_model, prev_proto) = manual_selection(&existing);
    let proto_raw = payload
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or(&prev_proto);
    let protocol = if matches!(proto_raw, "anthropic" | "openai") {
        proto_raw.to_string()
    } else {
        "openai".to_string()
    };
    let model = clean_model_slug(
        payload
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(&prev_model),
    );
    let manual_base_url = payload
        .get("base_url")
        .and_then(Value::as_str)
        .or_else(|| existing.get("base_url").and_then(Value::as_str))
        .unwrap_or("")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if !manual_base_url.is_empty()
        && !(manual_base_url.starts_with("http://") || manual_base_url.starts_with("https://"))
    {
        return Err(HarnessError::new("API 地址无效"));
    }
    let manual_api_key = if let Some(k) = payload
        .get("api_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        k.to_string()
    } else if payload.get("clear_api_key").and_then(Value::as_bool) == Some(true) {
        String::new()
    } else {
        existing
            .get("api_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };

    let custom_models: Vec<Value> = payload
        .get("custom_models")
        .and_then(Value::as_array)
        .or_else(|| existing.get("custom_models").and_then(Value::as_array))
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(100)
                .map(|s| json!(s))
                .collect()
        })
        .unwrap_or_default();

    let saved = json!({
        "mode": "manual",
        "protocol": protocol,
        "base_url": manual_base_url,
        "api_key": manual_api_key,
        "model": model,
        "custom_models": custom_models,
        "manual_model": model,
        "manual_protocol": protocol,
    });
    let fp = ws.data_dir.join(LOCAL_LLM_CONFIG_FILE);
    replace_json(&fp, &saved)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fp, fs::Permissions::from_mode(0o600));
    }
    if let Some(dm) = payload.get("discovered_models").and_then(Value::as_array) {
        cache_models("manual", dm);
    }
    Ok(get_public_llm_status(Some(ws)))
}

fn save_provider_unlocked(payload: &Map<String, Value>) -> HarnessResult<Value> {
    let mut items = providers();
    let pid = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    if !hex32_re().is_match(&pid) {
        return Err(HarnessError::new("无效服务商"));
    }
    if payload.get("remove").and_then(Value::as_bool) == Some(true) {
        items.remove(&pid);
        replace_json(&provider_file(), &Value::Object(items))?;
        cache_capabilities(&pid, &[]);
        return Ok(json!({"id": pid}));
    }
    let old = items.get(&pid).and_then(Value::as_object);
    let get_str = |k: &str| -> String {
        payload
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| old.and_then(|o| o.get(k)).and_then(Value::as_str))
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let name = get_str("name");
    let protocol = get_str("protocol");
    let mut api_key = get_str("api_key");
    if payload.get("clear_api_key").and_then(Value::as_bool) == Some(true) {
        api_key.clear();
    }
    let base_url = get_str("base_url");
    let model = get_str("model");
    if !matches!(protocol.as_str(), "anthropic" | "openai")
        || name.is_empty()
        || base_url.is_empty()
        || model.is_empty()
    {
        return Err(HarnessError::new("请填写服务商名称、协议、地址和模型"));
    }
    if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err(HarnessError::new("API 地址无效"));
    }
    let mut model_ids = vec![model.clone()];
    let mut seen = HashSet::from([model.clone()]);
    let extra_source = payload
        .get("discovered_models")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .or_else(|| old.and_then(|o| o.get("models")).and_then(Value::as_array));
    if let Some(arr) = extra_source {
        for m in arr {
            let mid = m
                .as_str()
                .or_else(|| m.get("id").and_then(Value::as_str))
                .unwrap_or("")
                .trim();
            if !mid.is_empty() && seen.insert(mid.to_string()) {
                model_ids.push(mid.to_string());
            }
        }
    }
    items.insert(
        pid.clone(),
        json!({
            "name": name,
            "protocol": protocol,
            "api_key": api_key,
            "base_url": base_url,
            "model": model,
            "models": model_ids,
        }),
    );
    let fp = provider_file();
    replace_json(&fp, &Value::Object(items))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fp, fs::Permissions::from_mode(0o600));
    }
    if let Some(dm) = payload.get("discovered_models").and_then(Value::as_array) {
        cache_capabilities(&pid, dm);
    }
    Ok(json!({"id": pid}))
}

pub fn save_provider(payload: &Map<String, Value>) -> HarnessResult<Value> {
    let _guard = registry_lock().lock().unwrap();
    save_provider_unlocked(payload)
}

pub fn check_effort(val: &str) -> HarnessResult<&str> {
    if val == "default" || EFFORTS.contains(&val) {
        Ok(val)
    } else {
        Err(HarnessError::new("不支持的思考强度"))
    }
}

fn thinking_mode(model: &str) -> Option<&'static str> {
    let low = model.to_ascii_lowercase();
    if Regex::new(r"claude-(?:opus|sonnet)-4[.-][6-9](?:-|$)")
        .unwrap()
        .is_match(&low)
    {
        Some("adaptive")
    } else if Regex::new(r"claude-(?:3[.-]7|(?:sonnet|opus|haiku)-4)(?:-|$)")
        .unwrap()
        .is_match(&low)
    {
        Some("budget")
    } else {
        None
    }
}

fn known_efforts(protocol: &str, model: &str) -> Vec<String> {
    let mid = model.to_ascii_lowercase();
    if protocol == "openai" {
        let is_reasoning = Regex::new(r"^(?:o[134]|gpt-5(?:\.[1-9])?)(?:-|$)")
            .unwrap()
            .is_match(&mid)
            && !Regex::new(r"-(chat|pro|preview)(-|$)").unwrap().is_match(&mid);
        if is_reasoning {
            return EFFORTS[..4].iter().map(|s| s.to_string()).collect();
        }
    } else if protocol == "anthropic" {
        if let Some(mode) = thinking_mode(&mid) {
            if mode == "budget" {
                return EFFORTS[..4].iter().map(|s| s.to_string()).collect();
            }
            if mid.contains("opus") {
                return EFFORTS.iter().map(|s| s.to_string()).collect();
            }
            return EFFORTS[..4].iter().map(|s| s.to_string()).collect();
        }
    }
    Vec::new()
}

fn effort_settings() -> Map<String, Value> {
    let raw = read_json_obj(&provider_file().with_file_name("efforts.json"));
    let mut out = Map::new();
    for (k, v) in raw {
        if v.is_array() {
            out.insert(k, json!({"levels": v}));
        } else {
            out.insert(k, v);
        }
    }
    out
}

fn advertised_levels() -> Map<String, Value> {
    read_json_obj(&provider_file().with_file_name("model_efforts.json"))
}

fn effort_options(
    protocol: &str,
    model: &str,
    pid: &str,
    settings: &Map<String, Value>,
    advertised: &Map<String, Value>,
) -> Value {
    let key = format!("{protocol}:{pid}::{model}");
    let pref = settings.get(&key).and_then(Value::as_object);
    let adv_levels: Option<Vec<String>> = advertised
        .get(pid)
        .and_then(|m| m.get(model))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect());

    let mut unverified = false;
    let levels = match adv_levels {
        Some(l) => l,
        None => {
            let known = known_efforts(protocol, model);
            if known.is_empty() {
                unverified = true;
                EFFORTS[..4].iter().map(|s| s.to_string()).collect()
            } else {
                known
            }
        }
    };
    let manual_levels: Option<Vec<String>> = pref
        .and_then(|p| p.get("levels"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect());
    let manual = manual_levels.is_some();
    let choices = manual_levels.unwrap_or_else(|| levels.clone());
    let pref_def = pref
        .and_then(|p| p.get("default"))
        .and_then(Value::as_str)
        .unwrap_or("default");
    let eff_default = if choices.iter().any(|c| c == pref_def) {
        pref_def
    } else {
        "default"
    };
    json!({
        "automatic": levels,
        "unverified": unverified,
        "levels": choices,
        "manual": manual,
        "default": eff_default,
    })
}

fn confirmed_levels(opt: &Value) -> Vec<String> {
    let unverified = opt.get("unverified").and_then(Value::as_bool).unwrap_or(false);
    let manual = opt.get("manual").and_then(Value::as_bool).unwrap_or(false);
    if unverified && !manual {
        return Vec::new();
    }
    opt.get("levels")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

pub fn save_efforts(
    ws: &Workspace,
    ref_str: &str,
    levels: Option<Vec<String>>,
    default_effort: Option<&str>,
) -> HarnessResult<Value> {
    let _guard = registry_lock().lock().unwrap();
    let parsed = model_ref(ref_str);
    let pid = parsed.get("provider_id").and_then(Value::as_str).unwrap_or("");
    let model = parsed.get("model").and_then(Value::as_str).unwrap_or("");
    let cat = catalog(ws, true);
    let prov = cat
        .iter()
        .find(|p| {
            p.get("id").and_then(Value::as_str) == Some(pid)
                && p.get("models")
                    .and_then(Value::as_array)
                    .is_some_and(|a| a.iter().any(|m| m.as_str() == Some(model)))
        })
        .ok_or_else(|| HarnessError::new("请选择已配置的服务商和模型"))?;

    if let Some(ref lvls) = levels {
        if lvls.iter().any(|l| !EFFORTS.contains(&l.as_str())) {
            return Err(HarnessError::new("无效的强度档位"));
        }
    }
    let protocol = prov.get("protocol").and_then(Value::as_str).unwrap_or("openai");
    let key = format!("{protocol}:{ref_str}");
    let mut settings = effort_settings();
    let previous = settings
        .get(&key)
        .and_then(|v| v.get("default"))
        .and_then(Value::as_str)
        .map(String::from);
    let mut pref = Map::new();
    if let Some(de) = default_effort {
        check_effort(de)?;
        pref.insert("default".into(), json!(de));
    } else if let Some(prev) = previous {
        pref.insert("default".into(), json!(prev));
    }
    if let Some(lvls) = levels {
        let ordered: Vec<String> = EFFORTS
            .iter()
            .filter(|e| lvls.iter().any(|x| x == *e))
            .map(|s| s.to_string())
            .collect();
        pref.insert("levels".into(), json!(ordered));
    }
    settings.insert(key.clone(), Value::Object(pref.clone()));
    let opt = effort_options(protocol, model, pid, &settings, &advertised_levels());
    if let Some(de) = default_effort {
        if opt["default"].as_str() != Some(de) {
            return Err(HarnessError::new("默认思考强度必须是当前模型的可用档位"));
        }
    }
    if opt["default"].as_str() == Some("default") {
        pref.remove("default");
    }
    if pref.is_empty() {
        settings.remove(&key);
    } else {
        settings.insert(key, Value::Object(pref));
    }
    replace_json(
        &provider_file().with_file_name("efforts.json"),
        &Value::Object(settings),
    )?;
    Ok(json!({
        "ref": ref_str,
        "levels": confirmed_levels(&opt),
        "default_effort": opt["default"],
    }))
}

pub fn effort_parameters(cfg: &ResolvedLLMConfig, level: &str) -> Map<String, Value> {
    let pid = if cfg.source == "env" {
        "default"
    } else {
        cfg.source.as_str()
    };
    let opt = effort_options(&cfg.protocol, &cfg.model, pid, &effort_settings(), &advertised_levels());
    let eff = if level == "default" {
        opt["default"].as_str().unwrap_or("default")
    } else {
        level
    };
    let allowed = opt["levels"]
        .as_array()
        .is_some_and(|a| a.iter().any(|x| x.as_str() == Some(eff)));
    if !allowed {
        return Map::new();
    }
    let mut out = Map::new();
    if cfg.protocol == "openai" {
        out.insert("reasoning_effort".into(), json!(eff));
    } else if thinking_mode(&cfg.model) == Some("budget") {
        let budget = match eff {
            "low" => 1024,
            "medium" => 4096,
            "high" => 8192,
            "xhigh" => 16384,
            "max" => 24576,
            _ => 4096,
        };
        out.insert("thinking".into(), json!({"type": "enabled", "budget_tokens": budget}));
        out.insert("max_tokens".into(), json!(4096 + budget));
    } else {
        out.insert("thinking".into(), json!({"type": "adaptive"}));
        out.insert("output_config".into(), json!({"effort": eff}));
    }
    out
}

pub fn catalog(ws: &Workspace, with_capabilities: bool) -> Vec<Value> {
    let status = get_public_llm_status(Some(ws));
    let mut items: Vec<Value> = Vec::new();
    if status.get("active_source").and_then(Value::as_str) == Some("env") {
        items.push(json!({
            "id": "default",
            "name": "默认接口",
            "models": [status["model"]],
        }));
    }
    let m = &status["manual"];
    let manual_has_key = m.get("has_api_key").and_then(Value::as_bool).unwrap_or(false);
    let manual_url = m.get("base_url").and_then(Value::as_str).unwrap_or("");
    let manual_model = m.get("model").and_then(Value::as_str).unwrap_or("");
    if manual_has_key || (!manual_url.is_empty() && !manual_model.is_empty()) {
        let mut ms = Vec::new();
        let mut seen = HashSet::new();
        if !manual_model.is_empty() && seen.insert(manual_model.to_string()) {
            ms.push(json!(manual_model));
        }
        if let Some(custom) = m.get("custom_models").and_then(Value::as_array) {
            for c in custom.iter().filter_map(Value::as_str) {
                if !c.is_empty() && seen.insert(c.to_string()) {
                    ms.push(json!(c));
                }
            }
        }
        items.push(json!({"id": "manual", "name": "默认 API", "models": ms}));
    }
    let cached = read_json_obj(&provider_file().with_file_name("models.json"));
    let active_raw = status.get("active_source").and_then(Value::as_str).unwrap_or("");
    let active = if active_raw == "env" { "default" } else { active_raw };
    for item in &mut items {
        let id = item["id"].as_str().unwrap_or("").to_string();
        let mut merged = Vec::new();
        let mut seen = HashSet::new();
        if id == active {
            if let Some(sm) = status.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                if seen.insert(sm.to_string()) {
                    merged.push(json!(sm));
                }
            }
        }
        if let Some(arr) = item["models"].as_array() {
            for x in arr.iter().filter_map(Value::as_str) {
                if !x.is_empty() && seen.insert(x.to_string()) {
                    merged.push(json!(x));
                }
            }
        }
        if let Some(arr) = cached.get(&id).and_then(Value::as_array) {
            for x in arr.iter().filter_map(Value::as_str) {
                if !x.is_empty() && seen.insert(x.to_string()) {
                    merged.push(json!(x));
                }
            }
        }
        item["models"] = Value::Array(merged);
    }
    for (k, v) in providers() {
        items.push(json!({
            "id": k,
            "name": v.get("name").cloned().unwrap_or(json!("")),
            "model": v.get("model").cloned().unwrap_or(json!("")),
            "models": v.get("models").cloned().unwrap_or(json!([])),
            "protocol": v.get("protocol").cloned().unwrap_or(json!("openai")),
            "base_url": v.get("base_url").cloned().unwrap_or(json!("")),
        }));
    }
    items.sort_by_key(|it| it.get("id").and_then(Value::as_str) != Some(active));

    if with_capabilities {
        let names = read_json_obj(&provider_file().with_file_name("model_names.json"));
        let adv = advertised_levels();
        let settings = effort_settings();
        let ctx_overrides = load_model_context_windows();
        let capacities = read_json_obj(&provider_file().with_file_name("model_capacities.json"));
        let manual_proto = m.get("protocol").and_then(Value::as_str).unwrap_or("openai");
        let status_proto = status.get("protocol").and_then(Value::as_str).unwrap_or("openai");

        for item in &mut items {
            let obj = item.as_object_mut().unwrap();
            let pid = obj["id"].as_str().unwrap_or("").to_string();
            let proto = obj
                .get("protocol")
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| {
                    if pid == "manual" {
                        manual_proto.to_string()
                    } else {
                        status_proto.to_string()
                    }
                });
            obj.insert("protocol".into(), json!(proto));
            obj.insert(
                "display_names".into(),
                names.get(&pid).cloned().unwrap_or_else(|| json!({})),
            );
            let mids: Vec<String> = obj
                .get("models")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                .unwrap_or_default();

            let mut efforts = Map::new();
            let mut effort_overrides = Map::new();
            let mut effort_opts = Map::new();
            let mut ctx_windows = Map::new();
            let mut ctx_ov = Map::new();
            let win_map = capacities
                .get(&pid)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            for mid in &mids {
                let opt = effort_options(&proto, mid, &pid, &settings, &adv);
                efforts.insert(mid.clone(), json!(confirmed_levels(&opt)));
                if opt["manual"].as_bool() == Some(true) {
                    effort_overrides.insert(mid.clone(), opt["levels"].clone());
                }
                effort_opts.insert(
                    mid.clone(),
                    json!({
                        "automatic": opt["automatic"],
                        "unverified": opt["unverified"],
                        "default": opt["default"],
                    }),
                );
                let ref_key = format!("{pid}::{mid}");
                let win = ctx_overrides
                    .get(&ref_key)
                    .copied()
                    .or_else(|| win_map.get(mid).and_then(Value::as_i64))
                    .unwrap_or_else(|| get_model_context_window(mid, None));
                ctx_windows.insert(mid.clone(), json!(win));
                if let Some(&ov_tok) = ctx_overrides.get(&ref_key) {
                    ctx_ov.insert(mid.clone(), json!(ov_tok));
                }
            }
            obj.insert("efforts".into(), Value::Object(efforts));
            obj.insert("effort_overrides".into(), Value::Object(effort_overrides));
            obj.insert("effort_options".into(), Value::Object(effort_opts));
            obj.insert("advertised_windows".into(), Value::Object(win_map));
            obj.insert("context_windows".into(), Value::Object(ctx_windows));
            obj.insert("context_window_overrides".into(), Value::Object(ctx_ov));
        }
    }

    items
}

pub async fn fetch_remote_models(
    ws: &Workspace,
    override_map: Option<&Map<String, Value>>,
) -> Value {
    let Some(cfg) = resolve_effective_llm_config(Some(ws), override_map) else {
        return json!({"ok": false, "models": [], "error": "尚未配置可用的 API 凭证。"});
    };
    let url = normalize_models_url(&cfg.base_url);
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "url": url, "models": [], "error": e.to_string()}),
    };
    let resp = match client
        .get(&url)
        .headers(llm_auth_headers(&cfg, false))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return json!({"ok": false, "url": url, "models": [], "error": e.to_string()}),
    };
    if !resp.status().is_success() {
        return json!({"ok": false, "url": url, "models": [], "error": format!("HTTP {}", resp.status())});
    }
    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "url": url, "models": [], "error": e.to_string()}),
    };
    let arr = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(Value::as_array)
        .or_else(|| body.as_array());
    let Some(raw_list) = arr else {
        return json!({"ok": false, "url": url, "models": [], "error": "服务商返回的模型列表格式不正确"});
    };
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for item in raw_list {
        let mid = item
            .as_str()
            .or_else(|| item.get("id").and_then(Value::as_str))
            .or_else(|| item.get("model").and_then(Value::as_str))
            .unwrap_or("")
            .trim();
        if mid.is_empty() || !seen.insert(mid.to_string()) {
            continue;
        }
        let label = item
            .get("display_name")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(mid);
        let desc = item
            .get("owned_by")
            .and_then(Value::as_str)
            .unwrap_or("remote /v1/models");
        models.push(json!({"id": mid, "label": label, "description": desc}));
    }
    if let Some(pid) = override_map
        .and_then(|o| o.get("provider_id"))
        .and_then(Value::as_str)
    {
        let _guard = registry_lock().lock().unwrap();
        cache_models(pid, &models);
    }
    json!({"ok": true, "url": url, "count": models.len(), "models": models})
}

pub async fn test_llm_connection(
    ws: &Workspace,
    override_map: Option<&Map<String, Value>>,
) -> Value {
    let Some(cfg) = resolve_effective_llm_config(Some(ws), override_map) else {
        return json!({"ok": false, "error": "尚未配置可用的 API 凭证。"});
    };
    let t0 = Instant::now();
    let base = cfg.base_url.trim_end_matches('/');
    let is_anth = cfg.protocol == "anthropic";
    let url = if is_anth {
        if base.ends_with("/v1") { format!("{base}/messages") } else { format!("{base}/v1/messages") }
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    };
    let mut payload = Map::new();
    payload.insert("model".into(), json!(cfg.model));
    for (k, v) in output_limit(&cfg, 32) {
        payload.insert(k, v);
    }
    payload.insert(
        "messages".into(),
        json!([{"role": "user", "content": "Reply with OK"}]),
    );
    let res = async {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = client
            .post(&url)
            .headers(llm_auth_headers(&cfg, true))
            .json(&Value::Object(payload))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("HTTP {status}: {}", text.chars().take(240).collect::<String>()));
        }
        let data: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let reply = if is_anth {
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
        if reply.trim().is_empty() {
            return Err("接口已响应，但未收到模型回复，请检查模型和协议".to_string());
        }
        Ok(reply.trim().chars().take(120).collect::<String>())
    }
    .await;

    let ms = t0.elapsed().as_millis() as i64;
    match res {
        Ok(preview) => json!({
            "ok": true,
            "protocol": cfg.protocol,
            "model": cfg.model,
            "source": cfg.source,
            "base_url": cfg.base_url,
            "latency_ms": ms,
            "reply_preview": preview,
        }),
        Err(err) => json!({
            "ok": false,
            "protocol": cfg.protocol,
            "model": cfg.model,
            "source": cfg.source,
            "base_url": cfg.base_url,
            "latency_ms": ms,
            "error": err.chars().take(400).collect::<String>(),
        }),
    }
}

pub async fn benchmark(ws: &Workspace, ref_str: &str) -> Value {
    let parsed = model_ref(ref_str);
    let Some(cfg) = resolve_effective_llm_config(Some(ws), Some(&parsed)) else {
        return json!({"ok": false, "error": "接口未配置"});
    };
    let is_anth = cfg.protocol == "anthropic";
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
    for (k, v) in output_limit(&cfg, 64) {
        payload.insert(k, v);
    }
    payload.insert("stream".into(), json!(true));
    payload.insert(
        "messages".into(),
        json!([{"role": "user", "content": "Count from 1 to 20, separated by spaces. No explanation."}]),
    );
    let start = Instant::now();
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e.to_string()}),
    };
    let resp = match client
        .post(&url)
        .headers(llm_auth_headers(&cfg, true))
        .json(&Value::Object(payload))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => return json!({"ok": false, "error": format!("HTTP {}", r.status())}),
        Err(e) => return json!({"ok": false, "error": e.to_string()}),
    };

    let mut first: Option<Instant> = None;
    let mut last: Option<Instant> = None;
    let mut count: Option<i64> = None;
    let mut length = 0usize;
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let Ok(bytes) = chunk_res else {
            break;
        };
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim().to_string();
            buf.drain(..=pos);
            let Some(raw) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if raw.is_empty() || raw == "[DONE]" {
                continue;
            }
            let Ok(ev) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            if let Some(tok) = ev
                .get("usage")
                .and_then(|u| u.get("output_tokens").or_else(|| u.get("completion_tokens")))
                .and_then(Value::as_i64)
            {
                if tok > 0 {
                    count = Some(tok);
                }
            }
            let delta = if is_anth {
                ev.get("delta").and_then(|d| d.get("text")).and_then(Value::as_str)
            } else {
                ev.get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("delta"))
                    .and_then(|d| d.get("content"))
                    .and_then(Value::as_str)
            };
            if let Some(d) = delta.filter(|s| !s.is_empty()) {
                let now = Instant::now();
                first.get_or_insert(now);
                last = Some(now);
                length += d.chars().count();
            }
        }
    }
    let Some(first_t) = first else {
        return json!({"ok": false, "error": "未收到流式正文"});
    };
    let last_t = last.unwrap_or(first_t);
    let tps = count.and_then(|c| {
        let dur = last_t.saturating_duration_since(first_t).as_secs_f64();
        if dur > 0.0 {
            Some((((c - 1).max(0) as f64 / dur) * 10.0).round() / 10.0)
        } else {
            None
        }
    });
    json!({
        "ok": true,
        "model": ref_str,
        "at": utc_now_iso(),
        "latency_ms": start.elapsed().as_millis() as i64,
        "ttft_ms": first_t.saturating_duration_since(start).as_millis() as i64,
        "tokens_per_sec": tps,
        "chars": length,
    })
}

pub fn _unused_marker(_: HashMap<String, String>) {}
