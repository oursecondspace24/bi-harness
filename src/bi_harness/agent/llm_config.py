"""BI Harness API configuration: local profiles, .bih_llm.json and environment variables.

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
    pid = "default" if cfg.source == "env" else cfg.source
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


def _advertised_window(item):
    """Only accept explicit context limits, never an output token limit."""
    if isinstance(item, dict):
        for source in (item, item.get("capabilities")):
            if not isinstance(source, dict):
                continue
            for key in ("context_window", "context_length", "max_context_length", "max_context_tokens"):
                tokens = source.get(key)
                if type(tokens) is int and 1024 <= tokens <= 2_000_000:
                    return {"context_window": tokens}
    return {}


def _model_options(raw_list, *, draft=False):
    """Normalize both a new discovery and its round trip through an unsaved editor."""
    if not isinstance(raw_list, list):
        raise HarnessError("服务商返回的模型列表格式不正确")
    models = []
    seen = set()
    for raw in raw_list:
        item = raw if isinstance(raw, dict) else {}
        mid = raw if isinstance(raw, str) else item.get("id") or item.get("model")
        if not isinstance(mid, str) or not (mid := mid.strip()) or mid in seen:
            continue
        seen.add(mid)
        if draft:
            label = item.get("label")
            efforts = _advertised_efforts({"effort_levels": item.get("efforts")})
        else:
            label = item.get("display_name") or item.get("name")
            efforts = _advertised_efforts(item)
        models.append(
            {
                "id": mid,
                "label": label if isinstance(label, str) and label else mid,
                "description": str(item.get("owned_by") or "remote /v1/models") if item else "",
                **efforts,
                **_advertised_vision(item),
                **_advertised_window(item),
            }
        )
    if raw_list and not models:
        raise HarnessError("服务商未返回有效的模型 ID")
    return models


@dataclass
class ResolvedLLMConfig:
    api_key: str
    base_url: str
    model: str
    protocol: str  # "anthropic" | "openai"
    source: str  # "override" | "manual" | "env" | named provider ID


def _mask_secret(secret: str) -> str:
    if not secret:
        return ""
    if len(secret) <= 8:
        return "*" * len(secret)
    return "••••••••"


def _clean_model_slug(raw_model: str) -> str:
    """Strip UI context-window tags like `[1m]` that the raw proxy rejects."""
    return re.sub(r"\[\d+[kKmM]\]$", "", raw_model.strip()).strip()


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


def _manual_selection(saved: dict[str, Any]) -> tuple[str, str]:
    """Keep legacy per-source preferences attached to the local API they belong to."""
    active = saved.get("mode", "manual") == "manual"
    model = saved.get("manual_model", saved.get("model") if active else "")
    protocol = saved.get("manual_protocol", saved.get("protocol") if active else "")
    if protocol not in ("openai", "anthropic"):
        protocol = "openai"
    return str(model or ""), protocol


def save_llm_settings(workspace: Workspace, payload: dict[str, Any]) -> dict[str, Any]:
    """Persist user LLM preference to gitignored .bih_llm.json (preserving existing key if omitted)."""
    with _registry_lock:
        return _save_llm_settings(workspace, payload)


def _is_local_base_url(url: str) -> bool:
    raw = str(url or "").strip()
    if not raw:
        return False
    try:
        import ipaddress
        from urllib.parse import urlparse

        parsed = urlparse(raw)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return False
        host = parsed.hostname.lower().strip("[]")
        if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".local"):
            return True
        try:
            ip = ipaddress.ip_address(host)
            return bool(ip.is_loopback or ip.is_private)
        except ValueError:
            return False
    except Exception:
        return False


def _is_manual_configured(saved: dict[str, Any]) -> bool:
    return bool(saved.get("api_key") or (_is_local_base_url(saved.get("base_url") or "") and saved.get("model")))


def llm_auth_headers(cfg: ResolvedLLMConfig, *, content_type: bool = False) -> dict[str, str]:
    headers: dict[str, str] = {}
    if content_type:
        headers["Content-Type"] = "application/json"
    if cfg.api_key:
        headers["Authorization"] = f"Bearer {cfg.api_key}"
    if cfg.protocol == "anthropic":
        headers["anthropic-version"] = "2023-06-01"
        if cfg.api_key:
            headers["x-api-key"] = cfg.api_key
    return headers


def _save_llm_settings(workspace: Workspace, payload: dict[str, Any]) -> dict[str, Any]:
    existing = load_saved_llm_settings(workspace)
    if "preferred_provider" in payload:
        pid = payload["preferred_provider"]
        if not isinstance(pid, str) or (pid != "manual" and pid not in providers()):
            raise HarnessError("服务商不存在，请刷新后重试")
        if pid == "manual" and not _is_manual_configured(existing):
            raise HarnessError("尚未配置自定义 API")
        # Change only the reference. Do not copy the profile's credentials,
        # or replace the saved manual connection when switching defaults.
        existing["preferred_provider"] = pid
        replace_json(workspace.data_dir / LOCAL_LLM_CONFIG_FILE, existing)
        return get_public_llm_status(workspace)
    previous_model, previous_protocol = _manual_selection(existing)
    protocol = str(payload.get("protocol") or previous_protocol).strip()
    if protocol not in ("anthropic", "openai"):
        protocol = "openai"

    model = _clean_model_slug(str(payload.get("model") if payload.get("model") is not None else previous_model))
    manual_base_url = (
        str(payload.get("base_url") if payload.get("base_url") is not None else existing.get("base_url") or "")
        .strip()
        .rstrip("/")
    )
    if manual_base_url and not manual_base_url.startswith(("http://", "https://")):
        raise HarnessError("API 地址无效")

    incoming_key = payload.get("api_key")
    if incoming_key is not None and str(incoming_key).strip():
        manual_api_key = str(incoming_key).strip()
    elif payload.get("clear_api_key"):
        manual_api_key = ""
    else:
        manual_api_key = str(existing.get("api_key") or "")

    endpoint_changed = (
        manual_base_url != str(existing.get("base_url") or "").strip().rstrip("/")
        or protocol != previous_protocol
    )
    models = None
    if "discovered_models" in payload and (manual_api_key or manual_base_url):
        models = _model_options(payload["discovered_models"], draft=True)
    elif existing and (endpoint_changed or manual_api_key != existing.get("api_key", "")):
        # Changing an endpoint or account invalidates the old remote catalog.
        models = []
    custom_models = payload.get("custom_models")
    if not isinstance(custom_models, list):
        custom_models = existing.get("custom_models") or []
    clean_custom = [str(m).strip() for m in custom_models if str(m).strip()]

    saved = {
        "mode": "manual",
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
    if models is not None:
        cache_models("manual", models)
    return get_public_llm_status(workspace)


def resolve_effective_llm_config(
    workspace: Workspace | None = None,
    override: dict[str, Any] | None = None,
) -> ResolvedLLMConfig | None:
    """Resolve effective LLM configuration: runtime override -> saved .bih_llm.json -> env."""
    ov = override or {}
    saved = load_saved_llm_settings(workspace)
    manual_model, manual_protocol = _manual_selection(saved)
    pid = ov.get("provider_id")
    if not any(ov.get(key) for key in ("provider_id", "mode", "base_url", "api_key", "protocol")):
        preferred = saved.get("preferred_provider")
        if isinstance(preferred, str) and preferred != "manual" and preferred in providers():
            pid = preferred
    if pid:
        # Old session and queue references resolve only against BI Harness's saved API.
        if pid in ("claude", "manual"):
            if not _is_manual_configured(saved):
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

    saved_url = str(saved.get("base_url") or "").strip().rstrip("/")
    saved_key = str(saved.get("api_key") or "").strip()
    ov_url = str(ov.get("base_url") or "").strip().rstrip("/")
    ov_key = str(ov.get("api_key") or "").strip()

    # 1. Explicit caller override (e.g. from test button, model discovery, or per-request manual config).
    # Never send a persisted API key to a different caller-supplied base_url.
    if ov_url:
        proto = str(ov.get("protocol") or manual_protocol or "openai").strip()
        if proto not in ("anthropic", "openai"):
            proto = "openai"
        if ov.get("clear_api_key"):
            effective_key = ""
        elif ov_key:
            effective_key = ov_key
        elif saved_url and ov_url == saved_url:
            effective_key = saved_key
        else:
            effective_key = ""
        return ResolvedLLMConfig(
            api_key=effective_key,
            base_url=ov_url,
            model=str(ov.get("model") or manual_model or "gpt-4o-mini").strip(),
            protocol=proto,
            source="override",
        )

    # 2. Persisted API configuration in .bih_llm.json.
    if mode != "env" and (ov_key or _is_manual_configured(saved)):
        proto = str(ov.get("protocol") or manual_protocol).strip()
        if proto not in ("anthropic", "openai"):
            proto = "openai"
        return ResolvedLLMConfig(
            api_key=ov_key or saved_key,
            base_url=saved_url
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
    saved = load_saved_llm_settings(workspace)
    eff = resolve_effective_llm_config(workspace)
    manual_model, manual_protocol = _manual_selection(saved)
    return {
        "configured": bool(eff and eff.model),
        "active_source": eff.source if eff else None,
        "mode": "manual",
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


def _check_response(data: Any) -> None:
    """Some compatible endpoints signal errors in a successful HTTP response or mid-stream."""
    if not isinstance(data, dict):
        raise HarnessError("服务商返回的响应格式不正确")
    if data.get("error") or data.get("type") == "error":
        raise HarnessError("服务商返回错误，请检查接口、模型及账户状态")


async def fetch_remote_models(
    workspace: Workspace | None = None,
    override: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Query `/v1/models` on the configured endpoint and return normalized model choices."""
    cfg = resolve_effective_llm_config(workspace, override)
    if cfg is None:
        return {"ok": False, "models": [], "error": "尚未配置可用的 API 凭证。"}
    url = _normalize_models_url(cfg.base_url)
    headers = llm_auth_headers(cfg)
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
            body = resp.json()
        if isinstance(body, dict):
            _check_response(body)
            body = body.get("data", body.get("models"))
        models = _model_options(body)
        if override and (pid := override.get("provider_id")):
            # A refresh can finish after the provider was removed or the
            # connection changed in a different window. Never publish stale data.
            with _registry_lock:
                if resolve_effective_llm_config(workspace, override) != cfg:
                    raise HarnessError("接口配置已更改，请重新刷新模型")
                cache_models(pid, models)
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
                    headers=llm_auth_headers(cfg, content_type=True),
                    json={
                        "model": cfg.model,
                        **output_limit(cfg, 32),
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                _check_response(data)
                blocks = data.get("content") or []
                reply = "".join(
                    str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
            else:
                base = cfg.base_url.rstrip("/")
                url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
                resp = await client.post(
                    url,
                    headers=llm_auth_headers(cfg, content_type=True),
                    json={
                        "model": cfg.model,
                        **output_limit(cfg, 32),
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                _check_response(data)
                reply = (data.get("choices") or [{}])[0].get("message", {}).get("content")

        if not isinstance(reply, str) or not reply.strip():
            raise HarnessError("接口已响应，但未收到模型回复，请检查模型和协议")
        ms = round((time.perf_counter() - t0) * 1000)
        return {
            "ok": True,
            "protocol": cfg.protocol,
            "model": cfg.model,
            "source": cfg.source,
            "base_url": cfg.base_url,
            "latency_ms": ms,
            "reply_preview": reply.strip()[:120],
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
    provider_id = "default" if cfg.source == "env" else cfg.source
    return f"{provider_id}::{cfg.model}" if provider_id and cfg.model else None


def check_effort(value):
    if value not in ("default", *EFFORTS):
        raise HarnessError("不支持的思考强度")
    return value


def _effort_settings():
    path = _provider_file().with_name("efforts.json")
    saved = json.loads(path.read_text("utf8")) if path.is_file() else {}
    # 3.2.8 and earlier store just an array. An empty array intentionally disables effort.
    return {key: {"levels": value} if isinstance(value, list) else value for key, value in saved.items()}


def _advertised_levels():
    path = _provider_file().with_name("model_efforts.json")
    return json.loads(path.read_text("utf8")) if path.is_file() else {}


def _thinking_mode(model):
    if re.search(r"claude-(?:opus|sonnet)-4[.-][6-9](?:-|$)", model.lower()):
        return "adaptive"
    if re.search(r"claude-(?:3[.-]7|(?:sonnet|opus|haiku)-4)(?:-|$)", model.lower()):
        return "budget"
    return None


def _known_efforts(protocol, model):
    mid = model.lower()
    if protocol == "openai":
        if re.match(r"^(?:o[134]|gpt-5(?:\.[1-9])?)(?:-|$)", mid) and not re.search(r"-(chat|pro|preview)(-|$)", mid):
            return list(EFFORTS[:4])
    elif protocol == "anthropic" and (mode := _thinking_mode(mid)):
        if mode == "budget":
            return list(EFFORTS[:4])
        if "opus" in mid:
            return list(EFFORTS)
        return list(EFFORTS[:4])
    return []


def _effort_options(protocol, model, pid, settings, advertised):
    """Keep explicit negatives separate from aliases with no capability declaration."""
    pref = settings.get(f"{protocol}:{pid}::{model}", {})
    levels = advertised.get(pid, {}).get(model)
    unverified = False
    if levels is None:
        levels = _known_efforts(protocol, model)
        if not levels:
            # These are opt-in request values, not a claim about the provider's capabilities.
            unverified = True
            levels = list(EFFORTS[:4])
    manual = pref.get("levels")
    choices = levels if manual is None else manual
    default = pref.get("default")
    return {
        "automatic": levels,
        "unverified": unverified,
        "levels": choices,
        "manual": manual is not None,
        "default": default if default in choices else "default",
    }


def save_efforts(ws, ref: str, levels: list[str] | None, default_effort: str | None = None):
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
        settings = _effort_settings()
        previous = settings.get(key, {}).get("default")
        pref = {"default": previous if default_effort is None else check_effort(default_effort)}
        if levels is not None:
            pref["levels"] = [level for level in EFFORTS if level in levels]
        settings[key] = pref
        options = _effort_options(protocol, model, pid, settings, _advertised_levels())
        if default_effort is not None and options["default"] != default_effort:
            raise HarnessError("默认思考强度必须是当前模型的可用档位")
        if options["default"] == "default":
            pref.pop("default")
        if not pref:
            del settings[key]
        replace_json(_provider_file().with_name("efforts.json"), settings)
        return {"ref": ref, "levels": _confirmed_levels(options), "default_effort": options["default"]}


def _confirmed_levels(options):
    return [] if options["unverified"] and not options["manual"] else options["levels"]


def effort_parameters(cfg, level: str):
    """Build a protocol-specific request only for an explicitly chosen or configured level."""
    pid = "default" if cfg.source == "env" else cfg.source
    options = _effort_options(cfg.protocol, cfg.model, pid, _effort_settings(), _advertised_levels())
    if check_effort(level) == "default":
        level = options["default"]
    if level not in options["levels"]:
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

    items = providers()
    pid = payload.get("id") or uuid4().hex
    if not isinstance(pid, str) or not re.fullmatch("[a-f0-9]{32}", pid):
        raise HarnessError("无效服务商")
    discovered = None
    if payload.get("remove"):
        items.pop(pid, None)
        discovered = []
    else:
        old = items.get(pid, {})
        item = {
            key: str(payload.get(key) or old.get(key) or "").strip()
            for key in ("name", "protocol", "api_key", "base_url", "model")
        }
        if payload.get("clear_api_key"):
            item["api_key"] = ""
        if item["protocol"] not in ("anthropic", "openai") or not all(
            item[k] for k in ("name", "protocol", "base_url", "model")
        ):
            raise HarnessError("请填写服务商名称、协议、地址和模型")
        if not item["base_url"].startswith(("http://", "https://")):
            raise HarnessError("API 地址无效")
        if "discovered_models" in payload:
            discovered = _model_options(payload["discovered_models"], draft=True)
        elif old and any(item[k] != old[k] for k in ("base_url", "protocol", "api_key")):
            discovered = []
        ids = (
            [m["id"] for m in discovered]
            if discovered is not None
            else payload.get("models", old.get("models", []))
        )
        item["models"] = list(dict.fromkeys([item["model"], *ids]))
        items[pid] = item
    replace_json(_provider_file(), items)
    _provider_file().chmod(0o600)
    if discovered is not None:
        _cache_capabilities(pid, discovered)
    return {"id": pid}


def _cache_capabilities(pid, models):
    for filename, field in (
        ("model_names.json", "label"),
        ("model_efforts.json", "efforts"),
        ("model_vision.json", "vision"),
        ("model_capacities.json", "context_window"),
    ):
        path = _provider_file().with_name(filename)
        cached = json.loads(path.read_text("utf8")) if path.is_file() else {}
        values = {m["id"]: m[field] for m in models if isinstance(m, dict) and field in m}
        if values:
            cached[pid] = values
        elif pid in cached:
            del cached[pid]
        else:
            continue
        replace_json(path, cached)


def cache_models(pid, models):
    with _registry_lock:
        _cache_capabilities(pid, models)
        models = [m["id"] if isinstance(m, dict) else m for m in models]
        if pid in providers():
            _save_provider({"id": pid, "models": models})
            return
        path = _provider_file().with_name("models.json")
        cached = json.loads(path.read_text("utf8")) if path.is_file() else {}
        cached[pid] = models
        replace_json(path, cached)


def advertised_windows():
    path = _provider_file().with_name("model_capacities.json")
    return json.loads(path.read_text("utf8")) if path.is_file() else {}


def catalog(ws, *, with_capabilities=False):
    status = get_public_llm_status(ws)
    items = []
    if status["active_source"] == "env":
        items.append({"id": "default", "name": "默认接口", "models": [status["model"]]})
    m = status["manual"]
    if m["has_api_key"] or (m["base_url"] and m["model"]):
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
    items += [
        {
            "id": k,
            "name": v["name"],
            "model": v["model"],
            "models": v["models"],
            "protocol": v["protocol"],
            "base_url": v["base_url"],
        }
        for k, v in providers().items()
    ]
    items.sort(key=lambda item: item["id"] != active)
    if with_capabilities:
        from bi_harness.agent.compactor import get_model_context_window
        from bi_harness.core.global_config import load_model_context_windows

        labels_path = _provider_file().with_name("model_names.json")
        names = json.loads(labels_path.read_text("utf8")) if labels_path.is_file() else {}
        advertised = _advertised_levels()
        settings = _effort_settings()
        context_overrides = load_model_context_windows()
        capacities = advertised_windows()
        protocols = {"manual": m["protocol"], "default": status["protocol"]}
        for item in items:
            pid = item["id"]
            item["display_names"] = names.get(pid, {})
            protocol = item["protocol"] = item.get("protocol") or protocols[pid]
            options = {
                mid: _effort_options(protocol, mid, pid, settings, advertised) for mid in item["models"]
            }
            item["efforts"] = {mid: _confirmed_levels(opt) for mid, opt in options.items()}
            item["effort_overrides"] = {mid: opt["levels"] for mid, opt in options.items() if opt["manual"]}
            item["effort_options"] = {
                mid: {k: opt[k] for k in ("automatic", "unverified", "default")} for mid, opt in options.items()
            }
            windows = item["advertised_windows"] = capacities.get(pid, {})
            item["context_windows"] = {
                mid: context_overrides.get(f"{pid}::{mid}", windows.get(mid) or get_model_context_window(mid))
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
    headers = llm_auth_headers(cfg)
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
                if line.startswith("event:") and line[6:].strip() == "error":
                    raise HarnessError("服务商返回流式错误，测速未完成")
                if not line.startswith("data:"):
                    continue
                raw = line[5:].strip()
                if raw == "[DONE]":
                    break
                if not raw:
                    continue
                ev = json.loads(raw)
                _check_response(ev)
                usage = ev.get("usage") or {}
                tokens = usage.get("output_tokens") or usage.get("completion_tokens")
                if type(tokens) is int and tokens > 0:
                    count = tokens
                delta = (
                    ev.get("delta", {}).get("text")
                    if anth
                    else ((ev.get("choices") or [{}])[0].get("delta") or {}).get("content")
                )
                if isinstance(delta, str) and delta:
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
    except HarnessError as exc:
        return {"ok": False, "error": str(exc)}
    except (ValueError, AttributeError, TypeError, KeyError, httpx.HTTPError) as exc:
        return {"ok": False, "error": type(exc).__name__}
