//! Trusted editing surface. Reuse Studio domain handlers in-process, without
//! exposing a TCP listener, the old chat service or general file/command APIs.
use super::*;
use axum::{
    body::{to_bytes, Body},
    http::Request,
    Router,
};
use bih_domains::{AssetManager, ExploreManager, ProjectMemoryManager, SourceManager};
use bih_page::{changes, export, models, CatalogManager};
use bih_server::{
    routes_canvas, routes_domains, routes_harness,
    state::{AppState, ScopedDocument},
};
use tokio::runtime::Runtime;
use tower::ServiceExt;

pub(super) struct Studio {
    rt: Runtime,
    routes: Router,
}

fn deny() -> Error {
    Error::new("此工作区不支持该操作或文档已切换")
}
fn ensure_version(d: &ProjectPaths, target: &Value) -> Result<()> {
    let i = documents::info(d)?;
    if field(target, "documentId")? != d.document_id
        || field(target, "revision")? != field(&i, "revision")?
    {
        return Err(Error::revision_conflict("看板已更新，请刷新后重新确认"));
    }
    Ok(())
}
fn configure(s: &Session, d: &ProjectPaths, v: &Value) -> Result<Value> {
    let mut pm = PageManager::new(&s.ws, d.clone());
    // Each action has its own history and precondition.
    if let Some(theme) = v["theme"].as_str() {
        pm.set_theme(theme)?;
    } else if let Some(filters) = v["global_filters"].as_array() {
        pm.set_global_filters(filters.clone())?;
    } else if let Some(c) = v.get("section_controls") {
        pm.set_section_controls(c.clone(), None)?;
    } else if let Some(tree) = v.get("metric_tree") {
        pm.upsert_metric_tree(tree, None)?;
    } else if let Some(m) = v.get("meta") {
        pm.set_meta(
            m["title"].as_str(),
            m["subtitle"].as_str(),
            m["org_badge"].as_str(),
            m["data_date"].as_str(),
            m["data_range"].as_str(),
            m["caliber_note"].as_str(),
            m.get("section_meta").cloned(),
            m.get("nav_groups").cloned(),
            Some(m),
        )?;
    } else {
        return Err(Error::new("未知看板设置"));
    }
    Ok(json!({"ok":true}))
}

pub(super) fn create(s: &Session, a: &Value) -> Result<Value> {
    let name = field(a, "path")?;
    let path = s.path(name, true)?;
    let tables: Vec<String> = serde_json::from_value(a["datasets"].clone())?;
    let legacy = if let Some(id) = a["template"].as_str() {
        let mut t = CatalogManager::new(&s.ws, Some(&s.project)).get_template(id)
            .ok_or_else(|| Error::new("模板不存在"))?;
        t["template"] = json!(id);
        if t["default_theme"].is_string() { t["theme"] = t["default_theme"].clone(); }
        if t.get("widgets").is_none() { t["widgets"] = json!([]); }
        Some(t)
    } else if a["legacy"] == true {
        let file = s.path(
            if s.root.join(".bih/page.json").is_file() {
                ".bih/page.json"
            } else {
                "page.json"
            },
            false,
        )?;
        if file.metadata()?.len() > 8 * 1024 * 1024 {
            return Err(deny());
        }
        Some(serde_json::from_slice::<Value>(&fs::read(file)?)?)
    } else {
        None
    };
    let widgets = legacy
        .as_ref()
        .map(|v| v["widgets"].as_array().map(Vec::as_slice).ok_or_else(deny))
        .transpose()?;
    let draft = documents::create_draft(
        &s.ws,
        &s.project,
        Some(field(a, "title")?),
        &tables,
        widgets,
        legacy.is_some(),
    )?;
    let d = documents::document(&s.project, field(&draft, "document_id")?)?;
    if let Some(old) = legacy {
        let mut pm = PageManager::new(&s.ws, d.clone());
        let mut page = pm.load_page()?;
        for key in [
            "theme",
            "subtitle",
            "template",
            "header_links",
            "nav_links",
            "insights",
            "metric_tree",
            "data_date",
            "org_badge",
            "global_filters",
            "nav_groups",
            "section_meta",
            "section_controls",
            "data_range",
            "caliber_note",
        ] {
            if let Some(v) = old.get(key) {
                page[key] = v.clone()
            }
        }
        pm.save_page(page, None)?;
    }
    runtime(&s.ws.root)?;
    documents::save_new(&s.ws, &d, &path, None)?;
    Ok(json!({"resource":name}))
}

pub(super) fn agent(s: &Session, method: &str, p: &Value) -> Result<Value> {
    let a = &p["args"];
    if method == "skill" {
        macro_rules! skills { ($($id:literal),*) => {match field(a,"name")? {
            $($id => Ok(json!({"instructions":include_str!(concat!("../../../../../skills/",$id,"/SKILL.md"))})),)*
            _ => Err(deny())
        }}}
        return skills!(
            "breakdown",
            "dashboard",
            "funnel",
            "gap",
            "html-to-bihx",
            "profile",
            "reconcile",
            "retention",
            "trend",
            "saas-revenue-audit"
        );
    }
    let ctx = &p["context"];
    if ctx["workspaceId"] != s.workspace || field(ctx, "threadId")? != field(p, "thread")? {
        return Err(deny());
    }
    let memory = ProjectMemoryManager::new(&s.ws, s.project.clone());
    match method {
        "widget_schema" => return bih_page::get_block_schema(field(a, "name")?),
        "memory" => return Ok(memory.read_memory()),
        "note" => {
            memory.add_note(field(a, "title")?, field(a, "content")?, None, "workbench")?;
            return Ok(json!({"ok":true}));
        }
        _ => {}
    }
    let target = &ctx["values"]["bi.selection"];
    let name = field(target, "path")?;
    let d = s.open(&s.path(name, false)?)?;
    ensure_version(&d, target)?;
    let mut pm = PageManager::new(&s.ws, d.clone());
    let mut result = json!({"resource":name});
    match method {
        "catalog"=>return Ok(CatalogManager::new(&s.ws,Some(&d)).list_all()),
        "library"=>{library(s,&d,a)?;return Ok(result)}
        "report"=>return s.studio.handle(s,&d,&json!({"route":"export","method":"POST","body":{
            "filename":field(a,"path")?,"mode":"snapshot","wasm_runtime":"inline","with_lineage":false,
            "allow_pii":false,"active_global_filters":target["filters"]
        }})),
        "model" => {
            let mut m = models::describe(&d)?;
            m["path"] = json!(name);
            return Ok(m);
        }
        "inspect_board" => return pm.load_page(),
        "board_query" => {
            let sql = field(a, "sql")?;
            validate_readonly_query(sql)?;
            return Ok(json!(query_json(&open_project_db(&d, true)?, sql, 100)?));
        }
        _ => {}
    }
    if target["subcardId"].is_string() && matches!(method, "edit" | "tree") {
        return Err(Error::new("仅引用了 HTML 子卡片，请先选择完整组件后修改"));
    }
    match method {
        "view" => {
            models::upsert(
                &s.ws,
                &d,
                field(a, "name")?,
                field(a, "sql")?,
                true,
                Some(field(target, "revision")?),
            )?;
        }
        "configure" => {
            configure(s, &d, &a["settings"])?;
        }
        "insert" => {
            result["inserted"] = json!(pm.insert_widgets(&[a["spec"].clone()], None)?);
        }
        "edit" | "tree" => {
            let id = field(target, "widgetId")?;
            let page = pm.load_page()?;
            let rev = changes::revisions(Some(&page))?;
            let rev = rev.get(id).and_then(Value::as_str).ok_or_else(deny)?;
            if method == "edit" {
                if a["patch"].get("id").is_some() {
                    return Err(deny());
                }
                changes::edit(
                    &mut pm,
                    id,
                    &a["patch"],
                    Some(rev),
                    false,
                    target["filters"].as_object(),
                    false,
                )?;
            } else {
                let spec = &a["spec"];
                let sub = bih_page::subtree_revision(&page, id)?;
                changes::tree_edit(
                    &mut pm,
                    field(spec, "action")?,
                    id,
                    rev,
                    spec["parent_id"].as_str(),
                    spec["index"].as_u64().map(|i| i as usize),
                    Some(&sub),
                )?;
            }
        }
        _ => return Err(deny()),
    }
    result["revision"] = documents::info(&d)?["revision"].clone();
    Ok(result)
}

fn library(s: &Session, d: &ProjectPaths, a: &Value) -> Result<Value> {
    let catalog = CatalogManager::new(&s.ws, Some(d));
    let spec = &a["spec"];
    match field(a, "name")? {
        "theme" => catalog.upsert_theme(spec, "project")?,
        "template" => catalog.upsert_template(spec, "project")?,
        "module" => catalog.upsert_module(spec, "project")?,
        "component" => catalog.upsert_component(spec, "project")?,
        _ => return Err(deny()),
    };
    Ok(json!({"ok":true}))
}
impl Studio {
    pub(super) fn new(ws: Workspace) -> Result<Self> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let routes = Router::new()
            .merge(routes_canvas::routes())
            .merge(routes_domains::routes())
            .merge(routes_harness::routes())
            .with_state(AppState::new(ws, None, None));
        Ok(Self { rt, routes })
    }
    fn handle(&self, s: &Session, d: &ProjectPaths, r: &Value) -> Result<Value> {
        let method = field(r, "method")?;
        let route = field(r, "route")?;
        let body = &r["body"];
        let raw = route.split('?').next().unwrap_or("");
        if raw.contains(['%', '\\']) || raw.split('/').any(|t| matches!(t, "." | "..")) {
            return Err(deny());
        }
        let parts = raw.split('/').collect::<Vec<_>>();
        let pid = &d.project_id;
        let did = &d.document_id;
        let project = &s.project;
        match (method, parts.as_slice()) {
            ("GET", ["snapshot"]) => {
                let pm = PageManager::new(&s.ws, d.clone());
                let page = pm.load_page()?;
                let mut model = models::describe(d)?;
                model["path"] = r["path"].clone();
                let tree = page.get("metric_tree");
                return Ok(json!({"project_id":pid,"document_id":did,"page":page,
                  "change_cursor":changes::cursor(d)?,"metadata_revision":changes::metadata_revision(Some(&page))?,
                  "revisions":changes::revisions(Some(&page))?,"history":changes::history_state(d)?,
                  "catalog":CatalogManager::new(&s.ws,Some(d)).list_all(),"model":model,"metric_tree":tree}));
            }
            ("GET", ["legacy-tree"]) => {
                let name = if s.root.join(".bih/metric_tree.json").is_file() {
                    ".bih/metric_tree.json"
                } else {
                    "metric_tree.json"
                };
                let file = s.path(name, false).map_err(|_| Error::new("当前项目没有旧指标树"))?;
                if file.metadata()?.len() > 4 * 1024 * 1024 { return Err(deny()); }
                let tree: Value = serde_json::from_slice(&fs::read(file)?)?;
                if !tree["meta"].is_object() || !tree["metrics"].is_object() { return Err(deny()); }
                return Ok(tree);
            }
            ("GET", ["data-files"]) => {
                let mut files = Vec::new();
                for f in fs::read_dir(&s.root)?.flatten().take(10000) {
                    if f.file_type()?.is_file() && source(&f.path()) {
                        files.push(f.file_name().to_string_lossy().into_owned());
                    }
                }
                files.sort();
                return Ok(json!(files));
            }
            ("GET", ["decisions"]) => {
                let state = bih_core::StateManager::new(project.clone());
                return Ok(json!({"phase":state.get_phase(),"record":state.get_decisions()}));
            }
            ("POST", ["decisions"]) => {
                // Project decisions are independent of individual BIHX documents.
                // Never replay an import to update its approval.
                let state = bih_core::StateManager::new(project.clone());
                if body.get("previous") != Some(&state.get_decisions().unwrap_or(Value::Null)) {
                    return Err(Error::revision_conflict("项目口径已更新，请重新载入核对"));
                }
                if !body["decisions"].is_object() || body["confirmed"] != true {
                    return Err(Error::new("需要确认项目口径"));
                }
                let saved = state.approve_gate(
                    Some(body["decisions"].clone()), "analyst", false,
                    body["note"].as_str().unwrap_or_default(),
                )?;
                let synced = ProjectMemoryManager::new(&s.ws, project.clone()).refresh_memory_md().is_ok();
                return Ok(json!({"phase":state.get_phase(),"record":saved["decisions"],"synced":synced}));
            }
            ("POST", ["materialize"]) if body["unlock_phase_2"] == true => {
                return Err(Error::new("请先在项目口径页确认，再单独导入数据"));
            }
            ("GET", ["project"]) => {
                return Ok(json!({
                    "phase":bih_core::StateManager::new(d.clone()).get_phase(),
                    "cards":ExploreManager::new(&s.ws,project.clone()).list_cards(),
                    "sources":SourceManager::new(&s.ws,d.clone()).list_sources(),
                    "memory":ProjectMemoryManager::new(&s.ws,project.clone()).read_memory(),
                    "assets":AssetManager::new(&s.ws,project.clone()).list_assets(None),
                    "tags":bih_domains::VALID_IMAGE_TAGS
                }))
            }
            ("GET", ["feed"]) => {
                let after = body["after"].as_i64().unwrap_or(0);
                let mut batch = changes::feed(d, after)?;
                // Match the Studio SSE contract even when polling spans a mutation.
                if batch["cursor"] != after || batch["reset"] == true {
                    batch["history"] = changes::history_state(d)?;
                }
                return Ok(batch);
            }
            ("POST", ["library"]) => return library(s, d, body),
            ("POST", ["configure"]) => return configure(s, d, body),
            ("POST", ["source"]) => {
                let path = s.path(field(body, "path")?, false)?;
                if !source(&path) {
                    return Err(deny());
                }
                return SourceManager::new(&s.ws, d.clone()).register_local_path(&path, true, "");
            }
            ("POST", ["export"]) => {
                let name = field(body, "filename")?;
                if Path::new(name).file_name().and_then(|f| f.to_str()) != Some(name)
                    || !name.ends_with(".html")
                    || name.contains(['\\', ':'])
                {
                    return Err(deny());
                }
                let target = s.root.join(name);
                let tmp = tempfile::Builder::new()
                    .prefix(".bih-export-")
                    .tempdir_in(&s.root)?;
                let output = tmp.path().join("report.html");
                let mut opts: export::ExportOptions = serde_json::from_value(body.clone())?;
                opts.allow_pii = false;
                runtime(&s.ws.root)?;
                export::export_with_options(&s.ws, d, Some(output.clone()), &opts)?;
                tempfile::TempPath::try_from_path(output)?
                    .persist_noclobber(target)
                    .map_err(|_| Error::new("导出失败，请使用未占用的文件名"))?;
                return Ok(json!({"resource":name}));
            }
            ("GET", ["assets", id, "file"]) => {
                let (mime, encoded, _) =
                    AssetManager::new(&s.ws, project.clone()).get_asset_base64(id)?;
                return Ok(json!({"url":format!("data:{mime};base64,{encoded}")}));
            }
            _ => {}
        }
        let prefix = match (method, parts.as_slice()) {
            ("GET", ["model"] | ["external"])
            | (
                "POST",
                ["views"]
                | ["refresh"]
                | ["external", "inspect" | "add" | "pack" | "relink" | "refresh"]
                | ["html"],
            ) => format!("/api/projects/{pid}/documents/{did}"),
            (
                "GET",
                ["widgets", _]
                | ["relations"]
                | ["changes", "check"]
                | ["relations", _, "schema"]
                | ["sources"]
                | ["sources", _, "preview"],
            )
            | (
                "POST",
                ["changes", "undo" | "redo"]
                | ["widgets"]
                | ["widgets", "tree" | "reorder"]
                | ["widgets", _, "query"]
                | ["query_all"]
                | ["theme"]
                | ["catalog", "apply-module"]
                | ["sql"]
                | ["materialize"]
                | ["sources", "upload"],
            )
            | ("PATCH", ["canvas", "info"] | ["widgets", _])
            | ("DELETE", ["widgets", _]) => format!("/api/projects/{pid}"),
            (
                "POST",
                ["memory", "manual" | "calibers" | "notes"]
                | ["memory", "calibers", _, "promote"]
                | ["assets", "upload"]
                | ["assets", _, "notes"]
                | ["explore", "cards"]
                | ["explore", "cards", _, "pin"],
            )
            | ("DELETE", ["explore", "cards", _])
            | ("GET", ["memory"] | ["assets"] | ["explore", "cards"]) => {
                format!("/api/projects/{pid}")
            }
            (
                "GET",
                ["schemas", _]
                | ["memory", "search"]
                | ["context", "proposals"]
                | ["context", "index"],
            )
            | ("POST", ["context", "proposals", _, "approve" | "reject"]) => "/api".into(),
            _ => return Err(deny()),
        };
        let (content, bytes) = if let Some(multipart) = body.get("multipart") {
            use base64::Engine;
            if !matches!(raw, "sources/upload" | "assets/upload") {
                return Err(deny());
            }
            let boundary = field(body, "boundary")?;
            if !boundary
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
            {
                return Err(deny());
            }
            (
                format!("multipart/form-data; boundary={boundary}"),
                base64::engine::general_purpose::STANDARD
                    .decode(multipart.as_str().ok_or_else(deny)?)
                    .map_err(|_| deny())?,
            )
        } else {
            ("application/json".to_owned(), serde_json::to_vec(body)?)
        };
        let mut req = Request::builder()
            .uri(format!("{prefix}/{route}"))
            .method(method)
            .header("content-type", content)
            .body(Body::from(bytes))
            .map_err(|_| deny())?;
        if !matches!(
            parts.first(),
            Some(&"schemas" | &"memory" | &"assets" | &"explore" | &"context")
        ) {
            req.extensions_mut().insert(ScopedDocument {
                project_id: pid.clone(),
                document_id: did.clone(),
            });
        }
        self.rt.block_on(async {
            let reply = self.routes.clone().oneshot(req).await.map_err(|_| deny())?;
            let status = reply.status();
            let bytes = to_bytes(reply.into_body(), 3_200_000)
                .await
                .map_err(|_| Error::new("数据过大，请限制查询范围"))?;
            let v: Value = serde_json::from_slice(&bytes)
                .map_err(|_| Error::new(format!("操作失败 {status}")))?;
            if !status.is_success() {
                return Err(Error::new(
                    v["message"]
                        .as_str()
                        .or_else(|| v["error"].as_str())
                        .unwrap_or("操作冲突，请刷新看板"),
                ));
            }
            Ok(v)
        })
    }
    pub(super) fn call(&self, s: &Session, args: &Value) -> Result<Value> {
        let r = &args["request"];
        let path = s.path(field(r, "path")?, false)?;
        let route = field(r, "route")?;
        let d = if route != "snapshot" && r["documentId"].is_string() {
            let d = documents::document(&s.project, field(r, "documentId")?)?;
            if Path::new(field(&documents::info(&d)?, "path")?) != path {
                return Err(deny());
            }
            d
        } else {
            s.open(&path)?
        };
        let writes = field(r, "method")? != "GET"
            && !matches!(route, "sql" | "query_all" | "external/inspect")
            && !route.ends_with("/query");
        if writes {
            ensure_version(&d, r)?;
        }
        let data = self.handle(s, &d, r)?;
        let info = documents::info(&d)?;
        Ok(
            json!({"data":data,"revision":info["revision"],"documentId":d.document_id,"dirty":info["dirty"]}),
        )
    }
}

/// Read a Studio journal only on explicit request. Isolate the parser from
/// other Studio state, queued work, provider settings and any linked files.
pub(super) fn history(s: &Session, args: &Value) -> Result<Value> {
    let base = if s.root.join(".bih").is_dir() {
        ".bih/"
    } else {
        ""
    };
    let sessions = format!("{base}sessions");
    let old = format!("{base}chat_history.json");
    let safe = |id: &str| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    };
    let file = |id: &str| s.path(&format!("{sessions}/{id}/events.jsonl"), false);
    let Some(id) = args["session"].as_str() else {
        let mut ids = std::collections::BTreeSet::new();
        if s.path(&old, false).is_ok() {
            ids.insert("default".to_string());
        }
        let dir = s.root.join(&sessions);
        if dir.is_dir() && dir.canonicalize()? == dir {
            for e in fs::read_dir(dir)?.flatten().take(5000) {
                let id = e.file_name().to_string_lossy().into_owned();
                if safe(&id) && file(&id).is_ok() {
                    ids.insert(id);
                }
            }
        }
        return Ok(json!({"sessions":ids}));
    };
    if !safe(id) {
        return Err(deny());
    }
    let temp = tempfile::tempdir_in(&s.ws.root)?;
    let mut p = s.project.clone();
    p.root = temp.path().to_path_buf();
    p.layout = bih_core::ProjectLayout::Legacy;
    let copy = |src: PathBuf, dst: PathBuf| -> Result<()> {
        if src.metadata()?.len() > 64 * 1024 * 1024 {
            return Err(Error::new("会话日志超过 64 MiB"));
        }
        fs::create_dir_all(dst.parent().ok_or_else(deny)?)?;
        fs::copy(src, dst)?;
        Ok(())
    };
    if id == "default" {
        if let Ok(src) = s.path(&old, false) {
            copy(src, p.chat_history_path())?;
        }
    }
    if let Ok(src) = file(id) {
        copy(src, p.root.join("sessions").join(id).join("events.jsonl"))?
    }
    let history=bih_agent::Journal::new(p,id).history();
    let completed = history.last().is_some_and(|v| v["role"]=="assistant" &&
        v["status"].as_str().unwrap_or("ok")=="ok" &&
        v["content"].as_str().is_some_and(|text| !text.trim().is_empty()));
    let revision=changes::metadata_revision(Some(&json!({"dialogue": history})))?;
    let items=history.into_iter().filter_map(|v|{
        let role=v["role"].as_str()?;
        if !matches!(role,"user"|"assistant"){return None}
        let text=v["content"].as_str()?;
        if text.is_empty(){return None}
        Some(json!({"role":role,"text":text.chars().take(12000).collect::<String>(),"truncated":text.chars().count()>12000}))
    }).collect::<Vec<_>>();
    let offset = args["offset"].as_u64().unwrap_or(0) as usize;
    Ok(
        json!({"completed":completed,"revision":revision,"total":items.len(),"messages":items.iter().skip(offset).take(20).collect::<Vec<_>>()}),
    )
}
