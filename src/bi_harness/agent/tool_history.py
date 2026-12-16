"""Project one serial tool loop into display-only, appendable chat records."""

from __future__ import annotations

import re
from typing import Any


# The approval card must show the actual command. Secondary copies (the trace
# and its saved transcript) should not repeat common command-line credentials.
_AUTH = re.compile(r"(?i)\b(bearer|authorization:\s*basic)(\s+)[^\s'\";&|]+")
_URL_PASSWORD = re.compile(r"(?i)(://[^\s:/@]+:)[^\s/@]+@")
_SECRET_KEY = r"[\w-]{0,64}(?:api[-_]?key|token|secret|password|passwd|authorization|cookie)"
_ASSIGNMENT = re.compile(
    rf"""(?ix)
    ( \b{_SECRET_KEY}['"]?\s*[:=]\s*
      | --{_SECRET_KEY}\s+
    )
    (?:"[^"\n]*"|'[^'\n]*'|[^\s'";&|]+)
    """
)
_TOKEN = re.compile(r"\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}")
_OUTPUT_LIMIT = 8000


def display_text(value: Any) -> str:
    text = str(value or "")
    text = _AUTH.sub(r"\1\2•••", text)
    text = _URL_PASSWORD.sub(r"\1•••@", text)
    text = _ASSIGNMENT.sub(r"\1•••", text)
    return _TOKEN.sub("•••", text)


def terminal_result(result: dict) -> dict[str, Any]:
    """Leave the actual result for the current model call; keep only a bounded display tail."""
    output = display_text(result.get("output"))
    return {
        "exit_code": result.get("exit_code"),
        "output": output[-_OUTPUT_LIMIT:],
        "truncated": bool(result.get("truncated")) or len(output) > _OUTPUT_LIMIT,
        "message": display_text(result.get("message")),
    }


def display_answer(answer: dict) -> dict:
    # An answer endpoint accepts a dictionary. Do not save arbitrary extra fields.
    item = {k: display_text(answer[k]) for k in ("custom", "text") if answer.get(k)}
    if "selected" in answer:
        selected = answer["selected"]
        item["selected"] = [display_text(v) for v in selected] if isinstance(selected, list) else display_text(selected)
    if answer.get("cancelled"):
        item["cancelled"] = True
    return item


def plan_answer(answer: dict) -> dict:
    return {"approved": bool(answer.get("approved")), "note": display_text(answer.get("note") or answer.get("text"))}


def plan_details(event: dict) -> dict:
    plan = {k: display_text(event.get(k)) for k in ("title", "summary")}
    for field in ("steps", "affected_files", "verification_items"):
        plan[field] = [display_text(item) for item in event.get(field) or []]
    return plan


def recovery_fields(event: dict) -> dict:
    """A crash may prevent the final message; keep a small receipt per activity."""
    kind = event.get("type")
    if kind == "tool_start" and event.get("tool") == "terminal_run":
        return {"command": display_text(event.get("command"))}
    if kind == "tool_result":
        if event.get("tool") == "terminal_run":
            tail = display_text(event.get("output"))
            return {
                "exit_code": event.get("exit_code"),
                "output": tail[-512:],
                "truncated": bool(event.get("truncated")) or len(tail) > 512,
                "message": display_text(event.get("message")),
            }
        if event.get("image_ids"):
            return {"image_ids": event["image_ids"]}
    if kind == "grill_question":
        return {
            "question": display_text(event.get("question")),
            "options": [display_text(option) for option in event.get("options", [])],
            "allow_multi": bool(event.get("allow_multi")),
            "context_note": display_text(event.get("context_note")),
        }
    if kind in ("plan_approval", "plan_card"):
        return plan_details(event)
    if kind == "user_prompt_resolved":
        format_answer = plan_answer if event.get("kind") in ("plan_approval", "plan_card") else display_answer
        return {"answer": format_answer(event.get("answer") or {})}
    if kind == "approval_resolved":
        return {"feedback": display_text(event.get("feedback"))}
    return {}


def tool_history(events: list[dict], completed: list[dict], status: str) -> list[dict]:
    """Use the actual start/result order, including a turn stopped before `done`.

    Tools run serially. A result closes only the last open step. Never copy
    arbitrary arguments, approval payloads, previews or tabular data to disk.
    """
    records = []
    step = None
    for event in events:
        kind = event.get("type")
        if kind == "tool_start" and event.get("tool"):
            step = {"tool": event["tool"], "error": True}
            if step["tool"] == "terminal_run":
                step.update(command=display_text(event.get("command")), **terminal_result({}))
            records.append(step)
        elif kind in ("grill_question", "plan_approval", "plan_card") and event.get("prompt_id"):
            tool = "ask_user_choice" if kind == "grill_question" else "emit_plan"
            if not step or step["tool"] != tool or step.get("prompt_id"):
                # Also support a runner invoking the prompt callback directly.
                step = {"tool": tool, "error": True}
                records.append(step)
            step["prompt_id"] = event["prompt_id"]
            if tool == "ask_user_choice":
                step.update(recovery_fields(event))
            else:
                step["plan"] = plan_details(event)
        elif not step:
            continue
        elif kind == "user_prompt_resolved" and step.get("prompt_id") and event.get("prompt_id") == step["prompt_id"]:
            format_answer = plan_answer if step["tool"] == "emit_plan" else display_answer
            step["answer"] = format_answer(event.get("answer") or {})
            if not step["answer"].get("cancelled"):
                step["error"] = False
                step = None
        elif kind == "approval_resolved" and event.get("decision"):
            step.update(decision=event["decision"], feedback=display_text(event.get("feedback")))
        elif kind == "tool_result" and event.get("tool") == step["tool"]:
            step["error"] = not event.get("ok")
            if step["tool"] == "terminal_run":
                step.update(terminal_result(event))
            if event.get("image_ids"):
                step["image_ids"] = event["image_ids"]
            step = None

    if step:
        step["cancelled" if status == "cancelled" else "interrupted"] = True
    if not records:
        # Legacy runners may send only a final tool list.
        return [{k: t[k] for k in ("tool", "error", "image_ids") if k in t} for t in completed]
    return records
