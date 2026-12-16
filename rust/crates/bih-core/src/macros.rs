//! Project-level date macros & dynamic date preset resolution mirroring `bi_harness.core.macros`.

use crate::workspace::ProjectPaths;
use chrono::{Datelike, Duration, Local, NaiveDate};
use regex::{Captures, Regex};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::sync::OnceLock;

pub fn iso_date_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap())
}

fn quoted_macro_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"'\{\{(data_date|data_date_month_start|data_date_ytd_start|data_date_quarter_start|data_date_prev_day|data_date_month|data_date_year)\}\}'").unwrap()
    })
}

fn bare_macro_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\{\{(data_date|data_date_month_start|data_date_ytd_start|data_date_quarter_start|data_date_prev_day|data_date_month|data_date_year)\}\}").unwrap()
    })
}

fn parse_iso_date(raw: Option<&str>) -> NaiveDate {
    if let Some(s) = raw.map(str::trim) {
        if iso_date_re().is_match(s) {
            if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
                return d;
            }
        }
    }
    Local::now().date_naive()
}

pub fn resolve_project_data_date(project: Option<&ProjectPaths>, page: Option<&Value>) -> String {
    if let Some(p) = page {
        if let Some(dd) = p.get("data_date").and_then(Value::as_str).map(str::trim) {
            if iso_date_re().is_match(dd) {
                return dd.to_string();
            }
        }
    }
    if let Some(proj) = project {
        for candidate in [proj.page_path(), proj.state_path()] {
            if let Ok(raw) = fs::read_to_string(candidate) {
                if let Ok(obj) = serde_json::from_str::<Value>(&raw) {
                    if let Some(dd) = obj.get("data_date").and_then(Value::as_str).map(str::trim) {
                        if iso_date_re().is_match(dd) {
                            return dd.to_string();
                        }
                    }
                }
            }
        }
    }
    Local::now().date_naive().format("%Y-%m-%d").to_string()
}

pub fn build_date_macros(data_date: Option<&str>) -> HashMap<&'static str, String> {
    let d = parse_iso_date(data_date);
    let q_month = ((d.month() - 1) / 3) * 3 + 1;
    let month_start = NaiveDate::from_ymd_opt(d.year(), d.month(), 1).unwrap();
    let ytd_start = NaiveDate::from_ymd_opt(d.year(), 1, 1).unwrap();
    let q_start = NaiveDate::from_ymd_opt(d.year(), q_month, 1).unwrap();
    let prev_day = d - Duration::days(1);

    HashMap::from([
        ("data_date", d.format("%Y-%m-%d").to_string()),
        (
            "data_date_month_start",
            month_start.format("%Y-%m-%d").to_string(),
        ),
        (
            "data_date_ytd_start",
            ytd_start.format("%Y-%m-%d").to_string(),
        ),
        (
            "data_date_quarter_start",
            q_start.format("%Y-%m-%d").to_string(),
        ),
        (
            "data_date_prev_day",
            prev_day.format("%Y-%m-%d").to_string(),
        ),
        ("data_date_month", format!("{:04}-{:02}", d.year(), d.month())),
        ("data_date_year", format!("{:04}", d.year())),
    ])
}

pub fn expand_plain_date_token(raw: Option<&str>, data_date: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let macros = build_date_macros(data_date);
    Some(
        bare_macro_re()
            .replace_all(s, |caps: &Captures| {
                macros.get(&caps[1]).cloned().unwrap_or_default()
            })
            .into_owned(),
    )
}

pub fn expand_date_macros(sql_text: &str, data_date: Option<&str>) -> String {
    if !sql_text.contains("{{") {
        return sql_text.to_string();
    }
    let macros = build_date_macros(data_date);
    let step1 = quoted_macro_re().replace_all(sql_text, |caps: &Captures| {
        format!("'{}'", macros.get(&caps[1]).map(String::as_str).unwrap_or(""))
    });
    bare_macro_re()
        .replace_all(&step1, |caps: &Captures| {
            format!("'{}'", macros.get(&caps[1]).map(String::as_str).unwrap_or(""))
        })
        .into_owned()
}

pub fn resolve_dynamic_date_preset(
    value: &Value,
    data_date: Option<&str>,
    min_date: Option<&str>,
) -> Option<Map<String, Value>> {
    let d = parse_iso_date(data_date);
    let iso = d.format("%Y-%m-%d").to_string();
    let macros = build_date_macros(Some(&iso));

    let preset_key = match value {
        Value::String(s) => {
            let k = s.trim().to_ascii_lowercase();
            matches!(
                k.as_str(),
                "today" | "last_7d" | "last_30d" | "mtd" | "qtd" | "ytd" | "all"
            )
            .then_some(k)
        }
        Value::Object(obj) => obj
            .get("preset")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|k| {
                matches!(
                    k.as_str(),
                    "today" | "last_7d" | "last_30d" | "mtd" | "qtd" | "ytd" | "all"
                )
            }),
        _ => None,
    };

    if let Some(pk) = preset_key {
        let mut out = Map::new();
        let start = match pk.as_str() {
            "today" => macros["data_date"].clone(),
            "last_7d" => (d - Duration::days(6)).format("%Y-%m-%d").to_string(),
            "last_30d" => (d - Duration::days(29)).format("%Y-%m-%d").to_string(),
            "mtd" => macros["data_date_month_start"].clone(),
            "qtd" => macros["data_date_quarter_start"].clone(),
            "ytd" => macros["data_date_ytd_start"].clone(),
            "all" => match min_date {
                Some(m) if iso_date_re().is_match(m) => m.to_string(),
                _ => format!("{:04}-01-01", d.year() - 1),
            },
            _ => unreachable!(),
        };
        out.insert("start".into(), json!(start));
        out.insert("end".into(), json!(macros["data_date"]));
        return Some(out);
    }

    if let Value::Object(obj) = value {
        if obj.contains_key("start") || obj.contains_key("end") {
            let mut out = Map::new();
            if let Some(sv) =
                expand_plain_date_token(obj.get("start").and_then(Value::as_str), Some(&iso))
            {
                out.insert("start".into(), json!(sv));
            }
            if let Some(ev) =
                expand_plain_date_token(obj.get("end").and_then(Value::as_str), Some(&iso))
            {
                out.insert("end".into(), json!(ev));
            }
            return Some(out);
        }
    }
    None
}

pub fn resolve_filter_defaults(
    filters: &Map<String, Value>,
    data_date: Option<&str>,
) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in filters {
        if let Value::String(s) = v {
            if s.trim().eq_ignore_ascii_case("all") {
                out.insert(k.clone(), v.clone());
                continue;
            }
        }
        if let Some(dyn_range) = resolve_dynamic_date_preset(v, data_date, None) {
            out.insert(k.clone(), Value::Object(dyn_range));
        } else if let Value::String(s) = v {
            if s.contains("{{") {
                out.insert(
                    k.clone(),
                    json!(expand_plain_date_token(Some(s), data_date).unwrap_or_default()),
                );
            } else {
                out.insert(k.clone(), v.clone());
            }
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_date_macros_and_presets() {
        let sql = "SELECT * FROM t WHERE d >= '{{data_date_month_start}}' AND d <= {{data_date}}";
        let expanded = expand_date_macros(sql, Some("2026-12-14"));
        assert_eq!(
            expanded,
            "SELECT * FROM t WHERE d >= '2026-12-01' AND d <= '2026-12-14'"
        );

        let mtd = resolve_dynamic_date_preset(&json!("mtd"), Some("2026-12-14"), None).unwrap();
        assert_eq!(mtd["start"], "2026-12-01");
        assert_eq!(mtd["end"], "2026-12-14");

        let mut f = Map::new();
        f.insert("dept".into(), json!("ALL"));
        f.insert("date_range".into(), json!("mtd"));
        let res = resolve_filter_defaults(&f, Some("2026-12-14"));
        assert_eq!(res["dept"], "ALL");
        assert_eq!(res["date_range"]["start"], "2026-12-01");
    }
}
