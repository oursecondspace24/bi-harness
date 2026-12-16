"""Declarative page management (`page inspect`, `page init`, `widget upsert/patch`, `insight set`)."""

from __future__ import annotations

import copy
import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.macros import resolve_project_data_date
from bi_harness.core.state import StateManager
from bi_harness.core.storage import fingerprint, replace_json
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import get_relation_schema, open_project_db
from bi_harness.page.changes import (
    active_turn,
    data_key,
    log_page,
    serialized,
    validate_candidate,
)
from bi_harness.page.schemas import (
    BUILTIN_TEMPLATES,
    BUILTIN_THEMES,
    GlobalFilterSpec,
    validate_widget_spec,
)
from bi_harness.page.sections import HERO_TEXT_FIELDS, adapt_section_cards, ensure_section_cards
from bi_harness.page.tree import subtree_ids, validate_tree
from bi_harness.query.compiler import execute_widget_query


@lru_cache(maxsize=24)
def _indexed(path, stamp):
    page = json.loads(path.read_text(encoding="utf8"))
    page = adapt_section_cards(page)
    return page, {w["id"]: i for i, w in enumerate(page.get("widgets", []))}


def deep_merge_patch(target: Any, patch: Any) -> Any:
    """RFC 7396 JSON Merge Patch."""
    if not isinstance(patch, dict):
        return copy.deepcopy(patch)
    result = copy.deepcopy(target) if isinstance(target, dict) else {}
    for k, v in patch.items():
        if v is None:
            result.pop(k, None)
        elif isinstance(v, dict) and isinstance(result.get(k), dict):
            result[k] = deep_merge_patch(result[k], v)
        else:
            result[k] = copy.deepcopy(v)
    return result


class PageManager:
    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project
        self.state_mgr = StateManager(project)
        self.validated_result: dict[str, Any] | None = None

    def indexed(self):
        path = self.project.page_path
        if not path.is_file():
            raise NotFoundError("看板不存在")
        stat = path.stat()
        return _indexed(path, (stat.st_ino, stat.st_size, stat.st_mtime_ns))

    def find_widget(self, wid):
        page, positions = self.indexed()
        i = positions.get(wid)
        return copy.deepcopy(page["widgets"][i]) if i is not None else None

    def _load_page_or_none(self) -> dict[str, Any] | None:
        """Load the non-mutating, API-facing page representation."""
        return adapt_section_cards(self._read_raw_page_or_none())

    def _read_raw_page_or_none(self) -> dict[str, Any] | None:
        if not self.project.page_path.exists():
            return None
        return json.loads(self.project.page_path.read_text(encoding="utf-8"))

    def _load_page(self) -> dict[str, Any]:
        page = self._load_page_or_none()
        if page is None:
            raise NotFoundError(
                f"Project '{self.project.project_id}' has no initialized page. Run `bih page init` first."
            )
        return page

    def _save_page(self, page: dict[str, Any], *, moved: str | None = None) -> dict[str, Any]:
        page = adapt_section_cards(page)
        validate_tree(page)
        page["updated_at"] = utc_now_iso()
        previous = adapt_section_cards(self._read_raw_page_or_none())
        self.last_group = log_page(self.project, previous, page, moved=moved)
        replace_json(self.project.page_path, page)
        return page

    @serialized
    def init_page(
        self,
        *,
        template: str,
        theme: str,
        title: str | None = None,
        subtitle: str | None = None,
        org_badge: str = "BI HARNESS · STUDIO",
        data_date: str | None = None,
        data_range: str | None = None,
        caliber_note: str | None = None,
        global_filters: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        self.state_mgr.enforce_patch_scope_for_page_init()
        from bi_harness.page.catalog import CatalogManager

        cat = CatalogManager(self.workspace, self.project)
        tpl_meta = cat.get_template(template)
        if tpl_meta is None:
            raise HarnessError(f"Unknown template '{template}'. Available built-in: {sorted(BUILTIN_TEMPLATES)}")
        if cat.get_theme(theme) is None:
            raise HarnessError(f"Unknown theme '{theme}'. Available built-in: {sorted(BUILTIN_THEMES)}")

        self.state_mgr.enforce_template_allowed(template, template_phase=tpl_meta.get("phase"))

        raw_filters = global_filters if global_filters is not None else (tpl_meta.get("global_filters") or [])
        validated_filters = [GlobalFilterSpec.model_validate(f).model_dump(mode="json") for f in raw_filters]

        st = self.state_mgr.load_state()
        existing = self._load_page_or_none()
        preserved_insights = existing.get("insights", {}) if existing else {}
        for slot in tpl_meta.get("default_slots", []):
            preserved_insights.setdefault(slot, "")

        page = {
            "version": 1,
            "project_id": self.project.project_id,
            "template": template,
            "theme": theme,
            "title": title or st.get("title") or self.project.project_id,
            "subtitle": subtitle if subtitle is not None else st.get("description") or tpl_meta.get("description", ""),
            "org_badge": org_badge,
            "data_date": data_date,
            "data_range": data_range,
            "caliber_note": caliber_note,
            "global_filters": validated_filters,
            "section_meta": tpl_meta.get("section_meta") or {},
            "widgets": list(tpl_meta.get("widgets") or []),
            "insights": preserved_insights,
            "created_at": utc_now_iso(),
            "updated_at": utc_now_iso(),
        }
        page = self._save_page(page)
        if data_date and not self.project.document_id:
            st["data_date"] = data_date
            self.state_mgr.save_state(st)
        emit_event(
            self.workspace,
            "page_initialized",
            {"project_id": self.project.project_id, "template": template, "theme": theme},
        )
        return {"status": "ok", "page": page}

    def inspect_page(self) -> dict[str, Any]:
        page = self._load_page_or_none()
        state = self.state_mgr.load_state()
        lock = self.state_mgr.get_patch_lock()
        if page is None:
            return {
                "status": "uninitialized",
                "project_id": self.project.project_id,
                "phase": state.get("phase"),
                "patch_lock": lock,
                "page": None,
            }
        return {
            "status": "ok",
            "project_id": self.project.project_id,
            "phase": state.get("phase"),
            "template": page.get("template"),
            "theme": page.get("theme"),
            "title": page.get("title"),
            "global_filters": page.get("global_filters", []),
            "widgets": [
                {
                    "id": w["id"],
                    "parent_id": w.get("parent_id"),
                    "type": w["type"],
                    "title": w.get("title"),
                    **({"hero_card": True} if w.get("hero_card") else {}),
                    **({"section_card": True} if w.get("section_card") else {}),
                    "section": w.get("section", "00"),
                    "span": w.get("span", 12),
                    "bound_view": (w.get("query") or {}).get("view"),
                }
                for w in page.get("widgets", [])
            ],
            "insight_slots": list((page.get("insights") or {}).keys()),
            "patch_lock": lock,
            "page": page,
        }

    @serialized
    def set_theme(self, theme: str) -> dict[str, Any]:
        self.state_mgr.enforce_patch_scope_for_page_init()
        from bi_harness.page.catalog import CatalogManager

        if CatalogManager(self.workspace, self.project).get_theme(theme) is None:
            raise HarnessError(f"Unknown theme '{theme}'. Available built-in: {sorted(BUILTIN_THEMES)}")
        page = self._load_page()
        page["theme"] = theme
        self._save_page(page)
        emit_event(self.workspace, "page_updated", {"project_id": self.project.project_id, "theme": theme})
        return {"status": "ok", "theme": theme}

    @serialized
    def set_global_filters(self, filters: list[dict[str, Any]]) -> dict[str, Any]:
        self.state_mgr.enforce_patch_scope_for_page_init()
        page = self._load_page()
        page["global_filters"] = [GlobalFilterSpec.model_validate(f).model_dump(mode="json") for f in filters]
        self._save_page(page)
        emit_event(self.workspace, "page_updated", {"project_id": self.project.project_id})
        return {"status": "ok", "global_filters": page["global_filters"]}

    @serialized
    def set_meta(
        self,
        *,
        title: str | None = None,
        subtitle: str | None = None,
        org_badge: str | None = None,
        data_date: str | None = None,
        data_range: str | None = None,
        caliber_note: str | None = None,
        section_meta: dict[str, Any] | None = None,
        nav_groups: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Update page-level metadata (syncing `data_date` to state.json as single truth)."""
        self.state_mgr.enforce_patch_scope_for_page_init()
        page = self._load_page()
        updated_fields: list[str] = []
        for key, val in (
            ("title", title),
            ("subtitle", subtitle),
            ("org_badge", org_badge),
            ("data_date", data_date),
            ("data_range", data_range),
            ("caliber_note", caliber_note),
        ):
            if val is not None:
                page[key] = val
                updated_fields.append(key)
        if section_meta is not None:
            if not isinstance(section_meta, dict):
                raise HarnessError("section_meta must be a JSON object keyed by section code.")
            page["section_meta"] = section_meta
            updated_fields.append("section_meta")
        if nav_groups is not None:
            if not isinstance(nav_groups, list):
                raise HarnessError("nav_groups must be a JSON array.")
            page["nav_groups"] = nav_groups
            updated_fields.append("nav_groups")

        if self.project.document_id and data_date is not None:
            from bi_harness.page import models

            page["updated_at"] = utc_now_iso()
            models.rebuild(self.workspace, self.project, page=adapt_section_cards(page))
        else:
            self._save_page(page)
        if data_date is not None and not self.project.document_id:
            st = self.state_mgr.load_state()
            st["data_date"] = data_date
            self.state_mgr.save_state(st)

        emit_event(
            self.workspace,
            "page_updated",
            {"project_id": self.project.project_id, "updated_fields": updated_fields},
        )
        return {
            "status": "ok",
            "project_id": self.project.project_id,
            "updated_fields": updated_fields,
            "data_date": page.get("data_date"),
            "title": page.get("title"),
        }

    @serialized
    def set_section_controls(
        self,
        *,
        controls: Any,
        section: str | None = None,
    ) -> dict[str, Any]:
        """Set section-level local filter controls (either for a specific section or full section_controls map)."""
        self.state_mgr.enforce_patch_scope_for_page_init()
        page = self._load_page()
        if section is not None:
            if not isinstance(controls, list):
                raise HarnessError(f"Controls for section '{section}' must be a JSON array.")
            validated = [GlobalFilterSpec.model_validate(c).model_dump(mode="json") for c in controls]
            sec_map = dict(page.get("section_controls") or {})
            sec_map[section] = validated
            page["section_controls"] = sec_map
        else:
            if not isinstance(controls, dict):
                raise HarnessError(
                    "Without --section, controls payload must be a JSON object mapping section -> control list."
                )
            new_map: dict[str, list[dict[str, Any]]] = {}
            for sec_code, ctl_list in controls.items():
                if not isinstance(ctl_list, list):
                    raise HarnessError(f"section_controls['{sec_code}'] must be a list.")
                new_map[str(sec_code)] = [GlobalFilterSpec.model_validate(c).model_dump(mode="json") for c in ctl_list]
            page["section_controls"] = new_map

        self._save_page(page)
        emit_event(self.workspace, "page_updated", {"project_id": self.project.project_id, "section": section})
        return {"status": "ok", "section_controls": page["section_controls"]}

    @serialized
    def delete_widget(self, *, widget_id: str) -> dict[str, Any]:
        """Delete a card and its descendants in one undoable gesture."""
        from bi_harness.page.tree import restructure

        page = self._load_page()
        ids = subtree_ids(page, widget_id)
        for key in ids:
            self.state_mgr.enforce_patch_scope_for_widget(key)
        restructure(page, "delete", ids)
        self._save_page(page)
        emit_event(
            self.workspace,
            "widget_updated",
            {
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": "deleted",
            },
        )
        return {"status": "ok", "deleted": widget_id, "ids": ids, "remaining_count": len(page["widgets"])}

    @serialized
    def reorder_widgets(self, *, order: list[str], section: str | None = None) -> dict[str, Any]:
        """Reorder widgets globally or within a specific section (preserving unlisted widgets after listed ones)."""
        self.state_mgr.enforce_patch_scope_for_page_init()
        page = self._load_page()
        widgets = list(page.get("widgets", []))
        if not order:
            raise HarnessError("Widget reorder requires a non-empty list of widget IDs.")

        if len(set(order)) != len(order):
            raise HarnessError("组件顺序出现重复 ID")
        by_id = {w["id"]: w for w in widgets}
        missing = [wid for wid in order if wid not in by_id]
        if missing:
            raise NotFoundError(f"Cannot reorder unknown widget ID(s): {missing}.")
        if any(by_id[wid].get("hero_card") for wid in order):
            raise HarnessError("页首卡片固定在看板顶部，不能排序")

        if section is not None:
            section_card = next(
                (
                    w
                    for w in widgets
                    if w.get("section_card") is True
                    and not w.get("parent_id")
                    and str(w.get("section", "00")) == str(section)
                ),
                None,
            )
            sec_indices = [
                i
                for i, w in enumerate(widgets)
                if (
                    w.get("parent_id") == section_card["id"]
                    if section_card
                    else str(w.get("section", "00")) == str(section)
                )
            ]
            sec_widgets = [widgets[i] for i in sec_indices]
            sec_ids = {w["id"] for w in sec_widgets}
            wrong_sec = [wid for wid in order if wid not in sec_ids]
            if wrong_sec:
                raise HarnessError(f"Widget(s) {wrong_sec} do not belong to section '{section}'.")
            ordered_sec = [by_id[wid] for wid in order] + [w for w in sec_widgets if w["id"] not in set(order)]
            for idx, w in zip(sec_indices, ordered_sec):
                widgets[idx] = w
        else:
            seen = set(order)
            widgets = [by_id[wid] for wid in order] + [w for w in widgets if w["id"] not in seen]

        page["widgets"] = widgets
        self._save_page(page)
        emit_event(self.workspace, "page_updated", {"project_id": self.project.project_id, "reordered": True})
        return {
            "status": "ok",
            "section": section,
            "widget_order": [
                w["id"]
                for w in widgets
                if section is None
                or (
                    w.get("parent_id") == section_card["id"]
                    if section_card
                    else str(w.get("section", "00")) == str(section)
                )
            ],
        }

    def upsert_metric_tree(
        self,
        *,
        payload: dict[str, Any],
        metric_id: str | None = None,
    ) -> dict[str, Any]:
        """Validate and upsert full metric_tree.json or an individual metric entry by ID."""
        if not isinstance(payload, dict):
            raise HarnessError("Metric tree payload must be a JSON object.")
        mt_path = self.project.metric_tree_path
        page = self._load_page_or_none() or {}
        eff_date = resolve_project_data_date(self.project, page)

        if metric_id is not None:
            if mt_path.exists():
                mt = json.loads(mt_path.read_text(encoding="utf-8"))
            else:
                mt = {
                    "meta": {
                        "title": f"{page.get('title', self.project.project_id)} · 指标口径树",
                        "data_date": eff_date,
                        "total": 0,
                        "mappings": 0,
                        "non_additive": 0,
                        "clarify": 0,
                    },
                    "sections": [],
                    "groups": [],
                    "metrics": {},
                }
            entry = dict(payload)
            entry["id"] = metric_id
            if not entry.get("name"):
                raise HarnessError(f"Metric '{metric_id}' must include a non-empty 'name'.")
            mt.setdefault("metrics", {})[metric_id] = entry
        else:
            for req in ("meta", "metrics"):
                if req not in payload or not isinstance(payload[req], dict):
                    raise HarnessError(f"Full metric_tree.json must contain object field '{req}'.")
            mt = copy.deepcopy(payload)
            mt.setdefault("sections", [])
            mt.setdefault("groups", [])
            mt["meta"].setdefault("data_date", eff_date)

        # Recompute metric summary counts cleanly
        metrics_dict = mt.get("metrics") or {}
        mt["meta"]["total"] = len(metrics_dict)
        mt["meta"]["non_additive"] = sum(
            1 for m in metrics_dict.values() if isinstance(m, dict) and m.get("nonAdditive")
        )
        mt["meta"]["clarify"] = sum(1 for m in metrics_dict.values() if isinstance(m, dict) and m.get("clarify"))
        mt["meta"].setdefault(
            "mappings", sum(1 for m in metrics_dict.values() if isinstance(m, dict) and m.get("legacy"))
        )

        mt_path.write_text(json.dumps(mt, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(
            self.workspace,
            "metric_tree_updated",
            {"project_id": self.project.project_id, "metric_id": metric_id, "total": mt["meta"]["total"]},
        )
        return {
            "status": "ok",
            "path": str(mt_path),
            "metric_id": metric_id,
            "total_metrics": mt["meta"]["total"],
            "non_additive": mt["meta"]["non_additive"],
        }

    def _check_widget(self, previous, validated, filters):
        self.validated_result = None
        if validated.get("hero_card") and not (previous or {}).get("hero_card"):
            raise HarnessError("页首卡片由看板自动提供，不能新增")
        if previous and previous.get("parent_id") != validated.get("parent_id"):
            raise HarnessError("请通过卡片移动操作修改所属容器")
        lock = self.state_mgr.get_patch_lock()
        if lock and lock.get("turn_id"):
            if not previous or any(
                previous.get(k) != validated.get(k) for k in ("section", "section_title", "fold_group", "controls")
            ):
                raise HarnessError("涉及分区或共享控件，请先通过 /grill-me 另行确认")
            filters = lock["active_global_filters"]
        if filters is not None or active_turn.get():
            self.validated_result = validate_candidate(self, previous, validated, filters)
        elif data_key(previous) != data_key(validated) and validated.get("query"):
            with open_project_db(self.project, read_only=True, attach_scratch=True) as con:
                try:
                    get_relation_schema(con, validated["query"]["view"])
                except Exception as exc:
                    raise HarnessError(f"无效数据源：{exc}") from exc

    @serialized
    def insert_widgets(self, specs: list[dict[str, Any]], *, title: str | None = None) -> list[str]:
        """One module insertion is one gesture. Validate every component before publishing."""
        self.state_mgr.enforce_patch_scope_for_page_init()
        page = self._load_page()
        widgets = [validate_widget_spec(w) for w in specs]
        for w in widgets:
            self._check_widget(None, w, {})
        if title:
            page["title"] = title
        page["widgets"].extend(widgets)
        page = ensure_section_cards(page, [w["id"] for w in widgets])
        self._save_page(page)
        return [w["id"] for w in widgets]

    @serialized
    def upsert_widget(
        self,
        *,
        widget_id: str,
        spec: dict[str, Any] | None = None,
        spec_file: str | None = None,
        active_filters: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.state_mgr.enforce_patch_scope_for_widget(widget_id)
        page = self._load_page()

        if spec_file:
            fp = Path(spec_file).expanduser()
            if not fp.is_absolute():
                fp = fp.resolve() if fp.exists() else (self.workspace.root / fp).resolve()
            if not fp.exists():
                raise NotFoundError(f"Widget spec file '{spec_file}' not found.")
            raw = json.loads(fp.read_text(encoding="utf-8"))
        elif spec is not None:
            raw = copy.deepcopy(spec)
        else:
            raise HarnessError("Either spec or spec_file must be provided.")

        raw["id"] = widget_id
        widgets = page.get("widgets", [])
        previous = next((w for w in widgets if w["id"] == widget_id), None)
        if previous and previous.get("hero_card"):
            # There is only one header, including when an editor submits its
            # complete JSON. Keep its identity and validate via the patch path.
            return self.patch_widget(widget_id=widget_id, patch=raw, active_filters=active_filters)
        validated = validate_widget_spec(raw)
        if previous and "parent_id" not in raw and previous.get("parent_id"):
            validated["parent_id"] = previous["parent_id"]
        if previous and previous.get("query") == raw.get("query") and "query" in raw:
            validated["query"] = raw["query"]
        self._check_widget(previous, validated, active_filters)
        replaced = False
        for i, existing in enumerate(widgets):
            if existing.get("id") == widget_id:
                widgets[i] = validated
                replaced = True
                break
        if not replaced:
            widgets.append(validated)
            page["widgets"] = widgets
            page = ensure_section_cards(page, [widget_id])
            validated = next(w for w in page["widgets"] if w["id"] == widget_id)
        else:
            page["widgets"] = widgets
        self._save_page(page)

        emit_event(
            self.workspace,
            "widget_updated",
            {
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": "replaced" if replaced else "added",
            },
        )
        return {
            "status": "ok",
            "action": "replaced" if replaced else "added",
            "widget": validated,
            "revision": fingerprint(validated),
            "group_id": self.last_group,
        }

    @serialized
    def patch_widget(
        self, *, widget_id: str, patch: dict[str, Any], active_filters: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self.state_mgr.enforce_patch_scope_for_widget(widget_id)
        cached, positions = self.indexed()
        page = dict(cached)
        widgets = list(page.get("widgets", []))
        idx = positions.get(widget_id)
        if idx is None:
            raise NotFoundError(f"Widget '{widget_id}' not found in page.")

        merged = deep_merge_patch(widgets[idx], patch)
        merged["id"] = widget_id
        # Validate the whole candidate but never normalize an unrelated legacy field
        # (e.g. injecting 14 empty query properties on a title edit).
        validated = validate_widget_spec(merged, preserve_shape=True)
        for key, value in widgets[idx].items():
            if key not in patch:
                validated[key] = value

        previous = widgets[idx]
        if previous.get("hero_card"):
            allowed = {*HERO_TEXT_FIELDS, "style"}
            if any(k not in allowed and validated.get(k) != previous.get(k) for k in set(previous) | set(validated)):
                raise HarnessError("页首卡片只支持修改标题、副标题、标识、口径、数据周期和样式")
            if not validated["title"].strip():
                raise HarnessError("看板标题不能为空")
            for key in HERO_TEXT_FIELDS:
                if key in patch:
                    if key in validated and not isinstance(validated[key], str):
                        raise HarnessError("看板信息必须为文本")
                    page[key] = validated.get(key)
        self._check_widget(previous, validated, active_filters)
        widgets[idx] = validated
        page["widgets"] = widgets
        saved = self._save_page(page)
        if previous.get("hero_card"):
            validated = next(w for w in saved["widgets"] if w["id"] == widget_id)

        emit_event(
            self.workspace,
            "widget_updated",
            {
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": "patched",
            },
        )
        return {
            "status": "ok",
            "action": "patched",
            "widget": validated,
            "revision": fingerprint(validated),
            "group_id": self.last_group,
        }

    @serialized
    def set_insight(
        self,
        *,
        slot_id: str,
        markdown: str | None = None,
        md_file: str | None = None,
    ) -> dict[str, Any]:
        page = self._load_page()
        self.state_mgr.enforce_patch_scope_for_page_init()
        if md_file:
            fp = Path(md_file).expanduser()
            if not fp.is_absolute():
                fp = fp.resolve() if fp.exists() else (self.workspace.root / fp).resolve()
            if not fp.exists():
                raise NotFoundError(f"Insight markdown file '{md_file}' not found.")
            content = fp.read_text(encoding="utf-8")
        elif markdown is not None:
            content = markdown
        else:
            raise HarnessError("Either markdown or md_file must be provided.")

        slot_id = str(slot_id or "").strip()
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", slot_id):
            raise HarnessError(
                f"Invalid insight slot_id '{slot_id}'. Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,127}}$."
            )
        self.project.insights_dir.mkdir(parents=True, exist_ok=True)
        saved_path = self.project.insights_dir / f"{slot_id}.md"
        saved_path.write_text(content, encoding="utf-8")
        page.setdefault("insights", {})[slot_id] = content
        self._save_page(page)

        emit_event(
            self.workspace,
            "insight_updated",
            {"project_id": self.project.project_id, "slot": slot_id},
        )
        return {"status": "ok", "slot": slot_id, "path": f"insights/{slot_id}.md", "length": len(content)}

    def query_widget_data(
        self,
        widget_id: str,
        active_global_filters: dict[str, Any] | None = None,
        *,
        con: Any | None = None,
        candidate: dict | None = None,
        snapshot: dict | None = None,
    ) -> dict[str, Any]:
        page = snapshot if snapshot is not None else self.indexed()[0]
        widget = candidate or self.find_widget(widget_id)
        if not widget:
            raise NotFoundError(f"Widget '{widget_id}' not found.")

        if self.project.document_id and (candidate is None or snapshot is not None):
            from bi_harness.page.external import blocked_result

            missing = blocked_result(self.project, widget)
            if missing:
                return missing

        if widget.get("type") == "lineage_graph" and widget.get("source", "project_lineage") == "project_lineage":
            lineage = (
                json.loads(self.project.lineage_path.read_text(encoding="utf-8"))
                if self.project.lineage_path.exists()
                else {"nodes": [], "edges": []}
            )
            return {"widget_id": widget_id, "kind": "lineage", "lineage": lineage}

        if widget.get("type") == "insight_markdown" and not widget.get("query"):
            slot = widget.get("slot")
            md = widget.get("markdown") or (page.get("insights", {}).get(slot, "") if slot else "")
            return {"widget_id": widget_id, "kind": "markdown", "markdown": md}

        if not widget.get("query"):
            return {"widget_id": widget_id, "kind": "static", "rows": widget.get("rows", [])}

        eff_data_date = resolve_project_data_date(self.project, page)

        def _exec(active_con: Any) -> dict[str, Any]:
            res = execute_widget_query(
                active_con,
                widget["query"],
                active_global_filters,
                data_date=eff_data_date,
            )

            # Optional sparkline data for kpi_strip items
            sparklines: dict[str, list[dict[str, Any]]] = {}
            if widget.get("type") == "kpi_strip":
                for item in widget.get("items", []):
                    sv = item.get("sparkline_view")
                    sx = item.get("sparkline_x")
                    sy = item.get("sparkline_y")
                    if sv and sx and sy:
                        sp_query = {
                            "view": sv,
                            "dimensions": [sx],
                            "measures": [{"alias": "val", "op": "sum", "column": sy, "round": 2}],
                            "filter_bindings": (widget.get("query") or {}).get("filter_bindings", {}),
                            "ignore_filters": (widget.get("query") or {}).get("ignore_filters", []),
                            "sort": [{"field": sx, "direction": "asc"}],
                            "limit": 400,
                        }
                        try:
                            sp_res = execute_widget_query(
                                active_con,
                                sp_query,
                                active_global_filters,
                                data_date=eff_data_date,
                            )
                            sparklines[item["field"]] = sp_res["rows"][-45:]
                        except Exception:
                            pass

            return {"widget_id": widget_id, "kind": "query", **res, "sparklines": sparklines}

        if con is not None:
            return _exec(con)
        with open_project_db(self.project, read_only=True, attach_scratch=True) as local_con:
            return _exec(local_con)

    def get_filter_options(self) -> dict[str, Any]:
        """Hydrate dynamic select/date defaults from views for Studio global filter bar."""
        page = self._load_page_or_none()
        if not page:
            return {"filters": []}
        return {"filters": page.get("global_filters", [])}
