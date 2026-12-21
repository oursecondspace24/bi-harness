//! BIHX v3 portable document archive open/save/create/info/schema mirroring `bi_harness.page.documents`.

use crate::board_assets;
use crate::changes;
use crate::compiler::execute_widget_query;
use crate::external;
use crate::macros::{resolve_filter_defaults, resolve_project_data_date};
use crate::models;
use crate::schemas::validate_widget_spec;
use crate::sections::adapt_section_cards;
use crate::tree::validate_tree;
use bih_core::{
    fingerprint_bytes, fingerprint_json, replace_json, replace_text, utc_now_iso, HarnessError,
    HarnessResult, ProjectPaths, Workspace,
};
use bih_db::conn::{get_relation_schema, list_relations, open_project_db, quote_ident, validate_ident};
use duckdb::{AccessMode, Config, Connection};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub(crate) const MAX_UNPACKED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_JSON_MEMBER_BYTES: u64 = 64 * 1024 * 1024;
const MAX_JSON_METADATA_BYTES: u64 = 128 * 1024 * 1024;
const EAGER_JSON_MEMBERS: &[&str] = &[
    "manifest.json",
    "dashboard.json",
    "snapshot.json",
    "sources.json",
    "model.json",
];
const RUNTIME_FILES: &[&str] = &[
    "index.html",
    "runtime/dashboard.js",
    "runtime/dashboard.css",
    "runtime/duckdb.wasm",
    "runtime/duckdb.worker.js",
];

fn hex32_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9a-f]{32}$").unwrap())
}

pub(crate) fn sha256_file(path: &Path) -> HarnessResult<String> {
    let mut f = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub(crate) fn read_json_file(path: &Path) -> HarnessResult<Value> {
    let raw = fs::read_to_string(path)?;
    Ok(serde_json::from_str(&raw)?)
}

pub(crate) fn copy_tables_to_dir(
    p: &ProjectPaths,
    names: &[String],
    out_dir: &Path,
) -> HarnessResult<()> {
    if names.is_empty() || !p.duckdb_path().is_file() {
        return Ok(());
    }
    fs::create_dir_all(out_dir)?;
    let writer = Connection::open_in_memory()
        .map_err(|e| HarnessError::new(format!("创建 DuckDB 导出连接失败: {e}")))?;
    let snap_esc = p.duckdb_path().to_string_lossy().replace('\'', "''");
    writer
        .execute(&format!("ATTACH '{snap_esc}' AS snapshot (READ_ONLY)"), [])
        .map_err(|e| HarnessError::new(format!("挂载快照失败: {e}")))?;
    for name in names {
        validate_ident(name, "dataset name")?;
        let pq_path = out_dir.join(format!("{name}.parquet"));
        let pq_esc = pq_path.to_string_lossy().replace('\'', "''");
        writer
            .execute(
                &format!(
                    "COPY (SELECT * FROM snapshot.main.{}) TO '{pq_esc}' (FORMAT PARQUET, COMPRESSION ZSTD)",
                    quote_ident(name)
                ),
                [],
            )
            .map_err(|e| HarnessError::new(format!("导出数据集 '{name}' 失败: {e}")))?;
    }
    Ok(())
}

pub(crate) fn dataset_hashes(data_dir: &Path, names: &[String]) -> HarnessResult<Map<String, Value>> {
    let mut hashes = Map::new();
    for name in names {
        let pq = data_dir.join(format!("{name}.parquet"));
        if pq.is_file() {
            hashes.insert(name.clone(), json!(sha256_file(&pq)?));
        }
    }
    Ok(hashes)
}

pub fn document(p: &ProjectPaths, did: &str) -> HarnessResult<ProjectPaths> {
    if !hex32_re().is_match(did) {
        return Err(HarnessError::new("无效文档 ID"));
    }
    let d = p.with_document(did);
    if !d.document_dir().join("local.json").is_file() {
        return Err(HarnessError::not_found("看板不存在"));
    }
    Ok(d)
}

pub fn compute_revision(page: &Value, meta: &Value) -> HarnessResult<String> {
    let Some(hashes) = meta.get("dataset_hashes") else {
        return fingerprint_json(page);
    };
    let mut content = Map::new();
    content.insert("page".into(), page.clone());
    content.insert("datasets".into(), hashes.clone());

    let has_modes = meta
        .get("modes")
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty());
    let has_filenames = meta
        .get("files")
        .and_then(Value::as_object)
        .is_some_and(|m| {
            m.values().any(|rows| {
                rows.as_array().is_some_and(|arr| {
                    arr.iter()
                        .any(|r| r.get("filename").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
                })
            })
        });
    if has_modes || has_filenames {
        content.insert("files".into(), meta.get("files").cloned().unwrap_or_else(|| json!({})));
        content.insert("modes".into(), meta.get("modes").cloned().unwrap_or_else(|| json!({})));
        content.insert("originals".into(), meta.get("originals").cloned().unwrap_or_else(|| json!({})));
    }
    if meta
        .get("html_dependencies")
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty())
    {
        content.insert("html_dependencies".into(), meta["html_dependencies"].clone());
    }
    let has_views = meta
        .get("views")
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty());
    let has_frozen = meta
        .get("frozen")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if has_views || has_frozen {
        content.insert("views".into(), meta.get("views").cloned().unwrap_or_else(|| json!({})));
        content.insert("frozen".into(), meta.get("frozen").cloned().unwrap_or_else(|| json!([])));
        content.insert("macros".into(), meta.get("macros").cloned().unwrap_or_else(|| json!({})));
    }
    if let (Some(sel), Some(ds)) = (meta.get("selected_datasets"), meta.get("datasets")) {
        if sel != ds {
            content.insert("selection".into(), sel.clone());
        }
    }
    fingerprint_json(&content)
}

pub fn info(d: &ProjectPaths) -> HarnessResult<Value> {
    let meta = read_json_file(&d.document_dir().join("local.json"))?;
    let page = read_json_file(&d.page_path())?;
    let revision = compute_revision(&page, &meta)?;
    let snapshot = d.duckdb_path();
    let bytes = fs::metadata(&snapshot).map(|m| m.len()).unwrap_or(0);
    let datasets = meta.get("datasets").cloned().unwrap_or_else(|| json!([]));
    let selected = meta
        .get("selected_datasets")
        .cloned()
        .unwrap_or_else(|| datasets.clone());
    let can_refresh = meta
        .get("bindings")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
        || meta
            .get("files")
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty())
        || meta
            .get("views")
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty());
    Ok(json!({
        "document_id": d.document_id,
        "format_version": 3,
        "missing": meta.get("missing").cloned().unwrap_or_else(|| json!([])),
        "title": page.get("title").and_then(Value::as_str).unwrap_or("未命名看板"),
        "datasets": datasets,
        "bytes": bytes,
        "path": meta.get("path").and_then(Value::as_str).unwrap_or(""),
        "dirty": meta.get("saved").and_then(Value::as_str) != Some(revision.as_str()),
        "revision": revision,
        "can_refresh": can_refresh,
        "selected_datasets": selected,
        "frozen": meta.get("frozen").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub fn listing(p: &ProjectPaths) -> HarnessResult<Vec<Value>> {
    let docs_dir = p.runtime_dir().join("documents");
    if !docs_dir.is_dir() {
        return Ok(vec![]);
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(docs_dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|dir| {
            dir.is_dir()
                && dir.join("local.json").is_file()
                && !dir.join(".creating").is_file()
        })
        .collect();
    entries.sort();
    let mut out = Vec::new();
    for dir in entries {
        if let Some(did) = dir.file_name().and_then(|s| s.to_str()) {
            if let Ok(d) = document(p, did) {
                if let Ok(meta) = info(&d) {
                    out.push(meta);
                }
            }
        }
    }
    Ok(out)
}

pub fn schema(p: &ProjectPaths) -> HarnessResult<Vec<Value>> {
    let meta = if !p.document_id.is_empty() {
        read_json_file(&p.document_dir().join("local.json")).unwrap_or_else(|_| json!({}))
    } else {
        json!({})
    };
    let views = meta.get("views").and_then(Value::as_object);
    let con = open_project_db(p, true)?;
    let mut out = Vec::new();
    for rel in list_relations(&con)? {
        let kind = if views.is_some_and(|v| v.contains_key(&rel.name)) {
            "view".to_string()
        } else {
            rel.kind
        };
        let columns = get_relation_schema(&con, &rel.name)?;
        out.push(json!({
            "name": rel.name,
            "kind": kind,
            "columns": columns,
        }));
    }
    if let Some(missing) = meta.get("missing").and_then(Value::as_array) {
        let schemas = meta.get("schemas").and_then(Value::as_object);
        for m in missing {
            if let Some(name) = m.as_str() {
                let kind = if views.is_some_and(|v| v.contains_key(name)) {
                    "view"
                } else {
                    "table"
                };
                let cols = schemas
                    .and_then(|s| s.get(name))
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                out.push(json!({
                    "name": name,
                    "kind": kind,
                    "missing": true,
                    "columns": cols,
                }));
            }
        }
    }
    Ok(out)
}

fn read_checked_json(
    archive: &mut ZipArchive<File>,
    sha_map: &Map<String, Value>,
    name: &str,
    unpacked_bytes: &mut u64,
) -> HarnessResult<Value> {
    let raw = read_bounded_zip_entry(archive, name, MAX_JSON_MEMBER_BYTES, unpacked_bytes)?;
    let expected = sha_map.get(name).and_then(Value::as_str).unwrap_or("");
    if fingerprint_bytes(&raw) != expected {
        return Err(HarnessError::new(format!("看板内容校验失败: {name}")));
    }
    Ok(serde_json::from_slice(&raw)?)
}

fn read_bounded_zip_entry(
    archive: &mut ZipArchive<File>,
    name: &str,
    limit: u64,
    unpacked_bytes: &mut u64,
) -> HarnessResult<Vec<u8>> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| HarnessError::new(format!("看板缺少必要成员：{name}")))?;
    if entry.size() > limit {
        return Err(HarnessError::new(format!("看板成员超过大小上限：{name}")));
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = entry.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        *unpacked_bytes += n as u64;
        if *unpacked_bytes > MAX_UNPACKED_BYTES || (buf.len() + n) as u64 > limit {
            return Err(HarnessError::new(format!("看板解压体积超限：{name}")));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

pub(crate) fn materialize_parquets(folder: &Path, names: &[String], db_path: &Path) -> HarnessResult<()> {
    let con = Connection::open(db_path)
        .map_err(|e| HarnessError::new(format!("创建 DuckDB 快照失败: {e}")))?;
    for name in names {
        validate_ident(name, "dataset name")?;
        let pq = folder.join(format!("{name}.parquet"));
        let pq_escaped = pq.to_string_lossy().replace('\'', "''");
        let sql = format!(
            "CREATE OR REPLACE TABLE {} AS SELECT * FROM read_parquet('{pq_escaped}')",
            quote_ident(name)
        );
        con.execute(&sql, [])
            .map_err(|e| HarnessError::new(format!("物化数据集 '{name}' 失败: {e}")))?;
    }
    Ok(())
}

pub(crate) fn publish_snapshot(
    d: &ProjectPaths,
    staged_db: &Path,
    meta: &mut Map<String, Value>,
    page: Option<&Value>,
) -> HarnessResult<()> {
    let sid = Uuid::new_v4().simple().to_string();
    let dest = d.document_dir().join(format!("snapshot-{sid}.duckdb"));
    let model_dir = d.document_dir().join(format!("model-{sid}"));
    fs::create_dir_all(model_dir.join("views"))?;

    if let Some(views) = meta.get("views").and_then(Value::as_object) {
        for (name, v) in views {
            validate_ident(name, "view name")?;
            if let Some(sql_text) = v.get("sql_text").and_then(Value::as_str) {
                replace_text(&model_dir.join("views").join(format!("{name}.sql")), sql_text)?;
            }
        }
    }
    replace_json(
        &model_dir.join("lineage.json"),
        &json!({"nodes": [], "edges": [], "updated_at": utc_now_iso()}),
    )?;

    fs::rename(staged_db, &dest)?;
    if let Some(p) = page {
        replace_json(&d.page_path(), p)?;
    }
    meta.insert("snapshot_id".into(), json!(sid));
    replace_json(&d.document_dir().join("local.json"), &Value::Object(meta.clone()))?;

    // Best-effort cleanup of obsolete snapshots & model dirs
    if let Ok(entries) = fs::read_dir(d.document_dir()) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p == dest || p == model_dir {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                if name.starts_with("model-") && p.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else if (name == "workspace.duckdb" || name.starts_with("snapshot-")) && p.is_file() {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }
    Ok(())
}

/// Open and verify a `.bihx` v1/v2/v3 package into project runtime documents.
pub fn open_file(
    ws: &Workspace,
    path: &Path,
    project: Option<&ProjectPaths>,
) -> HarnessResult<Value> {
    load_file(ws, path, project, None)
}

/// Re-import every packaged component into a staged directory. Only discard
/// the exact draft the editor confirmed, and never override a disk conflict.
pub fn discard_file(
    ws: &Workspace,
    path: &Path,
    project: &ProjectPaths,
    document_id: &str,
    revision: &str,
) -> HarnessResult<Value> {
    load_file(ws, path, Some(project), Some((document_id, revision)))
}

fn load_file(
    ws: &Workspace,
    path: &Path,
    project: Option<&ProjectPaths>,
    discard: Option<(&str, &str)>,
) -> HarnessResult<Value> {
    let file = if path.is_absolute() {
        fs::canonicalize(path)
    } else if let Some(p) = project {
        fs::canonicalize(p.root.join(path))
    } else {
        fs::canonicalize(path)
    }
    .map_err(|_| HarnessError::not_found("未找到 .bihx 文件"))?;

    let is_bihx = file
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("bihx"));
    if !file.is_file() || !is_bihx {
        return Err(HarnessError::not_found("未找到 .bihx 文件"));
    }

    let owned_project: ProjectPaths = match project {
        Some(p) => p.clone(),
        None => {
            let parent = file
                .parent()
                .ok_or_else(|| HarnessError::new("无法确定 .bihx 所在目录"))?;
            ws.open_folder_opts(parent, true, true)?
        }
    };

    let digest = sha256_file(&file)?;
    let mut existing_id: Option<String> = None;
    for entry in listing(&owned_project)? {
        if entry.get("path").and_then(Value::as_str) == Some(file.to_string_lossy().as_ref()) {
            let did = entry["document_id"].as_str().unwrap_or("");
            let d = document(&owned_project, did)?;
            let meta = read_json_file(&d.document_dir().join("local.json"))?;
            if let Some((expected, revision)) = discard {
                if did != expected || entry["revision"] != revision || meta["digest"] != digest {
                    return Err(HarnessError::revision_conflict("看板已更改，请保留草稿"));
                }
                existing_id = Some(did.to_owned());
                break;
            }
            if meta.get("digest").and_then(Value::as_str) == Some(digest.as_str())
                && d.duckdb_path().is_file()
            {
                let mut res = entry;
                if let Some(m) = res.as_object_mut() {
                    m.insert("project_id".into(), json!(owned_project.project_id));
                }
                return Ok(res);
            }
            if entry.get("dirty").and_then(Value::as_bool) == Some(true) {
                return Err(HarnessError::revision_conflict(
                    "当前看板与磁盘上的 .bihx 文件均已修改，请先另存为新文件",
                ));
            }
            existing_id = Some(did.to_string());
            break;
        }
    }

    if discard.is_some() && existing_id.is_none() {
        return Err(HarnessError::new("找不到原看板"));
    }
    let zfile = File::open(&file)?;
    let mut archive = ZipArchive::new(zfile)
        .map_err(|e| HarnessError::new(format!("看板损坏或不兼容: {e}")))?;

    // Duplicate entry & total unpacked size check
    let mut seen_names = HashSet::new();
    let mut declared_total: u64 = 0;
    let mut json_meta_total: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| HarnessError::new(format!("读取压缩包索引失败: {e}")))?;
        let name = entry
            .name()
            .map_err(|e| HarnessError::new(format!("无效压缩包条目路径: {e}")))?
            .to_string();
        if !seen_names.insert(name.clone()) {
            return Err(HarnessError::new("文件重复或超出 4 GiB 上限"));
        }
        declared_total += entry.size();
        if EAGER_JSON_MEMBERS.contains(&name.as_str()) {
            if entry.size() > MAX_JSON_MEMBER_BYTES {
                return Err(HarnessError::new(format!(
                    "看板 JSON 元数据成员超过 64 MiB：{name}"
                )));
            }
            json_meta_total += entry.size();
        }
    }
    if declared_total > MAX_UNPACKED_BYTES || json_meta_total > MAX_JSON_METADATA_BYTES {
        return Err(HarnessError::new("文件重复或超出 4 GiB 上限"));
    }

    let mut unpacked_bytes: u64 = 0;
    let manifest_raw = read_bounded_zip_entry(
        &mut archive,
        "manifest.json",
        MAX_JSON_MEMBER_BYTES,
        &mut unpacked_bytes,
    )?;
    let manifest: Value = serde_json::from_slice(&manifest_raw)?;
    let did = manifest
        .get("document_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let version = manifest.get("version").and_then(Value::as_i64).unwrap_or(0);
    let runtime_ver = manifest.get("runtime").and_then(Value::as_i64).unwrap_or(0);
    if manifest.get("format").and_then(Value::as_str) != Some("BIHX")
        || !(1..=3).contains(&version)
        || runtime_ver != 1
        || !hex32_re().is_match(did)
    {
        return Err(HarnessError::new("不支持的看板版本或 ID"));
    }

    let sha_map = manifest
        .get("sha256")
        .and_then(Value::as_object)
        .ok_or_else(|| HarnessError::new("manifest 缺少 sha256 清单"))?;

    // Verify runtime files checksums
    let mut required_runtime: Vec<&str> = RUNTIME_FILES.to_vec();
    if sha_map.contains_key("runtime/parquet.wasm") {
        required_runtime.push("runtime/parquet.wasm");
    }
    for name in required_runtime {
        let raw = read_bounded_zip_entry(&mut archive, name, MAX_UNPACKED_BYTES, &mut unpacked_bytes)?;
        let expected = sha_map.get(name).and_then(Value::as_str).unwrap_or("");
        if fingerprint_bytes(&raw) != expected {
            return Err(HarnessError::new(format!("看板运行时校验失败: {name}")));
        }
    }

    let mut page = read_checked_json(&mut archive, sha_map, "dashboard.json", &mut unpacked_bytes)?;
    let snapshot = read_checked_json(&mut archive, sha_map, "snapshot.json", &mut unpacked_bytes)?;

    board_assets::restore(&mut page, |name| {
        let raw = read_bounded_zip_entry(&mut archive, name, MAX_UNPACKED_BYTES, &mut unpacked_bytes)?;
        let expected = sha_map.get(name).and_then(Value::as_str).unwrap_or("");
        if !expected.is_empty() && fingerprint_bytes(&raw) != expected {
            return Err(HarnessError::new(format!("看板图片校验失败: {name}")));
        }
        Ok(raw)
    })?;

    let widgets = page
        .get("widgets")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("看板页面格式不匹配"))?;
    let snaps = snapshot
        .get("snapshots")
        .and_then(Value::as_object)
        .ok_or_else(|| HarnessError::new("看板页面格式不匹配"))?;

    let mut seen_wids = HashSet::new();
    for w in widgets {
        validate_widget_spec(w)?;
        let wid = w["id"].as_str().unwrap().to_string();
        if !seen_wids.insert(wid) {
            return Err(HarnessError::new("重复或缺少组件 ID"));
        }
    }
    validate_tree(&page)?;
    let snap_ids: HashSet<String> = snaps.keys().cloned().collect();
    if snap_ids != seen_wids {
        return Err(HarnessError::new("看板快照与组件 ID 不匹配"));
    }
    if let Some(pobj) = page.as_object_mut() {
        pobj.insert("project_id".into(), json!(owned_project.project_id));
    }

    let datasets_arr = manifest
        .get("datasets")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("manifest 缺少 datasets"))?;

    let mut names = Vec::new();
    let mut embedded = Vec::new();
    let mut schemas_map = Map::new();
    let mut lower_seen = HashSet::new();
    for t in datasets_arr {
        let name = t
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("数据集缺少名称"))?;
        validate_ident(name, "dataset name")?;
        if !lower_seen.insert(name.to_ascii_lowercase()) {
            return Err(HarnessError::new("重复的数据集名"));
        }
        names.push(name.to_string());
        if t.get("embedded").and_then(Value::as_bool).unwrap_or(true) {
            embedded.push(name.to_string());
        }
        if let Some(sc) = t.get("schema") {
            schemas_map.insert(name.to_string(), sc.clone());
        }
    }

    let target_did = existing_id.unwrap_or_else(|| did.to_string());
    let mut d = owned_project.with_document(&target_did);
    if d.document_dir().join("local.json").is_file() {
        let cur = read_json_file(&d.document_dir().join("local.json"))?;
        if cur.get("path").and_then(Value::as_str) != Some(file.to_string_lossy().as_ref()) {
            d = owned_project.with_document(Uuid::new_v4().simple().to_string());
        }
    }
    fs::create_dir_all(d.document_dir())?;

    let tmp = tempfile::Builder::new()
        .prefix(".bih-open-")
        .tempdir_in(d.document_dir())?;

    let mut dataset_hashes = Map::new();
    let mut dataset_sizes = Map::new();
    for name in &embedded {
        let key = format!("datasets/{name}.parquet");
        let raw = read_bounded_zip_entry(&mut archive, &key, MAX_UNPACKED_BYTES, &mut unpacked_bytes)?;
        let actual_hash = fingerprint_bytes(&raw);
        let expected_hash = sha_map.get(&key).and_then(Value::as_str).unwrap_or("");
        if actual_hash != expected_hash {
            return Err(HarnessError::new(format!("数据集 {key} 校验失败")));
        }
        let dest = tmp.path().join(format!("{name}.parquet"));
        fs::write(&dest, &raw)?;
        dataset_hashes.insert(name.clone(), json!(actual_hash));
        dataset_sizes.insert(name.clone(), json!(raw.len()));
    }

    let staged_db = tmp.path().join("data.duckdb");
    materialize_parquets(tmp.path(), &embedded, &staged_db)?;

    if sha256_file(&file)? != digest {
        return Err(HarnessError::revision_conflict(
            "打开过程中外部文件已更改，请重试",
        ));
    }

    let missing: Vec<String> = names
        .iter()
        .filter(|n| !embedded.contains(n))
        .cloned()
        .collect();

    let mut meta = Map::new();
    meta.insert("path".into(), json!(file.to_string_lossy()));
    meta.insert("digest".into(), json!(digest));
    meta.insert("datasets".into(), json!(names));
    meta.insert("dataset_hashes".into(), Value::Object(dataset_hashes));
    meta.insert("dataset_sizes".into(), Value::Object(dataset_sizes));
    meta.insert("missing".into(), json!(missing));
    if !schemas_map.is_empty() {
        meta.insert("schemas".into(), Value::Object(schemas_map));
    }
    if seen_names.contains("model.json") {
        let model_data = models::read_package(
            |name| {
                let raw = read_bounded_zip_entry(
                    &mut archive,
                    name,
                    MAX_JSON_MEMBER_BYTES,
                    &mut unpacked_bytes,
                )?;
                let expected = sha_map.get(name).and_then(Value::as_str).unwrap_or("");
                if fingerprint_bytes(&raw) != expected {
                    return Err(HarnessError::new(format!("看板内容校验失败: {name}")));
                }
                Ok(raw)
            },
            &names,
            &page,
        )?;
        if let Some(obj) = model_data.as_object() {
            for (k, v) in obj {
                meta.insert(k.clone(), v.clone());
            }
        }
    }
    let previous_meta = d
        .document_dir()
        .join("local.json")
        .is_file()
        .then(|| read_json_file(&d.document_dir().join("local.json")).ok())
        .flatten();
    if seen_names.contains("sources.json") {
        let mut meta_val = Value::Object(meta.clone());
        external::read_package(&d, &mut meta_val, previous_meta.as_ref(), |name| {
            let limit = if name == "sources.json" {
                MAX_JSON_MEMBER_BYTES
            } else {
                MAX_UNPACKED_BYTES
            };
            let raw = read_bounded_zip_entry(&mut archive, name, limit, &mut unpacked_bytes)?;
            let expected = sha_map.get(name).and_then(Value::as_str).unwrap_or("");
            if !expected.is_empty() && fingerprint_bytes(&raw) != expected {
                return Err(HarnessError::new(format!("看板内容校验失败: {name}")));
            }
            Ok(raw)
        })?;
        if let Value::Object(updated) = meta_val {
            meta = updated;
        }
    }
    if let Some(ct) = snapshot.get("custom_theme").filter(|v| !v.is_null()) {
        meta.insert("themes".into(), json!([ct]));
    }
    if let Some(cc) = snapshot.get("custom_components").and_then(Value::as_object) {
        if !cc.is_empty() {
            let arr: Vec<Value> = cc.values().cloned().collect();
            meta.insert("components".into(), Value::Array(arr));
        }
    }

    let saved_rev = compute_revision(&page, &Value::Object(meta.clone()))?;
    meta.insert("saved".into(), json!(saved_rev));
    publish_snapshot(&d, &staged_db, &mut meta, Some(&page))?;

    if let Some(cdb) = changes::open_changes_db(&d, true)? {
        let _ = cdb.execute("DELETE FROM changes", []);
        let _ = changes::record_event(&cdb, &json!({"kind": "page"}));
    }

    let mut res = info(&d)?;
    if let Some(m) = res.as_object_mut() {
        m.insert("project_id".into(), json!(owned_project.project_id));
    }
    Ok(res)
}

/// Extract runtime `dashboard.js` and `dashboard.css` from `bi-shell/dist/export/shell.html`.
pub fn extract_shell_runtime(ws: &Workspace) -> HarnessResult<(String, String)> {
    let html_path = ws.root.join("bi-shell/dist/export/shell.html");
    let text = fs::read_to_string(&html_path)
        .map_err(|_| HarnessError::new("缺少看板运行时，请先构建导出资源"))?;
    let js_re = Regex::new(r#"(?s)<script type="module"[^>]*>(.*?)</script>"#).unwrap();
    let style_re = Regex::new(r"(?s)<style[^>]*>(.*?)</style>").unwrap();
    let js_match = js_re
        .captures(&text)
        .ok_or_else(|| HarnessError::new("看板运行时格式不匹配"))?;
    let whole = js_match.get(0).unwrap();
    let js_code = js_match.get(1).unwrap().as_str().to_string();
    let non_script = format!("{}{}", &text[..whole.start()], &text[whole.end()..]);
    let css_blocks: Vec<&str> = style_re
        .captures_iter(&non_script)
        .filter_map(|c| c.get(1).map(|m| m.as_str()))
        .filter(|s| !s.trim().is_empty())
        .collect();
    if css_blocks.is_empty() {
        return Err(HarnessError::new("看板运行时格式不匹配"));
    }
    Ok((js_code, css_blocks.join("\n")))
}

/// Save a document draft back to a portable `.bihx` v3 ZIP archive with full SHA-256 verification.
pub fn save(
    ws: &Workspace,
    d: &ProjectPaths,
    target_path: Option<&Path>,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    save_with_datasets(ws, d, target_path, revision, None)
}

pub fn save_with_datasets(
    ws: &Workspace,
    d: &ProjectPaths,
    target_path: Option<&Path>,
    revision: Option<&str>,
    datasets_override: Option<&[String]>,
) -> HarnessResult<Value> {
    save_archive(ws, d, target_path, revision, datasets_override, false)
}

/// Create a new archive without overwriting a concurrently created file.
pub fn save_new(
    ws: &Workspace,
    d: &ProjectPaths,
    target: &Path,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    save_archive(ws, d, Some(target), revision, None, true)
}

fn save_archive(
    ws: &Workspace,
    d: &ProjectPaths,
    target_path: Option<&Path>,
    revision: Option<&str>,
    datasets_override: Option<&[String]>,
    create_only: bool,
) -> HarnessResult<Value> {
    let mut meta = read_json_file(&d.document_dir().join("local.json"))?;
    let raw_page = read_json_file(&d.page_path())?;
    let rev = compute_revision(&raw_page, &meta)?;
    if let Some(expected) = revision {
        if expected != rev {
            return Err(HarnessError::revision_conflict(
                "文档已更新，请检查最新草稿再保存",
            ));
        }
    }

    let target: PathBuf = if let Some(tp) = target_path {
        let abs = if tp.is_absolute() {
            tp.to_path_buf()
        } else {
            d.root.join(tp)
        };
        if !abs
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("bihx"))
        {
            return Err(HarnessError::new("请选择 .bihx 文件"));
        }
        abs
    } else if let Some(existing) = meta
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        PathBuf::from(existing)
    } else {
        return Err(HarnessError::new("首次保存请指定文件名"));
    };

    let parent = target
        .parent()
        .filter(|p| p.is_dir())
        .ok_or_else(|| HarnessError::new("目标文件夹不存在"))?;

    let mut page = adapt_section_cards(&raw_page)?;
    if let Some(pobj) = page.as_object_mut() {
        pobj.remove("project_id");
        let dd = resolve_project_data_date(Some(d), Some(&Value::Object(pobj.clone())));
        pobj.insert("data_date".into(), json!(dd));
    }

    let names: Vec<String> = match datasets_override {
        Some(list) => list.to_vec(),
        None => meta
            .get("selected_datasets")
            .or_else(|| meta.get("datasets"))
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
            .unwrap_or_default(),
    };

    let embedded = external::included(&meta, &names);
    let embedded_set: HashSet<&str> = embedded.iter().map(String::as_str).collect();
    let missing_for_save: Vec<String> = names
        .iter()
        .filter(|n| !embedded_set.contains(n.as_str()))
        .cloned()
        .collect();

    let tmp = tempfile::Builder::new()
        .prefix(".bih-save-")
        .tempdir_in(parent)?;
    let folder = tmp.path();
    let data_dir = folder.join("datasets");
    let runtime_dir = folder.join("runtime");
    fs::create_dir_all(&data_dir)?;
    fs::create_dir_all(&runtime_dir)?;

    board_assets::pack(folder, &mut page)?;

    // Copy ONLY embedded datasets to parquet (reference-mode tables & derived views stay unembedded!)
    copy_tables_to_dir(d, &embedded, &data_dir)?;

    // Write runtime files
    let (dash_js, dash_css) = extract_shell_runtime(ws)?;
    let base_shell = ws.root.join("bi-shell");
    let wasm_dir = base_shell.join("node_modules/@duckdb/duckdb-wasm/dist");
    let parquet_wasm = base_shell.join("node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm");
    if !wasm_dir.join("duckdb-mvp.wasm").is_file() || !parquet_wasm.is_file() {
        return Err(HarnessError::new("缺少看板运行时，请先构建导出资源"));
    }
    fs::copy(&parquet_wasm, runtime_dir.join("parquet.wasm"))?;
    fs::copy(wasm_dir.join("duckdb-mvp.wasm"), runtime_dir.join("duckdb.wasm"))?;
    fs::copy(
        wasm_dir.join("duckdb-browser-mvp.worker.js"),
        runtime_dir.join("duckdb.worker.js"),
    )?;
    replace_text(&runtime_dir.join("dashboard.js"), &dash_js)?;
    replace_text(&runtime_dir.join("dashboard.css"), &dash_css)?;
    replace_text(
        &folder.join("index.html"),
        r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="runtime/dashboard.css"><div id="root"></div>
<script type="module">
const read=async p=>(await fetch(p)).json(), manifest=await read('manifest.json'),page=await read('dashboard.json');
const b64=async p=>{const bytes=new Uint8Array(await(await fetch(p)).arrayBuffer());let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)};
const tables={};for(const t of manifest.datasets)if(t.embedded!==false)tables[t.name]={columns:t.columns,parquet_b64:await b64(`datasets/${t.name}.parquet`)};
window.__BI_HARNESS_EXPORT__={page,mode:'wasm',wasm_runtime:'inline',wasm_parquets:tables,wasm_assets:{wasm_b64:await b64('runtime/duckdb.wasm'),worker_b64:await b64('runtime/duckdb.worker.js'),parquet_b64:await b64('runtime/parquet.wasm')},...await read('snapshot.json')};
await import('./runtime/dashboard.js');</script></html>"#,
    )?;

    replace_json(&folder.join("dashboard.json"), &page)?;
    external::write_package(d, folder, &meta, &names, &embedded)?;
    let _lineage = models::write_package(folder, &meta, &page, &names)?;

    // Compute default snapshots against temporary verification DB (embedded datasets)
    let dd = page.get("data_date").and_then(Value::as_str);
    let mut default_filters = Map::new();
    if let Some(gfs) = page.get("global_filters").and_then(Value::as_array) {
        for gf in gfs {
            if let (Some(fid), Some(def)) = (gf.get("id").and_then(Value::as_str), gf.get("default")) {
                if !def.is_null() {
                    default_filters.insert(fid.to_string(), def.clone());
                }
            }
        }
    }
    let resolved_defaults = resolve_filter_defaults(&default_filters, dd);

    let verify_dir = tempfile::tempdir_in(folder)?;
    let verify_db = verify_dir.path().join("package.duckdb");
    materialize_parquets(&data_dir, &embedded, &verify_db)?;
    let ro_cfg = Config::default()
        .access_mode(AccessMode::ReadOnly)
        .map_err(|e| HarnessError::new(e.to_string()))?
        .enable_external_access(false)
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let ro_con = Connection::open_with_flags(&verify_db, ro_cfg)
        .map_err(|e| HarnessError::new(e.to_string()))?;

    let mut snaps = Map::new();
    if let Some(ws_arr) = page.get("widgets").and_then(Value::as_array) {
        for w in ws_arr {
            let wid = w["id"].as_str().unwrap_or("").to_string();
            let snap_val = if let Some(miss) = external::missing_result(w, &missing_for_save) {
                miss
            } else if let Some(q) = w.get("query").filter(|v| v.is_object()) {
                let mut r = execute_widget_query(&ro_con, q, Some(&resolved_defaults), dd)?;
                if let Some(obj) = r.as_object_mut() {
                    obj.insert("widget_id".into(), json!(wid));
                }
                r
            } else {
                json!({"widget_id": wid, "kind": "static"})
            };
            snaps.insert(wid, snap_val);
        }
    }

    let live_con = if d.duckdb_path().is_file() {
        open_project_db(d, true).ok()
    } else {
        None
    };
    let saved_schemas = meta.get("schemas").and_then(Value::as_object);

    let mut tables_meta = Vec::new();
    for name in &names {
        let is_emb = embedded_set.contains(name.as_str());
        let cols_json: Value = if is_emb {
            json!(get_relation_schema(&ro_con, name)?)
        } else if let Some(ref lc) = live_con {
            get_relation_schema(lc, name)
                .map(|v| json!(v))
                .unwrap_or_else(|_| {
                    saved_schemas
                        .and_then(|s| s.get(name))
                        .cloned()
                        .unwrap_or_else(|| json!([]))
                })
        } else {
            saved_schemas
                .and_then(|s| s.get(name))
                .cloned()
                .unwrap_or_else(|| json!([]))
        };
        let col_names: Vec<String> = cols_json
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| c.get("name").and_then(Value::as_str).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        tables_meta.push(json!({
            "name": name,
            "columns": col_names,
            "schema": cols_json,
            "embedded": is_emb,
        }));
    }
    drop(live_con);
    drop(ro_con);
    drop(verify_dir);

    replace_json(
        &folder.join("snapshot.json"),
        &json!({
            "metric_tree": page.get("metric_tree"),
            "default_filters": resolved_defaults,
            "snapshots": snaps,
            "custom_theme": Value::Null,
            "custom_components": {},
        }),
    )?;

    // Collect SHA-256 of all files in staging folder
    let mut files_to_pack: Vec<(String, PathBuf)> = Vec::new();
    fn collect_files(base: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> HarnessResult<()> {
        for entry in fs::read_dir(dir)? {
            let p = entry?.path();
            if p.is_dir() {
                collect_files(base, &p, out)?;
            } else if p.is_file() {
                let rel = p
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((rel, p));
            }
        }
        Ok(())
    }
    collect_files(folder, folder, &mut files_to_pack)?;
    files_to_pack.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hashes = Map::new();
    for (rel, full) in &files_to_pack {
        hashes.insert(rel.clone(), json!(sha256_file(full)?));
    }
    let manifest = json!({
        "format": "BIHX",
        "version": 3,
        "runtime": 1,
        "document_id": d.document_id,
        "saved_at": utc_now_iso(),
        "datasets": tables_meta,
        "sha256": hashes,
    });
    replace_json(&folder.join("manifest.json"), &manifest)?;

    // Write ZIP package
    let pkg_tmp = folder.join("new.zip");
    {
        let f = File::create(&pkg_tmp)?;
        let mut zw = ZipWriter::new(f);
        let opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(2));
        for (rel, full) in &files_to_pack {
            zw.start_file(rel, opts)
                .map_err(|e| HarnessError::new(format!("写入 ZIP 失败: {e}")))?;
            let bytes = fs::read(full)?;
            zw.write_all(&bytes)?;
        }
        zw.start_file("manifest.json", opts)
            .map_err(|e| HarnessError::new(format!("写入 manifest.json 失败: {e}")))?;
        zw.write_all(&fs::read(folder.join("manifest.json"))?)?;
        zw.finish()
            .map_err(|e| HarnessError::new(format!("完成 ZIP 归档失败: {e}")))?;
    }

    let digest = sha256_file(&pkg_tmp)?;
    // A second editor may have saved while this archive was being built.
    if create_only {
        tempfile::TempPath::try_from_path(pkg_tmp)?
            .persist_noclobber(&target)
            .map_err(|e| HarnessError::from(e.error))?;
    } else {
        if revision.is_some()
            && meta["path"].as_str().map(Path::new) == Some(target.as_path())
            && (!target.is_file() || meta["digest"].as_str() != Some(sha256_file(&target)?.as_str()))
        {
            return Err(HarnessError::revision_conflict(
                "文件已改变，请重新打开或另存为新文件",
            ));
        }
        fs::rename(&pkg_tmp, &target)?;
    }

    if let Some(mobj) = meta.as_object_mut() {
        mobj.insert("path".into(), json!(target.to_string_lossy()));
        mobj.insert("digest".into(), json!(digest));
        mobj.insert("selected_datasets".into(), json!(names));
        let final_rev = compute_revision(&raw_page, &Value::Object(mobj.clone()))?;
        mobj.insert("saved".into(), json!(final_rev));
    }
    replace_json(&d.document_dir().join("local.json"), &meta)?;
    if let Some(cdb) = changes::open_changes_db(d, true)? {
        let _ = changes::record_event(&cdb, &json!({"kind": "saved"}));
    }
    info(d)
}

/// Create a new isolated `.bihx` document draft inside a project.
pub fn create_draft(
    ws: &Workspace,
    p: &ProjectPaths,
    title: Option<&str>,
    datasets: &[String],
    widgets: Option<&[Value]>,
    legacy: bool,
) -> HarnessResult<Value> {
    let did = Uuid::new_v4().simple().to_string();
    let d = p.with_document(&did);
    fs::create_dir_all(d.document_dir())?;
    let marker = d.document_dir().join(".creating");
    fs::write(&marker, "")?;

    let res = (|| -> HarnessResult<Value> {
        let mut names = Vec::new();
        let mut seen = HashSet::new();
        for name in datasets {
            validate_ident(name, "dataset")?;
            if seen.insert(name.to_ascii_lowercase()) {
                names.push(name.clone());
            }
        }

        let clean_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("未命名看板");
        let dd = resolve_project_data_date(Some(p), None);
        let now = utc_now_iso();

        let mut normalized_widgets: Vec<Value> = Vec::new();
        if let Some(ws_in) = widgets {
            for w in ws_in {
                let mut wc = w.clone();
                if let Some(obj) = wc.as_object_mut() {
                    if obj
                        .get("id")
                        .and_then(Value::as_str)
                        .is_none_or(|s| s.trim().is_empty())
                    {
                        obj.insert("id".into(), json!(format!("w_{}", Uuid::new_v4().simple())));
                    }
                }
                validate_widget_spec(&wc)?;
                normalized_widgets.push(wc);
            }
        }

        let raw_page = json!({
            "version": 1,
            "project_id": p.project_id,
            "template": "monitor",
            "theme": "exec_brief",
            "title": clean_title,
            "subtitle": "",
            "org_badge": "BI HARNESS · STUDIO",
            "data_date": dd,
            "data_range": null,
            "caliber_note": null,
            "global_filters": [],
            "section_meta": {},
            "widgets": normalized_widgets,
            "insights": {},
            "created_at": now,
            "updated_at": now,
        });
        let page = adapt_section_cards(&raw_page)?;
        validate_tree(&page)?;

        let tmp = tempfile::Builder::new()
            .prefix(".bih-create-")
            .tempdir_in(d.document_dir())?;
        let data_dir = tmp.path().join("datasets");
        fs::create_dir_all(&data_dir)?;

        let seeded = models::seed(p, &names, &dd, legacy)?;
        if !names.is_empty() {
            copy_tables_to_dir(p, &names, &data_dir)?;
        }
        let hashes = dataset_hashes(&data_dir, &names)?;
        let mut sizes = Map::new();
        for n in &names {
            let sz = fs::metadata(data_dir.join(format!("{n}.parquet")))
                .map(|m| m.len())
                .unwrap_or(0);
            sizes.insert(n.clone(), json!(sz));
        }

        let staged_db = tmp.path().join("data.duckdb");
        materialize_parquets(&data_dir, &names, &staged_db)?;

        // Validate widget queries against the materialized snapshot before publishing
        if !names.is_empty() {
            let ro_cfg = Config::default()
                .access_mode(AccessMode::ReadOnly)
                .map_err(|e| HarnessError::new(e.to_string()))?
                .enable_external_access(false)
                .map_err(|e| HarnessError::new(e.to_string()))?;
            let ro_con = Connection::open_with_flags(&staged_db, ro_cfg)
                .map_err(|e| HarnessError::new(e.to_string()))?;
            if let Some(ws_arr) = page.get("widgets").and_then(Value::as_array) {
                for w in ws_arr {
                    if let Some(q) = w.get("query").filter(|v| v.is_object()) {
                        execute_widget_query(&ro_con, q, None, Some(&dd))?;
                    }
                }
            }
        }

        let mut meta = Map::new();
        meta.insert("path".into(), json!(""));
        meta.insert("digest".into(), json!(""));
        meta.insert("datasets".into(), json!(names));
        meta.insert("selected_datasets".into(), json!(names));
        meta.insert("dataset_hashes".into(), Value::Object(hashes));
        meta.insert("dataset_sizes".into(), Value::Object(sizes));
        meta.insert("missing".into(), json!([]));
        if !names.is_empty() && p.document_id.is_empty() {
            meta.insert("bindings".into(), json!(names));
        }
        if let Some(sobj) = seeded.as_object() {
            for (k, v) in sobj {
                meta.insert(k.clone(), v.clone());
            }
        }
        publish_snapshot(&d, &staged_db, &mut meta, Some(&page))?;
        let views_obj = meta
            .get("views")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let lin = models::build_lineage(&names, &views_obj);
        let _ = replace_json(&d.lineage_path(), &lin);
        let _ = ws;
        info(&d)
    })();

    let _ = fs::remove_file(&marker);
    if res.is_err() {
        let _ = fs::remove_dir_all(d.document_dir());
    }
    res
}

pub fn refresh(ws: &Workspace, d: &ProjectPaths, revision: Option<&str>) -> HarnessResult<Value> {
    models::refresh(ws, d, revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::execute_widget_query;

    #[test]
    fn reopens_only_selected_datasets_and_queries_duckdb() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(Some(dir.path()));
        assert_eq!(ws.root, dir.path().canonicalize().unwrap());
        assert_eq!(ws.data_dir, ws.root);
        // Exercise archive membership, checksums and the embedded DuckDB tables
        // without requiring a frontend build. Packaging smoke uses the real assets.
        let shell = ws.root.join("bi-shell");
        for (name, content) in [
            ("dist/export/shell.html", r#"<style>body{}</style><script type="module">export {}</script>"#),
            ("node_modules/@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm", "wasm"),
            ("node_modules/@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js", "worker"),
            ("node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm", "parquet"),
        ] {
            let file = shell.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, content).unwrap();
        }
        let origin = ws.init_project("source", Some("Source"), "").unwrap();
        {
            let con = open_project_db(&origin, false).unwrap();
            con.execute_batch(
                "CREATE TABLE orders_fact AS SELECT 7 AS order_id, DATE '2026-12-14' AS pay_date,
                 'east' AS dept_l3, 420 AS net_yuan;
                 CREATE TABLE deal_snapshot AS SELECT 1 AS internal_total;",
            )
            .unwrap();
        }
        let draft = create_draft(
            &ws,
            &origin,
            Some("订单快照"),
            &["orders_fact".into()],
            None,
            false,
        )
        .unwrap();
        let source = document(&origin, draft["document_id"].as_str().unwrap()).unwrap();
        let bihx = origin.root.join("订单快照.bihx");
        save(&ws, &source, Some(&bihx), None).unwrap();

        // A different project requires reconstructing the snapshot from the archive.
        let proj = ws.init_project("bihx_probe", Some("Probe"), "").unwrap();
        let opened = open_file(&ws, &bihx, Some(&proj)).unwrap();
        let did = opened["document_id"].as_str().unwrap();
        assert_eq!(opened["format_version"], 3);
        assert_eq!(opened["dirty"], false);

        let d = document(&proj, did).unwrap();
        let rels = schema(&d).unwrap();
        assert!(rels.iter().any(|r| r["name"] == "orders_fact"));
        assert!(!rels.iter().any(|r| r["name"] == "deal_snapshot"));

        // Verify semantic query executes against materialized Rust DuckDB snapshot
        let con = open_project_db(&d, true).unwrap();
        let res = execute_widget_query(
            &con,
            &json!({
                "view": "orders_fact",
                "columns": ["order_id", "pay_date", "dept_l3", "net_yuan"],
                "limit": 10
            }),
            None,
            Some("2026-12-14"),
        )
        .unwrap();
        assert_eq!(res["row_count"], 1);
        assert_eq!(res["rows"][0]["order_id"], 7);
        assert_eq!(res["rows"][0]["net_yuan"], 420);
    }
}
