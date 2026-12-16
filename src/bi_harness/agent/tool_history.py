"""Project one serial tool loop into display-only, appendable chat records."""

from __future__ import annotations

import json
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


# Only project the argument that identifies what actually ran. Never pass an
# entire argument bag, a loaded SKILL.md or SQL result rows into a chat receipt.
_COMMAND_FIELDS = {
    "terminal_run": ("command",),
    "sql_run": ("sql",),
    "view_upsert": ("sql_text",),
    "py_run_file": ("code", "path"),
    "py_run": ("script_path",),
    "skill_load": ("skill_name",),
    "skill_run": ("command",),
}


def execution_start(tool: str, args: dict) -> dict:
    fields = _COMMAND_FIELDS.get(tool)
    if not fields:
        return {}
    # py_run_file executes non-blank inline code in preference to the file.
    for field in fields:
        value = args.get(field)
        if isinstance(value, str) and value.strip():
            return {"command": display_text(value)}
    return {"command": ""}


def _start_receipt(event: dict) -> dict:
    tool = event["tool"]
    if tool not in _COMMAND_FIELDS:
        return {}
    if isinstance(event.get("command"), str):
        return {"command": display_text(event["command"])}
    # Previous runners may only include arguments in the final trace or a
    # short JSON preview. Never guess a command from truncated JSON.
    args = event.get("args")
    if args is None and isinstance(event.get("args_preview"), str):
        try:
            args = json.loads(event["args_preview"])
        except ValueError:
            pass
    return execution_start(tool, args if isinstance(args, dict) else {})


def execution_result(tool: str, result: dict, *, recovery: bool = False) -> dict:
    if tool not in _COMMAND_FIELDS:
        return {}
    if tool == "terminal_run":
        fields = terminal_result(result)
    else:
        fields = {}
        error = result.get("error")
        message = result.get("message") or (error if isinstance(error, str) else None)
        if message:
            fields["message"] = display_text(message)[:2000]
        if tool in ("py_run", "py_run_file"):
            output = result.get("output") or "\n".join(str(result[k]) for k in ("stdout", "stderr") if result.get(k))
            fields.update(
                terminal_result(
                    {
                        "exit_code": result.get("returncode", result.get("exit_code")),
                        "output": output,
                        "truncated": result.get("truncated") or result.get("stdout_truncated"),
                        "message": fields.get("message"),
                    }
                )
            )
        if tool == "sql_run" and type(result.get("row_count")) is int:
            fields.update(row_count=result["row_count"], truncated=bool(result.get("truncated")))
        elapsed = result.get("elapsed_ms", result.get("duration_ms"))
        if isinstance(elapsed, (int, float)):
            fields["elapsed_ms"] = elapsed
    if recovery and len(fields.get("output", "")) > 512:
        fields.update(output=fields["output"][-512:], truncated=True)
    return fields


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
    if kind == "tool_start" and event.get("tool"):
        return _start_receipt(event)
    if kind == "tool_result":
        fields = execution_result(event.get("tool", ""), event, recovery=True)
        if event.get("image_ids"):
            fields["image_ids"] = event["image_ids"]
        return fields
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
            step = {"tool": event["tool"], "error": True, **_start_receipt(event)}
            step.update(execution_result(event["tool"], {}))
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
            feedback = display_text(event.get("feedback"))
            decision = event["decision"]
            if decision == "reject" and feedback == "审批超时（超过 5 分钟未响应），已自动取消执行。":
                decision = "timeout"
            step.update(decision=decision, feedback=feedback)
        elif kind == "tool_result" and event.get("tool") == step["tool"]:
            step["error"] = not event.get("ok")
            step.update(execution_result(step["tool"], event))
            if event.get("image_ids"):
                step["image_ids"] = event["image_ids"]
            step = None

    if step:
        step["cancelled" if status == "cancelled" else "interrupted"] = True
    if not records:
        # Legacy runners may send only a final tool list.
        for tool in completed:
            receipt = {k: tool[k] for k in ("tool", "error", "image_ids") if k in tool}
            if tool.get("tool") in _COMMAND_FIELDS:
                receipt.update(_start_receipt(tool), **execution_result(tool["tool"], tool))
            records.append(receipt)
    return records
