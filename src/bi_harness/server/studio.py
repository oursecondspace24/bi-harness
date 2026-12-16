"""Local application bootstrap and explicit user/project skill management."""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
from pathlib import Path

import httpx
from fastapi import APIRouter
from pydantic import BaseModel

from bi_harness import __version__
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.global_config import (
    get_bih_home,
    list_recent_workspaces,
    load_global_settings,
    load_ui_state,
    save_global_settings,
)
from bi_harness.core.workspace import standalone_files
from bi_harness.skills import registry

RELEASE_MANIFEST = "https://github.com/oursecondspace24/bi-harness/releases/latest/download/latest.json"


class UpdateCheckError(HarnessError):
    code = "UPDATE_CHECK_FAILED"
    status_code = 502


async def check_public_update():
    """Report only a version, never an installer or URL from an unsigned response."""
    body = bytearray()
    try:
        async with asyncio.timeout(15), httpx.AsyncClient(follow_redirects=True, timeout=10) as client:
            async with client.stream("GET", RELEASE_MANIFEST) as response:
                if response.status_code == 404:
                    return {"version": None, "available": False}
                response.raise_for_status()
                async for chunk in response.aiter_bytes():
                    if len(body) + len(chunk) > 256 * 1024:
                        raise UpdateCheckError("更新清单过大。")
                    body.extend(chunk)
    except (httpx.HTTPError, TimeoutError, OSError) as exc:
        raise UpdateCheckError("暂时无法获取正式更新清单。") from exc
    try:
        manifest = json.loads(body)
    except (ValueError, RecursionError) as exc:
        raise UpdateCheckError("更新清单格式不正确。") from exc
    version = manifest.get("version") if isinstance(manifest, dict) else None
    parts = version.split(".") if isinstance(version, str) else []
    if len(parts) != 3 or not all(re.fullmatch(r"0|[1-9][0-9]{0,8}", part) for part in parts):
        raise UpdateCheckError("更新清单缺少有效的正式版本号。")
    available = tuple(map(int, parts)) > tuple(map(int, __version__.split(".")))
    return {"version": version, "available": available}


def documents_folder():
    override = os.environ.get("BIH_DOCUMENTS_DIR")
    if override:
        return Path(override).expanduser().resolve()
    if sys.platform == "win32":
        import ctypes
        import uuid

        # FOLDERID_Documents can be redirected by OneDrive or group policy.
        key = ctypes.create_string_buffer(uuid.UUID("FDD39AD0-238F-46AF-ADB4-6C85480369C7").bytes_le)
        raw = ctypes.c_wchar_p()
        if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(key), 0, None, ctypes.byref(raw)) == 0:
            try:
                return Path(raw.value)
            finally:
                ctypes.windll.ole32.CoTaskMemFree(raw)
    if sys.platform.startswith("linux"):
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "user-dirs.dirs"
        try:
            text = config.read_text("utf8", errors="replace")
        except OSError:
            pass
        else:
            match = re.search(r'^XDG_DOCUMENTS_DIR="([^"\n]+)"', text, re.M)
            if match:
                value = Path(match[1].replace("$HOME", str(Path.home())))
                if value.is_absolute():
                    return value
    return Path.home() / "Documents"


def default_path():
    custom = load_global_settings().get("default_project_dir")
    return Path(custom).expanduser().resolve() if custom else documents_folder() / "BI Harness"


class ProjectSpec(BaseModel):
    parent: str = ""
    name: str


class DefaultProject(BaseModel):
    path: str


class Preview(BaseModel):
    project_id: str | None = None
    scope: str = "user"
    source: str
    ref: str = ""
    subdir: str = ""


class SkillChange(BaseModel):
    project_id: str | None = None
    scope: str = "user"
    id: str
    action: str


class Ticket(BaseModel):
    token: str


def standalone(root: Path) -> bool:
    return root.parent == get_bih_home() / "standalone"


def router(ws, initial_folder: str | None = None):
    api = APIRouter(prefix="/api")
    api.add_api_route("/studio/update-check", check_public_update, methods=["GET"])

    @api.get("/studio/standalone")
    def standalone_boards():
        # Local drafts are independent of recent folders. Never open an archive,
        # parse the page or touch DuckDB just to populate the navigation panel.
        items = []
        for root, info, file in standalone_files():
            folder = root / ".bih" / "documents" / info["document_id"]
            try:
                modified = max((folder / name).stat().st_mtime_ns for name in ("page.json", "local.json"))
            except OSError:
                continue
            try:
                exists = file.is_file()
            except (OSError, ValueError):
                exists = False
            items.append(
                (
                    modified,
                    {
                        "project_id": info["project_id"],
                        "document_id": info["document_id"],
                        "title": file.name,
                        "path": str(file),
                        "exists": exists,
                    },
                )
            )
        return {"documents": [item for _, item in sorted(items, key=lambda row: row[0], reverse=True)]}

    @api.post("/studio/bootstrap")
    def bootstrap(explicit: bool = False):
        root = default_path()
        prefs = load_ui_state()
        warning = ""
        preferred = ""
        if not explicit and not initial_folder:
            if prev := prefs.get("last_project_id"):
                try:
                    previous = ws.get_project(prev)
                    if os.access(previous.root, os.W_OK | os.R_OK) and not standalone(previous.root):
                        preferred = previous.project_id
                except (HarnessError, OSError):
                    pass
            if not preferred:
                try:
                    # Do not silently recreate a custom project at an unmounted path.
                    if not load_global_settings().get("default_project_dir"):
                        root.mkdir(parents=True, exist_ok=True)
                    if not root.is_dir() or not os.access(root, os.W_OK | os.R_OK):
                        raise OSError
                    recent = list_recent_workspaces()
                    p = ws.open_folder(
                        root, initialize=False, record_recent=not any(x["path"] == str(root.resolve()) for x in recent)
                    )
                    preferred = p.project_id
                except (HarnessError, OSError):
                    warning = "默认项目目录不可用。请打开可写的目录并在设置中更改默认项目。"
        return {
            "project_id": preferred,
            "initial_folder": initial_folder,
            "default_root": str(root),
            "ui_state": prefs,
            "recent": list_recent_workspaces(),
            "warning": warning,
        }

    @api.post("/studio/projects")
    def create(body: ProjectSpec):
        parent = Path(body.parent).expanduser().resolve() if body.parent else default_path().parent
        name = body.name.strip()
        if not name or name in (".", "..") or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.endswith("."):
            raise HarnessError("请输入有效的文件夹名称")
        folder = parent / name
        try:
            folder.mkdir()
        except FileExistsError as exc:
            raise HarnessError("文件夹已存在，请直接打开或选择其他名称") from exc
        except OSError as exc:
            raise HarnessError("创建失败，请检查父目录和写入权限") from exc
        p = ws.open_folder(folder, initialize=False)
        emit_event(ws, "workspace_opened", {"project_id": p.project_id})
        return {"project_id": p.project_id, "recent": list_recent_workspaces(), "path": str(p.root)}

    @api.post("/studio/default-project")
    def set_default(body: DefaultProject):
        directory = body.path.strip()
        folder = Path(directory).expanduser().resolve() if directory else documents_folder() / "BI Harness"
        if directory and (not folder.is_dir() or not os.access(folder, os.W_OK | os.R_OK)):
            raise HarnessError("请选择可写的本地文件夹")
        if directory:
            p = ws.open_folder(folder, initialize=False)
            emit_event(ws, "workspace_opened", {"project_id": p.project_id})
        save_global_settings({"default_project_dir": str(folder) if directory else ""})
        return {"default_root": str(folder)}

    @api.get("/skills/manage")
    def manage(project_id: str | None = None):
        return {
            "skills": [info for info, _ in registry.inventory(ws, ws.get_project(project_id) if project_id else None)]
        }

    @api.post("/skills/preview")
    def preview(body: Preview):
        return registry.preview(
            ws,
            ws.get_project(body.project_id) if body.project_id else None,
            body.source,
            body.scope,
            body.ref,
            body.subdir,
        )

    @api.post("/skills/install")
    def install(body: Ticket):
        result = registry.install(ws, body.token)
        emit_event(ws, "skills_changed", {})
        return result

    @api.post("/skills/discard")
    def discard(body: Ticket):
        registry.discard(body.token)
        return {"ok": True}

    @api.post("/skills/change")
    def change(body: SkillChange):
        result = registry.change(
            ws, ws.get_project(body.project_id) if body.project_id else None, body.id, body.action, body.scope
        )
        emit_event(ws, "skills_changed", {})
        return result

    return api
