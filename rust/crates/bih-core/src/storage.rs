//! Atomic file writes and canonical SHA-256 fingerprinting mirroring `bi_harness.core.storage`.

use crate::errors::{HarnessError, HarnessResult};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use tempfile::Builder;

/// Compute lowercase hex SHA-256 digest of raw bytes.
pub fn fingerprint_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn sort_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<String, Value> =
                map.iter().map(|(k, v)| (k.clone(), sort_json(v))).collect();
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sort_json).collect()),
        other => other.clone(),
    }
}

/// Compute SHA-256 fingerprint of a JSON value using sorted keys and compact separators
/// (identical to Python `json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`).
pub fn fingerprint_json<T: Serialize>(value: &T) -> HarnessResult<String> {
    let v = serde_json::to_value(value)?;
    let sorted = sort_json(&v);
    let compact = serde_json::to_string(&sorted)?;
    Ok(fingerprint_bytes(compact.as_bytes()))
}

/// Atomically replace a UTF-8 text file via temp file in the same directory.
pub fn replace_text(path: &Path, text: &str) -> HarnessResult<()> {
    replace_with(path, |file| {
        file.write_all(text.as_bytes())?;
        Ok(())
    })
}

/// Publish a streamed file only after the writer has completed successfully.
pub fn replace_with<T>(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> HarnessResult<T>,
) -> HarnessResult<T> {
    let parent = path
        .parent()
        .ok_or_else(|| HarnessError::new(format!("路径缺少父目录: {}", path.display())))?;
    fs::create_dir_all(parent)?;

    let existing_perms = fs::metadata(path).ok().map(|m| m.permissions());

    let mut tmp = Builder::new().prefix(".bih-tmp-").tempfile_in(parent)?;
    let result = write(tmp.as_file_mut())?;
    tmp.flush()?;
    if let Some(perms) = existing_perms {
        let _ = fs::set_permissions(tmp.path(), perms);
    }
    tmp.persist(path).map_err(|e| HarnessError::from(e.error))?;
    Ok(result)
}

/// Atomically write pretty-printed JSON (matching Python `indent=2, ensure_ascii=False`).
pub fn replace_json<T: Serialize>(path: &Path, value: &T) -> HarnessResult<()> {
    let json = serde_json::to_string_pretty(value)?;
    replace_text(path, &json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_fingerprint_matches_python_sorted_compact_json() {
        let a = json!({"b": 2, "a": {"y": true, "x": "中文"}});
        let b = json!({"a": {"x": "中文", "y": true}, "b": 2});
        assert_eq!(fingerprint_json(&a).unwrap(), fingerprint_json(&b).unwrap());
        let expected = fingerprint_bytes(r#"{"a":{"x":"中文","y":true},"b":2}"#.as_bytes());
        assert_eq!(fingerprint_json(&a).unwrap(), expected);
    }

    #[test]
    fn failed_stream_preserves_previous_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.html");
        replace_text(&path, "previous").unwrap();
        let result: HarnessResult<()> = replace_with(&path, |file| {
            file.write_all(b"partial")?;
            Err(HarnessError::new("interrupted"))
        });
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn atomic_replace_json_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("state.json");
        replace_json(&target, &json!({"ok": true, "n": 42})).unwrap();
        let read: Value = serde_json::from_str(&fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(read["n"], 42);
    }
}
