"""Project-scoped manager for Dataset Documentation (`projects/<pid>/docs/*.json`) and HTML export."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.doc.renderer import render_data_doc_html
from bi_harness.doc.schemas import DOC_ID_RE, DataDocSpec


def _validate_doc_id(doc_id: str) -> str:
    s = doc_id.strip()
    if not DOC_ID_RE.match(s):
        raise HarnessError(
            f"Invalid doc_id '{doc_id}'. Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,127}}$."
        )
    return s


class DataDocManager:
    """Manage structured dataset documentation JSON contracts and single-file HTML exports."""

    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project

    def _doc_path(self, doc_id: str) -> Path:
        safe = _validate_doc_id(doc_id)
        return self.project.docs_dir / f"{safe}.json"

    def _load_spec(self, doc_id: str) -> DataDocSpec:
        p = self._doc_path(doc_id)
        if not p.exists():
            raise NotFoundError(f"Dataset doc '{doc_id}' not found in project '{self.project.project_id}'.")
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            return DataDocSpec.model_validate(raw)
        except (json.JSONDecodeError, ValidationError) as exc:
            raise HarnessError(f"Invalid dataset doc JSON '{p.name}': {exc}") from exc

    def _append_run_log(self, action: str, details: dict[str, Any]) -> None:
        try:
            self.project.runtime_dir.mkdir(parents=True, exist_ok=True)
            entry = {"at": utc_now_iso(), "action": action, **details}
            with self.project.runs_log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
        except Exception:
            pass

    def list_docs(self) -> list[dict[str, Any]]:
        if not self.project.docs_dir.exists():
            return []
        items: list[dict[str, Any]] = []
        for p in sorted(self.project.docs_dir.glob("*.json")):
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                spec = DataDocSpec.model_validate(raw)
                total_f, biz_f, part_f = spec.field_counts()
                items.append(
                    {
                        "doc_id": spec.doc_id,
                        "table_name": spec.table_name,
                        "full_table_name": spec.full_table_name,
                        "title": spec.title,
                        "subtitle": spec.subtitle,
                        "version": spec.version,
                        "data_status": spec.data_status,
                        "total_fields": total_f,
                        "business_fields": biz_f,
                        "partition_fields": part_f,
                        "sql_tab_count": len(spec.sql_tabs),
                        "updated_at": spec.updated_at,
                        "path": str(p),
                    }
                )
            except Exception as exc:
                items.append(
                    {
                        "doc_id": p.stem,
                        "table_name": p.stem,
                        "title": p.stem,
                        "error": str(exc),
                        "path": str(p),
                    }
                )
        return items

    def inspect_doc(self, doc_id: str) -> dict[str, Any]:
        spec = self._load_spec(doc_id)
        total_f, biz_f, part_f = spec.field_counts()
        return {
            "status": "ok",
            "doc_id": spec.doc_id,
            "total_fields": total_f,
            "business_fields": biz_f,
            "partition_fields": part_f,
            "doc": spec.model_dump(mode="json"),
        }

    def upsert_doc(self, payload: dict[str, Any], *, doc_id: str | None = None) -> dict[str, Any]:
        data = dict(payload)
        if doc_id:
            data["doc_id"] = doc_id
        elif not data.get("doc_id") and data.get("table_name"):
            data["doc_id"] = data["table_name"]
        data["updated_at"] = utc_now_iso()
        try:
            spec = DataDocSpec.model_validate(data)
        except ValidationError as exc:
            raise HarnessError(f"Dataset doc schema validation failed: {exc}") from exc

        self.project.docs_dir.mkdir(parents=True, exist_ok=True)
        out = self._doc_path(spec.doc_id)
        out.write_text(json.dumps(spec.model_dump(mode="json"), ensure_ascii=False, indent=2), encoding="utf-8")
        total_f, biz_f, part_f = spec.field_counts()
        self._append_run_log("doc_upsert", {"doc_id": spec.doc_id, "total_fields": total_f})
        emit_event(
            self.workspace,
            "doc_updated",
            {"project_id": self.project.project_id, "doc_id": spec.doc_id, "table_name": spec.table_name},
        )
        return {
            "status": "ok",
            "doc_id": spec.doc_id,
            "table_name": spec.table_name,
            "total_fields": total_f,
            "business_fields": biz_f,
            "partition_fields": part_f,
            "path": str(out),
        }

    def delete_doc(self, doc_id: str) -> dict[str, Any]:
        p = self._doc_path(doc_id)
        if not p.exists():
            raise NotFoundError(f"Dataset doc '{doc_id}' not found.")
        p.unlink()
        self._append_run_log("doc_delete", {"doc_id": doc_id})
        emit_event(
            self.workspace,
            "doc_deleted",
            {"project_id": self.project.project_id, "doc_id": doc_id},
        )
        return {"status": "ok", "doc_id": doc_id, "deleted": True}

    def render_html(self, doc_id: str) -> tuple[DataDocSpec, str]:
        spec = self._load_spec(doc_id)
        return spec, render_data_doc_html(spec)

    def export_doc(self, doc_id: str, *, output_path: str | None = None) -> dict[str, Any]:
        spec, html_text = self.render_html(doc_id)
        if output_path:
            out = Path(output_path).expanduser().resolve()
        else:
            out = self.project.exports_dir / f"{spec.doc_id}.html"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(html_text, encoding="utf-8")
        size_bytes = out.stat().st_size
        total_f, biz_f, part_f = spec.field_counts()
        self._append_run_log("doc_export", {"doc_id": spec.doc_id, "output_path": str(out), "bytes": size_bytes})
        emit_event(
            self.workspace,
            "doc_exported",
            {"project_id": self.project.project_id, "doc_id": spec.doc_id, "output_path": str(out)},
        )
        return {
            "status": "ok",
            "doc_id": spec.doc_id,
            "table_name": spec.table_name,
            "title": spec.title,
            "total_fields": total_f,
            "business_fields": biz_f,
            "partition_fields": part_f,
            "output_path": str(out),
            "file_size_bytes": size_bytes,
            "file_size_kb": round(size_bytes / 1024, 1),
        }

    def export_all_docs(self, *, output_dir: str | None = None) -> dict[str, Any]:
        docs = self.list_docs()
        if not docs:
            return {"status": "ok", "exported": [], "count": 0}
        out_root = Path(output_dir).expanduser().resolve() if output_dir else self.project.exports_dir
        out_root.mkdir(parents=True, exist_ok=True)
        results: list[dict[str, Any]] = []
        for item in docs:
            if item.get("error"):
                raise HarnessError(f"Cannot export broken doc '{item['doc_id']}': {item['error']}")
            doc_id = item["doc_id"]
            results.append(self.export_doc(doc_id, output_path=str(out_root / f"{doc_id}.html")))
        return {
            "status": "ok",
            "output_dir": str(out_root),
            "count": len(results),
            "exported": results,
        }
