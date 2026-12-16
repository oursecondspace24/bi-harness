"""Local skill discovery and explicit two-step installation. Preview never executes the skill."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from ipaddress import ip_address
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urljoin, urlsplit

import httpx
import yaml

from bi_harness.core.env import sanitized_subprocess_env
from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import get_bih_home, get_effective_global_skills_dirs, load_global_settings
from bi_harness.core.storage import RevisionConflict, fingerprint, replace_json

_LOCK = threading.RLock()
_PREVIEWS = {}
_LIMIT = 24 * 1024 * 1024
_IGNORE = {".git", ".venv", "__pycache__", ".DS_Store", "node_modules", ".bih", ".env", ".bih-install.json"}
_NAME = re.compile(r"[\w][\w.-]{0,95}")


def _read(path):
    data = json.loads(path.read_text("utf-8-sig")) if path.is_file() else {}
    if not isinstance(data, dict):
        raise ValueError(f"Invalid {path.name}")
    return data


def _manifest_file(value):
    if not isinstance(value, str) or not value.strip() or not (rel := _relative(value)).name:
        raise ValueError("无效技能文件名")
    return rel.as_posix()


def metadata(directory, *, fallback_name=None):
    manifest = directory / "skill.json"
    if manifest.is_file():
        data = _read(manifest)
    else:
        text = (directory / "SKILL.md").read_text("utf-8-sig")
        data = {}
        if text.startswith("---\n") and "\n---" in text[4:]:
            data = yaml.safe_load(text[4:].split("\n---", 1)[0]) or {}
        if not isinstance(data, dict):
            raise ValueError("Invalid SKILL.md header")
        data.setdefault(
            "title", next((line[2:].strip() for line in text.splitlines() if line.startswith("# ")), "")
        )
    name = str(data.get("name") or fallback_name or directory.name)
    if not _NAME.fullmatch(name) or name.endswith("."):
        raise ValueError("无效技能名称")
    if "macros_file" in data:
        data["macros_file"] = _manifest_file(data["macros_file"])
    if not isinstance(data.get("audits", []), list):
        raise ValueError("无效技能审计定义")
    for entry in data.get("audits", []):
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str) or not entry["name"].strip():
            raise ValueError("无效技能审计名称")
        entry["script"] = _manifest_file(entry.get("script"))
    data.update(
        name=name,
        title=str(data.get("title") or name),
        description=str(data.get("description") or ""),
        version=str(data.get("version") or "0.1.0"),
    )
    return data


def _policies():
    return get_bih_home() / "skill-settings.json"


def _scope(project):
    return fingerprint(str(project.root.resolve())) if project else "user"


def inventory(ws, project=None):
    user_root = get_bih_home() / "skills"
    roots = [("project", project.local_skills_dir)] if project else []
    roots += [
        ("user" if root == user_root else "shared", root)
        for root in get_effective_global_skills_dirs()
        if root.resolve() != ws.skills_dir.resolve()
    ]
    roots.append(("builtin", ws.skills_dir))
    policies = _read(_policies())
    allow_external = load_global_settings()["external_skills"]
    seen = set()
    seen_roots = set()
    for scope, root in roots:
        if not root.is_dir() or root.resolve() in seen_roots:
            continue
        seen_roots.add(root.resolve())
        for d in sorted(root.iterdir()):
            if (
                d.name.startswith(".")
                or not d.is_dir()
                or not ((d / "SKILL.md").is_file() or (d / "skill.json").is_file())
            ):
                continue
            try:
                data = metadata(d)
                installed = _read(d / ".bih-install.json")
            except (ValueError, OSError, yaml.YAMLError, HarnessError):
                continue
            name = data["name"]
            key = fingerprint([scope, str(d.resolve())])[:24]
            configured = policies.get(_scope(project), {}).get(key, policies.get("user", {}).get(key, True))
            enabled = configured and (scope == "builtin" or allow_external)
            shadowed = name in seen
            if enabled:
                seen.add(name)
            yield (
                {
                    **{k: data[k] for k in ("name", "title", "description", "version")},
                    "scope": scope,
                    "path": str(d),
                    "id": key,
                    "enabled": enabled,
                    "configured": configured,
                    "shadowed": shadowed,
                    "source": installed.get("source", str(d)),
                    "revision": installed.get("revision", ""),
                    "ref": installed.get("ref", ""),
                    "subdir": installed.get("subdir", ""),
                    "removable": bool(installed.get("managed"))
                    and scope in ("user", "project")
                    and not d.is_symlink(),
                },
                data,
            )


def change(ws, project, key, action, scope):
    with _LOCK:
        item = next((item for item, _ in inventory(ws, project) if item["id"] == key), None)
        if not item:
            raise HarnessError("技能不存在，请刷新")
        if scope not in ("user", "project") or (scope == "project" and not project):
            raise HarnessError("请选择有效项目")
        if action == "remove":
            if not item["removable"]:
                raise HarnessError("只能移除经本应用安装的技能")
            shutil.rmtree(item["path"])
        elif action in ("enable", "disable"):
            data = _read(_policies())
            data.setdefault(_scope(project if scope == "project" else None), {})[key] = action == "enable"
            replace_json(_policies(), data)
        else:
            raise HarnessError("操作无效")
        # A copied capability must not become valid again after disable/enable.
        from bi_harness.skills.downloads import revoke

        revoke(key)
        return {"ok": True}


def _relative(path):
    rel = PurePosixPath(path.replace("\\", "/"))
    if rel.is_absolute() or ".." in rel.parts or ":" in str(rel):
        raise HarnessError("技能内路径无效")
    return rel


def _files(root):
    count = total = 0
    for folder, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in _IGNORE and not (Path(folder) / d).is_symlink())
        for file in sorted(files):
            p = Path(folder) / file
            if file in _IGNORE or p.is_symlink() or not p.is_file():
                continue
            count += 1
            total += p.stat().st_size
            if count > 1000 or total > _LIMIT:
                raise HarnessError("技能包过大（最多 1000 个文件、24 MiB）")
            yield p.relative_to(root)


def _digest(root):
    if not root.is_dir():
        return None
    return fingerprint([(str(p), hashlib.sha256((root / p).read_bytes()).hexdigest()) for p in _files(root)])


def _validate_https_source(raw_url: str):
    url = urlsplit(raw_url)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise HarnessError("请使用不含认证信息的 HTTPS 地址")
    host = url.hostname.lower().rstrip(".")
    if host in ("localhost", "localhost.localdomain") or host.endswith(".localhost"):
        raise HarnessError("禁止从本地回环地址下载远程技能")
    try:
        ip = ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and (
        ip.is_loopback or ip.is_private or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified
    ):
        raise HarnessError("禁止从内网或回环地址下载远程技能")
    return url


def _fetch(source, folder, ref):
    url = _validate_https_source(source)
    path = unquote(url.path).rstrip("/")
    if path.lower().endswith((".zip", "/skill.md")):
        artifact = folder / "download"
        current_url = source
        for _ in range(6):
            with httpx.stream("GET", current_url, follow_redirects=False, timeout=30) as response:
                if response.status_code in (301, 302, 303, 307, 308) and response.headers.get("location"):
                    current_url = urljoin(current_url, response.headers["location"])
                    _validate_https_source(current_url)
                    continue
                response.raise_for_status()
                with artifact.open("wb") as handle:
                    for chunk in response.iter_bytes(65536):
                        if handle.tell() + len(chunk) > _LIMIT:
                            raise HarnessError("技能包超过 24 MiB")
                        handle.write(chunk)
                break
        else:
            raise HarnessError("下载重定向次数过多")
        if path.lower().endswith("/skill.md"):
            directory = folder / "raw" / Path(path).parent.name
            directory.mkdir(parents=True)
            artifact.rename(directory / "SKILL.md")
            return directory, ""
        return artifact, ""
    if not shutil.which("git"):
        raise HarnessError("当前系统未安装 Git，请改用 ZIP URL 或本地目录")
    args = [
        "git",
        "clone",
        "--depth=1",
        "--single-branch",
        "--quiet",
        "-c",
        "core.symlinks=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "filter.lfs.smudge=",
        "-c",
        "filter.lfs.process=",
    ]
    if ref:
        if not re.fullmatch(r"[\w][\w./-]{0,199}", ref):
            raise HarnessError("无效分支或版本")
        args.extend(["--branch", ref])
    repo = folder / "repo"
    git_env = sanitized_subprocess_env(
        {
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_COUNT": "5",
            "GIT_CONFIG_KEY_0": "core.symlinks",
            "GIT_CONFIG_VALUE_0": "false",
            "GIT_CONFIG_KEY_1": "core.hooksPath",
            "GIT_CONFIG_VALUE_1": "/dev/null",
            "GIT_CONFIG_KEY_2": "protocol.file.allow",
            "GIT_CONFIG_VALUE_2": "never",
            "GIT_CONFIG_KEY_3": "filter.lfs.smudge",
            "GIT_CONFIG_VALUE_3": "",
            "GIT_CONFIG_KEY_4": "filter.lfs.process",
            "GIT_CONFIG_VALUE_4": "",
        }
    )
    subprocess.run(
        [*args, "--", source, str(repo)],
        check=True,
        capture_output=True,
        timeout=60,
        stdin=subprocess.DEVNULL,
        env=git_env,
    )
    return repo, subprocess.check_output(
        ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True, timeout=5
    ).strip()


def _unpack(archive, folder):
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        if len(infos) > 1200 or sum(m.file_size for m in infos) > _LIMIT:
            raise HarnessError("压缩包内容过多")
        total_written = 0
        for item in infos:
            rel = _relative(item.filename)
            if not item.is_dir() and not stat.S_ISLNK(item.external_attr >> 16):
                dest = folder / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                with z.open(item) as f, dest.open("xb") as target:
                    while chunk := f.read(65536):
                        total_written += len(chunk)
                        if total_written > _LIMIT:
                            raise HarnessError("压缩包内容过多")
                        target.write(chunk)
    return folder


def discard(token):
    with _LOCK:
        entry = _PREVIEWS.pop(token, None)
        if entry:
            entry[1].cleanup()


@contextmanager
def _errors():
    try:
        yield
    except (
        subprocess.SubprocessError,
        OSError,
        httpx.HTTPError,
        zipfile.BadZipFile,
        ValueError,
        yaml.YAMLError,
    ) as exc:
        raise HarnessError(f"无法读取技能，请检查来源、版本和文件格式（{type(exc).__name__}）") from exc


def preview(ws, project, source, scope="user", ref="", subdir=""):
    if scope not in ("user", "project") or (scope == "project" and not project):
        raise HarnessError("请选择技能安装范围")
    if not source.strip():
        raise HarnessError("请提供技能来源")
    source = source.strip()
    temp = tempfile.TemporaryDirectory(prefix="bih-skill-")
    base = Path(temp.name)
    try:
        with _errors():
            revision = ""
            if source.startswith("http://127.0.0.1:"):
                # This resolves only a previously issued local capability. It
                # never performs an arbitrary HTTP request or follows redirects.
                from bi_harness.skills.downloads import local_archive

                artifact = base / "shared-skill.zip"
                artifact.write_bytes(local_archive(ws, source))
                src = artifact
                revision = fingerprint(artifact.read_bytes())
            elif "://" in source:
                src, revision = _fetch(source, base, ref)
            else:
                src = Path(source).expanduser().resolve()
                if src.name.lower() == "skill.md":
                    src = src.parent
                source = str(src)
            if src.is_file() and zipfile.is_zipfile(src):
                src = _unpack(src, base / "unpacked")
            root = (src / _relative(subdir)).resolve()
            if not root.is_relative_to(src.resolve()):
                raise HarnessError("请选择仓库内的技能子目录")
            if not (root / "SKILL.md").is_file():
                candidates = [x for x in root.glob("*/SKILL.md") if not x.parent.is_symlink()]
                if len(candidates) != 1:
                    raise HarnessError("未找到唯一的 SKILL.md，请指定技能所在子目录")
                root = candidates[0].parent
            staged = base / "stage"
            staged.mkdir()
            files = list(_files(root))
            for f in files:
                (staged / f).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / f, staged / f)
            if not (staged / "SKILL.md").is_file():
                raise HarnessError("缺少 SKILL.md")
            # Use only the frozen bytes for the preview. A temporary folder name
            # (stage, repo, unpacked) is never the installed skill's identity.
            fallback = root.name
            if root == src.resolve() and (revision or src == base / "unpacked"):
                fallback = Path(unquote(urlsplit(source).path)).stem
            meta = metadata(staged, fallback_name=fallback)
            name = meta["name"]
            target = (project.local_skills_dir if scope == "project" else get_bih_home() / "skills") / name
            if target.is_symlink() or (target.exists() and not _read(target / ".bih-install.json").get("managed")):
                raise HarnessError("同名目录并非应用安装，请手动处理后重试")
            old = _digest(target)
            token = uuid.uuid4().hex
            ver = revision or _digest(staged)
            scripts = [
                f.as_posix()
                for f in files
                if f.suffix.lower()
                in {".py", ".sh", ".ps1", ".cmd", ".bat", ".sql", ".js", ".mjs", ".ts", ".rb", ".exe", ".wasm"}
                or f.parts[0] == "scripts"
            ]
            replace_json(
                staged / ".bih-install.json",
                {"managed": True, "source": source, "ref": ref, "subdir": subdir, "revision": ver},
            )
            result = {
                **{k: meta[k] for k in ("title", "description", "version")},
                "name": name,
                "token": token,
                "scope": scope,
                "source": source,
                "revision": ver,
                "scripts": scripts,
                "overwrite": old is not None,
            }
            with _LOCK:
                for k, old_preview in list(_PREVIEWS.items()):
                    if old_preview[0] < time.monotonic() or len(_PREVIEWS) >= 32:
                        discard(k)
                _PREVIEWS[token] = (time.monotonic() + 600, temp, staged, target, old, result, project)
            return result
    except BaseException:
        temp.cleanup()
        raise


def install(ws, token):
    with _LOCK, _errors():
        entry = _PREVIEWS.pop(token, None)
        if not entry:
            raise HarnessError("预览已失效，请重新确认")
        expires, temp, staged, target, old, result, project = entry
        with temp:
            if expires < time.monotonic() or _digest(target) != old:
                raise RevisionConflict("预览到期或安装目录已变更，请重新确认")
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target.parent, prefix=".install-") as td:
                new = Path(td) / "new"
                shutil.copytree(staged, new)
                backup = Path(td) / "previous"
                if target.exists():
                    target.rename(backup)
                try:
                    new.rename(target)
                except Exception:
                    if backup.exists():
                        backup.rename(target)
                    raise
            scope = result["scope"]
            change(ws, project, fingerprint([scope, str(target.resolve())])[:24], "enable", scope)
            return {"ok": True, "name": result["name"], "scope": scope}
