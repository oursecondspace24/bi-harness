"""HTTP adapter for the same change coordinator used by MCP and agent tools."""

import asyncio
import json
import uuid
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ValidationError

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.storage import RevisionConflict
from bi_harness.data.duckdb_conn import get_relation_schema, open_project_db
from bi_harness.page import changes
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager


class CanvasInfo(BaseModel):
    metadata_revision: str
    title: str
    subtitle: str
    org_badge: str
    caliber_note: str
    data_range: str


class Mutation(BaseModel):
    patch: dict[str, Any]
    revision: str
    active_global_filters: dict[str, Any] = {}
    replace: bool = False


class Insert(BaseModel):
    spec: dict[str, Any]
    active_global_filters: dict[str, Any] = {}


class Move(BaseModel):
    widget_id: str
    target: str
    revision: str
    after: bool = False


class TreeEdit(BaseModel):
    widget_id: str
    action: str
    revision: str
    parent_id: str | None = None
    index: int | None = None
    subtree_revision: str | None = None


class History(BaseModel):
    group_id: str | None = None


def router(ws):
    api = APIRouter(prefix="/api/projects/{project_id}")

    def page(pid):
        return PageManager(ws, ws.get_project(pid))

    @api.get("/canvas/display")
    def display(project_id: str):
        # DocumentScope binds /documents/{did}/canvas/display for this request only.
        # A detached window must never fall back to a session's board or a legacy page.
        p = ws.get_project(project_id)
        if not p.document_id or (p.document_dir / ".creating").exists():
            raise NotFoundError("看板不存在")
        # Subscribe from before the read so a concurrent edit can at worst replay twice.
        cursor = changes.cursor(p)
        spec = PageManager(ws, p)._load_page()
        catalog = CatalogManager(ws, p)
        tree = p.metric_tree_path
        return {
            "project_id": p.project_id,
            "document_id": p.document_id,
            "page": spec,
            "change_cursor": cursor,
            "metadata_revision": changes.metadata_revision(spec),
            "revisions": changes.revisions(spec),
            "history": {},
            "metric_tree": json.loads(tree.read_text(encoding="utf-8")) if tree.is_file() else None,
            "catalog": {
                "custom_themes": catalog._load_bucket("themes"),
                "components": catalog._load_bucket("components"),
            },
        }

    @api.post("/canvas/create")
    def create(project_id: str):
        pm = page(project_id)
        with changes.database(pm.project, write=True):
            if pm.project.page_path.exists():
                raise RevisionConflict("看板已经存在，请重新载入。")
            return pm.init_page(template="monitor", theme="exec_brief")

    @api.patch("/canvas/info")
    def update_info(project_id: str, body: CanvasInfo):
        pm = page(project_id)
        with changes.database(pm.project, write=True):
            if changes.metadata_revision(pm._load_page()) != body.metadata_revision:
                raise RevisionConflict("看板信息已变更，请重新打开并核对。")
            if not body.title.strip():
                raise HarnessError("看板标题不能为空。")
            return pm.set_meta(**body.model_dump(exclude={"metadata_revision"}))

    @api.get("/changes/check")
    def manifest(project_id: str):
        # Native watchers also see our own atomic replacements. Avoid a full
        # overview (prompt, catalog, DuckDB, memory) until a direct edit differs.
        spec = page(project_id)._load_page_or_none()
        rev = changes.revisions(spec)
        return {"revisions": rev, "order": list(rev), "metadata_revision": changes.metadata_revision(spec)}

    @api.get("/widgets/{widget_id}")
    def read(project_id: str, widget_id: str):
        return changes.get_widget(page(project_id), widget_id)

    @api.patch("/widgets/{widget_id}")
    def patch(project_id: str, widget_id: str, body: Mutation):
        try:
            return changes.edit(
                page(project_id),
                widget_id,
                body.patch,
                revision=body.revision,
                filters=body.active_global_filters,
                replace=body.replace,
            )
        except ValidationError as e:
            raise HarnessError(str(e)) from e

    @api.post("/widgets")
    def insert(project_id: str, body: Insert):
        try:
            return changes.edit(
                page(project_id),
                "w_" + uuid.uuid4().hex,
                body.spec,
                create=True,
                filters=body.active_global_filters,
            )
        except ValidationError as e:
            raise HarnessError(str(e)) from e

    @api.delete("/widgets/{widget_id}")
    def delete(project_id: str, widget_id: str, revision: str):
        pm = page(project_id)
        with changes.database(pm.project, write=True):
            item = changes.get_widget(pm, widget_id)
            changes.check_revision(item["widget"], revision)
            if len(item["revisions"]) > 1:
                raise RevisionConflict("删除含子项的卡片需确认整棵子树。")
            return pm.delete_widget(widget_id=widget_id)

    @api.post("/widgets/tree")
    def tree_edit(project_id: str, body: TreeEdit):
        return changes.tree_edit(page(project_id), **body.model_dump())

    @api.post("/widgets/reorder")
    def reorder(project_id: str, body: Move):
        return changes.move(page(project_id), body.widget_id, body.target, body.revision, body.after)

    @api.get("/relations/{name}/schema")
    def schema(project_id: str, name: str):
        try:
            with open_project_db(ws.get_project(project_id), read_only=True, attach_scratch=True) as con:
                return {"columns": get_relation_schema(con, name)}
        except Exception as exc:
            raise HarnessError(f"读取字段失败：{exc}") from exc

    @api.post("/changes/undo")
    def undo(project_id: str, body: History = History()):
        return changes.replay(page(project_id), group=body.group_id)

    @api.post("/changes/redo")
    def redo(project_id: str):
        return changes.replay(page(project_id), redo=True)

    @api.get("/changes/stream")
    async def events(project_id: str, request: Request, after: int = 0):
        project = ws.get_project(project_id)

        async def stream():
            cursor = int(request.headers.get("last-event-id") or after)
            idle = 0
            while not await request.is_disconnected():
                batch = await asyncio.to_thread(changes.feed, project, cursor)
                if batch["events"] or batch.get("reset"):
                    cursor = batch["cursor"]
                    idle = 0
                    batch["history"] = await asyncio.to_thread(changes.history_state, project)
                    yield f"id: {cursor}\ndata: {json.dumps(batch, ensure_ascii=False)}\n\n"
                elif idle % 60 == 0:
                    yield ": ready\n\n"
                idle += 1
                await asyncio.sleep(0.18)

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache"},
        )

    return api
