"""Chat composer model capabilities and lazy project path mentions."""

from fastapi import APIRouter, Query
from pydantic import BaseModel, StrictInt

from bi_harness.agent.llm_config import save_efforts
from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import load_model_context_windows, save_model_context_window
from bi_harness.fs.manager import DirectorySandbox


class EffortRequest(BaseModel):
    ref: str
    levels: list[str] | None
    default_effort: str | None = None


class ContextWindowRequest(BaseModel):
    ref: str
    tokens: StrictInt | None


def router(ws):
    api = APIRouter(prefix="/api")

    @api.post("/llm/efforts")
    def configure(body: EffortRequest):
        return save_efforts(ws, body.ref, body.levels, body.default_effort)

    @api.get("/llm/context-windows")
    def context_windows():
        return {"overrides": load_model_context_windows()}

    @api.post("/llm/context-windows")
    def configure_context_window(body: ContextWindowRequest):
        ref = body.ref.strip()
        provider_id, separator, model_id = ref.partition("::")
        if (
            not separator
            or not provider_id.strip()
            or not model_id.strip()
            or len(ref) > 512
            or any(ord(char) < 32 for char in ref)
        ):
            raise HarnessError("请使用 provider::model 格式指定模型")
        if body.tokens is not None and body.tokens <= 0:
            raise HarnessError("上下文窗口必须是正整数，或传 null 恢复估算值")

        overrides = save_model_context_window(ref, body.tokens)
        from bi_harness.agent.compactor import get_model_context_window

        effective_tokens = get_model_context_window(model_id, model_ref=ref)
        return {
            "status": "ok",
            "ref": ref,
            "tokens": body.tokens,
            "effective_tokens": effective_tokens,
            "overrides": overrides,
        }

    @api.get("/projects/{pid}/mentions")
    def mentions(pid: str, q: str = Query("", max_length=256), limit: int = Query(20, ge=1, le=40)):
        return {"paths": DirectorySandbox(ws, ws.get_project(pid)).search_paths(q, limit)}

    return api
