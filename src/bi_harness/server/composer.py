"""Chat composer model capabilities and lazy project path mentions."""

from fastapi import APIRouter, Query
from pydantic import BaseModel

from bi_harness.agent.llm_config import save_efforts
from bi_harness.fs.manager import DirectorySandbox


class EffortRequest(BaseModel):
    ref: str
    levels: list[str] | None


def router(ws):
    api = APIRouter(prefix="/api")

    @api.post("/llm/efforts")
    def configure(body: EffortRequest):
        return save_efforts(ws, body.ref, body.levels)

    @api.get("/projects/{pid}/mentions")
    def mentions(pid: str, q: str = Query("", max_length=256), limit: int = Query(20, ge=1, le=40)):
        return {"paths": DirectorySandbox(ws, ws.get_project(pid)).search_paths(q, limit)}

    return api
