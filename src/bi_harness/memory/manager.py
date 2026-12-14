"""Project-level persistent memory (`MEMORY.md`, `calibers.json`, `notes/`) & cross-project search."""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import replace
from pathlib import Path
from typing import Any

from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.storage import replace_json, replace_text
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso

CUSTOM_MARKER_START = "<!-- BIH_MANUAL_NOTES_START -->"
CUSTOM_MARKER_END = "<!-- BIH_MANUAL_NOTES_END -->"


def _slugify(text: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff_-]+", "_", text.strip()).strip("_").lower()
    return s[:56] or uuid.uuid4().hex[:8]


class ProjectMemoryManager:
    """Manages plain-text Markdown/JSON project memory with deterministic auto-sync and manual notes."""

    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        # Memory is shared across the project, not a particular board's sources.
        self.project = replace(project, document_id="") if project.document_id else project

    def _relative(self, path: Path) -> str:
        return path.relative_to(self.project.root).as_posix()

    # --- Caliber Ledger (`memory/calibers.json`) ---

    def list_calibers(self) -> list[dict[str, Any]]:
        if not self.project.calibers_path.exists():
            return []
        try:
            data = json.loads(self.project.calibers_path.read_text(encoding="utf-8"))
            return data.get("calibers", [])
        except Exception:
            return []

    def _save_calibers(self, calibers: list[dict[str, Any]]) -> None:
        self.project.memory_dir.mkdir(parents=True, exist_ok=True)
        payload = {"updated_at": utc_now_iso(), "calibers": calibers}
        replace_json(self.project.calibers_path, payload)

    def upsert_caliber(
        self,
        *,
        metric: str,
        confirmed_formula: str = "",
        candidates: list[dict[str, Any]] | None = None,
        diff_summary: str = "",
        status: str = "draft",
        source_ref: str = "",
        caliber_id: str | None = None,
    ) -> dict[str, Any]:
        if status not in ("draft", "confirmed", "deprecated"):
            raise HarnessError("Caliber status must be 'draft', 'confirmed', or 'deprecated'.")
        if not metric.strip():
            raise HarnessError("Caliber metric name cannot be empty.")

        calibers = self.list_calibers()
        now = utc_now_iso()
        target_idx = None
        for idx, c in enumerate(calibers):
            if (caliber_id and c.get("caliber_id") == caliber_id) or c.get("metric") == metric.strip():
                target_idx = idx
                break

        entry = {
            "caliber_id": caliber_id or (calibers[target_idx]["caliber_id"] if target_idx is not None else f"cal_{uuid.uuid4().hex[:8]}"),
            "metric": metric.strip(),
            "status": status,
            "confirmed_formula": confirmed_formula.strip(),
            "candidates": candidates if candidates is not None else (calibers[target_idx].get("candidates", []) if target_idx is not None else []),
            "diff_summary": diff_summary.strip(),
            "source_ref": source_ref.strip(),
            "updated_at": now,
        }
        if target_idx is not None:
            calibers[target_idx] = entry
        else:
            calibers.append(entry)

        self._save_calibers(calibers)
        self.refresh_memory_md()
        emit_event(
            self.workspace,
            "memory_updated",
            {"project_id": self.project.project_id, "kind": "caliber", "metric": entry["metric"]},
        )
        return entry

    # --- Pinned Project Notes (`memory/notes/*.md`) ---

    def list_notes(self) -> list[dict[str, Any]]:
        if not self.project.memory_notes_dir.exists():
            return []
        notes: list[dict[str, Any]] = []
        for p in sorted(self.project.memory_notes_dir.glob("*.md"), reverse=True):
            text = p.read_text(encoding="utf-8")
            first = text.splitlines()[0].lstrip("# ").strip() if text.strip() else p.stem
            notes.append(
                {
                    "note_id": p.stem,
                    "title": first,
                    "path": self._relative(p),
                    "content": text,
                }
            )
        return notes

    def add_note(
        self,
        *,
        title: str,
        content: str,
        tags: list[str] | None = None,
        source_ref: str = "",
    ) -> dict[str, Any]:
        if not title.strip() or not content.strip():
            raise HarnessError("Note title and content cannot be empty.")
        self.project.memory_notes_dir.mkdir(parents=True, exist_ok=True)
        slug = _slugify(title)
        fname = f"{slug}.md"
        target = self.project.memory_notes_dir / fname
        if target.exists():
            fname = f"{slug}_{uuid.uuid4().hex[:4]}.md"
            target = self.project.memory_notes_dir / fname

        meta_bits = [f"recorded_at: {utc_now_iso()}"]
        if source_ref:
            meta_bits.append(f"source: {source_ref}")
        if tags:
            meta_bits.append(f"tags: {', '.join(tags)}")
        md = f"# {title.strip()}\n\n> {' · '.join(meta_bits)}\n\n{content.strip()}\n"
        target.write_text(md, encoding="utf-8")

        self.refresh_memory_md()
        emit_event(
            self.workspace,
            "memory_updated",
            {"project_id": self.project.project_id, "kind": "note", "title": title.strip()},
        )
        return {"note_id": target.stem, "title": title.strip(), "path": self._relative(target), "content": md}

    # --- Project `MEMORY.md` Auto-Sync + Preserved Human/Agent Custom Section ---

    def _extract_manual_section(self) -> str:
        if not self.project.memory_md_path.exists():
            return "- *(在此补充业务背景、待核对口径问题或跨会话备忘，自动刷新会完整保留本区块)*"
        text = self.project.memory_md_path.read_text(encoding="utf-8")
        if CUSTOM_MARKER_START in text and CUSTOM_MARKER_END in text:
            body = text.split(CUSTOM_MARKER_START, 1)[1].split(CUSTOM_MARKER_END, 1)[0].strip()
            return body or "- *(暂无手动备忘)*"
        return "- *(暂无手动备忘)*"

    def refresh_memory_md(self, *, manual_notes_override: str | None = None) -> str:
        """Deterministically rebuild `memory/MEMORY.md` from live project artifacts while preserving manual notes."""
        self.project.memory_dir.mkdir(parents=True, exist_ok=True)
        manual_body = (
            manual_notes_override.strip()
            if manual_notes_override is not None
            else self._extract_manual_section()
        )

        # Load state, sources, assets, calibers, views, decisions
        state = {}
        if self.project.state_path.exists():
            try:
                state = json.loads(self.project.state_path.read_text(encoding="utf-8"))
            except Exception:
                pass
        sources = []
        if self.project.sources_manifest_path.exists():
            try:
                sources = json.loads(self.project.sources_manifest_path.read_text(encoding="utf-8")).get("sources", [])
            except Exception:
                pass
        assets = []
        if self.project.assets_manifest_path.exists():
            try:
                assets = json.loads(self.project.assets_manifest_path.read_text(encoding="utf-8")).get("assets", [])
            except Exception:
                pass
        decisions = None
        if self.project.decisions_path.exists():
            try:
                decisions = json.loads(self.project.decisions_path.read_text(encoding="utf-8"))
            except Exception:
                pass
        calibers = self.list_calibers()
        notes = self.list_notes()
        views = sorted(p.stem for p in self.project.views_dir.glob("*.sql")) if self.project.views_dir.exists() else []

        lines: list[str] = [
            f"# Project Memory — {state.get('title') or self.project.project_id}",
            "",
            f"- **Project ID**: `{self.project.project_id}`",
            f"- **Current Stage**: `{state.get('phase', 'phase_1_discovery')}`",
            f"- **Last Updated**: `{utc_now_iso()}`",
        ]
        if state.get("description"):
            lines.append(f"- **Goal / Context**: {state['description']}")

        lines.extend(["", "## 1. Raw Sources (Explore Files & Materialized Tables)"])
        if not sources:
            lines.append("- *(暂无探查源文件；可拖拽 Excel/CSV 或通过 `bih source add` 登记)*")
        else:
            for s in sources:
                sheets = ", ".join(s.get("sheets", []))
                mat_map = s.get("materialized_tables") or {}
                mat_str = (
                    " · 已建表: " + ", ".join(f"`{t}`" for t in mat_map.values())
                    if mat_map
                    else " · 探查直读态（未建表）"
                )
                sheet_str = f" (Sheets: {sheets})" if sheets else ""
                lines.append(f"- **{s['filename']}** (`{s['source_id']}`, {s['kind']}){sheet_str}{mat_str}")

        lines.extend(["", "## 2. Visual & Screenshot Assets (`assets/images/`)"])
        if not assets:
            lines.append("- *(暂无图片素材；支持粘贴旧看板截图、口径说明或样式参考图)*")
        else:
            for a in assets:
                note_snip = f" — 提取结论: {a['extracted_notes']}" if a.get("extracted_notes") else ""
                cap = f" ({a['caption']})" if a.get("caption") else ""
                lines.append(f"- **[{a.get('tag', 'other')}] {a['filename']}** (`{a['asset_id']}`){cap}{note_snip}")

        lines.extend(["", f"## 3. Caliber Ledger (`{self._relative(self.project.calibers_path)}`)"])
        if not calibers:
            lines.append("- *(暂无登记口径差异；探查阶段发现 A/B 口径差异时记入此处)*")
        else:
            for c in calibers:
                badge = "✅ 已确认" if c["status"] == "confirmed" else "🟡 待拍板"
                formula = f" | 拍板口径: `{c['confirmed_formula']}`" if c.get("confirmed_formula") else ""
                diff = f" | 差异: {c['diff_summary']}" if c.get("diff_summary") else ""
                lines.append(f"- {badge} **{c['metric']}**{formula}{diff}")

        if decisions:
            lines.extend(["", "## 4. Phase Gate Confirmed Decisions (`decisions.json`)"])
            lines.append(f"- Approved at `{decisions.get('approved_at')}` by `{decisions.get('approved_by')}`")
            for dk, dv in (decisions.get("decisions") or {}).items():
                lines.append(f"  - `{dk}` = `{dv}`")

        if views:
            lines.extend(["", "## 5. Materialized BI Views (`views/`)"])
            lines.append("- " + ", ".join(f"`{v}`" for v in views))

        lines.extend(["", f"## 6. Pinned Exploration Notes (`{self._relative(self.project.memory_notes_dir)}/`)"])
        if not notes:
            lines.append("- *(暂无钉选笔记；可在探查卡片流中一键钉选)*")
        else:
            for n in notes:
                lines.append(f"- **{n['title']}** (`{n['path']}`)")

        lines.extend(
            [
                "",
                "## 7. Working Notes & Open Questions (Manual / Agent Editable)",
                CUSTOM_MARKER_START,
                manual_body,
                CUSTOM_MARKER_END,
                "",
            ]
        )

        rendered = "\n".join(lines)
        replace_text(self.project.memory_md_path, rendered)
        return rendered

    def read_memory(self) -> dict[str, Any]:
        if self.project.layout == "legacy" and not self.project.memory_md_path.exists():
            self.refresh_memory_md()
        path = self.project.memory_md_path
        md = path.read_text(encoding="utf-8") if path.is_file() else ""
        return {
            "status": "ok",
            "project_id": self.project.project_id,
            "memory_path": self._relative(path),
            "memory_md": md,
            "manual_notes": self._extract_manual_section() if md else "",
            "calibers": self.list_calibers(),
            "notes": self.list_notes(),
        }

    def update_manual_notes(self, manual_notes: str) -> dict[str, Any]:
        md = self.refresh_memory_md(manual_notes_override=manual_notes)
        emit_event(
            self.workspace,
            "memory_updated",
            {"project_id": self.project.project_id, "kind": "manual_notes"},
        )
        return {"status": "ok", "memory_md": md, "manual_notes": self._extract_manual_section()}

    def promote_caliber_to_shared(self, caliber_id: str) -> dict[str, Any]:
        cal = next((c for c in self.list_calibers() if c["caliber_id"] == caliber_id), None)
        if not cal:
            raise NotFoundError(f"Caliber '{caliber_id}' not found in project memory.")
        body_lines = [
            f"### 指标：{cal['metric']}",
            f"- **状态**：{cal['status']}",
            f"- **确认口径**：`{cal.get('confirmed_formula') or '待定'}`",
        ]
        if cal.get("diff_summary"):
            body_lines.append(f"- **口径差异说明**：{cal['diff_summary']}")
        if cal.get("candidates"):
            body_lines.append("\n#### 候选口径对照")
            for cand in cal["candidates"]:
                body_lines.append(f"- **{cand.get('name', '口径')}**: `{cand.get('formula', '')}` (值: {cand.get('value', '—')})")
        return ContextManager(self.workspace).propose(
            proposal_type="glossary",
            title=f"指标口径_{cal['metric']}",
            content="\n".join(body_lines),
            project_id=self.project.project_id,
        )


def search_workspace_memory(
    workspace: Workspace,
    query: str,
    *,
    project_id: str | None = None,
    limit: int = 20,
) -> dict[str, Any]:
    """Keyword/token search across Tier-2 Project Memory (`MEMORY.md`, calibers, notes, explore cards) and Tier-3 `shared/`."""
    q = query.strip()
    if not q:
        raise HarnessError("Search query cannot be empty.")
    tokens = [t.lower() for t in re.split(r"[\s,，、;；]+", q) if t.strip()]

    hits: list[dict[str, Any]] = []

    def _score_and_collect(text: str, *, scope: str, source_path: str, title: str, pid: str | None = None) -> None:
        low = text.lower()
        score = sum(low.count(tok) for tok in tokens)
        if score <= 0:
            return
        # Find first matching snippet
        first_pos = min((low.find(tok) for tok in tokens if tok in low), default=0)
        start = max(0, first_pos - 60)
        snippet = text[start : start + 220].replace("\n", " ").strip()
        hits.append(
            {
                "scope": scope,
                "project_id": pid,
                "title": title,
                "path": source_path,
                "score": score,
                "snippet": snippet,
            }
        )

    # 1. Search Tier-3 `shared/`
    if not project_id and workspace.shared_dir.exists():
        for p in sorted(workspace.shared_dir.rglob("*")):
            if not p.is_file() or ".proposals" in p.parts or p.suffix not in (".md", ".sql"):
                continue
            _score_and_collect(
                p.read_text(encoding="utf-8", errors="ignore"),
                scope="shared",
                source_path=(Path("shared") / p.relative_to(workspace.shared_dir)).as_posix(),
                title=p.name,
            )

    # Resolve folder and legacy memories through the same ownership check as
    # reads and edits. Searching never creates a memory or scans arbitrary roots.
    if project_id:
        ids = {project_id}
    else:
        ids = set(workspace._folder_registry)
        if workspace.projects_dir.is_dir():
            ids.update(d.name for d in workspace.projects_dir.iterdir() if d.is_dir())
    for pid in sorted(ids):
        try:
            project = workspace.get_project(pid)
        except HarnessError:
            continue
        root = project.root
        prefix = Path("projects") / pid if root.parent == workspace.projects_dir else Path()
        targets = [
            (project.memory_md_path, "project_memory", "MEMORY.md"),
            (project.calibers_path, "caliber_ledger", "口径账本"),
            (project.explore_cards_path, "explore_cards", "探查卡片流"),
        ]
        targets.extend((note, "project_note", note.stem) for note in sorted(project.memory_notes_dir.glob("*.md")))
        for target, scope, title in targets:
            if not target.is_file():
                continue
            _score_and_collect(
                target.read_text(encoding="utf-8", errors="ignore"),
                scope=scope,
                source_path=(prefix / target.relative_to(root)).as_posix(),
                title=f"{pid} / {title}",
                pid=pid,
            )

    hits.sort(key=lambda h: -h["score"])
    return {"status": "ok", "query": q, "hit_count": len(hits), "hits": hits[:limit]}
