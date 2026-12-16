"""Controlled Python sandbox runner with AST guardrails, timeout, and stdout circuit breaker."""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from bi_harness.core.env import sanitized_subprocess_env
from bi_harness.core.errors import HarnessError, NotFoundError, SandboxViolationError
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso

MAX_STDOUT_BYTES = 8192
MAX_STDOUT_LINES = 120
DEFAULT_TIMEOUT_SEC = 60

FORBIDDEN_PATH_TOKENS = (
    "/shared/",
    "shared/INDEX.md",
    "shared/macros.sql",
    "/bi-shell/",
    "bi-shell/",
    "workspace.duckdb",
)
FORBIDDEN_CALLS = {
    "os.system",
    "os.popen",
    "os.execl",
    "os.execle",
    "os.execlp",
    "os.execlpe",
    "os.execv",
    "os.execve",
    "os.execvp",
    "os.execvpe",
    "os.spawnl",
    "os.spawnle",
    "os.spawnlp",
    "os.spawnlpe",
    "os.spawnv",
    "os.spawnve",
    "os.spawnvp",
    "os.spawnvpe",
    "os.fork",
    "os.kill",
    "os.killpg",
    "subprocess.run",
    "subprocess.Popen",
    "subprocess.call",
    "subprocess.check_call",
    "subprocess.check_output",
    "shutil.rmtree",
    "eval",
    "exec",
    "__import__",
    "compile",
}
FORBIDDEN_IMPORTS = {"subprocess", "pty", "ctypes", "cffi", "importlib", "multiprocessing", "socket"}
FORBIDDEN_FROM_ATTRS: dict[str, set[str]] = {
    "os": {
        "system",
        "popen",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
        "fork",
        "kill",
        "killpg",
    },
    "shutil": {"rmtree"},
    "builtins": {"eval", "exec", "__import__", "compile"},
}


def _static_ast_check(script_text: str) -> None:
    """Reject scripts attempting to bypass sandbox boundaries or mutate protected paths."""
    try:
        tree = ast.parse(script_text)
    except SyntaxError as exc:
        raise SandboxViolationError(f"Python syntax error in script: {exc}") from exc

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root_mod = alias.name.split(".", 1)[0]
                if root_mod in FORBIDDEN_IMPORTS:
                    raise SandboxViolationError(
                        f"Sandbox forbids importing module '{alias.name}' in exploration scripts.",
                        details={"module": alias.name},
                    )
        elif isinstance(node, ast.ImportFrom):
            root_mod = (node.module or "").split(".", 1)[0]
            if root_mod in FORBIDDEN_IMPORTS:
                raise SandboxViolationError(
                    f"Sandbox forbids importing from module '{node.module}' in exploration scripts.",
                    details={"module": node.module},
                )
            banned = FORBIDDEN_FROM_ATTRS.get(root_mod)
            if banned:
                for alias in node.names:
                    if alias.name == "*" or alias.name in banned:
                        raise SandboxViolationError(
                            f"Sandbox forbids importing '{root_mod}.{alias.name}' in exploration scripts.",
                            details={"call": f"{root_mod}.{alias.name}"},
                        )
        # Block subprocess / os.system / shutil.rmtree / eval / exec calls
        if isinstance(node, ast.Call):
            dotted = None
            if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                dotted = f"{node.func.value.id}.{node.func.attr}"
            elif isinstance(node.func, ast.Name):
                dotted = node.func.id
            if dotted in FORBIDDEN_CALLS:
                raise SandboxViolationError(
                    f"Sandbox forbids calling '{dotted}' in exploration scripts.",
                    details={"call": dotted},
                )
        # Check string constants pointing at protected directories when combined with write operations
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            val = node.value.replace("\\", "/")
            for tok in FORBIDDEN_PATH_TOKENS:
                if tok in val:
                    raise SandboxViolationError(
                        f"Sandbox forbids directly referencing protected path token '{tok}'. "
                        "Use the injected read-only `con` and `ARTIFACT_DIR` instead.",
                        details={"token": tok},
                    )


def _apply_stdout_circuit_breaker(text: str, full_log_path: Path) -> tuple[str, bool, int, int]:
    """Truncate oversized stdout/stderr and archive complete output to artifacts/runs/<run_id>/."""
    raw_bytes = len(text.encode("utf-8"))
    lines = text.splitlines()
    line_count = len(lines)
    if raw_bytes <= MAX_STDOUT_BYTES and line_count <= MAX_STDOUT_LINES:
        return text, False, line_count, raw_bytes

    full_log_path.write_text(text, encoding="utf-8")
    clipped_lines = lines[:MAX_STDOUT_LINES]
    clipped = "\n".join(clipped_lines)
    encoded = clipped.encode("utf-8")
    if len(encoded) > MAX_STDOUT_BYTES:
        clipped = encoded[:MAX_STDOUT_BYTES].decode("utf-8", errors="ignore")
    banner = (
        f"\n\n[STDOUT CIRCUIT BREAKER TRIGGERED: {line_count} lines / {raw_bytes} bytes exceeded limit "
        f"({MAX_STDOUT_LINES} lines / {MAX_STDOUT_BYTES} bytes). "
        f"Full output archived to: {full_log_path}]"
    )
    return clipped + banner, True, line_count, raw_bytes


def run_python_sandbox(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    script_path: str,
    hypothesis: str,
    timeout_sec: int = DEFAULT_TIMEOUT_SEC,
) -> dict[str, Any]:
    """Execute an exploratory Python script in a controlled subprocess sandbox."""
    if not hypothesis or not hypothesis.strip():
        raise HarnessError(
            "`py run` requires a non-empty `--hypothesis` explaining what is being verified."
        )

    sp = Path(script_path).expanduser()
    if not sp.is_absolute():
        sp = sp.resolve() if sp.exists() else (workspace.root / sp).resolve()
    if not sp.exists():
        raise NotFoundError(f"Script '{script_path}' not found.")

    script_text = sp.read_text(encoding="utf-8")
    _static_ast_check(script_text)

    run_id = f"run_{uuid.uuid4().hex[:10]}"
    run_dir = project.artifacts_dir / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)

    bootstrap = Path(__file__).resolve().parent / "_bootstrap.py"
    cfg = {
        "mode": "script",
        "script_path": str(sp),
        "workspace_db": str(project.duckdb_path),
        "scratch_db": str(project.scratch_duckdb_path),
        "artifact_dir": str(run_dir),
        "sources_dir": str(project.sources_dir),
        "assets_dir": str(project.assets_dir),
        "project_id": project.project_id,
        "hypothesis": hypothesis.strip(),
    }

    env = sanitized_subprocess_env(
        {
            "BIH_SANDBOX_CONFIG": json.dumps(cfg, ensure_ascii=False),
            "PYTHONUNBUFFERED": "1",
        }
    )

    t0 = time.monotonic()
    timed_out = False
    try:
        proc = subprocess.run(
            [sys.executable, "--bootstrap" if getattr(sys, "frozen", False) else str(bootstrap)],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            env=env,
            cwd=str(run_dir),
        )
        exit_code = proc.returncode
        raw_stdout = proc.stdout or ""
        raw_stderr = proc.stderr or ""
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        exit_code = 124
        raw_stdout = (exc.stdout or "") if isinstance(exc.stdout, str) else ""
        raw_stderr = f"Sandbox execution timed out after {timeout_sec}s."

    duration_ms = int((time.monotonic() - t0) * 1000)
    stdout_log = run_dir / "stdout.log"
    stdout_text, truncated, out_lines, out_bytes = _apply_stdout_circuit_breaker(raw_stdout, stdout_log)

    created_files = [
        str(p.relative_to(project.root))
        for p in sorted(run_dir.rglob("*"))
        if p.is_file() and p.name != "stdout.log"
    ]

    record = {
        "run_id": run_id,
        "at": utc_now_iso(),
        "project_id": project.project_id,
        "script": str(sp),
        "hypothesis": hypothesis.strip(),
        "exit_code": exit_code,
        "timed_out": timed_out,
        "duration_ms": duration_ms,
        "stdout_truncated": truncated,
        "stdout_lines": out_lines,
        "stdout_bytes": out_bytes,
        "stdout_log": str(stdout_log) if truncated else None,
        "artifact_dir": str(run_dir),
        "created_files": created_files,
    }

    with project.runs_log_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")

    return {
        "status": "ok" if exit_code == 0 else "error",
        **record,
        "stdout": stdout_text,
        "stderr": raw_stderr[:4096],
    }
