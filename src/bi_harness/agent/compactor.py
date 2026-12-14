"""Context token estimation and manual / automatic conversation compaction (/compact)."""

from __future__ import annotations

import json
from typing import Any

import httpx

from bi_harness.agent.llm_config import ResolvedLLMConfig
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso


def get_model_context_window(model_id: str) -> int:
    """Return conservative context window size in tokens for the selected model."""
    m = (model_id or "").lower()
    if any(k in m for k in ("claude", "opus", "sonnet", "haiku", "gemini", "gpt-5", "o3", "o4")):
        return 200_000
    if any(k in m for k in ("gpt-4", "deepseek", "qwen", "llama", "codex")):
        return 128_000
    return 128_000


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
        tcalls = item.get("tool_calls")
        if tcalls:
            try:
                total += estimate_tokens(json.dumps(tcalls, ensure_ascii=False)[:4000])
            except Exception:
                pass
        total += 12  # role + structural framing overhead
    return total


def estimate_context_usage(
    system_prompt: str,
    history: list[dict[str, Any]] | None,
    *,
    model_id: str = "",
    auto_compact_threshold: int = 75,
) -> dict[str, Any]:
    """Compute current context window token usage for the Codex-style progress ring."""
    sys_tokens = estimate_tokens(system_prompt)
    hist_tokens = estimate_history_tokens(history)
    # Include tool schema overhead (~3200 tokens for BI Harness toolset)
    tool_overhead = 3200
    used = sys_tokens + hist_tokens + tool_overhead
    max_tokens = get_model_context_window(model_id)
    usage_pct = round(min(100.0, (used / max(1, max_tokens)) * 100.0), 1)
    return {
        "used_tokens": used,
        "system_tokens": sys_tokens,
        "history_tokens": hist_tokens,
        "max_tokens": max_tokens,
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

    for msg in older:
        role = msg.get("role")
        content = str(msg.get("content") or "").strip()
        if role == "user" and content:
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
        f"- 归档消息数：{len(older)} 条（完整原文已保存至 `.bih/chat_archive.jsonl`）",
    ]
    if focus_note:
        lines.append(f"- 本次压缩重点：{focus_note}")
    if user_points:
        lines.append("\n**已讨论需求与问题**：")
        lines.extend(user_points[-6:])
    if tools_used:
        lines.append(f"\n**已执行的关键工具**：`{', '.join(tools_used[:16])}`")
    if assistant_points:
        lines.append("\n**阶段结论与进展**：")
        lines.extend(assistant_points[-5:])
    lines.append("\n> 注：已确认的业务口径请始终以 `memory/MEMORY.md` 和 `memory/calibers.json` 为准。")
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
        "你是数据分析工作台（BI Harness）的上下文压缩器。请将以下早期对话压缩为精炼的 Markdown 摘要（不超过 450 字），"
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
                        "x-codex-mixin-client-key": llm_cfg.api_key,
                        "Authorization": f"Bearer {llm_cfg.api_key}",
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": llm_cfg.model,
                        "max_tokens": 900,
                        "temperature": 0.1,
                        "messages": [{"role": "user", "content": prompt}],
                    },
                )
                resp.raise_for_status()
                blocks = resp.json().get("content") or []
                txt = "".join(str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()
                return txt or None
            else:
                url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
                resp = await client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {llm_cfg.api_key}",
                        "x-codex-mixin-client-key": llm_cfg.api_key,
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": llm_cfg.model,
                        "max_tokens": 900,
                        "temperature": 0.1,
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
) -> dict[str, Any]:
    """Archive older turns into `.bih/chat_archive.jsonl` and replace them with a structured summary."""
    model_id = llm_cfg.model if llm_cfg else ""
    before_usage = estimate_context_usage(system_prompt, history, model_id=model_id)

    if len(history) <= 1:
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
    older = history[:-actual_keep]
    recent = history[-actual_keep:]

    # Archive complete raw turns to `.bih/chat_archive.jsonl`
    archive_path = project.runtime_dir / "chat_archive.jsonl"
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    archive_record = {
        "archived_at": utc_now_iso(),
        "project_id": project.project_id,
        "focus_note": focus_note,
        "message_count": len(older),
        "messages": older,
    }
    with archive_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(archive_record, ensure_ascii=False) + "\n")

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
        project.chat_history_path.parent.mkdir(parents=True, exist_ok=True)
        project.chat_history_path.write_text(
            json.dumps(compacted_history, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    after_usage = estimate_context_usage(system_prompt, compacted_history, model_id=model_id)
    before_tok = before_usage["used_tokens"]
    after_tok = after_usage["used_tokens"]
    saved_tok = max(0, before_tok - after_tok)
    saved_pct = round((saved_tok / max(1, before_tok)) * 100.0, 1)

    return {
        "status": "ok",
        "compacted_history": compacted_history,
        "summary": summary,
        "archived_count": len(older),
        "archive_path": str(archive_path),
        "before_tokens": before_tok,
        "after_tokens": after_tok,
        "saved_tokens": saved_tok,
        "saved_pct": saved_pct,
        "usage": after_usage,
    }
