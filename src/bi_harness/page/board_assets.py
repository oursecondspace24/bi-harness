"""Portable BIHX image assets. Never dereference a host path or a remote URL."""

import base64
import binascii
import re
from hashlib import sha256

from bi_harness.core.errors import HarnessError

_MIME = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "avif": "image/avif"}
_EXT = {v: k for k, v in _MIME.items()}
_PATH = re.compile(r"assets/([0-9a-f]{64})\.(png|jpg|gif|webp|avif)")


def pack(folder, page):
    for node in page.get("widgets", []):
        if node.get("type") != "image" or not node.get("src"):
            continue
        prefix, _, data = node["src"].partition(",")
        mime = prefix.removeprefix("data:").removesuffix(";base64")
        if prefix != f"data:{mime};base64" or mime not in _EXT or not data:
            raise HarnessError("请使用本地 PNG、JPEG、GIF、WebP 或 AVIF 图片")
        try:
            raw = base64.b64decode(data, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise HarnessError("图片数据无效") from exc
        filename = f"assets/{sha256(raw).hexdigest()}.{_EXT[mime]}"
        (folder / "assets").mkdir(exist_ok=True)
        (folder / filename).write_bytes(raw)
        node["src"] = filename


def restore(page, read):
    for node in page.get("widgets", []):
        if node.get("type") != "image" or not node.get("src"):
            continue
        match = _PATH.fullmatch(node["src"])
        if not match:
            raise HarnessError("BIHX 图片路径无效")
        raw = read(node["src"])
        if sha256(raw).hexdigest() != match[1]:
            raise HarnessError("BIHX 图片校验失败")
        node["src"] = f"data:{_MIME[match[2]]};base64," + base64.b64encode(raw).decode("ascii")
