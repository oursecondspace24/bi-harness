"""DuckDB connection lifecycle, identifier escaping, and macro injection."""

from __future__ import annotations

import json
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

import duckdb

from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import ProjectPaths

IDENT_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")


def validate_ident(name: str, kind: str = "identifier") -> str:
    if not IDENT_RE.match(name):
        raise HarnessError(
            f"Invalid {kind} '{name}'. Must start with letter/underscore and contain only [a-zA-Z0-9_]."
        )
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
        attached = {
            str(r[0]).lower()
            for r in con.execute("SELECT database_name FROM duckdb_databases()").fetchall()
        }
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
    if read_only and not project.duckdb_path.exists():
        # Never pollute uninitialized folders on read-only inspection
        con = duckdb.connect(":memory:")
        try:
            yield con
        finally:
            con.close()
        return

    project.duckdb_path.parent.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect(str(project.duckdb_path), read_only=read_only)
    try:
        if attach_scratch:
            attach_scratch_db(con, project, read_only=read_only, create_if_missing=False)
        yield con
    finally:
        con.close()


def load_all_macros(con: duckdb.DuckDBPyConnection, project: ProjectPaths) -> list[str]:
    """Load shared/macros.sql and all installed skills' macros.sql into DuckDB connection."""
    loaded: list[str] = []
    shared_macros = project.workspace_root / "shared" / "macros.sql"
    if shared_macros.exists():
        sql = shared_macros.read_text(encoding="utf-8").strip()
        if sql:
            con.execute(sql)
            loaded.append(str(shared_macros))

    # Load macros from all installed skills (or enabled skills if explicitly constrained)
    skills_root = project.workspace_root / "skills"
    enabled: set[str] | None = None
    if project.state_path.exists():
        try:
            st = json.loads(project.state_path.read_text(encoding="utf-8"))
            en = st.get("enabled_skills") or []
            if en:
                enabled = set(en)
        except Exception:
            pass

    if skills_root.exists():
        for skill_dir in sorted(skills_root.iterdir()):
            if not skill_dir.is_dir():
                continue
            if enabled is not None and skill_dir.name not in enabled:
                continue
            mf = skill_dir / "macros.sql"
            if mf.exists():
                sql = mf.read_text(encoding="utf-8").strip()
                if sql:
                    con.execute(sql)
                    loaded.append(str(mf))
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
