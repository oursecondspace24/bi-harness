"""Subprocess bootstrap executed inside the controlled `py run` sandbox."""

from __future__ import annotations

import json
import os
import re
import runpy
from pathlib import Path
from typing import Any

import duckdb

FORBIDDEN_SQL_RE = re.compile(
    r"\b(ATTACH|DETACH|INSTALL|LOAD|PRAGMA|EXPORT\s+DATABASE|IMPORT\s+DATABASE)\b",
    re.IGNORECASE,
)
COPY_TO_RE = re.compile(r"\bCOPY\b.*\bTO\b\s+'([^']+)'", re.IGNORECASE | re.DOTALL)


class GuardedConnection:
    """Proxy around DuckDB connection where main_ro is READ_ONLY and scratch is READ_WRITE."""

    def __init__(self, raw_con: duckdb.DuckDBPyConnection, allowed_write_root: Path) -> None:
        self._con = raw_con
        self._allowed_write_root = allowed_write_root.resolve()

    def _check_sql(self, query: str) -> None:
        if FORBIDDEN_SQL_RE.search(query):
            raise PermissionError("Sandbox prohibits ATTACH/DETACH statements.")
        m = COPY_TO_RE.search(query)
        if m:
            target = Path(m.group(1)).expanduser()
            if not target.is_absolute():
                target = (Path.cwd() / target).resolve()
            else:
                target = target.resolve()
            if not target.is_relative_to(self._allowed_write_root):
                raise PermissionError(
                    f"Sandbox COPY TO path '{target}' must stay inside ARTIFACT_DIR '{self._allowed_write_root}'."
                )

    def execute(self, query: str, parameters: Any = None):
        self._check_sql(query)
        if parameters is None:
            return self._con.execute(query)
        return self._con.execute(query, parameters)

    def sql(self, query: str, **kwargs: Any):
        self._check_sql(query)
        return self._con.sql(query, **kwargs)

    def fetchall(self):
        return self._con.fetchall()

    def fetchone(self):
        return self._con.fetchone()

    def close(self) -> None:
        pass  # Managed by bootstrap


def main() -> int:
    cfg = json.loads(os.environ["BIH_SANDBOX_CONFIG"])
    script_path = Path(cfg["script_path"]).resolve()
    workspace_db = Path(cfg["workspace_db"]).resolve()
    scratch_db = Path(cfg["scratch_db"]).resolve()
    artifact_dir = Path(cfg["artifact_dir"]).resolve()
    artifact_dir.mkdir(parents=True, exist_ok=True)
    os.chdir(artifact_dir)

    raw_con = duckdb.connect(":memory:")
    try:
        if workspace_db.exists():
            ws_esc = str(workspace_db).replace("'", "''")
            raw_con.execute(f"ATTACH IF NOT EXISTS '{ws_esc}' AS main_ro (READ_ONLY)")
            raw_con.execute("USE main_ro")
        sc_esc = str(scratch_db).replace("'", "''")
        raw_con.execute(f"ATTACH IF NOT EXISTS '{sc_esc}' AS scratch")

        guarded = GuardedConnection(raw_con, artifact_dir)

        mode = cfg.get("mode", "script")
        if mode == "skill_audit":
            # Import module and call run(con, artifact_dir, args)
            import importlib.util

            spec = importlib.util.spec_from_file_location("bih_skill_audit", str(script_path))
            if spec is None or spec.loader is None:
                raise RuntimeError(f"Failed to load skill audit module '{script_path}'.")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            if not hasattr(mod, "run"):
                raise RuntimeError(f"Skill audit script '{script_path}' must define `run(con, artifact_dir, args)`.")
            res = mod.run(guarded, artifact_dir, cfg.get("args") or {})
            result_file = Path(cfg["result_file"])
            result_file.write_text(json.dumps(res, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
        else:
            init_globals = {
                "con": guarded,
                "ARTIFACT_DIR": artifact_dir,
                "SOURCES_DIR": Path(cfg["sources_dir"]).resolve(),
                "ASSETS_DIR": Path(cfg["assets_dir"]).resolve(),
                "PROJECT_ID": cfg["project_id"],
                "HYPOTHESIS": cfg["hypothesis"],
            }
            runpy.run_path(str(script_path), init_globals=init_globals, run_name="__main__")
        return 0
    finally:
        raw_con.close()


if __name__ == "__main__":
    raise SystemExit(main())
