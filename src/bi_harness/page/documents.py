"""BIHX v1. Materialized local datasets and an editable page, independent of UI sessions."""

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
from bi_harness.core.global_config import get_bih_home
from bi_harness.core.storage import RevisionConflict, fingerprint, replace_json
from bi_harness.core.workspace import utc_now_iso
from bi_harness.data.duckdb_conn import (
    get_relation_schema,
    list_relations,
    open_project_db,
    quote_ident,
    validate_ident,
)
from bi_harness.page import changes
from bi_harness.page.catalog import CatalogManager, CustomComponentSpec, CustomThemeSpec
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import BUILTIN_THEMES, validate_widget_spec

selected = ContextVar("selected_document", default=(None, None))
_MAX_UNPACKED_BYTES = 4 * 1024**3
_RUNTIME_FILES = {
    "index.html",
    "runtime/dashboard.js",
    "runtime/dashboard.css",
    "runtime/duckdb.wasm",
    "runtime/duckdb.worker.js",
}


def schema(p):
    with open_project_db(p, read_only=True) as con:
        return [{**r, "columns": get_relation_schema(con, r["name"])} for r in list_relations(con)]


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
    return fingerprint({"page": page, "datasets": meta["dataset_hashes"]})


def info(d):
    meta = _json(d.document_dir / "local.json")
    page = _json(d.page_path)
    revision = _revision(page, meta)
    snapshot = d.duckdb_path
    return {
        "document_id": d.document_id,
        "title": page["title"],
        "datasets": meta["datasets"],
        "bytes": snapshot.stat().st_size if snapshot.exists() else 0,
        "path": meta.get("path", ""),
        "dirty": meta.get("saved") != revision,
        "revision": revision,
        "can_refresh": bool(meta.get("bindings")),
    }


def listing(p):
    return [info(document(p, x.parent.name)) for x in sorted((p.runtime_dir / "documents").glob("*/local.json"))]


def _copy_tables(source, names, folder):
    # One consistent snapshot, including views. Paths never enter the archive metadata.
    with open_project_db(source, read_only=True) as con:
        con.execute("BEGIN")
        for name in names:
            validate_ident(name)
            target = folder / (name + ".parquet")
            con.table(quote_ident(name)).write_parquet(str(target))
        con.execute("COMMIT")


def _dataset_hashes(folder, names):
    return {name: _hash(folder / (name + ".parquet")) for name in names}


def _materialize(folder, names, *, expected=None):
    db = folder / "data.duckdb"
    with duckdb.connect(str(db)) as con:
        for name in names:
            validate_ident(name)
            con.read_parquet(str(folder / (name + ".parquet"))).create(name)
            if expected is not None and get_relation_schema(con, name) != expected.get(name):
                raise HarnessError(f"数据集 {name} 的字段或类型已变化，已保留快照", code="DATASET_SCHEMA_CHANGED")
    return db


def _publish(d, db, meta, *, page=None):
    """Publish local.json last. A failed refresh must leave the previous DB addressable."""
    sid = uuid.uuid4().hex
    dest = d.document_dir / f"snapshot-{sid}.duckdb"
    original = _json(d.page_path) if page is not None and d.page_path.exists() else None
    os.replace(db, dest)
    try:
        if page is not None:
            replace_json(d.page_path, page)
        replace_json(d.document_dir / "local.json", {**meta, "snapshot_id": sid})
    except Exception:
        dest.unlink(missing_ok=True)
        if original is not None:
            replace_json(d.page_path, original)
        raise
    # Windows may keep a busy file open. Retry cleanup on subsequent publications.
    for obsolete in [d.document_dir / "workspace.duckdb", *d.document_dir.glob("snapshot-*.duckdb")]:
        if obsolete != dest:
            with suppress(OSError):
                obsolete.unlink(missing_ok=True)


def create_draft(ws, p, title, datasets, widgets=None, legacy=False):
    source = replace(p, document_id="")
    d = replace(p, document_id=uuid.uuid4().hex)
    d.document_dir.mkdir(parents=True)
    names = list(dict.fromkeys(datasets))
    try:
        with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
            _copy_tables(p, names, Path(tmp))
            hashes = _dataset_hashes(Path(tmp), names)
            os.replace(_materialize(Path(tmp), names), d.duckdb_path)
        pm = PageManager(ws, d)
        if legacy:
            page = _json(source.page_path)
            with changes.database(d, write=True):
                pm._save_page(page)
        else:
            pm.init_page(template="explore", theme="exec_brief", title=title or "未命名看板", subtitle="")
            if widgets:
                pm.insert_widgets([{**w, "id": w.get("id") or "w_" + uuid.uuid4().hex} for w in widgets])
        replace_json(
            d.document_dir / "local.json",
            {
                "datasets": names,
                "bindings": names if not p.document_id else [],
                "dataset_hashes": hashes,
            },
        )
        return info(d)
    except Exception:
        shutil.rmtree(d.document_dir, ignore_errors=True)
        raise


def refresh(d):
    with changes.database(d, write=True) as db:
        meta = _json(d.document_dir / "local.json")
        names = meta.get("bindings")
        if not names:
            raise HarnessError("未绑定项目数据源，继续使用文件快照")
        try:
            with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
                _copy_tables(replace(d, document_id=""), names, Path(tmp))
                hashes = _dataset_hashes(Path(tmp), names)
                changed = [name for name in names if hashes[name] != meta.get("dataset_hashes", {}).get(name)]
                if not changed:
                    return info(d)
                expected = {table["name"]: table["columns"] for table in schema(d)}
                staged = _materialize(Path(tmp), names, expected=expected)
                _publish(d, staged, {**meta, "dataset_hashes": hashes})
        except HarnessError:
            raise
        except Exception as exc:
            raise HarnessError("源不可用，已保留快照") from exc
        changes._record(db, {"kind": "datasets", "names": changed})
    return info(d)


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
    css = re.search(r"<style[^>]*>(.*?)</style>", text, re.S)
    if not js or not css:
        raise HarnessError("看板运行时格式不匹配")
    (runtime / "dashboard.js").write_text(js[1], encoding="utf8")
    (runtime / "dashboard.css").write_text(css[1], encoding="utf8")
    (folder / "index.html").write_text(
        """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="runtime/dashboard.css"><div id="root"></div>
<script type="module">
const read=async p=>(await fetch(p)).json(), manifest=await read('manifest.json'),page=await read('dashboard.json');
const b64=async p=>{const bytes=new Uint8Array(await(await fetch(p)).arrayBuffer());let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)};
const tables={};for(const t of manifest.datasets)tables[t.name]={columns:t.columns,parquet_b64:await b64(`datasets/${t.name}.parquet`)};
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


def save(ws, d, path=None, revision=None):
    from bi_harness.export.exporter import _default_global_filter_values

    with changes.database(d, write=True) as db:
        meta = _json(d.document_dir / "local.json")
        target = _target(d, meta, path)
        page = _json(d.page_path)
        rev = _revision(page, meta)
        if revision is not None and revision != rev:
            raise RevisionConflict("文档已更新，请检查最新草稿再保存")
        if not target.parent.is_dir():
            raise HarnessError("目标文件夹不存在")
        with tempfile.TemporaryDirectory(dir=target.parent, prefix=".bih-tmp-") as tmp:
            folder = Path(tmp)
            data = folder / "datasets"
            data.mkdir()
            _copy_tables(d, meta["datasets"], data)
            _runtime(ws, folder)
            page.pop("project_id", None)
            replace_json(folder / "dashboard.json", page)
            defaults = _default_global_filter_values(page)
            pm = PageManager(ws, d)
            with open_project_db(d, read_only=True) as con:
                snaps = {
                    w["id"]: pm.query_widget_data(w["id"], defaults, con=con, candidate=w, snapshot=page)
                    for w in page["widgets"]
                }
            replace_json(
                folder / "snapshot.json",
                {
                    "default_filters": defaults,
                    "snapshots": snaps,
                    **_catalog(ws, d, page),
                },
            )
            tables = [
                {"name": r["name"], "columns": [c["name"] for c in r["columns"]]}
                for r in schema(d)
                if r["name"] in meta["datasets"]
            ]
            hashes = {f.relative_to(folder).as_posix(): _hash(f) for f in folder.rglob("*") if f.is_file()}
            manifest = {
                "format": "BIHX",
                "version": 1,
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
        meta.update(path=str(target), digest=digest, saved=rev)
        replace_json(d.document_dir / "local.json", meta)
        changes._record(db, {"kind": "saved"})
    return info(d)


def open_file(ws, path, p=None):
    file = ((p.root if p else Path.cwd()) / Path(path).expanduser()).resolve()
    if not file.is_file() or file.suffix.lower() != ".bihx":
        raise NotFoundError("未找到 .bihx 文件")
    if p is None:
        home = get_bih_home() / "standalone" / fingerprint(str(file))[:24]
        home.mkdir(parents=True, exist_ok=True)
        p = ws.open_folder(home, initialize=True, record_recent=False)
    digest = _hash(file)
    existing_id = None
    for entry in listing(p):
        if entry["path"] == str(file):
            d = document(p, entry["document_id"])
            meta = _json(d.document_dir / "local.json")
            if meta.get("digest") == digest:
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
            m = json.loads(z.read("manifest.json"))
            did = m["document_id"]
            if (
                m.get("format") != "BIHX"
                or m["version"] != 1
                or m["runtime"] != 1
                or not re.fullmatch("[a-f0-9]{32}", did)
            ):
                raise HarnessError("不支持的看板版本或 ID")

            # v1 files created before the inline decoder was added remain readable.
            required = _RUNTIME_FILES | ({"runtime/parquet.wasm"} if "runtime/parquet.wasm" in m["sha256"] else set())
            for name in required:
                with z.open(name) as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != m["sha256"][name]:
                        raise HarnessError("看板运行时校验失败")

            def read(name):
                raw = z.read(name)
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
            page["project_id"] = p.project_id
            seen = set()
            for widget in page["widgets"]:
                if not isinstance(widget, dict):
                    raise HarnessError("看板组件格式不匹配")
                validate_widget_spec(widget, preserve_shape=True)
                if not widget.get("id") or widget["id"] in seen:
                    raise HarnessError("重复或缺少组件 ID")
                seen.add(widget["id"])
            if set(snapshot["snapshots"]) != seen:
                raise HarnessError("看板快照与组件 ID 不匹配")
            names = [validate_ident(t["name"]) for t in m["datasets"]]
            d = replace(p, document_id=existing_id or did)
            if (d.document_dir / "local.json").exists() and _json(d.document_dir / "local.json").get("path") != str(
                file
            ):
                d = replace(p, document_id=uuid.uuid4().hex)
            d.document_dir.mkdir(parents=True, exist_ok=True)
            with changes.database(d, write=True) as db, tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
                local = d.document_dir / "local.json"
                meta = {"path": str(file), "digest": digest, "datasets": names, "dataset_hashes": {}}
                if snapshot.get("custom_theme"):
                    theme = CustomThemeSpec.model_validate(snapshot["custom_theme"]).model_dump(mode="json")
                    meta["themes"] = [theme]
                if snapshot.get("custom_components"):
                    meta["components"] = [
                        CustomComponentSpec.model_validate(item).model_dump(mode="json")
                        for item in snapshot["custom_components"].values()
                    ]
                if local.is_file():
                    # Re-check after acquiring the same write lock used by UI/MCP.
                    current = _json(local)
                    if current.get("path") != str(file) or info(d)["dirty"]:
                        raise RevisionConflict("本地草稿已修改，请先另存草稿")
                    if did == d.document_id and names == current.get("bindings"):
                        meta["bindings"] = names
                for name in names:
                    filename = name + ".parquet"
                    checksum = hashlib.sha256()
                    with z.open("datasets/" + filename) as source, (Path(tmp) / filename).open("wb") as target:
                        while block := source.read(1024 * 1024):
                            checksum.update(block)
                            target.write(block)
                    if checksum.hexdigest() != m["sha256"]["datasets/" + filename]:
                        raise HarnessError(f"数据集 {name} 校验失败")
                    meta["dataset_hashes"][name] = checksum.hexdigest()
                staged = _materialize(Path(tmp), names)
                if _hash(file) != digest:
                    raise RevisionConflict("打开过程中外部文件已更改，请重试")
                meta["saved"] = _revision(page, meta)
                _publish(d, staged, meta, page=page)
                db.execute("DELETE FROM changes")
                changes._record(db, {"kind": "page"})
            return {**info(d), "project_id": p.project_id}
    except (KeyError, ValueError, TypeError, zipfile.BadZipFile, duckdb.Error) as exc:
        raise HarnessError("看板损坏或不兼容") from exc
