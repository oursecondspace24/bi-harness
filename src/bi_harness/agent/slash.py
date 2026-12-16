"""Slash tokens used by the composer, job mode selection and skill loading."""

import re
from collections.abc import Iterator

MODES = {"plan": "plan", "grill-me": "grill", "goal": "goal"}
_RESERVED = {*MODES, "btw", "compact", "skills", "models", "tasks"}
_LITERAL = re.compile(r"(`+|~{3,})[\s\S]*?(?:\1|$)|(?:https?|ftp|file)://[^\s，。；！？]+", re.IGNORECASE)
_HAN = r"\u3400-\u9fff\uf900-\ufaff"
_TOKEN = re.compile(
    rf"(^|[\s([{{,，:：;；!?！？。{_HAN}])(/([\w.-]+))(?<!\.)"
    r"(?=$|[\s)\]},!?:;，：；！？。]|\.(?![\w.-]))"
)
_SCHEME = re.compile(r"(?:^|\b)(?:https?|ftp|file|mailto|[a-z]):$", re.IGNORECASE)
_PATH = re.compile(r"[/\\@][^\s，。；！？]*$")


def prompt_tokens(text: str) -> Iterator[re.Match[str]]:
    """Match the UI token rules; preserve indices when ignoring Markdown code."""
    if "/" not in text:
        return
    prose = _LITERAL.sub(lambda m: "\0" * len(m[0]), text)
    for token in _TOKEN.finditer(prose):
        start = token.start(2)
        if _SCHEME.search(prose, 0, start):
            continue
        if re.fullmatch(f"[{_HAN}。]", token[1]) and _PATH.search(prose, 0, start):
            continue
        yield token


def selected_skills(text: str, manager) -> Iterator[str]:
    """Only enabled skills, once each in prompt order. Built-in commands take precedence."""
    candidates = [t[3] for t in prompt_tokens(text) if t[3].lower() not in _RESERVED]
    if not candidates:
        return
    names = [s["name"] for s in manager.list_skills()]
    lower = {name.lower(): name for name in reversed(names)}
    seen = set()
    for candidate in candidates:
        name = candidate if candidate in names else lower.get(candidate.lower())
        if name and name not in seen:
            seen.add(name)
            yield name
