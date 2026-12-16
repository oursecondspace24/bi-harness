"""Persistent image asset store (`projects/<id>/assets/images/`) for multimodal LLM & external Agent handoff."""

from __future__ import annotations

import base64
import json
import mimetypes
import re
import uuid
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.memory.manager import ProjectMemoryManager

ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
VALID_IMAGE_TAGS = {
    "legacy_board": "旧看板对数截图",
    "caliber_doc": "口径说明/群聊截图",
    "style_ref": "样式参考图",
    "schema_er": "表结构/ER图",
    "patch_ref": "定点修改示意",
    "py_output": "Python 输出图表",
    "other": "其他参考图",
}


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff._-]+", "_", Path(name).name).strip("._")
    return cleaned or "screenshot.png"


class AssetManager:
    def __init__(self, workspace: Workspace, project: ProjectPaths) -> None:
        self.workspace = workspace
        self.project = project
        self.project.images_dir.mkdir(parents=True, exist_ok=True)

    def _load_manifest(self) -> list[dict[str, Any]]:
        if not self.project.assets_manifest_path.exists():
            return []
        try:
            return json.loads(self.project.assets_manifest_path.read_text(encoding="utf-8")).get("assets", [])
        except Exception:
            return []

    def _save_manifest(self, assets: list[dict[str, Any]]) -> None:
        self.project.assets_dir.mkdir(parents=True, exist_ok=True)
        self.project.assets_manifest_path.write_text(
            json.dumps({"updated_at": utc_now_iso(), "assets": assets}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def save_image(
        self,
        *,
        filename: str,
        data_bytes: bytes,
        tag: str = "other",
        caption: str = "",
        extracted_notes: str = "",
    ) -> dict[str, Any]:
        if not data_bytes:
            raise HarnessError("Image file is empty.")
        if tag not in VALID_IMAGE_TAGS:
            tag = "other"

        safe_name = _safe_filename(filename)
        ext = Path(safe_name).suffix.lower()
        if ext not in ALLOWED_IMAGE_EXTS:
            # Default pasted blobs without extension to .png
            ext = ".png"
            safe_name = f"{Path(safe_name).stem}.png"

        asset_id = f"img_{uuid.uuid4().hex[:10]}"
        stored_name = f"{asset_id}_{safe_name}"
        stored_path = self.project.images_dir / stored_name
        stored_path.write_bytes(data_bytes)

        mime = mimetypes.guess_type(stored_name)[0] or "image/png"
        entry = {
            "asset_id": asset_id,
            "filename": safe_name,
            "stored_name": stored_name,
            "rel_path": f"assets/images/{stored_name}",
            "abs_path": str(stored_path.resolve()),
            "mime_type": mime,
            "size_bytes": len(data_bytes),
            "tag": tag,
            "tag_label": VALID_IMAGE_TAGS[tag],
            "caption": caption.strip(),
            "extracted_notes": extracted_notes.strip(),
            "uploaded_at": utc_now_iso(),
            "url": f"/api/projects/{self.project.project_id}/assets/{asset_id}/file",
        }
        assets = self._load_manifest()
        assets.insert(0, entry)
        self._save_manifest(assets)

        ProjectMemoryManager(self.workspace, self.project).refresh_memory_md()
        emit_event(
            self.workspace,
            "asset_updated",
            {"project_id": self.project.project_id, "asset_id": asset_id, "tag": tag},
        )
        return entry

    def add_image_from_path(
        self,
        *,
        source_path: str,
        tag: str = "other",
        caption: str = "",
        extracted_notes: str = "",
    ) -> dict[str, Any]:
        p = Path(source_path).expanduser()
        if not p.is_absolute():
            p = p.resolve() if p.exists() else (self.workspace.root / p).resolve()
        if not p.exists():
            raise NotFoundError(f"Image file '{source_path}' not found.")
        return self.save_image(
            filename=p.name,
            data_bytes=p.read_bytes(),
            tag=tag,
            caption=caption,
            extracted_notes=extracted_notes,
        )

    def list_assets(self, *, tag: str | None = None) -> list[dict[str, Any]]:
        assets = self._load_manifest()
        if tag:
            assets = [a for a in assets if a.get("tag") == tag]
        return assets

    def get_asset(self, asset_id: str) -> dict[str, Any]:
        for a in self._load_manifest():
            if a.get("asset_id") == asset_id:
                return a
        raise NotFoundError(f"Image asset '{asset_id}' not found.")

    def get_asset_path(self, asset_id: str) -> tuple[Path, str]:
        asset = self.get_asset(asset_id)
        stored_name = asset.get("stored_name") or Path(asset["rel_path"]).name
        p = self.project.images_dir / stored_name
        if p.resolve().parent != self.project.images_dir.resolve() or not p.is_file():
            raise NotFoundError(f"Image file missing on disk: {p}")
        return p, asset.get("mime_type") or "image/png"

    def get_asset_base64(self, asset_id: str) -> tuple[str, str, dict[str, Any]]:
        asset = self.get_asset(asset_id)
        p, mime = self.get_asset_path(asset_id)
        b64 = base64.b64encode(p.read_bytes()).decode("ascii")
        return mime, b64, asset

    def update_asset_notes(
        self,
        *,
        asset_id: str,
        tag: str | None = None,
        caption: str | None = None,
        extracted_notes: str | None = None,
        pin_to_memory: bool = False,
    ) -> dict[str, Any]:
        assets = self._load_manifest()
        target = None
        for a in assets:
            if a.get("asset_id") == asset_id:
                if tag and tag in VALID_IMAGE_TAGS:
                    a["tag"] = tag
                    a["tag_label"] = VALID_IMAGE_TAGS[tag]
                if caption is not None:
                    a["caption"] = caption.strip()
                if extracted_notes is not None:
                    a["extracted_notes"] = extracted_notes.strip()
                a["updated_at"] = utc_now_iso()
                target = a
                break
        if target is None:
            raise NotFoundError(f"Image asset '{asset_id}' not found.")

        self._save_manifest(assets)
        mem = ProjectMemoryManager(self.workspace, self.project)
        if pin_to_memory and target.get("extracted_notes"):
            mem.add_note(
                title=f"图片解析_{target.get('caption') or target['filename']}",
                content=target["extracted_notes"],
                tags=[target["tag"], "image_extraction"],
                source_ref=target["rel_path"],
            )
        else:
            mem.refresh_memory_md()

        emit_event(
            self.workspace,
            "asset_updated",
            {"project_id": self.project.project_id, "asset_id": asset_id},
        )
        return target
