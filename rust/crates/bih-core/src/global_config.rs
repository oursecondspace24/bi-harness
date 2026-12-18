//! Global user-level `~/.bi-harness/` configuration, recent folders, team shared knowledge,
//! MCP server registry, model context window overrides, UI state, and 4-layer catalog directory.
//! Mirrors `bi_harness.core.global_config` with 100% file-format and ID parity.

use crate::storage::replace_json;
use crate::workspace::{expand_tilde, utc_now_iso};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

fn context_windows_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn slug_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[^a-zA-Z0-9_-]+").unwrap())
}

/// Pure-Rust FIPS-180-4 SHA-1 used exclusively for `make_folder_id` wire compatibility
/// with existing Python `~/.bi-harness/recent_workspaces.json` and standalone IDs.
pub fn sha1_hex(data: &[u8]) -> String {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xefcd_ab89;
    let mut h2: u32 = 0x98ba_dcfe;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xc3d2_e1f0;

    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc_u32),
                _ => (b ^ c ^ d, 0xca62_c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    format!("{h0:08x}{h1:08x}{h2:08x}{h3:08x}{h4:08x}")
}

pub fn existing_home() -> PathBuf {
    if let Ok(override_dir) = std::env::var("BIH_HOME") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            let expanded = expand_tilde(Path::new(trimmed));
            return fs::canonicalize(&expanded).unwrap_or(expanded);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".bi-harness");
    }
    PathBuf::from(".bi-harness")
}

pub fn get_bih_home() -> PathBuf {
    let base = existing_home();
    let _ = fs::create_dir_all(&base);
    base
}

pub fn ensure_global_layout() -> (PathBuf, PathBuf, PathBuf) {
    let home = get_bih_home();
    let shared = home.join("shared");
    let skills = home.join("skills");
    let _ = fs::create_dir_all(&shared);
    let _ = fs::create_dir_all(&skills);
    let idx = shared.join("INDEX.md");
    if !idx.exists() {
        let _ = fs::write(
            &idx,
            "# 全局共享业务口径索引（~/.bi-harness/shared）\n\n\
             此处存放跨分析目录共享的组织级指标口径与公共 SQL 宏（可在设置中重定向至团队 Git 同步目录）。\n",
        );
    }
    let macros = shared.join("macros.sql");
    if !macros.exists() {
        let _ = fs::write(&macros, "-- Global shared DuckDB SQL macros\n");
    }
    (home, shared, skills)
}

pub fn default_global_settings() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("shared_knowledge_dir".into(), json!(""));
    m.insert("default_project_dir".into(), json!(""));
    m.insert("default_permission_mode".into(), json!("strict"));
    m.insert("default_planner".into(), json!(""));
    m.insert("default_effort".into(), json!("default"));
    m.insert("default_send_mode".into(), json!("steer"));
    m.insert("mcp_client".into(), json!(false));
    m.insert("mcp_server".into(), json!(false));
    m.insert("external_skills".into(), json!(true));
    m.insert("bihx_warning_mb".into(), json!(200));
    m.insert("default_editor".into(), json!("code"));
    m
}

pub fn load_global_settings() -> Map<String, Value> {
    ensure_global_layout();
    let fp = get_bih_home().join("settings.json");
    let mut data = default_global_settings();
    if let Ok(raw) = fs::read_to_string(&fp) {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
            let keys: Vec<String> = data.keys().cloned().collect();
            for k in keys {
                if let Some(v) = map.get(&k) {
                    data.insert(k, v.clone());
                }
            }
        }
    }
    if data.get("default_permission_mode").and_then(Value::as_str) == Some("auto_all") {
        data.insert("default_permission_mode".into(), json!("strict"));
    }
    data
}

pub fn save_global_settings(patch: &Map<String, Value>) -> Map<String, Value> {
    let mut cur = load_global_settings();
    if let Some(v) = patch.get("default_project_dir") {
        let s = v.as_str().unwrap_or("").trim();
        let resolved = if s.is_empty() {
            String::new()
        } else {
            let p = expand_tilde(Path::new(s));
            fs::canonicalize(&p)
                .unwrap_or(p)
                .to_string_lossy()
                .to_string()
        };
        cur.insert("default_project_dir".into(), json!(resolved));
    }
    if let Some(v) = patch.get("shared_knowledge_dir") {
        let s = v.as_str().unwrap_or("").trim();
        let resolved = if s.is_empty() {
            String::new()
        } else {
            let p = expand_tilde(Path::new(s));
            fs::canonicalize(&p)
                .unwrap_or(p)
                .to_string_lossy()
                .to_string()
        };
        cur.insert("shared_knowledge_dir".into(), json!(resolved));
    }
    for name in ["mcp_client", "mcp_server", "external_skills"] {
        if let Some(b) = patch.get(name).and_then(Value::as_bool) {
            cur.insert(name.into(), json!(b));
        }
    }
    if let Some(mode) = patch.get("default_send_mode").and_then(Value::as_str) {
        if matches!(mode, "steer" | "queue") {
            cur.insert("default_send_mode".into(), json!(mode));
        }
    }
    if let Some(mb) = patch.get("bihx_warning_mb").and_then(Value::as_i64) {
        if !patch.get("bihx_warning_mb").is_some_and(Value::is_boolean) {
            cur.insert("bihx_warning_mb".into(), json!(mb.clamp(1, 4096)));
        }
    }
    if let Some(mode) = patch
        .get("default_permission_mode")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        if matches!(mode, "strict" | "auto_write" | "full") {
            cur.insert("default_permission_mode".into(), json!(mode));
        }
    }
    if let Some(planner) = patch.get("default_planner").and_then(Value::as_str) {
        let trimmed = planner.trim();
        if trimmed.len() <= 256 {
            cur.insert("default_planner".into(), json!(trimmed));
        }
    }
    if let Some(effort) = patch
        .get("default_effort")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        if matches!(effort, "default" | "low" | "medium" | "high" | "xhigh" | "max") {
            cur.insert("default_effort".into(), json!(effort));
        }
    }
    if let Some(ed) = patch
        .get("default_editor")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        if matches!(ed, "code" | "cursor" | "system") {
            cur.insert("default_editor".into(), json!(ed));
        }
    }
    let fp = get_bih_home().join("settings.json");
    let _ = replace_json(&fp, &Value::Object(cur.clone()));
    cur
}

pub fn get_effective_global_shared_dir() -> PathBuf {
    let (_, shared, _) = ensure_global_layout();
    let settings = load_global_settings();
    if let Some(custom) = settings
        .get("shared_knowledge_dir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let p = expand_tilde(Path::new(custom));
        if p.is_dir() {
            let sub = p.join("shared");
            return if sub.is_dir() { sub } else { p };
        }
    }
    shared
}

pub fn get_effective_global_skills_dirs() -> Vec<PathBuf> {
    let (_, _, skills) = ensure_global_layout();
    let mut dirs = Vec::new();
    let settings = load_global_settings();
    if let Some(custom) = settings
        .get("shared_knowledge_dir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let p = expand_tilde(Path::new(custom));
        let cand = p.join("skills");
        if cand.is_dir() {
            dirs.push(cand);
        }
    }
    if skills.is_dir() {
        dirs.push(skills);
    }
    dirs
}

/// Exact Python `make_folder_id`: `fld_{slug}_{sha1(resolved)[:8]}`.
pub fn make_folder_id(folder_path: &Path) -> String {
    let expanded = expand_tilde(folder_path);
    let resolved = fs::canonicalize(&expanded).unwrap_or(expanded);
    let name = resolved.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let replaced = slug_re().replace_all(name, "_");
    let trimmed = replaced.trim_matches('_');
    let mut slug: String = trimmed.chars().take(28).collect();
    if slug.is_empty() {
        slug = "dir".into();
    }
    if !slug.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) {
        slug = format!("f_{slug}");
    }
    let digest = sha1_hex(resolved.to_string_lossy().as_bytes());
    format!("fld_{slug}_{}", &digest[..8])
}

fn recent_file() -> PathBuf {
    get_bih_home().join("recent_workspaces.json")
}

pub fn list_recent_workspaces() -> Vec<Value> {
    let fp = recent_file();
    let Ok(raw) = fs::read_to_string(&fp) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = parsed.get("workspaces").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(path_str) = obj.get("path").and_then(Value::as_str).filter(|s| !s.is_empty())
        else {
            continue;
        };
        let mut entry = obj.clone();
        let p = Path::new(path_str);
        entry.insert("exists".into(), json!(p.is_dir()));
        out.push(Value::Object(entry));
    }
    out
}

pub fn record_recent_workspace(
    folder_id: &str,
    path: &Path,
    name: &str,
    layout: &str,
    phase: &str,
) -> Vec<Value> {
    let expanded = expand_tilde(path);
    let resolved = fs::canonicalize(&expanded)
        .unwrap_or(expanded)
        .to_string_lossy()
        .to_string();
    let mut items: Vec<Value> = list_recent_workspaces()
        .into_iter()
        .filter(|w| w.get("path").and_then(Value::as_str) != Some(resolved.as_str()))
        .collect();
    let display_name = if name.is_empty() {
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(folder_id)
    } else {
        name
    };
    items.insert(
        0,
        json!({
            "folder_id": folder_id,
            "path": resolved,
            "name": display_name,
            "layout": layout,
            "phase": phase,
            "last_opened_at": utc_now_iso(),
        }),
    );
    let trimmed: Vec<Value> = items
        .into_iter()
        .take(30)
        .map(|mut w| {
            if let Some(obj) = w.as_object_mut() {
                obj.remove("exists");
            }
            w
        })
        .collect();
    let _ = replace_json(
        &recent_file(),
        &json!({
            "updated_at": utc_now_iso(),
            "workspaces": trimmed,
        }),
    );
    list_recent_workspaces()
}

pub fn remove_recent_workspace(path_or_id: &str) -> Vec<Value> {
    let trimmed: Vec<Value> = list_recent_workspaces()
        .into_iter()
        .filter(|w| {
            w.get("path").and_then(Value::as_str) != Some(path_or_id)
                && w.get("folder_id").and_then(Value::as_str) != Some(path_or_id)
        })
        .map(|mut w| {
            if let Some(obj) = w.as_object_mut() {
                obj.remove("exists");
            }
            w
        })
        .collect();
    let _ = replace_json(
        &recent_file(),
        &json!({
            "updated_at": utc_now_iso(),
            "workspaces": trimmed,
        }),
    );
    list_recent_workspaces()
}

fn mcp_file() -> PathBuf {
    get_bih_home().join("mcp.json")
}

fn mask_env(env: Option<&Map<String, Value>>) -> Map<String, Value> {
    let mut masked = Map::new();
    let Some(env) = env else {
        return masked;
    };
    for (k, v) in env {
        let sv = match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let up = k.to_ascii_uppercase();
        if ["KEY", "TOKEN", "SECRET", "PASS", "AUTH"]
            .iter()
            .any(|s| up.contains(s))
        {
            let chars: Vec<char> = sv.chars().collect();
            let val = if chars.len() > 8 {
                let prefix: String = chars[..3].iter().collect();
                let suffix: String = chars[chars.len() - 3..].iter().collect();
                format!("{prefix}…{suffix}")
            } else {
                "***".to_string()
            };
            masked.insert(k.clone(), Value::String(val));
        } else {
            masked.insert(k.clone(), Value::String(sv));
        }
    }
    masked
}

pub fn load_mcp_servers(mask_secrets: bool) -> Map<String, Value> {
    let fp = mcp_file();
    let Ok(raw) = fs::read_to_string(&fp) else {
        return Map::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Map::new();
    };
    let Some(servers) = parsed.get("mcpServers").and_then(Value::as_object) else {
        return Map::new();
    };
    let mut out = Map::new();
    for (name, cfg_val) in servers {
        let Some(cfg) = cfg_val.as_object() else {
            continue;
        };
        let cmd = cfg
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if cmd.is_empty() {
            continue;
        }
        let args: Vec<Value> = cfg
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|x| match x {
                        Value::String(s) => Value::String(s.clone()),
                        other => Value::String(other.to_string()),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let env_map = if mask_secrets {
            mask_env(cfg.get("env").and_then(Value::as_object))
        } else {
            let mut m = Map::new();
            if let Some(ev) = cfg.get("env").and_then(Value::as_object) {
                for (k, v) in ev {
                    let sv = match v {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    m.insert(k.clone(), Value::String(sv));
                }
            }
            m
        };
        out.insert(
            name.clone(),
            json!({
                "command": cmd,
                "args": args,
                "env": Value::Object(env_map),
                "enabled": cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                "source": cfg.get("source").and_then(Value::as_str).unwrap_or("manual"),
            }),
        );
    }
    out
}

pub fn save_mcp_servers(servers: &Map<String, Value>) -> Map<String, Value> {
    let existing = load_mcp_servers(false);
    let mut clean = Map::new();
    for (name, cfg_val) in servers {
        let Some(cfg) = cfg_val.as_object() else {
            continue;
        };
        let cmd = cfg
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if cmd.is_empty() {
            continue;
        }
        let prev_env = existing
            .get(name)
            .and_then(|e| e.get("env"))
            .and_then(Value::as_object);
        let mut merged_env = Map::new();
        if let Some(raw_env) = cfg.get("env").and_then(Value::as_object) {
            for (k, v) in raw_env {
                let sv = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                if (sv.contains('…') || sv == "***")
                    && prev_env.and_then(|m| m.get(k)).is_some()
                {
                    if let Some(prev_val) = prev_env.and_then(|m| m.get(k)) {
                        merged_env.insert(k.clone(), prev_val.clone());
                    }
                } else {
                    merged_env.insert(k.clone(), Value::String(sv));
                }
            }
        }
        let args: Vec<Value> = cfg
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|x| match x {
                        Value::String(s) => Value::String(s.clone()),
                        other => Value::String(other.to_string()),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let source = cfg
            .get("source")
            .and_then(Value::as_str)
            .or_else(|| {
                existing
                    .get(name)
                    .and_then(|e| e.get("source"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("manual");
        clean.insert(
            name.trim().to_string(),
            json!({
                "command": cmd,
                "args": args,
                "env": Value::Object(merged_env),
                "enabled": cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                "source": source,
            }),
        );
    }
    let fp = mcp_file();
    let _ = replace_json(&fp, &json!({"mcpServers": Value::Object(clean)}));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fp, fs::Permissions::from_mode(0o600));
    }
    load_mcp_servers(true)
}

fn model_context_windows_file() -> PathBuf {
    get_bih_home().join("model_context_windows.json")
}

pub fn load_model_context_windows() -> BTreeMap<String, i64> {
    let fp = model_context_windows_file();
    let Ok(raw) = fs::read_to_string(&fp) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return BTreeMap::new();
    };
    let Some(overrides) = parsed.get("overrides").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    let mut clean = BTreeMap::new();
    for (ref_str, val) in overrides {
        if let Some((provider, model)) = ref_str.split_once("::") {
            if !provider.trim().is_empty() && !model.trim().is_empty() {
                if let Some(tokens) = val.as_i64() {
                    if tokens > 0 {
                        clean.insert(ref_str.clone(), tokens);
                    }
                }
            }
        }
    }
    clean
}

pub fn save_model_context_window(ref_str: &str, tokens: Option<i64>) -> BTreeMap<String, i64> {
    let _guard = context_windows_lock().lock().unwrap();
    let mut overrides = load_model_context_windows();
    match tokens {
        None => {
            overrides.remove(ref_str);
        }
        Some(t) => {
            overrides.insert(ref_str.to_string(), t);
        }
    }
    let fp = model_context_windows_file();
    let _ = replace_json(&fp, &json!({"overrides": overrides}));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fp, fs::Permissions::from_mode(0o600));
    }
    overrides
}

pub fn default_ui_state() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("left_panel".into(), json!("files"));
    m.insert("left_open".into(), json!(true));
    m.insert("left_width".into(), json!(254));
    m.insert("right_panel".into(), json!("files"));
    m.insert("right_open".into(), json!(false));
    m.insert("right_width".into(), json!(312));
    m.insert("preview_width".into(), json!(668));
    m.insert("preview_open".into(), json!(false));
    m.insert("layout_version".into(), json!(3));
    m.insert("last_project_id".into(), Value::Null);
    m
}

pub fn load_ui_state() -> Map<String, Value> {
    let fp = get_bih_home().join("ui_state.json");
    let mut data = default_ui_state();
    if let Ok(raw) = fs::read_to_string(&fp) {
        if let Ok(Value::Object(mut map)) = serde_json::from_str::<Value>(&raw) {
            if map.get("layout_version").and_then(Value::as_i64) != Some(3) {
                let mut filtered = Map::new();
                for k in ["left_width", "last_project_id"] {
                    if let Some(v) = map.remove(k) {
                        filtered.insert(k.into(), v);
                    }
                }
                map = filtered;
            }
            let keys: Vec<String> = data.keys().cloned().collect();
            for k in keys {
                if let Some(v) = map.get(&k) {
                    data.insert(k, v.clone());
                }
            }
        }
    }
    data
}

pub fn save_ui_state(patch: &Map<String, Value>) -> Map<String, Value> {
    let mut cur = load_ui_state();
    if let Some(lp) = patch.get("left_panel").and_then(Value::as_str) {
        if matches!(lp, "files" | "tables" | "workspaces" | "skills") {
            cur.insert("left_panel".into(), json!(lp));
        }
    }
    if let Some(v) = patch.get("left_open") {
        cur.insert("left_open".into(), json!(v.as_bool().unwrap_or(false)));
    }
    if let Some(v) = patch.get("left_width").and_then(Value::as_i64) {
        cur.insert("left_width".into(), json!(v.clamp(200, 460)));
    }
    if let Some(rp) = patch.get("right_panel").and_then(Value::as_str) {
        if matches!(
            rp,
            "files" | "boards" | "data" | "proposals" | "catalog" | "properties"
        ) {
            cur.insert("right_panel".into(), json!(rp));
        }
    }
    if let Some(v) = patch.get("right_open") {
        cur.insert("right_open".into(), json!(v.as_bool().unwrap_or(false)));
    }
    if let Some(v) = patch.get("right_width").and_then(Value::as_i64) {
        cur.insert("right_width".into(), json!(v.clamp(300, 620)));
    }
    if let Some(v) = patch.get("preview_open") {
        cur.insert("preview_open".into(), json!(v.as_bool().unwrap_or(false)));
    }
    if let Some(v) = patch.get("preview_width").and_then(Value::as_f64) {
        cur.insert("preview_width".into(), json!((v as i64).clamp(360, 2400)));
    }
    if let Some(v) = patch.get("last_project_id") {
        if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
            cur.insert("last_project_id".into(), json!(s));
        } else {
            cur.insert("last_project_id".into(), Value::Null);
        }
    }
    let fp = get_bih_home().join("ui_state.json");
    let _ = replace_json(&fp, &Value::Object(cur.clone()));
    cur
}

pub fn get_global_catalog_dir() -> PathBuf {
    let base = get_bih_home().join("catalog");
    for sub in ["themes", "templates", "modules", "components"] {
        let _ = fs::create_dir_all(base.join(sub));
    }
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_matches_fips_vectors() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
    }

    #[test]
    fn folder_id_matches_python_format() {
        let tmp = tempfile::tempdir().unwrap();
        let sub = tmp.path().join("BI Harness");
        fs::create_dir_all(&sub).unwrap();
        let id = make_folder_id(&sub);
        assert!(id.starts_with("fld_BI_Harness_"), "got {id}");
        assert_eq!(id.len(), "fld_BI_Harness_".len() + 8);
    }

    #[test]
    fn default_global_settings_include_composer_prefs() {
        let defaults = default_global_settings();
        assert_eq!(defaults.get("default_planner"), Some(&json!("")));
        assert_eq!(defaults.get("default_effort"), Some(&json!("default")));
        assert_eq!(
            defaults.get("default_permission_mode"),
            Some(&json!("strict"))
        );
    }
}
