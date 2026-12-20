//! Multi-root directory sandbox (`@alias/`), file CRUD, glob/grep, zero-copy preview,
//! DuckDB SQL execution, and host `python3` execution with sanitized env & matplotlib capture.
//! Mirrors `bi_harness.fs.manager`.

use bih_core::env::sanitized_subprocess_env;
use bih_core::{
    emit_event, fingerprint_bytes, replace_text, HarnessError, HarnessResult, ProjectLayout,
    ProjectPaths, Workspace,
};
use bih_db::conn::{
    list_relations, load_all_macros, open_project_db_opts, query_json, quote_ident,
};
use bih_db::external as ext_adapter;
use bih_db::guard::validate_readonly_query;
use calamine::{open_workbook_auto, Reader};
use duckdb::{AccessMode, Config, Connection};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const SKIP_DIRS: &[&str] = &[
    ".git",
    ".bih",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "dist",
    "target",
    ".DS_Store",
];

const MAX_READ_BYTES: usize = 512 * 1024;

pub struct DirectorySandbox<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

fn classify_file(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "bihx" => "bihx",
        "csv" | "tsv" | "parquet" | "xlsx" | "xls" | "xlsm" | "xlsb" | "ods" | "jsonl"
        | "ndjson" => "data",
        "sql" => "sql",
        "py" => "python",
        "md" | "markdown" | "txt" => "markdown",
        "json" | "yaml" | "yml" | "toml" => "json",
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" => "image",
        "duckdb" | "db" | "sqlite" | "sqlite3" => "db",
        "html" | "htm" => "html",
        _ => "other",
    }
}

impl<'a> DirectorySandbox<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    pub fn mounted_roots(&self) -> Vec<(String, PathBuf)> {
        let mut out = Vec::new();
        let primary =
            fs::canonicalize(&self.project.root).unwrap_or_else(|_| self.project.root.clone());
        out.push(("".to_string(), primary.clone()));
        let mut used_aliases = HashSet::new();
        for extra in &self.project.extra_roots {
            let Ok(canon) = fs::canonicalize(extra) else {
                continue;
            };
            if !canon.is_dir() || canon == primary {
                continue;
            }
            let base = canon
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("dir")
                .to_string();
            let mut alias = base.clone();
            let mut n = 2usize;
            while !used_aliases.insert(alias.clone()) {
                alias = format!("{base}_{n}");
                n += 1;
            }
            out.push((alias, canon));
        }
        out
    }

    pub fn rel_posix(&self, target: &Path) -> String {
        let canon = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        for (alias, root) in self.mounted_roots() {
            if let Ok(rel) = canon.strip_prefix(&root) {
                let s = rel.to_string_lossy().replace('\\', "/");
                if alias.is_empty() {
                    return s;
                } else if s.is_empty() {
                    return format!("@{alias}");
                } else {
                    return format!("@{alias}/{s}");
                }
            }
        }
        canon.to_string_lossy().replace('\\', "/")
    }

    pub fn resolve_safe_path(&self, raw: &str, allow_root: bool) -> HarnessResult<PathBuf> {
        let trimmed = raw.trim();
        let roots = self.mounted_roots();
        let primary = &roots[0].1;

        if trimmed.is_empty() || trimmed == "." {
            if allow_root {
                return Ok(primary.clone());
            }
            return Err(HarnessError::sandbox_violation("路径不能为空"));
        }

        // Check `@alias/...`
        let (base_root, rel_str) = if let Some(rest) = trimmed.strip_prefix('@') {
            let (alias, sub) = rest.split_once('/').unwrap_or((rest, ""));
            let found = roots
                .iter()
                .find(|(a, _)| a == alias)
                .map(|(_, p)| p)
                .ok_or_else(|| {
                    HarnessError::sandbox_violation(format!("未知附加目录别名：@{alias}"))
                })?;
            if sub.is_empty() && !allow_root {
                return Err(HarnessError::sandbox_violation("路径不能指向根目录"));
            }
            (found.clone(), sub.to_string())
        } else {
            let p = Path::new(trimmed);
            if p.is_absolute() {
                let canon = normalize_lexical(p);
                let canon_real = canonicalize_allowing_nonexistent(&canon)?;
                for (_, root) in &roots {
                    if canon_real == *root {
                        if allow_root {
                            return Ok(canon_real);
                        }
                        return Err(HarnessError::sandbox_violation("路径不能指向根目录"));
                    }
                    if canon_real.starts_with(root) {
                        return Ok(canon_real);
                    }
                }
                return Err(HarnessError::sandbox_violation(format!(
                    "拒绝访问项目目录之外的路径：{trimmed}"
                )));
            }
            (primary.clone(), trimmed.to_string())
        };

        let candidate = base_root.join(&rel_str);
        let resolved = canonicalize_allowing_nonexistent(&candidate)?;
        if resolved == base_root {
            if allow_root {
                return Ok(resolved);
            }
            return Err(HarnessError::sandbox_violation("路径不能指向根目录"));
        }
        if !resolved.starts_with(&base_root) {
            return Err(HarnessError::sandbox_violation(format!(
                "路径越界被拦截：{trimmed}"
            )));
        }
        Ok(resolved)
    }

    pub fn search_paths(&self, q: &str, limit: usize) -> Vec<Value> {
        let query = q.trim().to_ascii_lowercase();
        let mut matches: Vec<(i32, String, Value)> = Vec::new();
        for (alias, root) in self.mounted_roots() {
            let mut stack: Vec<(PathBuf, usize)> = vec![(root.clone(), 0)];
            while let Some((dir, depth)) = stack.pop() {
                if depth > 6 {
                    continue;
                }
                let Ok(entries) = fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let p = entry.path();
                    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if name.starts_with('.') || SKIP_DIRS.contains(&name) {
                        continue;
                    }
                    let is_dir = p.is_dir();
                    let rel = p
                        .strip_prefix(&root)
                        .map(|r| r.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_default();
                    let display = if alias.is_empty() {
                        rel
                    } else {
                        format!("@{alias}/{rel}")
                    };
                    let low_disp = display.to_ascii_lowercase();
                    let low_name = name.to_ascii_lowercase();
                    if query.is_empty() || low_disp.contains(&query) {
                        let score = if low_name.starts_with(&query) {
                            0
                        } else if low_name.contains(&query) {
                            1
                        } else {
                            2
                        };
                        matches.push((
                            score,
                            display.clone(),
                            json!({
                                "path": display,
                                "name": name,
                                "kind": if is_dir { "dir" } else { classify_file(&p) },
                            }),
                        ));
                    }
                    if is_dir && matches.len() < 400 {
                        stack.push((p, depth + 1));
                    }
                }
            }
        }
        matches.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        matches.into_iter().take(limit).map(|(_, _, v)| v).collect()
    }

    pub fn list_tree(&self, include_hidden: bool, max_depth: usize) -> HarnessResult<Value> {
        let roots = self.mounted_roots();
        let mut file_count = 0usize;

        fn walk(
            dir: &Path,
            base: &Path,
            alias: &str,
            depth: usize,
            max_depth: usize,
            include_hidden: bool,
            out: &mut Vec<Value>,
            file_count: &mut usize,
        ) {
            if depth > max_depth || out.len() >= 1500 {
                return;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                return;
            };
            let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            paths.sort_by(|a, b| {
                let da = a.is_dir();
                let db = b.is_dir();
                db.cmp(&da).then_with(|| {
                    a.file_name()
                        .unwrap_or_default()
                        .to_ascii_lowercase()
                        .cmp(&b.file_name().unwrap_or_default().to_ascii_lowercase())
                })
            });
            for p in paths {
                if p.is_symlink() {
                    continue;
                }
                let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if SKIP_DIRS.contains(&name) {
                    continue;
                }
                if !include_hidden && name.starts_with('.') {
                    continue;
                }
                let rel = p
                    .strip_prefix(base)
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                let full_rel = if alias.is_empty() {
                    rel
                } else {
                    format!("@{alias}/{rel}")
                };
                if p.is_dir() {
                    let mut children = Vec::new();
                    walk(
                        &p,
                        base,
                        alias,
                        depth + 1,
                        max_depth,
                        include_hidden,
                        &mut children,
                        file_count,
                    );
                    out.push(json!({
                        "name": name,
                        "path": full_rel,
                        "kind": "dir",
                        "children": children,
                    }));
                } else {
                    *file_count += 1;
                    let meta = fs::metadata(&p).ok();
                    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                    let mtime = meta
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs_f64())
                        .unwrap_or(0.0);
                    let ext = p
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|s| format!(".{}", s.to_ascii_lowercase()))
                        .unwrap_or_default();
                    out.push(json!({
                        "name": name,
                        "path": full_rel,
                        "kind": classify_file(&p),
                        "ext": ext,
                        "size": size,
                        "mtime": mtime,
                    }));
                }
            }
        }

        let mut primary_nodes = Vec::new();
        let mut roots_out = Vec::new();
        for (alias, root) in &roots {
            let mut nodes = Vec::new();
            walk(
                root,
                root,
                alias,
                0,
                max_depth,
                include_hidden,
                &mut nodes,
                &mut file_count,
            );
            let is_primary = alias.is_empty();
            let root_name = if is_primary {
                self.project
                    .root
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string()
            } else {
                alias.clone()
            };
            if is_primary {
                primary_nodes = nodes.clone();
            }
            roots_out.push(json!({
                "alias": alias,
                "name": root_name,
                "path": root.to_string_lossy(),
                "is_primary": is_primary,
                "nodes": nodes,
            }));
        }

        Ok(json!({
            "root": self.project.root.to_string_lossy(),
            "name": self.project.root.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "layout": self.project.layout.as_str(),
            "initialized": self.project.is_initialized(),
            "file_count": file_count,
            "nodes": primary_nodes,
            "roots": roots_out,
            "extra_dirs": self.project.extra_roots.iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
        }))
    }

    pub fn read_file(&self, rel_path: &str) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.is_file() {
            return Err(HarnessError::not_found(format!("文件不存在: {rel_path}")));
        }
        let file = fs::File::open(&target)?;
        let size = file.metadata()?.len();
        let mut raw = Vec::new();
        file.take(MAX_READ_BYTES as u64 + 1).read_to_end(&mut raw)?;
        let truncated = raw.len() > MAX_READ_BYTES || size > MAX_READ_BYTES as u64;
        let editable = !truncated
            && !raw.contains(&0)
            && std::str::from_utf8(&raw).is_ok()
            && !matches!(classify_file(&target), "image" | "db" | "bihx")
            && ext_adapter::ext_lower(&target) != ".pdf";
        let rev = editable.then(|| fingerprint_bytes(&raw));
        let slice = &raw[..raw.len().min(MAX_READ_BYTES)];
        let content = String::from_utf8_lossy(slice).into_owned();
        let lines = content.lines().count();
        Ok(json!({
            "path": self.rel_posix(&target),
            "name": target.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "content": content,
            "revision": rev,
            "bytes": size, "size": size, "editable": editable, "kind": classify_file(&target),
            "lines": lines,
            "truncated": truncated,
        }))
    }

    pub fn write_file(
        &self,
        rel_path: &str,
        content: &str,
        revision: Option<&str>,
        create: bool,
    ) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.exists() && revision.is_some() {
            return Err(HarnessError::revision_conflict(format!(
                "文件已被删除：{rel_path}"
            )));
        }
        if target.exists() {
            if create {
                return Err(HarnessError::revision_conflict(format!(
                    "文件已存在：{rel_path}"
                )));
            }
            if let Some(exp) = revision {
                let cur = fingerprint_bytes(&fs::read(&target)?);
                if cur != exp {
                    return Err(HarnessError::revision_conflict(format!(
                        "文件已被其他窗口修改：{rel_path}"
                    )));
                }
            }
        }
        replace_text(&target, content)?;
        let new_rev = fingerprint_bytes(content.as_bytes());
        let posix = self.rel_posix(&target);
        emit_event(
            self.workspace,
            "files_changed",
            json!({"project_id": self.project.project_id, "path": posix, "action": "write"}),
        );
        Ok(json!({
            "status": "ok",
            "path": posix,
            "revision": new_rev,
            "bytes": content.len(),
        }))
    }

    pub fn edit_file(
        &self,
        rel_path: &str,
        old_text: &str,
        new_text: &str,
        revision: Option<&str>,
    ) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.is_file() {
            return Err(HarnessError::not_found(format!("文件不存在: {rel_path}")));
        }
        let raw = fs::read_to_string(&target)?;
        if let Some(exp) = revision {
            let cur = fingerprint_bytes(raw.as_bytes());
            if cur != exp {
                return Err(HarnessError::revision_conflict(format!(
                    "文件已被其他窗口修改：{rel_path}"
                )));
            }
        }
        if !raw.contains(old_text) {
            return Err(HarnessError::new("未在文件中找到待替换的旧文本片段"));
        }
        let updated = raw.replacen(old_text, new_text, 1);
        replace_text(&target, &updated)?;
        let new_rev = fingerprint_bytes(updated.as_bytes());
        let posix = self.rel_posix(&target);
        emit_event(
            self.workspace,
            "files_changed",
            json!({"project_id": self.project.project_id, "path": posix, "action": "edit"}),
        );
        Ok(json!({
            "status": "ok",
            "path": posix,
            "revision": new_rev,
            "bytes": updated.len(),
        }))
    }

    pub fn preview_diff(&self, rel_path: &str, new_content: &str) -> String {
        let Ok(target) = self.resolve_safe_path(rel_path, false) else {
            return new_content.chars().take(1500).collect();
        };
        if !target.is_file() {
            let preview: String = new_content.chars().take(1200).collect();
            return format!("+++ 新建文件 {rel_path}\n{preview}");
        }
        let old = fs::read_to_string(&target).unwrap_or_default();
        let old_p: String = old.chars().take(600).collect();
        let new_p: String = new_content.chars().take(600).collect();
        format!("--- 原内容 ---\n{old_p}\n+++ 新内容 ---\n{new_p}")
    }

    pub fn mkdir(&self, rel_path: &str) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        fs::create_dir_all(&target)?;
        let posix = self.rel_posix(&target);
        emit_event(
            self.workspace,
            "files_changed",
            json!({"project_id": self.project.project_id, "path": posix, "action": "mkdir"}),
        );
        Ok(json!({"status": "ok", "path": posix}))
    }

    pub fn delete_path(&self, rel_path: &str) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.exists() {
            return Err(HarnessError::not_found(format!("路径不存在: {rel_path}")));
        }
        let posix = self.rel_posix(&target);
        if target.is_dir() {
            fs::remove_dir_all(&target)?;
        } else {
            fs::remove_file(&target)?;
        }
        emit_event(
            self.workspace,
            "files_changed",
            json!({"project_id": self.project.project_id, "path": posix, "action": "delete"}),
        );
        Ok(json!({"status": "ok", "deleted": posix}))
    }

    pub fn glob_files(&self, pattern: &str) -> HarnessResult<Value> {
        let re = glob_to_regex(pattern)?;
        let mut matches = Vec::new();
        for (alias, root) in self.mounted_roots() {
            let mut stack = vec![root.clone()];
            while let Some(dir) = stack.pop() {
                let Ok(entries) = fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let p = entry.path();
                    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if name.starts_with('.') || SKIP_DIRS.contains(&name) {
                        continue;
                    }
                    if p.is_dir() {
                        stack.push(p);
                    } else if let Ok(rel) = p.strip_prefix(&root) {
                        let rel_s = rel.to_string_lossy().replace('\\', "/");
                        if re.is_match(&rel_s) || re.is_match(name) {
                            let full = if alias.is_empty() {
                                rel_s
                            } else {
                                format!("@{alias}/{rel_s}")
                            };
                            matches.push(full);
                            if matches.len() >= 200 {
                                break;
                            }
                        }
                    }
                }
            }
        }
        matches.sort();
        Ok(json!({"pattern": pattern, "matches": matches, "count": matches.len()}))
    }

    pub fn grep_files(&self, query: &str, glob_pattern: &str) -> HarnessResult<Value> {
        let needle = Regex::new(&format!("(?i){}", query))
            .unwrap_or_else(|_| Regex::new(&regex::escape(query)).unwrap());
        let file_re = glob_to_regex(glob_pattern)?;
        let mut hits = Vec::new();
        for (alias, root) in self.mounted_roots() {
            let mut stack = vec![root.clone()];
            while let Some(dir) = stack.pop() {
                if hits.len() >= 200 {
                    break;
                }
                let Ok(entries) = fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let p = entry.path();
                    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if name.starts_with('.') || SKIP_DIRS.contains(&name) {
                        continue;
                    }
                    if p.is_dir() {
                        stack.push(p);
                    } else if p.is_file() {
                        if fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > 2 * 1024 * 1024 {
                            continue;
                        }
                        let rel_s = p
                            .strip_prefix(&root)
                            .map(|r| r.to_string_lossy().replace('\\', "/"))
                            .unwrap_or_default();
                        if glob_pattern != "*"
                            && !file_re.is_match(&rel_s)
                            && !file_re.is_match(name)
                        {
                            continue;
                        }
                        let Ok(text) = fs::read_to_string(&p) else {
                            continue;
                        };
                        let disp = if alias.is_empty() {
                            rel_s
                        } else {
                            format!("@{alias}/{rel_s}")
                        };
                        for (idx, line) in text.lines().enumerate() {
                            if needle.is_match(line) {
                                hits.push(json!({
                                    "path": disp,
                                    "line": idx + 1,
                                    "text": line.chars().take(240).collect::<String>(),
                                }));
                                if hits.len() >= 200 {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(json!({"query": query, "hits": hits, "count": hits.len()}))
    }

    pub fn inspect_duckdb_file(&self, rel_path: &str, table: Option<&str>) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.is_file() {
            return Err(HarnessError::not_found(format!("文件不存在: {rel_path}")));
        }
        if ext_adapter::is_sqlite_ext(&ext_adapter::ext_lower(&target)) {
            let mut result = ext_adapter::inspect_sqlite(&target, table)?;
            result["path"] = json!(self.rel_posix(&target));
            return Ok(result);
        }
        let cfg = Config::default()
            .access_mode(AccessMode::ReadOnly)
            .map_err(|e| HarnessError::new(e.to_string()))?
            .enable_external_access(false)
            .map_err(|e| HarnessError::new(e.to_string()))?;
        let con = Connection::open_with_flags(&target, cfg)
            .map_err(|e| HarnessError::new(format!("打开 DuckDB 失败: {e}")))?;
        let rels = list_relations(&con)?;
        if let Some(t) = table {
            if !rels.iter().any(|rel| rel.name == t) {
                return Err(HarnessError::not_found(format!("找不到表或视图：{t}")));
            }
            let qr = query_json(
                &con,
                &format!("SELECT * FROM main.{} LIMIT 100", quote_ident(t)),
                100,
            )?;
            let rows: Vec<Vec<_>> = qr
                .rows
                .iter()
                .map(|row| qr.columns.iter().map(|name| &row[name]).collect())
                .collect();
            return Ok(json!({"columns": qr.columns, "rows": rows, "preview": qr}));
        }
        let mut tables_info = Vec::new();
        for r in &rels {
            let name = quote_ident(&r.name);
            let cols: Vec<Value> =
                query_json(&con, &format!("DESCRIBE SELECT * FROM main.{name}"), 4096)
                    .map(|q| {
                        q.rows
                            .iter()
                            .map(
                                |row| json!({"name":row["column_name"], "type":row["column_type"]}),
                            )
                            .collect()
                    })
                    .unwrap_or_default();
            let rc: Option<i64> = con
                .query_row(&format!("SELECT COUNT(*) FROM main.{name}"), [], |row| {
                    row.get(0)
                })
                .ok();
            tables_info.push(json!({"name":r.name,"kind":r.kind,"row_count":rc,"columns":cols}));
        }
        Ok(
            json!({"path":self.rel_posix(&target),"size":target.metadata()?.len(),"relations":tables_info}),
        )
    }

    pub fn preview_data_file(
        &self,
        rel_path: &str,
        sheet: Option<&str>,
        limit: usize,
    ) -> HarnessResult<Value> {
        let target = self.resolve_safe_path(rel_path, false)?;
        if !target.is_file() {
            return Err(HarnessError::not_found(format!("文件不存在: {rel_path}")));
        }
        let lim = limit.clamp(1, 500);
        let ext = ext_adapter::ext_lower(&target);

        if matches!(ext.as_str(), ".xlsx" | ".xlsm" | ".xls" | ".xlsb" | ".ods") {
            let mut wb = open_workbook_auto(&target)
                .map_err(|e| HarnessError::new(format!("读取 Excel 失败: {e}")))?;
            let sheets: Vec<String> = wb.sheet_names().to_vec();
            let active = sheet
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| sheets.first().cloned())
                .ok_or_else(|| HarnessError::new("Excel 文件无工作表"))?;
            let range = wb
                .worksheet_range(&active)
                .map_err(|e| HarnessError::new(format!("读取工作表 '{active}' 失败: {e}")))?;
            let mut iter = range.rows();
            let mut headers: Vec<String> = iter
                .next()
                .map(|r| {
                    r.iter()
                        .enumerate()
                        .map(|(i, c)| {
                            let s = c.to_string();
                            if s.trim().is_empty() {
                                format!("col_{}", i + 1)
                            } else {
                                s
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            // JSON objects must not lose duplicate spreadsheet columns.
            let mut used = HashSet::new();
            for header in &mut headers {
                let base = header.clone();
                let mut suffix = 1;
                while !used.insert(header.to_ascii_lowercase()) {
                    *header = format!("{base}_{suffix}");
                    suffix += 1;
                }
            }
            let mut rows = Vec::new();
            let mut total = 0usize;
            for r in iter {
                total += 1;
                if rows.len() < lim {
                    let mut obj = Map::new();
                    for (i, col) in headers.iter().enumerate() {
                        let val = r
                            .get(i)
                            .map(|c| match c {
                                calamine::Data::Empty => Value::Null,
                                calamine::Data::Int(n) => json!(n),
                                calamine::Data::Float(f) => json!(f),
                                calamine::Data::Bool(b) => json!(b),
                                other => json!(other.to_string()),
                            })
                            .unwrap_or(Value::Null);
                        obj.insert(col.clone(), val);
                    }
                    rows.push(Value::Object(obj));
                }
            }
            let columns_meta: Vec<Value> = headers
                .iter()
                .map(|h| {
                    let mut kinds = rows.iter().filter_map(|row| match &row[h] {
                        Value::Number(_) => Some("数字"),
                        Value::Bool(_) => Some("布尔"),
                        Value::Null => None,
                        _ => Some("文本"),
                    });
                    let first = kinds.next().unwrap_or("未知");
                    let kind = if kinds.any(|v| v != first) {
                        "混合"
                    } else {
                        first
                    };
                    json!({"name": h, "type":format!("{kind}（样本）")})
                })
                .collect();
            return Ok(json!({
                "path": self.rel_posix(&target),
                "name": target.file_name().and_then(|n| n.to_str()), "ext": ext, "filename": target.file_name().and_then(|n| n.to_str()),
                "sheets": sheets,
                "active_sheet": active,
                "columns": headers,
                "schema": columns_meta,
                "rows": rows,
                "row_count": total, "sample_count": rows.len(),
                "total_rows": total,
            }));
        }

        let con = Connection::open_in_memory()
            .map_err(|e| HarnessError::new(format!("打开临时 DuckDB 失败: {e}")))?;
        let esc = target.to_string_lossy().replace('\'', "''");
        let reader = match ext.as_str() {
            ".csv" | ".tsv" => format!("read_csv_auto('{esc}')"),
            ".parquet" => format!("read_parquet('{esc}')"),
            ".json" | ".jsonl" | ".ndjson" => format!("read_json_auto('{esc}')"),
            _ => return Err(HarnessError::new(format!("不支持预览格式: {ext}"))),
        };
        let qr = query_json(&con, &format!("SELECT * FROM {reader} LIMIT {lim}"), lim)?;
        let total: i64 = con
            .query_row(&format!("SELECT COUNT(*) FROM {reader}"), [], |r| r.get(0))
            .unwrap_or(qr.row_count as i64);
        let schema_qr = query_json(&con, &format!("DESCRIBE SELECT * FROM {reader}"), 256)?;
        let schema: Vec<Value> = schema_qr
            .rows
            .iter()
            .map(|r| {
                json!({
                    "name": r.get("column_name").cloned().unwrap_or(Value::Null),
                    "type": r.get("column_type").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        Ok(json!({
            "path": self.rel_posix(&target),
            "name": target.file_name().and_then(|n| n.to_str()), "ext": ext, "filename": target.file_name().and_then(|n| n.to_str()),
            "sheets": [],
            "active_sheet": null,
            "columns": qr.columns,
            "schema": schema,
            "rows": qr.rows,
            "row_count": total, "sample_count": qr.row_count,
            "total_rows": total,
        }))
    }

    pub fn run_sql(
        &self,
        sql: &str,
        limit: usize,
        read_only: bool,
        file_preview: bool,
    ) -> HarnessResult<Value> {
        let trimmed = sql.trim().trim_end_matches(';').trim();
        if trimmed.is_empty() {
            return Err(HarnessError::new("SQL 不能为空"));
        }
        let lim = limit.clamp(1, 5000);
        let start = std::time::Instant::now();
        let run = |con: &Connection, query: &str| -> HarnessResult<Value> {
            let mut result = query_json(con, query, lim + 1)?;
            let truncated = result.rows.len() > lim;
            result.rows.truncate(lim);
            Ok(json!({
                "status": "ok", "columns": result.columns, "rows": result.rows,
                "row_count": result.rows.len(), "truncated":truncated, "sql":trimmed,
                "elapsed_ms": start.elapsed().as_millis(),
            }))
        };
        if file_preview {
            let mut allowed = Vec::new();
            let query = bih_db::guard::file_query(trimmed, |raw| {
                let file = self.resolve_safe_path(raw, false)?;
                if !file.is_file()
                    || !matches!(
                        ext_adapter::ext_lower(&file).as_str(),
                        ".csv" | ".tsv" | ".parquet" | ".json" | ".jsonl" | ".ndjson"
                    )
                {
                    return Err(HarnessError::not_found(format!(
                        "未找到可直接查询的数据文件：{raw}"
                    )));
                }
                let path = file.to_string_lossy().into_owned();
                allowed.push(format!("'{}'", path.replace('\'', "''")));
                Ok(path)
            })?;
            let con = Connection::open_in_memory()
                .map_err(|e| HarnessError::new(format!("打开临时 DuckDB 失败: {e}")))?;
            con.execute_batch(&format!("SET allowed_paths=[{}]; SET enable_external_access=false; SET lock_configuration=true;", allowed.join(",")))
                .map_err(|e| HarnessError::new(e.to_string()))?;
            return run(&con, &query);
        }

        if read_only
            || !self.project.document_id.is_empty()
            || self.project.layout == ProjectLayout::Folder
        {
            validate_readonly_query(trimmed)?;
            return run(&open_project_db_opts(&self.project, true, true)?, trimmed);
        }

        let con = open_project_db_opts(&self.project, false, false)?;
        let _ = load_all_macros(&con, &self.project);
        let upper = trimmed.to_ascii_uppercase();
        let is_select = upper.starts_with("SELECT")
            || upper.starts_with("WITH")
            || upper.starts_with("DESCRIBE")
            || upper.starts_with("SHOW")
            || upper.starts_with("EXPLAIN")
            || upper.starts_with("PRAGMA");
        if is_select {
            run(&con, trimmed)
        } else {
            con.execute_batch(trimmed)
                .map_err(|e| HarnessError::new(format!("SQL 执行失败: {e}")))?;
            emit_event(
                self.workspace,
                "relations_changed",
                json!({"project_id": self.project.project_id}),
            );
            Ok(json!({
                "status": "ok",
                "columns": [],
                "rows": [],
                "row_count": 0, "mutated": true, "elapsed_ms":start.elapsed().as_millis(),
                "sql": trimmed,
            }))
        }
    }

    pub fn run_python(
        &self,
        code: &str,
        rel_path: Option<&str>,
        timeout_sec: u64,
    ) -> HarnessResult<Value> {
        let python = find_host_python().ok_or_else(|| {
            HarnessError::new("未在本机找到可用的 python3 解释器。请安装 Python 3 后再执行脚本。")
        })?;

        let source_code = if let Some(rp) = rel_path.filter(|s| !s.trim().is_empty()) {
            let target = self.resolve_safe_path(rp, false)?;
            fs::read_to_string(&target)?
        } else {
            code.to_string()
        };
        if source_code.trim().is_empty() {
            return Err(HarnessError::new("请提供 Python 代码或脚本路径"));
        }

        let tmp = tempfile::tempdir()?;
        let script_path = tmp.path().join("run.py");
        fs::write(&script_path, &source_code)?;

        let mut cmd = Command::new(&python);
        cmd.arg("-u")
            .arg(&script_path)
            .current_dir(&self.project.root)
            .env_clear()
            .envs(sanitized_subprocess_env(None))
            .env(
                "BIH_PROJECT_ROOT",
                self.project.root.to_string_lossy().as_ref(),
            )
            .env(
                "BIH_DUCKDB_PATH",
                self.project.duckdb_path().to_string_lossy().as_ref(),
            )
            .env("MPLBACKEND", "Agg");
        let output = crate::sandbox::capture_python(
            &mut cmd,
            Duration::from_secs(timeout_sec.clamp(5, 300)),
            64_000,
            32_000,
        )?;

        Ok(json!({
            "status": if output.exit_code == 0 && !output.timed_out { "ok" } else { "error" },
            "exit_code": output.exit_code,
            "timed_out": output.timed_out,
            "stdout": output.stdout,
            "stdout_truncated": output.stdout_truncated,
            "stderr": output.stderr,
            "images": [],
            "tables": [],
        }))
    }
}

/// Locate a usable host `python3` even when `PATH` is minimal (`os.defpath`, as in `packaging/smoke.py`).
pub fn find_host_python() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("BIH_PYTHON") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        if let Some(python) = python_on_path(&path_env, std::env::consts::EXE_SUFFIX) {
            return Some(python);
        }
    }
    for fallback in [
        "/usr/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
    ] {
        let p = PathBuf::from(fallback);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn python_on_path(path: &std::ffi::OsStr, suffix: &str) -> Option<PathBuf> {
    let names = [format!("python3{suffix}"), format!("python{suffix}")];
    for dir in std::env::split_paths(path) {
        for name in &names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return std::path::absolute(candidate).ok();
            }
        }
    }
    None
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn canonicalize_allowing_nonexistent(path: &Path) -> HarnessResult<PathBuf> {
    if path.exists() {
        return Ok(fs::canonicalize(path)?);
    }
    let mut existing = path.to_path_buf();
    let mut suffix = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            suffix.push(name.to_os_string());
        } else {
            break;
        }
        if !existing.pop() {
            break;
        }
    }
    let mut base = if existing.exists() {
        fs::canonicalize(&existing)?
    } else {
        normalize_lexical(&existing)
    };
    for part in suffix.into_iter().rev() {
        if part == ".." {
            base.pop();
        } else if part != "." {
            base.push(part);
        }
    }
    Ok(base)
}

fn glob_to_regex(pattern: &str) -> HarnessResult<Regex> {
    let mut rx = String::from("^");
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' if i + 1 < chars.len() && chars[i + 1] == '*' => {
                rx.push_str(".*");
                i += 2;
                if i < chars.len() && chars[i] == '/' {
                    i += 1;
                }
            }
            '*' => {
                rx.push_str("[^/]*");
                i += 1;
            }
            '?' => {
                rx.push_str("[^/]");
                i += 1;
            }
            c => {
                rx.push_str(&regex::escape(&c.to_string()));
                i += 1;
            }
        }
    }
    rx.push('$');
    Regex::new(&rx).map_err(|e| HarnessError::new(format!("无效通配符 '{pattern}': {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_windows_python_executables_without_extensionless_stubs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().as_os_str();
        let exe = dir.path().join("python.exe");
        fs::write(&exe, []).unwrap();
        assert_eq!(python_on_path(path, ".exe"), Some(exe));
        let preferred = dir.path().join("python3.exe");
        fs::write(&preferred, []).unwrap();
        assert_eq!(python_on_path(path, ".exe"), Some(preferred));
        assert_eq!(python_on_path(path, ""), None);
    }

    #[test]
    fn classify_file_detects_bihx_and_text_types() {
        assert_eq!(classify_file(Path::new("board.bihx")), "bihx");
        assert_eq!(classify_file(Path::new("REPORT.BIHX")), "bihx");
        assert_eq!(classify_file(Path::new("notes.md")), "markdown");
        assert_eq!(classify_file(Path::new("query.sql")), "sql");
        assert_eq!(classify_file(Path::new("data.csv")), "data");
    }
}
