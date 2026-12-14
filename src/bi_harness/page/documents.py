"""BIHX v1. Materialized local datasets and an editable page, independent of UI sessions."""

from __future__ import annotations

from contextvars import ContextVar

selected = ContextVar("selected_document", default=(None, None))
import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
import zipfile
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
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import validate_widget_spec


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


def info(d):
    meta = _json(d.document_dir / "local.json")
    page = _json(d.page_path)
    return {
        "document_id": d.document_id,
        "title": page["title"],
        "datasets": meta["datasets"],
        "path": meta.get("path", ""),
        "dirty": meta.get("saved") != fingerprint(page),
        "revision": fingerprint(page),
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


def _install(d, folder, names):
    db = folder / "data.duckdb"
    with duckdb.connect(str(db)) as con:
        for name in names:
            validate_ident(name)
            con.read_parquet(str(folder / (name + ".parquet"))).create(name)
    os.replace(db, d.duckdb_path)


def create_draft(ws, p, title, datasets, widgets=None, legacy=False):
    source = replace(p, document_id="")
    d = replace(p, document_id=uuid.uuid4().hex)
    d.document_dir.mkdir(parents=True)
    names = list(dict.fromkeys(datasets))
    try:
        with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
            _copy_tables(p, names, Path(tmp))
            _install(d, Path(tmp), names)
        pm = PageManager(ws, d)
        if legacy:
            page = _json(source.page_path)
            with changes.database(d, write=True):
                pm._save_page(page)
        else:
            pm.init_page(template="explore", theme="exec_brief", title=title or "未命名看板")
            if widgets:
                pm.insert_widgets([{**w, "id": w.get("id") or "w_" + uuid.uuid4().hex} for w in widgets])
        replace_json(d.document_dir / "local.json", {"datasets": names, "bindings": names if not p.document_id else []})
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
                _install(d, Path(tmp), names)
        except Exception as exc:
            raise HarnessError("源不可用，已保留快照") from exc
        meta.pop("saved", None)
        replace_json(d.document_dir / "local.json", meta)
        changes._record(db, {"kind": "datasets", "names": names})
    return info(d)


def _runtime(ws, folder):
    base = ws.root / "bi-shell"
    html = base / "dist/export/shell.html"
    wasm = base / "node_modules/@duckdb/duckdb-wasm/dist"
    if not html.is_file() or not (wasm / "duckdb-mvp.wasm").is_file():
        raise HarnessError("缺少看板运行时，请先构建导出资源")
    runtime = folder / "runtime"
    runtime.mkdir()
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
        """<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="runtime/dashboard.css"><div id="root"></div>
<script type="module">
const read=async p=>(await fetch(p)).json(), manifest=await read('manifest.json'),page=await read('dashboard.json');
const b64=async p=>{const bytes=new Uint8Array(await(await fetch(p)).arrayBuffer());let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)};
const tables={};for(const t of manifest.datasets)tables[t.name]={columns:t.columns,parquet_b64:await b64(`datasets/${t.name}.parquet`)};
window.__BI_HARNESS_EXPORT__={page,mode:'wasm',wasm_runtime:'inline',wasm_parquets:tables,wasm_assets:{wasm_b64:await b64('runtime/duckdb.wasm'),worker_b64:await b64('runtime/duckdb.worker.js')},...await read('snapshot.json')};
await import('./runtime/dashboard.js');</script>""",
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
    if target.exists() and (str(target) != meta.get("path") or _hash(target) != meta.get("digest")):
        raise RevisionConflict("文件已存在或已被外部修改，请另存为")
    return target


def save(ws, d, path=None, revision=None):
    from bi_harness.export.exporter import _default_global_filter_values

    with changes.database(d, write=True) as db:
        meta = _json(d.document_dir / "local.json")
        target = _target(d, meta, path)
        page = _json(d.page_path)
        rev = fingerprint(page)
        if revision and revision != rev:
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
            replace_json(folder / "snapshot.json", {"default_filters": defaults, "snapshots": snaps})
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
    for entry in listing(p):
        if entry["path"] == str(file):
            d = document(p, entry["document_id"])
            meta = _json(d.document_dir / "local.json")
            if meta.get("digest") == digest:
                return {**entry, "project_id": p.project_id}
            if entry["dirty"]:
                raise RevisionConflict("本地草稿与外部文件均已修改，请先另存草稿")
    try:
        with zipfile.ZipFile(file) as z:
            if len(z.namelist()) != len(set(z.namelist())) or sum(f.file_size for f in z.infolist()) > 4 * 1024**3:
                raise HarnessError("文件重复或超出 4 GiB 上限")
            m = json.loads(z.read("manifest.json"))
            did = m["document_id"]
            if m.get("format") != "BIHX" or m["version"] != 1 or not re.fullmatch("[a-f0-9]{32}", did):
                raise HarnessError("不支持的看板版本或 ID")

            def read(name):
                raw = z.read(name)
                if fingerprint(raw) != m["sha256"][name]:
                    raise HarnessError("看板内容校验失败")
                return raw

            page = json.loads(read("dashboard.json"))
            page["project_id"] = p.project_id
            seen = set()
            for widget in page["widgets"]:
                validate_widget_spec(widget, preserve_shape=True)
                if not widget.get("id") or widget["id"] in seen:
                    raise HarnessError("重复或缺少组件 ID")
                seen.add(widget["id"])
            names = [validate_ident(t["name"]) for t in m["datasets"]]
            d = replace(p, document_id=did)
            if (d.document_dir / "local.json").exists() and _json(d.document_dir / "local.json").get("path") != str(
                file
            ):
                d = replace(p, document_id=uuid.uuid4().hex)
            d.document_dir.mkdir(parents=True, exist_ok=True)
            with changes.database(d, write=True) as db, tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
                for name in names:
                    (Path(tmp) / (name + ".parquet")).write_bytes(read("datasets/" + name + ".parquet"))
                _install(d, Path(tmp), names)
                replace_json(d.page_path, page)
                replace_json(
                    d.document_dir / "local.json",
                    {"path": str(file), "digest": digest, "datasets": names, "saved": fingerprint(page)},
                )
                changes._record(db, {"kind": "page"})
            return {**info(d), "project_id": p.project_id}
    except (KeyError, ValueError, TypeError, zipfile.BadZipFile, duckdb.Error) as exc:
        raise HarnessError("看板损坏或不兼容") from exc
