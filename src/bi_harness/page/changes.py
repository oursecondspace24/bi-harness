"""Shared write coordinator for Studio, CLI and MCP. page.json remains canonical."""

from __future__ import annotations

import contextlib
import copy
import json
import sqlite3
import uuid
from contextvars import ContextVar
from functools import wraps

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.storage import RevisionConflict, fingerprint, replace_json
from bi_harness.core.workspace import ProjectPaths, utc_now_iso
from bi_harness.page import tree
from bi_harness.page.sections import adapt_section_cards

# Context propagates into asyncio.to_thread, but never into unrelated HTTP requests.
active_turn: ContextVar[str | None] = ContextVar("active_turn", default=None)
_current = ContextVar("studio_db", default=None)


def _file(p: ProjectPaths):
    return p.document_dir / ".studio-runtime" / "changes.sqlite3"


@contextlib.contextmanager
def database(p: ProjectPaths, *, write=False):
    path = _file(p)
    cur = _current.get()
    if cur and cur[0] == path:
        yield cur[1]
        return
    if not write and not path.is_file():
        yield None
        return
    if write:
        path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=12, isolation_level=None)
    token = _current.set((path, db))
    try:
        if write:
            db.execute("BEGIN IMMEDIATE")
            db.execute(
                "CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, gid TEXT, widget TEXT, before TEXT, after TEXT, undone INTEGER DEFAULT 0)"
            )
            db.execute("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT)")
        elif not db.execute("SELECT name FROM sqlite_master WHERE name='events'").fetchone():
            yield None
            return
        yield db
        if write:
            db.commit()
    finally:
        _current.reset(token)
        db.close()


def serialized(method):
    @wraps(method)
    def wrapper(self, *args, **kwargs):
        with database(self.project, write=True):
            return method(self, *args, **kwargs)

    return wrapper


def index(page):
    return {w["id"]: w for w in page.get("widgets", [])}


def metadata_revision(page):
    return fingerprint({k: v for k, v in (page or {}).items() if k not in ("updated_at", "widgets")})


def revisions(page):
    return {k: fingerprint(v) for k, v in index(page or {}).items()}


def get_widget(pm, wid):
    page, positions = pm.indexed()
    w = copy.deepcopy(page["widgets"][positions[wid]]) if wid in positions else None
    if not w:
        raise NotFoundError(f"组件已删除：{wid}")
    revision = fingerprint(w)
    if w["type"] in tree.CONTAINERS:
        revisions_by_id = tree.subtree_revisions(page, wid)
    else:
        revisions_by_id = {wid: revision}
    return {
        "widget": w,
        "revision": revision,
        "subtree_revision": fingerprint(list(revisions_by_id.items())),
        "revisions": revisions_by_id,
    }


def check_revision(current, revision):
    if revision is not None and revision != fingerprint(current):
        raise RevisionConflict(
            "组件已在其他窗口变更，请对比最新版本后重试。",
            details={"current": current, "revision": fingerprint(current)},
        )


def data_key(w):
    if w is None:
        return None
    # No visual options in the query cache key.
    return {
        **{k: w.get(k) for k in ("query", "rows", "slot", "markdown", "source")},
        "lineage": w["type"] == "lineage_graph",
        "sparks": [
            {k: item.get(k) for k in ("field", "sparkline_view", "sparkline_x", "sparkline_y")}
            for item in w.get("items") or []
            if isinstance(item, dict) and item.get("sparkline_view")
        ],
    }


def _record(db, ev):
    seq = db.execute("INSERT INTO events(content) VALUES (?)", (json.dumps(ev, ensure_ascii=False),)).lastrowid
    db.execute("DELETE FROM events WHERE seq<=?", (seq - 512,))
    return seq


def cursor(p):
    with database(p) as db:
        return (db.execute("SELECT max(seq) FROM events").fetchone()[0] or 0) if db else 0


def feed(p, after=0):
    with database(p) as db:
        if db is None:
            return {"cursor": 0, "events": []}
        low, high = db.execute("SELECT min(seq),max(seq) FROM events").fetchone()
        if after > (high or 0) or (low and after < low - 1):
            return {"cursor": high or 0, "reset": True, "events": []}
        rows = db.execute(
            "SELECT seq,content FROM events WHERE seq>? ORDER BY seq LIMIT 100",
            (after,),
        ).fetchall()
        return {
            "cursor": rows[-1][0] if rows else after,
            "events": [dict(json.loads(content), seq=seq) for seq, content in rows],
        }


def _snapshot(page, wid, position=False):
    widgets = index(page)
    result = {"spec": widgets.get(wid)}
    if position:
        ids = list(widgets)
        result["position"] = ids.index(wid) if wid in widgets else -1
    return result


DISPLAY_FIELDS = {"title", "subtitle", "org_badge", "caliber_note", "data_range", "theme"}


def _remember(db, gid, key, before, after):
    db.execute("DELETE FROM changes WHERE undone=1")
    db.execute(
        "INSERT INTO changes(gid,widget,before,after) VALUES (?,?,?,?)",
        (gid, key, json.dumps(before), json.dumps(after)),
    )


def log_page(p, old, new, *, history=True, moved=None, group=None):
    """Write minimal per-widget history, not whole-page snapshots."""
    db = _current.get()[1]
    gid = group or active_turn.get() or uuid.uuid4().hex
    before, after = index(old or {}), index(new)
    if len(after) != len(new.get("widgets", [])):
        raise HarnessError("组件 ID 不能重复")
    changed = [k for k in dict.fromkeys([*before, *after]) if before.get(k) != after.get(k) or k == moved]
    order_changed = list(before) != list(after)
    if not changed and order_changed:
        if history:
            _remember(db, gid, None, {"order": list(before)}, {"order": list(after)})
        _record(db, {"kind": "layout", "order": list(after)})
    # Removing several non-contiguous entries cannot be replayed one at a time:
    # earlier insertions shift later indices. Store a single sparse delta with order.
    structural = len(changed) > 1 and order_changed
    if structural and history and old:

        def snapshot(values):
            return {"tree": {k: values.get(k) for k in changed}, "order": list(values)}

        _remember(db, gid, changed[0], snapshot(before), snapshot(after))
    for key in changed:
        a, b = before.get(key), after.get(key)
        pos = key == moved or not a or not b
        if history and old and not structural:
            _remember(db, gid, key, _snapshot(old, key, pos), _snapshot(new, key, pos))
        _record(
            db,
            {
                "kind": "widget",
                "widget_id": key,
                "action": "deleted" if not b else "added" if not a else "patched",
                "group_id": gid,
                "revision": fingerprint(b),
                "refresh": "data" if data_key(a) != data_key(b) else "display",
                # A cross-section move also patches descendants. Publish the
                # final order once, even if the last delta isn't the moved card
                # or we're replaying a tree snapshot with no explicit mover.
                "order": list(after) if order_changed and key == changed[-1] else None,
            },
        )
    if not old or metadata_revision(old) != metadata_revision(new):
        keys = {
            k
            for k in set(old or {}) | set(new)
            if k not in ("updated_at", "widgets") and (old or {}).get(k) != new.get(k)
        }
        # A deleted card can be the position anchor for a section filter.
        # Only its placement changes, so send a display delta (also on replay)
        # and restore the anchor in the same history group as the deletion.
        anchor_change = keys == {"section_controls"} and before.keys() != after.keys()
        if old and keys and (keys <= DISPLAY_FIELDS or anchor_change):
            values = {k: new.get(k) for k in keys}
            if history:
                wid = changed[0] if anchor_change else next(
                    (k for k in changed if after.get(k, {}).get("hero_card")), None
                )
                _remember(db, gid, wid, {"display": {k: old.get(k) for k in keys}}, {"display": values})
            _record(db, {"kind": "display", "fields": values, "metadata_revision": metadata_revision(new)})
        else:
            _record(db, {"kind": "page"})
    db.execute(
        "DELETE FROM changes WHERE gid NOT IN (SELECT gid FROM changes GROUP BY gid ORDER BY max(seq) DESC LIMIT 100)"
    )
    return gid


def history_state(p):
    with database(p) as db:
        if db is None:
            return {}
        row = db.execute("SELECT gid,widget FROM changes WHERE undone=0 ORDER BY seq DESC LIMIT 1").fetchone()
        redo = db.execute("SELECT gid FROM changes WHERE undone=1 ORDER BY seq LIMIT 1").fetchone()
        return {
            "undo": row[0] if row else None,
            "widget_id": row[1] if row else None,
            "redo": redo[0] if redo else None,
        }


def replay(pm, redo=False, group=None):
    with database(pm.project, write=True) as db:
        pm.state_mgr.enforce_patch_scope_for_page_init()
        state = history_state(pm.project)
        gid = group or state.get("redo" if redo else "undo")
        order = "ASC" if redo else "DESC"
        rows = db.execute(
            f"SELECT widget,before,after FROM changes WHERE gid=? AND undone=? ORDER BY seq {order}",
            (gid, int(redo)),
        ).fetchall()
        if not rows:
            raise HarnessError("没有可恢复的变更")
        old = pm._load_page()
        page = copy.deepcopy(old)
        moved = None
        for wid, before, after in rows:
            expected, desired = (
                (json.loads(before), json.loads(after)) if redo else (json.loads(after), json.loads(before))
            )
            if "model_generation" in expected:
                from bi_harness.page.html_data import replay_model

                replay_model(pm.project, db, expected, desired)
                db.execute("UPDATE changes SET undone=? WHERE gid=?", (int(not redo), gid))
                return {"status": "ok", "group_id": gid, **history_state(pm.project)}
            if "order" in expected:
                by_id = index(page)
                # Orders written before the fixed header was introduced only
                # enumerate body widgets. Keep that header across old undos.
                fixed = [k for k, w in by_id.items() if w.get("hero_card") and k not in expected["order"]]
                if list(by_id) != [*expected["order"], *fixed]:
                    raise RevisionConflict("组件顺序已变更，请检查后重试。")
                if "tree" in expected:
                    if any(by_id.get(k) != v for k, v in expected["tree"].items()):
                        raise RevisionConflict("子卡片已有其他改动，不能覆盖。")
                    by_id.update(desired["tree"])
                page["widgets"] = [by_id[key] for key in [*desired["order"], *fixed]]
                continue
            if "display" in expected:
                if any(page.get(k) != v for k, v in expected["display"].items()):
                    raise RevisionConflict("看板信息已变更，请检查后重试。")
                page.update(desired["display"])
                continue
            current = _snapshot(page, wid, "position" in expected)
            if current != expected:
                raise RevisionConflict("该组件已被修改，不能覆盖后续改动。")
            existing = index(page).get(wid)
            position = page["widgets"].index(existing) if existing else len(page["widgets"])
            if existing:
                page["widgets"].remove(existing)
            if desired["spec"]:
                page["widgets"].insert(desired.get("position", position), desired["spec"])
            if "position" in desired:
                moved = wid
        page = adapt_section_cards(page)
        tree.validate_tree(page)
        db.execute("UPDATE changes SET undone=? WHERE gid=?", (int(not redo), gid))
        page["updated_at"] = utc_now_iso()
        log_page(pm.project, old, page, history=False, moved=moved, group=gid)
        replace_json(pm.project.page_path, page)
        return {"status": "ok", "group_id": gid, **history_state(pm.project)}


def move(pm, wid, target, revision, after=False):
    with database(pm.project, write=True):
        pm.state_mgr.enforce_patch_scope_for_page_init()
        page = pm._load_page()
        widgets = page["widgets"]
        by_id = index(page)
        if wid not in by_id or target not in by_id or wid == target:
            raise HarnessError("无效的移动位置")
        w, t = by_id[wid], by_id[target]
        if w.get("hero_card") or t.get("hero_card"):
            raise HarnessError("页首卡片固定在看板顶部，不能排序")
        check_revision(w, revision)
        if w.get("parent_id") != t.get("parent_id"):
            by_id = index(page)
            source_parent = by_id.get(w.get("parent_id"))
            target_parent = by_id.get(t.get("parent_id"))
            if not (
                source_parent
                and target_parent
                and source_parent.get("section_card") is True
                and target_parent.get("section_card") is True
            ):
                raise HarnessError("请通过卡片移动操作修改所属容器")
            w["parent_id"] = target_parent["id"]
        if (w.get("fold_group") or {}).get("id") != (t.get("fold_group") or {}).get("id"):
            raise HarnessError("请在同一折叠组内排序")
        if (w.get("variant") == "banner") != (t.get("variant") == "banner"):
            raise HarnessError("横幅仅可在横幅区域排序")
        section = t.get("section", "00")
        if w.get("section") != section:
            if any(
                c.get("anchor_before_widget_id") == wid
                for cs in (page.get("section_controls") or {}).values()
                for c in cs
            ):
                raise HarnessError("请先调整关联的分区筛选条")
            w.update(section=section, section_title=t.get("section_title"))
        widgets.remove(w)
        widgets.insert(widgets.index(t) + int(after), w)
        pm._save_page(page, moved=wid)
        return get_widget(pm, wid)


def tree_edit(pm, action, widget_id, revision, *, parent_id=None, index=None, subtree_revision=None):
    """One reversible tree operation, serialized with all other widget writes."""
    with database(pm.project, write=True):
        pm.state_mgr.enforce_patch_scope_for_page_init()
        item = get_widget(pm, widget_id)
        check_revision(item["widget"], revision)
        if (len(item["revisions"]) > 1 or subtree_revision is not None) and subtree_revision != item[
            "subtree_revision"
        ]:
            raise RevisionConflict("卡片内容已变更，请重新确认整棵子树。")
        ids = list(item["revisions"])
        page = pm._load_page()
        mapping = tree.restructure(page, action, ids, parent_id, index)
        if page == pm.indexed()[0]:
            raise HarnessError("位置未改变")
        page = pm._save_page(page, moved=widget_id if action == "move" else None)
        key = mapping.get(widget_id, widget_id)
        return {
            "status": "ok",
            "widget_id": key,
            "ids": list(mapping.values()) or ids,
            "id_map": mapping,
            "group_id": pm.last_group,
            "order": [w["id"] for w in page["widgets"]],
            **(get_widget(pm, key) if action != "delete" else {}),
        }


def edit(pm, wid, patch, *, revision=None, create=False, filters=None, replace=False):
    with database(pm.project, write=True):
        current = pm.find_widget(wid)
        if create and current:
            raise RevisionConflict("该组件已存在")
        if not create and not current:
            raise NotFoundError("组件不存在")
        check_revision(current, revision)
        # A CLI/MCP caller without interactive filters still needs the same query
        # validation as Studio before replacing a working component.
        interactive = filters is not None
        if not interactive:
            filters = {}
        if create or replace:
            result = pm.upsert_widget(widget_id=wid, spec=patch, active_filters=filters)
        else:
            result = pm.patch_widget(widget_id=wid, patch=patch, active_filters=filters)
        if interactive and not active_turn.get() and pm.validated_result is not None:
            # Return the already checked result to Studio, not into model context.
            result["result"] = pm.validated_result
        return result


def validate_candidate(pm, previous, w, filters):
    """Validate new queries before publishing. Display-only edits never open DuckDB."""
    if data_key(previous) == data_key(w) or not w.get("query"):
        return
    try:
        return pm.query_widget_data(w["id"], filters, candidate=w)
    except Exception as exc:
        raise HarnessError(f"查询未通过，已保留原组件：{exc}") from exc
