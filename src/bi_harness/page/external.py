"""BIHX v3 external bindings. File paths and live snapshots belong to this installation only."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
from collections import defaultdict
from contextlib import suppress
from pathlib import Path

from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import load_global_settings
from bi_harness.core.storage import RevisionConflict, replace_json
from bi_harness.data import external as adapter
from bi_harness.data.duckdb_conn import validate_ident
from bi_harness.page import changes, documents, models, provenance

MODES = {"reference", "snapshot", "file"}
_FIELDS = ("source_table", "source_schema", "sheet_name", "null_strings")


def resolve(ws, d, path):
    if not isinstance(path, (str, Path)) or not path:
        raise HarnessError("请选择数据文件或目录")
    if str(path).startswith("@"):
        from bi_harness.fs.manager import DirectorySandbox

        return DirectorySandbox(ws, d).resolve_safe_path(str(path), allow_root=True)
    return (d.root / Path(path).expanduser()).resolve()


def _sources(meta):
    """Group append-ordered table bindings by file, including pre-v3 local drafts."""
    files = {}
    by_path = {}
    for name, rows in meta.get("files", {}).items():
        for index, row in enumerate(rows):
            path = row.get("source", "")
            if not row.get("source_id"):
                row["source_id"] = by_path.get(path) or "src_" + hashlib.sha256(path.encode()).hexdigest()[:20]
            if path:
                by_path[path] = row["source_id"]
            sid = row["source_id"]
            filename = row.get("filename") or Path(path).name
            if "filename" not in row and meta.get("saved"):
                # A pre-v3 saved local draft previously delivered these tables as snapshots.
                meta.setdefault("modes", {}).setdefault(sid, "snapshot")
            row["filename"] = filename
            entry = files.setdefault(
                sid,
                {
                    "source_id": sid,
                    "filename": filename,
                    "path": path,
                    "tables": [],
                    "mode": meta.get("modes", {}).get(sid, "reference"),
                },
            )
            entry["tables"].append(
                {
                    "table_name": name,
                    "order": index,
                    **{k: row[k] for k in _FIELDS if row.get(k) is not None},
                }
            )
    return files


def bind(meta, spec):
    path = adapter.check_file(Path(spec["source"]))
    existing = next((s for s in _sources(meta).values() if s["path"] == str(path)), None)
    sid = existing["source_id"] if existing else spec.get("source_id") or "src_" + uuid.uuid4().hex
    row = {k: spec.get(k) for k in _FIELDS}
    if any(row[k] is not None and not isinstance(row[k], str) for k in _FIELDS[:-1]):
        raise HarnessError("数据表和工作表名称应为字符串")
    if row["null_strings"] is not None and (
        not isinstance(row["null_strings"], list) or not all(isinstance(v, str) for v in row["null_strings"])
    ):
        raise HarnessError("空值标识应为字符串列表")
    if path.suffix.lower() in {".xlsx", ".xlsm"} and not row["sheet_name"]:
        row["sheet_name"] = adapter.inspect(path)["tables"][0]["sheet_name"]
    if path.suffix.lower() == ".duckdb":
        row["source_schema"] = row["source_schema"] or "main"
    return {**row, "source_id": sid, "source": str(path), "filename": spec.get("filename") or path.name}


def included(meta, names):
    """Do not ship derivatives of an excluded table, even across multiple SQL layers."""
    _sources(meta)
    modes = meta.get("modes", {})
    omitted = {
        name
        for name, rows in meta.get("files", {}).items()
        if any(modes.get(r["source_id"], "reference") == "reference" for r in rows)
    }
    omitted.update(meta.get("missing", []))
    if "dataset_hashes" in meta:
        omitted.update(set(meta["datasets"]) - set(meta["dataset_hashes"]))
    dependants = defaultdict(set)
    for name, inputs in provenance.dependencies(meta).items():
        for parent in inputs:
            dependants[parent].add(name)
    for name, parents in meta.get("html_dependencies", {}).items():
        for parent in parents:
            dependants[parent].add(name)
            if parent not in names:
                omitted.add(name)
    # HTML writes may conservatively depend on one another, so visit each blocked node only once.
    pending = list(omitted)
    while pending:
        for name in dependants[pending.pop()] - omitted:
            omitted.add(name)
            pending.append(name)
    return [name for name in names if name not in omitted]


def clone_bindings(meta, names):
    """A second document must never turn a reference into an unbound, shareable snapshot."""
    # A new draft does not inherit authorisation to embed linked source files.
    allowed = set(included({**meta, "modes": {}, "saved": ""}, names))
    html = {n: deps for n, deps in meta.get("html_dependencies", {}).items() if n in names}
    if any(set(deps) - set(names) for deps in html.values()):
        raise HarnessError("复制 HTML 数据集时请一并选择其上游表")
    deps = provenance.dependencies(meta)
    for name in set(names) - allowed:
        if deps.get(name, set()) - set(names):
            raise HarnessError("复制仅引用数据的派生视图时请一并选择其上游表")
    files = {name: rows for name, rows in meta.get("files", {}).items() if name in names}
    return {"files": files, "html_dependencies": html}


def missing_result(widget, missing):
    if not missing or not widget.get("query"):
        return None
    query = widget["query"]
    refs = {query["view"], *(query.get("extra_views") or [])}
    refs.update(
        i["sparkline_view"] for i in widget.get("items") or [] if isinstance(i, dict) and i.get("sparkline_view")
    )
    if query.get("sql_query"):
        # Custom SQL can rely on an undeclared relation, including a joined upstream view.
        from bi_harness.query.compiler import _referenced_views

        sql = re.sub(r"\{\{[^{}]+\}\}", "NULL", query["sql_query"])
        refs.update(_referenced_views(sql))
    folded = {r.lower() for r in refs}
    blocked = sorted(n for n in missing if n.lower() in folded)
    if blocked:
        return {"widget_id": widget["id"], "kind": "missing", "error": "待重连：" + "、".join(blocked), "rows": []}
    return None


def blocked_result(d, widget):
    local = d.document_dir / "local.json"
    if not local.exists() or not widget.get("query"):
        return None
    meta = documents._json(local)
    return missing_result(widget, meta.get("missing", []))


def _cache(d, sid, checksum, suffix):
    if not re.fullmatch(r"[a-f0-9]{64}", checksum):
        raise HarnessError("无效的源文件校验值")
    return d.document_dir / "originals" / sid / (checksum + suffix)


def clean_cache(d, meta):
    """Drop outdated original copies after atomic publication. Never touch a user's source path."""
    active = meta.get("originals", {})
    cache = d.document_dir / "originals"
    if not cache.is_dir() or cache.is_symlink():
        return
    for folder in cache.iterdir():
        if not folder.is_dir() or folder.is_symlink() or not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", folder.name):
            continue
        for path in folder.iterdir():
            if path.stem != active.get(folder.name) and re.fullmatch(r"[a-f0-9]{64}", path.stem):
                with suppress(OSError):
                    path.unlink()
        with suppress(OSError):
            folder.rmdir()


def capture(d, meta, ids):
    """Freeze each original once. Save / Save As must not re-read a live file."""
    for sid, entry in _sources(meta).items():
        if sid not in ids or entry["mode"] != "file":
            continue
        source = Path(entry["path"])
        suffix = Path(entry["filename"]).suffix.lower()
        if not source.is_file():
            raise HarnessError(f"请先重新连接 {entry['filename']}")
        if source.stat().st_size > documents._MAX_UNPACKED_BYTES:
            raise HarnessError("原文件超过 4 GiB 上限，请改用表快照")
        with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
            copy = Path(tmp) / ("source" + suffix)
            adapter.copy_original(source, copy)
            digest = documents._hash(copy)
            dest = _cache(d, sid, digest, suffix)
            dest.parent.mkdir(parents=True, exist_ok=True)
            if not dest.exists():
                os.replace(copy, dest)
            meta.setdefault("originals", {})[sid] = digest


def _original(d, meta, entry):
    sid = entry["source_id"]
    digest = meta.get("originals", {}).get(sid)
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise HarnessError(f"{entry['filename']} 的原文件副本不可用，请重新导入")
    return _cache(d, sid, digest, Path(entry["filename"]).suffix.lower())


def import_spec(d, meta, row):
    # A full-file source and its materialized tables must describe the same generation.
    if meta.get("modes", {}).get(row["source_id"]) == "file":
        return {**row, "source": str(_original(d, meta, row))}
    return row


def write_package(d, folder, meta, names, embedded):
    sources = []
    for entry in _sources(meta).values():
        entry.pop("path")
        entry["tables"] = [t for t in entry["tables"] if t["table_name"] in names]
        if not entry["tables"]:
            continue
        if entry["mode"] == "file":
            original = _original(d, meta, entry)
            if not original.is_file() or documents._hash(original) != meta["originals"][entry["source_id"]]:
                raise HarnessError(f"{entry['filename']} 的原文件副本不可用，请重新导入")
            key = f"sources/{entry['source_id']}{original.suffix}"
            entry["embedded_path"] = key
            (folder / "sources").mkdir(exist_ok=True)
            shutil.copyfile(original, folder / key)
        elif all(t["table_name"] in embedded for t in entry["tables"]):
            entry["mode"] = "snapshot"
        sources.append(entry)
    html = {n: deps for n, deps in meta.get("html_dependencies", {}).items() if n in names}
    if any(set(deps) - set(names) for deps in html.values()):
        raise HarnessError("保留 HTML 数据集时请同时选择其上游依赖")
    replace_json(folder / "sources.json", {"sources": sources, "html_dependencies": html})


def read_package(d, meta, previous, read, extract):
    """Only explicitly trusted local bindings may provide a filesystem path on reopen."""
    known = _sources(previous) if previous else {}
    files, modes, originals = {}, {}, {}
    data = json.loads(read("sources.json"))
    if not isinstance(data, dict) or not isinstance(data.get("sources"), list):
        raise HarnessError("外部数据描述无效")
    html = data.get("html_dependencies", {})
    if not isinstance(html, dict) or any(
        name not in meta["datasets"]
        or name in meta.get("views", {})
        or not isinstance(deps, list)
        or any(dep not in meta["datasets"] for dep in deps)
        for name, deps in html.items()
    ):
        raise HarnessError("HTML 数据集的来源描述无效")
    meta["html_dependencies"] = html
    for source in data["sources"]:
        sid, filename, mode = source["source_id"], source["filename"], source["mode"]
        suffix = Path(filename).suffix.lower()
        if (
            not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", sid)
            or sid in modes
            or mode not in MODES
            or not filename
            or not isinstance(source["tables"], list)
            or not source["tables"]
            or "/" in filename
            or "\\" in filename
            or suffix not in adapter.SUPPORTED
        ):
            raise HarnessError("数据源描述无效")
        modes[sid] = mode
        old = known.get(sid, {})
        path = old.get("path", "") if old.get("filename") == filename else ""
        if mode == "file":
            key = f"sources/{sid}{suffix}"
            if source["embedded_path"] != key:
                raise HarnessError("内嵌文件名无效")
            with tempfile.TemporaryDirectory(dir=d.document_dir) as tmp:
                copy = Path(tmp) / ("source" + suffix)
                digest = extract(key, copy)
                dest = _cache(d, sid, digest, suffix)
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(copy, dest)
                originals[sid] = digest
        for spec in source["tables"]:
            name = validate_ident(spec["table_name"])
            order = spec["order"]
            if (
                name not in meta["datasets"]
                or name in meta.get("views", {})
                or name in html
                or type(order) is not int
                or any(not isinstance(spec.get(k, ""), str) for k in _FIELDS[:-1])
                or not isinstance(spec.get("null_strings", []), list)
                or any(not isinstance(s, str) for s in spec.get("null_strings", []))
            ):
                raise HarnessError("外部表与数据集清单不匹配")
            rows = files.setdefault(name, {})
            if order in rows:
                raise HarnessError("外部表重复绑定")
            rows[order] = {"source": path, "filename": filename, "source_id": sid, **{k: spec.get(k) for k in _FIELDS}}
    if any(set(rows) != set(range(len(rows))) for rows in files.values()):
        raise HarnessError("外部表追加顺序必须从 0 连续排列")
    meta.update(
        files={n: [rows[i] for i in range(len(rows))] for n, rows in files.items()},
        modes=modes,
        originals=originals,
        bindings=[name for name in meta.get("bindings", []) if name not in files and name not in html],
    )


def status(ws, d):
    meta = models._local(d)
    revision = documents._revision(documents._json(d.page_path), meta)
    sizes = meta.get("dataset_sizes", {})
    names = meta.get("selected_datasets", meta["datasets"])
    embedded = included(meta, names)
    sources = _sources(meta)
    estimate = d.page_path.stat().st_size + sum(sizes.get(n, 0) for n in embedded)
    runtime = ws.root / "bi-shell"
    for relative in (
        "dist/export/shell.html",
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm",
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js",
        "node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm",
    ):
        asset = runtime / relative
        if asset.is_file():
            estimate += asset.stat().st_size
    for entry in sources.values():
        path = Path(entry["path"])
        entry["connected"] = path.is_file()
        entry["size_bytes"] = path.stat().st_size if entry["connected"] else 0
        tables = {t["table_name"] for t in entry["tables"]}
        entry["available"] = tables <= set(meta.get("dataset_hashes", {}))
        entry["snapshot_bytes"] = sum(sizes.get(n, 0) for n in tables)
        if entry["mode"] == "file":
            try:
                original = _original(d, meta, entry)
            except HarnessError:
                entry["original_bytes"] = 0
                entry["original_available"] = False
            else:
                entry["original_bytes"] = original.stat().st_size if original.is_file() else 0
                entry["original_available"] = original.is_file()
            estimate += entry["original_bytes"]
    return {
        "sources": list(sources.values()),
        "estimated_bytes": estimate,
        "warning_mb": load_global_settings().get("bihx_warning_mb", 200),
        "revision": revision,
        "embedded": embedded,
        "missing": meta.get("missing", []),
    }


def inspect_source(ws, d, path):
    result = adapter.inspect(resolve(ws, d, path))
    used = {name.lower() for name in models._local(d)["datasets"]} if d.document_id else set()
    for table in result["tables"]:
        base = name = table["table_name"]
        count = 2
        while name.lower() in used:
            name = f"{base}_{count}"
            count += 1
        used.add(name.lower())
        table["table_name"] = name
    return result


def add(ws, d, path, tables, revision=None):
    source = resolve(ws, d, path)
    if not isinstance(tables, list) or not tables or not all(isinstance(t, dict) for t in tables):
        raise HarnessError("请选择要引用的表或工作表")
    names = [validate_ident(t.get("table_name")) for t in tables]
    with changes.database(d, write=True):
        existing = models._local(d)["datasets"]
        if len(set(n.lower() for n in names + existing)) != len(names + existing):
            raise HarnessError("表名重复，请修改看板内的表名")
        specs = [
            {"source": str(source), "table_name": name, **{k: t.get(k) for k in _FIELDS}}
            for name, t in zip(names, tables)
        ]
        models._mutate(ws, d, specs=specs, revision=revision)
    return status(ws, d)


def _select(sources, source_ids):
    if source_ids is None:
        source_ids = list(sources)
    if (
        not isinstance(source_ids, list)
        or not source_ids
        or not all(isinstance(s, str) and s in sources for s in source_ids)
    ):
        raise HarnessError("请选择当前看板中的数据源")
    return set(source_ids)


def pack(ws, d, mode, source_ids=None, revision=None):
    if not isinstance(mode, str) or mode not in MODES:
        raise HarnessError("仅支持 reference、snapshot 或 file 打包方式")
    with changes.database(d, write=True) as db:
        if revision is not None and revision != documents.info(d)["revision"]:
            raise RevisionConflict("文档已更新，请重新读取外部数据后重试")
        meta = models._local(d)
        sources = _sources(meta)
        selected = _select(sources, source_ids)
        for sid in selected:
            item = sources[sid]
            if mode != "reference" and any(t["table_name"] in meta.get("missing", []) for t in item["tables"]):
                raise HarnessError(f"请先重新连接 {item['filename']}")
            meta.setdefault("modes", {})[sid] = mode
            if mode != "file":
                meta.setdefault("originals", {}).pop(sid, None)
        original_ids = {s for s in selected if sources[s]["mode"] != "file"}
        if mode == "file" and original_ids:
            models._mutate(ws, d, refresh=True, source_ids=original_ids, capture_originals=True, revision=revision)
        else:
            replace_json(d.document_dir / "local.json", meta)
            clean_cache(d, meta)
            changes._record(db, {"kind": "datasets", "names": []})
    return status(ws, d)


def refresh(ws, d, source_ids=None, revision=None):
    with changes.database(d, write=True):
        ids = _select(_sources(models._local(d)), source_ids)
        models._mutate(ws, d, refresh=True, source_ids=ids, revision=revision)
    return status(ws, d)


def relink(ws, d, *, revision=None, source_id=None, path=None, directory=None):
    with changes.database(d, write=True):
        sources = _sources(models._local(d))
        if directory:
            folder = resolve(ws, d, directory)
            if not folder.is_dir():
                raise HarnessError("请选择包含同名文件的目录")
            paths = {
                sid: (folder / s["filename"]).resolve()
                for sid, s in sources.items()
                if (folder / s["filename"]).is_file()
            }
            if not paths:
                raise HarnessError("没有匹配的同名文件")
            if len(set(paths.values())) != len(paths) or any(p.parent != folder for p in paths.values()):
                raise HarnessError("同名文件存在歧义，请逐个重连")
        else:
            _select(sources, [source_id])
            paths = {source_id: resolve(ws, d, path)}
        for sid, candidate in paths.items():
            adapter.check_file(candidate)
            before = Path(sources[sid]["filename"]).suffix.lower()
            after = candidate.suffix.lower()
            if before != after and not {after, before} <= adapter.SQLITE:
                raise HarnessError("请选择与原数据源格式相同的文件")
        models._mutate(ws, d, refresh=True, source_ids=set(paths), relink=paths, revision=revision)
    return status(ws, d)
