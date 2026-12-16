"""Shared knowledge index reading, proposal drafting, human approval, and INDEX.md regeneration."""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.workspace import Workspace, utc_now_iso

VALID_PROPOSAL_TYPES = {
    "glossary": "glossary",
    "entity": "entities",
    "relation": "relations",
    "macro": "macros",
    "trap": "traps",
    "finding": "findings",
}


_PROPOSAL_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


def _validate_proposal_id(proposal_id: str) -> str:
    pid = str(proposal_id or "").strip()
    if not _PROPOSAL_ID_RE.fullmatch(pid):
        raise HarnessError(f"Invalid proposal_id '{proposal_id}'.")
    return pid


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff_-]+", "_", text.strip()).strip("_").lower()
    return slug[:60] or uuid.uuid4().hex[:8]


class ContextManager:
    """Enforces read-only `shared/` governance: agents propose, humans approve to merge."""

    def __init__(self, workspace: Workspace) -> None:
        self.workspace = workspace
        self.shared_dir = workspace.shared_dir
        self.proposals_dir = self.shared_dir / ".proposals"

    def read_index(self) -> dict[str, Any]:
        idx_path = self.shared_dir / "INDEX.md"
        content = idx_path.read_text(encoding="utf-8") if idx_path.exists() else ""
        return {
            "status": "ok",
            "path": str(idx_path),
            "content": content,
            "pending_proposals": len(self.list_proposals(status="pending")),
        }

    def propose(
        self,
        *,
        proposal_type: str,
        title: str | None = None,
        content: str | None = None,
        draft_file: str | None = None,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        if proposal_type not in VALID_PROPOSAL_TYPES:
            raise HarnessError(
                f"Invalid proposal type '{proposal_type}'. Must be one of {sorted(VALID_PROPOSAL_TYPES)}."
            )

        if draft_file:
            fp = Path(draft_file).expanduser()
            if not fp.is_absolute():
                fp = fp.resolve() if fp.exists() else (self.workspace.root / fp).resolve()
            if not fp.exists():
                raise NotFoundError(f"Draft file '{draft_file}' not found.")
            body = fp.read_text(encoding="utf-8")
            inferred_title = title or fp.stem
        elif content is not None:
            body = content
            inferred_title = title or f"{proposal_type}_{uuid.uuid4().hex[:6]}"
        else:
            raise HarnessError("Either draft_file or content must be provided.")

        if not body.strip():
            raise HarnessError("Proposal content cannot be empty.")

        self.proposals_dir.mkdir(parents=True, exist_ok=True)
        pid = f"prop_{uuid.uuid4().hex[:10]}"
        proposal = {
            "proposal_id": pid,
            "type": proposal_type,
            "title": inferred_title,
            "project_id": project_id,
            "status": "pending",
            "created_at": utc_now_iso(),
            "resolved_at": None,
            "content": body,
        }
        (self.proposals_dir / f"{pid}.json").write_text(
            json.dumps(proposal, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        emit_event(
            self.workspace,
            "proposal_created",
            {"proposal_id": pid, "type": proposal_type, "title": inferred_title, "project_id": project_id},
        )
        return {
            "status": "pending_approval",
            "proposal": proposal,
            "message": "草案已提交至审批队列（未直接改动 shared/），请在 GUI 审批卡片或执行 `bih context approve` 合入。",
        }

    def list_proposals(self, *, status: str | None = None) -> list[dict[str, Any]]:
        if not self.proposals_dir.exists():
            return []
        items: list[dict[str, Any]] = []
        for p in sorted(self.proposals_dir.glob("*.json"), reverse=True):
            try:
                doc = json.loads(p.read_text(encoding="utf-8"))
                if status and doc.get("status") != status:
                    continue
                items.append(doc)
            except Exception:
                continue
        return items

    def approve_proposal(self, proposal_id: str, *, reviewer: str = "analyst") -> dict[str, Any]:
        proposal_id = _validate_proposal_id(proposal_id)
        pfile = self.proposals_dir / f"{proposal_id}.json"
        if not pfile.exists():
            raise NotFoundError(f"Proposal '{proposal_id}' not found.")
        prop = json.loads(pfile.read_text(encoding="utf-8"))
        if prop.get("status") != "pending":
            raise HarnessError(f"Proposal '{proposal_id}' is already '{prop.get('status')}'.")

        ptype = prop["type"]
        target_path: Path
        if ptype == "macro":
            target_path = self.shared_dir / "macros.sql"
            existing = target_path.read_text(encoding="utf-8") if target_path.exists() else ""
            block = f"\n\n-- Approved proposal {proposal_id}: {prop['title']} ({utc_now_iso()})\n{prop['content'].strip()}\n"
            target_path.write_text(existing.rstrip() + block, encoding="utf-8")
        else:
            subdir = self.shared_dir / VALID_PROPOSAL_TYPES[ptype]
            subdir.mkdir(parents=True, exist_ok=True)
            slug = _slugify(prop["title"])
            target_path = subdir / f"{slug}.md"
            header = f"# {prop['title']}\n\n> Proposal: `{proposal_id}` · Approved by `{reviewer}` at `{utc_now_iso()}`\n\n"
            body = prop["content"].strip()
            if body.startswith("# "):
                target_path.write_text(body + f"\n\n---\n_Approved proposal `{proposal_id}`_\n", encoding="utf-8")
            else:
                target_path.write_text(header + body + "\n", encoding="utf-8")

        prop["status"] = "approved"
        prop["resolved_at"] = utc_now_iso()
        prop["reviewer"] = reviewer
        prop["merged_path"] = str(target_path.relative_to(self.workspace.root))
        pfile.write_text(json.dumps(prop, ensure_ascii=False, indent=2), encoding="utf-8")

        self.rebuild_index()
        emit_event(
            self.workspace,
            "proposal_resolved",
            {"proposal_id": proposal_id, "status": "approved", "merged_path": prop["merged_path"]},
        )
        return {"status": "approved", "proposal": prop}

    def reject_proposal(self, proposal_id: str, *, reason: str = "") -> dict[str, Any]:
        proposal_id = _validate_proposal_id(proposal_id)
        pfile = self.proposals_dir / f"{proposal_id}.json"
        if not pfile.exists():
            raise NotFoundError(f"Proposal '{proposal_id}' not found.")
        prop = json.loads(pfile.read_text(encoding="utf-8"))
        prop["status"] = "rejected"
        prop["resolved_at"] = utc_now_iso()
        prop["reject_reason"] = reason
        pfile.write_text(json.dumps(prop, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(self.workspace, "proposal_resolved", {"proposal_id": proposal_id, "status": "rejected"})
        return {"status": "rejected", "proposal": prop}

    def rebuild_index(self) -> Path:
        """Regenerate `shared/INDEX.md` deterministically from `shared/macros.sql` and approved markdown docs."""
        lines: list[str] = [
            "# BI Harness Studio — Shared Knowledge Index (`shared/INDEX.md`)",
            "",
            "> 此文件为只读全局知识索引，仅能通过 `context propose` 提交草案并经人工审批合入后自动更新。",
            "",
            "## 1. Common SQL Macros (`shared/macros.sql`)",
        ]
        macros_file = self.shared_dir / "macros.sql"
        if macros_file.exists():
            macro_sql = macros_file.read_text(encoding="utf-8")
            found_macros = re.findall(r"CREATE\s+OR\s+REPLACE\s+MACRO\s+([a-zA-Z0-9_]+\([^)]*\))", macro_sql, re.IGNORECASE)
            if found_macros:
                for m in found_macros:
                    lines.append(f"- `{m}`")
            else:
                lines.append("- *(暂无宏定义)*")
        else:
            lines.append("- *(暂无 macros.sql)*")

        sections = [
            ("2. Glossary (`shared/glossary/`)", "glossary"),
            ("3. Entities (`shared/entities/`)", "entities"),
            ("4. Relations (`shared/relations/`)", "relations"),
            ("5. Known Data Traps (`shared/traps/`)", "traps"),
            ("6. Verified Findings (`shared/findings/`)", "findings"),
        ]
        for heading, folder in sections:
            lines.append("")
            lines.append(f"## {heading}")
            d = self.shared_dir / folder
            md_files = sorted(d.glob("*.md")) if d.exists() else []
            if not md_files:
                lines.append("- *(暂无审批合入条目)*")
            else:
                for mf in md_files:
                    first_line = mf.read_text(encoding="utf-8").splitlines()[0].lstrip("# ").strip() if mf.stat().st_size else mf.stem
                    lines.append(f"- **{first_line}** (`shared/{folder}/{mf.name}`)")

        idx_path = self.shared_dir / "INDEX.md"
        idx_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return idx_path
