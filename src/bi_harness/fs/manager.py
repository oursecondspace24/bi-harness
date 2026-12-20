"""Analyst Directory Sandbox: safe file operations, zero-copy CSV/Excel/Parquet preview, SQL & Python runners."""

from __future__ import annotations

import difflib
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import deque
from decimal import Decimal
from pathlib import Path
from typing import Any

import duckdb
import sqlglot
from sqlglot import exp

from bi_harness.assets.manager import AssetManager
from bi_harness.core.env import sanitized_subprocess_env
from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.storage import RevisionConflict, fingerprint, replace_text
from bi_harness.core.workspace import (
    ProjectPaths,
    Workspace,
    ensure_project_runtime_initialized,
    utc_now_iso,
)
from bi_harness.data.external import SQLITE, inspect_sqlite
from bi_harness.data.duckdb_conn import load_all_macros, open_project_db, quote_ident
from bi_harness.page.changes import database

IGNORED_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".DS_Store"}
DATA_EXTS = {".csv", ".tsv", ".parquet", ".xlsx", ".xls", ".jsonl", ".ndjson"}
SQL_EXTS = {".sql"}
PY_EXTS = {".py"}
MD_EXTS = {".md", ".markdown", ".txt"}
JSON_EXTS = {".json", ".yaml", ".yml", ".toml"}
IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}
DB_EXTS = {".duckdb", ".db", ".sqlite", ".sqlite3"}
HTML_EXTS = {".html", ".htm"}


def classify_file(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in DATA_EXTS:
        return "data"
    if ext in SQL_EXTS:
        return "sql"
    if ext in PY_EXTS:
        return "python"
    if ext in MD_EXTS:
        return "markdown"
    if ext in JSON_EXTS:
        return "json"
    if ext in IMG_EXTS:
        return "image"
    if ext in DB_EXTS:
        return "db"
    if ext in HTML_EXTS:
        return "html"
    return "other"


def _json_safe(val: Any) -> Any:
    if isinstance(val, (float, Decimal)):
        number = float(val)
        return number if math.isfinite(number) else None
    if val is None or isinstance(val, (bool, int, str)):
        return val
    if isinstance(val, (tuple, list)):
        return [_json_safe(v) for v in val]
    if isinstance(val, dict):
        return {str(k): _json_safe(v) for k, v in val.items()}
    if hasattr(val, "isoformat"):
        try:
            return val.isoformat()
        except Exception:
            pass
    return str(val)


class DirectorySandbox:
    """Strictly directory-scoped (multi-root) file, data preview, and code execution engine."""

    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project
        self.root = project.root.resolve()
        # Map unique aliases for extra mounted roots (Claude Code --add-dir style)
        self.extra_map: dict[str, Path] = {}
        used = {self.root.name}
        for idx, er in enumerate(project.extra_roots, 1):
            try:
                rp = er.expanduser().resolve()
            except Exception:
                continue
            if not rp.exists() or not rp.is_dir() or rp == self.root:
                continue
            alias = rp.name if rp.name not in used else f"{rp.name}_{idx}"
            used.add(alias)
            self.extra_map[alias] = rp

    def resolve_safe_path(self, rel_path: str, *, allow_root: bool = False) -> Path:
        raw = str(rel_path or "").strip()
        if not raw or raw in (".", "./"):
            if allow_root:
                return self.root
            raise HarnessError("Path cannot be empty.")

        from bi_harness.agent.sessions import current_permission

        if current_permission.get() == "full" and not raw.startswith("@"):
            return (self.root / Path(raw).expanduser()).resolve()
        # Multi-root prefix: `@<alias>/<subpath>`
        if raw.startswith("@"):
            body = raw[1:]
            alias, _, sub = body.partition("/")
            base = self.extra_map.get(alias)
            if base is None:
                raise HarnessError(f"Unknown mounted directory alias '@{alias}'.")
            if not sub:
                if allow_root:
                    return base
                raise HarnessError("Path inside mounted directory cannot be empty.")
            cand = (base / sub).resolve()
            try:
                cand.relative_to(base)
            except ValueError as exc:
                raise HarnessError(f"Access denied: path '{rel_path}' escapes mounted directory '{alias}'.") from exc
            return cand

        if raw.startswith("/") or raw.startswith("~"):
            cand = Path(raw).expanduser().resolve()
            for allowed in [self.root, *self.extra_map.values()]:
                try:
                    cand.relative_to(allowed)
                    return cand
                except ValueError:
                    continue
            raise HarnessError(f"Access denied: path '{rel_path}' escapes mounted directories.")

        cand = (self.root / raw).resolve()
        try:
            cand.relative_to(self.root)
        except ValueError as exc:
            raise HarnessError(
                f"Access denied: path '{rel_path}' escapes opened directory '{self.root.name}'."
            ) from exc
        return cand

    def rel_posix(self, abs_path: Path) -> str:
        rp = abs_path.resolve()
        try:
            return rp.relative_to(self.root).as_posix()
        except ValueError:
            for alias, base in self.extra_map.items():
                try:
                    sub = rp.relative_to(base).as_posix()
                    return f"@{alias}/{sub}" if sub != "." else f"@{alias}"
                except ValueError:
                    continue
            return rp.name

    def file_references(self, refs: list[str] | None) -> list[str]:
        """Resolve only project-relative or @mount paths. Never read referenced content here."""
        if refs is None:
            return []
        if not isinstance(refs, list) or len(refs) > 32:
            raise HarnessError("最多可引用 32 个文件或目录")
        out = []
        for raw in refs:
            if (
                not isinstance(raw, str)
                or not raw.strip()
                or len(raw) > 2048
                or Path(raw).is_absolute()
                or raw.startswith("~")
                or "\0" in raw
                or ".." in Path(raw).parts
            ):
                raise HarnessError("请从主目录和已挂载的附加目录中选择路径")
            target = self.resolve_safe_path(raw, allow_root=True)
            if not any(target.is_relative_to(base) for base in (self.root, *self.extra_map.values())):
                raise HarnessError("引用的文件不在当前项目中")
            if not (target.is_file() or target.is_dir()):
                raise NotFoundError(f"引用的路径已失效：{raw}")
            path = self.rel_posix(target)
            if path not in out:
                out.append(path)
        return out

    def search_paths(self, query: str, limit: int = 20):
        """Bounded breadth-first name search, including mounted roots without following symlinks."""
        q = query.strip().casefold()
        pending = deque([(self.root, ""), *((base, f"@{alias}/") for alias, base in self.extra_map.items())])
        matches = []
        scanned = 0

        def consider(name, rel, kind):
            if q in rel.casefold():
                rank = 0 if name.casefold().startswith(q) else 1 if q in name.casefold() else 2
                matches.append((rank, kind != "dir", len(rel), rel, name, kind))

        for alias in self.extra_map:
            consider(alias, "@" + alias, "dir")
        while pending and scanned < 8000:
            root, prefix = pending.popleft()
            try:
                with os.scandir(root) as files:
                    for child in files:
                        scanned += 1
                        if scanned > 8000:
                            break
                        if child.name.startswith(".") or child.name in IGNORED_DIRS or child.is_symlink():
                            continue
                        rel = prefix + child.name
                        if child.is_dir(follow_symlinks=False):
                            if (
                                root == self.root
                                and self.project.layout == "legacy"
                                and child.name in ("sessions", "documents")
                            ):
                                continue
                            pending.append((Path(child.path), rel + "/"))
                            consider(child.name, rel, "dir")
                        elif child.is_file(follow_symlinks=False):
                            consider(child.name, rel, classify_file(Path(child.name)))
            except OSError:
                continue
            if not q and len(matches) >= limit:
                break
        return [{"name": name, "path": rel, "kind": kind} for _, _, _, rel, name, kind in sorted(matches)[:limit]]

    def list_tree(self, *, max_depth: int = 5, include_hidden: bool = False) -> dict[str, Any]:
        """Return nested directory tree of primary + all extra mounted directories."""
        file_count = 0

        def _walk(cur: Path, depth: int) -> list[dict[str, Any]]:
            nonlocal file_count
            if depth > max_depth:
                return []
            entries: list[dict[str, Any]] = []
            try:
                children = sorted(cur.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
            except PermissionError:
                return []
            for child in children:
                if child.is_symlink():
                    continue
                name = child.name
                if name in IGNORED_DIRS:
                    continue
                if not include_hidden and name.startswith(".") and name != ".bih":
                    continue
                if name == ".bih" and not include_hidden:
                    continue
                rel = self.rel_posix(child)
                if child.is_dir():
                    sub = _walk(child, depth + 1)
                    entries.append({"name": name, "path": rel, "kind": "dir", "children": sub})
                else:
                    file_count += 1
                    try:
                        st = child.stat()
                        size = st.st_size
                        mtime = st.st_mtime
                    except OSError:
                        size, mtime = 0, 0
                    entries.append(
                        {
                            "name": name,
                            "path": rel,
                            "kind": classify_file(child),
                            "ext": child.suffix.lower(),
                            "size": size,
                            "mtime": mtime,
                        }
                    )
            return entries

        primary_nodes = _walk(self.root, 0)
        roots_out: list[dict[str, Any]] = [
            {
                "alias": "",
                "name": self.root.name,
                "path": str(self.root),
                "is_primary": True,
                "nodes": primary_nodes,
            }
        ]
        for alias, base in self.extra_map.items():
            roots_out.append(
                {
                    "alias": alias,
                    "name": alias,
                    "path": str(base),
                    "is_primary": False,
                    "nodes": _walk(base, 0),
                }
            )
        return {
            "root": str(self.root),
            "name": self.root.name,
            "layout": self.project.layout,
            "initialized": self.project.is_initialized,
            "file_count": file_count,
            "nodes": primary_nodes,
            "roots": roots_out,
            "extra_dirs": [str(b) for b in self.extra_map.values()],
        }

    def inspect_duckdb_file(self, rel_path: str, table: str | None = None) -> dict[str, Any]:
        """Read-only schema & table summary for a .duckdb file (prevents opening binary DB in code editor)."""
        target = self.resolve_safe_path(rel_path)
        if not target.exists() or not target.is_file():
            raise NotFoundError(f"Database file not found: {rel_path}")
        if target.suffix.lower() in SQLITE:
            return {"path": self.rel_posix(target), **_json_safe(inspect_sqlite(target, table))}
        con = duckdb.connect(str(target), read_only=True, config={"enable_external_access": "false"})
        try:
            rels = con.execute(
                "SELECT table_name, table_type FROM information_schema.tables "
                "WHERE table_schema = 'main' ORDER BY table_type, table_name"
            ).fetchall()
            if table is not None:
                if not any(name == table for name, _ in rels):
                    raise NotFoundError(f"找不到表或视图：{table}")
                cur = con.execute(f"SELECT * FROM main.{quote_ident(table)} LIMIT 100")
                return {
                    "columns": [c[0] for c in cur.description],
                    "rows": [[_json_safe(value) for value in row] for row in cur.fetchall()],
                }
            items: list[dict[str, Any]] = []
            for name, kind in rels:
                q = '"' + name.replace('"', '""') + '"'
                try:
                    cnt = int(con.execute(f"SELECT COUNT(*) FROM {q}").fetchone()[0])
                except Exception:
                    cnt = None
                try:
                    cols = [{"name": c[0], "type": c[1]} for c in con.execute(f"DESCRIBE SELECT * FROM {q}").fetchall()]
                except Exception:
                    cols = []
                items.append({"name": name, "kind": kind, "row_count": cnt, "columns": cols})
            return {
                "status": "ok",
                "path": self.rel_posix(target),
                "name": target.name,
                "size": target.stat().st_size,
                "relations": items,
            }
        finally:
            con.close()

    def read_file(self, rel_path: str, *, max_bytes: int = 512_000) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        if not target.exists() or not target.is_file():
            raise NotFoundError(f"File not found: {rel_path}")
        size = target.stat().st_size
        with target.open("rb") as f:
            raw = f.read(max_bytes)
        editable = size <= max_bytes and b"\x00" not in raw and classify_file(target) not in {"image", "db", "bihx"}
        editable = editable and target.suffix.lower() != ".pdf"
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError:
            editable = False
            content = raw.decode("utf-8", errors="replace")
        return {
            "path": self.rel_posix(target),
            "name": target.name,
            "kind": classify_file(target),
            "ext": target.suffix.lower(),
            "size": size,
            "truncated": size > max_bytes,
            "editable": editable,
            "revision": fingerprint(raw) if editable else None,
            "content": content,
        }

    def preview_diff(self, rel_path: str, new_content: str) -> str:
        target = self.resolve_safe_path(rel_path)
        old_lines = (
            target.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True) if target.exists() else []
        )
        new_lines = new_content.splitlines(keepends=True)
        diff = list(
            difflib.unified_diff(
                old_lines,
                new_lines,
                fromfile=f"a/{rel_path}",
                tofile=f"b/{rel_path}",
                n=3,
            )
        )
        return "".join(diff[:200])

    def write_file(
        self, rel_path: str, content: str, *, revision: str | None = None, create: bool = False
    ) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        with database(self.project, write=True):
            if create and target.exists():
                raise RevisionConflict("同名文件已存在，请使用另一个名称。")
            if revision and (not target.is_file() or fingerprint(target.read_bytes()) != revision):
                raise RevisionConflict("文件已在磁盘上更改，请先对比版本。")
            diff = self.preview_diff(rel_path, content)
            target.parent.mkdir(parents=True, exist_ok=True)
            replace_text(target, content)
        emit_event(
            self.workspace,
            "files_changed",
            {"project_id": self.project.project_id, "path": self.rel_posix(target), "action": "write"},
        )
        return {
            "status": "ok",
            "path": self.rel_posix(target),
            "bytes": len(content.encode("utf-8")),
            "revision": fingerprint(content.encode()),
            "diff": diff,
        }

    def edit_file(self, rel_path: str, old_text: str, new_text: str, *, revision: str | None = None) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        if not target.exists() or not target.is_file():
            raise NotFoundError(f"File not found: {rel_path}")
        raw = target.read_bytes()
        if revision and fingerprint(raw) != revision:
            raise RevisionConflict("文件已被修改，请重新读取内容")
        cur = raw.decode("utf-8")
        if old_text not in cur:
            raise HarnessError(f"Target snippet not found in '{rel_path}'.")
        updated = cur.replace(old_text, new_text, 1)
        return self.write_file(rel_path, updated, revision=fingerprint(raw))

    def mkdir(self, rel_path: str) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        target.mkdir(parents=True, exist_ok=True)
        emit_event(
            self.workspace,
            "files_changed",
            {"project_id": self.project.project_id, "path": self.rel_posix(target), "action": "mkdir"},
        )
        return {"status": "ok", "path": self.rel_posix(target)}

    def delete_path(self, rel_path: str) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        if target == self.root or any(target == base for base in self.extra_map.values()):
            raise HarnessError("Cannot delete workspace or mounted root.")
        if not target.exists():
            raise NotFoundError(f"Path not found: {rel_path}")
        if target.is_dir():
            import shutil

            shutil.rmtree(target)
        else:
            target.unlink()
        emit_event(
            self.workspace,
            "files_changed",
            {"project_id": self.project.project_id, "path": rel_path, "action": "delete"},
        )
        return {"status": "ok", "deleted": rel_path}

    def _walk_safe_entries(self):
        """Yield non-symlink paths under primary root and all mounted extra roots."""
        for base in [self.root, *self.extra_map.values()]:
            if not base.is_dir():
                continue
            for folder, dirs, files in os.walk(base, followlinks=False):
                folder_p = Path(folder)
                kept_dirs: list[str] = []
                for d in sorted(dirs):
                    dp = folder_p / d
                    if d in IGNORED_DIRS or d == ".bih" or dp.is_symlink():
                        continue
                    kept_dirs.append(d)
                    yield dp
                dirs[:] = kept_dirs
                for f in sorted(files):
                    fp = folder_p / f
                    if f == ".bih" or fp.is_symlink():
                        continue
                    yield fp

    def glob_files(self, pattern: str = "*", *, limit: int = 200) -> dict[str, Any]:
        matches: list[dict[str, Any]] = []
        for p in self._walk_safe_entries():
            rel = self.rel_posix(p)
            if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(p.name, pattern):
                matches.append({"path": rel, "kind": "dir" if p.is_dir() else classify_file(p)})
                if len(matches) >= limit:
                    break
        return {"pattern": pattern, "count": len(matches), "matches": matches}

    def grep_files(self, query: str, *, glob_pattern: str = "*", max_hits: int = 80) -> dict[str, Any]:
        if not query.strip():
            raise HarnessError("grep query cannot be empty.")
        try:
            rx = re.compile(query, re.IGNORECASE)
        except re.error:
            rx = re.compile(re.escape(query), re.IGNORECASE)
        hits: list[dict[str, Any]] = []
        text_exts = SQL_EXTS | PY_EXTS | MD_EXTS | JSON_EXTS | {".csv", ".tsv"}
        for p in self._walk_safe_entries():
            if not p.is_file() or p.suffix.lower() not in text_exts:
                continue
            rel = self.rel_posix(p)
            if glob_pattern != "*" and not (
                fnmatch.fnmatch(rel, glob_pattern) or fnmatch.fnmatch(p.name, glob_pattern)
            ):
                continue
            try:
                if p.stat().st_size > 2 * 1024 * 1024:
                    continue
                lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                continue
            for idx, line in enumerate(lines, 1):
                if rx.search(line):
                    hits.append({"path": rel, "line": idx, "text": line[:220]})
                    if len(hits) >= max_hits:
                        return {"query": query, "count": len(hits), "truncated": True, "hits": hits}
        return {"query": query, "count": len(hits), "truncated": False, "hits": hits}

    # --- Zero-Copy Data File Preview (CSV / Excel / Parquet / JSON) ---

    def preview_data_file(
        self,
        rel_path: str,
        *,
        sheet: str | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        target = self.resolve_safe_path(rel_path)
        if not target.exists() or not target.is_file():
            raise NotFoundError(f"Data file not found: {rel_path}")

        ext = target.suffix.lower()
        safe_limit = max(1, min(int(limit), 500))
        sheets: list[str] = []
        active_sheet: str | None = None
        con = duckdb.connect(":memory:")
        try:
            if ext in (".xlsx", ".xls"):
                import openpyxl

                wb = openpyxl.load_workbook(target, read_only=True, data_only=True)
                sheets = list(wb.sheetnames)
                active_sheet = sheet if (sheet and sheet in sheets) else (sheets[0] if sheets else None)
                ws_obj = wb[active_sheet] if active_sheet else wb.active
                it = ws_obj.iter_rows(values_only=True)
                raw_header = next(it, None)
                columns = [
                    str(c).strip() if c is not None and str(c).strip() else f"col_{i + 1}"
                    for i, c in enumerate(raw_header or [])
                ]
                all_rows: list[tuple[Any, ...]] = []
                null_counts = [0] * len(columns)
                for row_vals in it:
                    if not any(v is not None for v in row_vals):
                        continue
                    padded = tuple(row_vals[i] if i < len(row_vals) else None for i in range(len(columns)))
                    for i, v in enumerate(padded):
                        if v is None or v == "":
                            null_counts[i] += 1
                    all_rows.append(padded)
                wb.close()
                row_count = len(all_rows)
                schema = [
                    {
                        "name": c,
                        "type": "VARCHAR",
                        "null_count": null_counts[i],
                        "null_rate": round(null_counts[i] * 100.0 / row_count, 2) if row_count else 0.0,
                    }
                    for i, c in enumerate(columns)
                ]
                rows = [{columns[i]: _json_safe(r[i]) for i in range(len(columns))} for r in all_rows[:safe_limit]]
                return {
                    "status": "ok",
                    "path": self.rel_posix(target),
                    "name": target.name,
                    "ext": ext,
                    "sheets": sheets,
                    "active_sheet": active_sheet,
                    "row_count": row_count,
                    "columns": columns,
                    "schema": schema,
                    "rows": rows,
                    "limit": safe_limit,
                }
            elif ext == ".parquet":
                esc = str(target).replace("'", "''")
                relation = f"read_parquet('{esc}')"
            elif ext in (".json", ".jsonl", ".ndjson"):
                esc = str(target).replace("'", "''")
                relation = f"read_json_auto('{esc}')"
            else:
                esc = str(target).replace("'", "''")
                relation = f"read_csv_auto('{esc}', ignore_errors=true)"

            row_count = int(con.execute(f"SELECT COUNT(*) FROM {relation}").fetchone()[0])
            desc = con.execute(f"DESCRIBE SELECT * FROM {relation}").fetchall()
            columns = [d[0] for d in desc]

            # Per-column null rate summary (lightweight single-pass)
            schema: list[dict[str, Any]] = []
            if columns and row_count > 0:
                null_exprs = ", ".join(
                    f"SUM(CASE WHEN {quote_ident(c)} IS NULL THEN 1 ELSE 0 END)" for c in columns[:60]
                )
                null_counts = con.execute(f"SELECT {null_exprs} FROM {relation}").fetchone()
                for idx, d in enumerate(desc):
                    nc = int(null_counts[idx]) if idx < len(null_counts) and null_counts[idx] is not None else 0
                    schema.append(
                        {
                            "name": d[0],
                            "type": d[1],
                            "null_count": nc,
                            "null_rate": round(nc * 100.0 / row_count, 2),
                        }
                    )
            else:
                schema = [{"name": d[0], "type": d[1], "null_count": 0, "null_rate": 0.0} for d in desc]

            cur = con.execute(f"SELECT * FROM {relation} LIMIT {safe_limit}")
            raw_rows = cur.fetchall()
            rows = [{columns[i]: _json_safe(r[i]) for i in range(len(columns))} for r in raw_rows]
            return {
                "status": "ok",
                "path": self.rel_posix(target),
                "name": target.name,
                "ext": ext,
                "sheets": sheets,
                "active_sheet": active_sheet,
                "row_count": row_count,
                "columns": columns,
                "schema": schema,
                "rows": rows,
                "limit": safe_limit,
            }
        finally:
            con.close()

    # --- File preview uses an ephemeral connection, document queries use a read-only snapshot. ---

    def _preview_sql(self, con, sql: str) -> str:
        """Translate only file arguments, preserving other strings, comments and DuckDB syntax."""
        statements = con.extract_statements(sql)
        if len(statements) != 1 or statements[0].type != duckdb.StatementType.SELECT:
            raise HarnessError("文件直查仅支持一条 SELECT 查询")
        query = sqlglot.parse_one(sql, read="duckdb")
        replacements = []
        allowed = []
        readers = {
            "read_csv",
            "read_csv_auto",
            "read_json",
            "read_json_auto",
            "read_ndjson",
            "read_ndjson_auto",
            "read_parquet",
            "parquet_scan",
        }
        for table in query.find_all(exp.Table):
            fn = table.this
            if isinstance(fn, exp.Func):
                name = fn.name if isinstance(fn, exp.Anonymous) else fn.sql_name()
                if name.lower() not in readers:
                    continue
                arg = fn.this if isinstance(fn.this, exp.Expression) else next(iter(fn.expressions), None)
                args = arg.expressions if isinstance(arg, exp.Array) else [arg]
                if any(not isinstance(a, exp.Literal) or not a.is_string for a in args):
                    raise HarnessError("请使用文件路径字符串，例如 read_csv_auto('@目录/data.csv')")
            elif (
                isinstance(fn, exp.Identifier)
                and fn.args.get("quoted")
                and Path(fn.name).suffix.lower() in DATA_EXTS | {".json"}
            ):
                args = [fn]  # DuckDB shorthand: FROM 'file.csv'
            else:
                continue
            for literal in args:
                file = self.resolve_safe_path(literal.name)
                if not file.is_file() or file.suffix.lower() not in DATA_EXTS | {".json"}:
                    raise HarnessError(f"未找到可直接查询的数据文件：{literal.name}")
                absolute = str(file)
                allowed.append(absolute)
                replacements.append((literal.meta["start"], literal.meta["end"] + 1, absolute))
        con.execute("SET allowed_paths=?", [allowed])
        con.execute("SET enable_external_access=false")
        for start, end, absolute in sorted(replacements, reverse=True):
            sql = sql[:start] + "'" + absolute.replace("'", "''") + "'" + sql[end:]
        return sql

    def run_sql(
        self,
        sql_text: str,
        *,
        limit: int = 500,
        read_only: bool = False,
        file_preview: bool = False,
    ) -> dict[str, Any]:
        sql = (sql_text or "").strip()
        if not sql:
            raise HarnessError("SQL text cannot be empty.")

        read_only = read_only or bool(self.project.document_id) or file_preview
        preview = file_preview or (read_only and not self.project.document_id and self.project.layout == "folder")
        if not read_only and not self.project.is_initialized:
            ensure_project_runtime_initialized(self.project)

        t0 = time.perf_counter()
        try:
            connection = (
                duckdb.connect(":memory:")
                if preview
                else open_project_db(self.project, read_only=read_only, attach_scratch=True)
            )
            with connection as con:
                if preview:
                    con.execute("SET file_search_path=?", [str(self.root)])
                    sql = self._preview_sql(con, sql)
                elif not self.project.document_id:
                    con.execute("SET file_search_path=?", [str(self.root)])
                    try:
                        load_all_macros(con, self.project)
                    except Exception:
                        pass
                cur = con.execute(sql)
                cols = [d[0] for d in (cur.description or [])]
                if cols:
                    limit = max(1, min(limit, 2000))
                    fetched = cur.fetchmany(limit + 1)
                    truncated = len(fetched) > limit
                    rows = [{cols[i]: _json_safe(r[i]) for i in range(len(cols))} for r in fetched[:limit]]
                else:
                    truncated = False
                    rows = []
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
            mutated = not read_only and bool(
                re.search(r"\b(CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|COPY)\b", sql, re.IGNORECASE)
            )
            if mutated:
                emit_event(
                    self.workspace,
                    "relations_changed",
                    {"project_id": self.project.project_id, "source": "sql_runner"},
                )
            return {
                "status": "ok",
                "columns": cols,
                "rows": rows,
                "row_count": len(rows),
                "truncated": truncated,
                "elapsed_ms": elapsed_ms,
                "mutated": mutated,
            }
        except Exception as exc:
            return {
                "status": "error",
                "error": str(exc),
                "elapsed_ms": round((time.perf_counter() - t0) * 1000, 1),
            }

    # --- Controlled Python Execution in Opened Folder (Captures Tables + Matplotlib PNGs!) ---

    def run_python(
        self,
        code_text: str,
        *,
        rel_path: str | None = None,
        timeout_sec: int = 60,
    ) -> dict[str, Any]:
        code = (code_text or "").strip()
        if not code and rel_path:
            target = self.resolve_safe_path(rel_path)
            if not target.exists():
                raise NotFoundError(f"Python file not found: {rel_path}")
            code = target.read_text(encoding="utf-8")
        if not code:
            raise HarnessError("Python code cannot be empty.")

        ensure_project_runtime_initialized(self.project)
        t0 = time.perf_counter()
        out_dir = Path(tempfile.mkdtemp(prefix="bih_py_out_"))
        runner_script = out_dir / "_bih_runner.py"
        user_script = out_dir / "_user_code.py"
        user_script.write_text(code, encoding="utf-8")

        wrapper = f"""
import json, os, sys, traceback
from pathlib import Path

os.environ.setdefault("MPLBACKEND", "Agg")
OUT_DIR = Path({json.dumps(str(out_dir))})
TABLES = []

def bih_show(obj, title="Result Table", max_rows=200):
    try:
        if hasattr(obj, "to_dict") and hasattr(obj, "columns"):
            cols = [str(c) for c in list(obj.columns)]
            raw_rows = obj.head(max_rows).to_dict(orient="records")
            total = int(len(obj))
        elif hasattr(obj, "fetchall") and hasattr(obj, "columns"):
            cols = [str(c) for c in list(obj.columns)]
            fetched = obj.fetchall()
            total = len(fetched)
            raw_rows = [dict(zip(cols, r)) for r in fetched[:max_rows]]
        elif isinstance(obj, list) and obj and isinstance(obj[0], dict):
            cols = [str(k) for k in obj[0].keys()]
            total = len(obj)
            raw_rows = obj[:max_rows]
        else:
            return
        safe_rows = [{{str(k): (v.isoformat() if hasattr(v, "isoformat") else (None if v != v else v)) for k, v in r.items()}} for r in raw_rows]
        TABLES.append({{"title": str(title), "columns": cols, "rows": safe_rows, "row_count": total}})
    except Exception as e:
        print(f"[bih_show warning] {{e}}", file=sys.stderr)

ns = {{"__name__": "__main__", "__file__": {json.dumps(str(self.root / (rel_path or "script.py")))}, "bih_show": bih_show, "BIH_DB_PATH": {json.dumps(str(self.project.duckdb_path))}, "BIH_ROOT": {json.dumps(str(self.root))}}}
try:
    exec(compile(Path({json.dumps(str(user_script))}).read_text(encoding="utf-8"), ns["__file__"], "exec"), ns)
    try:
        import matplotlib.pyplot as plt
        for i, num in enumerate(plt.get_fignums(), 1):
            fig = plt.figure(num)
            fig.savefig(OUT_DIR / f"chart_{{i}}.png", dpi=144, bbox_inches="tight")
        plt.close("all")
    except Exception:
        pass
    (OUT_DIR / "_meta.json").write_text(json.dumps({{"ok": True, "tables": TABLES}}, ensure_ascii=False, default=str), encoding="utf-8")
except Exception:
    tb = traceback.format_exc()
    print(tb, file=sys.stderr)
    (OUT_DIR / "_meta.json").write_text(json.dumps({{"ok": False, "error": tb, "tables": TABLES}}, ensure_ascii=False, default=str), encoding="utf-8")
    sys.exit(1)
"""
        runner_script.write_text(wrapper, encoding="utf-8")

        env = sanitized_subprocess_env(
            {
                "BIH_DB_PATH": str(self.project.duckdb_path),
                "BIH_SCRATCH_DB_PATH": str(self.project.scratch_duckdb_path),
                "BIH_PROJECT_ROOT": str(self.root),
                "BIH_EXTRA_DIRS": json.dumps({k: str(v) for k, v in self.extra_map.items()}, ensure_ascii=False),
                "MPLBACKEND": "Agg",
            }
        )

        try:
            proc = subprocess.run(
                [sys.executable, *(["--script"] if getattr(sys, "frozen", False) else []), str(runner_script)],
                cwd=str(self.root),
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                env=env,
            )
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
            meta_file = out_dir / "_meta.json"
            meta = (
                json.loads(meta_file.read_text(encoding="utf-8"))
                if meta_file.exists()
                else {"ok": proc.returncode == 0, "tables": []}
            )

            # Register any generated PNG figures as persistent project assets so UI can render them immediately
            images: list[dict[str, Any]] = []
            asset_mgr = AssetManager(self.workspace, self.project)
            for png in sorted(out_dir.glob("chart_*.png")):
                rec = asset_mgr.save_image(
                    filename=f"py_{int(time.time())}_{png.name}",
                    data_bytes=png.read_bytes(),
                    tag="py_output",
                    caption=f"Python 输出图表 ({rel_path or 'snippet'})",
                )
                images.append(
                    {
                        "asset_id": rec["asset_id"],
                        "filename": rec["filename"],
                        "url": f"/api/projects/{self.project.project_id}/assets/{rec['asset_id']}/file",
                    }
                )

            return {
                "status": "ok" if proc.returncode == 0 else "error",
                "returncode": proc.returncode,
                "stdout": proc.stdout[-12000:],
                "stderr": proc.stderr[-8000:],
                "tables": meta.get("tables") or [],
                "images": images,
                "elapsed_ms": elapsed_ms,
                "at": utc_now_iso(),
            }
        except subprocess.TimeoutExpired:
            return {
                "status": "error",
                "error": f"Python execution timed out after {timeout_sec}s.",
                "stdout": "",
                "stderr": "",
                "tables": [],
                "images": [],
                "elapsed_ms": round((time.perf_counter() - t0) * 1000, 1),
            }
        finally:
            import shutil

            shutil.rmtree(out_dir, ignore_errors=True)
