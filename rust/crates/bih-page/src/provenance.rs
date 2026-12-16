//! Fail-closed static SQL dependency analysis for packaging materialized view results.
//! Mirrors `bi_harness.page.provenance`.

use bih_core::macros::expand_date_macros;
use serde_json::Value;
use sqlparser::ast::{Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::DuckDbDialect;
use sqlparser::parser::Parser;
use std::collections::{HashMap, HashSet};
use std::ops::ControlFlow;

struct FootprintVisitor {
    ctes: HashSet<String>,
    direct: HashSet<String>,
    opaque: bool,
}

impl Visitor for FootprintVisitor {
    type Break = ();

    fn pre_visit_query(&mut self, query: &sqlparser::ast::Query) -> ControlFlow<Self::Break> {
        if let Some(with) = &query.with {
            if with.recursive {
                self.opaque = true;
            }
            for cte in &with.cte_tables {
                self.ctes.insert(cte.alias.name.value.to_ascii_lowercase());
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, tf: &TableFactor) -> ControlFlow<Self::Break> {
        match tf {
            TableFactor::Table { name, args, .. } => {
                if args.is_some() {
                    // Table-valued function (`query()`, `query_table()`, `read_csv()`, etc.)
                    self.opaque = true;
                    return ControlFlow::Continue(());
                }
                let parts: Vec<String> = name
                    .0
                    .iter()
                    .filter_map(|p| p.as_ident().map(|id| id.value.to_ascii_lowercase()))
                    .collect();
                if let Some(last) = parts.last() {
                    if parts.len() == 1 && self.ctes.contains(last) {
                        return ControlFlow::Continue(());
                    }
                    self.direct.insert(last.clone());
                } else {
                    self.opaque = true;
                }
            }
            TableFactor::TableFunction { .. } | TableFactor::Function { .. } => {
                self.opaque = true;
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }
}

fn inspect_sql(sql: &str) -> (HashSet<String>, bool) {
    let cleaned = sql.trim().trim_end_matches(';').trim();
    let Ok(stmts) = Parser::parse_sql(&DuckDbDialect {}, cleaned) else {
        return (HashSet::new(), true);
    };
    if stmts.len() != 1 {
        return (HashSet::new(), true);
    }
    if !matches!(stmts[0], Statement::Query(_)) {
        return (HashSet::new(), true);
    }
    let mut visitor = FootprintVisitor {
        ctes: HashSet::new(),
        direct: HashSet::new(),
        opaque: false,
    };
    let _ = stmts[0].visit(&mut visitor);
    (visitor.direct, visitor.opaque)
}

/// Return `(actual static inputs, opaque)` per view without modifying persisted models.
pub fn footprints(meta: &Value, data_date: Option<&str>) -> HashMap<String, (HashSet<String>, bool)> {
    let mut result = HashMap::new();
    let datasets: Vec<String> = meta
        .get("datasets")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let folded: HashMap<String, String> = datasets
        .iter()
        .map(|n| (n.to_ascii_lowercase(), n.clone()))
        .collect();

    let Some(views) = meta.get("views").and_then(Value::as_object) else {
        return result;
    };

    for (name, view) in views {
        let sql_raw = view.get("sql_text").and_then(Value::as_str).unwrap_or("");
        let sql = expand_date_macros(sql_raw, data_date);
        let (direct, opaque) = inspect_sql(&sql);
        let mut deps: HashSet<String> = view
            .get("dependencies")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let mut all_known = true;
        for d in &direct {
            if let Some(canon) = folded.get(d) {
                deps.insert(canon.clone());
            } else {
                all_known = false;
            }
        }
        result.insert(name.clone(), (deps, opaque || !all_known));
    }
    result
}

pub fn dependencies(meta: &Value, data_date: Option<&str>) -> HashMap<String, HashSet<String>> {
    let names: HashSet<String> = meta
        .get("datasets")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    footprints(meta, data_date)
        .into_iter()
        .map(|(name, (deps, opaque))| {
            let effective = if opaque {
                let mut all: HashSet<String> =
                    names.iter().filter(|n| *n != &name).cloned().collect();
                all.extend(deps);
                all
            } else {
                deps
            };
            (name, effective)
        })
        .collect()
}
