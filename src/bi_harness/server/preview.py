"""Ephemeral Studio preview RPC. Only the approving window holds the instance secret."""

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field

from bi_harness.agent.preview import PreviewTurn, active
from bi_harness.core.errors import HarnessError


class Binding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str
    session_id: str
    document_id: str
    job_id: str
    instance: str = Field(min_length=32, max_length=64)

    def turn(self) -> PreviewTurn:
        current = active.get(self.job_id)
        if not current or any(getattr(self, k) != v for k, v in current.scope.items()):
            raise HarnessError("预览已切换，请在原会话中打开对应的看板。")
        return current


class Reply(Binding):
    error: str = Field(default="", max_length=240)
    png: str = Field(default="", max_length=16 * 1024 * 1024)
    details: dict = Field(default_factory=dict)


def preview_router() -> APIRouter:
    router = APIRouter(prefix="/api/preview")

    @router.post("/grant/{approval_id}")
    async def grant(approval_id: str, body: Binding):
        body.turn().grant(approval_id, body.instance)
        return {"ok": True}

    @router.post("/revoke")
    async def revoke(body: Binding):
        turn = body.turn()
        if turn.instance != body.instance:
            raise HarnessError("不是授权预览窗口。")
        turn.close()
        return {"ok": True}

    @router.post("/claim/{request_id}")
    async def claim(request_id: str, body: Binding):
        return body.turn().claim(body.instance, request_id)

    @router.post("/complete/{request_id}")
    async def complete(request_id: str, body: Reply):
        body.turn().complete(body.instance, request_id, {"error": body.error, "png": body.png, "details": body.details})
        return {"ok": True}

    return router
