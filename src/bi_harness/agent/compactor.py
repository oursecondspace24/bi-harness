"""Context token estimation and manual / automatic conversation compaction (/compact)."""

from __future__ import annotations

import json
from typing import Any

import httpx

from bi_harness.agent.llm_config import ResolvedLLMConfig, advertised_windows, output_limit
from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso


def get_model_context_window(model_id: str, *, model_ref: str | None = None) -> int:
    """Return conservative context window size in tokens for the selected model."""
    return _context_capacity(model_id, model_ref)[0]


def _context_capacity(model_id: str, model_ref: str | None) -> tuple[int, str]:
    if model_ref:
        from bi_harness.core.global_config import load_model_context_windows

        if (configured := load_model_context_windows().get(model_ref)) is not None:
            return configured, "override"
        pid, _, mid = model_ref.partition("::")
        if capacity := advertised_windows().get(pid, {}).get(mid):
            return capacity, "provider"
    m = (model_id or "").lower()
    if any(k in m for k in ("claude", "opus", "sonnet", "haiku", "gemini", "gpt-5", "o3", "o4")):
        return 200_000, "estimate"
    return 128_000, "estimate"


def estimate_tokens(text: str) -> int:
    """Fast bilingual (CJK + Latin/SQL/JSON) token estimator without heavy external deps."""
    if not text:
        return 0
    cjk = 0
    other = 0
    for ch in text:
        code = ord(ch)
        if 0x4E00 <= code <= 0x9FFF or 0x3000 <= code <= 0x30FF or 0xFF00 <= code <= 0xFFEF:
            cjk += 1
        else:
            other += 1
    return max(1, int(cjk * 0.85 + other * 0.28))


def estimate_history_tokens(history: list[dict[str, Any]] | None) -> int:
    total = 0
    for item in history or []:
        total += estimate_tokens(str(item.get("content") or ""))
        if item.get("file_refs"):
            total += estimate_tokens(json.dumps(item["file_refs"], ensure_ascii=False))
        tcalls = item.get("tool_calls")
        if tcalls:
            try:
                # Studio receipts include output, prompts and decisions for display only.
                # Count actual API tool requests in full, not a duplicate display transcript.
                calls = [
                    {k: call[k] for k in ("tool", "error", "image_ids") if k in call}
                    if isinstance(call, dict) and "tool" in call and "args" not in call
                    else call
                    for call in tcalls
                ]
                total += estimate_tokens(json.dumps(calls, ensure_ascii=False))
            except Exception:
                pass
        total += 12  # role + structural framing overhead
    return total


def estimate_context_usage(
    system_prompt: str,
    history: list[dict[str, Any]] | None,
    *,
    model_id: str = "",
    model_ref: str | None = None,
    auto_compact_threshold: int = 75,
) -> dict[str, Any]:
    """Compute current context window token usage for the Codex-style progress ring."""
    sys_tokens = estimate_tokens(system_prompt)
    hist_tokens = estimate_history_tokens(history)
    # Include tool schema overhead (~3200 tokens for BI Harness toolset)
    tool_overhead = 3200
    used = sys_tokens + hist_tokens + tool_overhead
    max_tokens, source = _context_capacity(model_id, model_ref)
    usage_pct = round(min(100.0, (used / max(1, max_tokens)) * 100.0), 1)
    return {
        "used_tokens": used,
        "system_tokens": sys_tokens,
        "history_tokens": hist_tokens,
        "max_tokens": max_tokens,
        "max_tokens_source": source,
        "model_ref": model_ref,
        "usage_pct": usage_pct,
        "auto_compact_threshold": auto_compact_threshold,
        "message_count": len(history or []),
        "should_auto_compact": usage_pct >= float(auto_compact_threshold),
    }


def _deterministic_summary(older: list[dict[str, Any]], focus_note: str = "") -> str:
    """Deterministic fallback summary when no LLM is available or LLM summarization fails."""
    user_points: list[str] = []
    tools_used: list[str] = []
    assistant_points: list[str] = []
    previous_summary = ""

    for msg in older:
        role = msg.get("role")
        content = str(msg.get("content") or "").strip()
        if msg.get("kind") == "compacted_summary":
            previous_summary = content.removeprefix("<compacted_summary>").removesuffix("</compacted_summary>").strip()
        elif role == "user" and content:
            first_line = content.splitlines()[0][:140]
            user_points.append(f"- {first_line}")
        elif role == "assistant":
            for tc in msg.get("tool_calls") or []:
                tname = str(tc.get("tool") or "")
                if tname and tname not in tools_used:
                    tools_used.append(tname)
            if content and not content.startswith("<compacted_summary>"):
                assistant_points.append(f"- {content.splitlines()[0][:160]}")

    lines = [
        "### 历史对话压缩摘要",
        f"- 归档消息数：{len(older)} 条（完整原文已保存至 会话事件日志）",
    ]
    if focus_note:
        lines.append(f"- 本次压缩重点：{focus_note}")
    if previous_summary:
        # Carry facts forward, not a recursively nested stack of fallback headings.
        boilerplate = (
            "### 历史对话压缩摘要", "- 归档消息数：", "- 本次压缩重点：",
            "**此前已确认的内容**：", "> 注：已确认的业务口径",
        )
        previous_lines = (
            line for line in previous_summary.splitlines() if line.strip() and not line.startswith(boilerplate)
        )
        prior = "\n".join(dict.fromkeys(previous_lines))
        if prior:
            lines.extend(["\n**此前已确认的内容**：", prior[-1600:]])
    if user_points:
        lines.append("\n**已讨论需求与问题**：")
        lines.extend(user_points[-6:])
    if tools_used:
        lines.append(f"\n**已执行的关键工具**：`{', '.join(tools_used[:16])}`")
    if assistant_points:
        lines.append("\n**阶段结论与进展**：")
        lines.extend(assistant_points[-5:])
    lines.append("\n> 注：已确认的业务口径请始终以项目记忆和口径账本为准（通过 `memory_read` 读取）。")
    return "\n".join(lines)


async def _llm_summarize(
    llm_cfg: ResolvedLLMConfig,
    older: list[dict[str, Any]],
    focus_note: str = "",
) -> str | None:
    """Use the configured LLM to synthesize a compact, high-signal BI analysis handoff summary."""
    transcript_lines: list[str] = []
    for msg in older:
        role = msg.get("role", "unknown")
        content = str(msg.get("content") or "")[:1200]
        tools = [str(tc.get("tool") or "") for tc in (msg.get("tool_calls") or []) if tc.get("tool")]
        tool_tag = f" [tools: {', '.join(tools[:8])}]" if tools else ""
        transcript_lines.append(f"[{role}]{tool_tag}: {content}")
    transcript = "\n".join(transcript_lines)[-16000:]

    prompt = (
        "你是 BI Harness 的上下文压缩器。请将以下早期对话压缩为精炼的 Markdown 摘要（不超过 450 字），"
        "必须严格保留：\n"
        "1. 已确认的业务指标口径、过滤条件与数据表/视图名称；\n"
        "2. 已创建的脚本、视图、探索卡片或 BI 看板组件 ID；\n"
        "3. 尚未解决的分歧或待办下一步。\n"
        + (f"额外重点关注：{focus_note}\n" if focus_note else "")
        + f"\n--- 早期对话 ---\n{transcript}"
    )

    base = llm_cfg.base_url.rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            if llm_cfg.protocol == "anthropic":
                url = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
                resp = await client.post(
                    url,
                    headers={
                        "x-api-key": llm_cfg.api_key,
                        "Authorization": f"Bearer {llm_cfg.api_key}",
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": llm_cfg.model,
                        **output_limit(llm_cfg, 900),
                        "messages": [{"role": "user", "content": prompt}],
                    },
                )
                resp.raise_for_status()
                blocks = resp.json().get("content") or []
                txt = "".join(
                    str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
                return txt or None
            else:
                url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
                resp = await client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {llm_cfg.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": llm_cfg.model,
                        **output_limit(llm_cfg, 900),
                        "messages": [{"role": "user", "content": prompt}],
                    },
                )
                resp.raise_for_status()
                txt = str((resp.json().get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()
                return txt or None
    except Exception:
        return None


async def compact_chat_history(
    workspace: Workspace,
    project: ProjectPaths,
    history: list[dict[str, Any]],
    *,
    llm_cfg: ResolvedLLMConfig | None = None,
    focus_note: str = "",
    keep_recent: int = 4,
    system_prompt: str = "",
    persist: bool = True,
    session_id: str = "default",
    model_ref: str | None = None,
    recent_token_budget: int | None = None,
) -> dict[str, Any]:
    """Archive older turns into 会话事件日志 and replace them with a structured summary."""
    model_id = llm_cfg.model if llm_cfg else ""
    before_usage = estimate_context_usage(
        system_prompt,
        history,
        model_id=model_id,
        model_ref=model_ref,
    )

    if type(keep_recent) is not int or keep_recent < 1:
        raise HarnessError("请至少保留一条最近消息。")
    if not history or (len(history) == 1 and recent_token_budget is None):
        return {
            "status": "noop",
            "message": "当前对话历史较短，无需压缩。",
            "compacted_history": list(history),
            "summary": "",
            "archived_count": 0,
            "before_tokens": before_usage["used_tokens"],
            "after_tokens": before_usage["used_tokens"],
            "saved_tokens": 0,
            "saved_pct": 0.0,
            "usage": before_usage,
        }

    # Keep at most keep_recent messages; if history is short (2..keep_recent), still compact older portion when invoked manually
    actual_keep = keep_recent if len(history) > keep_recent else max(1, len(history) // 2)
    if history[0].get("kind") == "compacted_summary" and len(history) - actual_keep == 1:
        # Don't repeatedly summarize just the previous summary while keeping
        # every other message and therefore never freeing any space.
        actual_keep = max(1, len(history) // 2)
    if recent_token_budget is not None:
        # During automatic pre-turn compaction the new prompt is supplied
        # separately. Even the last *previous* reply may exceed the window.
        remaining = recent_token_budget
        actual_keep = min(actual_keep, len(history) - 1)
        for index in range(1, actual_keep + 1):
            remaining -= estimate_history_tokens([history[-index]])
            if remaining < 0:
                actual_keep = index - 1
                break
    split = len(history) - actual_keep
    older, recent = history[:split], history[split:]

    summary: str | None = None
    if llm_cfg is not None:
        summary = await _llm_summarize(llm_cfg, older, focus_note=focus_note)
    if not summary:
        summary = _deterministic_summary(older, focus_note=focus_note)

    summary_msg = {
        "role": "assistant",
        "kind": "compacted_summary",
        "content": f"<compacted_summary>\n{summary}\n</compacted_summary>",
        "archived_count": len(older),
        "focus_note": focus_note,
        "at": utc_now_iso(),
    }
    compacted_history = [summary_msg, *recent]

    if persist:
        from bi_harness.agent.sessions import Journal

        Journal(project, session_id).checkpoint(summary_msg, len(older), history)

    after_usage = estimate_context_usage(
        system_prompt,
        compacted_history,
        model_id=model_id,
        model_ref=model_ref,
    )
    before_tok = before_usage["used_tokens"]
    after_tok = after_usage["used_tokens"]
    saved_tok = max(0, before_tok - after_tok)
    saved_pct = round((saved_tok / max(1, before_tok)) * 100.0, 1)

    return {
        "status": "ok",
        "compacted_history": compacted_history,
        "summary": summary,
        "archived_count": len(older),
        "before_tokens": before_tok,
        "after_tokens": after_tok,
        "saved_tokens": saved_tok,
        "saved_pct": saved_pct,
        "usage": after_usage,
    }
