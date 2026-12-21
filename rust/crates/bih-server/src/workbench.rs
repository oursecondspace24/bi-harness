//! Private JSON-RPC over inherited pipes. No HTTP listener, account or agent loop.
#[path = "workbench/studio.rs"]
mod studio;
use bih_core::{HarnessError as Error, HarnessResult as Result, ProjectPaths, Workspace};
use bih_db::{external, open_project_db, query_json, validate_readonly_query};
use bih_page::{documents, PageManager};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead},
    path::{Component, Path, PathBuf},
};

fn field<'a>(obj: &'a Value, key: &str) -> Result<&'a str> {
    obj[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Error::new(format!("缺少字段 {key}")))
}
struct Session {
    root: PathBuf,
    ws: Workspace,
    project: ProjectPaths,
    workspace: String,
    studio: studio::Studio,
}
fn runtime(root: &Path) -> Result<()> {
    macro_rules! resource {
        ($path:literal) => {
            let path = root.join("bi-shell").join($path);
            fs::create_dir_all(path.parent().unwrap())?;
            let data = include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../bi-shell/",
                $path
            ));
            if fs::read(&path).ok().as_deref() != Some(&data[..]) {
                fs::write(path, data)?;
            }
        };
    }
    resource!("dist/export/shell.html");
    resource!("dist/export/duckdb.wasm.gz");
    resource!("dist/export/duckdb.worker.js.gz");
    resource!("dist/export/parquet.wasm.gz");
    resource!("node_modules/@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm");
    resource!("node_modules/@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js");
    resource!("node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm");
    Ok(())
}
fn ext(path: &Path) -> String {
    path.extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}
fn source(path: &Path) -> bool {
    matches!(
        ext(path).as_str(),
        "csv" | "tsv" | "xlsx" | "xls" | "duckdb" | "parquet"
    )
}
impl Session {
    fn init(p: &Value) -> Result<Self> {
        if p["version"] != 1 {
            return Err(Error::new("协议版本不兼容"));
        }
        let root = fs::canonicalize(field(p, "root")?)?;
        let dir = fs::canonicalize(field(p, "dataDir")?)?;
        if dir != fs::canonicalize(".")? || !root.is_dir() {
            return Err(Error::new("工作区无效"));
        }
        fs::create_dir_all(dir.join("shared"))?;
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("shared/INDEX.md"))?;
        let mut ws = Workspace::new(Some(&dir));
        ws.source_root = Some(root.clone());
        if ws.root != dir || ws.data_dir != dir {
            return Err(Error::new("工作区配置冲突"));
        }
        let project = ws
            .get_project("studio")
            .or_else(|_| ws.init_project("studio", Some("BI Harness"), ""))?;
        Ok(Self {
            studio: studio::Studio::new(ws.clone())?,
            root,
            project,
            ws,
            workspace: field(p, "workspace")?.into(),
        })
    }
    fn path(&self, name: &str, new: bool) -> Result<PathBuf> {
        let path = Path::new(name);
        let denied = || Error::new("只允许工作区内的普通文件");
        if name.contains(['*', '?', '[', ']', '\\', ':'])
            || path
                .components()
                .any(|p| !matches!(p, Component::Normal(_)))
            || path.file_name().is_none()
        {
            return Err(denied());
        }
        let path = self.root.join(path);
        let parent = path.parent().ok_or_else(denied)?;
        if parent.canonicalize()? != parent || !parent.starts_with(&self.root) {
            return Err(denied());
        }
        if new {
            if ext(&path) != "bihx"
                || !matches!(path.symlink_metadata(),Err(e) if e.kind()==io::ErrorKind::NotFound)
            {
                return Err(Error::new("请选择未被占用的 .bihx 文件名"));
            }
        } else if !path.symlink_metadata()?.is_file() || path.canonicalize()? != path {
            return Err(denied());
        }
        Ok(path)
    }
    fn open(&self, path: &Path) -> Result<ProjectPaths> {
        if ext(path) != "bihx" {
            return Err(Error::new("请选择 BIHX"));
        }
        let entry = documents::open_file(&self.ws, path, Some(&self.project))?;
        let doc = documents::document(&self.project, field(&entry, "document_id")?)?;
        if Path::new(field(&documents::info(&doc)?, "path")?) != path {
            return Err(Error::new("文档路径冲突"));
        }
        Ok(doc)
    }
    fn snapshot(&self, d: &ProjectPaths, name: &str, filters: &Value) -> Result<Value> {
        let pm = PageManager::new(&self.ws, d.clone());
        let page = pm.load_page()?;
        let info = documents::info(d)?;
        let mut widgets = vec![];
        for w in page["widgets"].as_array().into_iter().flatten().take(100) {
            let Some(id) = w["id"].as_str() else { continue };
            if matches!(w["type"].as_str(), Some("card" | "layout" | "control_bar")) {
                continue;
            }
            let mut data = pm
                .query_widget_data(id, filters.as_object(), None, Some(w), Some(&page))
                .unwrap_or_else(|_| json!({"error":"组件数据暂不可用"}));
            if let Some(rows) = data["rows"].as_array_mut() {
                rows.truncate(50)
            }
            widgets.push(json!({"id":id,"title":w["title"],"type":w["type"],"label":w["label_field"],"value":w["value_field"],"data":data}));
        }
        Ok(
            json!({"path":name,"documentId":info["document_id"],"revision":info["revision"],"dirty":info["dirty"],"title":page["title"],"widgets":widgets,"filters":page["global_filters"],
                "professional":page["metric_tree"].is_object() || page["section_controls"].as_object().is_some_and(|v|!v.is_empty()) ||
                    ["nav_links","header_links","nav_groups"].iter().any(|k|page[*k].as_array().is_some_and(|v|!v.is_empty()))}),
        )
    }
    fn call(&self, method: &str, p: &Value) -> Result<Value> {
        let a = &p["args"];
        match method {
            "boards" => {
                let mut drafts = vec![];
                for item in documents::listing(&self.project)? {
                    let Some(path) = item["path"].as_str().map(Path::new) else { continue };
                    let Ok(relative) = path.strip_prefix(&self.root) else { continue };
                    if ext(path) != "bihx" || !relative.components().all(|c| matches!(c,Component::Normal(_))) { continue; }
                    if path.try_exists()? && !item["dirty"].as_bool().unwrap_or(false) { continue; }
                    drafts.push(json!({"path":relative,"documentId":item["document_id"],"revision":item["revision"],"missing":!path.exists()}));
                }
                let catalog = bih_page::CatalogManager::new(&self.ws, Some(&self.project)).list_all();
                let templates: Vec<_> = ["builtin_templates","custom_templates"].iter()
                    .flat_map(|key| catalog[*key].as_array().into_iter().flatten())
                    .map(|t| json!({"id": t["id"], "name":t["name"]})).collect();
                Ok(json!({"drafts":drafts,"templates":templates}))
            }
            "history" => studio::history(self, a),
            "studio" => self.studio.call(self, a),
            "model" | "view" | "edit" | "insert" | "tree" | "board_query" | "inspect_board"
            | "configure" | "skill" | "catalog" | "widget_schema" | "memory" | "note"
            | "library" | "report" => studio::agent(self, method, p),
            "new" => studio::create(self, a),
            "sources" => {
                let mut items = Vec::new();
                for f in fs::read_dir(&self.root)?.flatten().take(10000) {
                    if f.file_type()?.is_file() && (source(&f.path()) || ext(&f.path()) == "bihx") {
                        items.push(f.file_name().to_string_lossy().into_owned())
                    }
                }
                items.sort();
                Ok(json!(items))
            }
            "inspect" | "import" => {
                let path = self.path(field(a, "path")?, false)?;
                if !source(&path) {
                    return Err(Error::new("不支持此数据源"));
                }
                if method == "inspect" {
                    return external::inspect_external_file(&path);
                }
                let table = field(a, "table")?;
                bih_db::validate_ident(table, "table")?;
                if bih_db::list_relations(&open_project_db(&self.project, true)?)?
                    .iter()
                    .any(|t| t.name.eq_ignore_ascii_case(table))
                {
                    return Err(Error::new("表已存在，请使用新表名"));
                }
                if ext(&path) == "duckdb" {
                    external::import_database(
                        &self.project,
                        table,
                        &path,
                        a["source_table"].as_str(),
                        a["source_schema"].as_str(),
                    )?;
                } else {
                    bih_db::ingest_data(&self.project, &path, table, a["sheet_name"].as_str())?;
                }
                Ok(json!({"table":table}))
            }
            "schema" => Ok(json!(documents::schema(&self.project)?)),
            "query" => {
                let sql = field(a, "sql")?.trim().trim_end_matches(';');
                validate_readonly_query(sql)?;
                let skip = a["offset"].as_u64().unwrap_or(0);
                let limit = a["limit"].as_u64().unwrap_or(40).min(100);
                let con = open_project_db(&self.project, true)?;
                let page = query_json(
                    &con,
                    &format!("SELECT * FROM ({sql}\n) t LIMIT {limit} OFFSET {skip}"),
                    limit as usize,
                )?;
                Ok(json!(page))
            }
            "create" => {
                let name = field(a, "path")?;
                let path = self.path(name, true)?;
                let table = field(a, "table")?;
                let label = field(a, "label")?;
                let value = field(a, "value")?;
                let title = field(a, "title")?;
                let chart = json!({"id":"chart","type":"horizontal_bar","title":title,"label_field":label,"value_field":"metric","query":{"view":table,"dimensions":[label],"measures":[{"column":value,"op":"sum","alias":"metric"}],"limit":50}});
                let draft = documents::create_draft(
                    &self.ws,
                    &self.project,
                    Some(title),
                    &[table.to_owned()],
                    Some(&[chart]),
                    false,
                )?;
                let d = documents::document(&self.project, field(&draft, "document_id")?)?;
                runtime(&self.ws.root)?;
                documents::save_new(&self.ws, &d, &path, None)?;
                Ok(json!({"resource":name}))
            }
            "open" | "save" | "discard" | "patch" | "selected" => {
                let frozen = &p["context"]["values"]["bi.selection"];
                let selected = matches!(method, "patch" | "selected");
                let target = if selected { frozen } else { a };
                if selected
                    && (p["context"]["workspaceId"] != self.workspace
                        || p["context"]["threadId"] != p["thread"]
                        || field(p, "thread")?.is_empty())
                {
                    return Err(Error::new("请重新选择图表"));
                }
                let name = field(target, "path")?;
                let copying = method == "save" && a["saveAs"].is_string();
                // A stale or missing original must not prevent rescuing a dirty draft.
                let (path, d) = if copying {
                    let d = documents::document(&self.project, field(a, "documentId")?)?;
                    let path = self.root.join(name);
                    if !path.starts_with(&self.root)
                        || Path::new(field(&documents::info(&d)?, "path")?) != path
                    {
                        return Err(Error::new("文档与路径不匹配"));
                    }
                    (path, d)
                } else {
                    let path = self.path(name, false)?;
                    let d = self.open(&path)?;
                    (path, d)
                };
                let info = documents::info(&d)?;
                if method == "open" {
                    return self.snapshot(&d, name, &a["filters"]);
                }
                if field(target, "revision")? != field(&info, "revision")?
                    || field(target, "documentId")? != field(&info, "document_id")?
                {
                    return Err(Error::revision_conflict("看板已变更，请重新打开确认"));
                }
                if method == "discard" {
                    documents::discard_file(
                        &self.ws,
                        &path,
                        &self.project,
                        &d.document_id,
                        field(target, "revision")?,
                    )?;
                    return Ok(json!({"discarded":true}));
                }
                if method == "save" {
                    let target = if let Some(other) = a["saveAs"].as_str() {
                        self.path(other, true)?
                    } else {
                        path
                    };
                    runtime(&self.ws.root)?;
                    let rev = Some(field(a, "revision")?);
                    if copying {
                        documents::save_new(&self.ws, &d, &target, rev)?;
                    } else {
                        documents::save(&self.ws, &d, Some(&target), rev)?;
                    }
                    return Ok(json!({"resource":a["saveAs"].as_str().unwrap_or(name)}));
                }
                if method == "patch" && frozen["subcardId"].is_string() {
                    return Err(Error::new("请先选择完整组件"));
                }
                let widget = field(frozen, "widgetId")?;
                let mut pm = PageManager::new(&self.ws, d.clone());
                if method == "selected" {
                    return pm.query_widget_data(
                        widget,
                        frozen["filters"].as_object(),
                        None,
                        None,
                        None,
                    );
                }
                pm.patch_widget(
                    widget,
                    &json!({"title":field(a,"title")?}),
                    frozen["filters"].as_object(),
                )?;
                Ok(json!({"resource":name,"widget":widget,"dirty":true}))
            }
            _ => Err(Error::new("操作未注册")),
        }
    }
}
fn main() {
    let mut session = None;
    for line in io::stdin()
        .lock()
        .lines()
        .map_while(std::result::Result::ok)
    {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            break;
        };
        let method = msg["method"].as_str().unwrap_or_default();
        let p = &msg["params"];
        let res = if method == "initialize" && session.is_none() {
            Session::init(p).map(|s| {
                session = Some(s);
                json!({"version":1})
            })
        } else if let Some(s) = &session {
            s.call(method, p)
        } else {
            Err(Error::new("服务未初始化"))
        };
        let mut reply = json!({"jsonrpc":"2.0","id":msg["id"]});
        match res {
            Ok(v) if v.to_string().len() < 3_500_000 => reply["result"] = v,
            Ok(_) => reply["error"] = json!({"code":-32001,"message":"结果过大，请缩小查询范围"}),
            Err(e) => {
                let text = e.to_string();
                let private = text.contains('/') || text.contains('\\');
                reply["error"] = json!({"code":-32000,"message":if private{"读取失败，请检查文件、权限或数据格式"}else{&text}})
            }
        }
        println!("{reply}");
    }
}
