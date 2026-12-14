"""Project-level global date parameter (`{{data_date}}`) & dynamic date preset resolution."""

from __future__ import annotations

import json
import re
from datetime import date, timedelta
from typing import Any

from bi_harness.core.workspace import ProjectPaths

ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MACRO_NAMES = (
    "data_date",
    "data_date_month_start",
    "data_date_ytd_start",
    "data_date_quarter_start",
    "data_date_prev_day",
    "data_date_month",
    "data_date_year",
)
QUOTED_MACRO_RE = re.compile(r"'\{\{(" + "|".join(MACRO_NAMES) + r")\}\}'")
BARE_MACRO_RE = re.compile(r"\{\{(" + "|".join(MACRO_NAMES) + r")\}\}")

DYNAMIC_PRESET_KEYS = frozenset({"today", "last_7d", "last_30d", "mtd", "qtd", "ytd", "all"})


def _parse_iso_date(raw: str | None) -> date:
    s = str(raw or "").strip()
    if ISO_DATE_RE.match(s):
        try:
            return date.fromisoformat(s)
        except ValueError:
            pass
    return date.today()


def resolve_project_data_date(
    project: ProjectPaths | None = None,
    page: dict[str, Any] | None = None,
) -> str:
    """Resolve the single source of truth `data_date` from page.json -> state.json -> today."""
    if isinstance(page, dict):
        dd = str(page.get("data_date") or "").strip()
        if ISO_DATE_RE.match(dd):
            return dd

    if project is not None:
        if project.page_path.exists():
            try:
                p_obj = json.loads(project.page_path.read_text(encoding="utf-8"))
                dd = str(p_obj.get("data_date") or "").strip()
                if ISO_DATE_RE.match(dd):
                    return dd
            except Exception:
                pass
        if project.state_path.exists():
            try:
                st_obj = json.loads(project.state_path.read_text(encoding="utf-8"))
                dd = str(st_obj.get("data_date") or "").strip()
                if ISO_DATE_RE.match(dd):
                    return dd
            except Exception:
                pass

    return date.today().isoformat()


def build_date_macros(data_date: str | None) -> dict[str, str]:
    """Compute all derived date macros from project `data_date`."""
    d = _parse_iso_date(data_date)
    q_month = ((d.month - 1) // 3) * 3 + 1
    return {
        "data_date": d.isoformat(),
        "data_date_month_start": date(d.year, d.month, 1).isoformat(),
        "data_date_ytd_start": date(d.year, 1, 1).isoformat(),
        "data_date_quarter_start": date(d.year, q_month, 1).isoformat(),
        "data_date_prev_day": (d - timedelta(days=1)).isoformat(),
        "data_date_month": f"{d.year:04d}-{d.month:02d}",
        "data_date_year": f"{d.year:04d}",
    }


def expand_plain_date_token(raw: str | None, data_date: str | None) -> str | None:
    """Expand macro tokens in a plain string (e.g. default_date_start='{{data_date_ytd_start}}')."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    macros = build_date_macros(data_date)
    return BARE_MACRO_RE.sub(lambda m: macros[m.group(1)], s)


def expand_date_macros(sql_text: str, data_date: str | None) -> str:
    """Expand `{{data_date*}}` macros in SQL safely.

    - Inside single quotes (`DATE '{{data_date}}'` or `'{{data_date_ytd_start}}'`):
      expands to the raw ISO string inside those quotes (`DATE '2026-11-24'`).
    - Outside quotes (`CAST({{data_date}} AS DATE)` or `d >= {{data_date_month_start}}`):
      expands to a single-quoted SQL string literal (`'2026-11-24'`).
    """
    if "{{" not in sql_text:
        return sql_text
    macros = build_date_macros(data_date)
    out = QUOTED_MACRO_RE.sub(lambda m: f"'{macros[m.group(1)]}'", sql_text)
    out = BARE_MACRO_RE.sub(lambda m: f"'{macros[m.group(1)]}'", out)
    return out


def resolve_dynamic_date_preset(
    value: Any,
    data_date: str | None,
    *,
    min_date: str | None = None,
) -> dict[str, str] | None:
    """Resolve dynamic date preset keys (`today`, `last_7d`, `last_30d`, `mtd`, `qtd`, `ytd`, `all`)
    or `{start, end}` dicts containing `{{data_date*}}` macros into concrete `{start, end}` ISO dates.
    """
    d = _parse_iso_date(data_date)
    macros = build_date_macros(d.isoformat())

    preset_key: str | None = None
    if isinstance(value, str) and value.strip().lower() in DYNAMIC_PRESET_KEYS:
        preset_key = value.strip().lower()
    elif isinstance(value, dict) and isinstance(value.get("preset"), str):
        pk = value["preset"].strip().lower()
        if pk in DYNAMIC_PRESET_KEYS:
            preset_key = pk

    if preset_key:
        if preset_key == "today":
            return {"start": macros["data_date"], "end": macros["data_date"]}
        if preset_key == "last_7d":
            return {"start": (d - timedelta(days=6)).isoformat(), "end": macros["data_date"]}
        if preset_key == "last_30d":
            return {"start": (d - timedelta(days=29)).isoformat(), "end": macros["data_date"]}
        if preset_key == "mtd":
            return {"start": macros["data_date_month_start"], "end": macros["data_date"]}
        if preset_key == "qtd":
            return {"start": macros["data_date_quarter_start"], "end": macros["data_date"]}
        if preset_key == "ytd":
            return {"start": macros["data_date_ytd_start"], "end": macros["data_date"]}
        if preset_key == "all":
            fallback_min = min_date if (min_date and ISO_DATE_RE.match(min_date)) else f"{d.year - 1:04d}-01-01"
            return {"start": fallback_min, "end": macros["data_date"]}

    if isinstance(value, dict) and ("start" in value or "end" in value):
        start_v = expand_plain_date_token(value.get("start"), d.isoformat())
        end_v = expand_plain_date_token(value.get("end"), d.isoformat())
        res: dict[str, str] = {}
        if start_v:
            res["start"] = start_v
        if end_v:
            res["end"] = end_v
        return res

    return None


def resolve_filter_defaults(
    filters_map: dict[str, Any],
    data_date: str | None,
) -> dict[str, Any]:
    """Expand any dynamic date presets or `{{data_date*}}` tokens in a filter value map.

    Note: bare `'ALL'` / `'all'` string values are reserved universal sentinels for
    unfiltered select/toggle controls (e.g., `dept='ALL'`, `s01_oft='all'`) and MUST NOT
    be coerced into date ranges; use `{"preset": "all"}` for an all-history date range.
    """
    resolved: dict[str, Any] = {}
    for k, v in (filters_map or {}).items():
        if isinstance(v, str) and v.strip().lower() == "all":
            resolved[k] = v
            continue
        dyn = resolve_dynamic_date_preset(v, data_date)
        if dyn is not None:
            resolved[k] = dyn
        elif isinstance(v, str) and "{{" in v:
            resolved[k] = expand_plain_date_token(v, data_date)
        else:
            resolved[k] = v
    return resolved
