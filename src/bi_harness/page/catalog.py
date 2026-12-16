"""Four-layer declarative BI extension catalog (Themes, Templates, Modules/Cards, Custom Components).

Strictly validates every artifact against BI Harness declarative contracts:
- Zero arbitrary JS / raw HTML / event handlers.
- Semantic color tokens & ECharts static guard enforced on both Studio Live and Offline WASM Export.
- Two-tier resolution: `<project>/catalog/` overrides `~/.bi-harness/catalog/` which extends built-ins.
"""

from __future__ import annotations

import copy
import json
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from bi_harness.core.errors import HarnessError, NotFoundError, StaticContractError
from bi_harness.core.events import emit_event
from bi_harness.core.global_config import get_global_catalog_dir
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.page.tree import remap_widgets, validate_tree
from bi_harness.page.schemas import (
    BUILTIN_TEMPLATES,
    BUILTIN_THEMES,
    GlobalFilterSpec,
    validate_echarts_custom_option,
    validate_widget_spec,
)

SLUG_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_-]{1,47}$")
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
UNSAFE_HTML_RE = re.compile(r"<\s*(script|iframe|object|embed|style|svg)\b|javascript:|on[a-z]+\s*=", re.IGNORECASE)


def _check_slug(v: str) -> str:
    s = v.strip()
    if not SLUG_RE.match(s):
        raise ValueError(f"Invalid catalog id '{s}'. Must match ^[a-zA-Z][a-zA-Z0-9_-]{{1,47}}$.")
    return s


def _check_safe_text(val: Any) -> None:
    if isinstance(val, str):
        if UNSAFE_HTML_RE.search(val):
            raise StaticContractError(f"Unsafe HTML/script pattern blocked in custom catalog text: '{val[:80]}'")
    elif isinstance(val, list):
        for x in val:
            _check_safe_text(x)
    elif isinstance(val, dict):
        for x in val.values():
            _check_safe_text(x)


# --- Layer 1: Custom Theme ---


class ThemeTokensSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bg: str
    surface: str
    surfaceMuted: str
    border: str
    text: str
    textMuted: str
    accent: str
    accentStrong: str
    positive: str
    negative: str
    warning: str
    gridLine: str
    heroBg: str | None = None

    @model_validator(mode="after")
    def _validate_colors(self) -> "ThemeTokensSpec":
        for field_name in (
            "bg",
            "surface",
            "surfaceMuted",
            "border",
            "text",
            "textMuted",
            "accent",
            "accentStrong",
            "positive",
            "negative",
            "warning",
            "gridLine",
        ):
            val = getattr(self, field_name)
            if not HEX_COLOR_RE.match(val):
                raise ValueError(f"Token '{field_name}' must be a 6-digit hex color (#rrggbb), got '{val}'.")
        if self.heroBg and UNSAFE_HTML_RE.search(self.heroBg):
            raise ValueError("Invalid heroBg value.")
        return self


class CustomThemeSpec(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str
    description: str = ""
    color_scheme: Literal["light", "dark"] = "light"
    palette: list[str] = Field(min_length=4, max_length=12)
    tokens: ThemeTokensSpec

    @field_validator("id")
    @classmethod
    def _v_id(cls, v: str) -> str:
        return _check_slug(v)

    @field_validator("palette")
    @classmethod
    def _v_palette(cls, v: list[str]) -> list[str]:
        for c in v:
            if not HEX_COLOR_RE.match(c):
                raise ValueError(f"Palette color '{c}' must be #rrggbb.")
        return v


# --- Layer 2: Custom Page Template ---


class CustomTemplateSpec(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str
    description: str = ""
    phase: Literal["phase_1", "phase_2"] = "phase_2"
    default_theme: str = "exec_brief"
    default_slots: list[str] = Field(default_factory=list)
    global_filters: list[GlobalFilterSpec] = Field(default_factory=list)
    section_meta: dict[str, Any] = Field(default_factory=dict)
    widgets: list[dict[str, Any]] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _v_id(cls, v: str) -> str:
        return _check_slug(v)

    @model_validator(mode="after")
    def _v_widgets(self) -> "CustomTemplateSpec":
        _check_safe_text(self.section_meta)
        validated: list[dict[str, Any]] = []
        for w in self.widgets:
            validated.append(validate_widget_spec(w))
        validate_tree({"widgets": validated})
        self.widgets = validated
        return self


# --- Layer 3: Reusable Module / Card Preset ---


class CustomModuleSpec(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str
    description: str = ""
    kind: Literal["section", "widget"] = "widget"
    category: str = "自定义模块"
    params: list[dict[str, Any]] = Field(default_factory=list)
    widgets: list[dict[str, Any]] = Field(min_length=1)

    @field_validator("id")
    @classmethod
    def _v_id(cls, v: str) -> str:
        return _check_slug(v)

    @model_validator(mode="after")
    def _v_widgets(self) -> "CustomModuleSpec":
        _check_safe_text(self.params)
        self.widgets = [validate_widget_spec(w) for w in self.widgets]
        validate_tree({"widgets": self.widgets})
        return self


# --- Layer 4: Declarative Custom Component DSL ---


class ComponentNodeSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["grid", "stack", "metric", "text", "badge", "progress", "divider", "chart", "table"]
    span: int | None = Field(default=None, ge=1, le=12)
    columns: int | None = Field(default=None, ge=1, le=6)
    direction: Literal["row", "column"] = "column"
    gap: int = Field(default=10, ge=0, le=32)
    label: str | None = None
    field: str | None = None
    template: str | None = None
    format: Literal["currency", "number", "percent", "integer", "decimal", "text", "wan"] = "number"
    tone: Literal["neutral", "accent", "positive", "negative", "warning"] = "neutral"
    size: Literal["sm", "md", "lg", "xl"] = "md"
    target_value: float | None = None
    option: dict[str, Any] | None = None
    table_columns: list[dict[str, Any]] = Field(default_factory=list)
    children: list["ComponentNodeSpec"] = Field(default_factory=list)

    @model_validator(mode="after")
    def _v_node(self) -> "ComponentNodeSpec":
        _check_safe_text(self.label)
        _check_safe_text(self.template)
        if self.kind == "chart":
            if not isinstance(self.option, dict):
                raise StaticContractError("Component node with kind='chart' requires a static ECharts `option` object.")
            validate_echarts_custom_option(self.option)
        return self


ComponentNodeSpec.model_rebuild()


class CustomComponentSpec(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    name: str
    description: str = ""
    default_span: int = Field(default=6, ge=1, le=12)
    props_schema: dict[str, Any] = Field(default_factory=dict)
    layout: ComponentNodeSpec

    @field_validator("id")
    @classmethod
    def _v_id(cls, v: str) -> str:
        return _check_slug(v)


# --- Catalog Manager ---


class CatalogManager:
    """Reads/writes 4-layer BI extensions across global (~/.bi-harness/catalog) and project (catalog/)."""

    def __init__(self, workspace: Workspace, project: ProjectPaths | None = None) -> None:
        self.workspace = workspace
        self.project = project

    def _roots(self) -> list[tuple[str, Path]]:
        roots: list[tuple[str, Path]] = []
        if self.project is not None and self.project.catalog_dir.is_dir():
            roots.append(("project", self.project.catalog_dir))
        roots.append(("global", get_global_catalog_dir()))
        return roots

    def _target_dir(self, kind: str, scope: Literal["global", "project"]) -> Path:
        if scope == "project" and self.project is not None:
            d = self.project.catalog_dir / kind
        else:
            d = get_global_catalog_dir() / kind
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _load_bucket(self, bucket: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        if self.project and self.project.document_id and bucket in ("themes", "components"):
            # Imported BIHX definitions are scoped to the document. Never write them
            # into the user's project/global catalog or shadow other documents.
            meta = self.project.document_dir / "local.json"
            if meta.is_file():
                for item in json.loads(meta.read_text(encoding="utf-8")).get(bucket, []):
                    seen.add(item["id"])
                    items.append({**item, "scope": "document"})
        for scope, root in self._roots():
            sub = root / bucket
            if not sub.is_dir():
                continue
            for fp in sorted(sub.glob("*.json")):
                try:
                    raw = json.loads(fp.read_text(encoding="utf-8"))
                    cid = str(raw.get("id") or fp.stem)
                    if cid in seen:
                        continue
                    seen.add(cid)
                    raw["scope"] = scope
                    items.append(raw)
                except Exception:
                    continue
        return items

    def list_all(self) -> dict[str, Any]:
        custom_themes = self._load_bucket("themes")
        custom_templates = self._load_bucket("templates")
        custom_modules = self._load_bucket("modules")
        custom_components = self._load_bucket("components")
        return {
            "builtin_themes": list(BUILTIN_THEMES.values()),
            "custom_themes": custom_themes,
            "builtin_templates": list(BUILTIN_TEMPLATES.values()),
            "custom_templates": custom_templates,
            "modules": custom_modules,
            "components": custom_components,
        }

    def get_theme(self, theme_id: str) -> dict[str, Any] | None:
        if theme_id in BUILTIN_THEMES:
            return BUILTIN_THEMES[theme_id]
        for t in self._load_bucket("themes"):
            if t.get("id") == theme_id:
                return t
        return None

    def get_template(self, template_id: str) -> dict[str, Any] | None:
        if template_id in BUILTIN_TEMPLATES:
            return BUILTIN_TEMPLATES[template_id]
        for t in self._load_bucket("templates"):
            if t.get("id") == template_id:
                return t
        return None

    def get_module(self, module_id: str) -> dict[str, Any] | None:
        for m in self._load_bucket("modules"):
            if m.get("id") == module_id:
                return m
        return None

    def get_component(self, component_id: str) -> dict[str, Any] | None:
        for c in self._load_bucket("components"):
            if c.get("id") == component_id:
                return c
        return None

    def upsert_theme(self, spec: dict[str, Any], *, scope: Literal["global", "project"] = "global") -> dict[str, Any]:
        parsed = CustomThemeSpec.model_validate(spec).model_dump(mode="json")
        parsed["updated_at"] = utc_now_iso()
        out = self._target_dir("themes", scope) / f"{parsed['id']}.json"
        out.write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(self.workspace, "catalog_updated", {"kind": "theme", "id": parsed["id"], "scope": scope})
        return {"status": "ok", "scope": scope, "theme": parsed, "path": str(out)}

    def upsert_template(self, spec: dict[str, Any], *, scope: Literal["global", "project"] = "global") -> dict[str, Any]:
        parsed = CustomTemplateSpec.model_validate(spec).model_dump(mode="json")
        if not self.get_theme(parsed["default_theme"]):
            raise HarnessError(f"Unknown default_theme '{parsed['default_theme']}'.")
        parsed["updated_at"] = utc_now_iso()
        out = self._target_dir("templates", scope) / f"{parsed['id']}.json"
        out.write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(self.workspace, "catalog_updated", {"kind": "template", "id": parsed["id"], "scope": scope})
        return {"status": "ok", "scope": scope, "template": parsed, "path": str(out)}

    def upsert_module(self, spec: dict[str, Any], *, scope: Literal["global", "project"] = "global") -> dict[str, Any]:
        parsed = CustomModuleSpec.model_validate(spec).model_dump(mode="json")
        parsed["updated_at"] = utc_now_iso()
        out = self._target_dir("modules", scope) / f"{parsed['id']}.json"
        out.write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(self.workspace, "catalog_updated", {"kind": "module", "id": parsed["id"], "scope": scope})
        return {"status": "ok", "scope": scope, "module": parsed, "path": str(out)}

    def upsert_component(self, spec: dict[str, Any], *, scope: Literal["global", "project"] = "global") -> dict[str, Any]:
        parsed = CustomComponentSpec.model_validate(spec).model_dump(mode="json")
        parsed["updated_at"] = utc_now_iso()
        out = self._target_dir("components", scope) / f"{parsed['id']}.json"
        out.write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8")
        emit_event(self.workspace, "catalog_updated", {"kind": "component", "id": parsed["id"], "scope": scope})
        return {"status": "ok", "scope": scope, "component": parsed, "path": str(out)}

    def delete_item(self, kind: Literal["themes", "templates", "modules", "components"], item_id: str) -> dict[str, Any]:
        safe_id = _check_slug(item_id)
        removed = False
        for _scope, root in self._roots():
            fp = root / kind / f"{safe_id}.json"
            if fp.exists():
                fp.unlink()
                removed = True
        if not removed:
            raise NotFoundError(f"Catalog item {kind}/{safe_id} not found.")
        emit_event(self.workspace, "catalog_updated", {"kind": kind, "id": safe_id, "deleted": True})
        return {"status": "ok", "deleted": f"{kind}/{safe_id}"}

    def instantiate_module(
        self,
        module_id: str,
        *,
        section: str | None = None,
        section_title: str | None = None,
        id_prefix: str = "",
        param_overrides: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        mod = self.get_module(module_id)
        if not mod:
            raise NotFoundError(f"Custom module '{module_id}' not found.")
        raw_str = json.dumps(mod["widgets"], ensure_ascii=False)
        for k, v in (param_overrides or {}).items():
            raw_str = raw_str.replace(f"${{{k}}}", str(v))
        widgets: list[dict[str, Any]] = json.loads(raw_str)
        out: list[dict[str, Any]] = []
        if id_prefix:
            widgets = remap_widgets(widgets, {w["id"]: f"{id_prefix}_{w['id']}" for w in widgets})
        for idx, w in enumerate(widgets):
            wc = copy.deepcopy(w)
            if section:
                wc["section"] = section
            if section_title and idx == 0:
                wc["section_title"] = section_title
            out.append(validate_widget_spec(wc))
        return out
