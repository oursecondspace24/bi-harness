//! Declarative page management (`page inspect`, `page init`, `widget upsert/patch`, `insight set`,
//! `query_widget_data` with sparklines & missing-source blocking).
//! Mirrors `bi_harness.page.manager`.

use crate::catalog::CatalogManager;
use crate::changes::{self, data_key, log_page, validate_candidate};
use crate::compiler::execute_widget_query;
use crate::schemas::{validate_widget_spec, BUILTIN_THEMES};
use crate::sections::{adapt_section_cards, HERO_TEXT_FIELDS};
use crate::tree::{restructure, subtree_ids, validate_tree};
use bih_core::macros::resolve_project_data_date;
use bih_core::{
    emit_event, fingerprint_json, replace_json, utc_now_iso, HarnessError, HarnessResult,
    ProjectPaths, StateManager, Workspace,
};
use bih_db::conn::{get_relation_schema, open_project_db_opts};
use duckdb::Connection;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::OnceLock;

fn slot_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$").unwrap())
}

/// RFC 7396 JSON Merge Patch.
pub fn deep_merge_patch(target: &Value, patch: &Value) -> Value {
    let Some(patch_obj) = patch.as_object() else {
        return patch.clone();
    };
    let mut result = target.as_object().cloned().unwrap_or_default();
    for (k, v) in patch_obj {
        if v.is_null() {
            result.remove(k);
        } else if v.is_object() && result.get(k).is_some_and(Value::is_object) {
            let merged = deep_merge_patch(&result[k], v);
            result.insert(k.clone(), merged);
        } else {
            result.insert(k.clone(), v.clone());
        }
    }
    Value::Object(result)
}

pub struct PageManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
    pub state_mgr: StateManager,
    pub validated_result: Option<Value>,
    pub last_group: Option<String>,
    pub active_turn_id: Option<String>,
}

impl<'a> PageManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        let state_mgr = StateManager::new(project.clone());
        Self {
            workspace,
            project,
            state_mgr,
            validated_result: None,
            last_group: None,
            active_turn_id: None,
        }
    }

    pub fn with_turn(mut self, turn_id: Option<String>) -> Self {
        self.active_turn_id = turn_id;
        self
    }

    pub fn read_raw_page_or_none(&self) -> HarnessResult<Option<Value>> {
        let path = self.project.page_path();
        if !path.is_file() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path)?;
        let val: Value = serde_json::from_str(&raw)?;
        Ok(Some(val))
    }

    pub fn load_page_or_none(&self) -> HarnessResult<Option<Value>> {
        let Some(raw) = self.read_raw_page_or_none()? else {
            return Ok(None);
        };
        Ok(Some(adapt_section_cards(&raw)?))
    }

    pub fn load_page(&self) -> HarnessResult<Value> {
        self.load_page_or_none()?.ok_or_else(|| {
            HarnessError::not_found(format!(
                "Project '{}' has no initialized page. Run `bih page init` first.",
                self.project.project_id
            ))
        })
    }

    pub fn find_widget(&self, wid: &str) -> HarnessResult<Option<Value>> {
        let page = self.load_page()?;
        Ok(page
            .get("widgets")
            .and_then(Value::as_array)
            .and_then(|ws| {
                ws.iter()
                    .find(|w| w.get("id").and_then(Value::as_str) == Some(wid))
                    .cloned()
            }))
    }

    pub fn save_page(&mut self, page: Value, moved: Option<&str>) -> HarnessResult<Value> {
        let mut adapted = adapt_section_cards(&page)?;
        validate_tree(&adapted)?;
        if let Some(obj) = adapted.as_object_mut() {
            obj.insert("updated_at".into(), json!(utc_now_iso()));
        }
        let previous = self
            .read_raw_page_or_none()?
            .map(|r| adapt_section_cards(&r))
            .transpose()?;
        let gid = log_page(
            &self.project,
            previous.as_ref(),
            &adapted,
            true,
            moved,
            self.active_turn_id.as_deref(),
        )?;
        self.last_group = Some(gid);
        replace_json(&self.project.page_path(), &adapted)?;
        Ok(adapted)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn init_page(
        &mut self,
        template: &str,
        theme: &str,
        title: Option<&str>,
        subtitle: Option<&str>,
        org_badge: Option<&str>,
        data_date: Option<&str>,
        data_range: Option<&str>,
        caliber_note: Option<&str>,
        global_filters: Option<Vec<Value>>,
    ) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let cat = CatalogManager::new(self.workspace, Some(&self.project));
        let tpl_meta = cat
            .get_template(template)
            .ok_or_else(|| HarnessError::new(format!("Unknown template '{template}'.")))?;
        if cat.get_theme(theme).is_none() {
            return Err(HarnessError::new(format!(
                "Unknown theme '{theme}'. Available built-in: {BUILTIN_THEMES:?}"
            )));
        }
        self.state_mgr
            .enforce_template_allowed(template, tpl_meta.get("phase").and_then(Value::as_str))?;

        let filters = global_filters.unwrap_or_else(|| {
            tpl_meta
                .get("global_filters")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        });
        let st = self.state_mgr.load_state();
        let existing = self.load_page_or_none()?;
        let mut insights = existing
            .as_ref()
            .and_then(|p| p.get("insights"))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(slots) = tpl_meta.get("default_slots").and_then(Value::as_array) {
            for slot in slots.iter().filter_map(Value::as_str) {
                insights.entry(slot.to_string()).or_insert_with(|| json!(""));
            }
        }
        let now = utc_now_iso();
        let page = json!({
            "version": 1,
            "project_id": self.project.project_id,
            "template": template,
            "theme": theme,
            "title": title
                .or_else(|| st.get("title").and_then(Value::as_str))
                .unwrap_or(&self.project.project_id),
            "subtitle": subtitle
                .or_else(|| st.get("description").and_then(Value::as_str).filter(|s| !s.is_empty()))
                .or_else(|| tpl_meta.get("description").and_then(Value::as_str))
                .unwrap_or(""),
            "org_badge": org_badge.unwrap_or("BI HARNESS · STUDIO"),
            "data_date": data_date,
            "data_range": data_range,
            "caliber_note": caliber_note,
            "global_filters": filters,
            "section_meta": tpl_meta.get("section_meta").cloned().unwrap_or_else(|| json!({})),
            "widgets": tpl_meta.get("widgets").cloned().unwrap_or_else(|| json!([])),
            "insights": insights,
            "created_at": now,
            "updated_at": now,
        });
        let saved = self.save_page(page, None)?;
        if let Some(dd) = data_date {
            if self.project.document_id.is_empty() {
                let mut st_mut = self.state_mgr.load_state();
                if let Some(obj) = st_mut.as_object_mut() {
                    obj.insert("data_date".into(), json!(dd));
                }
                let _ = self.state_mgr.save_state(st_mut);
            }
        }
        emit_event(
            self.workspace,
            "page_initialized",
            json!({"project_id": self.project.project_id, "template": template, "theme": theme}),
        );
        Ok(json!({"status": "ok", "page": saved}))
    }

    pub fn inspect_page(&self) -> HarnessResult<Value> {
        let page = self.load_page_or_none()?;
        let state = self.state_mgr.load_state();
        let lock = self.state_mgr.get_patch_lock();
        let Some(page) = page else {
            return Ok(json!({
                "status": "uninitialized",
                "project_id": self.project.project_id,
                "phase": state.get("phase"),
                "patch_lock": lock,
                "page": null,
            }));
        };
        let widgets_summary: Vec<Value> = page
            .get("widgets")
            .and_then(Value::as_array)
            .map(|ws| {
                ws.iter()
                    .map(|w| {
                        let mut m = Map::new();
                        m.insert("id".into(), w.get("id").cloned().unwrap_or(Value::Null));
                        m.insert(
                            "parent_id".into(),
                            w.get("parent_id").cloned().unwrap_or(Value::Null),
                        );
                        m.insert("type".into(), w.get("type").cloned().unwrap_or(Value::Null));
                        m.insert(
                            "title".into(),
                            w.get("title").cloned().unwrap_or(Value::Null),
                        );
                        if w.get("hero_card").and_then(Value::as_bool) == Some(true) {
                            m.insert("hero_card".into(), json!(true));
                        }
                        if w.get("section_card").and_then(Value::as_bool) == Some(true) {
                            m.insert("section_card".into(), json!(true));
                        }
                        m.insert(
                            "section".into(),
                            w.get("section").cloned().unwrap_or_else(|| json!("00")),
                        );
                        m.insert(
                            "span".into(),
                            w.get("span").cloned().unwrap_or_else(|| json!(12)),
                        );
                        m.insert(
                            "bound_view".into(),
                            w.get("query")
                                .and_then(|q| q.get("view"))
                                .cloned()
                                .unwrap_or(Value::Null),
                        );
                        Value::Object(m)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let insight_slots: Vec<String> = page
            .get("insights")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        Ok(json!({
            "status": "ok",
            "project_id": self.project.project_id,
            "phase": state.get("phase"),
            "template": page.get("template"),
            "theme": page.get("theme"),
            "title": page.get("title"),
            "global_filters": page.get("global_filters").cloned().unwrap_or_else(|| json!([])),
            "widgets": widgets_summary,
            "insight_slots": insight_slots,
            "patch_lock": lock,
            "page": page,
        }))
    }

    pub fn set_theme(&mut self, theme: &str) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        if CatalogManager::new(self.workspace, Some(&self.project))
            .get_theme(theme)
            .is_none()
        {
            return Err(HarnessError::new(format!(
                "Unknown theme '{theme}'. Available built-in: {BUILTIN_THEMES:?}"
            )));
        }
        let mut page = self.load_page()?;
        page["theme"] = json!(theme);
        self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "page_updated",
            json!({"project_id": self.project.project_id, "theme": theme}),
        );
        Ok(json!({"status": "ok", "theme": theme}))
    }

    pub fn set_global_filters(&mut self, filters: Vec<Value>) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let mut page = self.load_page()?;
        page["global_filters"] = Value::Array(filters.clone());
        self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "page_updated",
            json!({"project_id": self.project.project_id}),
        );
        Ok(json!({"status": "ok", "global_filters": filters}))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_meta(
        &mut self,
        title: Option<&str>,
        subtitle: Option<&str>,
        org_badge: Option<&str>,
        data_date: Option<&str>,
        data_range: Option<&str>,
        caliber_note: Option<&str>,
        section_meta: Option<Value>,
        nav_groups: Option<Value>,
        extra: Option<&Value>,
    ) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let mut page = self.load_page()?;
        let mut updated_fields = Vec::new();
        if let Some(obj) = page.as_object_mut() {
            for (k, v) in [
                ("title", title),
                ("subtitle", subtitle),
                ("org_badge", org_badge),
                ("data_date", data_date),
                ("data_range", data_range),
                ("caliber_note", caliber_note),
            ] {
                if let Some(val) = v {
                    obj.insert(k.into(), json!(val));
                    updated_fields.push(k);
                }
            }
            if let Some(extra) = extra {
                for key in ["header_links", "nav_links", "insights"] {
                    if let Some(value) = extra.get(key) {
                        if key == "insights" {
                            if !value.as_object().is_some_and(|m| m.values().all(Value::is_string)) {
                                return Err(HarnessError::new("洞察需为文字"));
                            }
                        } else if !value.as_array().is_some_and(|items| items.iter().all(|item|
                            item["label"].is_string() && item["url"].is_string())) {
                            return Err(HarnessError::new("请填写链接名称与地址"));
                        }
                        obj.insert(key.into(), value.clone());
                        updated_fields.push(key);
                    }
                }
            }
            if let Some(sm) = section_meta {
                if !sm.is_object() {
                    return Err(HarnessError::new(
                        "section_meta must be a JSON object keyed by section code.",
                    ));
                }
                obj.insert("section_meta".into(), sm);
                updated_fields.push("section_meta");
            }
            if let Some(ng) = nav_groups {
                if !ng.is_array() {
                    return Err(HarnessError::new("nav_groups must be a JSON array."));
                }
                obj.insert("nav_groups".into(), ng);
                updated_fields.push("nav_groups");
            }
        }
        if !self.project.document_id.is_empty() && data_date.is_some() {
            let adapted = adapt_section_cards(&page)?;
            crate::models::rebuild(self.workspace, &self.project, false, Some(&adapted))?;
        } else {
            self.save_page(page.clone(), None)?;
        }
        if let Some(dd) = data_date {
            if self.project.document_id.is_empty() {
                let mut st = self.state_mgr.load_state();
                if let Some(obj) = st.as_object_mut() {
                    obj.insert("data_date".into(), json!(dd));
                }
                let _ = self.state_mgr.save_state(st);
            }
        }
        emit_event(
            self.workspace,
            "page_updated",
            json!({"project_id": self.project.project_id, "updated_fields": updated_fields}),
        );
        Ok(json!({
            "status": "ok",
            "project_id": self.project.project_id,
            "updated_fields": updated_fields,
            "data_date": page.get("data_date"),
            "title": page.get("title"),
        }))
    }

    pub fn set_section_controls(
        &mut self,
        controls: Value,
        section: Option<&str>,
    ) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let mut page = self.load_page()?;
        if let Some(sec) = section {
            if !controls.is_array() {
                return Err(HarnessError::new(format!(
                    "Controls for section '{sec}' must be a JSON array."
                )));
            }
            let mut sec_map = page
                .get("section_controls")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            sec_map.insert(sec.to_string(), controls);
            page["section_controls"] = Value::Object(sec_map);
        } else {
            if !controls.is_object() {
                return Err(HarnessError::new(
                    "Without --section, controls payload must be a JSON object.",
                ));
            }
            page["section_controls"] = controls;
        }
        let sc = page["section_controls"].clone();
        self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "page_updated",
            json!({"project_id": self.project.project_id, "section": section}),
        );
        Ok(json!({"status": "ok", "section_controls": sc}))
    }

    pub fn delete_widget(&mut self, widget_id: &str) -> HarnessResult<Value> {
        let mut page = self.load_page()?;
        let ids = subtree_ids(&page, widget_id)?;
        for key in &ids {
            self.state_mgr
                .enforce_patch_scope_for_widget(key, self.active_turn_id.as_deref())?;
        }
        restructure(&mut page, "delete", &ids, None, None)?;
        let saved = self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "widget_updated",
            json!({
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": "deleted",
            }),
        );
        Ok(json!({
            "status": "ok",
            "deleted": widget_id,
            "ids": ids,
            "remaining_count": saved["widgets"].as_array().map(Vec::len).unwrap_or(0),
        }))
    }

    pub fn reorder_widgets(
        &mut self,
        order: &[String],
        section: Option<&str>,
    ) -> HarnessResult<Value> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        if order.is_empty() {
            return Err(HarnessError::new(
                "Widget reorder requires a non-empty list of widget IDs.",
            ));
        }
        let unique: HashSet<&String> = order.iter().collect();
        if unique.len() != order.len() {
            return Err(HarnessError::new("组件顺序出现重复 ID"));
        }
        let mut page = self.load_page()?;
        let mut widgets = page["widgets"].as_array().cloned().unwrap_or_default();
        let by_id: HashMap<String, Value> = widgets
            .iter()
            .filter_map(|w| {
                w.get("id")
                    .and_then(Value::as_str)
                    .map(|id| (id.to_string(), w.clone()))
            })
            .collect();
        for wid in order {
            let Some(w) = by_id.get(wid) else {
                return Err(HarnessError::not_found(format!(
                    "Cannot reorder unknown widget ID '{wid}'."
                )));
            };
            if w.get("hero_card").and_then(Value::as_bool) == Some(true) {
                return Err(HarnessError::new("页首卡片固定在看板顶部，不能排序"));
            }
        }
        if let Some(sec) = section {
            let section_card_id = widgets.iter().find_map(|w| {
                (w.get("section_card").and_then(Value::as_bool) == Some(true)
                    && w.get("parent_id").and_then(Value::as_str).is_none()
                    && w.get("section").and_then(Value::as_str).unwrap_or("00") == sec)
                    .then(|| w["id"].as_str().unwrap().to_string())
            });
            let sec_indices: Vec<usize> = widgets
                .iter()
                .enumerate()
                .filter_map(|(i, w)| {
                    let belongs = match &section_card_id {
                        Some(scid) => w.get("parent_id").and_then(Value::as_str) == Some(scid),
                        None => w.get("section").and_then(Value::as_str).unwrap_or("00") == sec,
                    };
                    belongs.then_some(i)
                })
                .collect();
            let sec_ids: HashSet<String> = sec_indices
                .iter()
                .map(|&i| widgets[i]["id"].as_str().unwrap().to_string())
                .collect();
            for wid in order {
                if !sec_ids.contains(wid) {
                    return Err(HarnessError::new(format!(
                        "Widget '{wid}' does not belong to section '{sec}'."
                    )));
                }
            }
            let mut ordered_sec: Vec<Value> = order.iter().map(|id| by_id[id].clone()).collect();
            for &i in &sec_indices {
                let id = widgets[i]["id"].as_str().unwrap();
                if !unique.contains(&id.to_string()) {
                    ordered_sec.push(widgets[i].clone());
                }
            }
            for (idx, w) in sec_indices.into_iter().zip(ordered_sec) {
                widgets[idx] = w;
            }
        } else {
            let mut next: Vec<Value> = order.iter().map(|id| by_id[id].clone()).collect();
            for w in widgets {
                let id = w["id"].as_str().unwrap().to_string();
                if !unique.contains(&id) {
                    next.push(w);
                }
            }
            widgets = next;
        }
        page["widgets"] = Value::Array(widgets.clone());
        self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "page_updated",
            json!({"project_id": self.project.project_id, "reordered": true}),
        );
        let widget_order: Vec<String> = widgets
            .iter()
            .filter_map(|w| w.get("id").and_then(Value::as_str).map(String::from))
            .collect();
        Ok(json!({"status": "ok", "section": section, "widget_order": widget_order}))
    }

    pub fn upsert_metric_tree(
        &mut self,
        payload: &Value,
        metric_id: Option<&str>,
    ) -> HarnessResult<Value> {
        let Some(pobj) = payload.as_object() else {
            return Err(HarnessError::new("Metric tree payload must be a JSON object."));
        };
        let mt_path = self.project.metric_tree_path();
        let page = self.load_page_or_none()?.unwrap_or_else(|| json!({}));
        let eff_date = resolve_project_data_date(Some(&self.project), Some(&page));

        let mut mt = if let Some(mid) = metric_id {
            let mut cur = if page["metric_tree"].is_object() {
                page["metric_tree"].clone()
            } else if self.project.document_id.is_empty() && mt_path.is_file() {
                serde_json::from_str::<Value>(&fs::read_to_string(&mt_path)?)?
            } else {
                json!({
                    "meta": {
                        "title": format!("{} · 指标口径树", page.get("title").and_then(Value::as_str).unwrap_or(&self.project.project_id)),
                        "data_date": eff_date,
                        "total": 0,
                        "mappings": 0,
                        "non_additive": 0,
                        "clarify": 0,
                    },
                    "sections": [],
                    "groups": [],
                    "metrics": {},
                })
            };
            let mut entry = pobj.clone();
            entry.insert("id".into(), json!(mid));
            if entry
                .get("name")
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
            {
                return Err(HarnessError::new(format!(
                    "Metric '{mid}' must include a non-empty 'name'."
                )));
            }
            cur["metrics"]
                .as_object_mut()
                .ok_or_else(|| HarnessError::new("metric_tree.json missing metrics object"))?
                .insert(mid.to_string(), Value::Object(entry));
            cur
        } else {
            if !pobj.get("meta").is_some_and(Value::is_object)
                || !pobj.get("metrics").is_some_and(Value::is_object)
            {
                return Err(HarnessError::new(
                    "Full metric_tree.json must contain object fields 'meta' and 'metrics'.",
                ));
            }
            let mut cur = payload.clone();
            if let Some(obj) = cur.as_object_mut() {
                obj.entry("sections").or_insert_with(|| json!([]));
                obj.entry("groups").or_insert_with(|| json!([]));
                if let Some(meta) = obj.get_mut("meta").and_then(Value::as_object_mut) {
                    meta.entry("data_date").or_insert_with(|| json!(eff_date));
                }
            }
            cur
        };

        let (total, non_additive, clarify, mappings) = mt
            .get("metrics")
            .and_then(Value::as_object)
            .map(|m| {
                let total = m.len();
                let na = m
                    .values()
                    .filter(|v| v.get("nonAdditive").and_then(Value::as_bool) == Some(true))
                    .count();
                let cl = m
                    .values()
                    .filter(|v| v.get("clarify").and_then(Value::as_bool) == Some(true))
                    .count();
                let mp = m
                    .values()
                    .filter(|v| v.get("legacy").is_some_and(|x| !x.is_null()))
                    .count();
                (total, na, cl, mp)
            })
            .unwrap_or((0, 0, 0, 0));
        if let Some(meta) = mt.get_mut("meta").and_then(Value::as_object_mut) {
            meta.insert("total".into(), json!(total));
            meta.insert("non_additive".into(), json!(non_additive));
            meta.insert("clarify".into(), json!(clarify));
            meta.entry("mappings").or_insert_with(|| json!(mappings));
        }
        if self.project.document_id.is_empty() {
            replace_json(&mt_path, &mt)?;
        } else {
            self.state_mgr.enforce_patch_scope_for_page_init()?;
            let mut page = page;
            page["metric_tree"] = mt;
            self.save_page(page, None)?;
        }
        emit_event(
            self.workspace,
            "metric_tree_updated",
            json!({"project_id": self.project.project_id, "metric_id": metric_id, "total": total}),
        );
        Ok(json!({
            "status": "ok",
            "path": if self.project.document_id.is_empty() { mt_path } else { self.project.page_path() },
            "metric_id": metric_id,
            "total_metrics": total,
            "non_additive": non_additive,
        }))
    }

    fn check_widget(
        &mut self,
        previous: Option<&Value>,
        validated: &Value,
        filters: Option<&Map<String, Value>>,
    ) -> HarnessResult<()> {
        self.validated_result = None;
        if validated.get("hero_card").and_then(Value::as_bool) == Some(true)
            && previous
                .and_then(|p| p.get("hero_card"))
                .and_then(Value::as_bool)
                != Some(true)
        {
            return Err(HarnessError::new("页首卡片由看板自动提供，不能新增"));
        }
        if let Some(prev) = previous {
            if prev.get("parent_id") != validated.get("parent_id") {
                return Err(HarnessError::new("请通过卡片移动操作修改所属容器"));
            }
        }
        let mut eff_filters: Option<Map<String, Value>> = filters.cloned();
        if let Some(lock) = self.state_mgr.get_patch_lock() {
            if lock.get("turn_id").and_then(Value::as_str).is_some() {
                let prev = previous.ok_or_else(|| {
                    HarnessError::new("涉及分区或共享控件，请先通过 /grill-me 另行确认")
                })?;
                for k in ["section", "section_title", "fold_group", "controls"] {
                    if prev.get(k) != validated.get(k) {
                        return Err(HarnessError::new(
                            "涉及分区或共享控件，请先通过 /grill-me 另行确认",
                        ));
                    }
                }
                eff_filters = lock
                    .get("active_global_filters")
                    .and_then(Value::as_object)
                    .cloned();
            }
        }
        if eff_filters.is_some() || self.active_turn_id.is_some() {
            self.validated_result =
                validate_candidate(self, previous, validated, eff_filters.as_ref())?;
        } else if data_key(previous) != data_key(Some(validated)) && validated.get("query").is_some()
        {
            let con = open_project_db_opts(&self.project, true, true)?;
            if let Some(view) = validated
                .get("query")
                .and_then(|q| q.get("view"))
                .and_then(Value::as_str)
            {
                get_relation_schema(&con, view)
                    .map_err(|e| HarnessError::new(format!("无效数据源：{}", e.message)))?;
            }
        }
        Ok(())
    }

    pub fn insert_widgets(
        &mut self,
        specs: &[Value],
        title: Option<&str>,
    ) -> HarnessResult<Vec<String>> {
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let mut page = self.load_page()?;
        let empty = Map::new();
        for w in specs {
            validate_widget_spec(w)?;
            self.check_widget(None, w, Some(&empty))?;
        }
        if let Some(t) = title {
            page["title"] = json!(t);
        }
        let ids: Vec<String> = specs
            .iter()
            .filter_map(|w| w.get("id").and_then(Value::as_str).map(String::from))
            .collect();
        if let Some(arr) = page["widgets"].as_array_mut() {
            arr.extend(specs.iter().cloned());
        }
        self.save_page(page, None)?;
        Ok(ids)
    }

    pub fn upsert_widget(
        &mut self,
        widget_id: &str,
        spec: &Value,
        active_filters: Option<&Map<String, Value>>,
    ) -> HarnessResult<Value> {
        self.state_mgr
            .enforce_patch_scope_for_widget(widget_id, self.active_turn_id.as_deref())?;
        let mut page = self.load_page()?;
        let mut raw = spec.clone();
        if let Some(obj) = raw.as_object_mut() {
            obj.insert("id".into(), json!(widget_id));
        }
        let previous = page["widgets"]
            .as_array()
            .and_then(|ws| {
                ws.iter()
                    .find(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
                    .cloned()
            });
        if previous
            .as_ref()
            .and_then(|p| p.get("hero_card"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            return self.patch_widget(widget_id, &raw, active_filters);
        }
        validate_widget_spec(&raw)?;
        if let Some(ref prev) = previous {
            if raw.get("parent_id").is_none() {
                if let Some(pid) = prev.get("parent_id") {
                    if let Some(obj) = raw.as_object_mut() {
                        obj.insert("parent_id".into(), pid.clone());
                    }
                }
            }
        }
        self.check_widget(previous.as_ref(), &raw, active_filters)?;
        let ws = page["widgets"].as_array_mut().unwrap();
        let replaced = if let Some(pos) = ws
            .iter()
            .position(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
        {
            ws[pos] = raw.clone();
            true
        } else {
            ws.push(raw.clone());
            false
        };
        let saved = self.save_page(page, None)?;
        let final_w = saved["widgets"]
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
                    .cloned()
            })
            .unwrap_or(raw);
        let action = if replaced { "replaced" } else { "added" };
        emit_event(
            self.workspace,
            "widget_updated",
            json!({
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": action,
            }),
        );
        let rev = fingerprint_json(&final_w)?;
        Ok(json!({
            "status": "ok",
            "action": action,
            "widget": final_w,
            "revision": rev,
            "group_id": self.last_group,
        }))
    }

    pub fn patch_widget(
        &mut self,
        widget_id: &str,
        patch: &Value,
        active_filters: Option<&Map<String, Value>>,
    ) -> HarnessResult<Value> {
        self.state_mgr
            .enforce_patch_scope_for_widget(widget_id, self.active_turn_id.as_deref())?;
        let mut page = self.load_page()?;
        let ws = page["widgets"]
            .as_array()
            .ok_or_else(|| HarnessError::new("看板页面格式不匹配"))?;
        let idx = ws
            .iter()
            .position(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
            .ok_or_else(|| {
                HarnessError::not_found(format!("Widget '{widget_id}' not found in page."))
            })?;
        let previous = ws[idx].clone();
        let mut merged = deep_merge_patch(&previous, patch);
        if let Some(obj) = merged.as_object_mut() {
            obj.insert("id".into(), json!(widget_id));
        }
        validate_widget_spec(&merged)?;

        if previous.get("hero_card").and_then(Value::as_bool) == Some(true) {
            let mut allowed: HashSet<&str> = HERO_TEXT_FIELDS.iter().copied().collect();
            allowed.insert("style");
            let prev_obj = previous.as_object().unwrap();
            let merged_obj = merged.as_object().unwrap();
            let mut all_keys: HashSet<&str> = prev_obj.keys().map(String::as_str).collect();
            all_keys.extend(merged_obj.keys().map(String::as_str));
            for k in all_keys {
                if !allowed.contains(k) && merged_obj.get(k) != prev_obj.get(k) {
                    return Err(HarnessError::new(
                        "页首卡片只支持修改标题、副标题、标识、口径、数据周期和样式",
                    ));
                }
            }
            let title_ok = merged_obj
                .get("title")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if !title_ok {
                return Err(HarnessError::new("看板标题不能为空"));
            }
            let patch_obj = patch.as_object();
            if let Some(pobj) = page.as_object_mut() {
                for &field in HERO_TEXT_FIELDS {
                    if patch_obj.is_some_and(|m| m.contains_key(field)) {
                        if let Some(val) = merged_obj.get(field) {
                            if !val.is_string() {
                                return Err(HarnessError::new("看板信息必须为文本"));
                            }
                            pobj.insert(field.into(), val.clone());
                        } else {
                            pobj.insert(field.into(), Value::Null);
                        }
                    }
                }
            }
        }

        self.check_widget(Some(&previous), &merged, active_filters)?;
        page["widgets"][idx] = merged.clone();
        let saved = self.save_page(page, None)?;
        let final_w = if previous.get("hero_card").and_then(Value::as_bool) == Some(true) {
            saved["widgets"]
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|w| w.get("id").and_then(Value::as_str) == Some(widget_id))
                        .cloned()
                })
                .unwrap_or(merged)
        } else {
            merged
        };
        emit_event(
            self.workspace,
            "widget_updated",
            json!({
                "project_id": self.project.project_id,
                "widget_id": widget_id,
                "group_id": self.last_group,
                "action": "patched",
            }),
        );
        let rev = fingerprint_json(&final_w)?;
        Ok(json!({
            "status": "ok",
            "action": "patched",
            "widget": final_w,
            "revision": rev,
            "group_id": self.last_group,
        }))
    }

    pub fn set_insight(&mut self, slot_id: &str, markdown: &str) -> HarnessResult<Value> {
        let mut page = self.load_page()?;
        self.state_mgr.enforce_patch_scope_for_page_init()?;
        let slot = slot_id.trim();
        if !slot_id_re().is_match(slot) {
            return Err(HarnessError::new(format!(
                "Invalid insight slot_id '{slot}'."
            )));
        }
        fs::create_dir_all(self.project.insights_dir())?;
        let saved_path = self.project.insights_dir().join(format!("{slot}.md"));
        fs::write(&saved_path, markdown)?;
        if let Some(pobj) = page.as_object_mut() {
            let insights = pobj
                .entry("insights")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
            insights.insert(slot.to_string(), json!(markdown));
        }
        self.save_page(page, None)?;
        emit_event(
            self.workspace,
            "insight_updated",
            json!({"project_id": self.project.project_id, "slot": slot}),
        );
        Ok(json!({
            "status": "ok",
            "slot": slot,
            "path": format!("insights/{slot}.md"),
            "length": markdown.chars().count(),
        }))
    }

    pub fn query_widget_data(
        &self,
        widget_id: &str,
        active_global_filters: Option<&Map<String, Value>>,
        con: Option<&Connection>,
        candidate: Option<&Value>,
        snapshot: Option<&Value>,
    ) -> HarnessResult<Value> {
        let page = match snapshot {
            Some(s) => s.clone(),
            None => self.load_page()?,
        };
        let widget = match candidate {
            Some(c) => c.clone(),
            None => self.find_widget(widget_id)?.ok_or_else(|| {
                HarnessError::not_found(format!("Widget '{widget_id}' not found."))
            })?,
        };

        if !self.project.document_id.is_empty() && (candidate.is_none() || snapshot.is_some()) {
            if let Some(missing) = crate::external::blocked_result(&self.project, &widget)? {
                return Ok(missing);
            }
        }

        let wtype = widget.get("type").and_then(Value::as_str).unwrap_or("");
        if wtype == "lineage_graph"
            && widget
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("project_lineage")
                == "project_lineage"
        {
            let lineage = if self.project.lineage_path().is_file() {
                serde_json::from_str(&fs::read_to_string(self.project.lineage_path())?)
                    .unwrap_or_else(|_| json!({"nodes": [], "edges": []}))
            } else {
                json!({"nodes": [], "edges": []})
            };
            return Ok(json!({"widget_id": widget_id, "kind": "lineage", "lineage": lineage}));
        }

        if wtype == "insight_markdown" && widget.get("query").is_none() {
            let md = widget
                .get("markdown")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    widget
                        .get("slot")
                        .and_then(Value::as_str)
                        .and_then(|s| page.get("insights").and_then(|i| i.get(s)))
                        .and_then(Value::as_str)
                        .map(String::from)
                })
                .unwrap_or_default();
            return Ok(json!({"widget_id": widget_id, "kind": "markdown", "markdown": md}));
        }

        let Some(query_spec) = widget.get("query").filter(|q| q.is_object()) else {
            return Ok(json!({
                "widget_id": widget_id,
                "kind": "static",
                "rows": widget.get("rows").cloned().unwrap_or_else(|| json!([])),
            }));
        };

        let eff_data_date = resolve_project_data_date(Some(&self.project), Some(&page));
        let exec = |active_con: &Connection| -> HarnessResult<Value> {
            let res = execute_widget_query(
                active_con,
                query_spec,
                active_global_filters,
                Some(&eff_data_date),
            )?;
            let mut sparklines = Map::new();
            if wtype == "kpi_strip" {
                if let Some(items) = widget.get("items").and_then(Value::as_array) {
                    for item in items {
                        let (Some(sv), Some(sx), Some(sy), Some(field)) = (
                            item.get("sparkline_view").and_then(Value::as_str),
                            item.get("sparkline_x").and_then(Value::as_str),
                            item.get("sparkline_y").and_then(Value::as_str),
                            item.get("field").and_then(Value::as_str),
                        ) else {
                            continue;
                        };
                        let sp_query = json!({
                            "view": sv,
                            "dimensions": [sx],
                            "measures": [{"alias": "val", "op": "sum", "column": sy, "round": 2}],
                            "filter_bindings": query_spec.get("filter_bindings").cloned().unwrap_or_else(|| json!({})),
                            "ignore_filters": query_spec.get("ignore_filters").cloned().unwrap_or_else(|| json!([])),
                            "sort": [{"field": sx, "direction": "asc"}],
                            "limit": 400,
                        });
                        if let Ok(sp_res) = execute_widget_query(
                            active_con,
                            &sp_query,
                            active_global_filters,
                            Some(&eff_data_date),
                        ) {
                            if let Some(rows) = sp_res.get("rows").and_then(Value::as_array) {
                                let tail: Vec<Value> = if rows.len() > 45 {
                                    rows[rows.len() - 45..].to_vec()
                                } else {
                                    rows.clone()
                                };
                                sparklines.insert(field.to_string(), Value::Array(tail));
                            }
                        }
                    }
                }
            }
            let mut out = res.as_object().cloned().unwrap_or_default();
            out.insert("widget_id".into(), json!(widget_id));
            out.insert("kind".into(), json!("query"));
            out.insert("sparklines".into(), Value::Object(sparklines));
            Ok(Value::Object(out))
        };

        if let Some(existing_con) = con {
            exec(existing_con)
        } else {
            let local_con = open_project_db_opts(&self.project, true, true)?;
            exec(&local_con)
        }
    }
}

pub fn check_manifest(pm: &PageManager) -> HarnessResult<Value> {
    let page = pm.load_page_or_none()?;
    let rev = changes::revisions(page.as_ref())?;
    let order: Vec<String> = rev.keys().cloned().collect();
    let mrev = changes::metadata_revision(page.as_ref())?;
    Ok(json!({
        "revisions": rev,
        "order": order,
        "metadata_revision": mrev,
    }))
}
