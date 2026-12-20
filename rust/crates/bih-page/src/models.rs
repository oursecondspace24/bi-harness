//! Document-local isolated model mutations, view DAG topological execution, and generation publishing.
//! Mirrors `bi_harness.page.models`.

use crate::changes;
use crate::documents::{
    self, compute_revision, copy_tables_to_dir, dataset_hashes, materialize_parquets,
    publish_snapshot, read_json_file,
};
use crate::external;
use crate::manager::PageManager;
use crate::provenance;
use crate::sections::adapt_section_cards;
use bih_core::macros::{expand_date_macros, resolve_project_data_date};
use bih_core::{
    replace_json, HarnessError, HarnessResult, ProjectLayout, ProjectPaths, StateManager, Workspace,
};
use bih_db::conn::{macro_files, open_project_db, quote_ident, validate_ident};
use bih_db::external as adapter;
use bih_db::ingest::ingest_data;
use bih_db::views::{extract_sql_dependencies, parse_view_contract, upsert_view};
use chrono::NaiveDate;
use duckdb::{AccessMode, Config, Connection};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use uuid::Uuid;

fn macro_create_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*CREATE\s+(?:OR\s+REPLACE\s+)?MACRO\s+([a-zA-Z_]\w*)\s*\(").unwrap()
    })
}

fn call_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b([a-zA-Z_]\w*)\s*\(").unwrap())
}

pub fn scope(ws: &Workspace, project_id: Option<&str>, document_id: &str) -> HarnessResult<ProjectPaths> {
    let p = ws.get_project_opt(project_id)?;
    if !document_id.is_empty() {
        return documents::document(&p, document_id);
    }
    if p.layout == ProjectLayout::Legacy || !p.document_id.is_empty() {
        return Ok(p);
    }
    Err(HarnessError::new("请先新建或选择 .bihx 草稿并指定 document_id"))
}

pub fn local_meta(d: &ProjectPaths) -> HarnessResult<Value> {
    if d.document_id.is_empty() {
        return Err(HarnessError::new("请先选择看板文档"));
    }
    read_json_file(&d.document_dir().join("local.json"))
}

pub fn describe(d: &ProjectPaths) -> HarnessResult<Value> {
    let meta = local_meta(d)?;
    let views: Vec<Value> = meta
        .get("views")
        .and_then(Value::as_object)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    let lineage = if d.lineage_path().is_file() {
        read_json_file(&d.lineage_path()).unwrap_or_else(|_| json!({"nodes": [], "edges": []}))
    } else {
        json!({"nodes": [], "edges": []})
    };
    let mut out = documents::info(d)?
        .as_object()
        .cloned()
        .unwrap_or_default();
    out.insert("views".into(), Value::Array(views));
    out.insert("relations".into(), Value::Array(documents::schema(d)?));
    out.insert(
        "data_date".into(),
        json!(resolve_project_data_date(Some(d), None)),
    );
    out.insert("lineage".into(), lineage);
    Ok(Value::Object(out))
}

pub fn definition(
    name: &str,
    sql: &str,
    names: &[String],
    data_date: &str,
    strict: bool,
) -> HarnessResult<Value> {
    validate_ident(name, "view")?;
    let expanded = expand_date_macros(sql, Some(data_date));
    let (mut deps, scratch) = extract_sql_dependencies(&expanded)?;
    if !scratch.is_empty() {
        return Err(HarnessError::new("看板视图不能依赖临时库"));
    }
    let contract = parse_view_contract(sql);
    let lookup: HashMap<String, String> = names
        .iter()
        .map(|n| (n.to_ascii_lowercase(), n.clone()))
        .collect();
    if let Some(ref parent) = contract.parent {
        deps.push(parent.clone());
    }
    let mut required = Vec::new();
    let mut seen = HashSet::new();
    for r in deps {
        let base = r.rsplit('.').next().unwrap_or(&r).to_ascii_lowercase();
        let canon = lookup
            .get(&base)
            .ok_or_else(|| HarnessError::new(format!("缺少上游数据集：{r}")))?;
        if seen.insert(canon.clone()) {
            required.push(canon.clone());
        }
    }
    Ok(json!({
        "view": name,
        "sql_text": sql,
        "dependencies": required,
        "contract": {
            "grain": contract.grain,
            "parent": contract.parent,
            "conserve": contract.conserve,
            "description": contract.description,
            "materialized": contract.materialized,
        },
        "strict": strict,
    }))
}

pub fn topo_order(deps_map: &HashMap<String, Vec<String>>) -> HarnessResult<Vec<String>> {
    let nodes: HashSet<&String> = deps_map.keys().collect();
    let mut in_deg: BTreeMap<String, usize> = BTreeMap::new();
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    for (n, deps) in deps_map {
        let mut count = 0usize;
        for d in deps {
            if nodes.contains(d) && d != n {
                children.entry(d.clone()).or_default().push(n.clone());
                count += 1;
            }
        }
        in_deg.insert(n.clone(), count);
    }
    let mut ready: Vec<String> = in_deg
        .iter()
        .filter(|(_, &deg)| deg == 0)
        .map(|(k, _)| k.clone())
        .collect();
    ready.sort();
    let mut out = Vec::new();
    while !ready.is_empty() {
        let cur = ready.remove(0);
        out.push(cur.clone());
        if let Some(ch) = children.get(&cur) {
            for next in ch {
                if let Some(deg) = in_deg.get_mut(next) {
                    *deg -= 1;
                    if *deg == 0 {
                        ready.push(next.clone());
                        ready.sort();
                    }
                }
            }
        }
    }
    if out.len() != deps_map.len() {
        let cycle: Vec<String> = deps_map
            .keys()
            .filter(|k| !out.contains(k))
            .cloned()
            .collect();
        return Err(HarnessError::new(format!(
            "视图依赖循环：{}",
            cycle.join(" → ")
        )));
    }
    Ok(out)
}

fn macro_subset(views: &Map<String, Value>, available: &Map<String, Value>) -> Map<String, Value> {
    let mut found = Map::new();
    let mut visited = HashSet::new();
    let mut stack: Vec<String> = views
        .values()
        .filter_map(|v| v.get("sql_text").and_then(Value::as_str).map(String::from))
        .collect();
    while let Some(sql) = stack.pop() {
        let low = sql.to_ascii_lowercase();
        for caps in call_name_re().captures_iter(&low) {
            let name = caps[1].to_string();
            if let Some(def) = available.get(&name).and_then(Value::as_str) {
                if visited.insert(name.clone()) {
                    stack.push(def.to_string());
                    found.insert(name, json!(def));
                }
            }
        }
    }
    found
}

fn local_macros(d: &ProjectPaths, views: &Map<String, Value>) -> Map<String, Value> {
    if views.is_empty() {
        return Map::new();
    }
    let mut available = Map::new();
    for path in macro_files(d) {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        for stmt in raw.split(';') {
            let cleaned: String = stmt
                .lines()
                .skip_while(|l| l.trim().is_empty() || l.trim_start().starts_with("--"))
                .collect::<Vec<_>>()
                .join("\n");
            let trimmed = cleaned.trim();
            if let Some(caps) = macro_create_re().captures(trimmed) {
                available.insert(caps[1].to_ascii_lowercase(), json!(trimmed));
            }
        }
    }
    macro_subset(views, &available)
}

pub fn build_lineage(names: &[String], views: &Map<String, Value>) -> Value {
    let nodes: Vec<Value> = names
        .iter()
        .map(|n| {
            json!({
                "id": n,
                "label": n,
                "kind": if views.contains_key(n) { "view" } else { "raw_table" },
            })
        })
        .collect();
    let mut edges = Vec::new();
    for (name, v) in views {
        if let Some(deps) = v.get("dependencies").and_then(Value::as_array) {
            for up in deps.iter().filter_map(Value::as_str) {
                edges.push(json!({
                    "id": format!("derive:{up}->{name}"),
                    "source": up,
                    "target": name,
                    "kind": "derivation",
                }));
            }
        }
    }
    json!({"nodes": nodes, "edges": edges})
}

pub fn portable(meta: &Value, names: &[String]) -> Value {
    let chosen: HashSet<&str> = names.iter().map(String::as_str).collect();
    let source = meta
        .get("views")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let deps_map = provenance::dependencies(meta, None);
    let mut views_out = Map::new();
    for (k, v) in &source {
        if chosen.contains(k.as_str()) {
            let all_deps_in = deps_map
                .get(k)
                .map(|ds| ds.iter().all(|d| chosen.contains(d.as_str())))
                .unwrap_or(true);
            if all_deps_in {
                views_out.insert(k.clone(), v.clone());
            }
        }
    }
    let meta_frozen: HashSet<String> = meta
        .get("frozen")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let frozen: Vec<String> = names
        .iter()
        .filter(|n| meta_frozen.contains(*n) || (source.contains_key(*n) && !views_out.contains_key(*n)))
        .cloned()
        .collect();
    let avail_macros = meta
        .get("macros")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let macros = macro_subset(&views_out, &avail_macros);
    json!({
        "views": Value::Object(views_out),
        "frozen": frozen,
        "macros": Value::Object(macros),
    })
}

pub fn write_package(
    folder: &Path,
    meta: &Value,
    page: &Value,
    names: &[String],
) -> HarnessResult<Value> {
    let data = portable(meta, names);
    let view_dir = folder.join("views");
    fs::create_dir_all(&view_dir)?;
    let views_obj = data["views"].as_object().cloned().unwrap_or_default();
    let mut views_list = Vec::new();
    for (name, view) in &views_obj {
        validate_ident(name, "view")?;
        let sql_text = view.get("sql_text").and_then(Value::as_str).unwrap_or("");
        fs::write(view_dir.join(format!("{name}.sql")), sql_text.as_bytes())?;
        let mut stripped = view.as_object().cloned().unwrap_or_default();
        stripped.remove("sql_text");
        views_list.push(Value::Object(stripped));
    }
    let lin = build_lineage(names, &views_obj);
    let dd = page
        .get("data_date")
        .and_then(Value::as_str)
        .unwrap_or("");
    let model_json = json!({
        "views": views_list,
        "frozen": data["frozen"],
        "macros": data["macros"],
        "lineage": lin,
        "data_date": dd,
    });
    replace_json(&folder.join("model.json"), &model_json)?;
    Ok(lin)
}

pub fn read_package<R>(mut read_fn: R, names: &[String], page: &Value) -> HarnessResult<Value>
where
    R: FnMut(&str) -> HarnessResult<Vec<u8>>,
{
    let raw = read_fn("model.json")?;
    let data: Value = serde_json::from_slice(&raw)?;
    let page_dd = page
        .get("data_date")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("模型日期与看板不匹配"))?;
    if data.get("data_date").and_then(Value::as_str) != Some(page_dd) {
        return Err(HarnessError::new("模型日期与看板不匹配"));
    }
    NaiveDate::parse_from_str(page_dd, "%Y-%m-%d")
        .map_err(|_| HarnessError::new("看板数据日期必须为 YYYY-MM-DD"))?;

    let name_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    let mut views_map = Map::new();
    let mut deps_for_order: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(entries) = data.get("views").and_then(Value::as_array) {
        for entry in entries {
            let vname = entry
                .get("view")
                .and_then(Value::as_str)
                .ok_or_else(|| HarnessError::new("视图与数据集清单不匹配"))?;
            validate_ident(vname, "view")?;
            if !name_set.contains(vname) || views_map.contains_key(vname) {
                return Err(HarnessError::new("视图与数据集清单不匹配"));
            }
            let sql_bytes = read_fn(&format!("views/{vname}.sql"))?;
            let sql = String::from_utf8(sql_bytes)
                .map_err(|_| HarnessError::new("视图 SQL 不是有效的 UTF-8"))?;
            let strict = entry.get("strict").and_then(Value::as_bool).unwrap_or(false);
            let view = definition(vname, &sql, names, page_dd, strict)?;
            if view.get("dependencies") != entry.get("dependencies")
                || view.get("contract") != entry.get("contract")
            {
                return Err(HarnessError::new("视图定义与建模契约不匹配"));
            }
            let dlist: Vec<String> = view["dependencies"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                .unwrap_or_default();
            deps_for_order.insert(vname.to_string(), dlist);
            views_map.insert(vname.to_string(), view);
        }
    }
    topo_order(&deps_for_order)?;
    let frozen = data
        .get("frozen")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("冻结视图清单不匹配"))?
        .clone();
    let macros = data
        .get("macros")
        .and_then(Value::as_object)
        .ok_or_else(|| HarnessError::new("模型宏信息不完整"))?
        .clone();
    for v in macros.values() {
        if !v.is_string() {
            return Err(HarnessError::new("模型宏信息不完整"));
        }
    }
    for f in &frozen {
        let Some(fname) = f.as_str() else {
            return Err(HarnessError::new("冻结视图清单不匹配"));
        };
        if !name_set.contains(fname) || views_map.contains_key(fname) {
            return Err(HarnessError::new("冻结视图清单不匹配"));
        }
    }
    if data.get("lineage") != Some(&build_lineage(names, &views_map)) {
        return Err(HarnessError::new("模型血缘不匹配"));
    }
    Ok(json!({
        "views": Value::Object(views_map),
        "macros": Value::Object(macros),
        "frozen": Value::Array(frozen),
    }))
}

pub fn seed(
    p: &ProjectPaths,
    names: &[String],
    data_date: &str,
    legacy: bool,
) -> HarnessResult<Value> {
    if !p.document_id.is_empty() {
        let meta = local_meta(p)?;
        let mut out = portable(&meta, names)
            .as_object()
            .cloned()
            .unwrap_or_default();
        if let Value::Object(cloned) = external::clone_bindings(&meta, names)? {
            for (k, v) in cloned {
                out.insert(k, v);
            }
        }
        return Ok(Value::Object(out));
    }
    if !legacy {
        return Ok(json!({}));
    }
    let mut views = Map::new();
    let mut frozen = Vec::new();
    for name in names {
        validate_ident(name, "dataset")?;
        let mut path = p.views_dir().join(format!("{name}.sql"));
        if p.layout == ProjectLayout::Folder && p.is_initialized() && !path.is_file() {
            path = p.root.join("views").join(format!("{name}.sql"));
        }
        if path.is_file() {
            let sql = fs::read_to_string(&path)?;
            match definition(name, &sql, names, data_date, false) {
                Ok(def) => {
                    views.insert(name.clone(), def);
                }
                Err(_) => frozen.push(json!(name)),
            }
        }
    }
    let macros = local_macros(p, &views);
    Ok(json!({
        "views": Value::Object(views),
        "frozen": Value::Array(frozen),
        "macros": Value::Object(macros),
    }))
}

fn import_one(
    stage: &ProjectPaths,
    name: &str,
    spec: &Value,
    append: bool,
) -> HarnessResult<Value> {
    let src_str = spec
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("缺少源文件路径"))?;
    let src = adapter::check_file(Path::new(src_str))?.to_path_buf();
    let temp = if append {
        format!("incoming_{}", Uuid::new_v4().simple())
    } else {
        name.to_string()
    };
    let ext = adapter::ext_lower(&src);
    let mut profile = if adapter::is_database_ext(&ext) {
        adapter::import_database(
            stage,
            &temp,
            &src,
            spec.get("source_table").and_then(Value::as_str),
            spec.get("source_schema").and_then(Value::as_str),
        )?
    } else {
        let res = ingest_data(
            stage,
            &src,
            &temp,
            spec.get("sheet_name").and_then(Value::as_str),
        )?;
        res["profile"].clone()
    };
    if append {
        let con = open_project_db(stage, false)?;
        con.execute(
            &format!(
                "INSERT INTO {} BY NAME SELECT * FROM {}",
                quote_ident(name),
                quote_ident(&temp)
            ),
            [],
        )
        .map_err(|e| HarnessError::new(format!("追加表数据失败: {e}")))?;
        let _ = con.execute(&format!("DROP TABLE {}", quote_ident(&temp)), []);
        let rc: i64 = con
            .query_row(&format!("SELECT COUNT(*) FROM {}", quote_ident(name)), [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        if let Some(pobj) = profile.as_object_mut() {
            pobj.insert("row_count".into(), json!(rc));
        }
    }
    Ok(profile)
}

#[derive(Default)]
pub struct MutateOpts {
    pub specs: Option<Vec<Value>>,
    pub view: Option<(String, String)>,
    pub refresh: bool,
    pub strict: bool,
    pub revision: Option<String>,
    pub page_override: Option<Value>,
    pub source_ids: Option<HashSet<String>>,
    pub relink: Option<HashMap<String, PathBuf>>,
    pub capture_originals: bool,
    pub html_dataset: Option<(String, Vec<Value>)>,
}

pub fn mutate(ws: &Workspace, d: &ProjectPaths, opts: MutateOpts) -> HarnessResult<Value> {
    StateManager::new(d.clone()).enforce_patch_scope_for_page_init()?;
    let mut meta = local_meta(d)?;
    let before = documents::info(d)?;
    if let Some(ref rev) = opts.revision {
        if before["revision"].as_str() != Some(rev.as_str()) {
            return Err(HarnessError::revision_conflict(
                "文档已更新，请重新读取模型后重试",
            ));
        }
    }
    let page = match opts.page_override.clone() {
        Some(p) => p,
        None => read_json_file(&d.page_path())?,
    };
    if opts.capture_originals {
        if let Some(ref sids) = opts.source_ids {
            let modes = meta
                .as_object_mut()
                .unwrap()
                .entry("modes")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
            for sid in sids {
                modes.insert(sid.clone(), json!("file"));
            }
        }
    }

    let tmp = tempfile::tempdir_in(d.document_dir())?;
    let folder = tmp.path();
    let stage = ProjectPaths {
        project_id: d.project_id.clone(),
        root: folder.to_path_buf(),
        workspace_root: d.workspace_root.clone(),
        layout: ProjectLayout::Legacy,
        extra_roots: d.extra_roots.clone(),
        document_id: String::new(),
        model_stage: true,
    };
    if d.duckdb_path().is_file() {
        fs::copy(d.duckdb_path(), stage.duckdb_path())?;
    }
    replace_json(&stage.page_path(), &page)?;

    if let Some((ref name, ref rows)) = opts.html_dataset {
        crate::html_data::write_rows(&stage, &mut meta, name, rows)?;
    }

    let mut details = Map::new();
    let mut names: Vec<String> = meta
        .get("datasets")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let mut selected: Vec<String> = meta
        .get("selected_datasets")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_else(|| names.clone());
    let mut missing: HashSet<String> = meta
        .get("missing")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let mut affected: HashSet<String> = HashSet::new();

    if opts.refresh {
        let sources = external::collect_sources(&mut meta);
        let has_files = !sources.is_empty();
        let has_bindings = meta
            .get("bindings")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        let has_views = meta
            .get("views")
            .and_then(Value::as_object)
            .is_some_and(|m| !m.is_empty());
        if !(has_files || has_bindings || has_views) {
            return Err(HarnessError::new("未绑定项目数据源，继续使用文件快照"));
        }
        if has_bindings && opts.source_ids.is_none() {
            let bindings: Vec<String> = meta["bindings"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect();
            let base_proj = d.with_document("");
            copy_tables_to_dir(&base_proj, &bindings, folder)?;
            let con = open_project_db(&stage, false)?;
            for bname in &bindings {
                let pq = folder.join(format!("{bname}.parquet"));
                let esc = pq.to_string_lossy().replace('\'', "''");
                con.execute(
                    &format!(
                        "CREATE OR REPLACE TABLE {} AS SELECT * FROM read_parquet('{esc}')",
                        quote_ident(bname)
                    ),
                    [],
                )
                .map_err(|e| HarnessError::new(e.to_string()))?;
            }
        }
        if let Some(ref relink_map) = opts.relink {
            if let Some(files_obj) = meta.get_mut("files").and_then(Value::as_object_mut) {
                for rows in files_obj.values_mut().filter_map(Value::as_array_mut) {
                    for row in rows.iter_mut().filter_map(Value::as_object_mut) {
                        if let Some(sid) = row.get("source_id").and_then(Value::as_str) {
                            if let Some(src) = relink_map.get(sid) {
                                row.insert("source".into(), json!(src.to_string_lossy()));
                                if let Some(fname) = src.file_name().and_then(|n| n.to_str()) {
                                    row.insert("filename".into(), json!(fname));
                                }
                            }
                        }
                    }
                }
            }
        }
        let cap_ids: HashSet<String> = match &opts.source_ids {
            Some(ids) => ids.clone(),
            None => sources
                .iter()
                .filter(|(_, v)| v.get("path").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
                .map(|(k, _)| k.clone())
                .collect(),
        };
        external::capture(d, &mut meta, &cap_ids)?;

        let files_snapshot = meta
            .get("files")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (tname, rows_val) in &files_snapshot {
            let Some(rows) = rows_val.as_array() else {
                continue;
            };
            if let Some(ref sids) = opts.source_ids {
                if !rows.iter().any(|r| {
                    r.get("source_id")
                        .and_then(Value::as_str)
                        .is_some_and(|s| sids.contains(s))
                }) {
                    continue;
                }
            }
            let mut imports = Vec::new();
            for row in rows {
                imports.push(external::import_spec(d, &meta, row)?);
            }
            let all_have_src = imports.iter().all(|r| {
                r.get("source")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            });
            if !all_have_src {
                if opts.relink.is_some() {
                    continue;
                }
                if opts.source_ids.is_none() && !missing.contains(tname) {
                    continue;
                }
                return Err(HarnessError::new(format!(
                    "请先重新连接 {tname} 的全部源文件"
                )));
            }
            for (i, row) in imports.iter().enumerate() {
                import_one(&stage, tname, row, i != 0)?;
            }
            affected.insert(tname.clone());
            missing.remove(tname);
        }
    }

    if let Some(ref specs) = opts.specs {
        let mut materialized = Vec::new();
        for spec in specs {
            let tname = spec
                .get("table_name")
                .and_then(Value::as_str)
                .ok_or_else(|| HarnessError::new("缺少表名"))?;
            validate_ident(tname, "table_name")?;
            let mode = spec.get("mode").and_then(Value::as_str).unwrap_or("replace");
            let is_view = meta
                .get("views")
                .and_then(Value::as_object)
                .is_some_and(|m| m.contains_key(tname));
            let is_html = meta
                .get("html_dependencies")
                .and_then(Value::as_object)
                .is_some_and(|m| m.contains_key(tname));
            if mode == "create" && names.iter().any(|n| n == tname) {
                return Err(HarnessError::new("同名数据集已存在，请修改目标表名"));
            }
            if !matches!(mode, "replace" | "append" | "create") || is_view || is_html {
                return Err(HarnessError::new(
                    "请使用 create/replace/append 导入基础表，不能覆盖视图或 HTML 数据集",
                ));
            }
            if !names.iter().any(|n| n == tname)
                && names.iter().any(|n| n.eq_ignore_ascii_case(tname))
            {
                return Err(HarnessError::new("同名数据集大小写不一致"));
            }
            let append = mode == "append" && names.iter().any(|n| n == tname);
            let in_files = meta
                .get("files")
                .and_then(Value::as_object)
                .is_some_and(|m| m.contains_key(tname));
            if append && (missing.contains(tname) || !in_files) {
                return Err(HarnessError::new(
                    "不能向缺少完整来源的快照追加数据，请先重新连接或替换",
                ));
            }
            let source = external::bind(&mut meta, spec)?;
            missing.remove(tname);
            let imp = external::import_spec(d, &meta, &source)?;
            let profile = import_one(&stage, tname, &imp, append)?;
            let row_count = profile.get("row_count").cloned().unwrap_or(json!(0));
            details.insert("profile".into(), profile);
            details.insert("row_count".into(), row_count.clone());
            materialized.push(json!({
                "table_name": tname,
                "row_count": row_count,
                "mode": mode,
                "source_id": source["source_id"],
                "sheet": source.get("sheet_name").cloned().unwrap_or(Value::Null),
            }));
            let files_obj = meta
                .as_object_mut()
                .unwrap()
                .entry("files")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
            if !append {
                files_obj.insert(tname.to_string(), json!([source]));
            } else if let Some(arr) = files_obj.get_mut(tname).and_then(Value::as_array_mut) {
                arr.push(source);
            }
            if let Some(arr) = meta.get_mut("bindings").and_then(Value::as_array_mut) {
                arr.retain(|v| v.as_str() != Some(tname));
            }
            if let Some(arr) = meta.get_mut("frozen").and_then(Value::as_array_mut) {
                arr.retain(|v| v.as_str() != Some(tname));
            }
            if !names.iter().any(|n| n == tname) {
                names.push(tname.to_string());
                selected.push(tname.to_string());
            }
            affected.insert(tname.to_string());
        }
        details.insert("materialized".into(), Value::Array(materialized));
    }

    if let Some((ref vname, ref sql_text)) = opts.view {
        validate_ident(vname, "view")?;
        let exists_as_view = meta
            .get("views")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key(vname));
        if !exists_as_view && names.iter().any(|n| n.eq_ignore_ascii_case(vname)) {
            return Err(HarnessError::new("不能用视图覆盖已有表，请更换名称"));
        }
        if !names.iter().any(|n| n == vname) {
            names.push(vname.clone());
            selected.push(vname.clone());
        }
        let dd = resolve_project_data_date(Some(&stage), Some(&page));
        let def = definition(vname, sql_text, &names, &dd, opts.strict)?;
        meta.as_object_mut()
            .unwrap()
            .entry("views")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap()
            .insert(vname.clone(), def);
        affected.insert(vname.clone());
    }

    meta["datasets"] = json!(names);
    meta["selected_datasets"] = json!(selected);

    let views_obj = meta
        .get("views")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let macros = local_macros(d, &views_obj);
    if let Some(prev_macros) = meta.get("macros").and_then(Value::as_object) {
        for (mname, msql) in macro_subset(&views_obj, prev_macros) {
            if macros.get(&mname) != Some(&msql) {
                return Err(HarnessError::new(format!(
                    "请先启用与看板匹配的本机宏 {mname}，已保留快照"
                )));
            }
        }
    }
    meta["macros"] = Value::Object(macros.clone());

    let stage_dd = resolve_project_data_date(Some(&stage), Some(&page));
    let fp_map = provenance::footprints(&meta, Some(&stage_dd));
    let order_input: HashMap<String, Vec<String>> = fp_map
        .iter()
        .map(|(k, (deps, _))| {
            let mut v: Vec<String> = deps.iter().cloned().collect();
            v.sort();
            (k.clone(), v)
        })
        .collect();
    let order = topo_order(&order_input)?;

    if !macros.is_empty() {
        let con = open_project_db(&stage, false)?;
        let _ = con.execute("SET enable_external_access = false", []);
        for msql in macros.values().filter_map(Value::as_str) {
            con.execute_batch(msql)
                .map_err(|e| HarnessError::new(format!("加载宏失败: {e}")))?;
        }
    }

    for vname in &order {
        let item = &views_obj[vname];
        let (deps, opaque) = &fp_map[vname];
        let explicit = opts.view.as_ref().is_some_and(|(n, _)| n == vname);
        if *opaque && missing.contains(vname) && !explicit {
            continue;
        }
        if (opts.specs.is_some() || opts.view.is_some() || opts.source_ids.is_some())
            && !affected.contains(vname)
            && affected.is_disjoint(deps)
            && !*opaque
        {
            continue;
        }
        affected.insert(vname.clone());
        let dep_missing = !missing.is_disjoint(deps)
            || (*opaque && explicit && missing.iter().any(|m| m != vname));
        if dep_missing {
            if explicit {
                return Err(HarnessError::new(
                    "依赖的外部数据待重连；请明确写出上游关系后重试",
                ));
            }
            missing.insert(vname.clone());
            continue;
        }
        missing.remove(vname);
        let vsql = item.get("sql_text").and_then(Value::as_str).unwrap_or("");
        let vstrict = opts.strict || item.get("strict").and_then(Value::as_bool).unwrap_or(false);
        let res = upsert_view(ws, &stage, vname, Some(vsql), None, vstrict)?;
        if explicit {
            details.insert("audit".into(), res["audit"].clone());
        }
    }

    let mut missing_sorted: Vec<String> = missing.into_iter().collect();
    missing_sorted.sort();
    meta["missing"] = json!(missing_sorted);

    if opts.specs.is_some() {
        let live: HashSet<String> = external::collect_sources(&mut meta)
            .keys()
            .cloned()
            .collect();
        for key in ["modes", "originals"] {
            if let Some(m) = meta.get_mut(key).and_then(Value::as_object_mut) {
                m.retain(|k, _| live.contains(k));
            }
        }
    }

    let live_names: Vec<String> = names
        .iter()
        .filter(|n| !missing_sorted.contains(n))
        .cloned()
        .collect();
    let data_dir = folder.join("datasets");
    fs::create_dir_all(&data_dir)?;
    copy_tables_to_dir(&stage, &live_names, &data_dir)?;
    let hashes = dataset_hashes(&data_dir, &live_names)?;
    let staged_db = folder.join("staged.duckdb");
    materialize_parquets(&data_dir, &live_names, &staged_db)?;

    let old_hashes = meta
        .get("dataset_hashes")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let changed: Vec<String> = names
        .iter()
        .filter(|n| hashes.get(*n) != old_hashes.get(*n))
        .cloned()
        .collect();

    let mut sizes_map = Map::new();
    for n in &live_names {
        let sz = fs::metadata(data_dir.join(format!("{n}.parquet")))
            .map(|m| m.len())
            .unwrap_or(0);
        sizes_map.insert(n.clone(), json!(sz));
    }
    meta["dataset_hashes"] = Value::Object(hashes);
    meta["dataset_sizes"] = Value::Object(sizes_map);

    if changed.is_empty()
        && opts.refresh
        && before["revision"].as_str() == Some(compute_revision(&page, &meta)?.as_str())
    {
        return Ok(before);
    }

    // Validate affected widget queries against staged snapshot before publishing
    {
        let ro_cfg = Config::default()
            .access_mode(AccessMode::ReadOnly)
            .map_err(|e| HarnessError::new(e.to_string()))?
            .enable_external_access(false)
            .map_err(|e| HarnessError::new(e.to_string()))?;
        let ro_con = Connection::open_with_flags(&staged_db, ro_cfg)
            .map_err(|e| HarnessError::new(e.to_string()))?;
        let pm = PageManager::new(ws, d.clone());
        let changed_set: HashSet<&str> = changed.iter().map(String::as_str).collect();
        if let Some(ws_arr) = page.get("widgets").and_then(Value::as_array) {
            for widget in ws_arr {
                let Some(q) = widget.get("query").and_then(Value::as_object) else {
                    continue;
                };
                if external::missing_result(widget, &missing_sorted).is_some() {
                    continue;
                }
                let mut touched = Vec::new();
                if let Some(v) = q.get("view").and_then(Value::as_str) {
                    touched.push(v);
                }
                if let Some(extra) = q.get("extra_views").and_then(Value::as_array) {
                    touched.extend(extra.iter().filter_map(Value::as_str));
                }
                let need_check = opts.page_override.is_some()
                    || q.get("sql_query").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
                    || touched.iter().any(|t| changed_set.contains(t));
                if need_check {
                    let wid = widget.get("id").and_then(Value::as_str).unwrap_or("");
                    pm.query_widget_data(wid, None, Some(&ro_con), Some(widget), Some(&page))?;
                }
            }
        }
    }

    if let Some(ref po) = opts.page_override {
        let old_page = adapt_section_cards(&read_json_file(&d.page_path())?)?;
        changes::log_page(d, Some(&old_page), po, true, None, None)?;
    }

    let mut meta_obj = meta.as_object().cloned().unwrap_or_default();
    publish_snapshot(d, &staged_db, &mut meta_obj, opts.page_override.as_ref())?;

    // Write portable lineage.json into model_dir
    let lin = build_lineage(&names, &views_obj);
    let _ = fs::create_dir_all(d.model_dir());
    let _ = replace_json(&d.lineage_path(), &lin);

    if let Some(cdb) = changes::open_changes_db(d, true)? {
        let _ = changes::record_event(&cdb, &json!({"kind": "datasets", "names": changed}));
    }

    if opts.refresh || opts.specs.is_some() {
        if let Ok(cur_meta) = local_meta(d) {
            external::clean_cache(d, &cur_meta);
        }
    }

    if opts.refresh {
        documents::info(d)
    } else {
        let mut res = describe(d)?.as_object().cloned().unwrap_or_default();
        for (k, v) in details {
            res.insert(k, v);
        }
        Ok(Value::Object(res))
    }
}

#[allow(clippy::too_many_arguments)]
pub fn ingest(
    ws: &Workspace,
    d: &ProjectPaths,
    source: &str,
    table_name: &str,
    sheet_name: Option<&str>,
    mode: &str,
    revision: Option<&str>,
    null_strings: Option<Vec<String>>,
    source_table: Option<&str>,
    source_schema: Option<&str>,
) -> HarnessResult<Value> {
    let resolved = external::resolve_path(ws, d, source)?;
    let mut spec = Map::new();
    spec.insert("source".into(), json!(resolved.to_string_lossy()));
    spec.insert("table_name".into(), json!(table_name));
    spec.insert("mode".into(), json!(mode));
    if let Some(s) = sheet_name {
        spec.insert("sheet_name".into(), json!(s));
    }
    if let Some(ns) = null_strings {
        spec.insert("null_strings".into(), json!(ns));
    }
    if let Some(st) = source_table {
        spec.insert("source_table".into(), json!(st));
    }
    if let Some(ss) = source_schema {
        spec.insert("source_schema".into(), json!(ss));
    }
    mutate(
        ws,
        d,
        MutateOpts {
            specs: Some(vec![Value::Object(spec)]),
            revision: revision.map(String::from),
            ..Default::default()
        },
    )
}

pub fn upsert(
    ws: &Workspace,
    d: &ProjectPaths,
    view_name: &str,
    sql_text: &str,
    strict: bool,
    revision: Option<&str>,
) -> HarnessResult<Value> {
    mutate(
        ws,
        d,
        MutateOpts {
            view: Some((view_name.to_string(), sql_text.to_string())),
            strict,
            revision: revision.map(String::from),
            ..Default::default()
        },
    )
}

pub fn rebuild(
    ws: &Workspace,
    d: &ProjectPaths,
    strict: bool,
    page: Option<&Value>,
) -> HarnessResult<Value> {
    if let Some(p) = page {
        let dd = p.get("data_date").and_then(Value::as_str).unwrap_or("");
        NaiveDate::parse_from_str(dd, "%Y-%m-%d")
            .map_err(|_| HarnessError::new("看板数据日期必须为 YYYY-MM-DD"))?;
    }
    let result = mutate(
        ws,
        d,
        MutateOpts {
            strict,
            page_override: page.cloned(),
            ..Default::default()
        },
    )?;
    let mut deps_map: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(vs) = result.get("views").and_then(Value::as_array) {
        for v in vs {
            if let Some(name) = v.get("view").and_then(Value::as_str) {
                let deps = v
                    .get("dependencies")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
                    .unwrap_or_default();
                deps_map.insert(name.to_string(), deps);
            }
        }
    }
    let order = topo_order(&deps_map)?;
    let mut out = result.as_object().cloned().unwrap_or_default();
    out.insert("refreshed_count".into(), json!(order.len()));
    out.insert("order".into(), json!(order));
    Ok(Value::Object(out))
}

pub fn refresh(ws: &Workspace, d: &ProjectPaths, revision: Option<&str>) -> HarnessResult<Value> {
    mutate(
        ws,
        d,
        MutateOpts {
            refresh: true,
            revision: revision.map(String::from),
            ..Default::default()
        },
    )
}
