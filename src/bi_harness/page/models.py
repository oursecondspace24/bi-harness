"""Document-local models: build in isolation, then publish a complete generation."""

from __future__ import annotations

import re
import shutil
import tempfile
import uuid
from dataclasses import asdict, replace
from datetime import date
from graphlib import CycleError, TopologicalSorter
from pathlib import Path

import duckdb

from bi_harness.core.errors import HarnessError
from bi_harness.core.macros import expand_date_macros, resolve_project_data_date
from bi_harness.core.state import StateManager
from bi_harness.core.storage import RevisionConflict, replace_json
from bi_harness.core.workspace import Workspace
from bi_harness.data.duckdb_conn import (
    macro_files,
    open_project_db,
    quote_ident,
    validate_ident,
)
from bi_harness.data.ingest import ingest_data
from bi_harness.data import external as adapter
from bi_harness.page import changes, documents, external, provenance
from bi_harness.page.manager import PageManager
from bi_harness.page.sections import adapt_section_cards
from bi_harness.sources.manager import SourceManager, _suggest_table_name
from bi_harness.views.manager import (
    extract_sql_dependencies,
    parse_view_contract,
    upsert_view,
)


def scope(ws, project, document_id):
    """Resolve the model target explicitly; never default to an arbitrary folder's DB."""
    p = ws.get_project(project)
    if document_id:
        return documents.document(p, document_id)
    if p.layout == "legacy" or p.document_id:
        return p
    raise HarnessError("请先新建或选择 .bihx 草稿并指定 document_id")


def _local(d):
    if not d.document_id:
        raise HarnessError("请先选择看板文档")
    return documents._json(d.document_dir / "local.json")


def describe(d):
    meta = _local(d)
    views = meta.get("views", {})
    return {
        **documents.info(d),
        "views": list(views.values()),
        "relations": documents.schema(d),
        "data_date": resolve_project_data_date(d),
        "lineage": documents._json(d.lineage_path) if d.lineage_path.exists() else {"nodes": [], "edges": []},
    }


def definition(name, sql, names, data_date, strict=False):
    """Parse the portable definition, not the internal materialized representation."""
    validate_ident(name, "view")
    if not isinstance(sql, str):
        raise HarnessError("视图 SQL 应为 SELECT 查询")
    deps, scratch = extract_sql_dependencies(expand_date_macros(sql, data_date))
    if scratch:
        raise HarnessError("看板视图不能依赖临时库")
    contract = parse_view_contract(sql)
    lookup = {n.lower(): n for n in names}
    if contract.parent:
        deps.append(contract.parent)
    required = []
    for ref in deps:
        base = ref.split(".")[-1].lower()
        if base not in lookup:
            raise HarnessError(f"缺少上游数据集：{ref}")
        required.append(lookup[base])
    return {
        "view": name,
        "sql_text": sql,
        "dependencies": list(dict.fromkeys(required)),
        "contract": asdict(contract),
        "strict": bool(strict),
    }


def _order(views):
    try:
        return list(
            TopologicalSorter(
                {name: [v for v in spec["dependencies"] if v in views] for name, spec in views.items()}
            ).static_order()
        )
    except CycleError as exc:
        raise HarnessError("视图依赖循环：" + " → ".join(exc.args[1])) from exc


def _macro_subset(views, available):
    """Select the transitive macro references, never unrelated skill SQL."""
    found, visited = {}, set()

    def collect(sql):
        for name in re.findall(r"\b([a-zA-Z_]\w*)\s*\(", sql.lower()):
            if name in available and name not in visited:
                visited.add(name)
                collect(available[name])
                found[name] = available[name]

    for view in views.values():
        collect(view["sql_text"])
    return found


def _local_macros(d, views):
    if not views:
        return {}
    available = {}
    with duckdb.connect(":memory:", config={"enable_external_access": "false"}) as con:
        for path in macro_files(d):
            for stmt in con.extract_statements(path.read_text("utf8")):
                sql = re.sub(r"^(?:\s*--[^\n]*\n)*", "", stmt.query).strip()
                match = re.match(r"CREATE\s+(?:OR\s+REPLACE\s+)?MACRO\s+([a-zA-Z_]\w*)\s*\(", sql, re.I)
                if match:
                    available[match[1].lower()] = sql
    return _macro_subset(views, available)


def lineage(names, views):
    """Portable relation graph; absolute source paths never belong to this graph."""
    nodes = [{"id": n, "label": n, "kind": "view" if n in views else "raw_table"} for n in names]
    edges = [
        {"id": f"derive:{up}->{name}", "source": up, "target": name, "kind": "derivation"}
        for name, v in views.items()
        for up in v["dependencies"]
    ]
    return {"nodes": nodes, "edges": edges}


def portable(meta, names):
    """Omitted upstream tables are never added implicitly, even for derived views."""
    chosen = set(names)
    source = meta.get("views", {})
    dependencies = provenance.dependencies(meta)
    views = {k: v for k, v in source.items() if k in chosen and chosen.issuperset(dependencies[k])}
    frozen = [n for n in names if n in meta.get("frozen", []) or (n in source and n not in views)]
    return {"views": views, "frozen": frozen, "macros": _macro_subset(views, meta.get("macros", {}))}


def write_package(folder, meta, page, names):
    data = portable(meta, names)
    view_dir = folder / "views"
    view_dir.mkdir()
    for name, view in data["views"].items():
        (view_dir / (validate_ident(name) + ".sql")).write_bytes(view["sql_text"].encode("utf8"))
    data["lineage"] = lineage(names, data["views"])
    data["data_date"] = page["data_date"]
    data["views"] = [{k: v for k, v in item.items() if k != "sql_text"} for item in data["views"].values()]
    replace_json(folder / "model.json", data)
    return data["lineage"]


def read_package(read, names, page):
    import json

    data = json.loads(read("model.json"))
    if not isinstance(data, dict) or data.get("data_date") != page.get("data_date"):
        raise HarnessError("模型日期与看板不匹配")
    date.fromisoformat(page["data_date"])
    views = {}
    for entry in data["views"]:
        name = validate_ident(entry["view"])
        if name not in names or name in views:
            raise HarnessError("视图与数据集清单不匹配")
        sql = read(f"views/{name}.sql").decode("utf8")
        view = definition(name, sql, names, page["data_date"], entry.get("strict", False))
        if view["dependencies"] != entry["dependencies"] or view["contract"] != entry["contract"]:
            raise HarnessError("视图定义与建模契约不匹配")
        views[name] = view
    _order(views)
    frozen = data["frozen"]
    macros = data["macros"]
    if not isinstance(macros, dict) or not all(isinstance(v, str) for v in macros.values()):
        raise HarnessError("模型宏信息不完整")
    if not isinstance(frozen, list) or not set(frozen) <= set(names) - set(views):
        raise HarnessError("冻结视图清单不匹配")
    if data["lineage"] != lineage(names, views):
        raise HarnessError("模型血缘不匹配")
    # SQL and macro text are only metadata here. The file opens from its materialized tables.
    return {"views": views, "macros": macros, "frozen": frozen}


def seed(p, names, data_date, legacy):
    if p.document_id:
        meta = _local(p)
        return {**portable(meta, names), **external.clone_bindings(meta, names)}
    if not legacy:
        return {}
    views = {}
    frozen = []
    for name in names:
        path = p.views_dir / (validate_ident(name) + ".sql")
        if p.layout == "folder" and p.is_initialized and not path.is_file():
            # Studio 3.0 folder projects kept their view definitions at the root.
            path = p.root / "views" / (name + ".sql")
        if path.is_file():
            try:
                views[name] = definition(name, path.read_text("utf8"), names, data_date)
            except HarnessError:
                frozen.append(name)
    return {"views": views, "frozen": frozen, "macros": _local_macros(p, views)}


def _import(ws, stage, name, spec, append):
    src = adapter.check_file(Path(spec["source"]))
    temp = "incoming_" + uuid.uuid4().hex if append else name
    if src.suffix.lower() in adapter.DATABASES:
        result = {"profile": adapter.import_database(stage, temp, src, spec)}
    else:
        result = ingest_data(
            ws,
            stage,
            source=str(src),
            table_name=temp,
            sheet_name=spec.get("sheet_name"),
            null_strings=spec.get("null_strings"),
        )
    if append:
        with open_project_db(stage) as con:
            con.execute(f"INSERT INTO {quote_ident(name)} BY NAME SELECT * FROM {quote_ident(temp)}")
            con.execute(f"DROP TABLE {quote_ident(temp)}")
            result["profile"]["row_count"] = con.execute(f"SELECT COUNT(*) FROM {quote_ident(name)}").fetchone()[0]
    return result["profile"]


def _apply(ws, d, stage, meta, specs, view, refresh, strict, source_ids, relink):
    names = meta["datasets"]
    selected = meta.setdefault("selected_datasets", names.copy())
    views = meta.setdefault("views", {})
    files = meta.setdefault("files", {})
    frozen = meta.setdefault("frozen", [])
    bindings = meta.setdefault("bindings", [])
    details = {}
    missing = set(meta.get("missing", []))
    affected = set()
    sources = external._sources(meta)
    if refresh:
        if not (files or bindings or views):
            raise HarnessError("未绑定项目数据源，继续使用文件快照")
        if bindings and source_ids is None:
            documents._copy_tables(replace(d, document_id=""), bindings, stage.root)
            with open_project_db(stage) as con:
                for name in bindings:
                    con.execute(
                        f"CREATE OR REPLACE TABLE {quote_ident(name)} AS SELECT * FROM read_parquet(?)",
                        [str(stage.root / f"{name}.parquet")],
                    )
        if relink:
            for rows in files.values():
                for row in rows:
                    if row["source_id"] in relink:
                        src = relink[row["source_id"]]
                        row.update(source=str(src), filename=src.name)
        external.capture(
            d, meta, source_ids if source_ids is not None else {k for k, v in sources.items() if v["path"]}
        )
        for name, rows in files.items():
            if source_ids is not None and not any(row["source_id"] in source_ids for row in rows):
                continue
            imports = [external.import_spec(d, meta, row) for row in rows]
            if not all(row.get("source") for row in imports):
                if relink:
                    continue  # An appended dataset can be reconnected one file at a time.
                if source_ids is None and name not in missing:
                    continue  # An embedded snapshot on a recipient device is already usable.
                raise HarnessError(f"请先重新连接 {name} 的全部源文件")
            for i, row in enumerate(imports):
                _import(ws, stage, name, row, i != 0)
            affected.add(name)
            missing.discard(name)
    if specs:
        details["materialized"] = []
        for spec in specs:
            name = validate_ident(spec["table_name"])
            mode = spec.get("mode", "replace")
            if mode == "create" and name in names:
                raise HarnessError("同名数据集已存在，请修改目标表名")
            if mode not in ("replace", "append", "create") or name in views or name in meta.get("html_dependencies", {}):
                raise HarnessError("请使用 create/replace/append 导入基础表，不能覆盖视图或 HTML 数据集")
            if name not in names and name.lower() in {n.lower() for n in names}:
                raise HarnessError("同名数据集大小写不一致")
            append = mode == "append" and name in names
            if append and (name in missing or name not in files):
                raise HarnessError("不能向缺少完整来源的快照追加数据，请先重新连接或替换")
            source = external.bind(meta, spec)
            missing.discard(name)
            profile = _import(ws, stage, name, external.import_spec(d, meta, source), append)
            details["profile"] = profile
            details["row_count"] = profile["row_count"]
            details["materialized"].append(
                {
                    "table_name": name,
                    "row_count": profile["row_count"],
                    "mode": mode,
                    "source_id": source["source_id"],
                    "sheet": source["sheet_name"],
                }
            )
            if not append:
                files[name] = [source]
            elif name in files:
                files[name].append(source)
            if name in bindings:
                bindings.remove(name)
            if name in frozen:
                frozen.remove(name)
            if name not in names:
                names.append(name)
                selected.append(name)
    if view:
        name = validate_ident(view["view"])
        if name not in views and name.lower() in {n.lower() for n in names}:
            raise HarnessError("不能用视图覆盖已有表，请更换名称")
        if name not in names:
            names.append(name)
            selected.append(name)
        views[name] = definition(name, view["sql_text"], names, resolve_project_data_date(stage), strict)
    macros = _local_macros(d, views)
    for name, sql in _macro_subset(views, meta.get("macros", {})).items():
        if macros.get(name) != sql:
            raise HarnessError(f"请先启用与看板匹配的本机宏 {name}，已保留快照")
    meta["macros"] = macros
    footprints = provenance.footprints(meta, resolve_project_data_date(stage))
    order = _order({name: {"dependencies": sorted(inputs)} for name, (inputs, _) in footprints.items()})
    if macros:
        with open_project_db(stage) as con:
            con.execute("SET enable_external_access=false")
            for sql in macros.values():
                con.execute(sql)
    affected.update(spec["table_name"] for spec in specs or [])
    if view:
        affected.add(view["view"])
    for name in order:
        item = views[name]
        deps, opaque = footprints[name]
        explicit = view and name == view["view"]
        if opaque and name in missing and not explicit:
            # An omitted view with no reliable footprint must be reviewed explicitly
            # before rebuilding; do not block reconnecting unrelated known tables.
            continue
        if (
            (specs or view or source_ids is not None)
            and name not in affected
            and affected.isdisjoint(deps)
            and not opaque
        ):
            continue
        affected.add(name)
        if missing.intersection(deps) or (opaque and explicit and missing.difference({name})):
            if explicit:
                raise HarnessError("依赖的外部数据待重连；请明确写出上游关系后重试")
            missing.add(name)
            continue
        missing.discard(name)
        res = upsert_view(ws, stage, view_name=name, sql_text=item["sql_text"], strict=strict or item["strict"])
        if view and name == view["view"]:
            details["audit"] = res["audit"]
    meta["missing"] = sorted(missing)
    if specs:
        live = external._sources(meta)
        for key in ("modes", "originals"):
            if key in meta:
                meta[key] = {k: v for k, v in meta[key].items() if k in live}
    return details


def _mutate(
    ws,
    d,
    *,
    specs=None,
    view=None,
    refresh=False,
    strict=False,
    revision=None,
    page_override=None,
    source_ids=None,
    relink=None,
    capture_originals=False,
    html_dataset=None,
):
    with changes.database(d, write=True) as db:
        StateManager(d).enforce_patch_scope_for_page_init()
        meta = _local(d)
        before = documents.info(d)
        if revision is not None and before["revision"] != revision:
            raise RevisionConflict("文档已更新，请重新读取模型后重试")
        page = page_override or documents._json(d.page_path)
        if capture_originals:
            meta.setdefault("modes", {}).update(dict.fromkeys(source_ids, "file"))
        try:
            with tempfile.TemporaryDirectory(dir=d.document_dir) as temp:
                folder = Path(temp)
                stage = replace(d, document_id="", root=folder, layout="legacy", model_stage=True)
                shutil.copyfile(d.duckdb_path, stage.duckdb_path)
                replace_json(stage.page_path, page)
                if html_dataset:
                    from bi_harness.page.html_data import write_rows

                    write_rows(stage, meta, **html_dataset)
                details = _apply(ws, d, stage, meta, specs, view, refresh, strict, source_ids, relink)
                names = [n for n in meta["datasets"] if n not in meta["missing"]]
                data = folder / "datasets"
                data.mkdir()
                documents._copy_tables(stage, names, data)
                hashes = documents._dataset_hashes(data, names)
                expected = {r["name"]: r["columns"] for r in documents.schema(d)} if refresh else None
                staged = documents._materialize(data, names, expected=expected)
                old = meta.get("dataset_hashes", {})
                changed = [n for n in meta["datasets"] if hashes.get(n) != old.get(n)]
                meta["dataset_hashes"] = hashes
                meta["dataset_sizes"] = {n: (data / (n + ".parquet")).stat().st_size for n in names}
                if not changed and refresh and before["revision"] == documents._revision(page, meta):
                    return before
                with duckdb.connect(str(staged), read_only=True, config={"enable_external_access": "false"}) as con:
                    pm = PageManager(ws, d)
                    for widget in page["widgets"]:
                        query = widget.get("query")
                        if not query or external.missing_result(widget, meta["missing"]):
                            continue
                        touched = [query["view"], *(query.get("extra_views") or [])]
                        if page_override or query.get("sql_query") or not set(touched).isdisjoint(changed):
                            pm.query_widget_data(widget["id"], con=con, candidate=widget, snapshot=page)
                if page_override:
                    changes.log_page(d, adapt_section_cards(documents._json(d.page_path)), page)
                documents._publish(d, staged, meta, page=page_override)
                changes._record(db, {"kind": "datasets", "names": changed})
        except HarnessError as exc:
            if refresh and "保留快照" not in str(exc):
                raise HarnessError(f"刷新失败，已保留快照：{exc}") from exc
            raise
        except (OSError, duckdb.Error, ValueError, KeyError) as exc:
            raise HarnessError(f"数据源或视图不可用，已保留快照：{exc}") from exc
        finally:
            if refresh or specs:
                external.clean_cache(d, _local(d))
        return documents.info(d) if refresh else {**describe(d), **details}


def ingest(
    ws,
    d,
    source,
    table_name,
    sheet_name=None,
    mode="replace",
    revision=None,
    null_strings=None,
    source_table=None,
    source_schema=None,
):
    if str(source).startswith("@"):
        from bi_harness.fs.manager import DirectorySandbox

        path = DirectorySandbox(ws, d).resolve_safe_path(str(source))
    else:
        path = (d.root / Path(source).expanduser()).resolve()
    return _mutate(
        ws,
        d,
        specs=[
            {
                "source": str(path),
                "table_name": table_name,
                "sheet_name": sheet_name,
                "mode": mode,
                "null_strings": null_strings,
                "source_table": source_table,
                "source_schema": source_schema,
            }
        ],
        revision=revision,
    )


def upsert(ws, d, view_name, sql_text, strict=False, revision=None):
    return _mutate(ws, d, view={"view": view_name, "sql_text": sql_text}, strict=strict, revision=revision)


def materialize(ws, d, specs, revision=None):
    if not specs:
        raise HarnessError("请选择数据源")
    manager = SourceManager(ws, d)
    with changes.database(d, write=True):
        sources = manager.list_sources()
        by_id = {src["source_id"]: src for src in sources}
        tasks = []
        for spec in specs:
            source = by_id.get(spec.get("source_id"))
            if source is None:
                raise HarnessError("当前看板不存在该数据源")
            sheet = spec.get("sheet")
            name = spec.get("table_name") or _suggest_table_name(source["filename"], sheet)
            tasks.append(
                {
                    **spec,
                    "table_name": name,
                    "source": str(manager._resolve_source_file(source)),
                    "sheet_name": sheet,
                    "filename": source["filename"],
                }
            )
        return _mutate(ws, d, specs=tasks, revision=revision)


def rebuild(ws, d, strict=False, page=None):
    if page:
        try:
            date.fromisoformat(page.get("data_date", ""))
        except (TypeError, ValueError) as exc:
            raise HarnessError("看板数据日期必须为 YYYY-MM-DD") from exc
    result = _mutate(ws, d, strict=strict, page_override=page)
    order = _order({v["view"]: v for v in result["views"]})
    return {**result, "order": order, "refreshed_count": len(order)}


def refresh(d, revision=None):
    return _mutate(Workspace(d.workspace_root), d, refresh=True, revision=revision)
