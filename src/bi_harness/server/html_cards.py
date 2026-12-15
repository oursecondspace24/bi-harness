"""Explicit operations for one HTML card on one document, never generic URL forwarding."""

import uuid
from typing import Any, Literal

import duckdb
from fastapi import APIRouter
from pydantic import BaseModel, Field, ValidationError

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import RevisionConflict
from bi_harness.page import changes, documents, html_data, models
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import QuerySpec


class CardCall(BaseModel):
    card_id: str
    card_revision: str = Field(min_length=1)
    op: Literal["board", "node", "query", "model", "dataset", "view", "update", "create", "tree"]
    args: dict[str, Any] = Field(default_factory=dict)
    filters: dict[str, Any] = Field(default_factory=dict)


def handle(ws, d, db, body):
    pm = PageManager(ws, d)
    card = changes.get_widget(pm, body.card_id)
    if card["widget"]["type"] != "html" or card["revision"] != body.card_revision:
        raise RevisionConflict("HTML 卡片已变更")
    op, args = body.op, body.args
    if op == "node":
        return changes.get_widget(pm, args.get("id") or body.card_id)
    if op == "board":
        page = pm._load_page()
        return {
            "title": page["title"],
            "widgets": page["widgets"],
            "filters": body.filters,
            "revision": documents.info(d)["revision"],
        }
    if op == "model":
        model = models.describe(d)
        return {k: model[k] for k in ("relations", "views", "datasets", "missing", "revision", "data_date")}
    if op == "query":
        query = QuerySpec.model_validate(args["query"]).model_dump(exclude_none=True)
        query["limit"] = min(10000, max(1, query.get("limit", 10000)))
        filters = args.get("filters", body.filters)
        if not isinstance(filters, dict):
            raise HarnessError("筛选值无效")
        return pm.query_widget_data(body.card_id, filters, candidate={"type": "html", "query": query})
    if not isinstance(args.get("revision"), str) or not args["revision"]:
        raise RevisionConflict("写入需要传入当前版本")
    if op in ("dataset", "view"):
        return html_data.modify(ws, d, db, op, args)
    if op == "tree":
        return changes.tree_edit(
            pm,
            args["action"],
            args["id"],
            args["revision"],
            parent_id=args.get("parent_id"),
            index=args.get("index"),
            subtree_revision=args.get("subtree_revision"),
        )
    if op == "create":
        if documents.info(d)["revision"] != args["revision"]:
            raise RevisionConflict("看板已变更")
        spec = args["spec"]
        return changes.edit(pm, spec.get("id") or "w_" + uuid.uuid4().hex, spec, create=True, filters=body.filters)
    return changes.edit(pm, args["id"], args["patch"], revision=args["revision"], filters=body.filters)


def router(ws):
    api = APIRouter()

    @api.post("/api/projects/{pid}/documents/{did}/html")
    def bridge(pid: str, did: str, body: CardCall):
        d = documents.document(ws.get_project(pid), did)
        try:
            with changes.database(d, write=True) as db:
                return {"value": handle(ws, d, db, body)}
        except (ValueError, KeyError, TypeError, AttributeError, ValidationError, duckdb.Error) as exc:
            raise HarnessError("HTML 卡片操作参数无效") from exc

    return api
