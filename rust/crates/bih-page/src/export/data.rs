//! Determine the source columns of exported widgets before writing any report data.
use crate::{compile_semantic_query, external, models};
use bih_core::{HarnessError, HarnessResult, ProjectPaths};
use bih_db::conn::{get_relation_schema, quote_ident};
use duckdb::Connection;
use regex::Regex;
use serde_json::{json, Map, Value};
use sqlparser::{
    ast::{Expr, Ident, Select, SelectItem, Visit, Visitor},
    dialect::DuckDbDialect,
    parser::Parser,
};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

pub(super) type Columns = BTreeMap<String, BTreeSet<String>>;

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

pub(super) fn omitted(project: &ProjectPaths) -> HarnessResult<Vec<String>> {
    if project.document_id.is_empty() {
        return Ok(vec![]);
    }
    let meta = models::local_meta(project)?;
    let datasets: Vec<_> = strings(&meta["datasets"]).map(str::to_owned).collect();
    let included = external::included(&meta, &datasets);
    let mut omitted: BTreeSet<_> = datasets
        .into_iter()
        .filter(|n| !included.contains(n))
        .collect();
    omitted.extend(strings(&meta["missing"]).map(str::to_owned));
    Ok(omitted.into_iter().collect())
}

pub(super) fn filter_ids(page: &Value) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let mut controls = |list: &Value| {
        for item in list.as_array().into_iter().flatten() {
            if let Some(id) = item["id"].as_str() {
                ids.insert(id.to_owned());
            }
        }
    };
    controls(&page["global_filters"]);
    for list in page["section_controls"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
    {
        controls(list);
    }
    for w in page["widgets"].as_array().into_iter().flatten() {
        controls(&w["controls"]);
    }
    for w in page["widgets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["type"] == "input")
    {
        if let Some(id) = w["filter_id"].as_str().or_else(|| w["id"].as_str()) {
            ids.insert(id.to_owned());
        }
    }
    ids
}

#[derive(Default)]
struct Projection {
    names: BTreeSet<String>,
    all: bool,
    custom_sql: bool,
}

// Walk compiled SQL rather than splitting text. Identifiers in aggregate expressions,
// ORDER BY, JOIN USING and WHERE also matter when the report is filtered offline.
impl Visitor for Projection {
    type Break = ();

    fn pre_visit_ident(&mut self, id: &Ident) -> ControlFlow<()> {
        // Handwritten SQL can also use non-expression identifiers such as JOIN USING.
        // Generated queries refer to columns through expressions only. Do not copy a
        // real field merely because an aggregate result happens to have the same alias.
        if self.custom_sql {
            self.names.insert(id.value.to_ascii_lowercase());
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        if let Expr::Identifier(id) = expr {
            self.names.insert(id.value.to_ascii_lowercase());
        }
        if let Expr::CompoundIdentifier(parts) = expr {
            self.names
                .extend(parts.iter().map(|p| p.value.to_ascii_lowercase()));
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<()> {
        self.all |= select.projection.iter().any(|item| {
            matches!(
                item,
                SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(..)
            )
        });
        ControlFlow::Continue(())
    }
}

fn include_filters(columns: &mut BTreeSet<String>, query: &Value, filters: &BTreeSet<String>) {
    let ignored = &query["ignore_filters"];
    if strings(ignored).any(|s| s == "*") {
        return;
    }
    for id in filters {
        if !strings(ignored).any(|s| s == id) {
            columns.insert(
                query["filter_bindings"][id]
                    .as_str()
                    .unwrap_or(id)
                    .to_ascii_lowercase(),
            );
        }
    }
}

fn include_view(
    con: &Connection,
    plan: &mut Columns,
    view: &str,
    projection: &Projection,
) -> HarnessResult<()> {
    let schema = get_relation_schema(con, view)?;
    let columns = plan.entry(view.to_owned()).or_default();
    for col in schema {
        if projection.all || projection.names.contains(&col.name.to_ascii_lowercase()) {
            columns.insert(col.name);
        }
    }
    Ok(())
}

pub(super) fn collect(
    con: &Connection,
    plan: &mut Columns,
    widget: &Value,
    filters: &BTreeSet<String>,
    active: &Map<String, Value>,
    date: &str,
) -> HarnessResult<()> {
    let q = &widget["query"];
    let Some(view) = q["view"].as_str() else {
        return Ok(());
    };
    let compiled = compile_semantic_query(
        q,
        &get_relation_schema(con, view)?,
        Some(active),
        Some(date),
    )?;
    let mut projection = Projection {
        custom_sql: q["sql_query"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty()),
        ..Projection::default()
    };
    let statements = Parser::parse_sql(&DuckDbDialect {}, &compiled.sql)
        .map_err(|e| HarnessError::new(format!("无法确定导出列: {e}")))?;
    let _ = statements.visit(&mut projection);
    include_filters(&mut projection.names, q, filters);
    let mut views = vec![view.to_owned()];
    if projection.custom_sql {
        let (deps, _) = bih_db::views::extract_sql_dependencies(&compiled.sql)?;
        views.extend(strings(&q["extra_views"]).map(str::to_owned));
        for dep in deps {
            let name = dep.rsplit('.').next().unwrap_or(&dep);
            if !views.iter().any(|v| v.eq_ignore_ascii_case(name)) {
                views.push(name.to_owned());
            }
        }
    }
    for name in views {
        include_view(con, plan, &name, &projection)?;
    }
    if widget["type"] == "kpi_strip" {
        for item in widget["items"].as_array().into_iter().flatten() {
            if let Some(view) = item["sparkline_view"].as_str() {
                let mut spark = Projection::default();
                include_filters(&mut spark.names, q, filters);
                for field in ["sparkline_x", "sparkline_y"] {
                    if let Some(col) = item[field].as_str() {
                        spark.names.insert(col.to_ascii_lowercase());
                    }
                }
                include_view(con, plan, view, &spark)?;
            }
        }
    }
    Ok(())
}

// Match the Python exporter's column-name checks and sample only the projected columns.
// Never include the sampled values in the warning or error response.
pub(super) fn pii_warnings(con: &Connection, plan: &Columns) -> HarnessResult<Vec<Value>> {
    let names = Regex::new("(?i)phone|mobile|tel|email|mail|id_card|idcard|ssn|passport|bank_card|credit_card|password|secret|token|address|手机号|身份证|邮箱|密码").unwrap();
    let sample = Regex::new(r"^([^@\s]+@[^@\s]+\.[^@\s]+|1[3-9]\d{9}|\d{17}[\dXx])$").unwrap();
    let mut findings = Vec::new();
    for (view, cols) in plan {
        for col in cols {
            let reason = if names.is_match(col) {
                "column_name_match"
            } else {
                let field = quote_ident(col);
                let sql = format!("SELECT DISTINCT CAST({field} AS VARCHAR) FROM {} WHERE {field} IS NOT NULL LIMIT 30", quote_ident(view));
                let err = |e| HarnessError::new(format!("无法检查导出列 {view}.{col}: {e}"));
                let mut stmt = con.prepare(&sql).map_err(err)?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
                let mut found = false;
                for value in rows {
                    if sample.is_match(value.map_err(err)?.trim()) {
                        found = true;
                        break;
                    }
                }
                if !found {
                    continue;
                }
                "sample_pattern"
            };
            findings.push(json!({"view":view,"column":col,"reasons":[reason]}));
        }
    }
    Ok(findings)
}
