//! Section-card read-time adapter and stable IDs mirroring `bi_harness.page.sections`.

use bih_core::{fingerprint_bytes, HarnessError, HarnessResult};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const SECTION_CARD_PREFIX: &str = "__bih_section_";
pub const SECTION_CARD_MARKER: &str = "section_card";
pub const HERO_CARD_ID: &str = "__bih_hero";
pub const MIN_CONTAINER_REFERENCE_PADDING: i64 = 8;
pub const HERO_TEXT_FIELDS: &[&str] = &[
    "title",
    "subtitle",
    "org_badge",
    "caliber_note",
    "data_range",
];

pub fn section_card_id(section: &str) -> String {
    let digest = fingerprint_bytes(section.as_bytes());
    format!("{SECTION_CARD_PREFIX}{}", &digest[..20])
}

fn section_code(widget: &Map<String, Value>) -> String {
    match widget.get("section") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => "00".to_string(),
    }
}

fn is_generated_section_card(widget: &Map<String, Value>) -> bool {
    if widget.get(SECTION_CARD_MARKER).and_then(Value::as_bool) != Some(true)
        || widget.get("type").and_then(Value::as_str) != Some("card")
        || widget
            .get("parent_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        return false;
    }
    let Some(wid) = widget.get("id").and_then(Value::as_str) else {
        return false;
    };
    let base = section_card_id(&section_code(widget));
    let pat = format!(r"^{}(?:_[1-9][0-9]*)?$", regex::escape(&base));
    Regex::new(&pat).is_ok_and(|re| re.is_match(wid))
}

fn ensure_hero(
    page: &Map<String, Value>,
    widgets: &mut Vec<Value>,
    reserved_ids: &mut HashSet<String>,
) -> HarnessResult<()> {
    if !page.get("title").is_some_and(Value::is_string) {
        return Ok(());
    }
    let hero_re = Regex::new(&format!(r"^{HERO_CARD_ID}(?:_[1-9]\d*)?$")).unwrap();
    let mut hero_idx: Option<usize> = None;

    for (idx, w) in widgets.iter_mut().enumerate() {
        let Some(obj) = w.as_object_mut() else {
            continue;
        };
        let marker = obj.remove("hero_card");
        if marker.and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let valid = obj.get("type").and_then(Value::as_str) == Some("card")
            && obj
                .get("parent_id")
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
            && obj.get(SECTION_CARD_MARKER).and_then(Value::as_bool) != Some(true)
            && obj
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| hero_re.is_match(id));
        if !valid {
            continue;
        }
        if hero_idx.is_some() {
            return Err(HarnessError::new("看板只能有一张页首卡片"));
        }
        hero_idx = Some(idx);
    }

    let (hero_id, existing_style) = if let Some(idx) = hero_idx {
        let removed = widgets.remove(idx);
        let obj = removed.as_object().unwrap();
        let id = obj["id"].as_str().unwrap().to_string();
        let style = obj.get("style").and_then(Value::as_object).cloned();
        (id, style)
    } else {
        let mut wid = HERO_CARD_ID.to_string();
        let mut suffix = 0usize;
        while reserved_ids.contains(&wid) {
            suffix += 1;
            wid = format!("{HERO_CARD_ID}_{suffix}");
        }
        reserved_ids.insert(wid.clone());
        (wid, None)
    };

    if widgets
        .iter()
        .any(|w| w.get("parent_id").and_then(Value::as_str) == Some(hero_id.as_str()))
    {
        return Err(HarnessError::new("页首卡片固定展示看板信息，不能添加子项"));
    }

    let mut style = Map::new();
    style.insert("padding".into(), json!(24));
    if let Some(s) = existing_style {
        for (k, v) in s {
            style.insert(k, v);
        }
    }

    let mut hero_obj = Map::new();
    hero_obj.insert("id".into(), json!(hero_id));
    hero_obj.insert("type".into(), json!("card"));
    hero_obj.insert("hero_card".into(), json!(true));
    for &field in HERO_TEXT_FIELDS {
        if let Some(v) = page.get(field) {
            if !v.is_null() {
                hero_obj.insert(field.into(), v.clone());
            }
        }
    }
    hero_obj.insert("style".into(), Value::Object(style));
    widgets.push(Value::Object(hero_obj));
    Ok(())
}

pub fn sanitize_section_card_markers(page: &Value) -> Value {
    let mut result = page.clone();
    if let Some(widgets) = result.get_mut("widgets").and_then(Value::as_array_mut) {
        for w in widgets.iter_mut() {
            let Some(obj) = w.as_object_mut() else {
                continue;
            };
            if obj.get(SECTION_CARD_MARKER).and_then(Value::as_bool) == Some(true)
                && !is_generated_section_card(obj)
            {
                obj.remove(SECTION_CARD_MARKER);
            }
            if matches!(
                obj.get("type").and_then(Value::as_str),
                Some("card" | "layout")
            ) {
                if let Some(style) = obj.get_mut("style").and_then(Value::as_object_mut) {
                    if let Some(pad) = style.get("padding").and_then(Value::as_i64) {
                        style.insert(
                            "padding".into(),
                            json!(pad.max(MIN_CONTAINER_REFERENCE_PADDING)),
                        );
                    }
                }
            }
        }
    }
    result
}

pub fn adapt_section_cards(page: &Value) -> HarnessResult<Value> {
    let mut result = sanitize_section_card_markers(page);
    let Some(page_obj) = result.as_object_mut() else {
        return Err(HarnessError::new("看板页面格式不匹配"));
    };
    let page_snapshot = page_obj.clone();
    let widgets = page_obj
        .entry("widgets")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| HarnessError::new("看板页面格式不匹配"))?;

    let mut existing_wrappers: HashMap<String, usize> = HashMap::new();
    let mut reserved_ids: HashSet<String> = HashSet::new();
    for (idx, w) in widgets.iter().enumerate() {
        let obj = w
            .as_object()
            .ok_or_else(|| HarnessError::new("看板组件格式不匹配"))?;
        if let Some(wid) = obj.get("id").and_then(Value::as_str) {
            reserved_ids.insert(wid.to_string());
        }
        if is_generated_section_card(obj) {
            let code = section_code(obj);
            if existing_wrappers.contains_key(&code) {
                return Err(HarnessError::new(format!("重复的分区卡片：{code}")));
            }
            existing_wrappers.insert(code, idx);
        }
    }

    ensure_hero(&page_snapshot, widgets, &mut reserved_ids)?;

    // Collect root non-container widgets that need section wrapping.
    let mut by_section: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, w) in widgets.iter().enumerate() {
        let obj = w.as_object().unwrap();
        let has_parent = obj
            .get("parent_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        let is_container = matches!(
            obj.get("type").and_then(Value::as_str),
            Some("card" | "layout")
        );
        if !has_parent && !is_generated_section_card(obj) && !is_container {
            by_section.entry(section_code(obj)).or_default().push(idx);
        }
    }

    if by_section.is_empty() {
        return Ok(result);
    }

    let mut new_wrappers: Vec<Value> = Vec::new();
    for (code, indices) in &by_section {
        let wrapper_id = if let Some(&w_idx) = existing_wrappers.get(code) {
            widgets[w_idx]["id"].as_str().unwrap().to_string()
        } else {
            let preferred = indices.iter().find_map(|&i| {
                widgets[i]
                    .get("section_title")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            });
            let title = preferred.unwrap_or_else(|| {
                if code == "00" {
                    "核心概览".to_string()
                } else {
                    format!("专题分析 {code}")
                }
            });
            let base = section_card_id(code);
            let mut wid = base.clone();
            let mut suffix = 1usize;
            while reserved_ids.contains(&wid) {
                wid = format!("{base}_{suffix}");
                suffix += 1;
            }
            reserved_ids.insert(wid.clone());
            let mut w_obj = Map::new();
            w_obj.insert("id".into(), json!(wid));
            w_obj.insert("type".into(), json!("card"));
            w_obj.insert("title".into(), json!(title));
            w_obj.insert("section".into(), json!(code));
            w_obj.insert(SECTION_CARD_MARKER.into(), json!(true));
            w_obj.insert("layout".into(), json!("grid"));
            w_obj.insert("show_title".into(), json!(false));
            w_obj.insert("style".into(), json!({"padding": 16}));
            new_wrappers.push(Value::Object(w_obj));
            wid
        };

        for &idx in indices {
            if let Some(obj) = widgets[idx].as_object_mut() {
                obj.insert("parent_id".into(), json!(wrapper_id));
            }
        }
    }

    if !new_wrappers.is_empty() {
        let mut combined = new_wrappers;
        combined.append(widgets);
        *widgets = combined;
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_card_id_matches_python_sha256() {
        assert_eq!(section_card_id("00"), "__bih_section_f1534392279bddbf9d43");
    }

    #[test]
    fn root_layout_is_not_wrapped_into_section_card() {
        let page = json!({
            "title": "企业版成交分析看板",
            "widgets": [
                {"id": "enterprise_deal_root", "type": "layout", "title": "root", "show_title": false},
                {"id": "enterprise_deal", "type": "html", "title": "deal", "parent_id": "enterprise_deal_root", "html": "<div/>"}
            ]
        });
        let adapted = adapt_section_cards(&page).unwrap();
        let ws = adapted["widgets"].as_array().unwrap();
        assert!(!ws.iter().any(|w| w.get("section_card") == Some(&json!(true))));
        assert!(ws.iter().any(|w| w.get("hero_card") == Some(&json!(true))));
    }
}
