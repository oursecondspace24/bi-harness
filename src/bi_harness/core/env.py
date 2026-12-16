"""Shared subprocess environment sanitization helpers."""

from __future__ import annotations

import os

STRIPPED_SUBPROCESS_ENV: frozenset[str] = frozenset(
    {
        "BIH_AUTH_TOKEN",
        "BIH_LLM_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "AZURE_OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "DEEPSEEK_API_KEY",
        "OPENROUTER_API_KEY",
        "DASHSCOPE_API_KEY",
    }
)


def sanitized_subprocess_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """Return a copy of os.environ with BI Harness and LLM secret keys stripped."""
    env = {k: v for k, v in os.environ.items() if k not in STRIPPED_SUBPROCESS_ENV}
    if extra:
        env.update(extra)
    return env
