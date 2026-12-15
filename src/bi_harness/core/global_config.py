"""Global user-level ~/.bi-harness/ configuration, recent folders, team shared knowledge, and MCP registry."""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import utc_now_iso

DEFAULT_GLOBAL_SETTINGS: dict[str, Any] = {
    "shared_knowledge_dir": "",
    "default_project_dir": "",
    "default_permission_mode": "strict",
    "mcp_client": False,
    "mcp_server": False,
    "external_skills": True,
    "bihx_warning_mb": 200,
    "swarm_concurrency": 3,
    "swarm_limit": 8,
    "default_editor": "code",  # code | cursor | system
}


def get_bih_home() -> Path:
    """Return user-level global BI Harness config directory (~/.bi-harness or $BIH_HOME)."""
    env_home = os.environ.get("BIH_HOME")
    base = Path(env_home).expanduser().resolve() if env_home else (Path.home() / ".bi-harness")
    base.mkdir(parents=True, exist_ok=True)
    return base


def ensure_global_layout() -> dict[str, Path]:
    home = get_bih_home()
    shared = home / "shared"
    skills = home / "skills"
    shared.mkdir(parents=True, exist_ok=True)
    skills.mkdir(parents=True, exist_ok=True)
    idx = shared / "INDEX.md"
    if not idx.exists():
        idx.write_text(
            "# 全局共享业务口径索引（~/.bi-harness/shared）\n\n"
            "此处存放跨分析目录共享的组织级指标口径与公共 SQL 宏（可在设置中重定向至团队 Git 同步目录）。\n",
            encoding="utf-8",
        )
    macros = shared / "macros.sql"
    if not macros.exists():
        macros.write_text("-- Global shared DuckDB SQL macros\n", encoding="utf-8")
    return {"home": home, "shared": shared, "skills": skills}


def load_global_settings() -> dict[str, Any]:
    ensure_global_layout()
    fp = get_bih_home() / "settings.json"
    data = dict(DEFAULT_GLOBAL_SETTINGS)
    if fp.exists():
        try:
            raw = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                data.update({k: raw[k] for k in DEFAULT_GLOBAL_SETTINGS if k in raw})
        except Exception:
            pass
    if data.get("default_permission_mode") == "auto_all":
        data["default_permission_mode"] = "strict"
    return data


def save_global_settings(patch: dict[str, Any]) -> dict[str, Any]:
    cur = load_global_settings()
    if "default_project_dir" in patch:
        val = str(patch["default_project_dir"] or "").strip()
        cur["default_project_dir"] = str(Path(val).expanduser().resolve()) if val else ""
    if "shared_knowledge_dir" in patch:
        val = str(patch["shared_knowledge_dir"] or "").strip()
        cur["shared_knowledge_dir"] = str(Path(val).expanduser().resolve()) if val else ""
    for name in ("mcp_client", "mcp_server", "external_skills"):
        if isinstance(patch.get(name), bool):
            cur[name] = patch[name]
    if type(patch.get("bihx_warning_mb")) is int:
        cur["bihx_warning_mb"] = min(4096, max(1, patch["bihx_warning_mb"]))
    for name in ("swarm_concurrency", "swarm_limit"):
        if isinstance(patch.get(name), int):
            cur[name] = min(32, max(1, patch[name]))
    if "default_permission_mode" in patch:
        mode = str(patch["default_permission_mode"] or "").strip()
        if mode in ("strict", "auto_write", "full"):
            cur["default_permission_mode"] = mode
    if "default_editor" in patch:
        ed = str(patch["default_editor"] or "").strip()
        if ed in ("code", "cursor", "system"):
            cur["default_editor"] = ed

    fp = get_bih_home() / "settings.json"
    replace_json(fp, cur)
    return cur


def get_effective_global_shared_dir() -> Path:
    """Return configured team shared knowledge dir (if valid) or ~/.bi-harness/shared."""
    paths = ensure_global_layout()
    settings = load_global_settings()
    custom = settings.get("shared_knowledge_dir") or ""
    if custom:
        p = Path(custom).expanduser()
        if p.exists() and p.is_dir():
            return (p / "shared") if (p / "shared").is_dir() else p
    return paths["shared"]


def get_effective_global_skills_dirs() -> list[Path]:
    """Return ordered list of global/team skills directories (highest priority first)."""
    paths = ensure_global_layout()
    dirs: list[Path] = []
    settings = load_global_settings()
    custom = settings.get("shared_knowledge_dir") or ""
    if custom:
        p = Path(custom).expanduser()
        cand = (p / "skills") if (p / "skills").is_dir() else None
        if cand and cand.is_dir():
            dirs.append(cand)
    if paths["skills"].is_dir():
        dirs.append(paths["skills"])
    return dirs


# --- Recent Opened Folders Registry ---


def make_folder_id(folder_path: Path) -> str:
    """Generate a stable, URL-safe project_id for any arbitrary local directory."""
    resolved = folder_path.expanduser().resolve()
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", resolved.name).strip("_")[:28] or "dir"
    if not slug[0].isalnum():
        slug = f"f_{slug}"
    digest = hashlib.sha1(str(resolved).encode("utf-8")).hexdigest()[:8]
    return f"fld_{slug}_{digest}"


def _recent_file() -> Path:
    return get_bih_home() / "recent_workspaces.json"


def list_recent_workspaces() -> list[dict[str, Any]]:
    fp = _recent_file()
    if not fp.exists():
        return []
    try:
        raw = json.loads(fp.read_text(encoding="utf-8"))
        items = raw.get("workspaces", []) if isinstance(raw, dict) else []
    except Exception:
        return []
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or not item.get("path"):
            continue
        p = Path(item["path"])
        out.append({**item, "exists": p.exists() and p.is_dir()})
    return out


def record_recent_workspace(
    *,
    folder_id: str,
    path: Path,
    name: str,
    layout: str,
    phase: str = "phase_1_discovery",
) -> list[dict[str, Any]]:
    resolved = str(path.expanduser().resolve())
    items = [w for w in list_recent_workspaces() if w.get("path") != resolved]
    items.insert(
        0,
        {
            "folder_id": folder_id,
            "path": resolved,
            "name": name or path.name,
            "layout": layout,
            "phase": phase,
            "last_opened_at": utc_now_iso(),
        },
    )
    trimmed = [{k: v for k, v in w.items() if k != "exists"} for w in items[:30]]
    replace_json(_recent_file(), {"updated_at": utc_now_iso(), "workspaces": trimmed})
    return list_recent_workspaces()


def remove_recent_workspace(path_or_id: str) -> list[dict[str, Any]]:
    items = [
        w for w in list_recent_workspaces() if w.get("path") != path_or_id and w.get("folder_id") != path_or_id
    ]
    trimmed = [{k: v for k, v in w.items() if k != "exists"} for w in items]
    replace_json(_recent_file(), {"updated_at": utc_now_iso(), "workspaces": trimmed})
    return list_recent_workspaces()


# --- Global MCP Server Registry (~/.bi-harness/mcp.json) ---


def _mcp_file() -> Path:
    return get_bih_home() / "mcp.json"


def _mask_env(env: dict[str, Any] | None) -> dict[str, str]:
    masked: dict[str, str] = {}
    for k, v in (env or {}).items():
        sv = str(v)
        if any(s in k.upper() for s in ("KEY", "TOKEN", "SECRET", "PASS", "AUTH")):
            masked[k] = f"{sv[:3]}…{sv[-3:]}" if len(sv) > 8 else "***"
        else:
            masked[k] = sv
    return masked


def load_mcp_servers(*, mask_secrets: bool = False) -> dict[str, dict[str, Any]]:
    fp = _mcp_file()
    if not fp.exists():
        return {}
    try:
        raw = json.loads(fp.read_text(encoding="utf-8"))
        servers = raw.get("mcpServers", {}) if isinstance(raw, dict) else {}
    except Exception:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for name, cfg in servers.items():
        if not isinstance(cfg, dict):
            continue
        entry = {
            "command": str(cfg.get("command") or "").strip(),
            "args": [str(a) for a in (cfg.get("args") or [])],
            "env": _mask_env(cfg.get("env")) if mask_secrets else dict(cfg.get("env") or {}),
            "enabled": bool(cfg.get("enabled", True)),
            "source": str(cfg.get("source") or "manual"),
        }
        if entry["command"]:
            out[str(name)] = entry
    return out


def save_mcp_servers(servers: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    existing = load_mcp_servers(mask_secrets=False)
    clean: dict[str, dict[str, Any]] = {}
    for name, cfg in servers.items():
        if not isinstance(cfg, dict):
            continue
        cmd = str(cfg.get("command") or "").strip()
        if not cmd:
            continue
        prev_env = existing.get(name, {}).get("env") or {}
        raw_env = cfg.get("env") or {}
        merged_env: dict[str, str] = {}
        for k, v in raw_env.items():
            sv = str(v)
            # Preserve existing secret if frontend sent back masked value
            if ("…" in sv or sv == "***") and k in prev_env:
                merged_env[k] = prev_env[k]
            else:
                merged_env[k] = sv
        clean[str(name).strip()] = {
            "command": cmd,
            "args": [str(a) for a in (cfg.get("args") or [])],
            "env": merged_env,
            "enabled": bool(cfg.get("enabled", True)),
            "source": str(cfg.get("source") or existing.get(name, {}).get("source") or "manual"),
        }
    fp = _mcp_file()
    replace_json(fp, {"mcpServers": clean})
    try:
        os.chmod(fp, 0o600)
    except OSError:
        pass
    return load_mcp_servers(mask_secrets=True)


def import_local_cli_mcp_servers() -> dict[str, Any]:
    """Import stdio MCP servers from ~/.claude.json and ~/.codex/config.toml into ~/.bi-harness/mcp.json."""
    current = load_mcp_servers(mask_secrets=False)
    imported: list[str] = []

    # 1. Claude Code (~/.claude.json -> mcpServers)
    claude_json = Path.home() / ".claude.json"
    if claude_json.exists():
        try:
            raw = json.loads(claude_json.read_text(encoding="utf-8"))
            for name, cfg in (raw.get("mcpServers") or {}).items():
                if isinstance(cfg, dict) and cfg.get("command") and name not in current:
                    current[str(name)] = {
                        "command": str(cfg["command"]),
                        "args": [str(a) for a in (cfg.get("args") or [])],
                        "env": {str(k): str(v) for k, v in (cfg.get("env") or {}).items()},
                        "enabled": True,
                        "source": "claude_code",
                    }
                    imported.append(str(name))
        except Exception:
            pass

    # 2. Codex (~/.codex/config.toml -> mcp_servers)
    codex_toml = Path.home() / ".codex" / "config.toml"
    if codex_toml.exists():
        try:
            import tomllib

            cx = tomllib.loads(codex_toml.read_text(encoding="utf-8"))
            for name, cfg in (cx.get("mcp_servers") or {}).items():
                if isinstance(cfg, dict) and cfg.get("command") and name not in current:
                    current[str(name)] = {
                        "command": str(cfg["command"]),
                        "args": [str(a) for a in (cfg.get("args") or [])],
                        "env": {str(k): str(v) for k, v in (cfg.get("env") or {}).items()},
                        "enabled": True,
                        "source": "codex",
                    }
                    imported.append(str(name))
        except Exception:
            pass

    saved = save_mcp_servers(current)
    return {"imported": imported, "count": len(saved), "servers": saved}


# --- Persistent IDE Layout State (~/.bi-harness/ui_state.json) ---

DEFAULT_UI_STATE: dict[str, Any] = {
    "left_panel": "files",  # files | tables | workspaces | skills
    "left_open": True,
    "left_width": 254,
    "right_panel": "files",
    "right_open": False,
    "right_width": 312,
    "preview_width": 668,
    "preview_open": False,
    "layout_version": 3,
    "last_project_id": None,
}


def load_ui_state() -> dict[str, Any]:
    fp = get_bih_home() / "ui_state.json"
    data = dict(DEFAULT_UI_STATE)
    if fp.exists():
        try:
            raw = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                if raw.get("layout_version") != 3:
                    raw = {k: raw[k] for k in ("left_width", "last_project_id") if k in raw}
                data.update({k: raw[k] for k in DEFAULT_UI_STATE if k in raw})
        except Exception:
            pass
    return data


def save_ui_state(patch: dict[str, Any]) -> dict[str, Any]:
    cur = load_ui_state()
    if patch.get("left_panel") in ("files", "tables", "workspaces", "skills"):
        cur["left_panel"] = patch["left_panel"]
    if "left_open" in patch:
        cur["left_open"] = bool(patch["left_open"])
    if "left_width" in patch:
        try:
            cur["left_width"] = max(200, min(460, int(patch["left_width"])))
        except Exception:
            pass
    if patch.get("right_panel") in ("files", "boards", "data", "proposals", "catalog", "properties"):
        cur["right_panel"] = patch["right_panel"]
    if "right_open" in patch:
        cur["right_open"] = bool(patch["right_open"])
    if "right_width" in patch:
        try:
            cur["right_width"] = max(300, min(620, int(patch["right_width"])))
        except Exception:
            pass
    if "preview_open" in patch:
        cur["preview_open"] = bool(patch["preview_open"])
    if isinstance(patch.get("preview_width"), (int, float)):
        cur["preview_width"] = max(360, min(2400, int(patch["preview_width"])))
    if "last_project_id" in patch:
        cur["last_project_id"] = str(patch["last_project_id"]) if patch["last_project_id"] else None

    fp = get_bih_home() / "ui_state.json"
    replace_json(fp, cur)
    return cur


# --- Global 4-Layer BI Catalog (~/.bi-harness/catalog/) ---


def get_global_catalog_dir() -> Path:
    base = get_bih_home() / "catalog"
    for sub in ("themes", "templates", "modules", "components"):
        (base / sub).mkdir(parents=True, exist_ok=True)
    return base
