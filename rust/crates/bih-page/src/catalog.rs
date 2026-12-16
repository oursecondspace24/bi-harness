//! Four-layer declarative BI extension catalog (Themes, Templates, Modules, Components).
//! Mirrors `bi_harness.page.catalog`.

use crate::schemas::{validate_widget_spec, BUILTIN_THEMES};
use crate::tree::validate_tree;
use bih_core::{
    emit_event, get_global_catalog_dir, replace_json, utc_now_iso, HarnessError, HarnessResult,
    ProjectPaths, Workspace,
};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

fn slug_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9_-]{1,47}$").unwrap())
}

fn hex_color_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap())
}

fn unsafe_html_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)<\s*(script|iframe|object|embed|style|svg)\b|javascript:|on[a-z]+\s*=")
            .unwrap()
    })
}

fn check_slug(v: &str) -> HarnessResult<String> {
    let s = v.trim();
    if !slug_re().is_match(s) {
        return Err(HarnessError::new(format!(
            "Invalid catalog id '{s}'. Must match ^[a-zA-Z][a-zA-Z0-9_-]{{1,47}}$."
        )));
    }
    Ok(s.to_string())
}

fn check_safe_text(val: &Value) -> HarnessResult<()> {
    match val {
        Value::String(s) => {
            if unsafe_html_re().is_match(s) {
                let preview: String = s.chars().take(80).collect();
                return Err(HarnessError::static_contract(format!(
                    "Unsafe HTML/script pattern blocked in custom catalog text: '{preview}'"
                )));
            }
        }
        Value::Array(arr) => {
            for item in arr {
                check_safe_text(item)?;
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                check_safe_text(v)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn builtin_themes_meta() -> Vec<Value> {
    vec![
        json!({"id": "exec_brief", "name": "高管简报", "color_scheme": "light", "description": "清晰克制的企业汇报视觉"}),
        json!({"id": "deep_dive", "name": "深度分析", "color_scheme": "light", "description": "高信息密度专题分析视觉"}),
        json!({"id": "dark_cockpit", "name": "暗色驾驶舱", "color_scheme": "dark", "description": "深色运营监控大屏视觉"}),
        json!({"id": "minimal_paper", "name": "极简白纸", "color_scheme": "light", "description": "极简阅读文档风格"}),
        json!({"id": "editorial_news", "name": "财经周刊", "color_scheme": "light", "description": "媒体数据新闻视觉风格"}),
    ]
}

pub fn builtin_templates_meta() -> Vec<Value> {
    vec![
        json!({"id": "explore", "name": "数据探查", "phase": "phase_1", "description": "Phase 1 原始数据探查与质量画像", "default_slots": ["findings"], "global_filters": [], "section_meta": {}, "widgets": []}),
        json!({"id": "reconcile", "name": "口径对账", "phase": "phase_1", "description": "Phase 1 多源指标差异对账看板", "default_slots": ["reconcile_summary"], "global_filters": [], "section_meta": {}, "widgets": []}),
        json!({"id": "monitor", "name": "经营监控", "phase": "phase_2", "description": "Phase 2 核心 KPI 与趋势监控看板", "default_slots": ["exec_summary"], "global_filters": [], "section_meta": {}, "widgets": []}),
        json!({"id": "deepdive", "name": "专题深挖", "phase": "phase_2", "description": "Phase 2 拆解归因与漏斗/留存深挖看板", "default_slots": ["deepdive_summary"], "global_filters": [], "section_meta": {}, "widgets": []}),
    ]
}

pub struct CatalogManager<'a> {
    pub workspace: &'a Workspace,
    pub project: Option<&'a ProjectPaths>,
}

impl<'a> CatalogManager<'a> {
    pub fn new(workspace: &'a Workspace, project: Option<&'a ProjectPaths>) -> Self {
        Self { workspace, project }
    }

    fn roots(&self) -> Vec<(&'static str, PathBuf)> {
        let mut out = Vec::new();
        if let Some(p) = self.project {
            let pcat = p.catalog_dir();
            if pcat.is_dir() {
                out.push(("project", pcat));
            }
        }
        out.push(("global", get_global_catalog_dir()));
        out
    }

    fn target_dir(&self, kind: &str, scope: &str) -> HarnessResult<PathBuf> {
        let dir = if scope == "project" {
            if let Some(p) = self.project {
                p.catalog_dir().join(kind)
            } else {
                get_global_catalog_dir().join(kind)
            }
        } else {
            get_global_catalog_dir().join(kind)
        };
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    pub fn load_bucket(&self, bucket: &str) -> Vec<Value> {
        let mut items = Vec::new();
        let mut seen = HashSet::new();

        if let Some(p) = self.project {
            if !p.document_id.is_empty() && matches!(bucket, "themes" | "components") {
                let meta_path = p.document_dir().join("local.json");
                if let Ok(raw) = fs::read_to_string(&meta_path) {
                    if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
                        if let Some(arr) = meta.get(bucket).and_then(Value::as_array) {
                            for item in arr {
                                if let Some(cid) = item.get("id").and_then(Value::as_str) {
                                    if seen.insert(cid.to_string()) {
                                        let mut m = item.as_object().cloned().unwrap_or_default();
                                        m.insert("scope".into(), json!("document"));
                                        items.push(Value::Object(m));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        for (scope, root) in self.roots() {
            let sub = root.join(bucket);
            let Ok(entries) = fs::read_dir(&sub) else {
                continue;
            };
            let mut files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
                .collect();
            files.sort();
            for fp in files {
                let Ok(raw) = fs::read_to_string(&fp) else {
                    continue;
                };
                let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let cid = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| fp.file_stem().and_then(|s| s.to_str()).map(String::from))
                    .unwrap_or_default();
                if cid.is_empty() || !seen.insert(cid) {
                    continue;
                }
                obj.insert("scope".into(), json!(scope));
                items.push(Value::Object(obj));
            }
        }
        items
    }

    pub fn list_all(&self) -> Value {
        json!({
            "builtin_themes": builtin_themes_meta(),
            "custom_themes": self.load_bucket("themes"),
            "builtin_templates": builtin_templates_meta(),
            "custom_templates": self.load_bucket("templates"),
            "modules": self.load_bucket("modules"),
            "components": self.load_bucket("components"),
        })
    }

    pub fn get_theme(&self, theme_id: &str) -> Option<Value> {
        if BUILTIN_THEMES.contains(&theme_id) {
            return builtin_themes_meta()
                .into_iter()
                .find(|t| t.get("id").and_then(Value::as_str) == Some(theme_id));
        }
        self.load_bucket("themes")
            .into_iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(theme_id))
    }

    pub fn get_template(&self, template_id: &str) -> Option<Value> {
        if let Some(t) = builtin_templates_meta()
            .into_iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(template_id))
        {
            return Some(t);
        }
        self.load_bucket("templates")
            .into_iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(template_id))
    }

    pub fn get_module(&self, module_id: &str) -> Option<Value> {
        self.load_bucket("modules")
            .into_iter()
            .find(|m| m.get("id").and_then(Value::as_str) == Some(module_id))
    }

    pub fn get_component(&self, component_id: &str) -> Option<Value> {
        self.load_bucket("components")
            .into_iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(component_id))
    }

    pub fn upsert_theme(&self, spec: &Value, scope: &str) -> HarnessResult<Value> {
        let obj = spec
            .as_object()
            .ok_or_else(|| HarnessError::new("Theme spec must be a JSON object."))?;
        let id = check_slug(obj.get("id").and_then(Value::as_str).unwrap_or(""))?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| HarnessError::new("Theme requires a non-empty 'name'."))?;
        let palette = obj
            .get("palette")
            .and_then(Value::as_array)
            .ok_or_else(|| HarnessError::new("Theme requires 'palette' array (4-12 colors)."))?;
        if !(4..=12).contains(&palette.len()) {
            return Err(HarnessError::new("Palette must contain 4 to 12 hex colors."));
        }
        for c in palette {
            let cs = c.as_str().unwrap_or("");
            if !hex_color_re().is_match(cs) {
                return Err(HarnessError::new(format!(
                    "Palette color '{cs}' must be #rrggbb."
                )));
            }
        }
        let tokens = obj
            .get("tokens")
            .and_then(Value::as_object)
            .ok_or_else(|| HarnessError::new("Theme requires 'tokens' object."))?;
        for field in [
            "bg",
            "surface",
            "surfaceMuted",
            "border",
            "text",
            "textMuted",
            "accent",
            "accentStrong",
            "positive",
            "negative",
            "warning",
            "gridLine",
        ] {
            let val = tokens.get(field).and_then(Value::as_str).unwrap_or("");
            if !hex_color_re().is_match(val) {
                return Err(HarnessError::new(format!(
                    "Token '{field}' must be a 6-digit hex color (#rrggbb), got '{val}'."
                )));
            }
        }
        if let Some(hb) = tokens.get("heroBg") {
            check_safe_text(hb)?;
        }

        let mut parsed = obj.clone();
        parsed.insert("id".into(), json!(id));
        parsed.insert("name".into(), json!(name));
        parsed
            .entry("color_scheme")
            .or_insert_with(|| json!("light"));
        parsed.insert("updated_at".into(), json!(utc_now_iso()));
        let out = self.target_dir("themes", scope)?.join(format!("{id}.json"));
        let val = Value::Object(parsed);
        replace_json(&out, &val)?;
        emit_event(
            self.workspace,
            "catalog_updated",
            json!({"kind": "theme", "id": id, "scope": scope}),
        );
        Ok(json!({"status": "ok", "scope": scope, "theme": val, "path": out.to_string_lossy()}))
    }

    pub fn upsert_template(&self, spec: &Value, scope: &str) -> HarnessResult<Value> {
        let obj = spec
            .as_object()
            .ok_or_else(|| HarnessError::new("Template spec must be a JSON object."))?;
        let id = check_slug(obj.get("id").and_then(Value::as_str).unwrap_or(""))?;
        let default_theme = obj
            .get("default_theme")
            .and_then(Value::as_str)
            .unwrap_or("exec_brief");
        if self.get_theme(default_theme).is_none() {
            return Err(HarnessError::new(format!(
                "Unknown default_theme '{default_theme}'."
            )));
        }
        if let Some(sm) = obj.get("section_meta") {
            check_safe_text(sm)?;
        }
        if let Some(ws) = obj.get("widgets").and_then(Value::as_array) {
            for w in ws {
                validate_widget_spec(w)?;
            }
            validate_tree(&json!({"widgets": ws}))?;
        }
        let mut parsed = obj.clone();
        parsed.insert("id".into(), json!(id));
        parsed
            .entry("phase")
            .or_insert_with(|| json!("phase_2"));
        parsed
            .entry("default_theme")
            .or_insert_with(|| json!("exec_brief"));
        parsed.insert("updated_at".into(), json!(utc_now_iso()));
        let out = self
            .target_dir("templates", scope)?
            .join(format!("{id}.json"));
        let val = Value::Object(parsed);
        replace_json(&out, &val)?;
        emit_event(
            self.workspace,
            "catalog_updated",
            json!({"kind": "template", "id": id, "scope": scope}),
        );
        Ok(json!({"status": "ok", "scope": scope, "template": val, "path": out.to_string_lossy()}))
    }

    pub fn upsert_module(&self, spec: &Value, scope: &str) -> HarnessResult<Value> {
        let obj = spec
            .as_object()
            .ok_or_else(|| HarnessError::new("Module spec must be a JSON object."))?;
        let id = check_slug(obj.get("id").and_then(Value::as_str).unwrap_or(""))?;
        let ws = obj
            .get("widgets")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| HarnessError::new("Module requires non-empty 'widgets' array."))?;
        for w in ws {
            validate_widget_spec(w)?;
        }
        validate_tree(&json!({"widgets": ws}))?;
        if let Some(params) = obj.get("params") {
            check_safe_text(params)?;
        }
        let mut parsed = obj.clone();
        parsed.insert("id".into(), json!(id));
        parsed.insert("updated_at".into(), json!(utc_now_iso()));
        let out = self
            .target_dir("modules", scope)?
            .join(format!("{id}.json"));
        let val = Value::Object(parsed);
        replace_json(&out, &val)?;
        emit_event(
            self.workspace,
            "catalog_updated",
            json!({"kind": "module", "id": id, "scope": scope}),
        );
        Ok(json!({"status": "ok", "scope": scope, "module": val, "path": out.to_string_lossy()}))
    }

    pub fn upsert_component(&self, spec: &Value, scope: &str) -> HarnessResult<Value> {
        let obj = spec
            .as_object()
            .ok_or_else(|| HarnessError::new("Component spec must be a JSON object."))?;
        let id = check_slug(obj.get("id").and_then(Value::as_str).unwrap_or(""))?;
        let layout = obj
            .get("layout")
            .ok_or_else(|| HarnessError::new("Component requires 'layout' DSL object."))?;
        check_safe_text(layout)?;
        let mut parsed = obj.clone();
        parsed.insert("id".into(), json!(id));
        parsed.insert("updated_at".into(), json!(utc_now_iso()));
        let out = self
            .target_dir("components", scope)?
            .join(format!("{id}.json"));
        let val = Value::Object(parsed);
        replace_json(&out, &val)?;
        emit_event(
            self.workspace,
            "catalog_updated",
            json!({"kind": "component", "id": id, "scope": scope}),
        );
        Ok(
            json!({"status": "ok", "scope": scope, "component": val, "path": out.to_string_lossy()}),
        )
    }

    pub fn delete_item(&self, kind: &str, item_id: &str) -> HarnessResult<Value> {
        if !matches!(kind, "themes" | "templates" | "modules" | "components") {
            return Err(HarnessError::new(format!("Unknown catalog kind '{kind}'")));
        }
        let safe_id = check_slug(item_id)?;
        let mut removed = false;
        for (_, root) in self.roots() {
            let fp = root.join(kind).join(format!("{safe_id}.json"));
            if fp.is_file() {
                fs::remove_file(&fp)?;
                removed = true;
            }
        }
        if !removed {
            return Err(HarnessError::not_found(format!(
                "Catalog item {kind}/{safe_id} not found."
            )));
        }
        emit_event(
            self.workspace,
            "catalog_updated",
            json!({"kind": kind, "id": safe_id, "deleted": true}),
        );
        Ok(json!({"status": "ok", "deleted": format!("{kind}/{safe_id}")}))
    }

    pub fn instantiate_module(
        &self,
        module_id: &str,
        section: Option<&str>,
        section_title: Option<&str>,
        id_prefix: &str,
        param_overrides: Option<&Map<String, Value>>,
    ) -> HarnessResult<Vec<Value>> {
        let mod_spec = self
            .get_module(module_id)
            .ok_or_else(|| HarnessError::not_found(format!("Custom module '{module_id}' not found.")))?;
        let mut raw_str = serde_json::to_string(
            mod_spec
                .get("widgets")
                .ok_or_else(|| HarnessError::new("Module missing widgets"))?,
        )?;
        if let Some(overrides) = param_overrides {
            for (k, v) in overrides {
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                raw_str = raw_str.replace(&format!("${{{k}}}"), &s);
            }
        }
        let mut widgets: Vec<Value> = serde_json::from_str(&raw_str)?;
        if !id_prefix.is_empty() {
            let id_map: HashMap<String, String> = widgets
                .iter()
                .filter_map(|w| w.get("id").and_then(Value::as_str))
                .map(|id| (id.to_string(), format!("{id_prefix}_{id}")))
                .collect();
            for w in &mut widgets {
                if let Some(obj) = w.as_object_mut() {
                    if let Some(old) = obj.get("id").and_then(Value::as_str).map(String::from) {
                        if let Some(new_id) = id_map.get(&old) {
                            obj.insert("id".into(), json!(new_id));
                        }
                    }
                    if let Some(pid) = obj.get("parent_id").and_then(Value::as_str).map(String::from)
                    {
                        if let Some(new_pid) = id_map.get(&pid) {
                            obj.insert("parent_id".into(), json!(new_pid));
                        }
                    }
                }
            }
        }
        for (idx, w) in widgets.iter_mut().enumerate() {
            if let Some(obj) = w.as_object_mut() {
                if let Some(sec) = section {
                    obj.insert("section".into(), json!(sec));
                }
                if idx == 0 {
                    if let Some(st) = section_title {
                        obj.insert("section_title".into(), json!(st));
                    }
                }
            }
            validate_widget_spec(w)?;
        }
        Ok(widgets)
    }
}
