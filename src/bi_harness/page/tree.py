"""Card ownership is stored on widgets, not in a second copy of the page.

The order of siblings is the order in page.widgets. Entries need not be adjacent
(e.g. after appending a child to an older card).
"""

from __future__ import annotations

import copy
import re
import uuid
from collections import defaultdict

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.storage import fingerprint

CONTAINERS = {"card", "layout"}
MAX_DEPTH = 32


def validate_tree(page):
    widgets = page.get("widgets", [])
    by_id = {}
    for w in widgets:
        key = w.get("id")
        if not isinstance(key, str) or not key.strip() or key in by_id:
            raise HarnessError("重复或缺少组件 ID")
        by_id[key] = w
    depths = {}
    for wid in by_id:
        trail = []
        key = wid
        while key is not None and key not in depths:
            if key in trail:
                raise HarnessError("卡片不能嵌入自身或子卡片")
            trail.append(key)
            if len(trail) > MAX_DEPTH:
                raise HarnessError(f"卡片嵌套不能超过 {MAX_DEPTH} 层")
            key = by_id[key].get("parent_id")
            if key is not None and (
                not isinstance(key, str) or key not in by_id or by_id[key]["type"] not in CONTAINERS
            ):
                raise HarnessError(f"父卡片不存在或不是卡片 / 布局容器：{key}")
            if key is not None and by_id[key].get("hero_card"):
                raise HarnessError("页首卡片不能添加子项")
        depth = depths.get(key, 0)
        for child in reversed(trail):
            depth += 1
            if depth > MAX_DEPTH:
                raise HarnessError(f"卡片嵌套不能超过 {MAX_DEPTH} 层")
            depths[child] = depth


def subtree_ids(page, widget_id):
    children = defaultdict(list)
    seen = False
    for w in page["widgets"]:
        seen |= w["id"] == widget_id
        children[w.get("parent_id")].append(w["id"])
    if not seen:
        raise NotFoundError(f"组件已删除：{widget_id}")
    order, visited, stack = [], set(), [widget_id]
    while stack:
        wid = stack.pop()
        if wid in visited:
            raise HarnessError("卡片 ID 重复或循环引用")
        visited.add(wid)
        order.append(wid)
        stack.extend(reversed(children[wid]))
    return order


def subtree_revisions(page, widget_id):
    widgets = {w["id"]: w for w in page["widgets"]}
    return {wid: fingerprint(widgets[wid]) for wid in subtree_ids(page, widget_id)}


def subtree_revision(page, widget_id):
    return fingerprint(list(subtree_revisions(page, widget_id).items()))


def remap_widgets(widgets, mapping):
    """Clone widget references and locally owned filters, never data rows or user text."""
    controls = {}
    for w in widgets:
        if w["type"] == "input" and (w.get("filter_id") or w["id"]) == w["id"]:
            controls[w["id"]] = mapping[w["id"]]
        if w["type"] == "control_bar":
            for ctl in w.get("controls", []):
                controls[ctl["id"]] = f"{mapping[w['id']]}_{ctl['id']}"
    result = copy.deepcopy(widgets)
    for w in result:
        w["id"] = mapping[w["id"]]
        for key, value in w.items():
            if (key in ("parent_id", "widget_id") or key.endswith("_widget_id")) and isinstance(value, str):
                w[key] = mapping.get(value, value)
        if w.get("filter_id") in controls:
            w["filter_id"] = controls[w["filter_id"]]
        if w["type"] == "control_bar":
            for ctl in w.get("controls", []):
                ctl["id"] = controls[ctl["id"]]
                if ctl.get("sync_from") in controls:
                    ctl["sync_from"] = controls[ctl["sync_from"]]
                if ctl.get("anchor_before_widget_id") in mapping:
                    ctl["anchor_before_widget_id"] = mapping[ctl["anchor_before_widget_id"]]
        query = w.get("query") or {}
        if controls and query:
            for key in ("filter_bindings", "filter_defaults"):
                if query.get(key):
                    query[key] = {controls.get(k, k): v for k, v in query[key].items()}
            if query.get("ignore_filters"):
                query["ignore_filters"] = [controls.get(k, k) for k in query["ignore_filters"]]
            if query.get("date_filter_id") in controls:
                query["date_filter_id"] = controls[query["date_filter_id"]]
            if query.get("sql_query"):
                query["sql_query"] = re.sub(
                    r"(\{\{\s*filter\.)([\w-]+)(\s*\}\})",
                    lambda m: m[1] + controls.get(m[2], m[2]) + m[3],
                    query["sql_query"],
                )
    return result


def restructure(page, action, ids, parent_id=None, index=None):
    """Edit an unpublished page. Index is in destination siblings *after* removal."""
    if action not in ("copy", "move", "delete"):
        raise HarnessError("未知卡片操作")
    by_id = {w["id"]: w for w in page["widgets"]}
    root = by_id[ids[0]]
    if root.get("hero_card") or by_id.get(parent_id, {}).get("hero_card"):
        raise HarnessError("页首卡片不能移动、复制、删除或添加子项")
    affected = set(ids)
    mapping = {}
    if action == "delete":
        # The control belongs to the section, not the deleted subtree. Clearing
        # only its position keeps the filter available in the section header.
        for controls in (page.get("section_controls") or {}).values():
            for control in controls:
                if control.get("anchor_before_widget_id") in affected:
                    control.pop("anchor_before_widget_id")
        page["widgets"] = [w for w in page["widgets"] if w["id"] not in affected]
        return mapping
    if action == "move" and parent_id != root.get("parent_id"):
        for controls in (page.get("section_controls") or {}).values():
            if any(c.get("anchor_before_widget_id") in affected for c in controls):
                raise HarnessError("请先调整关联的分区筛选条")
    if parent_id in affected:
        raise HarnessError("不能移动或复制到自身或子卡片")
    if action == "copy":
        if parent_id is None:
            parent_id = root.get("parent_id")
        mapping = {wid: "w_" + uuid.uuid4().hex for wid in ids}
        bundle = remap_widgets([by_id[wid] for wid in ids], mapping)
        bundle[0]["title"] += " · 副本"
        # A section card is the unique owner of a section code. Its copy is an
        # ordinary card subtree and must not claim the same section identity.
        bundle[0].pop("section_card", None)
    else:
        # Sibling ordering is independent of descendant positions, so moving a
        # parent only requires moving its single entry, not rewriting children.
        bundle = [copy.copy(root)]
        page["widgets"].remove(root)
    if parent_id:
        bundle[0]["parent_id"] = parent_id
        bundle[0].pop("section_card", None)
    else:
        bundle[0].pop("parent_id", None)
    widgets = page["widgets"]
    siblings = [i for i, w in enumerate(widgets) if w.get("parent_id") == parent_id]
    if index is None and action == "copy" and root.get("parent_id") == parent_id:
        index = siblings.index(widgets.index(root)) + 1
    if index is not None and not 0 <= index <= len(siblings):
        raise HarnessError("卡片位置已失效")
    pos = siblings[index] if index is not None and index < len(siblings) else len(widgets)
    widgets[pos:pos] = bundle
    return mapping
