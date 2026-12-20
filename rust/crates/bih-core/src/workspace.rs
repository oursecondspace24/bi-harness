//! Multi-project workspace & folder-first path resolution mirroring `bi_harness.core.workspace`.

use crate::errors::{HarnessError, HarnessResult};
use crate::global_config::{
    existing_home, list_recent_workspaces, make_folder_id, record_recent_workspace,
};
use crate::storage::{fingerprint_json, replace_json};
use chrono::{SecondsFormat, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};

fn project_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$").unwrap())
}

fn hex32_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-f]{32}$").unwrap())
}

fn hex24_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-f]{24}$").unwrap())
}

fn standalone_pid_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^fld_([0-9a-f]{24})_[0-9a-f]{8}$").unwrap())
}

pub fn utc_now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, false)
}

pub fn expand_tilde(path: &Path) -> PathBuf {
    if let Ok(rest) = path.strip_prefix("~") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    path.to_path_buf()
}

pub fn find_workspace_root(start: Option<&Path>) -> PathBuf {
    if let Ok(env_root) = std::env::var("BIH_WORKSPACE") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            let expanded = expand_tilde(Path::new(trimmed));
            return fs::canonicalize(&expanded).unwrap_or(expanded);
        }
    }
    let cur = start
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let resolved = fs::canonicalize(&cur).unwrap_or(cur);
    for candidate in resolved.ancestors() {
        if candidate.join("shared").join("INDEX.md").exists()
            || (candidate.join("pyproject.toml").exists()
                && candidate.join("src").join("bi_harness").exists())
        {
            return candidate.to_path_buf();
        }
    }
    resolved
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectLayout {
    Legacy,
    Folder,
}

impl ProjectLayout {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Folder => "folder",
        }
    }
}

pub fn detect_folder_layout(folder_path: &Path) -> ProjectLayout {
    if folder_path.join(".bih").is_dir() {
        return ProjectLayout::Folder;
    }
    if let Ok(raw) = fs::read_to_string(folder_path.join("state.json")) {
        if let Ok(state) = serde_json::from_str::<Value>(&raw) {
            let has_pid = state
                .get("project_id")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
            let phase_ok = matches!(
                state.get("phase").and_then(Value::as_str),
                Some("phase_1_discovery" | "phase_2_modeling")
            );
            if has_pid && phase_ok {
                return ProjectLayout::Legacy;
            }
        }
    }
    ProjectLayout::Folder
}

fn read_extra_roots(folder_path: &Path, layout: ProjectLayout) -> Vec<PathBuf> {
    let st_path = match layout {
        ProjectLayout::Folder => folder_path.join(".bih").join("state.json"),
        ProjectLayout::Legacy => folder_path.join("state.json"),
    };
    let Ok(raw) = fs::read_to_string(&st_path) else {
        return Vec::new();
    };
    let Ok(state) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(arr) = state.get("extra_dirs").and_then(Value::as_array) else {
        return Vec::new();
    };
    let root_canon = fs::canonicalize(folder_path).unwrap_or_else(|_| folder_path.to_path_buf());
    let mut out = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            let p = expand_tilde(Path::new(s));
            if let Ok(canon) = fs::canonicalize(&p) {
                if canon.is_dir() && canon != root_canon {
                    out.push(canon);
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct ProjectPaths {
    pub project_id: String,
    pub root: PathBuf,
    pub workspace_root: PathBuf,
    pub layout: ProjectLayout,
    pub extra_roots: Vec<PathBuf>,
    pub document_id: String,
    pub model_stage: bool,
}

impl ProjectPaths {
    pub fn runtime_dir(&self) -> PathBuf {
        match self.layout {
            ProjectLayout::Folder => self.root.join(".bih"),
            ProjectLayout::Legacy => self.root.clone(),
        }
    }

    pub fn document_dir(&self) -> PathBuf {
        if self.document_id.is_empty() {
            self.runtime_dir()
        } else {
            self.runtime_dir().join("documents").join(&self.document_id)
        }
    }

    pub fn snapshot_id(&self) -> String {
        if self.document_id.is_empty() {
            return String::new();
        }
        let meta_path = self.document_dir().join("local.json");
        if let Ok(raw) = fs::read_to_string(meta_path) {
            if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
                if let Some(sid) = meta.get("snapshot_id").and_then(Value::as_str) {
                    if hex32_re().is_match(sid) {
                        return sid.to_string();
                    }
                }
            }
        }
        String::new()
    }

    pub fn model_dir(&self) -> PathBuf {
        let sid = self.snapshot_id();
        if sid.is_empty() {
            self.document_dir()
        } else {
            self.document_dir().join(format!("model-{sid}"))
        }
    }

    pub fn duckdb_path(&self) -> PathBuf {
        let sid = self.snapshot_id();
        if sid.is_empty() {
            self.document_dir().join("workspace.duckdb")
        } else {
            self.document_dir().join(format!("snapshot-{sid}.duckdb"))
        }
    }

    pub fn scratch_duckdb_path(&self) -> PathBuf {
        self.document_dir().join("scratch.duckdb")
    }

    pub fn state_path(&self) -> PathBuf {
        self.runtime_dir().join("state.json")
    }

    pub fn decisions_path(&self) -> PathBuf {
        self.runtime_dir().join("decisions.json")
    }

    pub fn page_path(&self) -> PathBuf {
        self.document_dir().join("page.json")
    }

    pub fn lineage_path(&self) -> PathBuf {
        self.model_dir().join("lineage.json")
    }

    pub fn metric_tree_path(&self) -> PathBuf {
        self.runtime_dir().join("metric_tree.json")
    }

    pub fn views_dir(&self) -> PathBuf {
        self.model_dir().join("views")
    }

    pub fn catalog_dir(&self) -> PathBuf {
        self.root.join("catalog")
    }

    pub fn scripts_dir(&self) -> PathBuf {
        self.root.join("scripts")
    }

    pub fn local_skills_dir(&self) -> PathBuf {
        self.root.join("skills")
    }

    pub fn insights_dir(&self) -> PathBuf {
        self.root.join("insights")
    }

    pub fn docs_dir(&self) -> PathBuf {
        self.root.join("docs")
    }

    pub fn artifacts_dir(&self) -> PathBuf {
        self.runtime_dir().join("artifacts")
    }

    pub fn exports_dir(&self) -> PathBuf {
        match self.layout {
            ProjectLayout::Folder => self.root.join("exports"),
            ProjectLayout::Legacy => self.artifacts_dir().join("exports"),
        }
    }

    pub fn runs_log_path(&self) -> PathBuf {
        self.runtime_dir().join("runs.jsonl")
    }

    pub fn patch_lock_path(&self) -> PathBuf {
        self.runtime_dir().join("patch_lock.json")
    }

    pub fn chat_history_path(&self) -> PathBuf {
        self.runtime_dir().join("chat_history.json")
    }

    pub fn sources_dir(&self) -> PathBuf {
        self.document_dir().join("sources")
    }

    pub fn sources_manifest_path(&self) -> PathBuf {
        self.sources_dir().join("sources_manifest.json")
    }

    pub fn assets_dir(&self) -> PathBuf {
        self.runtime_dir().join("assets")
    }

    pub fn images_dir(&self) -> PathBuf {
        self.assets_dir().join("images")
    }

    pub fn assets_manifest_path(&self) -> PathBuf {
        self.assets_dir().join("assets_manifest.json")
    }

    pub fn explore_dir(&self) -> PathBuf {
        self.runtime_dir().join("explore")
    }

    pub fn explore_cards_path(&self) -> PathBuf {
        self.explore_dir().join("cards.json")
    }

    pub fn memory_dir(&self) -> PathBuf {
        let home = self.runtime_dir().join("memory");
        if self.layout != ProjectLayout::Folder || home.exists() || !self.state_path().is_file() {
            return home;
        }
        if let Ok(raw) = fs::read_to_string(self.state_path()) {
            if let Ok(state) = serde_json::from_str::<Value>(&raw) {
                if state.get("memory_layout").is_none() {
                    if let Some(spid) = state.get("project_id").and_then(Value::as_str) {
                        let old = self.root.join("memory");
                        let old_md = old.join("MEMORY.md");
                        if !old.is_symlink() && !old_md.is_symlink() && old_md.is_file() {
                            if let Ok(text) = fs::read_to_string(&old_md) {
                                let header: String = text.chars().take(4096).collect();
                                if header.starts_with("# Project Memory — ")
                                    && header.lines().any(|l| {
                                        l == format!("- **Project ID**: `{spid}`")
                                            || l == format!("- **Project ID**: `{}`", self.project_id)
                                    })
                                {
                                    return old;
                                }
                            }
                        }
                    }
                }
            }
        }
        home
    }

    pub fn memory_md_path(&self) -> PathBuf {
        self.memory_dir().join("MEMORY.md")
    }

    pub fn calibers_path(&self) -> PathBuf {
        self.memory_dir().join("calibers.json")
    }

    pub fn memory_notes_dir(&self) -> PathBuf {
        self.memory_dir().join("notes")
    }

    pub fn is_initialized(&self) -> bool {
        self.state_path().exists()
    }

    pub fn with_document(&self, document_id: impl Into<String>) -> Self {
        let mut next = self.clone();
        next.document_id = document_id.into();
        next
    }

    pub fn all_roots(&self) -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for p in std::iter::once(&self.root).chain(self.extra_roots.iter()) {
            let expanded = expand_tilde(p);
            if let Ok(resolved) = fs::canonicalize(&expanded) {
                if resolved.is_dir() && seen.insert(resolved.clone()) {
                    out.push(resolved);
                }
            }
        }
        out
    }
}

fn project_metadata(path: &Path) -> Value {
    if path.is_file() && !path.is_symlink() {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(v @ Value::Object(_)) = serde_json::from_str::<Value>(&raw) {
                return v;
            }
        }
    }
    json!({})
}

fn standalone_files_in_root(root: &Path) -> Vec<(Value, PathBuf)> {
    let mut out = Vec::new();
    let Some(rname) = root.file_name().and_then(|n| n.to_str()) else {
        return out;
    };
    if !hex24_re().is_match(rname) {
        return out;
    }
    let runtime = root.join(".bih");
    let docs = runtime.join("documents");
    if root.parent().is_some_and(Path::is_symlink)
        || root.is_symlink()
        || runtime.is_symlink()
        || docs.is_symlink()
    {
        return out;
    }
    let state = project_metadata(&runtime.join("state.json"));
    let pid = make_folder_id(root);
    if state.get("project_id").and_then(Value::as_str) != Some(pid.as_str())
        || state.get("layout").and_then(Value::as_str) != Some("folder")
    {
        return out;
    }
    let Ok(entries) = fs::read_dir(&docs) else {
        return out;
    };
    let mut folders: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    folders.sort();
    for folder in folders {
        let Some(fname) = folder.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !hex32_re().is_match(fname) || folder.is_symlink() || folder.join(".creating").exists() {
            continue;
        }
        let local = project_metadata(&folder.join("local.json"));
        let Some(path_str) = local.get("path").and_then(Value::as_str) else {
            continue;
        };
        let p = PathBuf::from(path_str);
        let is_bihx = p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("bihx"));
        if is_bihx && folder.join("page.json").is_file() {
            let title = p.file_name().and_then(|n| n.to_str()).unwrap_or(fname);
            out.push((
                json!({
                    "project_id": pid,
                    "title": title,
                    "layout": "folder",
                    "standalone": true,
                    "document_id": fname,
                    "phase": state.get("phase").and_then(Value::as_str).unwrap_or("phase_1_discovery"),
                }),
                p,
            ));
        }
    }
    out
}

pub fn standalone_files() -> Vec<(PathBuf, Value, PathBuf)> {
    let mut out = Vec::new();
    let folder = existing_home().join("standalone");
    if folder.is_symlink() || !folder.is_dir() {
        return out;
    }
    let Ok(entries) = fs::read_dir(&folder) else {
        return out;
    };
    let mut roots: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    roots.sort();
    for root in roots {
        for (info, path) in standalone_files_in_root(&root) {
            out.push((root.clone(), info, path));
        }
    }
    out
}

pub fn standalone_home(file: &Path) -> PathBuf {
    let hash = fingerprint_json(&json!(file.to_string_lossy()))
        .unwrap_or_else(|_| crate::storage::fingerprint_bytes(file.to_string_lossy().as_bytes()));
    let original = existing_home().join("standalone").join(&hash[..24]);
    if original.is_dir()
        && standalone_files_in_root(&original)
            .iter()
            .any(|(_, p)| p == file)
    {
        return original;
    }
    let matches: HashSet<PathBuf> = standalone_files()
        .into_iter()
        .filter(|(_, _, p)| p == file)
        .map(|(root, _, _)| root)
        .collect();
    if matches.len() == 1 {
        matches.into_iter().next().unwrap()
    } else {
        original
    }
}

pub fn is_standalone_root(root: &Path) -> bool {
    root.parent() == Some(&existing_home().join("standalone"))
}

pub fn ensure_project_runtime_initialized(
    p: &ProjectPaths,
    title: Option<&str>,
    description: &str,
) -> HarnessResult<()> {
    fs::create_dir_all(&p.root)?;
    fs::create_dir_all(p.runtime_dir())?;
    fs::create_dir_all(p.artifacts_dir())?;
    fs::create_dir_all(p.sources_dir())?;
    fs::create_dir_all(p.images_dir())?;
    fs::create_dir_all(p.explore_dir())?;
    if p.layout != ProjectLayout::Folder {
        fs::create_dir_all(p.memory_notes_dir())?;
    }

    if p.layout == ProjectLayout::Folder {
        let gi = p.runtime_dir().join(".gitignore");
        if !gi.exists() {
            fs::write(
                gi,
                "# BI Harness local runtime artifacts (safe to ignore in Git)\n\
                 *.duckdb*\nruns.jsonl\nchat_history.json\npatch_lock.json\n\
                 .studio-runtime/\nartifacts/\nsessions/\ndocuments/\nmemory/\n",
            )?;
        }
    } else {
        fs::create_dir_all(p.views_dir())?;
        fs::create_dir_all(p.insights_dir())?;
    }

    let now = utc_now_iso();
    if !p.state_path().exists() {
        let fallback_title = p
            .root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&p.project_id);
        let mut state = json!({
            "project_id": p.project_id,
            "title": title.unwrap_or(fallback_title),
            "description": description,
            "phase": "phase_1_discovery",
            "layout": p.layout.as_str(),
            "folder_path": p.root.to_string_lossy(),
            "inherit_global_calibers": true,
            "permission_mode": "inherit",
            "enabled_skills": [],
            "created_at": now,
            "updated_at": now,
            "gate_request": null,
            "history": [{"at": now, "event": "project_initialized", "phase": "phase_1_discovery"}],
        });
        if p.layout == ProjectLayout::Folder {
            state["memory_layout"] = json!("runtime");
        }
        replace_json(&p.state_path(), &state)?;
    }

    if !p.lineage_path().exists() {
        replace_json(
            &p.lineage_path(),
            &json!({"nodes": [], "edges": [], "updated_at": now}),
        )?;
    }

    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSummary {
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub phase: String,
    pub layout: String,
    pub folder_path: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct Workspace {
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub projects_dir: PathBuf,
    pub shared_dir: PathBuf,
    pub skills_dir: PathBuf,
    pub prompts_dir: PathBuf,
    pub active_project_file: PathBuf,
    pub server_meta_file: PathBuf,
    /// Restrict external document sources when embedded in a Platform workspace.
    pub source_root: Option<PathBuf>,
    folder_registry: Arc<RwLock<HashMap<String, PathBuf>>>,
}

impl Workspace {
    pub fn new(root: Option<&Path>) -> Self {
        let ws_root = find_workspace_root(root);
        let data_dir = std::env::var("BIH_DATA_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|s| {
                let p = expand_tilde(Path::new(&s));
                fs::canonicalize(&p).unwrap_or(p)
            })
            .unwrap_or_else(|| ws_root.clone());
        let shared_dir = data_dir.join("shared");
        if data_dir != ws_root {
            let _ = fs::create_dir_all(&shared_dir);
            for file in ["INDEX.md", "macros.sql"] {
                let dest = shared_dir.join(file);
                let src = ws_root.join("shared").join(file);
                if !dest.exists() && src.is_file() {
                    let _ = fs::copy(&src, &dest);
                }
            }
        }
        let projects_dir = data_dir.join("projects");
        let skills_dir = ws_root.join("skills");
        let prompts_dir = ws_root.join("prompts");
        let active_project_file = data_dir.join(".bih_active_project");
        let server_meta_file = data_dir.join(".bih_server.json");
        Self {
            root: ws_root,
            data_dir,
            projects_dir,
            shared_dir,
            skills_dir,
            prompts_dir,
            active_project_file,
            server_meta_file,
            source_root: None,
            folder_registry: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn validate_project_id(project_id: &str) -> HarnessResult<()> {
        if !project_id_re().is_match(project_id) {
            return Err(HarnessError::new(format!(
                "Invalid project_id '{project_id}'. Must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{{0,63}}$."
            )));
        }
        Ok(())
    }

    pub fn init_project(
        &self,
        project_id: &str,
        title: Option<&str>,
        description: &str,
    ) -> HarnessResult<ProjectPaths> {
        Self::validate_project_id(project_id)?;
        fs::create_dir_all(&self.projects_dir)?;
        fs::create_dir_all(&self.shared_dir)?;
        let root = self.projects_dir.join(project_id);
        let paths = ProjectPaths {
            project_id: project_id.to_string(),
            root,
            workspace_root: self.root.clone(),
            layout: ProjectLayout::Legacy,
            extra_roots: Vec::new(),
            document_id: String::new(),
            model_stage: false,
        };
        ensure_project_runtime_initialized(&paths, title, description)?;
        let _ = fs::write(&self.active_project_file, project_id.trim());
        Ok(paths)
    }

    pub fn resolve_project_id(&self, explicit: Option<&str>) -> HarnessResult<String> {
        if let Some(pid) = explicit.filter(|s| !s.is_empty()) {
            Self::validate_project_id(pid)?;
            return Ok(pid.to_string());
        }
        if let Ok(env_p) = std::env::var("BIH_PROJECT") {
            let pid = env_p.trim();
            if !pid.is_empty() {
                Self::validate_project_id(pid)?;
                return Ok(pid.to_string());
            }
        }
        if let Ok(raw) = fs::read_to_string(&self.active_project_file) {
            let pid = raw.trim();
            if !pid.is_empty() {
                return Ok(pid.to_string());
            }
        }
        let projects = self.list_projects();
        if projects.len() == 1 {
            return Ok(projects[0].project_id.clone());
        }
        Err(HarnessError::not_found(
            "No active project selected. Run `bih project init <id>` or pass `--project <id>`.",
        ))
    }

    pub fn open_folder(
        &self,
        folder_path: &Path,
        initialize: bool,
    ) -> HarnessResult<ProjectPaths> {
        self.open_folder_opts(folder_path, initialize, true)
    }

    pub fn open_folder_opts(
        &self,
        folder_path: &Path,
        initialize: bool,
        record_recent: bool,
    ) -> HarnessResult<ProjectPaths> {
        let expanded = expand_tilde(folder_path);
        let resolved = fs::canonicalize(&expanded).map_err(|_| {
            HarnessError::not_found(format!("Directory does not exist: {}", folder_path.display()))
        })?;
        if !resolved.is_dir() {
            return Err(HarnessError::new(format!(
                "路径不是目录: {}",
                resolved.display()
            )));
        }

        // Preserve canonical project_id if under workspace projects/<id>
        let mut pid = make_folder_id(&resolved);
        if let Ok(pdir_canon) = fs::canonicalize(&self.projects_dir) {
            if let Ok(rel) = resolved.strip_prefix(&pdir_canon) {
                let comps: Vec<_> = rel.components().collect();
                if comps.len() == 1 {
                    if let Some(name) = comps[0].as_os_str().to_str() {
                        if project_id_re().is_match(name) {
                            pid = name.to_string();
                        }
                    }
                }
            }
        }

        let layout = detect_folder_layout(&resolved);
        let extra_roots = read_extra_roots(&resolved, layout);
        let paths = ProjectPaths {
            project_id: pid.clone(),
            root: resolved.clone(),
            workspace_root: self.root.clone(),
            layout,
            extra_roots,
            document_id: String::new(),
            model_stage: false,
        };
        if let Ok(mut reg) = self.folder_registry.write() {
            reg.insert(pid.clone(), resolved.clone());
        }
        if initialize && !paths.is_initialized() {
            ensure_project_runtime_initialized(&paths, None, "")?;
        }
        if record_recent {
            let mut phase = "phase_1_discovery".to_string();
            let mut title = resolved
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&pid)
                .to_string();
            if paths.state_path().is_file() {
                if let Ok(raw) = fs::read_to_string(paths.state_path()) {
                    if let Ok(st) = serde_json::from_str::<Value>(&raw) {
                        if let Some(ph) = st.get("phase").and_then(Value::as_str) {
                            phase = ph.to_string();
                        }
                        if let Some(t) = st.get("title").and_then(Value::as_str) {
                            title = t.to_string();
                        }
                    }
                }
            }
            record_recent_workspace(&pid, &resolved, &title, layout.as_str(), &phase);
        }
        Ok(paths)
    }

    pub fn create_multi_dir_workspace(
        &self,
        title: &str,
        dirs: &[String],
        description: &str,
    ) -> HarnessResult<ProjectPaths> {
        if dirs.is_empty() {
            return Err(HarnessError::new("请至少选择一个本地目录作为主工作目录。"));
        }
        let mut resolved_dirs = Vec::new();
        let mut seen = HashSet::new();
        for raw in dirs {
            let p = expand_tilde(Path::new(raw));
            let canon = fs::canonicalize(&p)
                .map_err(|_| HarnessError::not_found(format!("Directory does not exist: {raw}")))?;
            if !canon.is_dir() {
                return Err(HarnessError::not_found(format!(
                    "Directory does not exist: {}",
                    canon.display()
                )));
            }
            if seen.insert(canon.clone()) {
                resolved_dirs.push(canon);
            }
        }
        let primary = resolved_dirs[0].clone();
        let extras = resolved_dirs[1..].to_vec();
        let mut proj = self.open_folder_opts(&primary, true, false)?;
        let mut st_data: Value = serde_json::from_str(&fs::read_to_string(proj.state_path())?)?;
        if let Some(obj) = st_data.as_object_mut() {
            if !title.trim().is_empty() {
                obj.insert("title".into(), json!(title.trim()));
            }
            if !description.trim().is_empty() {
                obj.insert("description".into(), json!(description.trim()));
            }
            obj.insert(
                "extra_dirs".into(),
                json!(extras
                    .iter()
                    .map(|p| p.to_string_lossy().to_string())
                    .collect::<Vec<_>>()),
            );
            obj.insert("updated_at".into(), json!(utc_now_iso()));
        }
        replace_json(&proj.state_path(), &st_data)?;
        let disp_title = st_data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_else(|| primary.file_name().and_then(|n| n.to_str()).unwrap_or(""));
        let phase = st_data
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("phase_1_discovery");
        record_recent_workspace(&proj.project_id, &primary, disp_title, proj.layout.as_str(), phase);
        proj.extra_roots = extras;
        Ok(proj)
    }

    pub fn update_extra_dirs(
        &self,
        project: &ProjectPaths,
        extra_dirs: &[String],
    ) -> HarnessResult<ProjectPaths> {
        ensure_project_runtime_initialized(project, None, "")?;
        let root_canon =
            fs::canonicalize(&project.root).unwrap_or_else(|_| project.root.clone());
        let mut seen = HashSet::from([root_canon]);
        let mut clean = Vec::new();
        for raw in extra_dirs {
            let p = expand_tilde(Path::new(raw));
            if let Ok(canon) = fs::canonicalize(&p) {
                if canon.is_dir() && seen.insert(canon.clone()) {
                    clean.push(canon);
                }
            }
        }
        let mut st: Value = serde_json::from_str(&fs::read_to_string(project.state_path())?)?;
        if let Some(obj) = st.as_object_mut() {
            obj.insert(
                "extra_dirs".into(),
                json!(clean
                    .iter()
                    .map(|p| p.to_string_lossy().to_string())
                    .collect::<Vec<_>>()),
            );
            obj.insert("updated_at".into(), json!(utc_now_iso()));
        }
        replace_json(&project.state_path(), &st)?;
        let mut updated = project.clone();
        updated.extra_roots = clean;
        Ok(updated)
    }

    pub fn get_project(&self, project_id: &str) -> HarnessResult<ProjectPaths> {
        self.get_project_opt(Some(project_id))
    }

    pub fn get_project_opt(&self, project_id: Option<&str>) -> HarnessResult<ProjectPaths> {
        let pid = self.resolve_project_id(project_id)?;

        // 1. In-memory opened-folder registry
        if let Ok(reg) = self.folder_registry.read() {
            if let Some(target) = reg.get(&pid) {
                if target.is_dir() {
                    let layout = detect_folder_layout(target);
                    return Ok(ProjectPaths {
                        project_id: pid,
                        root: target.clone(),
                        workspace_root: self.root.clone(),
                        layout,
                        extra_roots: read_extra_roots(target, layout),
                        document_id: String::new(),
                        model_stage: false,
                    });
                }
            }
        }

        // 2. Standard projects/<pid>
        let legacy_root = self.projects_dir.join(&pid);
        if legacy_root.is_dir() {
            let layout = detect_folder_layout(&legacy_root);
            return Ok(ProjectPaths {
                project_id: pid,
                root: legacy_root.clone(),
                workspace_root: self.root.clone(),
                layout,
                extra_roots: read_extra_roots(&legacy_root, layout),
                document_id: String::new(),
                model_stage: false,
            });
        }

        // 3. Standalone BIHX runtime lookup without directory scan
        if let Some(caps) = standalone_pid_re().captures(&pid) {
            let target = existing_home().join("standalone").join(&caps[1]);
            if let Some((info, _)) = standalone_files_in_root(&target).into_iter().next() {
                if info.get("project_id").and_then(Value::as_str) == Some(pid.as_str()) {
                    if let Ok(mut reg) = self.folder_registry.write() {
                        reg.insert(pid.clone(), target.clone());
                    }
                    return Ok(ProjectPaths {
                        project_id: pid,
                        root: target.clone(),
                        workspace_root: self.root.clone(),
                        layout: ProjectLayout::Folder,
                        extra_roots: read_extra_roots(&target, ProjectLayout::Folder),
                        document_id: String::new(),
                        model_stage: false,
                    });
                }
            }
        }

        // 4. Fallback to recent_workspaces.json
        for w in list_recent_workspaces() {
            if w.get("folder_id").and_then(Value::as_str) == Some(pid.as_str())
                && w.get("exists").and_then(Value::as_bool) == Some(true)
            {
                if let Some(path_str) = w.get("path").and_then(Value::as_str) {
                    let p = PathBuf::from(path_str);
                    let resolved = fs::canonicalize(&p).unwrap_or(p);
                    if resolved.is_dir() {
                        if let Ok(mut reg) = self.folder_registry.write() {
                            reg.insert(pid.clone(), resolved.clone());
                        }
                        let layout = detect_folder_layout(&resolved);
                        return Ok(ProjectPaths {
                            project_id: pid,
                            root: resolved.clone(),
                            workspace_root: self.root.clone(),
                            layout,
                            extra_roots: read_extra_roots(&resolved, layout),
                            document_id: String::new(),
                            model_stage: false,
                        });
                    }
                }
            }
        }

        Err(HarnessError::not_found(format!(
            "Project or folder '{pid}' does not exist."
        )))
    }

    /// Lightweight CLI/MCP listing (legacy projects + recent folders + standalone BIHX boards).
    pub fn discover_projects(&self) -> Vec<Value> {
        let active = fs::read_to_string(&self.active_project_file)
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let mut items: Vec<(String, Value)> = Vec::new();
        let mut seen_pids = HashSet::new();
        let mut seen_roots = HashSet::new();

        let mut add = |root: PathBuf, mut info: Value| {
            let pid = info
                .get("project_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !pid.is_empty() && !seen_pids.contains(&pid) && !seen_roots.contains(&root) {
                if let Some(obj) = info.as_object_mut() {
                    obj.insert("is_active".into(), json!(pid == active));
                }
                seen_pids.insert(pid.clone());
                seen_roots.insert(root);
                items.push((pid, info));
            }
        };

        if let Ok(entries) = fs::read_dir(&self.projects_dir) {
            let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            dirs.sort();
            for dir in dirs {
                let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !project_id_re().is_match(name) || dir.is_symlink() {
                    continue;
                }
                let state = project_metadata(&dir.join("state.json"));
                if state.get("project_id").and_then(Value::as_str) == Some(name) {
                    let canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                    add(
                        canon,
                        json!({
                            "project_id": name,
                            "title": state.get("title").and_then(Value::as_str).unwrap_or(name),
                            "phase": state.get("phase").and_then(Value::as_str).unwrap_or("phase_1_discovery"),
                            "layout": "legacy",
                            "standalone": false,
                        }),
                    );
                }
            }
        }

        let home = existing_home();
        let standalone_dir = home.join("standalone");
        if home.is_dir() {
            for record in list_recent_workspaces() {
                let Some(pid) = record.get("folder_id").and_then(Value::as_str) else {
                    continue;
                };
                if !project_id_re().is_match(pid)
                    || record.get("exists").and_then(Value::as_bool) != Some(true)
                {
                    continue;
                }
                let Some(path_str) = record.get("path").and_then(Value::as_str) else {
                    continue;
                };
                let p = PathBuf::from(path_str);
                let root = fs::canonicalize(&p).unwrap_or(p);
                if root.parent() != Some(&standalone_dir) {
                    let name = record
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| root.file_name().and_then(|n| n.to_str()))
                        .unwrap_or(pid);
                    add(
                        root.clone(),
                        json!({
                            "project_id": pid,
                            "title": name,
                            "phase": record.get("phase").and_then(Value::as_str).unwrap_or("phase_1_discovery"),
                            "layout": record.get("layout").and_then(Value::as_str).unwrap_or("folder"),
                            "standalone": false,
                        }),
                    );
                }
            }
        }
        if !standalone_dir.is_symlink() && standalone_dir.is_dir() {
            if let Ok(entries) = fs::read_dir(&standalone_dir) {
                let mut roots: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
                roots.sort();
                for root in roots {
                    if let Some((info, _)) = standalone_files_in_root(&root).into_iter().next() {
                        add(root, info);
                    }
                }
            }
        }

        items.into_iter().map(|(_, v)| v).collect()
    }

    pub fn list_projects(&self) -> Vec<ProjectSummary> {
        let mut out = Vec::new();
        if let Ok(entries) = fs::read_dir(&self.projects_dir) {
            let mut dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            for dir in dirs {
                let Some(pid) = dir.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !project_id_re().is_match(pid) {
                    continue;
                }
                let layout = detect_folder_layout(&dir);
                let state_path = match layout {
                    ProjectLayout::Folder => dir.join(".bih").join("state.json"),
                    ProjectLayout::Legacy => dir.join("state.json"),
                };
                if !state_path.is_file() {
                    continue;
                }
                let state: Value = fs::read_to_string(&state_path)
                    .ok()
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(Value::Null);
                out.push(ProjectSummary {
                    project_id: pid.to_string(),
                    title: state
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(pid)
                        .to_string(),
                    description: state
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    phase: state
                        .get("phase")
                        .and_then(Value::as_str)
                        .unwrap_or("phase_1_discovery")
                        .to_string(),
                    layout: layout.as_str().to_string(),
                    folder_path: dir.to_string_lossy().to_string(),
                    updated_at: state
                        .get("updated_at")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                });
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_and_list_legacy_project() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(dir.path()));
        let proj = ws
            .init_project("sales_q4", Some("Q4 销售分析"), "desc")
            .unwrap();
        assert_eq!(proj.project_id, "sales_q4");
        assert!(proj.state_path().is_file());
        assert!(proj.lineage_path().is_file());

        let listed = ws.list_projects();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].project_id, "sales_q4");
        assert_eq!(listed[0].title, "Q4 销售分析");
        assert_eq!(listed[0].phase, "phase_1_discovery");
    }

    #[test]
    fn open_folder_uses_dot_bih_runtime_layout() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("my_analysis");
        fs::create_dir_all(&folder).unwrap();
        let ws = Workspace::new(Some(dir.path()));
        let proj = ws.open_folder_opts(&folder, true, false).unwrap();
        assert_eq!(proj.layout, ProjectLayout::Folder);
        assert!(proj.project_id.starts_with("fld_my_analysis_"));
        assert!(folder.join(".bih").join("state.json").is_file());
        assert!(folder.join(".bih").join(".gitignore").is_file());
    }

    #[test]
    fn invalid_project_id_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(dir.path()));
        assert!(ws.init_project("../escape", None, "").is_err());
        assert!(ws.init_project("", None, "").is_err());
    }
}
