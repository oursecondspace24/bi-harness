//! Persistent multimodal image asset manager.
//! Mirrors `bi_harness.assets.manager`.

use crate::memory::ProjectMemoryManager;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use bih_core::{
    emit_event, replace_json, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const VALID_IMAGE_TAGS: &[&str] = &[
    "screenshot",
    "legacy_board",
    "caliber_doc",
    "style_ref",
    "chart",
    "other",
];

fn guess_mime(filename: &str) -> &'static str {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        _ => "image/png",
    }
}

pub struct AssetManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

impl<'a> AssetManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    fn load_manifest(&self) -> Value {
        let fp = self.project.assets_manifest_path();
        if !fp.is_file() {
            return json!({"assets": []});
        }
        fs::read_to_string(&fp)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({"assets": []}))
    }

    fn save_manifest(&self, data: &Value) -> HarnessResult<()> {
        fs::create_dir_all(self.project.images_dir())?;
        replace_json(&self.project.assets_manifest_path(), data)
    }

    pub fn list_assets(&self, tag: Option<&str>) -> Vec<Value> {
        let items = self
            .load_manifest()
            .get("assets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        match tag.filter(|t| !t.is_empty()) {
            Some(t) => items
                .into_iter()
                .filter(|a| a.get("tag").and_then(Value::as_str) == Some(t))
                .collect(),
            None => items,
        }
    }

    pub fn save_image(
        &self,
        filename: &str,
        data_bytes: &[u8],
        tag: &str,
        caption: &str,
        extracted_notes: &str,
    ) -> HarnessResult<Value> {
        fs::create_dir_all(self.project.images_dir())?;
        let safe_name = Path::new(filename)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image.png");
        let aid = format!("img_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let ext = Path::new(safe_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png");
        let stored_name = format!("{aid}.{ext}");
        let dest = self.project.images_dir().join(&stored_name);
        fs::write(&dest, data_bytes)?;
        let eff_tag = if VALID_IMAGE_TAGS.contains(&tag) {
            tag
        } else {
            "other"
        };
        let entry = json!({
            "asset_id": aid,
            "filename": safe_name,
            "stored_name": stored_name,
            "mime_type": guess_mime(safe_name),
            "size_bytes": data_bytes.len(),
            "tag": eff_tag,
            "caption": caption,
            "extracted_notes": extracted_notes,
            "created_at": utc_now_iso(),
        });
        let mut manifest = self.load_manifest();
        manifest["assets"].as_array_mut().unwrap().push(entry.clone());
        self.save_manifest(&manifest)?;
        emit_event(
            self.workspace,
            "assets_changed",
            json!({"project_id": self.project.project_id, "asset_id": aid}),
        );
        Ok(entry)
    }

    pub fn get_asset(&self, asset_id: &str) -> HarnessResult<Value> {
        self.list_assets(None)
            .into_iter()
            .find(|a| a.get("asset_id").and_then(Value::as_str) == Some(asset_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知图片资源: {asset_id}")))
    }

    pub fn get_asset_path(&self, asset_id: &str) -> HarnessResult<(PathBuf, String)> {
        let meta = self.get_asset(asset_id)?;
        let stored = meta
            .get("stored_name")
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::not_found("图片路径丢失"))?;
        let p = self.project.images_dir().join(stored);
        if !p.is_file() {
            return Err(HarnessError::not_found("图片文件不存在"));
        }
        let mime = meta
            .get("mime_type")
            .and_then(Value::as_str)
            .unwrap_or("image/png")
            .to_string();
        Ok((p, mime))
    }

    pub fn get_asset_base64(&self, asset_id: &str) -> HarnessResult<(String, String, Value)> {
        let meta = self.get_asset(asset_id)?;
        let (path, mime) = self.get_asset_path(asset_id)?;
        let raw = fs::read(&path)?;
        Ok((mime, B64.encode(&raw), meta))
    }

    pub fn update_asset_notes(
        &self,
        asset_id: &str,
        tag: Option<&str>,
        caption: Option<&str>,
        extracted_notes: Option<&str>,
        pin_to_memory: bool,
    ) -> HarnessResult<Value> {
        let mut manifest = self.load_manifest();
        let assets = manifest["assets"]
            .as_array_mut()
            .ok_or_else(|| HarnessError::not_found(format!("未知图片资源: {asset_id}")))?;
        let pos = assets
            .iter()
            .position(|a| a.get("asset_id").and_then(Value::as_str) == Some(asset_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知图片资源: {asset_id}")))?;
        if let Some(obj) = assets[pos].as_object_mut() {
            if let Some(t) = tag.filter(|t| VALID_IMAGE_TAGS.contains(t)) {
                obj.insert("tag".into(), json!(t));
            }
            if let Some(c) = caption {
                obj.insert("caption".into(), json!(c));
            }
            if let Some(n) = extracted_notes {
                obj.insert("extracted_notes".into(), json!(n));
            }
            obj.insert("updated_at".into(), json!(utc_now_iso()));
        }
        let updated = assets[pos].clone();
        self.save_manifest(&manifest)?;
        if pin_to_memory {
            let title = updated
                .get("caption")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| updated.get("filename").and_then(Value::as_str))
                .unwrap_or(asset_id);
            let notes = updated
                .get("extracted_notes")
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = ProjectMemoryManager::new(self.workspace, self.project.clone()).add_note(
                title,
                notes,
                Some(vec!["image_note".to_string()]),
                asset_id,
            );
        }
        emit_event(
            self.workspace,
            "assets_changed",
            json!({"project_id": self.project.project_id, "asset_id": asset_id}),
        );
        Ok(updated)
    }
}
