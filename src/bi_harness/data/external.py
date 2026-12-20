"""Read-only adapters for user-selected files. Never load a network extension."""

from __future__ import annotations

import shutil
import sqlite3
import zipfile
from contextlib import closing, contextmanager
from pathlib import Path

import duckdb
from openpyxl import load_workbook

from bi_harness.core.errors import HarnessError
from bi_harness.data.duckdb_conn import open_project_db, quote_ident
from bi_harness.data.ingest import profile_table
from bi_harness.sources.manager import SUPPORTED_SOURCE_EXTS, _suggest_table_name

SQLITE = {".sqlite", ".sqlite3", ".db"}
DATABASES = SQLITE | {".duckdb"}
SUPPORTED = DATABASES | SUPPORTED_SOURCE_EXTS


def check_file(path):
    if not path.is_file():
        raise HarnessError(f"找不到源文件 {path.name}，请重新连接")
    if path.suffix.lower() not in SUPPORTED:
        raise HarnessError("请选择 DuckDB、SQLite、Excel、CSV、TSV、JSON、JSONL 或 Parquet 文件")
    return path


@contextmanager
def _sqlite(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only = ON")
        db.execute("PRAGMA trusted_schema = OFF")
        yield db


def _duckdb(path):
    return duckdb.connect(str(path), read_only=True, config={"enable_external_access": "false"})


def inspect_sqlite(path: Path, table: str | None):
    with _sqlite(path) as db:
        relations = []
        for name, kind in db.execute(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') "
            "AND name NOT GLOB 'sqlite_*' ORDER BY name"
        ):
            quoted = quote_ident(name)
            if table is not None:
                if name != table:
                    continue
                cur = db.execute(f"SELECT * FROM {quoted} LIMIT 100")
                return {
                    "columns": [c[0] for c in cur.description],
                    "rows": [
                        [f"[BLOB · {len(v)} B]" if isinstance(v, bytes) else v for v in row] for row in cur
                    ],
                }
            try:
                columns = [
                    {"name": col, "type": dtype}
                    for col, dtype in db.execute(
                        "SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden != 1", (name,)
                    )
                ]
                count = db.execute(f"SELECT COUNT(*) FROM {quoted}").fetchone()[0]
            except sqlite3.Error:
                columns, count = [], None
            relations.append({"name": name, "kind": kind, "columns": columns, "row_count": count})
        if table is not None:
            raise HarnessError(f"找不到表或视图：{table}")
        return {"size": path.stat().st_size, "relations": relations}


def inspect(path: Path):
    check_file(path)
    suffix = path.suffix.lower()
    try:
        if suffix in SQLITE:
            with _sqlite(path) as db:
                rows = db.execute(
                    "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') "
                    "AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name"
                )
                tables = [{"source_table": name, "kind": kind} for name, kind in rows]
        elif suffix == ".duckdb":
            with _duckdb(path) as db:
                tables = [
                    {"source_schema": schema, "source_table": name, "kind": "view" if kind == "VIEW" else "table"}
                    for schema, name, kind in db.execute(
                        "SELECT table_schema, table_name, table_type FROM information_schema.tables "
                        "WHERE table_catalog = current_database() ORDER BY 1, 2"
                    ).fetchall()
                ]
        elif suffix in {".xlsx", ".xlsm"}:
            with closing(load_workbook(path, read_only=True, data_only=True)) as book:
                tables = [{"sheet_name": s, "kind": "sheet"} for s in book.sheetnames]
        else:
            tables = [{"kind": "file"}]
        for item in tables:
            item["table_name"] = _suggest_table_name(path.name, item.get("source_table") or item.get("sheet_name"))
        if not tables:
            raise HarnessError("没有可用的数据表或工作表")
        return {"filename": path.name, "size_bytes": path.stat().st_size, "tables": tables}
    except (OSError, duckdb.Error, sqlite3.Error, ValueError, zipfile.BadZipFile) as exc:
        raise HarnessError(f"无法读取 {path.name}，请确认文件格式，关闭占用它的程序后重试：{exc}") from exc


def _sqlite_type(declared: str, samples):
    kind = declared.upper()
    if "INT" in kind:
        return "BIGINT"
    if any(k in kind for k in ("FLOAT", "REAL", "DOUBLE", "NUMERIC", "DECIMAL")):
        return "DOUBLE"
    if "BLOB" in kind:
        return "BLOB"
    if not kind:  # A view's computed columns need not have declared types.
        kinds = {type(v) for v in samples if v is not None}
        if kinds == {int}:
            return "BIGINT"
        if float in kinds and kinds <= {float, int}:
            return "DOUBLE"
        if kinds == {bytes}:
            return "BLOB"
    return "VARCHAR"


def _copy_sqlite(path, source, db, target):
    # Batched bound values avoid both an optional SQLite extension and a second full-size in-memory copy.
    with _sqlite(path) as src:
        src.execute("BEGIN")
        fields = src.execute("SELECT name,type FROM pragma_table_xinfo(?) WHERE hidden != 1", [source]).fetchall()
        if not fields:
            raise HarnessError(f"SQLite 表或视图不存在：{source}")
        rows = src.execute(f"SELECT * FROM {quote_ident(source)}")
        size = max(1, 8192 // len(fields))
        batch = rows.fetchmany(size)
        columns = [
            f"{quote_ident(name)} {_sqlite_type(kind, (r[i] for r in batch))}" for i, (name, kind) in enumerate(fields)
        ]
        db.execute(f"CREATE OR REPLACE TABLE {target} ({', '.join(columns)})")
        params = "(" + ",".join("?" for _ in fields) + ")"
        while batch:
            values = ",".join([params] * len(batch))
            db.execute(f"INSERT INTO {target} VALUES {values}", [v for row in batch for v in row])
            batch = rows.fetchmany(size)


def import_database(stage, target, path, spec):
    check_file(path)
    table = spec.get("source_table")
    if not table:
        raise HarnessError("请选择数据库中的表或视图（source_table）")
    try:
        with open_project_db(stage) as db:
            if path.suffix.lower() in SQLITE:
                _copy_sqlite(path, table, db, quote_ident(target))
            else:
                src = quote_ident(spec.get("source_schema") or "main") + "." + quote_ident(table)
                db.execute("ATTACH '" + str(path).replace("'", "''") + "' AS incoming (READ_ONLY)")
                db.execute("SET enable_external_access=false")
                db.execute(f"CREATE OR REPLACE TABLE {quote_ident(target)} AS SELECT * FROM incoming.{src}")
            return profile_table(db, target)
    except (OSError, sqlite3.Error, duckdb.Error) as exc:
        raise HarnessError(f"无法读取 {path.name} 中的 {table}，请检查表名及文件占用：{exc}") from exc


def copy_original(path, target):
    """Capture a consistent database including committed rows still in SQLite WAL."""
    check_file(path)
    suffix = path.suffix.lower()
    try:
        if suffix in SQLITE:
            with _sqlite(path) as source, closing(sqlite3.connect(target)) as dest:
                source.backup(dest)
        elif suffix == ".duckdb":
            with _duckdb(path):
                wal = Path(str(path) + ".wal")
                if wal.exists() and wal.stat().st_size:
                    raise HarnessError("DuckDB 存在尚未写回的事务，请先在原应用保存、关闭后重试")
                shutil.copyfile(path, target)
        else:
            shutil.copyfile(path, target)
    except (OSError, sqlite3.Error, duckdb.Error) as exc:
        raise HarnessError(f"原文件打包失败，请确认文件未被占用：{exc}") from exc
