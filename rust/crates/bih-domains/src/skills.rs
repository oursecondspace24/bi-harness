//! Domain skills manager, user/project registry, and loopback-only skill ZIP sharing.
//! Mirrors `bi_harness.skills.{manager, registry, downloads}` with 100% `packaging/smoke.py` parity.

use crate::fs::find_host_python;
use bih_core::env::sanitized_subprocess_env;
use bih_core::{
    fingerprint_bytes, fingerprint_json, get_bih_home, get_effective_global_skills_dirs,
    load_global_settings, replace_json, HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const SKILL_SIZE_LIMIT: usize = 20 * 1024 * 1024;
pub const LINK_TTL_SECS: u64 = 600;

const SECRET_SUFFIXES: &[&str] = &[
    ".pem", ".key", ".p12", ".pfx", ".p8", ".ppk", ".jks", ".jceks", ".keystore", ".kdbx",
    ".env", ".log", ".sqlite", ".duckdb", ".secret", ".secrets", ".token", ".tokens",
    ".credential", ".credentials",
];

const SECRET_STEMS: &[&str] = &[
    "credential",
    "credentials",
    "secret",
    "secrets",
    "token",
    "tokens",
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "auth_token",
    "bearer_token",
    "client_secret",
    "private_key",
    "service_account",
    "serviceaccount",
];

const SECRET_NAMES: &[&str] = &[
    "credentials.json",
    "secrets.json",
    "mcp.json",
    "settings.json",
    "auth.json",
    "oauth.json",
    "token.json",
    "tokens.json",
    "api_key.json",
    "apikey.json",
    "api_token.json",
    "client_secret.json",
    "service-account.json",
    "id_rsa",
    "id_ecdsa",
    "id_ed25519",
    "id_dsa",
];

const SECRET_DIRS: &[&str] = &["credential", "credentials", "secret", "secrets", "private_keys"];

fn secret_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|[._-])(?:secret|secrets|credential|credentials|token|tokens|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|id[_-](?:rsa|ecdsa|ed25519|dsa))(?:[._-]|$)",
        )
        .unwrap()
    })
}

fn exclude_from_share(relative: &Path) -> bool {
    let parts: Vec<String> = relative
        .components()
        .filter_map(|c| c.as_os_str().to_str().map(|s| s.to_ascii_lowercase()))
        .collect();
    if parts.len() > 1
        && parts[..parts.len() - 1]
            .iter()
            .any(|p| SECRET_DIRS.contains(&p.as_str()))
    {
        return true;
    }
    let name = relative
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let suffix = relative
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    let stem = relative
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().replace(['-', ' '], "_"))
        .unwrap_or_default();
    SECRET_SUFFIXES.contains(&suffix.as_str())
        || SECRET_NAMES.contains(&name.as_str())
        || SECRET_STEMS.contains(&stem.as_str())
        || secret_name_re().is_match(&name)
}

fn skills_state_file() -> PathBuf {
    get_bih_home().join("skills_state.json")
}

fn load_disabled_ids() -> HashSet<String> {
    let Ok(raw) = fs::read_to_string(skills_state_file()) else {
        return HashSet::new();
    };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        return HashSet::new();
    };
    v.get("disabled")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

fn save_disabled_ids(disabled: &HashSet<String>) -> HarnessResult<()> {
    let mut sorted: Vec<String> = disabled.iter().cloned().collect();
    sorted.sort();
    replace_json(&skills_state_file(), &json!({"disabled": sorted}))
}

fn parse_skill_dir(dir: &Path, scope: &str) -> Option<Value> {
    let md_path = dir.join("SKILL.md");
    if !md_path.is_file() || dir.is_symlink() || md_path.is_symlink() {
        return None;
    }
    let dir_name = dir.file_name()?.to_str()?.to_string();
    let mut name = dir_name.clone();
    let mut title = dir_name.clone();
    let mut description = String::new();
    let mut triggers: Vec<Value> = Vec::new();
    let mut audits: Vec<Value> = Vec::new();

    let json_path = dir.join("skill.json");
    if json_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&json_path) {
            if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
                if let Some(n) = meta.get("name").and_then(Value::as_str) {
                    name = n.to_string();
                }
                if let Some(t) = meta.get("title").and_then(Value::as_str) {
                    title = t.to_string();
                }
                if let Some(d) = meta.get("description").and_then(Value::as_str) {
                    description = d.to_string();
                }
                if let Some(tr) = meta.get("triggers").and_then(Value::as_array) {
                    triggers = tr.clone();
                }
                if let Some(au) = meta.get("audits").and_then(Value::as_array) {
                    audits = au.clone();
                }
            }
        }
    }

    // Parse YAML frontmatter if description or title missing
    if description.is_empty() {
        if let Ok(md) = fs::read_to_string(&md_path) {
            if let Some(rest) = md.strip_prefix("---\n") {
                if let Some((fm, _)) = rest.split_once("\n---") {
                    if let Ok(val) = serde_yaml::from_str::<Value>(fm) {
                        if let Some(n) = val.get("name").and_then(Value::as_str) {
                            if name == dir_name {
                                name = n.to_string();
                            }
                        }
                        if let Some(d) = val.get("description").and_then(Value::as_str) {
                            description = d.to_string();
                        }
                    }
                }
            }
        }
    }

    let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let id = format!(
        "{scope}:{name}:{}",
        &fingerprint_bytes(canon.to_string_lossy().as_bytes())[..8]
    );
    Some(json!({
        "id": id,
        "name": name,
        "title": title,
        "description": description,
        "triggers": triggers,
        "audits": audits,
        "scope": scope,
        "path": canon.to_string_lossy(),
        "has_macros": dir.join("macros.sql").is_file(),
    }))
}

pub fn inventory(ws: &Workspace, project: Option<&ProjectPaths>) -> Vec<Value> {
    let external_allowed = load_global_settings()
        .get("external_skills")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let disabled = load_disabled_ids();
    let mut roots: Vec<(&str, PathBuf)> = Vec::new();
    if external_allowed {
        if let Some(p) = project {
            let pskills = p.local_skills_dir();
            if pskills.is_dir() {
                roots.push(("project", pskills));
            }
        }
        for gdir in get_effective_global_skills_dirs() {
            roots.push(("user", gdir));
        }
    }
    if ws.skills_dir.is_dir() {
        roots.push(("builtin", ws.skills_dir.clone()));
    }

    let mut out = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    for (scope, root) in roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();
        for dir in dirs {
            let canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if !seen_paths.insert(canon) {
                continue;
            }
            let Some(mut item) = parse_skill_dir(&dir, scope) else {
                continue;
            };
            let id = item["id"].as_str().unwrap_or("").to_string();
            let name = item["name"].as_str().unwrap_or("").to_string();
            let enabled = !disabled.contains(&id) && !disabled.contains(&name);
            let shadowed = enabled && !seen_names.insert(name);
            if let Some(obj) = item.as_object_mut() {
                obj.insert("enabled".into(), json!(enabled));
                obj.insert("shadowed".into(), json!(shadowed));
            }
            out.push(item);
        }
    }
    out
}

pub struct SkillManager<'a> {
    pub workspace: &'a Workspace,
    pub project: Option<&'a ProjectPaths>,
}

impl<'a> SkillManager<'a> {
    pub fn new(workspace: &'a Workspace, project: Option<&'a ProjectPaths>) -> Self {
        Self { workspace, project }
    }

    pub fn list_skills(&self) -> Vec<Value> {
        inventory(self.workspace, self.project)
            .into_iter()
            .filter(|s| {
                s.get("enabled").and_then(Value::as_bool) == Some(true)
                    && s.get("shadowed").and_then(Value::as_bool) != Some(true)
            })
            .collect()
    }

    pub fn load_skill(&self, skill_name: &str) -> HarnessResult<Value> {
        let item = self
            .list_skills()
            .into_iter()
            .find(|s| s.get("name").and_then(Value::as_str) == Some(skill_name))
            .ok_or_else(|| HarnessError::not_found(format!("未找到技能：{skill_name}")))?;
        let dir = PathBuf::from(item["path"].as_str().unwrap_or(""));
        let skill_md = fs::read_to_string(dir.join("SKILL.md"))?;
        let macros_sql = fs::read_to_string(dir.join("macros.sql")).ok();
        Ok(json!({
            "name": skill_name,
            "meta": item,
            "skill_md": skill_md,
            "macros_sql": macros_sql,
        }))
    }

    pub fn run_skill_audit(
        &self,
        project: &ProjectPaths,
        command: &str,
        args: Option<&Value>,
    ) -> HarnessResult<Value> {
        let (skill_name, audit_name) = command
            .split_once(':')
            .ok_or_else(|| HarnessError::new("技能审计命令格式应为 <skill_name>:<audit_cmd>"))?;
        let item = self
            .list_skills()
            .into_iter()
            .find(|s| s.get("name").and_then(Value::as_str) == Some(skill_name))
            .ok_or_else(|| HarnessError::not_found(format!("未找到技能：{skill_name}")))?;
        let dir = PathBuf::from(item["path"].as_str().unwrap_or(""));
        let script = dir.join("audits").join(format!("{audit_name}.py"));
        if !script.is_file() {
            return Err(HarnessError::not_found(format!(
                "未找到审计脚本: {command}"
            )));
        }
        let python = find_host_python()
            .ok_or_else(|| HarnessError::new("未在本机找到 python3，无法运行技能审计脚本"))?;
        let args_json = serde_json::to_string(&args.cloned().unwrap_or_else(|| json!({})))?;
        let output = Command::new(&python)
            .arg(&script)
            .arg("--db")
            .arg(project.duckdb_path())
            .arg("--args")
            .arg(&args_json)
            .current_dir(&project.root)
            .env_clear()
            .envs(sanitized_subprocess_env(None))
            .stdin(Stdio::null())
            .output()
            .map_err(|e| HarnessError::new(format!("执行技能审计失败: {e}")))?;
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
            return Ok(parsed);
        }
        Ok(json!({
            "status": if output.status.success() { "ok" } else { "error" },
            "command": command,
            "exit_code": output.status.code().unwrap_or(-1),
            "stdout": stdout,
            "stderr": stderr,
        }))
    }
}

// --- Registry install/preview/change ---

struct StagedSkill {
    scope: String,
    project_root: Option<PathBuf>,
    name: String,
    staging_dir: PathBuf,
}

fn staged_store() -> &'static Mutex<HashMap<String, StagedSkill>> {
    static STORE: OnceLock<Mutex<HashMap<String, StagedSkill>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn preview_install(
    _ws: &Workspace,
    project: Option<&ProjectPaths>,
    source: &str,
    scope: &str,
    _git_ref: &str,
    subdir: &str,
) -> HarnessResult<Value> {
    let src_path = PathBuf::from(source);
    if !src_path.is_dir() {
        return Err(HarnessError::new("仅支持从有效的本地技能目录安装（包含 SKILL.md）"));
    }
    let root = if subdir.trim().is_empty() {
        src_path
    } else {
        src_path.join(subdir.trim())
    };
    if !root.join("SKILL.md").is_file() {
        return Err(HarnessError::new("技能目录缺少 SKILL.md"));
    }
    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("custom-skill")
        .to_string();
    let eff_scope = if scope == "project" && project.is_some() {
        "project"
    } else {
        "user"
    };
    let target_parent = if eff_scope == "project" {
        project.unwrap().local_skills_dir()
    } else {
        get_bih_home().join("skills")
    };
    let overwrite = target_parent.join(&name).exists();
    let token = Uuid::new_v4().simple().to_string();
    let staging = get_bih_home().join(".staging").join(&token);
    copy_dir_recursive(&root, &staging)?;

    let preview = json!({
        "token": token,
        "name": name,
        "scope": eff_scope,
        "overwrite": overwrite,
        "source": source,
    });
    staged_store().lock().unwrap().insert(
        token,
        StagedSkill {
            scope: eff_scope.to_string(),
            project_root: project.map(|p| p.root.clone()),
            name,
            staging_dir: staging,
        },
    );
    Ok(preview)
}

pub fn install_staged(_ws: &Workspace, token: &str) -> HarnessResult<Value> {
    let staged = staged_store()
        .lock()
        .unwrap()
        .remove(token)
        .ok_or_else(|| HarnessError::not_found("安装凭证无效或已过期"))?;
    let target_parent = if staged.scope == "project" {
        staged
            .project_root
            .ok_or_else(|| HarnessError::new("缺少目标项目"))?
            .join("skills")
    } else {
        get_bih_home().join("skills")
    };
    fs::create_dir_all(&target_parent)?;
    let dest = target_parent.join(&staged.name);
    if dest.exists() {
        fs::remove_dir_all(&dest)?;
    }
    copy_dir_recursive(&staged.staging_dir, &dest)?;
    let _ = fs::remove_dir_all(&staged.staging_dir);
    Ok(json!({
        "status": "ok",
        "name": staged.name,
        "scope": staged.scope,
        "path": dest.to_string_lossy(),
    }))
}

pub fn discard_staged(token: &str) {
    if let Some(staged) = staged_store().lock().unwrap().remove(token) {
        let _ = fs::remove_dir_all(&staged.staging_dir);
    }
}

pub fn change_skill(
    ws: &Workspace,
    project: Option<&ProjectPaths>,
    skill_id: &str,
    action: &str,
    _scope: &str,
) -> HarnessResult<Value> {
    let items = inventory(ws, project);
    let item = items
        .into_iter()
        .find(|i| i.get("id").and_then(Value::as_str) == Some(skill_id))
        .ok_or_else(|| HarnessError::not_found(format!("未知技能 ID: {skill_id}")))?;
    let mut disabled = load_disabled_ids();
    match action {
        "disable" => {
            disabled.insert(skill_id.to_string());
            save_disabled_ids(&disabled)?;
            revoke_links(Some(skill_id), false);
        }
        "enable" => {
            disabled.remove(skill_id);
            if let Some(name) = item.get("name").and_then(Value::as_str) {
                disabled.remove(name);
            }
            save_disabled_ids(&disabled)?;
        }
        "remove" | "delete" | "uninstall" => {
            if item.get("scope").and_then(Value::as_str) == Some("builtin") {
                return Err(HarnessError::new("内置技能不能删除，可选择停用"));
            }
            let p = PathBuf::from(item["path"].as_str().unwrap_or(""));
            if p.is_dir() {
                fs::remove_dir_all(&p)?;
            }
            disabled.remove(skill_id);
            save_disabled_ids(&disabled)?;
            revoke_links(Some(skill_id), false);
        }
        _ => return Err(HarnessError::new(format!("不支持的技能操作: {action}"))),
    }
    Ok(json!({"status": "ok", "id": skill_id, "action": action}))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> HarnessResult<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)?.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name() else {
            continue;
        };
        if p.is_symlink() {
            continue;
        }
        let target = dst.join(name);
        if p.is_dir() {
            copy_dir_recursive(&p, &target)?;
        } else if p.is_file() {
            fs::copy(&p, &target)?;
        }
    }
    Ok(())
}

// --- Loopback Skill ZIP Downloads (`bi_harness.skills.downloads`) ---

#[derive(Clone)]
struct SkillLink {
    ws_root: PathBuf,
    project: Option<ProjectPaths>,
    skill_id: String,
    external: bool,
    digest: String,
    url: String,
    expires: Instant,
}

fn link_store() -> &'static Mutex<HashMap<String, SkillLink>> {
    static STORE: OnceLock<Mutex<HashMap<String, SkillLink>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn revoke_links(skill_id: Option<&str>, external_only: bool) {
    let now = Instant::now();
    let mut map = link_store().lock().unwrap();
    map.retain(|_, link| {
        if link.expires <= now {
            return false;
        }
        if let Some(sid) = skill_id {
            if link.skill_id == sid {
                return false;
            }
        }
        if external_only && link.external {
            return false;
        }
        true
    });
}

fn agent_instructions(ws: &Workspace, item: &Value) -> HarnessResult<Vec<u8>> {
    let title = item.get("title").and_then(Value::as_str).unwrap_or("");
    let name = item.get("name").and_then(Value::as_str).unwrap_or("");
    let desc = item.get("description").and_then(Value::as_str).unwrap_or("");
    let fm = serde_yaml::to_string(&json!({
        "name": name,
        "description": format!("{title}。通过 BI Harness MCP 分析数据或制作看板。"),
    }))
    .map_err(|e| HarnessError::new(format!("生成技能 YAML 头失败: {e}")))?;
    let guide_path = ws.prompts_dir.join("mcp_skill.md");
    let guide = fs::read_to_string(&guide_path)
        .map_err(|_| HarnessError::new("缺少 prompts/mcp_skill.md"))?;
    Ok(format!("---\n{fm}---\n# {title}\n\n{desc}\n\n{guide}").into_bytes())
}

fn collect_skill_files(root: &Path) -> HarnessResult<Vec<PathBuf>> {
    let mut out = Vec::new();
    fn walk(base: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> HarnessResult<()> {
        let mut entries: Vec<PathBuf> = fs::read_dir(dir)?.flatten().map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            if p.is_symlink() {
                continue;
            }
            if p.is_dir() {
                walk(base, &p, out)?;
            } else if p.is_file() {
                if let Ok(rel) = p.strip_prefix(base) {
                    out.push(rel.to_path_buf());
                }
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    out.sort();
    Ok(out)
}

fn build_skill_archive(
    ws: &Workspace,
    project: Option<&ProjectPaths>,
    skill_id: &str,
    for_agent: bool,
) -> HarnessResult<(Value, Vec<u8>, String)> {
    let item = inventory(ws, project)
        .into_iter()
        .find(|it| it.get("id").and_then(Value::as_str) == Some(skill_id))
        .ok_or_else(|| HarnessError::not_found("该技能已关闭或不可用"))?;
    if item.get("enabled").and_then(Value::as_bool) != Some(true)
        || item.get("shadowed").and_then(Value::as_bool) == Some(true)
    {
        return Err(HarnessError::not_found("该技能已关闭或不可用"));
    }
    let root = PathBuf::from(item["path"].as_str().unwrap_or(""));
    let skill_md = root.join("SKILL.md");
    if root.is_symlink() || !skill_md.is_file() || skill_md.is_symlink() {
        return Err(HarnessError::new("仅支持包含 SKILL.md 的本地技能目录"));
    }
    let root_canon = fs::canonicalize(&root)?;
    let skill_name = item["name"].as_str().unwrap_or("skill");
    let is_builtin = item.get("scope").and_then(Value::as_str) == Some("builtin");

    let mut hashes = Map::new();
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zw = ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for rel in collect_skill_files(&root)? {
            let has_hidden = rel
                .components()
                .any(|c| c.as_os_str().to_str().is_some_and(|s| s.starts_with('.')));
            if has_hidden || exclude_from_share(&rel) {
                continue;
            }
            let src = root.join(&rel);
            let src_canon = fs::canonicalize(&src)?;
            let rel_posix = rel.to_string_lossy().replace('\\', "/");
            if !src_canon.starts_with(&root_canon) || rel_posix.contains('\\') {
                return Err(HarnessError::new("技能目录包含异常路径"));
            }
            let member_name = format!("{skill_name}/{rel_posix}");
            let mut data = fs::read(&src)?;
            hashes.insert(member_name.clone(), json!(fingerprint_bytes(&data)));
            if is_builtin && rel == Path::new("SKILL.md") {
                let instructions = agent_instructions(ws, &item)?;
                hashes.insert("agent".into(), json!(fingerprint_bytes(&instructions)));
                if for_agent {
                    data = instructions;
                }
            }
            zw.start_file(&member_name, opts)
                .map_err(|e| HarnessError::new(format!("写入技能包失败: {e}")))?;
            zw.write_all(&data)?;
        }
        zw.finish()
            .map_err(|e| HarnessError::new(format!("完成技能包失败: {e}")))?;
    }
    let bytes = buf.into_inner();
    if bytes.len() > SKILL_SIZE_LIMIT {
        return Err(HarnessError::new("技能包过大"));
    }
    let digest = fingerprint_json(&hashes)?;
    Ok((item, bytes, digest))
}

fn url_encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn issue_skill_link(
    ws: &Workspace,
    project: Option<ProjectPaths>,
    skill_id: &str,
    port: u16,
) -> HarnessResult<Value> {
    let (item, _, digest) = build_skill_archive(ws, project.as_ref(), skill_id, true)?;
    revoke_links(Some(skill_id), false);
    let key = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let name = item["name"].as_str().unwrap_or("skill");
    let encoded_name = url_encode_segment(name);
    let url = format!("http://127.0.0.1:{port}/skills/{encoded_name}/{key}.zip");
    let external = item.get("scope").and_then(Value::as_str) != Some("builtin");
    let mut map = link_store().lock().unwrap();
    while map.len() >= 64 {
        if let Some(first_key) = map.keys().next().cloned() {
            map.remove(&first_key);
        }
    }
    map.insert(
        key,
        SkillLink {
            ws_root: ws.root.clone(),
            project,
            skill_id: skill_id.to_string(),
            external,
            digest,
            url: url.clone(),
            expires: Instant::now() + Duration::from_secs(LINK_TTL_SECS),
        },
    );
    Ok(json!({
        "url": url,
        "text": format!("下载并安装此Skill {url}"),
        "expires_in": LINK_TTL_SECS,
    }))
}

pub fn download_skill_archive(
    ws: &Workspace,
    name: &str,
    key: &str,
    port: u16,
) -> HarnessResult<Vec<u8>> {
    revoke_links(None, false);
    let expected_url = format!(
        "http://127.0.0.1:{port}/skills/{}/{key}.zip",
        url_encode_segment(name)
    );
    let link_opt = {
        let map = link_store().lock().unwrap();
        map.get(key).cloned()
    };
    let Some(link) = link_opt else {
        return Err(HarnessError::not_found("技能链接无效或已过期，请重新生成"));
    };
    if link.ws_root != ws.root || link.url != expected_url {
        return Err(HarnessError::not_found("技能链接无效或已过期，请重新生成"));
    }
    let (_, bytes, digest) =
        build_skill_archive(ws, link.project.as_ref(), &link.skill_id, true).map_err(|e| {
            link_store().lock().unwrap().remove(key);
            e
        })?;
    if digest != link.digest {
        link_store().lock().unwrap().remove(key);
        return Err(HarnessError::not_found("技能链接无效或已过期，请重新生成"));
    }
    Ok(bytes)
}
