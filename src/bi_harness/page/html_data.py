"""Document-local writes and reversible DuckDB generations for trusted HTML."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import uuid
from pathlib import Path

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict, fingerprint
from bi_harness.data.duckdb_conn import open_project_db, quote_ident, validate_ident
from bi_harness.page import changes, documents, models


def write_rows(stage, meta, name, rows):
    validate_ident(name)
    derived = meta.setdefault("html_dependencies", {})
    if (
        name in meta.get("files", {})
        or name in meta.get("views", {})
        or (name not in derived and name.lower() in {n.lower() for n in meta["datasets"]})
    ):
        raise HarnessError("脚本只能更新由脚本创建的数据集")
    if not isinstance(rows, list) or not 0 < len(rows) <= 10000 or not isinstance(rows[0], dict):
        raise HarnessError("请提供 1 到 10000 行数据")
    columns = list(rows[0])
    if not 0 < len(columns) <= 256 or any(not isinstance(r, dict) or r.keys() != rows[0].keys() for r in rows):
        raise HarnessError("每行必须包含相同的字段")
    fields = []
    for column in columns:
        values = {type(r[column]) for r in rows if r[column] is not None}
        if not values <= {int, float, bool, str}:
            raise HarnessError("仅支持数字、文本、布尔值和空值")
        kind = "VARCHAR"
        if values == {bool}:
            kind = "BOOLEAN"
        elif values == {int}:
            kind = "BIGINT"
        elif values and values <= {int, float}:
            kind = "DOUBLE"
        fields.append(f"{quote_ident(validate_ident(column))} {kind}")
    with open_project_db(stage) as con:
        con.execute("SET enable_external_access=false")
        con.execute(f"CREATE OR REPLACE TABLE {quote_ident(name)} ({', '.join(fields)})")
        slots = ", ".join("?" for _ in columns)
        con.executemany(f"INSERT INTO {quote_ident(name)} VALUES ({slots})", [[r[c] for c in columns] for r in rows])
    selected = meta.setdefault("selected_datasets", meta["datasets"].copy())
    if name not in meta["datasets"]:
        meta["datasets"].append(name)
        selected.append(name)
    meta["missing"] = [n for n in meta.get("missing", []) if n != name]
    # Script input can include any current-board file, regardless of the visible card's query.
    derived[name] = list(meta.get("files", {}))


def _model(d):
    return {k: v for k, v in models._local(d).items() if k not in {"path", "digest", "saved", "snapshot_id"}}


def _link(src, dest):
    try:
        os.link(src, dest)
    except OSError:
        shutil.copyfile(src, dest)


def _root(d):
    return d.document_dir / ".studio-runtime" / "model-history"


def _pin(d):
    state = _model(d)
    root = _root(d)
    root.mkdir(exist_ok=True)
    key = fingerprint(state)
    dest = root / (key + ".duckdb")
    if not dest.is_file():
        with tempfile.TemporaryDirectory(dir=root) as td:
            tmp = Path(td) / "generation"
            _link(d.duckdb_path, tmp)
            os.replace(tmp, dest)
    return {"model_generation": key, "meta": state}


def replay_model(d, db, expected, desired):
    if fingerprint(_model(d)) != expected["model_generation"]:
        raise RevisionConflict("数据模型已变更，不能覆盖后续操作")
    key = fingerprint(desired["meta"])
    source = _root(d) / (key + ".duckdb")
    if key != desired["model_generation"] or not source.is_file():
        raise HarnessError("无法恢复该版本的数据模型")
    meta = {k: v for k, v in models._local(d).items() if k in {"path", "digest", "saved"}}
    with tempfile.TemporaryDirectory(dir=d.document_dir) as td:
        tmp = Path(td) / "generation"
        _link(source, tmp)
        documents._publish(d, tmp, {**meta, **desired["meta"]})
    names = sorted(set(expected["meta"]["datasets"] + desired["meta"]["datasets"]))
    changes._record(db, {"kind": "datasets", "names": names})


def modify(ws, d, db, op, args):
    revision = args["revision"]
    if not revision or documents.info(d)["revision"] != revision:
        raise RevisionConflict("文档已变更")
    before = _pin(d)
    if op == "view":
        models.upsert(ws, d, args["name"], args["sql"], revision=revision)
    else:
        models._mutate(ws, d, html_dataset={"name": args["name"], "rows": args["rows"]}, revision=revision)
    try:
        after = _pin(d)
        if before != after:
            changes._remember(db, uuid.uuid4().hex, None, before, after)
            db.execute(
                "DELETE FROM changes WHERE gid NOT IN (SELECT gid FROM changes GROUP BY gid ORDER BY max(seq) DESC LIMIT 100)"
            )
    except Exception:
        replay_model(d, db, {"model_generation": fingerprint(_model(d)), "meta": _model(d)}, before)
        raise
    retained = {
        json.loads(s)["model_generation"]
        for pair in db.execute(
            "SELECT before,after FROM changes WHERE widget IS NULL AND before LIKE '%model_generation%'"
        )
        for s in pair
        if "model_generation" in json.loads(s)
    }
    for path in _root(d).glob("*.duckdb"):
        if path.stem not in retained:
            path.unlink(missing_ok=True)
    return {"revision": documents.info(d)["revision"]}
