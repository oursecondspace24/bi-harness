"""DuckDB connection lifecycle, identifier escaping, and macro injection."""

from __future__ import annotations

import json
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

import duckdb

from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import ProjectPaths, Workspace

IDENT_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")


def validate_ident(name: str, kind: str = "identifier") -> str:
    if not isinstance(name, str) or not IDENT_RE.fullmatch(name):
        raise HarnessError(f"Invalid {kind} '{name}'. Must start with letter/underscore and contain only [a-zA-Z0-9_].")
    return name


def quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def attach_scratch_db(
    con: duckdb.DuckDBPyConnection,
    project: ProjectPaths,
    *,
    read_only: bool = False,
    create_if_missing: bool = False,
) -> bool:
    """Safely attach project scratch.duckdb as `scratch` (idempotent across nested/reused connections)."""
    if not create_if_missing and not project.scratch_duckdb_path.exists():
        return False

    try:
        attached = {str(r[0]).lower() for r in con.execute("SELECT database_name FROM duckdb_databases()").fetchall()}
        if "scratch" in attached:
            return True
    except Exception:
        pass

    project.scratch_duckdb_path.parent.mkdir(parents=True, exist_ok=True)
    sc_path = str(project.scratch_duckdb_path).replace("'", "''")
    if read_only:
        con.execute(f"ATTACH IF NOT EXISTS '{sc_path}' AS scratch (READ_ONLY)")
    else:
        con.execute(f"ATTACH IF NOT EXISTS '{sc_path}' AS scratch")
    return True


@contextmanager
def open_project_db(
    project: ProjectPaths,
    *,
    read_only: bool = False,
    attach_scratch: bool = False,
) -> Iterator[duckdb.DuckDBPyConnection]:
    """Open workspace.duckdb safely; optionally attach scratch.duckdb (short-lived lock)."""
    path = project.duckdb_path
    if project.document_id and not read_only:
        raise HarnessError("看板快照不能直接写入，请使用文档导入或视图接口")
    if read_only and not path.exists():
        if project.document_id:
            raise HarnessError("看板缓存不存在，请重新打开已保存的文件")
        # Never pollute uninitialized folders on read-only inspection
        con = duckdb.connect(":memory:", config={"enable_external_access": "false"})
        try:
            yield con
        finally:
            con.close()
        return

    path.parent.mkdir(parents=True, exist_ok=True)
    # Read-only DuckDB still allows reading arbitrary files by default. BIHX
    # queries use only the local materialized relations, never external resources.
    config = {"enable_external_access": "false"} if project.document_id else {}
    con = duckdb.connect(str(path), read_only=read_only, config=config)
    try:
        if attach_scratch and not project.document_id:
            attach_scratch_db(con, project, read_only=read_only, create_if_missing=False)
        if read_only and not project.document_id:
            con.execute("SET enable_external_access = false")
        yield con
    finally:
        con.close()


def copy_table(project: ProjectPaths, con, name: str, target: Path, columns=None):
    """Export only identifier-selected columns from a materialized document table.

    Keep file access outside the connection used for user-supplied widget SQL.
    """
    # None is an entire document snapshot. An explicit empty projection (COUNT(*))
    # needs only one constant per row and must not copy the source columns.
    fields = "*" if columns is None else (", ".join(quote_ident(c) for c in columns) or "1 AS __bih_row")
    name = quote_ident(validate_ident(name))
    filename = str(target).replace("'", "''")
    row = con.execute("SELECT path FROM duckdb_databases() WHERE database_name=current_database()").fetchone()
    db_path = row[0] if row else None
    if not db_path:
        con.execute(f"COPY (SELECT {fields} FROM {name}) TO '{filename}' (FORMAT PARQUET, COMPRESSION ZSTD)")
        return
    with duckdb.connect(":memory:") as writer:
        writer.execute("ATTACH '" + str(db_path).replace("'", "''") + "' AS snapshot (READ_ONLY)")
        writer.execute(
            f"COPY (SELECT {fields} FROM snapshot.main.{name}) TO '{filename}' (FORMAT PARQUET, COMPRESSION ZSTD)"
        )


def macro_files(project: ProjectPaths) -> list[Path]:
    from bi_harness.skills.manager import SkillManager

    ws = Workspace(project.workspace_root)
    paths = [project.workspace_root / "shared" / "macros.sql"]
    enabled = set()
    if project.state_path.is_file():
        enabled = set(json.loads(project.state_path.read_text("utf8")).get("enabled_skills") or [])
    for skill in SkillManager(ws, project).list_skills():
        if not skill["has_macros"] or (enabled and skill["name"] not in enabled):
            continue
        folder = Path(skill["path"])
        spec = folder / "skill.json"
        meta = json.loads(spec.read_text("utf8")) if spec.is_file() else {}
        paths.append(folder / meta.get("macros_file", "macros.sql"))
    return [p for p in paths if p.is_file()]


def load_all_macros(con: duckdb.DuckDBPyConnection, project: ProjectPaths) -> list[str]:
    """Only active local macro providers; archive contents are never executed."""
    if project.document_id:
        return []
    loaded = []
    for path in macro_files(project):
        sql = path.read_text(encoding="utf8").strip()
        if sql:
            con.execute(sql)
            loaded.append(str(path))
    return loaded


def list_relations(con: duckdb.DuckDBPyConnection) -> list[dict[str, Any]]:
    """List tables and views in main schema of workspace.duckdb."""
    rows = con.execute(
        """
        SELECT table_name, table_type
        FROM information_schema.tables
        WHERE table_schema = 'main'
        ORDER BY table_type, table_name
        """
    ).fetchall()
    return [
        {
            "name": r[0],
            "kind": "view" if "VIEW" in str(r[1]).upper() else "table",
        }
        for r in rows
    ]


def get_relation_schema(con: duckdb.DuckDBPyConnection, name: str) -> list[dict[str, str]]:
    """Return column names and DuckDB types for a table or view."""
    validate_ident(name, "table/view name")
    rows = con.execute(f"DESCRIBE {quote_ident(name)}").fetchall()
    return [{"name": str(r[0]), "type": str(r[1]), "nullable": str(r[2])} for r in rows]


def to_json_safe(val: Any) -> Any:
    """Recursively coerce DuckDB/Python scalars (Decimal, date, datetime) to JSON-serializable types."""
    from datetime import date, datetime
    from decimal import Decimal

    if val is None or isinstance(val, (bool, int, float, str)):
        return val
    if isinstance(val, Decimal):
        return float(val)
    if isinstance(val, (date, datetime)):
        return val.isoformat()
    if isinstance(val, dict):
        return {str(k): to_json_safe(v) for k, v in val.items()}
    if isinstance(val, (list, tuple)):
        return [to_json_safe(v) for v in val]
    return str(val)
