//! Portable BIHX image assets (`assets/<sha256>.<ext>`).
//! Mirrors `bi_harness.page.board_assets`.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use bih_core::{fingerprint_bytes, HarnessError, HarnessResult};
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

fn asset_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^assets/([0-9a-f]{64})\.(png|jpg|gif|webp|avif)$").unwrap())
}

fn mime_to_ext(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        _ => None,
    }
}

fn ext_to_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

pub fn pack(folder: &Path, page: &mut Value) -> HarnessResult<()> {
    let Some(widgets) = page.get_mut("widgets").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    for node in widgets {
        let Some(obj) = node.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("image") {
            continue;
        }
        let Some(src) = obj
            .get("src")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            continue;
        };
        let Some((prefix, data)) = src.split_once(',') else {
            return Err(HarnessError::new(
                "请使用本地 PNG、JPEG、GIF、WebP 或 AVIF 图片",
            ));
        };
        let mime = prefix
            .strip_prefix("data:")
            .and_then(|s| s.strip_suffix(";base64"))
            .unwrap_or("");
        let Some(ext) = mime_to_ext(mime) else {
            return Err(HarnessError::new(
                "请使用本地 PNG、JPEG、GIF、WebP 或 AVIF 图片",
            ));
        };
        if data.is_empty() {
            return Err(HarnessError::new("图片数据无效"));
        }
        let raw = B64
            .decode(data.trim())
            .map_err(|_| HarnessError::new("图片数据无效"))?;
        let digest = fingerprint_bytes(&raw);
        let rel = format!("assets/{digest}.{ext}");
        let assets_dir = folder.join("assets");
        fs::create_dir_all(&assets_dir)?;
        fs::write(folder.join(&rel), &raw)?;
        obj.insert("src".into(), json!(rel));
    }
    Ok(())
}

pub fn restore<F>(page: &mut Value, mut read: F) -> HarnessResult<()>
where
    F: FnMut(&str) -> HarnessResult<Vec<u8>>,
{
    let Some(widgets) = page.get_mut("widgets").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    for node in widgets {
        let Some(obj) = node.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("image") {
            continue;
        }
        let Some(src) = obj
            .get("src")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            continue;
        };
        if src.starts_with("data:image/") {
            continue;
        }
        let Some(caps) = asset_path_re().captures(&src) else {
            return Err(HarnessError::new("BIHX 图片路径无效"));
        };
        let expected_hash = &caps[1];
        let ext = &caps[2];
        let raw = read(&src)?;
        if fingerprint_bytes(&raw) != expected_hash {
            return Err(HarnessError::new("BIHX 图片校验失败"));
        }
        let mime = ext_to_mime(ext).ok_or_else(|| HarnessError::new("BIHX 图片路径无效"))?;
        let encoded = format!("data:{mime};base64,{}", B64.encode(&raw));
        obj.insert("src".into(), json!(encoded));
    }
    Ok(())
}
