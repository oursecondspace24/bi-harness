"""Short-lived, loopback-only capabilities for sharing one enabled Skill."""

from __future__ import annotations

import io
import re
import secrets
import time
import zipfile
from dataclasses import dataclass
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import quote

import yaml
from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.storage import fingerprint
from bi_harness.core.workspace import ProjectPaths, Workspace
from bi_harness.skills import registry

TTL = 600
_SECRET_SUFFIXES = {
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".p8",
    ".ppk",
    ".jks",
    ".jceks",
    ".keystore",
    ".kdbx",
    ".env",
    ".log",
    ".sqlite",
    ".duckdb",
    ".secret",
    ".secrets",
    ".token",
    ".tokens",
    ".credential",
    ".credentials",
}
_SECRET_STEMS = {
    "credential",
    "credentials",
    "secret",
    "secrets",
    "token",
    "tokens",
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "auth_token",
    "bearer_token",
    "client_secret",
    "private_key",
    "service_account",
    "serviceaccount",
}
_SECRET_NAMES = {
    "credentials.json",
    "secrets.json",
    "mcp.json",
    "settings.json",
    "auth.json",
    "oauth.json",
    "token.json",
    "tokens.json",
    "api_key.json",
    "apikey.json",
    "api_token.json",
    "client_secret.json",
    "service-account.json",
    "id_rsa",
    "id_ecdsa",
    "id_ed25519",
    "id_dsa",
}
_SECRET_DIRECTORIES = {"credential", "credentials", "secret", "secrets", "private_keys"}
_SECRET_NAME_PATTERN = re.compile(
    r"(?:^|[._-])(?:secret|secrets|credential|credentials|token|tokens|api[_-]?key|apikey|"
    r"access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|"
    r"private[_-]?key|password|passwd|id[_-](?:rsa|ecdsa|ed25519|dsa))(?:[._-]|$)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Link:
    ws: Workspace
    project: ProjectPaths | None
    skill_id: str
    external: bool
    digest: str
    url: str
    expires: float


_links: dict[str, Link] = {}


def _exclude_from_share(relative: Path) -> bool:
    """Keep files whose names or directories identify likely credentials out of shares."""
    name = relative.name.casefold()
    stem = relative.stem.casefold().replace("-", "_").replace(" ", "_")
    return (
        any(part.casefold() in _SECRET_DIRECTORIES for part in relative.parts[:-1])
        or relative.suffix.casefold() in _SECRET_SUFFIXES
        or name in _SECRET_NAMES
        or stem in _SECRET_STEMS
        or _SECRET_NAME_PATTERN.search(name) is not None
    )


class Selection(BaseModel):
    id: str
    project_id: str | None = None


def revoke(skill_id=None, *, external_only=False):
    with registry._LOCK:
        for key, link in list(_links.items()):
            if link.expires <= time.monotonic() or (link.skill_id == skill_id or (external_only and link.external)):
                _links.pop(key)


def _agent_instructions(ws: Workspace, item: dict) -> bytes:
    """Built-ins use the same analysis method but different tools outside Studio."""
    title = item["title"]
    header = yaml.safe_dump(
        {"name": item["name"], "description": f"{title}。通过 BI Harness MCP 分析数据或制作看板。"},
        allow_unicode=True,
        sort_keys=False,
    )
    guide = (ws.root / "prompts" / "mcp_skill.md").read_text(encoding="utf-8")
    return f"---\n{header}---\n# {title}\n\n{item['description']}\n\n{guide}".encode("utf-8")


def _archive(ws, project, skill_id, *, for_agent=False):
    item = next((it for it, _ in registry.inventory(ws, project) if it["id"] == skill_id), None)
    if not item or not item["enabled"] or item["shadowed"]:
        raise NotFoundError("该技能已关闭或不可用")
    root = Path(item["path"])
    if root.is_symlink() or not (root / "SKILL.md").is_file() or (root / "SKILL.md").is_symlink():
        raise HarnessError("仅支持包含 SKILL.md 的本地技能目录")
    archive = io.BytesIO()
    # Bind the link to the original files even when the exported instructions differ.
    hashes = {}
    with zipfile.ZipFile(archive, "w") as z:
        for relative in registry._files(root):
            if any(part.startswith(".") for part in relative.parts) or _exclude_from_share(relative):
                continue
            source = root / relative
            if not source.resolve().is_relative_to(root.resolve()) or "\\" in relative.as_posix():
                raise HarnessError("技能目录包含异常路径")
            member = zipfile.ZipInfo(f"{item['name']}/{relative.as_posix()}")
            data = source.read_bytes()
            hashes[member.filename] = fingerprint(data)
            if item["scope"] == "builtin" and relative == Path("SKILL.md"):
                instructions = _agent_instructions(ws, item)
                hashes["agent"] = fingerprint(instructions)
                if for_agent:
                    data = instructions
            z.writestr(member, data, compress_type=zipfile.ZIP_DEFLATED)
    if archive.tell() > registry._LIMIT:
        raise HarnessError("技能包过大")
    return item, archive.getvalue(), fingerprint(hashes)


def local_archive(ws: Workspace, url: str, *, for_agent=False) -> bytes:
    """Resolve an issued capability without fetching arbitrary HTTP URLs."""
    with registry._LOCK, registry._errors():
        revoke()
        key = url.rsplit("/", 1)[-1].removesuffix(".zip")
        link = _links.get(key)
        if link and link.ws is ws and link.url == url:
            try:
                _, content, digest = _archive(ws, link.project, link.skill_id, for_agent=for_agent)
            except (OSError, HarnessError):
                _links.pop(key, None)
                raise
            if link.digest == digest:
                return content
            _links.pop(key, None)
        raise NotFoundError("技能链接无效或已过期，请重新生成")


def _port(request: Request) -> int:
    try:
        if request.client and ip_address(request.client.host).is_loopback:
            return request.scope["server"][1] or 80
    except (ValueError, TypeError, KeyError):
        pass
    raise NotFoundError("仅限本机")


def router(ws: Workspace):
    api = APIRouter()

    @api.post("/api/skills/link")
    def issue(body: Selection, request: Request):
        port = _port(request)
        project = ws.get_project(body.project_id) if body.project_id else None
        with registry._LOCK, registry._errors():
            item, _, digest = _archive(ws, project, body.id, for_agent=True)
            revoke(body.id)
            while len(_links) >= 64:
                del _links[next(iter(_links))]
            key = secrets.token_urlsafe(32)
            url = f"http://127.0.0.1:{port}/skills/{quote(item['name'])}/{key}.zip"
            _links[key] = Link(
                ws, project, body.id, item["scope"] != "builtin", digest, url, time.monotonic() + TTL
            )
            return {"url": url, "text": f"下载并安装此Skill {url}", "expires_in": TTL}

    @api.post("/api/skills/revoke")
    def invalidate(body: Selection, request: Request):
        _port(request)
        revoke(body.id)
        return {"ok": True}

    @api.get("/skills/{name}/{key}.zip", include_in_schema=False)
    def download(name: str, key: str, request: Request):
        port = _port(request)
        content = local_archive(ws, f"http://127.0.0.1:{port}/skills/{quote(name)}/{key}.zip", for_agent=True)
        return Response(
            content,
            media_type="application/zip",
            headers={
                "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}.zip",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    return api
