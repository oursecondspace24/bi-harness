//! SQLite change coordinator (`changes.sqlite3`) with minimal per-widget undo/redo,
//! display/widget SSE event log, and tree restructuring.
//! Mirrors `bi_harness.page.changes`.

use crate::manager::PageManager;
use crate::sections::adapt_section_cards;
use crate::tree;
use bih_core::{
    fingerprint_json, replace_json, utc_now_iso, HarnessError, HarnessResult, ProjectPaths,
};
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use uuid::Uuid;

const DISPLAY_FIELDS: &[&str] = &[
    "title",
    "subtitle",
    "org_badge",
    "caliber_note",
    "data_range",
    "theme",
];

fn db_path(p: &ProjectPaths) -> PathBuf {
    p.document_dir()
        .join(".studio-runtime")
        .join("changes.sqlite3")
}

pub fn open_changes_db(p: &ProjectPaths, write: bool) -> HarnessResult<Option<Connection>> {
    let path = db_path(p);
    if !write && !path.is_file() {
        return Ok(None);
    }
    if write {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
    }
    let con = Connection::open(&path)
        .map_err(|e| HarnessError::new(format!("打开变更日志库失败: {e}")))?;
    let _ = con.busy_timeout(Duration::from_secs(12));
    if write {
        con.execute_batch(
            "CREATE TABLE IF NOT EXISTS changes (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                gid TEXT,
                widget TEXT,
                before TEXT,
                after TEXT,
                undone INTEGER DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                content TEXT
             );",
        )
        .map_err(|e| HarnessError::new(format!("初始化变更日志表失败: {e}")))?;
    } else {
        let has_events: bool = con
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='events')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !has_events {
            return Ok(None);
        }
    }
    Ok(Some(con))
}

pub fn record_event(con: &Connection, ev: &Value) -> HarnessResult<i64> {
    let content = serde_json::to_string(ev)?;
    con.execute("INSERT INTO events(content) VALUES (?1)", params![content])
        .map_err(|e| HarnessError::new(format!("写入变更事件失败: {e}")))?;
    let seq = con.last_insert_rowid();
    let _ = con.execute("DELETE FROM events WHERE seq <= ?1", params![seq - 512]);
    Ok(seq)
}

pub fn remember_change(
    con: &Connection,
    gid: &str,
    widget: Option<&str>,
    before: &Value,
    after: &Value,
) -> HarnessResult<()> {
    let _ = con.execute("DELETE FROM changes WHERE undone = 1", []);
    con.execute(
        "INSERT INTO changes(gid, widget, before, after) VALUES (?1, ?2, ?3, ?4)",
        params![
            gid,
            widget,
            serde_json::to_string(before)?,
            serde_json::to_string(after)?
        ],
    )
    .map_err(|e| HarnessError::new(format!("写入撤销记录失败: {e}")))?;
    Ok(())
}

pub fn prune_history(con: &Connection) {
    let _ = con.execute(
        "DELETE FROM changes WHERE gid NOT IN \
         (SELECT gid FROM changes GROUP BY gid ORDER BY max(seq) DESC LIMIT 100)",
        [],
    );
}

pub fn cursor(p: &ProjectPaths) -> HarnessResult<i64> {
    let Some(con) = open_changes_db(p, false)? else {
        return Ok(0);
    };
    let max_seq: Option<i64> = con
        .query_row("SELECT max(seq) FROM events", [], |r| r.get(0))
        .unwrap_or(None);
    Ok(max_seq.unwrap_or(0))
}

pub fn feed(p: &ProjectPaths, after: i64) -> HarnessResult<Value> {
    let Some(con) = open_changes_db(p, false)? else {
        return Ok(json!({"cursor": 0, "events": []}));
    };
    let (low, high): (Option<i64>, Option<i64>) = con
        .query_row("SELECT min(seq), max(seq) FROM events", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap_or((None, None));
    if after > high.unwrap_or(0) || low.is_some_and(|l| after < l - 1) {
        return Ok(json!({"cursor": high.unwrap_or(0), "reset": true, "events": []}));
    }
    let mut stmt = con
        .prepare("SELECT seq, content FROM events WHERE seq > ?1 ORDER BY seq LIMIT 100")
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let mut rows = stmt
        .query(params![after])
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let mut events = Vec::new();
    let mut last_seq = after;
    while let Some(row) = rows.next().map_err(|e| HarnessError::new(e.to_string()))? {
        let seq: i64 = row.get(0).map_err(|e| HarnessError::new(e.to_string()))?;
        let raw: String = row.get(1).map_err(|e| HarnessError::new(e.to_string()))?;
        let mut obj: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        if let Some(m) = obj.as_object_mut() {
            m.insert("seq".into(), json!(seq));
        }
        events.push(obj);
        last_seq = seq;
    }
    Ok(json!({"cursor": last_seq, "events": events}))
}

pub fn history_state(p: &ProjectPaths) -> HarnessResult<Value> {
    let Some(con) = open_changes_db(p, false)? else {
        return Ok(json!({}));
    };
    let undo_row: Option<(String, Option<String>)> = con
        .query_row(
            "SELECT gid, widget FROM changes WHERE undone = 0 ORDER BY seq DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    let redo_row: Option<String> = con
        .query_row(
            "SELECT gid FROM changes WHERE undone = 1 ORDER BY seq LIMIT 1",
            [],
            |r| r.get(0),
        )
        .ok();
    Ok(json!({
        "undo": undo_row.as_ref().map(|(g, _)| g.as_str()),
        "widget_id": undo_row.as_ref().and_then(|(_, w)| w.as_deref()),
        "redo": redo_row.as_deref(),
    }))
}

pub fn metadata_revision(page: Option<&Value>) -> HarnessResult<String> {
    let mut stripped = Map::new();
    if let Some(obj) = page.and_then(Value::as_object) {
        for (k, v) in obj {
            if k != "updated_at" && k != "widgets" {
                stripped.insert(k.clone(), v.clone());
            }
        }
    }
    fingerprint_json(&stripped)
}

pub fn revisions(page: Option<&Value>) -> HarnessResult<Map<String, Value>> {
    let mut out = Map::new();
    if let Some(ws) = page
        .and_then(|p| p.get("widgets"))
        .and_then(Value::as_array)
    {
        for w in ws {
            if let Some(id) = w.get("id").and_then(Value::as_str) {
                out.insert(id.to_string(), json!(fingerprint_json(w)?));
            }
        }
    }
    Ok(out)
}

pub fn check_revision(current: &Value, expected: Option<&str>) -> HarnessResult<()> {
    if let Some(exp) = expected {
        let actual = fingerprint_json(current)?;
        if exp != actual {
            let mut details = Map::new();
            details.insert("current".into(), current.clone());
            details.insert("revision".into(), json!(actual));
            return Err(
                HarnessError::revision_conflict("组件已在其他窗口变更，请对比最新版本后重试。")
                    .with_details(details),
            );
        }
    }
    Ok(())
}

pub fn data_key(widget: Option<&Value>) -> Value {
    let Some(w) = widget else {
        return Value::Null;
    };
    let sparks: Vec<Value> = w
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|it| {
                    let obj = it.as_object()?;
                    obj.get("sparkline_view")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    Some(json!({
                        "field": obj.get("field").cloned().unwrap_or(Value::Null),
                        "sparkline_view": obj.get("sparkline_view").cloned().unwrap_or(Value::Null),
                        "sparkline_x": obj.get("sparkline_x").cloned().unwrap_or(Value::Null),
                        "sparkline_y": obj.get("sparkline_y").cloned().unwrap_or(Value::Null),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "query": w.get("query").cloned().unwrap_or(Value::Null),
        "rows": w.get("rows").cloned().unwrap_or(Value::Null),
        "slot": w.get("slot").cloned().unwrap_or(Value::Null),
        "markdown": w.get("markdown").cloned().unwrap_or(Value::Null),
        "source": w.get("source").cloned().unwrap_or(Value::Null),
        "lineage": w.get("type").and_then(Value::as_str) == Some("lineage_graph"),
        "sparks": sparks,
    })
}

fn widget_order_and_map(page: &Value) -> (Vec<String>, HashMap<String, Value>) {
    let mut order = Vec::new();
    let mut map = HashMap::new();
    if let Some(ws) = page.get("widgets").and_then(Value::as_array) {
        for w in ws {
            if let Some(id) = w.get("id").and_then(Value::as_str) {
                order.push(id.to_string());
                map.insert(id.to_string(), w.clone());
            }
        }
    }
    (order, map)
}

fn widget_snapshot(order: &[String], map: &HashMap<String, Value>, wid: &str, with_pos: bool) -> Value {
    let mut obj = Map::new();
    obj.insert("spec".into(), map.get(wid).cloned().unwrap_or(Value::Null));
    if with_pos {
        let pos = order
            .iter()
            .position(|k| k == wid)
            .map(|i| i as i64)
            .unwrap_or(-1);
        obj.insert("position".into(), json!(pos));
    }
    Value::Object(obj)
}

pub fn log_page(
    p: &ProjectPaths,
    old: Option<&Value>,
    new: &Value,
    record_history: bool,
    moved: Option<&str>,
    group: Option<&str>,
) -> HarnessResult<String> {
    let con = open_changes_db(p, true)?
        .ok_or_else(|| HarnessError::new("无法打开变更日志库"))?;
    let gid = group
        .map(String::from)
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string());

    let empty = json!({});
    let old_val = old.unwrap_or(&empty);
    let (before_order, before_map) = widget_order_and_map(old_val);
    let (after_order, after_map) = widget_order_and_map(new);
    let after_len = new
        .get("widgets")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    if after_map.len() != after_len {
        return Err(HarnessError::new("组件 ID 不能重复"));
    }

    let mut all_keys = Vec::new();
    let mut seen_keys = HashSet::new();
    for k in before_order.iter().chain(after_order.iter()) {
        if seen_keys.insert(k.clone()) {
            all_keys.push(k.clone());
        }
    }

    let changed: Vec<String> = all_keys
        .into_iter()
        .filter(|k| before_map.get(k) != after_map.get(k) || moved == Some(k.as_str()))
        .collect();
    let order_changed = before_order != after_order;

    if changed.is_empty() && order_changed {
        if record_history {
            remember_change(
                &con,
                &gid,
                None,
                &json!({"order": before_order}),
                &json!({"order": after_order}),
            )?;
        }
        record_event(&con, &json!({"kind": "layout", "order": after_order}))?;
    }

    let structural = changed.len() > 1 && order_changed;
    if structural && record_history && old.is_some() {
        let before_tree: Map<String, Value> = changed
            .iter()
            .map(|k| (k.clone(), before_map.get(k).cloned().unwrap_or(Value::Null)))
            .collect();
        let after_tree: Map<String, Value> = changed
            .iter()
            .map(|k| (k.clone(), after_map.get(k).cloned().unwrap_or(Value::Null)))
            .collect();
        remember_change(
            &con,
            &gid,
            Some(&changed[0]),
            &json!({"tree": before_tree, "order": before_order}),
            &json!({"tree": after_tree, "order": after_order}),
        )?;
    }

    for (idx, key) in changed.iter().enumerate() {
        let a = before_map.get(key);
        let b = after_map.get(key);
        let pos = moved == Some(key.as_str()) || a.is_none() || b.is_none();
        if record_history && old.is_some() && !structural {
            remember_change(
                &con,
                &gid,
                Some(key),
                &widget_snapshot(&before_order, &before_map, key, pos),
                &widget_snapshot(&after_order, &after_map, key, pos),
            )?;
        }
        let action = if b.is_none() {
            "deleted"
        } else if a.is_none() {
            "added"
        } else {
            "patched"
        };
        let rev = match b {
            Some(bv) => fingerprint_json(bv)?,
            None => fingerprint_json(&Value::Null)?,
        };
        let refresh = if data_key(a) != data_key(b) {
            "data"
        } else {
            "display"
        };
        let order_field = if order_changed && idx + 1 == changed.len() {
            json!(after_order)
        } else {
            Value::Null
        };
        record_event(
            &con,
            &json!({
                "kind": "widget",
                "widget_id": key,
                "action": action,
                "group_id": gid,
                "revision": rev,
                "refresh": refresh,
                "order": order_field,
            }),
        )?;
    }

    let meta_changed = old.is_none() || metadata_revision(old)? != metadata_revision(Some(new))?;
    if meta_changed {
        let mut diff_keys: Vec<String> = Vec::new();
        let mut union_keys = HashSet::new();
        if let Some(m) = old_val.as_object() {
            for k in m.keys() {
                union_keys.insert(k.clone());
            }
        }
        if let Some(m) = new.as_object() {
            for k in m.keys() {
                union_keys.insert(k.clone());
            }
        }
        for k in union_keys {
            if k != "updated_at" && k != "widgets" && old_val.get(&k) != new.get(&k) {
                diff_keys.push(k);
            }
        }
        diff_keys.sort();
        let before_key_set: HashSet<&String> = before_map.keys().collect();
        let after_key_set: HashSet<&String> = after_map.keys().collect();
        let anchor_change = diff_keys.len() == 1
            && diff_keys[0] == "section_controls"
            && before_key_set != after_key_set;
        let all_display = !diff_keys.is_empty()
            && diff_keys
                .iter()
                .all(|k| DISPLAY_FIELDS.contains(&k.as_str()));

        // Settings participate in undo as a unit. Unlike a title or a theme,
        // they require reloading filter defaults, widget queries and the tree.
        let settings = diff_keys.iter().all(|k| DISPLAY_FIELDS.contains(&k.as_str()) ||
            matches!(k.as_str(), "metric_tree" | "global_filters" | "section_controls" |
              "nav_groups" | "section_meta" | "header_links" | "nav_links" | "insights"));
        if old.is_some() && !diff_keys.is_empty() && settings {
            let mut old_fields = Map::new();
            let mut new_fields = Map::new();
            for k in &diff_keys {
                old_fields.insert(k.clone(), old_val.get(k).cloned().unwrap_or(Value::Null));
                new_fields.insert(k.clone(), new.get(k).cloned().unwrap_or(Value::Null));
            }
            if record_history {
                let wid = if anchor_change {
                    changed.first().map(String::as_str)
                } else {
                    changed
                        .iter()
                        .find(|k| {
                            after_map
                                .get(*k)
                                .and_then(|w| w.get("hero_card"))
                                .and_then(Value::as_bool)
                                == Some(true)
                        })
                        .map(String::as_str)
                };
                remember_change(
                    &con,
                    &gid,
                    wid,
                    &json!({"display": old_fields,"absent":diff_keys.iter().filter(|k|old_val.get(*k).is_none()).collect::<Vec<_>>()}),
                    &json!({"display": new_fields,"absent":diff_keys.iter().filter(|k|new.get(*k).is_none()).collect::<Vec<_>>()}),
                )?;
            }
            if all_display || anchor_change {
            record_event(
                &con,
                &json!({
                    "kind": "display",
                    "fields": new_fields,
                    "metadata_revision": metadata_revision(Some(new))?,
                }),
            )?;
            } else {
                record_event(&con, &json!({"kind":"page"}))?;
            }
        } else {
            record_event(&con, &json!({"kind": "page"}))?;
        }
    }

    prune_history(&con);
    Ok(gid)
}

pub fn get_widget_info(page: &Value, widget_id: &str) -> HarnessResult<Value> {
    let widgets = page
        .get("widgets")
        .and_then(Value::as_array)
        .ok_or_else(|| HarnessError::new("看板页面格式不匹配"))?;
    let w = widgets
        .iter()
        .find(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
        .ok_or_else(|| HarnessError::not_found(format!("组件已删除：{widget_id}")))?;
    let rev = fingerprint_json(w)?;
    let pairs = if tree::is_container(w) {
        tree::subtree_revisions(page, widget_id)?
    } else {
        vec![(widget_id.to_string(), rev.clone())]
    };
    let sub_rev = fingerprint_json(&pairs)?;
    let rev_map: Map<String, Value> = pairs.into_iter().map(|(k, v)| (k, json!(v))).collect();
    Ok(json!({
        "widget": w,
        "revision": rev,
        "subtree_revision": sub_rev,
        "revisions": rev_map,
    }))
}

pub fn get_widget(pm: &PageManager, widget_id: &str) -> HarnessResult<Value> {
    let page = pm.load_page()?;
    get_widget_info(&page, widget_id)
}

pub fn replay(pm: &mut PageManager, redo: bool, group: Option<&str>) -> HarnessResult<Value> {
    pm.state_mgr.enforce_patch_scope_for_page_init()?;
    let con = open_changes_db(&pm.project, true)?
        .ok_or_else(|| HarnessError::new("没有可恢复的变更"))?;
    let st = history_state(&pm.project)?;
    let gid = match group {
        Some(g) => g.to_string(),
        None => st
            .get(if redo { "redo" } else { "undo" })
            .and_then(Value::as_str)
            .ok_or_else(|| HarnessError::new("没有可恢复的变更"))?
            .to_string(),
    };
    let sql = if redo {
        "SELECT widget, before, after FROM changes WHERE gid = ?1 AND undone = 1 ORDER BY seq ASC"
    } else {
        "SELECT widget, before, after FROM changes WHERE gid = ?1 AND undone = 0 ORDER BY seq DESC"
    };
    let mut stmt = con.prepare(sql).map_err(|e| HarnessError::new(e.to_string()))?;
    let rows: Vec<(Option<String>, String, String)> = stmt
        .query_map([&gid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| HarnessError::new(e.to_string()))?
        .collect::<Result<_, _>>()
        .map_err(|e| HarnessError::new(e.to_string()))?;
    drop(stmt);

    if rows.is_empty() {
        return Err(HarnessError::new("没有可恢复的变更"));
    }

    let old = pm.load_page()?;
    let mut page = old.clone();
    let mut moved: Option<String> = None;

    for (wid_opt, before_s, after_s) in rows {
        let before_v: Value = serde_json::from_str(&before_s)?;
        let after_v: Value = serde_json::from_str(&after_s)?;
        let (expected, desired) = if redo {
            (before_v, after_v)
        } else {
            (after_v, before_v)
        };
        if expected.get("model_generation").is_some() {
            crate::html_data::replay_model(&pm.project, &con, &expected, &desired)?;
            con.execute(
                "UPDATE changes SET undone = ?1 WHERE gid = ?2",
                params![if redo { 0 } else { 1 }, gid],
            )
            .map_err(|e| HarnessError::new(e.to_string()))?;
            let hs = history_state(&pm.project)?;
            let mut out = hs.as_object().cloned().unwrap_or_default();
            out.insert("status".into(), json!("ok"));
            out.insert("group_id".into(), json!(gid));
            return Ok(Value::Object(out));
        }
        if let Some(exp_order) = expected.get("order").and_then(Value::as_array) {
            let (cur_order, mut by_id) = widget_order_and_map(&page);
            let exp_ids: Vec<String> = exp_order
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect();
            let fixed: Vec<String> = cur_order
                .iter()
                .filter(|k| {
                    by_id
                        .get(*k)
                        .and_then(|w| w.get("hero_card"))
                        .and_then(Value::as_bool)
                        == Some(true)
                        && !exp_ids.contains(*k)
                })
                .cloned()
                .collect();
            let mut expected_full = exp_ids.clone();
            expected_full.extend(fixed.iter().cloned());
            if cur_order != expected_full {
                return Err(HarnessError::revision_conflict(
                    "组件顺序已变更，请检查后重试。",
                ));
            }
            if let Some(exp_tree) = expected.get("tree").and_then(Value::as_object) {
                for (k, v) in exp_tree {
                    let cur_v = by_id.get(k).cloned().unwrap_or(Value::Null);
                    if &cur_v != v {
                        return Err(HarnessError::revision_conflict(
                            "子卡片已有其他改动，不能覆盖。",
                        ));
                    }
                }
                if let Some(des_tree) = desired.get("tree").and_then(Value::as_object) {
                    for (k, v) in des_tree {
                        if v.is_null() {
                            by_id.remove(k);
                        } else {
                            by_id.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            let des_order: Vec<String> = desired
                .get("order")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            let mut new_widgets = Vec::new();
            for key in des_order.iter().chain(fixed.iter()) {
                if let Some(w) = by_id.get(key) {
                    new_widgets.push(w.clone());
                }
            }
            page["widgets"] = Value::Array(new_widgets);
            continue;
        }
        if let Some(exp_disp) = expected.get("display").and_then(Value::as_object) {
            for (k, v) in exp_disp {
                if page.get(k).unwrap_or(&Value::Null) != v {
                    return Err(HarnessError::revision_conflict(
                        "看板信息已变更，请检查后重试。",
                    ));
                }
            }
            if let (Some(pobj), Some(des_disp)) = (
                page.as_object_mut(),
                desired.get("display").and_then(Value::as_object),
            ) {
                for (k, v) in des_disp {
                    if desired["absent"].as_array().is_some_and(|keys| keys.iter().any(|s| s == k)) {
                        pobj.remove(k);
                    } else {
                        pobj.insert(k.clone(), v.clone());
                    }
                }
            }
            continue;
        }
        let wid = wid_opt.unwrap_or_default();
        let (cur_order, cur_map) = widget_order_and_map(&page);
        let cur_snap = widget_snapshot(
            &cur_order,
            &cur_map,
            &wid,
            expected.get("position").is_some(),
        );
        if cur_snap != expected {
            return Err(HarnessError::revision_conflict(
                "该组件已被修改，不能覆盖后续改动。",
            ));
        }
        let ws = page["widgets"].as_array_mut().unwrap();
        let existing_pos = ws
            .iter()
            .position(|w| w.get("id").and_then(Value::as_str) == Some(wid.as_str()));
        let fallback_pos = existing_pos.unwrap_or(ws.len());
        if let Some(idx) = existing_pos {
            ws.remove(idx);
        }
        if let Some(spec) = desired.get("spec").filter(|v| !v.is_null()) {
            let pos = desired
                .get("position")
                .and_then(Value::as_i64)
                .map(|p| (p.max(0) as usize).min(ws.len()))
                .unwrap_or_else(|| fallback_pos.min(ws.len()));
            ws.insert(pos, spec.clone());
        }
        if desired.get("position").is_some() {
            moved = Some(wid);
        }
    }

    page = adapt_section_cards(&page)?;
    tree::validate_tree(&page)?;
    con.execute(
        "UPDATE changes SET undone = ?1 WHERE gid = ?2",
        params![if redo { 0 } else { 1 }, gid],
    )
    .map_err(|e| HarnessError::new(e.to_string()))?;
    drop(con);

    if let Some(obj) = page.as_object_mut() {
        obj.insert("updated_at".into(), json!(utc_now_iso()));
    }
    log_page(&pm.project, Some(&old), &page, false, moved.as_deref(), Some(&gid))?;
    replace_json(&pm.project.page_path(), &page)?;
    let hs = history_state(&pm.project)?;
    let mut out = hs.as_object().cloned().unwrap_or_default();
    out.insert("status".into(), json!("ok"));
    out.insert("group_id".into(), json!(gid));
    Ok(Value::Object(out))
}

pub fn move_widget(
    pm: &mut PageManager,
    wid: &str,
    target: &str,
    revision: &str,
    after: bool,
) -> HarnessResult<Value> {
    pm.state_mgr.enforce_patch_scope_for_page_init()?;
    let mut page = pm.load_page()?;
    let (_, by_id) = widget_order_and_map(&page);
    let (Some(w), Some(t)) = (by_id.get(wid), by_id.get(target)) else {
        return Err(HarnessError::new("无效的移动位置"));
    };
    if wid == target {
        return Err(HarnessError::new("无效的移动位置"));
    }
    if w.get("hero_card").and_then(Value::as_bool) == Some(true)
        || t.get("hero_card").and_then(Value::as_bool) == Some(true)
    {
        return Err(HarnessError::new("页首卡片固定在看板顶部，不能排序"));
    }
    check_revision(w, Some(revision))?;

    let mut moved_w = w.clone();
    let wp = w.get("parent_id").and_then(Value::as_str);
    let tp = t.get("parent_id").and_then(Value::as_str);
    if wp != tp {
        let sp = wp.and_then(|id| by_id.get(id));
        let target_p = tp.and_then(|id| by_id.get(id));
        let both_sec = sp
            .and_then(|x| x.get("section_card"))
            .and_then(Value::as_bool)
            == Some(true)
            && target_p
                .and_then(|x| x.get("section_card"))
                .and_then(Value::as_bool)
                == Some(true);
        if !both_sec {
            return Err(HarnessError::new("请通过卡片移动操作修改所属容器"));
        }
        if let (Some(obj), Some(tpid)) = (moved_w.as_object_mut(), tp) {
            obj.insert("parent_id".into(), json!(tpid));
        }
    }
    let wf = w
        .get("fold_group")
        .and_then(|x| x.get("id"))
        .and_then(Value::as_str);
    let tf = t
        .get("fold_group")
        .and_then(|x| x.get("id"))
        .and_then(Value::as_str);
    if wf != tf {
        return Err(HarnessError::new("请在同一折叠组内排序"));
    }
    let wb = w.get("variant").and_then(Value::as_str) == Some("banner");
    let tb = t.get("variant").and_then(Value::as_str) == Some("banner");
    if wb != tb {
        return Err(HarnessError::new("横幅仅可在横幅区域排序"));
    }
    let tsec = t.get("section").and_then(Value::as_str).unwrap_or("00");
    if w.get("section").and_then(Value::as_str) != Some(tsec) {
        if let Some(sc) = page.get("section_controls").and_then(Value::as_object) {
            for controls in sc.values().filter_map(Value::as_array) {
                for c in controls {
                    if c.get("anchor_before_widget_id").and_then(Value::as_str) == Some(wid) {
                        return Err(HarnessError::new("请先调整关联的分区筛选条"));
                    }
                }
            }
        }
        if let Some(obj) = moved_w.as_object_mut() {
            obj.insert("section".into(), json!(tsec));
            if let Some(st) = t.get("section_title") {
                obj.insert("section_title".into(), st.clone());
            }
        }
    }

    let ws = page["widgets"].as_array_mut().unwrap();
    ws.retain(|x| x.get("id").and_then(Value::as_str) != Some(wid));
    let target_pos = ws
        .iter()
        .position(|x| x.get("id").and_then(Value::as_str) == Some(target))
        .ok_or_else(|| HarnessError::new("无效的移动位置"))?;
    ws.insert(target_pos + usize::from(after), moved_w);

    pm.save_page(page, Some(wid))?;
    get_widget(pm, wid)
}

#[allow(clippy::too_many_arguments)]
pub fn tree_edit(
    pm: &mut PageManager,
    action: &str,
    widget_id: &str,
    revision: &str,
    parent_id: Option<&str>,
    index: Option<usize>,
    subtree_revision: Option<&str>,
) -> HarnessResult<Value> {
    pm.state_mgr.enforce_patch_scope_for_page_init()?;
    let item = get_widget(pm, widget_id)?;
    check_revision(&item["widget"], Some(revision))?;
    let rev_count = item["revisions"]
        .as_object()
        .map(Map::len)
        .unwrap_or(0);
    if (rev_count > 1 || subtree_revision.is_some())
        && subtree_revision != item["subtree_revision"].as_str()
    {
        return Err(HarnessError::revision_conflict(
            "卡片内容已变更，请重新确认整棵子树。",
        ));
    }
    let ids: Vec<String> = item["revisions"]
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let original = pm.load_page()?;
    let mut page = original.clone();
    let mapping = tree::restructure(&mut page, action, &ids, parent_id, index)?;
    if page == original {
        return Err(HarnessError::new("位置未改变"));
    }
    let moved_arg = if action == "move" {
        Some(widget_id)
    } else {
        None
    };
    let saved = pm.save_page(page, moved_arg)?;
    let key = mapping
        .get(widget_id)
        .and_then(Value::as_str)
        .unwrap_or(widget_id)
        .to_string();
    let order: Vec<String> = saved["widgets"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|w| w.get("id").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let out_ids: Vec<String> = if mapping.is_empty() {
        ids
    } else {
        mapping
            .values()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect()
    };
    let mut res = Map::new();
    res.insert("status".into(), json!("ok"));
    res.insert("widget_id".into(), json!(key));
    res.insert("ids".into(), json!(out_ids));
    res.insert("id_map".into(), Value::Object(mapping));
    res.insert("group_id".into(), json!(pm.last_group));
    res.insert("order".into(), json!(order));
    if action != "delete" {
        if let Ok(Value::Object(extra)) = get_widget(pm, &key) {
            for (k, v) in extra {
                res.insert(k, v);
            }
        }
    }
    Ok(Value::Object(res))
}

#[allow(clippy::too_many_arguments)]
pub fn edit(
    pm: &mut PageManager,
    wid: &str,
    patch: &Value,
    revision: Option<&str>,
    create: bool,
    filters: Option<&Map<String, Value>>,
    replace: bool,
) -> HarnessResult<Value> {
    let current = pm.find_widget(wid)?;
    if create && current.is_some() {
        return Err(HarnessError::revision_conflict("该组件已存在"));
    }
    if !create && current.is_none() {
        return Err(HarnessError::not_found("组件不存在"));
    }
    if let Some(ref cur) = current {
        check_revision(cur, revision)?;
    }
    let interactive = filters.is_some();
    let empty = Map::new();
    let eff_filters = filters.unwrap_or(&empty);
    let mut result = if create || replace {
        pm.upsert_widget(wid, patch, Some(eff_filters))?
    } else {
        pm.patch_widget(wid, patch, Some(eff_filters))?
    };
    if interactive && pm.active_turn_id.is_none() {
        if let Some(vr) = pm.validated_result.clone() {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("result".into(), vr);
            }
        }
    }
    Ok(result)
}

pub fn validate_candidate(
    pm: &PageManager,
    previous: Option<&Value>,
    widget: &Value,
    filters: Option<&Map<String, Value>>,
) -> HarnessResult<Option<Value>> {
    if data_key(previous) == data_key(Some(widget)) || widget.get("query").is_none() {
        return Ok(None);
    }
    let wid = widget.get("id").and_then(Value::as_str).unwrap_or("");
    pm.query_widget_data(wid, filters, None, Some(widget), None)
        .map(Some)
        .map_err(|e| HarnessError::new(format!("查询未通过，已保留原组件：{}", e.message)))
}
