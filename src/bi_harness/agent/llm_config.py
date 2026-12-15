"""LLM provider configuration manager supporting imported local API settings,
persisted manual configuration (.bih_llm.json, gitignored), and environment variables.

Security invariants:
- Raw API keys / tokens are NEVER returned in public API responses or written to git-tracked files.
- Supports both Anthropic Messages (`/v1/messages`) and OpenAI Chat Completions (`/v1/chat/completions`).
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from bi_harness.core.errors import HarnessError
from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import Workspace

CLAUDE_SETTINGS_PATH = Path.home() / ".claude" / "settings.json"
LOCAL_LLM_CONFIG_FILE = ".bih_llm.json"
_registry_lock = threading.RLock()
EFFORTS = ("low", "medium", "high", "xhigh", "max")


def _advertised_vision(item):
    if not isinstance(item, dict):
        return {}
    for source in (item, item.get("capabilities"), item.get("architecture")):
        if not isinstance(source, dict):
            continue
        for key in ("vision", "supports_vision", "supports_image_input"):
            if isinstance(source.get(key), bool):
                return {"vision": source[key]}
        modalities = source.get("input_modalities")
        if isinstance(modalities, list) and modalities and all(isinstance(v, str) for v in modalities):
            return {"vision": any(v in ("image", "images", "image_url") for v in modalities)}
    return {}


def supports_images(cfg) -> bool | None:
    """Unknown proxies may still accept images. Never guess from a model's display name."""
    pid = {"env": "default", "claude_code": "claude"}.get(cfg.source, cfg.source)
    path = _provider_file().with_name("model_vision.json")
    return json.loads(path.read_text("utf8")).get(pid, {}).get(cfg.model) if path.is_file() else None


def _advertised_efforts(item):
    """Prefer explicit levels, never infer them from presence of a model id or a bare true flag."""
    if not isinstance(item, dict):
        return {}
    caps = item.get("capabilities")
    for source in (item, caps if isinstance(caps, dict) else {}):
        for key in ("supported_reasoning_efforts", "reasoning_efforts", "effort_levels"):
            if isinstance(levels := source.get(key), list):
                return {"efforts": [level for level in EFFORTS if level in levels]}
        if source.get("supports_reasoning_effort") is False or source.get("reasoning") is False:
            return {"efforts": []}
    return {}


@dataclass
class ResolvedLLMConfig:
    api_key: str
    base_url: str
    model: str
    protocol: str  # "anthropic" | "openai"
    source: str  # "override" | "claude_code" | "manual" | "env"


def _mask_secret(secret: str) -> str:
    if not secret:
        return ""
    if len(secret) <= 8:
        return "*" * len(secret)
    return "••••••••"


def _clean_model_slug(raw_model: str) -> str:
    """Strip Claude Code UI context-window tags like `[1m]` that the raw proxy rejects."""
    return re.sub(r"\[\d+[kKmM]\]$", "", raw_model.strip()).strip()


def read_claude_code_preset(settings_path: Path | None = None) -> dict[str, Any]:
    """Read Claude Code local proxy config from ~/.claude/settings.json (never logs secret)."""
    fp = settings_path or CLAUDE_SETTINGS_PATH
    if not fp.exists():
        return {"available": False, "base_url": "", "api_key": "", "default_model": "", "models": []}
    try:
        raw = json.loads(fp.read_text(encoding="utf-8"))
    except Exception:
        return {"available": False, "base_url": "", "api_key": "", "default_model": "", "models": []}

    if not isinstance(raw, dict):
        return {"available": False, "base_url": "", "api_key": "", "default_model": "", "models": []}
    env = raw["env"] if isinstance(raw.get("env"), dict) else {}
    managed = raw["codex_mixin_managed"] if isinstance(raw.get("codex_mixin_managed"), dict) else {}
    base_url = str(env.get("ANTHROPIC_BASE_URL") or managed.get("base_url") or "").strip().rstrip("/")
    auth_token = str(env.get("ANTHROPIC_AUTH_TOKEN") or env.get("ANTHROPIC_API_KEY") or "").strip()
    default_model = _clean_model_slug(str(raw.get("model") or env.get("ANTHROPIC_MODEL") or managed.get("model") or ""))

    picker = raw.get("modelPicker")
    picker_opts = picker.get("options") if isinstance(picker, dict) else None
    models: list[dict[str, str]] = []
    seen: set[str] = set()
    for opt in picker_opts if isinstance(picker_opts, list) else []:
        if isinstance(opt, dict) and opt.get("model"):
            mid = _clean_model_slug(str(opt["model"]))
            if mid and mid not in seen:
                seen.add(mid)
                models.append(
                    {
                        "id": mid,
                        "label": str(opt.get("label") or mid),
                        "description": str(opt.get("description") or ""),
                    }
                )
    if default_model and default_model not in seen:
        models.insert(0, {"id": default_model, "label": default_model, "description": "Claude Code default"})

    return {
        "available": bool(base_url and auth_token),
        "base_url": base_url,
        "api_key": auth_token,
        "default_model": default_model or (models[0]["id"] if models else ""),
        "models": models,
        "protocol": "anthropic",
    }


def _saved_config_path(workspace: Workspace | None) -> Path | None:
    if workspace is None:
        return None
    return workspace.data_dir / LOCAL_LLM_CONFIG_FILE


def load_saved_llm_settings(workspace: Workspace | None) -> dict[str, Any]:
    fp = _saved_config_path(workspace)
    if not fp or not fp.exists():
        return {}
    try:
        settings = json.loads(fp.read_text(encoding="utf-8"))
        return settings if isinstance(settings, dict) else {}
    except Exception:
        return {}


def import_claude_code_settings(workspace: Workspace, *, force: bool = False) -> dict[str, Any]:
    """Copy Claude Code's current endpoint and credential into BI Harness's local config."""
    saved = load_saved_llm_settings(workspace)
    if not force and saved.get("api_key") and saved.get("base_url"):
        return get_public_llm_status(workspace)
    preset = read_claude_code_preset()
    if not preset["available"]:
        raise HarnessError("未检测到 Claude Code 的 API 地址与凭证配置。")
    return save_llm_settings(
        workspace,
        {
            "mode": "manual",
            "protocol": "anthropic",
            "base_url": preset["base_url"],
            "api_key": preset["api_key"],
            "model": preset["default_model"],
            "custom_models": [m["id"] for m in preset["models"]],
        },
    )


def _ensure_local_api_import(workspace: Workspace | None) -> dict[str, Any]:
    saved = load_saved_llm_settings(workspace)
    if saved.get("api_key") and saved.get("base_url"):
        return saved
    if saved and saved.get("mode") not in (None, "claude_code"):
        return saved
    if workspace is not None and read_claude_code_preset()["available"]:
        import_claude_code_settings(workspace, force=True)
        return load_saved_llm_settings(workspace)
    return saved


def _selection(saved: dict[str, Any], mode: str) -> tuple[str, str]:
    """Read a per-source preference, falling back to 3.0's active selection only for its owner."""
    active = saved.get("mode", "manual") == mode
    model = saved.get(f"{mode}_model", saved.get("model") if active else "")
    protocol = saved.get(f"{mode}_protocol", saved.get("protocol") if active else "")
    if protocol not in ("openai", "anthropic"):
        protocol = "anthropic" if mode == "claude_code" else "openai"
    return str(model or ""), protocol


def save_llm_settings(workspace: Workspace, payload: dict[str, Any]) -> dict[str, Any]:
    """Persist user LLM preference to gitignored .bih_llm.json (preserving existing key if omitted)."""
    existing = load_saved_llm_settings(workspace)
    mode = "manual"

    previous_model, previous_protocol = _selection(existing, mode)
    protocol = str(payload.get("protocol") or previous_protocol).strip()
    if protocol not in ("anthropic", "openai"):
        protocol = "openai"

    model = _clean_model_slug(str(payload.get("model") if payload.get("model") is not None else previous_model))
    manual_base_url = (
        str(payload.get("base_url") if payload.get("base_url") is not None else existing.get("base_url") or "")
        .strip()
        .rstrip("/")
    )

    incoming_key = payload.get("api_key")
    if incoming_key is not None and str(incoming_key).strip():
        manual_api_key = str(incoming_key).strip()
    elif payload.get("clear_api_key"):
        manual_api_key = ""
    else:
        manual_api_key = str(existing.get("api_key") or "")

    custom_models = payload.get("custom_models")
    if mode != "manual" or not isinstance(custom_models, list):
        custom_models = existing.get("custom_models") or []
    clean_custom = [str(m).strip() for m in custom_models if str(m).strip()]

    saved = {
        "mode": mode,
        "protocol": protocol,
        "base_url": manual_base_url,
        "api_key": manual_api_key,
        "model": model,
        "custom_models": clean_custom[:100],
    }
    saved["manual_model"], saved["manual_protocol"] = model, protocol
    fp = _saved_config_path(workspace)
    assert fp is not None
    replace_json(fp, saved)
    try:
        os.chmod(fp, 0o600)
    except OSError:
        pass
    return get_public_llm_status(workspace)


def resolve_effective_llm_config(
    workspace: Workspace | None = None,
    override: dict[str, Any] | None = None,
) -> ResolvedLLMConfig | None:
    """Resolve effective LLM configuration: runtime override -> saved .bih_llm.json -> env."""
    ov = override or {}
    saved = _ensure_local_api_import(workspace)
    manual_model, manual_protocol = _selection(saved, "manual")
    if pid := ov.get("provider_id"):
        if pid in ("claude", "manual"):
            if not saved.get("api_key"):
                return None
            ov = {"mode": "manual", "model": ov.get("model") or manual_model}
        elif pid != "default":
            provider = providers().get(pid)
            if not provider:
                return None
            return ResolvedLLMConfig(
                provider["api_key"],
                provider["base_url"],
                ov.get("model") or provider["model"],
                provider["protocol"],
                pid,
            )
    mode = str(ov.get("mode") or saved.get("mode") or "manual").strip()
    if pid == "default":
        mode = "env"

    # 1. Explicit full override (e.g. from test button or per-request manual config)
    if ov.get("api_key") and ov.get("base_url"):
        proto = str(ov.get("protocol") or "openai").strip()
        if proto not in ("anthropic", "openai"):
            proto = "openai"
        return ResolvedLLMConfig(
            api_key=str(ov["api_key"]).strip(),
            base_url=str(ov["base_url"]).strip().rstrip("/"),
            model=str(ov.get("model") or manual_model or "gpt-4o-mini").strip(),
            protocol=proto,
            source="override",
        )

    # 2. Persisted API configuration in .bih_llm.json.
    manual_key = str(ov.get("api_key") or saved.get("api_key") or "").strip()
    manual_url = str(ov.get("base_url") or saved.get("base_url") or "").strip().rstrip("/")
    if manual_key and mode != "env":
        proto = str(ov.get("protocol") or manual_protocol).strip()
        if proto not in ("anthropic", "openai"):
            proto = "openai"
        return ResolvedLLMConfig(
            api_key=manual_key,
            base_url=manual_url
            or ("https://api.anthropic.com/v1" if proto == "anthropic" else "https://api.openai.com/v1"),
            model=str(ov.get("model") or manual_model or "gpt-4o-mini").strip(),
            protocol=proto,
            source="manual",
        )

    if ov.get("mode") == "manual":
        return None
    # 3. Environment variable fallback
    env_key = (
        os.environ.get("BIH_LLM_API_KEY")
        or os.environ.get("OPENAI_API_KEY")
        or os.environ.get("ANTHROPIC_API_KEY")
        or ""
    )
    if env_key:
        env_proto = os.environ.get("BIH_LLM_PROTOCOL") or (
            "anthropic" if os.environ.get("ANTHROPIC_API_KEY") and not os.environ.get("OPENAI_API_KEY") else "openai"
        )
        anth = env_proto == "anthropic"
        env_url = (
            os.environ.get("BIH_LLM_BASE_URL")
            or os.environ.get("ANTHROPIC_BASE_URL" if anth else "OPENAI_BASE_URL")
            or ("https://api.anthropic.com/v1" if anth else "https://api.openai.com/v1")
        ).rstrip("/")
        env_model = str(
            ov.get("model")
            or os.environ.get("BIH_LLM_MODEL")
            or os.environ.get("ANTHROPIC_MODEL" if anth else "OPENAI_MODEL")
            or ("claude-sonnet-4-6" if anth else "gpt-4o-mini")
        ).strip()
        return ResolvedLLMConfig(
            api_key=env_key,
            base_url=env_url,
            model=env_model,
            protocol=env_proto if env_proto in ("anthropic", "openai") else "openai",
            source="env",
        )

    # Named profiles also back /btw, compaction and status, not just normal chat.
    if not ov.get("mode") and not ov.get("provider_id") and (items := providers()):
        return resolve_effective_llm_config(workspace, {**ov, "provider_id": next(iter(items))})
    return None


def get_public_llm_status(workspace: Workspace | None = None) -> dict[str, Any]:
    """Return frontend-safe LLM status & model catalog (NEVER includes raw secrets)."""
    saved = _ensure_local_api_import(workspace)
    eff = resolve_effective_llm_config(workspace)
    mode = "manual"
    manual_model, manual_protocol = _selection(saved, "manual")
    return {
        "configured": bool(eff and eff.model),
        "active_source": eff.source if eff else None,
        "mode": mode,
        "protocol": eff.protocol if eff else str(saved.get("protocol") or "anthropic"),
        "model": eff.model if eff else str(saved.get("model") or ""),
        "manual": {
            "base_url": str(saved.get("base_url") or ""),
            "has_api_key": bool(saved.get("api_key")),
            "key_hint": _mask_secret(str(saved.get("api_key") or "")),
            "protocol": manual_protocol,
            "model": manual_model,
            "custom_models": saved.get("custom_models") or [],
        },
    }


def _normalize_models_url(base_url: str) -> str:
    b = base_url.rstrip("/")
    if b.endswith("/v1"):
        return f"{b}/models"
    return f"{b}/v1/models"


async def fetch_remote_models(
    workspace: Workspace | None = None,
    override: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Query `/v1/models` on the configured endpoint and return normalized model choices."""
    cfg = resolve_effective_llm_config(workspace, override)
    if cfg is None:
        return {"ok": False, "models": [], "error": "尚未配置可用的 API 凭证。"}
    url = _normalize_models_url(cfg.base_url)
    headers = {"Authorization": f"Bearer {cfg.api_key}"}
    if cfg.protocol == "anthropic":
        headers.update({"x-api-key": cfg.api_key, "anthropic-version": "2023-06-01"})
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
            body = resp.json()
        raw_list = body.get("data") if isinstance(body, dict) else (body if isinstance(body, list) else [])
        models: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in raw_list or []:
            mid = (
                str(item.get("id") or item.get("model") or "").strip() if isinstance(item, dict) else str(item).strip()
            )
            if mid and mid not in seen:
                seen.add(mid)
                models.append(
                    {
                        "id": mid,
                        "label": str(item.get("display_name") or item.get("name") or mid)
                        if isinstance(item, dict)
                        else mid,
                        "description": str(item.get("owned_by") or "remote /v1/models")
                        if isinstance(item, dict)
                        else "",
                        **_advertised_efforts(item),
                        **_advertised_vision(item),
                    }
                )
        return {"ok": True, "url": url, "count": len(models), "models": models}
    except Exception as exc:
        return {"ok": False, "url": url, "models": [], "error": str(exc)}


def output_limit(cfg, tokens: int) -> dict[str, int]:
    """Newer Chat Completions models count reasoning and response tokens together."""
    if cfg.protocol == "openai" and re.match(r"^(?:o[134]|gpt-5)(?:[.-]|$)", cfg.model.lower()):
        return {"max_completion_tokens": tokens}
    return {"max_tokens": tokens}


async def test_llm_connection(
    workspace: Workspace | None = None,
    override: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Send a minimal 1-turn ping to verify endpoint connectivity, protocol, and selected model."""
    cfg = resolve_effective_llm_config(workspace, override)
    if cfg is None:
        return {"ok": False, "error": "尚未配置可用的 API 凭证。"}

    t0 = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            if cfg.protocol == "anthropic":
                base = cfg.base_url.rstrip("/")
                url = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
                resp = await client.post(
                    url,
                    headers={
                        "x-api-key": cfg.api_key,
                        "Authorization": f"Bearer {cfg.api_key}",
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        **output_limit(cfg, 32),
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                blocks = data.get("content") or []
                reply = "".join(
                    str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
            else:
                base = cfg.base_url.rstrip("/")
                url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
                resp = await client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {cfg.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        **output_limit(cfg, 32),
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                reply = str((data.get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()

        ms = round((time.perf_counter() - t0) * 1000)
        return {
            "ok": True,
            "protocol": cfg.protocol,
            "model": cfg.model,
            "source": cfg.source,
            "base_url": cfg.base_url,
            "latency_ms": ms,
            "reply_preview": reply[:120],
        }
    except Exception as exc:
        ms = round((time.perf_counter() - t0) * 1000)
        return {
            "ok": False,
            "protocol": cfg.protocol,
            "model": cfg.model,
            "source": cfg.source,
            "base_url": cfg.base_url,
            "latency_ms": ms,
            "error": str(exc)[:400],
        }


def _provider_file():
    from bi_harness.core.global_config import get_bih_home

    return get_bih_home() / "providers.json"


def providers():
    path = _provider_file()
    return json.loads(path.read_text("utf8")) if path.exists() else {}


def model_ref(ref):
    pid, sep, model = ref.partition("::")
    return {"provider_id": pid, "model": model} if sep else {"model": ref}


def context_window_ref(cfg: ResolvedLLMConfig | None) -> str | None:
    """Return the local context-window override key for a resolved provider/model."""
    if cfg is None or cfg.source == "override":
        return None
    provider_id = {"env": "default", "claude_code": "manual"}.get(cfg.source, cfg.source)
    return f"{provider_id}::{cfg.model}" if provider_id and cfg.model else None


def check_effort(value):
    if value not in ("default", *EFFORTS):
        raise HarnessError("不支持的思考强度")
    return value


def _overrides():
    path = _provider_file().with_name("efforts.json")
    return json.loads(path.read_text("utf8")) if path.is_file() else {}


def _thinking_mode(model):
    if re.search(r"claude-(?:opus|sonnet)-4[.-][6-9](?:-|$)", model.lower()):
        return "adaptive"
    if re.search(r"claude-(?:3[.-]7|(?:sonnet|opus|haiku)-4)(?:-|$)", model.lower()):
        return "budget"
    return None


def allowed_efforts(protocol, model, provider_id, overrides=None, advertised=None):
    """A /models listing alone does not imply any reasoning API support."""
    if overrides is None:
        overrides = _overrides()
    key = f"{protocol}:{provider_id}::{model}"
    if key in overrides:
        return overrides[key]
    if advertised is None:
        path = _provider_file().with_name("model_efforts.json")
        advertised = json.loads(path.read_text("utf8")) if path.is_file() else {}
    if model in advertised.get(provider_id, {}):
        return advertised[provider_id][model]
    mid = model.lower()
    if protocol == "openai":
        if re.match(r"^gpt-5\.[2-9](?:-|$)", mid) and not re.search(r"-(chat|pro)(-|$)", mid):
            return list(EFFORTS[:4])
        if re.match(r"^(?:o[134]|gpt-5(?:\.1)?)(?:-|$)", mid) and not re.search(r"-(chat|pro|preview)(-|$)", mid):
            return list(EFFORTS[:3])
    elif protocol == "anthropic" and (mode := _thinking_mode(mid)):
        if mode == "budget":
            return list(EFFORTS[:4])
        if "opus" in mid:
            return list(EFFORTS) if re.search(r"4[.-][7-9]", mid) else [*EFFORTS[:3], "max"]
        return list(EFFORTS[:3])
    return []


def save_efforts(ws, ref: str, levels: list[str] | None):
    with _registry_lock:
        parsed = model_ref(ref)
        pid, model = parsed.get("provider_id"), parsed["model"]
        provider = next(
            (p for p in catalog(ws, with_capabilities=True) if p["id"] == pid and model in p["models"]), None
        )
        if not provider:
            raise HarnessError("请选择已配置的服务商和模型")
        if levels is not None and any(level not in EFFORTS for level in levels):
            raise HarnessError("无效的强度档位")
        protocol = provider["protocol"]
        key = f"{protocol}:{ref}"
        overrides = _overrides()
        if levels is None:
            overrides.pop(key, None)
        else:
            overrides[key] = [level for level in EFFORTS if level in levels]
        replace_json(_provider_file().with_name("efforts.json"), overrides)
        return {"ref": ref, "levels": allowed_efforts(protocol, model, pid, overrides)}


def effort_parameters(cfg, level: str):
    """Build a protocol-specific request without assuming all compatible APIs support it."""
    pid = {"env": "default", "claude_code": "claude"}.get(cfg.source, cfg.source)
    supported = allowed_efforts(cfg.protocol, cfg.model, pid)
    if check_effort(level) == "default" or level not in supported:
        return {}
    if cfg.protocol == "openai":
        return {"reasoning_effort": level}
    if _thinking_mode(cfg.model) == "budget":
        budget = {"low": 1024, "medium": 4096, "high": 8192, "xhigh": 16384, "max": 24576}[level]
        return {"thinking": {"type": "enabled", "budget_tokens": budget}, "max_tokens": 4096 + budget}
    return {"thinking": {"type": "adaptive"}, "output_config": {"effort": level}}


def save_provider(payload):
    with _registry_lock:
        return _save_provider(payload)


def _save_provider(payload):
    from uuid import uuid4

    from bi_harness.core.errors import HarnessError

    items = providers()
    pid = payload.get("id") or uuid4().hex
    if not re.fullmatch("[a-f0-9]{32}", pid):
        raise HarnessError("无效服务商")
    if payload.get("remove"):
        items.pop(pid, None)
    else:
        old = items.get(pid, {})
        item = {
            key: str(payload.get(key) or old.get(key) or "").strip()
            for key in ("name", "protocol", "api_key", "base_url", "model")
        }
        if item["protocol"] not in ("anthropic", "openai") or not all(item.values()):
            raise HarnessError("请填写服务商名称、协议、地址、密钥和模型")
        if not item["base_url"].startswith(("http://", "https://")):
            raise HarnessError("API 地址无效")
        item["models"] = list(dict.fromkeys([item["model"], *payload.get("models", old.get("models", []))]))
        items[pid] = item
    replace_json(_provider_file(), items)
    _provider_file().chmod(0o600)
    return {"id": pid}


def cache_models(pid, models):
    with _registry_lock:
        names = {m["id"]: m["label"] for m in models if isinstance(m, dict) and m.get("label")}
        levels = {m["id"]: m["efforts"] for m in models if isinstance(m, dict) and "efforts" in m}
        vision = {m["id"]: m["vision"] for m in models if isinstance(m, dict) and "vision" in m}
        models = [m["id"] if isinstance(m, dict) else m for m in models]
        for filename, data in (
            ("model_names.json", names),
            ("model_efforts.json", levels),
            ("model_vision.json", vision),
        ):
            path = _provider_file().with_name(filename)
            cached = json.loads(path.read_text("utf8")) if path.is_file() else {}
            cached[pid] = data
            replace_json(path, cached)
        if pid in providers():
            _save_provider({"id": pid, "models": models})
            return
        path = _provider_file().with_name("models.json")
        cached = json.loads(path.read_text("utf8")) if path.is_file() else {}
        cached[pid] = models
        replace_json(path, cached)


def catalog(ws, *, with_capabilities=False):
    status = get_public_llm_status(ws)
    items = []
    if status["active_source"] == "env":
        items.append({"id": "default", "name": "默认接口", "models": [status["model"]]})
    m = status["manual"]
    if m["has_api_key"]:
        items.append(
            {
                "id": "manual",
                "name": "默认 API",
                "models": list(dict.fromkeys([m["model"], *m["custom_models"]])),
            }
        )
    path = _provider_file().with_name("models.json")
    cached = json.loads(path.read_text("utf8")) if path.is_file() else {}
    active = {"env": "default"}.get(status["active_source"], status["active_source"])
    for item in items:
        selected = [status["model"]] if item["id"] == active else []
        item["models"] = list(dict.fromkeys(filter(None, [*selected, *item["models"], *cached.get(item["id"], [])])))
    items.sort(key=lambda item: item["id"] != active)
    items += [
        {"id": k, "name": v["name"], "models": v["models"], "protocol": v["protocol"], "base_url": v["base_url"]}
        for k, v in providers().items()
    ]
    if with_capabilities:
        from bi_harness.agent.compactor import get_model_context_window
        from bi_harness.core.global_config import load_model_context_windows

        labels_path = _provider_file().with_name("model_names.json")
        names = json.loads(labels_path.read_text("utf8")) if labels_path.is_file() else {}
        levels_path = _provider_file().with_name("model_efforts.json")
        advertised = json.loads(levels_path.read_text("utf8")) if levels_path.is_file() else {}
        overrides = _overrides()
        context_overrides = load_model_context_windows()
        protocols = {"manual": m["protocol"], "default": status["protocol"]}
        for item in items:
            pid = item["id"]
            labels = {}
            item["display_names"] = {**labels, **names.get(pid, {})}
            protocol = item["protocol"] = item.get("protocol") or protocols[pid]
            item["efforts"] = {
                mid: allowed_efforts(protocol, mid, pid, overrides, advertised) for mid in item["models"]
            }
            item["effort_overrides"] = {
                mid: overrides[f"{protocol}:{pid}::{mid}"]
                for mid in item["models"]
                if f"{protocol}:{pid}::{mid}" in overrides
            }
            item["context_windows"] = {
                mid: context_overrides.get(f"{pid}::{mid}", get_model_context_window(mid))
                for mid in item["models"]
            }
            item["context_window_overrides"] = {
                mid: context_overrides[f"{pid}::{mid}"]
                for mid in item["models"]
                if f"{pid}::{mid}" in context_overrides
            }
    return items


async def benchmark(ws, ref):
    """Stream a bounded synthetic prompt, never project data. No automatic invocation."""
    from bi_harness.core.workspace import utc_now_iso

    cfg = resolve_effective_llm_config(ws, model_ref(ref))
    if not cfg:
        return {"ok": False, "error": "接口未配置"}
    anth = cfg.protocol == "anthropic"
    url = _normalize_models_url(cfg.base_url).removesuffix("models") + ("messages" if anth else "chat/completions")
    headers = {"Authorization": f"Bearer {cfg.api_key}"}
    if anth:
        headers.update({"x-api-key": cfg.api_key, "anthropic-version": "2023-06-01"})
    body = {
        "model": cfg.model,
        **output_limit(cfg, 64),
        "stream": True,
        "messages": [{"role": "user", "content": "Count from 1 to 20, separated by spaces. No explanation."}],
    }
    first = None
    last = None
    count = None
    length = 0
    start = time.perf_counter()
    try:
        async with (
            httpx.AsyncClient(timeout=30) as client,
            client.stream("POST", url, json=body, headers=headers) as resp,
        ):
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line.startswith("data:"):
                    continue
                raw = line[5:].strip()
                if raw == "[DONE]":
                    break
                if not raw:
                    continue
                ev = json.loads(raw)
                usage = ev.get("usage") or {}
                count = usage.get("output_tokens") or usage.get("completion_tokens") or count
                delta = (
                    ev.get("delta", {}).get("text")
                    if anth
                    else ((ev.get("choices") or [{}])[0].get("delta") or {}).get("content")
                )
                if delta:
                    last = time.perf_counter()
                    first = first or last
                    length += len(delta)
        if not first:
            return {"ok": False, "error": "未收到流式正文"}
        return {
            "ok": True,
            "model": ref,
            "at": utc_now_iso(),
            "latency_ms": round((time.perf_counter() - start) * 1000),
            "ttft_ms": round((first - start) * 1000),
            "tokens_per_sec": round((count - 1) / (last - first), 1) if count and last > first else None,
            "chars": length,
        }
    except (ValueError, httpx.HTTPError) as exc:
        return {"ok": False, "error": type(exc).__name__}
