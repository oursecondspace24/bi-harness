"""Agent-side revision and scope checks for the shared card mutation API."""

from bi_harness.core.errors import ScopeLockViolationError
from bi_harness.core.storage import RevisionConflict
from bi_harness.page import changes

WRITES = {"widget_upsert", "widget_patch", "widget_tree"}


def in_scope(scope, name, args, *, existing=None):
    """A new child is allowed only beneath a scoped container. A replacement
    never gains access to an existing sibling just by supplying a parent ID.
    """
    wid = args.get("widget_id")
    allowed = scope["allowed_widgets"]
    if wid not in allowed:
        spec = args.get("spec")
        return name == "widget_upsert" and not existing and isinstance(spec, dict) and spec.get("parent_id") in allowed
    if name == "widget_tree" and args.get("action") in ("move", "copy"):
        if wid == scope["target_widget_id"]:
            return False
        if args["action"] == "copy" and args.get("parent_id") is None:
            return True
        return args.get("parent_id") in allowed
    return True


def dispatch(pm, name, args, scope, versions):
    wid = args["widget_id"]
    with changes.database(pm.project, write=True):
        if name == "widget_get":
            item = changes.get_widget(pm, wid)
            if versions is not None:
                versions.update(item["revisions"])
            return item
        existing = pm.find_widget(wid)
        expected = versions
        if scope:
            if not in_scope(scope, name, args, existing=existing):
                raise ScopeLockViolationError("只能修改引用的卡片和子项，不能移出当前卡片。")
            target = scope["target_widget_id"]
            expected = scope["revisions"]
            # Check the ordered membership as well as the requested leaf. A
            # concurrent reparent or reorder must not silently change the scope.
            live = changes.get_widget(pm, target)
            if list(live["revisions"].items()) != list(expected.items()):
                raise RevisionConflict("引用的卡片或子项已被其他任务修改，请核对后重新发起。")
        if expected is not None and bool(existing) != (wid in expected):
            raise RevisionConflict("组件已在其他会话创建或删除，请重新读取。")
        revision = expected.get(wid) if expected is not None else args.get("revision")
        if name == "widget_tree":
            info = changes.get_widget(pm, wid)
            if expected is not None and any(expected.get(k) != v for k, v in info["revisions"].items()):
                raise RevisionConflict("子卡片内容已变化，请先使用 widget_get 重新读取。")
            result = changes.tree_edit(
                pm,
                args["action"],
                wid,
                revision,
                parent_id=args.get("parent_id"),
                index=args.get("index"),
                subtree_revision=args.get("subtree_revision") or (info["subtree_revision"] if scope else None),
            )
            if versions is not None:
                if args["action"] == "delete":
                    for key in result["ids"]:
                        versions.pop(key, None)
                else:
                    versions.update(result["revisions"])
        else:
            replacement = name == "widget_upsert"
            result = changes.edit(
                pm,
                wid,
                args["spec"] if replacement else args["patch"],
                create=not existing and replacement,
                replace=replacement,
                revision=revision,
            )
            if versions is not None:
                versions[wid] = result["revision"]
        if scope:
            updated = changes.get_widget(pm, target)["revisions"] if pm.find_widget(target) else {}
            scope.update(revision=updated.get(target), allowed_widgets=list(updated), revisions=updated)
        return result
