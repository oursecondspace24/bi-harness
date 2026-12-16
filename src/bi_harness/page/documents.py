"""BIHX v3. Portable document-local models, dataset snapshots and editable pages, independent of UI sessions."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
import zipfile
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import replace
from pathlib import Path

import duckdb

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.macros import resolve_filter_defaults, resolve_project_data_date
from bi_harness.core.storage import RevisionConflict, fingerprint, replace_json
from bi_harness.core.workspace import standalone_home, utc_now_iso
from bi_harness.data.duckdb_conn import (
    copy_table,
    get_relation_schema,
    list_relations,
    open_project_db,
    validate_ident,
)
from bi_harness.page import changes
from bi_harness.page.catalog import CatalogManager, CustomComponentSpec, CustomThemeSpec
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import BUILTIN_THEMES, validate_widget_spec

selected = ContextVar("selected_document", default=(None, None))
_MAX_UNPACKED_BYTES = 4 * 1024**3
_MAX_JSON_MEMBER_BYTES = 64 * 1024**2
_MAX_JSON_METADATA_BYTES = 128 * 1024**2
_EAGER_JSON_MEMBERS = {"manifest.json", "dashboard.json", "snapshot.json", "sources.json", "model.json"}
_RUNTIME_FILES = {
    "index.html",
    "runtime/dashboard.js",
    "runtime/dashboard.css",
    "runtime/duckdb.wasm",
    "runtime/duckdb.worker.js",
}


def _check_json_metadata_sizes(archive):
    """Bound eager JSON parsing separately from the larger binary package limit."""
    sizes = {entry.filename: entry.file_size for entry in archive.infolist()}
    total = 0
    for name in _EAGER_JSON_MEMBERS:
        size = sizes.get(name)
        if size is None:
            continue
        if size > _MAX_JSON_MEMBER_BYTES:
            raise HarnessError(f"看板 JSON 元数据成员超过 64 MiB：{name}")
        total += size
    if total > _MAX_JSON_METADATA_BYTES:
        raise HarnessError("看板 JSON 元数据总量超过 128 MiB")


def _read_json_member(archive, name):
    """Read JSON metadata with a bounded stream, even if ZIP size fields are forged."""
    if name not in _EAGER_JSON_MEMBERS:
        raise HarnessError("无法读取未知看板 JSON 元数据")
    limit = _MAX_JSON_MEMBER_BYTES
    if archive.getinfo(name).file_size > limit:
        raise HarnessError(f"看板 JSON 元数据成员超过 64 MiB：{name}")
    with archive.open(name) as source:
        raw = source.read(limit + 1)
    if len(raw) > limit:
        raise HarnessError(f"看板 JSON 元数据成员超过 64 MiB：{name}")
    return raw


def schema(p):
    meta = _json(p.document_dir / "local.json") if p.document_id else {}
    views = meta.get("views", {})
    with open_project_db(p, read_only=True) as con:
        return [
            {**r, "kind": "view" if r["name"] in views else r["kind"], "columns": get_relation_schema(con, r["name"])}
            for r in list_relations(con)
        ] + [
            {
                "name": name,
                "kind": "view" if name in views else "table",
                "missing": True,
                "columns": meta["schemas"][name],
            }
            for name in meta.get("missing", [])
        ]


def _hash(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _json(path):
    return json.loads(path.read_text(encoding="utf8"))


def document(p, did):
    if not re.fullmatch("[0-9a-f]{32}", did):
        raise HarnessError("无效文档 ID")
    d = replace(p, document_id=did)
    if not (d.document_dir / "local.json").is_file():
        raise NotFoundError("看板不存在")
    return d


def _revision(page, meta):
    # Pre-snapshot drafts only tracked page.json. Keep their saved revisions valid.
    if "dataset_hashes" not in meta:
        return fingerprint(page)
    content = {"page": page, "datasets": meta["dataset_hashes"]}
    if meta.get("modes") or any(r.get("filename") for rows in meta.get("files", {}).values() for r in rows):
        content.update(files=meta.get("files", {}), modes=meta.get("modes", {}), originals=meta.get("originals", {}))
    if meta.get("html_dependencies"):
        content["html_dependencies"] = meta["html_dependencies"]
    if meta.get("views") or meta.get("frozen"):
        content.update(views=meta.get("views", {}), frozen=meta.get("frozen", []), macros=meta.get("macros", {}))
    if meta.get("selected_datasets", meta["datasets"]) != meta["datasets"]:
        content["selection"] = meta["selected_datasets"]
    return fingerprint(content)


def info(d):
    meta = _json(d.document_dir / "local.json")
    page = _json(d.page_path)
    revision = _revision(page, meta)
    snapshot = d.duckdb_path
    return {
        "document_id": d.document_id,
        "format_version": 3,
        "missing": meta.get("missing", []),
        "title": page["title"],
        "datasets": meta["datasets"],
        "bytes": snapshot.stat().st_size if snapshot.exists() else 0,
        "path": meta.get("path", ""),
        "dirty": meta.get("saved") != revision,
        "revision": revision,
        "can_refresh": bool(meta.get("bindings") or meta.get("files") or meta.get("views")),
        "selected_datasets": meta.get("selected_datasets", meta["datasets"]),
        "frozen": meta.get("frozen", []),
    }


def listing(p):
    return [
        info(document(p, x.parent.name))
        for x in sorted((p.runtime_dir / "documents").glob("*/local.json"))
        if not (x.parent / ".creating").is_file()
    ]


def _copy_tables(source, names, folder):
    # One consistent snapshot, including views. Paths never enter the archive metadata.
    if not names:
        return
    with open_project_db(source, read_only=True) as con:
        con.execute("BEGIN")
        for name in names:
            validate_ident(name)
            target = folder / (name + ".parquet")
            copy_table(source, con, name, target)
        con.execute("COMMIT")


def _dataset_hashes(folder, names):
    return {name: _hash(folder / (name + ".parquet")) for name in names}


def _materialize(folder, names, *, expected=None, database=None):
    db = database or folder / "data.duckdb"
    with duckdb.connect(str(db)) as con:
        for name in names:
            validate_ident(name)
            con.read_parquet(str(folder / (name + ".parquet"))).create(name)
            if expected is not None and get_relation_schema(con, name) != expected.get(name):
                raise HarnessError(f"数据集 {name} 的字段或类型已变化，已保留快照", code="DATASET_SCHEMA_CHANGED")
    return db


def _publish(d, db, meta, *, page=None):
    """Publish local.json last. A failed refresh must leave the previous DB addressable."""
    from bi_harness.page import models

    sid = uuid.uuid4().hex
    dest = d.document_dir / f"snapshot-{sid}.duckdb"
    original = _json(d.page_path) if page is not None and d.page_path.exists() else None
    model_dir = d.document_dir / f"model-{sid}"
    try:
        (model_dir / "views").mkdir(parents=True)
        for name, view in meta.get("views", {}).items():
            (model_dir / "views" / (validate_ident(name) + ".sql")).write_bytes(view["sql_text"].encode("utf8"))
        replace_json(model_dir / "lineage.json", models.lineage(meta["datasets"], meta.get("views", {})))
        os.replace(db, dest)
        if page is not None:
            replace_json(d.page_path, page)
        replace_json(d.document_dir / "local.json", {**meta, "snapshot_id": sid})
    except Exception:
        shutil.rmtree(model_dir, ignore_errors=True)
        dest.unlink(missing_ok=True)
        if original is not None:
            replace_json(d.page_path, original)
        raise
    for obsolete in d.document_dir.glob("model-*"):
        if obsolete != model_dir and re.fullmatch(r"model-[a-f0-9]{32}", obsolete.name):
            shutil.rmtree(obsolete, ignore_errors=True)
    # Windows may keep a busy file open. Retry cleanup on subsequent publications.
    for obsolete in [d.document_dir / "workspace.duckdb", *d.document_dir.glob("snapshot-*.duckdb")]:
        if obsolete != dest:
            with suppress(OSError):
                obsolete.unlink(missing_ok=True)


def create_draft(ws, p, title, datasets, widgets=None, legacy=False, *, initialize_model=None):
    from bi_harness.page import models

    source = replace(p, document_id="")
    d = replace(p, document_id=uuid.uuid4().hex)
    if not isinstance(datasets, list):
        raise HarnessError("请选择要复制的数据集")
    names = list(dict.fromkeys(validate_ident(n) for n in datasets))
    d.document_dir.mkdir(parents=True)
    try:
        # An implicit first import must not publish an empty or failed draft to other sessions.
        pending = d.document_dir / ".creating"
        if initialize_model:
            pending.touch()
        with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
            _copy_tables(p, names, Path(tmp))
            hashes = _dataset_hashes(Path(tmp), names)
            sizes = {n: (Path(tmp) / (n + ".parquet")).stat().st_size for n in names}
            os.replace(_materialize(Path(tmp), names), d.duckdb_path)
        pm = PageManager(ws, d)
        data_date = resolve_project_data_date(p) if p.document_id else resolve_project_data_date()
        if legacy:
            old_page = source.page_path
            if source.layout == "folder" and source.is_initialized and not old_page.is_file():
                old_page = source.root / "page.json"
            if not old_page.is_file():
                raise HarnessError("未找到旧版看板 page.json")
            page = _json(old_page)
            if not isinstance(page, dict) or not isinstance(page.get("widgets"), list) or not page.get("title"):
                raise HarnessError("未找到有效的旧版看板")
            data_date = resolve_project_data_date(source, page)
            page["data_date"] = data_date
            with changes.database(d, write=True):
                pm._save_page(page)
        else:
            pm.init_page(
                template="explore", theme="exec_brief", title=title or "未命名看板", subtitle="", data_date=data_date
            )
            if widgets:
                pm.insert_widgets([{**w, "id": w.get("id") or "w_" + uuid.uuid4().hex} for w in widgets])
        model = models.seed(p, names, data_date, legacy)
        meta = {
            "datasets": names,
            "bindings": [n for n in names if n not in model.get("views", {})] if not p.document_id else [],
            "dataset_hashes": hashes,
            "dataset_sizes": sizes,
            **model,
        }
        with changes.database(d, write=True):
            _publish(d, d.duckdb_path, meta)
        if initialize_model:
            result = initialize_model(d)
            pending.unlink()
            return result
        return info(d)
    except Exception:
        shutil.rmtree(d.document_dir, ignore_errors=True)
        raise


def refresh(d, revision=None):
    from bi_harness.page import models

    return models.refresh(d, revision)


def _runtime(ws, folder):
    base = ws.root / "bi-shell"
    html = base / "dist/export/shell.html"
    wasm = base / "node_modules/@duckdb/duckdb-wasm/dist"
    decoder = base / "node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm"
    if not html.is_file() or not (wasm / "duckdb-mvp.wasm").is_file() or not decoder.is_file():
        raise HarnessError("缺少看板运行时，请先构建导出资源")
    runtime = folder / "runtime"
    runtime.mkdir()
    shutil.copyfile(decoder, runtime / "parquet.wasm")
    shutil.copyfile(wasm / "duckdb-mvp.wasm", runtime / "duckdb.wasm")
    shutil.copyfile(wasm / "duckdb-browser-mvp.worker.js", runtime / "duckdb.worker.js")
    text = html.read_text("utf8")
    js = re.search(r'<script type="module"[^>]*>(.*?)</script>', text, re.S)
    non_script = (text[: js.start()] + text[js.end() :]) if js else text
    css_blocks = re.findall(r"<style[^>]*>(.*?)</style>", non_script, re.S)
    css_text = "\n".join(b for b in css_blocks if b.strip())
    if not js or not css_text:
        raise HarnessError("看板运行时格式不匹配")
    (runtime / "dashboard.js").write_text(js[1], encoding="utf8")
    (runtime / "dashboard.css").write_text(css_text, encoding="utf8")
    (folder / "index.html").write_text(
        """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="runtime/dashboard.css"><div id="root"></div>
<script type="module">
const read=async p=>(await fetch(p)).json(), manifest=await read('manifest.json'),page=await read('dashboard.json');
const b64=async p=>{const bytes=new Uint8Array(await(await fetch(p)).arrayBuffer());let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)};
const tables={};for(const t of manifest.datasets)if(t.embedded!==false)tables[t.name]={columns:t.columns,parquet_b64:await b64(`datasets/${t.name}.parquet`)};
window.__BI_HARNESS_EXPORT__={page,mode:'wasm',wasm_runtime:'inline',wasm_parquets:tables,wasm_assets:{wasm_b64:await b64('runtime/duckdb.wasm'),worker_b64:await b64('runtime/duckdb.worker.js'),parquet_b64:await b64('runtime/parquet.wasm')},...await read('snapshot.json')};
await import('./runtime/dashboard.js');</script></html>""",
        encoding="utf8",
    )


def _target(d, meta, path):
    if path:
        target = (d.root / Path(path).expanduser()).resolve()
        if target.suffix.lower() != ".bihx":
            raise HarnessError("请选择 .bihx 文件")
    elif meta.get("path"):
        target = Path(meta["path"])
    else:
        raise HarnessError("首次保存请指定文件名")
    if str(target) == meta.get("path"):
        if not target.is_file() or _hash(target) != meta.get("digest"):
            raise RevisionConflict("文件已被移动或外部修改，请另存为")
    elif target.exists():
        raise RevisionConflict("文件已存在，请另存为")
    return target


def _catalog(ws, d, page):
    """Only the declarative extensions used by this board travel with it."""
    catalog = CatalogManager(ws, d)
    theme = None
    if page.get("theme") and page["theme"] not in BUILTIN_THEMES:
        theme = catalog.get_theme(page["theme"])
        if not theme:
            raise HarnessError(f"看板缺少自定义主题：{page['theme']}")
        theme = CustomThemeSpec.model_validate(theme).model_dump(mode="json")
    ids = {w["component_id"] for w in page["widgets"] if w.get("type") == "custom_component"}
    components = {}
    for cid in sorted(ids):
        component = catalog.get_component(cid)
        if not component:
            raise HarnessError(f"看板缺少自定义组件：{cid}")
        components[cid] = CustomComponentSpec.model_validate(component).model_dump(mode="json")
    return {"custom_theme": theme, "custom_components": components}


def save(ws, d, path=None, revision=None, datasets=None):
    from bi_harness.export.exporter import _default_global_filter_values
    from bi_harness.page import board_assets, external, models, provenance

    with changes.database(d, write=True) as db:
        meta = _json(d.document_dir / "local.json")
        if path and str(path).startswith("@"):
            from bi_harness.fs.manager import DirectorySandbox

            path = DirectorySandbox(ws, d).resolve_safe_path(str(path))
        target = _target(d, meta, path)
        page = _json(d.page_path)
        rev = _revision(page, meta)
        if revision is not None and revision != rev:
            raise RevisionConflict("文档已更新，请检查最新草稿再保存")
        # Explicitly saving an old BIHX publishes the read-time section card
        # adapter while leaving the local draft untouched until the user edits.
        page = PageManager(ws, d)._load_page()
        names = meta.get("selected_datasets", meta["datasets"]) if datasets is None else datasets
        if not isinstance(names, list) or not all(isinstance(n, str) and n in meta["datasets"] for n in names):
            raise HarnessError("保存范围只能包含本看板的数据集")
        names = list(dict.fromkeys(names))
        required = set()
        for w in page["widgets"]:
            query = w.get("query") or {}
            required.update([query.get("view"), *(query.get("extra_views") or [])])
            required.update(item.get("sparkline_view") for item in w.get("items") or [] if isinstance(item, dict))
        missing = (required - {None, ""}) - set(names)
        if missing:
            raise HarnessError("组件仍引用以下未选择的数据集：" + ", ".join(sorted(missing)))
        if not target.parent.is_dir():
            raise HarnessError("目标文件夹不存在")
        with tempfile.TemporaryDirectory(dir=target.parent, prefix=".bih-tmp-") as tmp:
            folder = Path(tmp)
            data = folder / "datasets"
            data.mkdir()
            # Legacy --dataset narrows the scope but never overrides an external source's sharing mode.
            embedded = external.included(meta, names)
            unavailable = set(names) - set(embedded)
            deps = provenance.dependencies(meta)
            for name in unavailable:
                if deps.get(name, set()) - set(names):
                    raise HarnessError("无法冻结仅引用数据的派生视图，请先导入上游表快照或保留上游定义")
            _copy_tables(d, embedded, data)
            external.write_package(d, folder, meta, names, embedded)
            _runtime(ws, folder)
            page.pop("project_id", None)
            page["data_date"] = resolve_project_data_date(d, page)
            lineage = models.write_package(folder, meta, page, names)
            board_assets.pack(folder, page)
            replace_json(folder / "dashboard.json", page)
            defaults = resolve_filter_defaults(_default_global_filter_values(page), page["data_date"])
            pm = PageManager(ws, d)
            # Resolve queries against exactly the selected relations. A custom SQL
            # widget may have forgotten to declare an extra relation in extra_views.
            try:
                # A temporary verification database never enters the package.
                with tempfile.TemporaryDirectory(dir=folder) as verify:
                    package_db = _materialize(data, embedded, database=Path(verify) / "package.duckdb")
                    with duckdb.connect(
                        str(package_db), read_only=True, config={"enable_external_access": "false"}
                    ) as con:
                        snaps = {
                            w["id"]: external.missing_result(w, unavailable)
                            or pm.query_widget_data(w["id"], defaults, con=con, candidate=w, snapshot=page)
                            for w in page["widgets"]
                        }
            except duckdb.Error as exc:
                raise HarnessError(f"所选数据集无法支持看板查询，已保留草稿：{exc}") from exc
            for snap in snaps.values():
                if snap.get("kind") == "lineage":
                    snap["lineage"] = lineage
            replace_json(
                folder / "snapshot.json",
                {
                    "default_filters": defaults,
                    "snapshots": snaps,
                    **_catalog(ws, d, page),
                },
            )
            columns = {r["name"]: r["columns"] for r in schema(d)}
            tables = [
                {
                    "name": name,
                    "columns": [c["name"] for c in columns[name]],
                    "schema": columns[name],
                    "embedded": name in embedded,
                }
                for name in names
            ]
            hashes = {f.relative_to(folder).as_posix(): _hash(f) for f in folder.rglob("*") if f.is_file()}
            manifest = {
                "format": "BIHX",
                "version": 3,
                "runtime": 1,
                "document_id": d.document_id,
                "saved_at": utc_now_iso(),
                "datasets": tables,
                "sha256": hashes,
            }
            replace_json(folder / "manifest.json", manifest)
            if sum(f.stat().st_size for f in folder.rglob("*") if f.is_file()) > _MAX_UNPACKED_BYTES:
                raise HarnessError("看板超过 4 GiB 上限，请减少打包数据集")
            package = folder / "new.zip"
            with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=2) as z:
                for filename in [*hashes, "manifest.json"]:
                    z.write(folder / filename, filename)
            with zipfile.ZipFile(package) as z:
                if z.testzip():
                    raise HarnessError("文件校验失败")
            _target(d, meta, path)
            digest = _hash(package)
            os.replace(package, target)
        meta.update(path=str(target), digest=digest, selected_datasets=names)
        meta["saved"] = _revision(_json(d.page_path), meta)
        replace_json(d.document_dir / "local.json", meta)
        changes._record(db, {"kind": "saved"})
    return info(d)


def open_file(ws, path, p=None):
    from bi_harness.page import board_assets, external, models
    from bi_harness.page.tree import validate_tree

    if p and str(path).startswith("@"):
        from bi_harness.fs.manager import DirectorySandbox

        file = DirectorySandbox(ws, p).resolve_safe_path(str(path))
    else:
        file = ((p.root if p else Path.cwd()) / Path(path).expanduser()).resolve()
    if not file.is_file() or file.suffix.lower() != ".bihx":
        raise NotFoundError("未找到 .bihx 文件")
    if p is None:
        home = standalone_home(file)
        home.mkdir(parents=True, exist_ok=True)
        p = ws.open_folder(home, initialize=True, record_recent=False)
    digest = _hash(file)
    existing_id = None
    for entry in listing(p):
        if entry["path"] == str(file):
            d = document(p, entry["document_id"])
            meta = _json(d.document_dir / "local.json")
            if meta.get("digest") == digest and d.duckdb_path.is_file():
                return {**entry, "project_id": p.project_id}
            if entry["dirty"]:
                raise RevisionConflict("本地草稿与外部文件均已修改，请先另存草稿")
            # A copied package can share the source's manifest ID but has its own
            # local ID. Reopening that path should not allocate yet another draft.
            existing_id = entry["document_id"]
            break
    try:
        with zipfile.ZipFile(file) as z:
            if (
                len(z.namelist()) != len(set(z.namelist()))
                or sum(f.file_size for f in z.infolist()) > _MAX_UNPACKED_BYTES
            ):
                raise HarnessError("文件重复或超出 4 GiB 上限")
            _check_json_metadata_sizes(z)
            m = json.loads(_read_json_member(z, "manifest.json"))
            did = m["document_id"]
            if (
                m.get("format") != "BIHX"
                or m["version"] not in (1, 2, 3)
                or m["runtime"] != 1
                or not re.fullmatch("[a-f0-9]{32}", did)
            ):
                raise HarnessError("不支持的看板版本或 ID")

            unpacked_bytes = 0

            def _charge(n: int) -> None:
                nonlocal unpacked_bytes
                unpacked_bytes += n
                if unpacked_bytes > _MAX_UNPACKED_BYTES:
                    raise HarnessError("文件重复或超出 4 GiB 上限")

            # v1 files created before the inline decoder was added remain readable.
            required = _RUNTIME_FILES | ({"runtime/parquet.wasm"} if "runtime/parquet.wasm" in m["sha256"] else set())
            for name in required:
                checksum = hashlib.sha256()
                with z.open(name) as stream:
                    while block := stream.read(1024 * 1024):
                        _charge(len(block))
                        checksum.update(block)
                if checksum.hexdigest() != m["sha256"][name]:
                    raise HarnessError("看板运行时校验失败")

            def read(name):
                if name in _EAGER_JSON_MEMBERS:
                    raw = _read_json_member(z, name)
                    _charge(len(raw))
                else:
                    buf = bytearray()
                    with z.open(name) as stream:
                        while block := stream.read(1024 * 1024):
                            _charge(len(block))
                            buf.extend(block)
                    raw = bytes(buf)
                if fingerprint(raw) != m["sha256"][name]:
                    raise HarnessError("看板内容校验失败")
                return raw

            page = json.loads(read("dashboard.json"))
            snapshot = json.loads(read("snapshot.json"))
            if (
                not isinstance(page, dict)
                or not isinstance(page.get("title"), str)
                or not isinstance(page.get("widgets"), list)
                or not isinstance(snapshot, dict)
                or not isinstance(snapshot.get("snapshots"), dict)
                or not isinstance(snapshot.get("custom_components", {}), dict)
            ):
                raise HarnessError("看板页面格式不匹配")
            if m["version"] == 3:
                board_assets.restore(page, read)
            page["project_id"] = p.project_id
            seen = set()
            for widget in page["widgets"]:
                if not isinstance(widget, dict):
                    raise HarnessError("看板组件格式不匹配")
                validate_widget_spec(widget, preserve_shape=True)
                if not widget.get("id") or widget["id"] in seen:
                    raise HarnessError("重复或缺少组件 ID")
                seen.add(widget["id"])
            validate_tree(page)
            if set(snapshot["snapshots"]) != seen:
                raise HarnessError("看板快照与组件 ID 不匹配")
            names = [validate_ident(t["name"]) for t in m["datasets"]]
            if len(set(n.lower() for n in names)) != len(names):
                raise HarnessError("重复的数据集名")
            model = models.read_package(read, names, page) if m["version"] >= 2 else {}
            d = replace(p, document_id=existing_id or did)
            if (d.document_dir / "local.json").exists() and _json(d.document_dir / "local.json").get("path") != str(
                file
            ):
                d = replace(p, document_id=uuid.uuid4().hex)
            d.document_dir.mkdir(parents=True, exist_ok=True)
            with changes.database(d, write=True) as db, tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
                local = d.document_dir / "local.json"
                meta = {"path": str(file), "digest": digest, "datasets": names, "dataset_hashes": {}, **model}
                if snapshot.get("custom_theme"):
                    theme = CustomThemeSpec.model_validate(snapshot["custom_theme"]).model_dump(mode="json")
                    meta["themes"] = [theme]
                if snapshot.get("custom_components"):
                    meta["components"] = [
                        CustomComponentSpec.model_validate(item).model_dump(mode="json")
                        for item in snapshot["custom_components"].values()
                    ]
                previous = None
                if local.is_file():
                    # Re-check after acquiring the same write lock used by UI/MCP.
                    current = _json(local)
                    if current.get("path") != str(file) or info(d)["dirty"]:
                        raise RevisionConflict("本地草稿已修改，请先另存草稿")
                    if did == d.document_id:
                        previous = current
                        base = set(names) - set(model.get("views", {}))
                        meta["bindings"] = [name for name in current.get("bindings", []) if name in base]
                        meta["files"] = {k: v for k, v in current.get("files", {}).items() if k in base}

                def extract(key, dest):
                    checksum = hashlib.sha256()
                    with z.open(key) as source, dest.open("wb") as target:
                        while block := source.read(1024 * 1024):
                            _charge(len(block))
                            checksum.update(block)
                            target.write(block)
                    if checksum.hexdigest() != m["sha256"][key]:
                        raise HarnessError(f"数据集 {key} 校验失败")
                    return checksum.hexdigest()

                embedded = names
                expected = None
                if m["version"] == 3:
                    external.read_package(d, meta, previous, read, extract)
                    embedded = [t["name"] for t in m["datasets"] if t["embedded"]]
                    expected = meta["schemas"] = {t["name"]: t["schema"] for t in m["datasets"]}
                    if any(
                        not isinstance(cols, list)
                        or any(
                            not isinstance(c, dict) or not all(isinstance(c.get(k), str) for k in ("name", "type"))
                            for c in cols
                        )
                        for cols in expected.values()
                    ):
                        raise HarnessError("数据集字段描述不完整")
                    meta["missing"] = [n for n in names if n not in embedded]
                    if (
                        set(meta["missing"])
                        - set(meta["files"])
                        - set(meta.get("views", {}))
                        - set(meta["html_dependencies"])
                    ):
                        raise HarnessError("缺失数据集没有外部来源")
                meta["dataset_sizes"] = {}
                for name in embedded:
                    filename = name + ".parquet"
                    dest = Path(tmp) / filename
                    meta["dataset_hashes"][name] = extract("datasets/" + filename, dest)
                    meta["dataset_sizes"][name] = dest.stat().st_size
                staged = _materialize(Path(tmp), embedded, expected=expected)
                if _hash(file) != digest:
                    raise RevisionConflict("打开过程中外部文件已更改，请重试")
                meta["saved"] = _revision(page, meta)
                _publish(d, staged, meta, page=page)
                external.clean_cache(d, meta)
                db.execute("DELETE FROM changes")
                changes._record(db, {"kind": "page"})
            return {**info(d), "project_id": p.project_id}
    except (KeyError, ValueError, TypeError, zipfile.BadZipFile, duckdb.Error) as exc:
        raise HarnessError("看板损坏或不兼容") from exc
