"""Read-time adapter and stable IDs for page and section headings.

Older BIHX pages stored section titles as metadata on each root widget. The
Studio and MCP APIs now expose sections as actual card widgets. This adapter
keeps opening an old BIHX read-only: callers see the real card tree while the
source page is only rewritten by an explicit save or edit.
"""

from __future__ import annotations

import copy
import hashlib
import re
from typing import Any

from bi_harness.core.errors import HarnessError
from bi_harness.page.schemas import MIN_CONTAINER_REFERENCE_PADDING

SECTION_CARD_PREFIX = "__bih_section_"
SECTION_CARD_MARKER = "section_card"
HERO_CARD_ID = "__bih_hero"
HERO_TEXT_FIELDS = ("title", "subtitle", "org_badge", "caliber_note", "data_range")


def _ensure_hero(page: dict[str, Any], widgets: list[dict[str, Any]], reserved_ids: set[str]) -> None:
    """Expose the page heading as one fixed card, without rewriting legacy files.

    Page metadata stays authoritative for old readers and page-level edits. Only
    identity and styling belong exclusively to the card. It sorts last in storage
    so pre-existing content keeps its array indices, but renders above the body.
    """
    if not isinstance(page.get("title"), str):
        return
    hero = None
    for widget in widgets:
        marker = widget.pop("hero_card", None)
        if marker is not True:
            continue
        if (
            widget.get("type") != "card"
            or widget.get("parent_id")
            or widget.get("section_card")
            or not re.fullmatch(HERO_CARD_ID + r"(?:_[1-9]\d*)?", str(widget.get("id")))
        ):
            continue
        if hero is not None:
            raise HarnessError("看板只能有一张页首卡片")
        hero = widget

    if hero is None:
        wid = HERO_CARD_ID
        suffix = 0
        while wid in reserved_ids:
            suffix += 1
            wid = f"{HERO_CARD_ID}_{suffix}"
        hero = {"id": wid}
    else:
        widgets.remove(hero)
    if any(w.get("parent_id") == hero["id"] for w in widgets):
        raise HarnessError("页首卡片固定展示看板信息，不能添加子项")
    widgets.append(
        {
            "id": hero["id"],
            "type": "card",
            "hero_card": True,
            **{key: page[key] for key in HERO_TEXT_FIELDS if page.get(key) is not None},
            "style": {"padding": 24, **(hero.get("style") or {})},
        }
    )


def section_card_id(section: str) -> str:
    digest = hashlib.sha256(str(section).encode("utf-8")).hexdigest()[:20]
    return f"{SECTION_CARD_PREFIX}{digest}"


def _section_code(widget: dict[str, Any]) -> str:
    value = widget.get("section", "00")
    return str(value if value not in (None, "") else "00")


def _is_generated_section_card(widget: dict[str, Any]) -> bool:
    """Recognize the serialized shape used for section-card markers.

    `section_card` is renderer metadata carried inside BIHX JSON, so it cannot
    be trusted by itself when loading a user-supplied package. Validate the
    marker's shape and stable ID, then keep every root leaf inside a real card
    below so a forged marker cannot leave legacy components uncontained.
    """
    if (
        widget.get(SECTION_CARD_MARKER) is not True
        or widget.get("type") != "card"
        or widget.get("parent_id")
    ):
        return False
    widget_id = widget.get("id")
    base_id = section_card_id(_section_code(widget))
    return isinstance(widget_id, str) and re.fullmatch(re.escape(base_id) + r"(?:_[1-9][0-9]*)?", widget_id) is not None


def sanitize_section_card_markers(page: dict[str, Any]) -> dict[str, Any]:
    """Drop unrecognized section-card markers from untrusted page input."""
    result = copy.deepcopy(page)
    widgets = result.setdefault("widgets", [])
    if isinstance(widgets, list):
        for widget in widgets:
            if not isinstance(widget, dict):
                continue
            if widget.get(SECTION_CARD_MARKER) is True and not _is_generated_section_card(widget):
                widget.pop(SECTION_CARD_MARKER, None)
            # Container hit areas are also the reference target in raw view.
            # Normalize legacy BIHX files here so padding=0 cannot make a
            # parent impossible to reference when its children fill the card.
            if widget.get("type") in {"card", "layout"}:
                style = widget.get("style")
                if isinstance(style, dict) and style.get("padding") is not None:
                    try:
                        style["padding"] = max(MIN_CONTAINER_REFERENCE_PADDING, int(style["padding"]))
                    except (TypeError, ValueError):
                        pass
    return result


def _align_descendants(widgets: list[dict[str, Any]], wrappers: dict[str, dict[str, Any]]) -> None:
    section_code_by_id = {wrapper["id"]: code for code, wrapper in wrappers.items()}
    by_id = {widget["id"]: widget for widget in widgets}
    for widget in widgets:
        parent_id = widget.get("parent_id")
        seen: set[str] = set()
        while parent_id and parent_id not in seen:
            seen.add(parent_id)
            parent_code = section_code_by_id.get(parent_id)
            if parent_code is not None:
                widget["section"] = parent_code
                break
            parent_id = (by_id.get(parent_id) or {}).get("parent_id")


def adapt_section_cards(page: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return a copy whose root section widgets are children of stable card IDs.

    The transformation is idempotent and never writes to disk. Existing widget
    IDs, nested subtrees, and sibling order within sections are preserved.
    """
    if page is None:
        return None
    if not isinstance(page, dict) or not isinstance(page.get("widgets", []), list):
        raise HarnessError("看板页面格式不匹配")

    result = sanitize_section_card_markers(page)
    widgets = result.get("widgets", [])
    wrappers: dict[str, dict[str, Any]] = {}
    reserved_ids: set[str] = set()
    for widget in widgets:
        if not isinstance(widget, dict):
            raise HarnessError("看板组件格式不匹配")
        widget_id = widget.get("id")
        if isinstance(widget_id, str):
            reserved_ids.add(widget_id)
        if _is_generated_section_card(widget):
            code = _section_code(widget)
            if code in wrappers:
                raise HarnessError(f"重复的分区卡片：{code}")
            wrappers[code] = widget

    _ensure_hero(result, widgets, reserved_ids)
    # Root card/layout nodes are containers themselves. Every other root
    # component is attached to a section card, including pages that already
    # contain generated wrappers. This prevents a lone user-supplied marker
    # from making legacy leaves skip the wrapping pass.
    roots = [
        widget
        for widget in widgets
        if not widget.get("parent_id")
        and not _is_generated_section_card(widget)
        and widget.get("type") not in {"card", "layout"}
    ]
    if not roots:
        _align_descendants(widgets, wrappers)
        return result
    # A root leaf declares its section in `section`. Group by that key while
    # retaining the original component order within every section.
    by_section: dict[str, list[dict[str, Any]]] = {}
    for widget in roots:
        by_section.setdefault(_section_code(widget), []).append(widget)

    all_codes = sorted(set(wrappers) | set(by_section))
    for code in all_codes:
        section_roots = by_section.get(code, [])
        wrapper = wrappers.get(code)
        if wrapper is None:
            preferred = next((root.get("section_title") for root in section_roots if root.get("section_title")), None)
            title = preferred or ("核心概览" if code == "00" else f"专题分析 {code}")
            widget_id = section_card_id(code)
            if widget_id in reserved_ids:
                # IDs with this prefix are reserved for section wrappers. A
                # collision in a legacy file must not make the page unreadable.
                suffix = 1
                base = widget_id
                while widget_id in reserved_ids:
                    widget_id = f"{base}_{suffix}"
                    suffix += 1
            wrapper = {
                "id": widget_id,
                "type": "card",
                "title": title,
                "section": code,
                SECTION_CARD_MARKER: True,
                "layout": "grid",
                "show_title": False,
                # Keep a usable hit target for selecting and referencing the
                # section even when it contains only small or empty elements.
                "style": {"padding": 16},
            }
            reserved_ids.add(widget_id)
            wrappers[code] = wrapper
        if wrapper.get("title", "").startswith("专题分析"):
            specific_title = next(
                (child.get("section_title") for child in section_roots if child.get("section_title")),
                None,
            )
            if specific_title:
                wrapper["title"] = specific_title
        if section_roots and not wrapper.get("caliber_badge"):
            wrapper["caliber_badge"] = next(
                (child.get("caliber_badge") for child in section_roots if child.get("caliber_badge")),
                None,
            )
            if wrapper["caliber_badge"] is None:
                wrapper.pop("caliber_badge")
        for child in section_roots:
            child["parent_id"] = wrapper["id"]
            child["section"] = code

    _align_descendants(widgets, wrappers)

    # Place all section cards before regular widgets. `cardIndex` derives child
    # order from page.widgets, so filtering the wrappers out preserves every
    # section's original component order.
    wrapper_ids = {wrapper["id"] for wrapper in wrappers.values()}
    result["widgets"] = [wrappers[code] for code in all_codes] + [
        widget for widget in widgets if widget.get("id") not in wrapper_ids
    ]
    return result


def ensure_section_cards(page: dict[str, Any], widget_ids: list[str]) -> dict[str, Any]:
    """Attach newly inserted root widgets to their section's real card."""
    result = adapt_section_cards(page)
    if result is None:
        raise HarnessError("看板不存在")
    widgets = result.get("widgets", [])
    by_id = {widget["id"]: widget for widget in widgets}
    wrappers = {
        _section_code(widget): widget
        for widget in widgets
        if _is_generated_section_card(widget)
    }
    used_ids = set(by_id)
    for widget_id in widget_ids:
        widget = by_id.get(widget_id)
        if not widget or widget.get("parent_id") or widget.get("hero_card") or _is_generated_section_card(widget):
            continue
        code = _section_code(widget)
        wrapper = wrappers.get(code)
        if wrapper is None:
            card_id = section_card_id(code)
            if card_id in used_ids:
                suffix = 1
                base = card_id
                while card_id in used_ids:
                    card_id = f"{base}_{suffix}"
                    suffix += 1
            wrapper = {
                "id": card_id,
                "type": "card",
                "title": widget.get("section_title") or ("核心概览" if code == "00" else f"专题分析 {code}"),
                "section": code,
                SECTION_CARD_MARKER: True,
                "layout": "grid",
                "show_title": False,
                "style": {"padding": 16},
            }
            wrappers[code] = wrapper
            used_ids.add(card_id)
            widgets.insert(0, wrapper)
        widget["parent_id"] = wrapper["id"]
        widget["section"] = code
        if wrapper.get("title", "").startswith("专题分析") and widget.get("section_title"):
            wrapper["title"] = widget["section_title"]
        if widget.get("caliber_badge") and not wrapper.get("caliber_badge"):
            wrapper["caliber_badge"] = widget["caliber_badge"]

    # Keep section cards before ordinary widgets while preserving leaf order.
    card_ids = {card["id"] for card in wrappers.values()}
    result["widgets"] = [*wrappers.values(), *(widget for widget in widgets if widget["id"] not in card_ids)]
    return adapt_section_cards(result)
