//! Card ownership tree validation, subtree revisions, and restructuring mirroring `bi_harness.page.tree`.

use bih_core::{fingerprint_json, HarnessError, HarnessResult};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub const MAX_DEPTH: usize = 32;

pub fn is_container(widget: &Value) -> bool {
    matches!(
        widget.get("type").and_then(Value::as_str),
        Some("card" | "layout")
    )
}

pub fn validate_tree(page: &Value) -> HarnessResult<()> {
    let widgets = page
        .get("widgets")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("看板页面缺少 widgets 列表"))?;

    let mut by_id: HashMap<&str, &Value> = HashMap::new();
    for w in widgets {
        let id = w
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| HarnessError::new("重复或缺少组件 ID"))?;
        if by_id.insert(id, w).is_some() {
            return Err(HarnessError::new("重复或缺少组件 ID"));
        }
    }

    let mut depths: HashMap<&str, usize> = HashMap::new();
    for &wid in by_id.keys() {
        let mut trail: Vec<&str> = Vec::new();
        let mut cur: Option<&str> = Some(wid);
        while let Some(key) = cur {
            if depths.contains_key(key) {
                break;
            }
            if trail.contains(&key) {
                return Err(HarnessError::new("卡片不能嵌入自身或子卡片"));
            }
            trail.push(key);
            if trail.len() > MAX_DEPTH {
                return Err(HarnessError::new(format!(
                    "卡片嵌套不能超过 {MAX_DEPTH} 层"
                )));
            }
            let parent = by_id[key]
                .get("parent_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if let Some(pid) = parent {
                let Some(parent_w) = by_id.get(pid) else {
                    return Err(HarnessError::new(format!(
                        "父卡片不存在或不是卡片 / 布局容器：{pid}"
                    )));
                };
                if !is_container(parent_w) {
                    return Err(HarnessError::new(format!(
                        "父卡片不存在或不是卡片 / 布局容器：{pid}"
                    )));
                }
                if parent_w.get("hero_card").and_then(Value::as_bool) == Some(true) {
                    return Err(HarnessError::new("页首卡片不能添加子项"));
                }
            }
            cur = parent;
        }
        let mut depth = cur.and_then(|k| depths.get(k).copied()).unwrap_or(0);
        for child in trail.into_iter().rev() {
            depth += 1;
            if depth > MAX_DEPTH {
                return Err(HarnessError::new(format!(
                    "卡片嵌套不能超过 {MAX_DEPTH} 层"
                )));
            }
            depths.insert(child, depth);
        }
    }
    Ok(())
}

pub fn subtree_ids(page: &Value, widget_id: &str) -> HarnessResult<Vec<String>> {
    let widgets = page
        .get("widgets")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("看板页面缺少 widgets 列表"))?;

    let mut children: HashMap<Option<String>, Vec<String>> = HashMap::new();
    let mut seen = false;
    for w in widgets {
        let wid = w["id"].as_str().unwrap_or_default().to_string();
        if wid == widget_id {
            seen = true;
        }
        let pid = w
            .get("parent_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from);
        children.entry(pid).or_default().push(wid);
    }
    if !seen {
        return Err(HarnessError::not_found(format!("组件已删除：{widget_id}")));
    }

    let mut order = Vec::new();
    let mut visited = HashSet::new();
    let mut stack = vec![widget_id.to_string()];
    while let Some(wid) = stack.pop() {
        if !visited.insert(wid.clone()) {
            return Err(HarnessError::new("卡片 ID 重复或循环引用"));
        }
        if let Some(kids) = children.get(&Some(wid.clone())) {
            for kid in kids.iter().rev() {
                stack.push(kid.clone());
            }
        }
        order.push(wid);
    }
    Ok(order)
}

pub fn subtree_revisions(page: &Value, widget_id: &str) -> HarnessResult<Vec<(String, String)>> {
    let ids = subtree_ids(page, widget_id)?;
    let by_id: HashMap<&str, &Value> = page["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|w| w.get("id").and_then(Value::as_str).map(|id| (id, w)))
        .collect();
    let mut out = Vec::with_capacity(ids.len());
    for wid in ids {
        let rev = fingerprint_json(by_id[wid.as_str()])?;
        out.push((wid, rev));
    }
    Ok(out)
}

pub fn subtree_revision(page: &Value, widget_id: &str) -> HarnessResult<String> {
    let pairs = subtree_revisions(page, widget_id)?;
    fingerprint_json(&pairs)
}

pub fn restructure(
    page: &mut Value,
    action: &str,
    ids: &[String],
    parent_id: Option<&str>,
    index: Option<usize>,
) -> HarnessResult<Map<String, Value>> {
    if !matches!(action, "copy" | "move" | "delete") {
        return Err(HarnessError::new("未知卡片操作"));
    }
    if ids.is_empty() {
        return Err(HarnessError::new("缺少目标卡片 ID"));
    }
    let widgets = page
        .get_mut("widgets")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| HarnessError::new("看板页面缺少 widgets 列表"))?;

    let root_id = &ids[0];
    let root = widgets
        .iter()
        .find(|w| w.get("id").and_then(Value::as_str) == Some(root_id.as_str()))
        .cloned()
        .ok_or_else(|| HarnessError::not_found(format!("组件已删除：{root_id}")))?;
    if root.get("hero_card").and_then(Value::as_bool) == Some(true) {
        return Err(HarnessError::new("页首卡片不能移动、复制、删除或添加子项"));
    }
    if let Some(pid) = parent_id {
        if let Some(p) = widgets
            .iter()
            .find(|w| w.get("id").and_then(Value::as_str) == Some(pid))
        {
            if p.get("hero_card").and_then(Value::as_bool) == Some(true) {
                return Err(HarnessError::new("页首卡片不能移动、复制、删除或添加子项"));
            }
        }
    }

    let affected: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if action == "delete" {
        widgets.retain(|w| {
            w.get("id")
                .and_then(Value::as_str)
                .is_none_or(|id| !affected.contains(id))
        });
        return Ok(Map::new());
    }

    if let Some(pid) = parent_id {
        if affected.contains(pid) {
            return Err(HarnessError::new("不能移动或复制到自身或子卡片"));
        }
    }

    let mut mapping = Map::new();
    let effective_parent = if action == "copy" && parent_id.is_none() {
        root.get("parent_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
    } else {
        parent_id.filter(|s| !s.is_empty()).map(String::from)
    };

    let mut bundle: Vec<Value> = if action == "copy" {
        let id_map: HashMap<String, String> = ids
            .iter()
            .map(|old| (old.clone(), format!("w_{}", Uuid::new_v4().simple())))
            .collect();
        for (old, new_id) in &id_map {
            mapping.insert(old.clone(), json!(new_id));
        }
        let mut cloned = Vec::new();
        for old in ids {
            if let Some(orig) = widgets
                .iter()
                .find(|w| w.get("id").and_then(Value::as_str) == Some(old.as_str()))
            {
                let mut w = orig.clone();
                if let Some(obj) = w.as_object_mut() {
                    obj.insert("id".into(), json!(id_map[old]));
                    if let Some(pid) = obj.get("parent_id").and_then(Value::as_str).map(String::from)
                    {
                        if let Some(mapped) = id_map.get(&pid) {
                            obj.insert("parent_id".into(), json!(mapped));
                        }
                    }
                }
                cloned.push(w);
            }
        }
        if let Some(first) = cloned.first_mut().and_then(Value::as_object_mut) {
            let old_title = first
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("卡片");
            first.insert("title".into(), json!(format!("{old_title} · 副本")));
            first.remove("section_card");
        }
        cloned
    } else {
        widgets.retain(|w| w.get("id").and_then(Value::as_str) != Some(root_id.as_str()));
        vec![root]
    };

    if let Some(first) = bundle.first_mut().and_then(Value::as_object_mut) {
        if let Some(ref pid) = effective_parent {
            first.insert("parent_id".into(), json!(pid));
            first.remove("section_card");
        } else {
            first.remove("parent_id");
        }
    }

    let siblings: Vec<usize> = widgets
        .iter()
        .enumerate()
        .filter_map(|(i, w)| {
            let wp = w
                .get("parent_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            (wp == effective_parent.as_deref()).then_some(i)
        })
        .collect();

    let insert_pos = match index {
        Some(idx) if idx <= siblings.len() => {
            if idx < siblings.len() {
                siblings[idx]
            } else {
                widgets.len()
            }
        }
        Some(_) => return Err(HarnessError::new("卡片位置已失效")),
        None => widgets.len(),
    };

    for (offset, item) in bundle.into_iter().enumerate() {
        widgets.insert(insert_pos + offset, item);
    }

    Ok(mapping)
}
