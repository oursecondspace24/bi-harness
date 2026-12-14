"""Zero-table Explore Feed cards: render Excel slices, quick charts, and A/B caliber diffs without creating DuckDB tables."""

from __future__ import annotations

import json
import uuid
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.memory.manager import ProjectMemoryManager

VALID_CARD_KINDS = {"table", "chart", "caliber_diff", "note", "image_ref"}


class ExploreManager:
    """Stores and broadcasts lightweight inline Explore cards before BI table creation."""

    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project
        self.project.explore_dir.mkdir(parents=True, exist_ok=True)

    def _load_cards(self) -> list[dict[str, Any]]:
        if not self.project.explore_cards_path.exists():
            return []
        try:
            return json.loads(self.project.explore_cards_path.read_text(encoding="utf-8")).get("cards", [])
        except Exception:
            return []

    def _save_cards(self, cards: list[dict[str, Any]]) -> None:
        self.project.explore_dir.mkdir(parents=True, exist_ok=True)
        self.project.explore_cards_path.write_text(
            json.dumps({"updated_at": utc_now_iso(), "cards": cards}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def list_cards(self) -> list[dict[str, Any]]:
        return self._load_cards()

    def render_card(
        self,
        *,
        kind: str,
        title: str,
        payload: dict[str, Any],
        subtitle: str = "",
        source_ref: str = "",
        card_id: str | None = None,
    ) -> dict[str, Any]:
        """Push or update an inline explore card directly to GUI without requiring DuckDB tables."""
        if kind not in VALID_CARD_KINDS:
            raise HarnessError(f"Unsupported explore card kind '{kind}'. Allowed: {sorted(VALID_CARD_KINDS)}")
        if not title.strip():
            raise HarnessError("Explore card title cannot be empty.")

        cards = self._load_cards()
        now = utc_now_iso()
        cid = card_id or f"exp_{uuid.uuid4().hex[:8]}"

        card = {
            "card_id": cid,
            "kind": kind,
            "title": title.strip(),
            "subtitle": subtitle.strip(),
            "source_ref": source_ref.strip(),
            "payload": payload,
            "pinned": False,
            "created_at": now,
            "updated_at": now,
        }

        replaced = False
        for i, existing in enumerate(cards):
            if existing.get("card_id") == cid:
                card["created_at"] = existing.get("created_at", now)
                card["pinned"] = existing.get("pinned", False)
                cards[i] = card
                replaced = True
                break
        if not replaced:
            cards.insert(0, card)

        self._save_cards(cards)
        emit_event(
            self.workspace,
            "explore_updated",
            {"project_id": self.project.project_id, "card_id": cid, "kind": kind},
        )
        return {"status": "ok", "action": "replaced" if replaced else "added", "card": card}

    def delete_card(self, card_id: str) -> dict[str, Any]:
        cards = self._load_cards()
        new_cards = [c for c in cards if c.get("card_id") != card_id]
        if len(new_cards) == len(cards):
            raise NotFoundError(f"Explore card '{card_id}' not found.")
        self._save_cards(new_cards)
        emit_event(
            self.workspace,
            "explore_updated",
            {"project_id": self.project.project_id, "deleted_card_id": card_id},
        )
        return {"status": "ok", "deleted": card_id}

    def pin_card_to_memory(self, card_id: str) -> dict[str, Any]:
        """Promote an Explore card (especially `caliber_diff` or `note`) into Tier-2 Project Memory."""
        cards = self._load_cards()
        card = next((c for c in cards if c.get("card_id") == card_id), None)
        if not card:
            raise NotFoundError(f"Explore card '{card_id}' not found.")

        mem = ProjectMemoryManager(self.workspace, self.project)
        payload = card.get("payload") or {}

        if card["kind"] == "caliber_diff":
            metric = str(payload.get("metric_name") or card["title"])
            calibers = payload.get("calibers") or []
            recommended = str(payload.get("recommended") or "")
            diff_parts = []
            for c in calibers:
                val = c.get("value", "—")
                delta = c.get("delta_pct")
                d_str = f" ({delta:+.2f}%)" if isinstance(delta, (int, float)) else ""
                diff_parts.append(f"{c.get('name', '口径')}={val}{d_str}")
            cal_entry = mem.upsert_caliber(
                metric=metric,
                confirmed_formula=recommended,
                candidates=calibers,
                diff_summary=" vs ".join(diff_parts),
                status="draft",
                source_ref=card.get("source_ref") or f"explore:{card_id}",
            )
            pinned_result: dict[str, Any] = {"kind": "caliber", "caliber": cal_entry}
        else:
            summary_md = payload.get("markdown") or payload.get("summary") or json.dumps(payload, ensure_ascii=False, indent=2)[:1500]
            note = mem.add_note(
                title=card["title"],
                content=str(summary_md),
                tags=[card["kind"], "explore_pinned"],
                source_ref=card.get("source_ref") or f"explore:{card_id}",
            )
            pinned_result = {"kind": "note", "note": note}

        card["pinned"] = True
        card["updated_at"] = utc_now_iso()
        self._save_cards(cards)
        emit_event(
            self.workspace,
            "explore_updated",
            {"project_id": self.project.project_id, "card_id": card_id, "pinned": True},
        )
        return {"status": "ok", "card_id": card_id, "pinned_into": pinned_result}
