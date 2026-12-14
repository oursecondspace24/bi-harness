"""Two-tier data storage: Explore-stage file直读/multi-sheet preview -> BI-stage DuckDB table materialization."""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from pathlib import Path
from typing import Any

import duckdb
from openpyxl import load_workbook

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import (
    open_project_db,
    quote_ident,
    to_json_safe,
    validate_ident,
)
from bi_harness.data.ingest import _xlsx_to_temp_csv, ingest_data, profile_table
from bi_harness.memory.manager import ProjectMemoryManager

SUPPORTED_SOURCE_EXTS = {".xlsx", ".xlsm", ".csv", ".tsv", ".parquet", ".json", ".jsonl", ".ndjson"}


def _safe_name(filename: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff._-]+", "_", Path(filename).name).strip("._")
    return cleaned or "data.csv"


def _suggest_table_name(filename: str, sheet: str | None = None) -> str:
    stem = Path(filename).stem
    base = f"{stem}_{sheet}" if sheet and sheet.lower() not in ("sheet1", "sheet", stem.lower()) else stem
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", base).strip("_").lower()
    if not slug or slug[0].isdigit():
        slug = f"tbl_{slug}" if slug else "raw_table"
    if not slug.startswith("raw_"):
        slug = f"raw_{slug}"
    return slug[:60]


def _inspect_file_metadata(file_path: Path) -> dict[str, Any]:
    """Read lightweight file metadata (sheets, columns, row estimate) WITHOUT touching workspace.duckdb."""
    suffix = file_path.suffix.lower()
    if suffix in (".xlsx", ".xlsm"):
        wb = load_workbook(file_path, read_only=True, data_only=True)
        try:
            sheets = list(wb.sheetnames)
            sheet_summaries: dict[str, dict[str, Any]] = {}
            for sname in sheets:
                ws = wb[sname]
                header: list[str] = []
                row_count = 0
                for idx, row in enumerate(ws.iter_rows(values_only=True)):
                    if idx == 0:
                        header = [str(c).strip() if c is not None else f"col_{i+1}" for i, c in enumerate(row)]
                    else:
                        if any(c is not None for c in row):
                            row_count += 1
                sheet_summaries[sname] = {
                    "columns": header,
                    "column_count": len(header),
                    "row_count": row_count,
                    "suggested_table": _suggest_table_name(file_path.name, sname),
                }
            return {
                "kind": "excel",
                "sheets": sheets,
                "sheet_summaries": sheet_summaries,
                "suggested_table": _suggest_table_name(file_path.name, sheets[0] if sheets else None),
            }
        finally:
            wb.close()

    # CSV / TSV / Parquet / JSON: use ephemeral `:memory:` DuckDB so workspace.duckdb stays completely untouched!
    mem_con = duckdb.connect(":memory:")
    try:
        esc = str(file_path).replace("'", "''")
        if suffix in (".csv", ".tsv"):
            rel_sql = f"read_csv_auto('{esc}', header=true)"
            kind = "csv"
        elif suffix == ".parquet":
            rel_sql = f"read_parquet('{esc}')"
            kind = "parquet"
        else:
            rel_sql = f"read_json_auto('{esc}')"
            kind = "json"
        desc = mem_con.execute(f"DESCRIBE SELECT * FROM {rel_sql}").fetchall()
        cols = [str(r[0]) for r in desc]
        cnt = int(mem_con.execute(f"SELECT COUNT(*) FROM {rel_sql}").fetchone()[0])
        return {
            "kind": kind,
            "sheets": [],
            "columns": cols,
            "column_count": len(cols),
            "row_count": cnt,
            "suggested_table": _suggest_table_name(file_path.name),
        }
    finally:
        mem_con.close()


def _compute_quick_column_badges(columns: list[str], rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Lightweight column anomaly badges computed purely over preview slice (zero DB needed)."""
    badges: list[dict[str, Any]] = []
    for col in columns:
        nulls = 0
        negatives = 0
        zeros = 0
        ws_dirty = 0
        seen: set[str] = set()
        for r in rows:
            v = r.get(col)
            if v is None or v == "":
                nulls += 1
                continue
            s = str(v)
            if s != s.strip():
                ws_dirty += 1
            seen.add(s)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                if v < 0:
                    negatives += 1
                elif v == 0:
                    zeros += 1
        flags: list[str] = []
        if nulls > 0:
            flags.append(f"空值:{nulls}")
        if negatives > 0:
            flags.append(f"负值:{negatives}")
        if zeros > 0:
            flags.append(f"零值:{zeros}")
        if ws_dirty > 0:
            flags.append(f"空格脏值:{ws_dirty}")
        badges.append(
            {
                "column": col,
                "distinct_in_sample": len(seen),
                "null_count": nulls,
                "negative_count": negatives,
                "zero_count": zeros,
                "whitespace_dirty_count": ws_dirty,
                "flags": flags,
            }
        )
    return badges


class SourceManager:
    """Manages Explore-stage source files (copied uploads or CLI path refs) and BI-stage materialization."""

    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project

    def _load_manifest(self) -> list[dict[str, Any]]:
        if not self.project.sources_manifest_path.exists():
            return []
        try:
            return json.loads(self.project.sources_manifest_path.read_text(encoding="utf-8")).get("sources", [])
        except Exception:
            return []

    def _save_manifest(self, sources: list[dict[str, Any]]) -> None:
        self.project.sources_dir.mkdir(parents=True, exist_ok=True)
        replace_json(self.project.sources_manifest_path, {"updated_at": utc_now_iso(), "sources": sources})

    def add_uploaded_file(
        self,
        *,
        filename: str,
        data_bytes: bytes,
        description: str = "",
    ) -> dict[str, Any]:
        """Store an uploaded Excel/CSV/Parquet/JSON file in `projects/<id>/sources/` WITHOUT creating DuckDB tables."""
        safe = _safe_name(filename)
        suffix = Path(safe).suffix.lower()
        if suffix not in SUPPORTED_SOURCE_EXTS:
            raise HarnessError(
                f"Unsupported source format '{suffix}'. Supported: {sorted(SUPPORTED_SOURCE_EXTS)}"
            )
        if not data_bytes:
            raise HarnessError(f"Uploaded file '{filename}' is empty.")

        source_id = f"src_{uuid.uuid4().hex[:10]}"
        stored_name = f"{source_id}_{safe}"
        self.project.sources_dir.mkdir(parents=True, exist_ok=True)
        dest = self.project.sources_dir / stored_name
        dest.write_bytes(data_bytes)

        meta = _inspect_file_metadata(dest)
        sha = hashlib.sha256(data_bytes).hexdigest()[:16]
        entry = {
            "source_id": source_id,
            "filename": safe,
            "storage_mode": "copied",
            "rel_path": str(dest.relative_to(self.project.root)),
            "abs_path": str(dest.resolve()),
            "size_bytes": len(data_bytes),
            "sha256_prefix": sha,
            "description": description.strip(),
            "added_at": utc_now_iso(),
            "materialized_tables": {},
            **meta,
        }
        sources = self._load_manifest()
        sources.insert(0, entry)
        self._save_manifest(sources)

        if not self.project.document_id:
            ProjectMemoryManager(self.workspace, self.project).refresh_memory_md()
        emit_event(
            self.workspace,
            "source_updated",
            {"project_id": self.project.project_id, "document_id": self.project.document_id, "source_id": source_id, "filename": safe},
        )
        return entry

    def register_local_path(
        self,
        *,
        path: str,
        copy: bool = False,
        description: str = "",
    ) -> dict[str, Any]:
        """Register a local file for Explore (by path reference for large files, or optional copy)."""
        p = Path(path).expanduser()
        if self.project.document_id:
            from bi_harness.fs.manager import DirectorySandbox
            p = DirectorySandbox(self.workspace,self.project).resolve_safe_path(path)
        elif not p.is_absolute():
            p = p.resolve() if p.exists() else (self.workspace.root / p).resolve()
        if not p.exists():
            raise NotFoundError(f"Source path '{path}' not found.")
        if copy:
            return self.add_uploaded_file(filename=p.name, data_bytes=p.read_bytes(), description=description)

        suffix = p.suffix.lower()
        if suffix not in SUPPORTED_SOURCE_EXTS:
            raise HarnessError(f"Unsupported source format '{suffix}'. Supported: {sorted(SUPPORTED_SOURCE_EXTS)}")

        source_id = f"src_{uuid.uuid4().hex[:10]}"
        meta = _inspect_file_metadata(p)
        entry = {
            "source_id": source_id,
            "filename": p.name,
            "storage_mode": "reference",
            "rel_path": None,
            "abs_path": str(p.resolve()),
            "size_bytes": p.stat().st_size,
            "sha256_prefix": None,
            "description": description.strip(),
            "added_at": utc_now_iso(),
            "materialized_tables": {},
            **meta,
        }
        sources = self._load_manifest()
        sources.insert(0, entry)
        self._save_manifest(sources)

        if not self.project.document_id:
            ProjectMemoryManager(self.workspace, self.project).refresh_memory_md()
        emit_event(
            self.workspace,
            "source_updated",
            {"project_id": self.project.project_id, "document_id": self.project.document_id, "source_id": source_id, "filename": p.name},
        )
        return entry

    def list_sources(self) -> list[dict[str, Any]]:
        sources = self._load_manifest()
        if self.project.document_id and sources:
            # Derive the materialization status from the published generation rather
            # than committing a second manifest after its DB has already switched.
            local = self.project.document_dir / "local.json"
            bindings = json.loads(local.read_text("utf8")).get("files", {})
            by_id = {s["source_id"]: s for s in sources}
            for src in sources:
                src["materialized_tables"] = {}
            for table, specs in bindings.items():
                for spec in specs:
                    if source := by_id.get(spec.get("source_id")):
                        source["materialized_tables"][spec.get("sheet_name") or "__default__"] = table
        return sources

    def get_source(self, source_id: str) -> dict[str, Any]:
        for s in self._load_manifest():
            if s.get("source_id") == source_id:
                return s
        raise NotFoundError(f"Source '{source_id}' not found.")

    def _resolve_source_file(self, src: dict[str, Any]) -> Path:
        if src.get("rel_path"):
            p = self.project.root / src["rel_path"]
            if p.exists():
                return p
        p = Path(src["abs_path"])
        if not p.exists():
            raise NotFoundError(f"Source file missing on disk: {p}")
        return p

    def preview_source(
        self,
        *,
        source_id: str,
        sheet: str | None = None,
        limit: int = 80,
        offset: int = 0,
    ) -> dict[str, Any]:
        """Zero-table on-the-fly preview of any Excel sheet or CSV/Parquet/JSON source."""
        src = self.get_source(source_id)
        fpath = self._resolve_source_file(src)
        limit = max(1, min(int(limit), 500))
        offset = max(0, int(offset))

        if src["kind"] == "excel":
            wb = load_workbook(fpath, read_only=True, data_only=True)
            try:
                sheets = list(wb.sheetnames)
                active = sheet if (sheet and sheet in sheets) else sheets[0]
                ws = wb[active]
                columns: list[str] = []
                rows: list[dict[str, Any]] = []
                total_rows = 0
                for idx, raw_row in enumerate(ws.iter_rows(values_only=True)):
                    if idx == 0:
                        columns = [
                            str(c).strip() if c is not None and str(c).strip() else f"col_{i+1}"
                            for i, c in enumerate(raw_row)
                        ]
                        continue
                    if not any(c is not None for c in raw_row):
                        continue
                    if offset <= total_rows < offset + limit:
                        rec = {
                            columns[i]: to_json_safe(raw_row[i] if i < len(raw_row) else None)
                            for i in range(len(columns))
                        }
                        rows.append(rec)
                    total_rows += 1
            finally:
                wb.close()

            return {
                "status": "ok",
                "source_id": source_id,
                "filename": src["filename"],
                "kind": "excel",
                "sheets": sheets,
                "active_sheet": active,
                "columns": columns,
                "rows": rows,
                "total_rows": total_rows,
                "offset": offset,
                "limit": limit,
                "column_badges": _compute_quick_column_badges(columns, rows),
            }

        # Ephemeral `:memory:` DuckDB read for CSV/Parquet/JSON
        mem_con = duckdb.connect(":memory:")
        try:
            esc = str(fpath).replace("'", "''")
            if src["kind"] == "csv":
                rel_sql = f"read_csv_auto('{esc}', header=true)"
            elif src["kind"] == "parquet":
                rel_sql = f"read_parquet('{esc}')"
            else:
                rel_sql = f"read_json_auto('{esc}')"

            total_rows = int(mem_con.execute(f"SELECT COUNT(*) FROM {rel_sql}").fetchone()[0])
            cur = mem_con.execute(f"SELECT * FROM {rel_sql} LIMIT {limit} OFFSET {offset}")
            columns = [d[0] for d in (cur.description or [])]
            raw_rows = cur.fetchall()
            rows = [{columns[i]: to_json_safe(r[i]) for i in range(len(columns))} for r in raw_rows]
        finally:
            mem_con.close()

        return {
            "status": "ok",
            "source_id": source_id,
            "filename": src["filename"],
            "kind": src["kind"],
            "sheets": [],
            "active_sheet": None,
            "columns": columns,
            "rows": rows,
            "total_rows": total_rows,
            "offset": offset,
            "limit": limit,
            "column_badges": _compute_quick_column_badges(columns, rows),
        }

    def materialize_sources(self, specs: list[dict[str, Any]]) -> dict[str, Any]:
        """BI-stage physical table materialization into `workspace.duckdb` (`replace` or `append`)."""
        if self.project.document_id:
            from bi_harness.page import models
            return models.materialize(self.workspace, self.project, specs)
        if not specs:
            raise HarnessError("No source materialization specs provided.")

        sources = self._load_manifest()
        src_map = {s["source_id"]: s for s in sources}
        results: list[dict[str, Any]] = []

        for spec in specs:
            sid = spec.get("source_id")
            if sid not in src_map:
                raise NotFoundError(f"Source '{sid}' not found.")
            src = src_map[sid]
            fpath = self._resolve_source_file(src)
            sheet = spec.get("sheet")
            table_name = validate_ident(
                spec.get("table_name") or _suggest_table_name(src["filename"], sheet),
                "table name",
            )
            mode = str(spec.get("mode", "replace")).lower()
            if mode not in ("replace", "append"):
                raise HarnessError(f"Unsupported materialization mode '{mode}'. Use 'replace' or 'append'.")

            if mode == "replace":
                ing = ingest_data(
                    self.workspace,
                    self.project,
                    source=str(fpath),
                    table_name=table_name,
                    sheet_name=sheet,
                )
                row_count = ing["profile"]["row_count"]
                prof = ing["profile"]
            else:
                # Append mode: insert into existing table (or create if missing)
                qt = quote_ident(table_name)
                temp_csv: Path | None = None
                try:
                    with open_project_db(self.project, read_only=False) as con:
                        exists = bool(
                            con.execute(
                                "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='main' AND table_name = ?",
                                [table_name],
                            ).fetchone()[0]
                        )
                        if not exists:
                            con.close()
                            ing = ingest_data(
                                self.workspace,
                                self.project,
                                source=str(fpath),
                                table_name=table_name,
                                sheet_name=sheet,
                            )
                            row_count = ing["profile"]["row_count"]
                            prof = ing["profile"]
                        else:
                            suffix = fpath.suffix.lower()
                            if suffix in (".xlsx", ".xlsm"):
                                temp_csv = _xlsx_to_temp_csv(fpath, sheet_name=sheet)
                                esc = str(temp_csv).replace("'", "''")
                                read_expr = f"read_csv_auto('{esc}', header=true)"
                            elif suffix in (".csv", ".tsv"):
                                esc = str(fpath).replace("'", "''")
                                read_expr = f"read_csv_auto('{esc}', header=true)"
                            elif suffix == ".parquet":
                                esc = str(fpath).replace("'", "''")
                                read_expr = f"read_parquet('{esc}')"
                            else:
                                esc = str(fpath).replace("'", "''")
                                read_expr = f"read_json_auto('{esc}')"
                            con.execute(f"INSERT INTO {qt} BY NAME SELECT * FROM {read_expr}")
                            prof = profile_table(con, table_name)
                            row_count = prof["row_count"]
                finally:
                    if temp_csv and temp_csv.exists():
                        temp_csv.unlink(missing_ok=True)

            sheet_key = sheet or "__default__"
            src.setdefault("materialized_tables", {})[sheet_key] = table_name
            src["last_materialized_at"] = utc_now_iso()
            results.append(
                {
                    "source_id": sid,
                    "filename": src["filename"],
                    "sheet": sheet,
                    "table_name": table_name,
                    "mode": mode,
                    "row_count": row_count,
                    "noise_count": len(prof.get("noise_findings", [])),
                }
            )

        self._save_manifest(sources)
        ProjectMemoryManager(self.workspace, self.project).refresh_memory_md()
        emit_event(
            self.workspace,
            "sources_materialized",
            {"project_id": self.project.project_id, "tables": [r["table_name"] for r in results]},
        )
        return {"status": "ok", "materialized": results}
