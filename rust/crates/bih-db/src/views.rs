//! DuckDB view upsert with SQL contract headers (`@grain`, `@parent`, `@conserve`),
//! lineage extraction, topological refresh, and strict rollback.
//! Mirrors `bi_harness.views.manager`.

use crate::conn::{
    duck_value_to_json, get_relation_schema, list_relations, load_all_macros, open_project_db_opts,
    quote_ident, validate_ident,
};
use crate::guard::validate_safe_expr;
use bih_core::macros::{expand_date_macros, resolve_project_data_date};
use bih_core::{
    emit_event, replace_json, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, StateManager,
    Workspace,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlparser::ast::{Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::DuckDbDialect;
use sqlparser::parser::Parser;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const CONSERVE_TOLERANCE_DEFAULT: f64 = 0.001;

fn header_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*--\s*@([a-zA-Z_]+)\s*:\s*(.+?)\s*$").unwrap())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ViewContract {
    pub grain: Vec<String>,
    pub parent: Option<String>,
    pub conserve: Vec<String>,
    pub description: String,
    #[serde(default)]
    pub materialized: bool,
}

pub fn parse_view_contract(sql_text: &str) -> ViewContract {
    let mut c = ViewContract::default();
    for line in sql_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with("--") {
            break;
        }
        let Some(caps) = header_re().captures(line) else {
            continue;
        };
        let tag = caps[1].to_ascii_lowercase();
        let val = caps[2].trim();
        match tag.as_str() {
            "grain" => {
                c.grain = val
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect();
            }
            "parent" => {
                c.parent = Some(val.to_string());
            }
            "conserve" => {
                c.conserve.extend(
                    val.split(';')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                );
            }
            "description" => {
                c.description = val.to_string();
            }
            "materialized" => {
                c.materialized = matches!(
                    val.to_ascii_lowercase().as_str(),
                    "true" | "1" | "yes" | "table"
                );
            }
            _ => {}
        }
    }
    c
}

struct DepCollector {
    ctes: HashSet<String>,
    referenced: Vec<String>,
    scratch_refs: Vec<String>,
}

impl Visitor for DepCollector {
    type Break = ();

    fn pre_visit_query(&mut self, query: &sqlparser::ast::Query) -> ControlFlow<Self::Break> {
        if let Some(with) = &query.with {
            for cte in &with.cte_tables {
                self.ctes.insert(cte.alias.name.value.to_ascii_lowercase());
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, tf: &TableFactor) -> ControlFlow<Self::Break> {
        if let TableFactor::Table { name, args, .. } = tf {
            if args.is_none() {
                let parts: Vec<String> = name
                    .0
                    .iter()
                    .filter_map(|p| p.as_ident().map(|id| id.value.clone()))
                    .collect();
                if let Some(tname) = parts.last() {
                    let db_part = if parts.len() >= 2 {
                        parts[parts.len() - 2].to_ascii_lowercase()
                    } else {
                        String::new()
                    };
                    let cat_part = if parts.len() >= 3 {
                        parts[parts.len() - 3].to_ascii_lowercase()
                    } else {
                        String::new()
                    };
                    if !(db_part.is_empty()
                        && cat_part.is_empty()
                        && self.ctes.contains(&tname.to_ascii_lowercase()))
                    {
                        let full = if db_part.is_empty() {
                            tname.clone()
                        } else {
                            format!("{db_part}.{tname}")
                        };
                        if db_part == "scratch" || cat_part == "scratch" {
                            if !self.scratch_refs.contains(&full) {
                                self.scratch_refs.push(full.clone());
                            }
                        }
                        if !self.referenced.contains(&full) {
                            self.referenced.push(full);
                        }
                    }
                }
            }
        }
        ControlFlow::Continue(())
    }
}

/// Validate read-only single SELECT/WITH query and return `(referenced_tables, scratch_refs)`.
pub fn extract_sql_dependencies(sql_text: &str) -> HarnessResult<(Vec<String>, Vec<String>)> {
    let cleaned = sql_text.trim().trim_end_matches(';').trim();
    if cleaned.is_empty() {
        return Err(HarnessError::contract_violation("View SQL cannot be empty."));
    }
    let stmts = Parser::parse_sql(&DuckDbDialect {}, cleaned)
        .map_err(|e| HarnessError::contract_violation(format!("Invalid DuckDB SQL syntax: {e}")))?;
    if stmts.len() != 1 {
        return Err(HarnessError::contract_violation(
            "View SQL must contain exactly one SELECT/WITH statement.",
        ));
    }
    let stmt = &stmts[0];
    if !matches!(stmt, Statement::Query(_)) {
        return Err(HarnessError::contract_violation(
            "View SQL must be a read-only SELECT query.",
        ));
    }
    let mut collector = DepCollector {
        ctes: HashSet::new(),
        referenced: Vec::new(),
        scratch_refs: Vec::new(),
    };
    let _ = stmt.visit(&mut collector);
    Ok((collector.referenced, collector.scratch_refs))
}

fn update_lineage_for_view(
    project: &ProjectPaths,
    view_name: &str,
    upstream_tables: &[String],
    contract: &ViewContract,
    row_count: i64,
    fan_out_ratio: Option<f64>,
) -> HarnessResult<()> {
    let mut lineage: Value = if project.lineage_path().is_file() {
        serde_json::from_str(&fs::read_to_string(project.lineage_path())?)
            .unwrap_or_else(|_| json!({"nodes": [], "edges": []}))
    } else {
        json!({"nodes": [], "edges": []})
    };
    let low = view_name.to_ascii_lowercase();
    let layer = if low.starts_with("stg_") {
        "stg_view"
    } else if low.starts_with("int_") {
        "int_view"
    } else if low.starts_with("mart_") {
        "mart_view"
    } else {
        "view"
    };

    let mut nodes: Vec<Value> = lineage
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|n| n.get("id").and_then(Value::as_str) != Some(view_name))
        .collect();
    nodes.push(json!({
        "id": view_name,
        "label": view_name,
        "kind": layer,
        "row_count": row_count,
        "grain": contract.grain,
        "description": contract.description,
        "sql_file": format!("views/{view_name}.sql"),
        "updated_at": utc_now_iso(),
    }));

    let mut edges: Vec<Value> = lineage
        .get("edges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|e| {
            !(e.get("target").and_then(Value::as_str) == Some(view_name)
                && e.get("kind").and_then(Value::as_str) == Some("derivation"))
        })
        .collect();

    for up in upstream_tables {
        let label = match (fan_out_ratio, contract.parent.as_deref()) {
            (Some(r), Some(p)) if p == up => format!("fan-out {r:.2}x"),
            _ => "SQL view".to_string(),
        };
        edges.push(json!({
            "id": format!("derive:{up}->{view_name}"),
            "source": up,
            "target": view_name,
            "kind": "derivation",
            "label": label,
        }));
    }

    if let Some(obj) = lineage.as_object_mut() {
        obj.insert("nodes".into(), Value::Array(nodes));
        obj.insert("edges".into(), Value::Array(edges));
        obj.insert("updated_at".into(), json!(utc_now_iso()));
    }
    if let Some(parent) = project.lineage_path().parent() {
        fs::create_dir_all(parent)?;
    }
    replace_json(&project.lineage_path(), &lineage)
}

pub fn upsert_view(
    workspace: &Workspace,
    project: &ProjectPaths,
    view_name: &str,
    sql_text: Option<&str>,
    sql_file: Option<&Path>,
    strict: bool,
) -> HarnessResult<Value> {
    validate_ident(view_name, "view name")?;
    let state_mgr = StateManager::new(project.clone());
    if project.document_id.is_empty() && !project.model_stage {
        state_mgr.enforce_view_layer_allowed(view_name)?;
    }
    state_mgr.enforce_patch_scope_for_view(view_name)?;

    let raw_sql = if let Some(fp) = sql_file {
        let resolved = if fp.is_absolute() || fp.exists() {
            fp.to_path_buf()
        } else {
            workspace.root.join(fp)
        };
        if !resolved.is_file() {
            return Err(HarnessError::not_found(format!(
                "SQL file '{}' not found.",
                fp.display()
            )));
        }
        fs::read_to_string(resolved)?
    } else if let Some(s) = sql_text {
        s.to_string()
    } else {
        return Err(HarnessError::new(
            "Either sql_file or sql_text must be provided.",
        ));
    };

    let effective_data_date = resolve_project_data_date(Some(project), None);
    let expanded_sql = expand_date_macros(&raw_sql, Some(&effective_data_date));
    let contract = parse_view_contract(&raw_sql);
    let (upstream_tables, scratch_refs) = extract_sql_dependencies(&expanded_sql)?;

    if view_name.to_ascii_lowercase().starts_with("mart_") && !scratch_refs.is_empty() {
        return Err(HarnessError::contract_violation(format!(
            "Presentation view '{view_name}' cannot depend on sandbox scratch tables: {scratch_refs:?}."
        )));
    }

    let body_sql = expanded_sql.trim().trim_end_matches(';');
    let qv = quote_ident(view_name);
    let mut warnings: Vec<String> = Vec::new();
    let mut violations: Vec<String> = Vec::new();

    let con = open_project_db_opts(project, false, !scratch_refs.is_empty())?;
    let loaded_macros = if project.model_stage {
        let _ = con.execute("SET enable_external_access = false", []);
        Vec::new()
    } else {
        load_all_macros(&con, project)
    };

    let prev_sql_path = project.views_dir().join(format!("{view_name}.sql"));
    let prev_sql = fs::read_to_string(&prev_sql_path).ok();

    let drop_existing_kind = |target_kind: &str| {
        let cur: Option<String> = con
            .query_row(
                "SELECT table_type FROM information_schema.tables WHERE table_schema = 'main' AND table_name = ?1",
                [view_name],
                |r| r.get(0),
            )
            .ok();
        if let Some(t) = cur {
            let up = t.to_ascii_uppercase();
            if target_kind == "TABLE" && up.contains("VIEW") {
                let _ = con.execute(&format!("DROP VIEW IF EXISTS {qv}"), []);
            } else if target_kind == "VIEW" && !up.contains("VIEW") {
                let _ = con.execute(&format!("DROP TABLE IF EXISTS {qv}"), []);
            }
        }
    };

    if contract.materialized || project.model_stage {
        drop_existing_kind("TABLE");
        con.execute(&format!("CREATE OR REPLACE TABLE {qv} AS\n{body_sql}"), [])
            .map_err(|e| {
                HarnessError::contract_violation(format!(
                    "DuckDB failed to create/evaluate view '{view_name}': {e}"
                ))
            })?;
    } else {
        drop_existing_kind("VIEW");
        con.execute(&format!("CREATE OR REPLACE VIEW {qv} AS\n{body_sql}"), [])
            .map_err(|e| {
                HarnessError::contract_violation(format!(
                    "DuckDB failed to create/evaluate view '{view_name}': {e}"
                ))
            })?;
    }

    let schema = get_relation_schema(&con, view_name)?;
    let row_count: i64 = con
        .query_row(&format!("SELECT COUNT(*) FROM {qv}"), [], |r| r.get(0))
        .map_err(|e| HarnessError::contract_violation(e.to_string()))?;

    // 1. Grain uniqueness audit
    let mut grain_audit = Value::Null;
    if !contract.grain.is_empty() {
        let cols_in_view: HashSet<&str> = schema.iter().map(|c| c.name.as_str()).collect();
        let missing_g: Vec<&String> = contract
            .grain
            .iter()
            .filter(|g| !cols_in_view.contains(g.as_str()))
            .collect();
        if !missing_g.is_empty() {
            let msg = format!("@grain columns {missing_g:?} not found in view '{view_name}'.");
            warnings.push(msg.clone());
            violations.push(msg);
        } else {
            let q_grain = contract
                .grain
                .iter()
                .map(|g| quote_ident(g))
                .collect::<Vec<_>>()
                .join(", ");
            let distinct_g: i64 = con
                .query_row(
                    &format!("SELECT COUNT(*) FROM (SELECT DISTINCT {q_grain} FROM {qv})"),
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let dup_excess = row_count - distinct_g;
            let mut dup_samples = Vec::new();
            if dup_excess > 0 {
                if let Ok(mut stmt) = con.prepare(&format!(
                    "SELECT {q_grain}, COUNT(*) AS cnt FROM {qv} GROUP BY {q_grain} HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 10"
                )) {
                    let g_len = contract.grain.len();
                    if let Ok(mut rows) = stmt.query([]) {
                        while let Ok(Some(r)) = rows.next() {
                            let mut key_vals = Vec::new();
                            for idx in 0..g_len {
                                if let Ok(v) = r.get::<_, duckdb::types::Value>(idx) {
                                    key_vals.push(duck_value_to_json(v));
                                }
                            }
                            let cnt: i64 = r.get(g_len).unwrap_or(0);
                            dup_samples.push(json!({"key": key_vals, "occurrences": cnt}));
                        }
                    }
                }
                let msg = format!(
                    "@grain ({}) is NOT unique in '{view_name}': {dup_excess} excess duplicate rows.",
                    contract.grain.join(", ")
                );
                warnings.push(msg.clone());
                violations.push(msg);
            }
            grain_audit = json!({
                "grain": contract.grain,
                "is_unique": dup_excess == 0,
                "distinct_keys": distinct_g,
                "duplicate_excess_rows": dup_excess,
                "duplicate_samples": dup_samples,
            });
        }
    }

    // 2. Parent fan-out audit
    let mut parent_audit = Value::Null;
    let mut fan_out_ratio: Option<f64> = None;
    if let Some(parent_rel) = contract.parent.as_deref() {
        if validate_ident(parent_rel, "parent relation").is_ok() {
            match con.query_row(
                &format!("SELECT COUNT(*) FROM {}", quote_ident(parent_rel)),
                [],
                |r| r.get::<_, i64>(0),
            ) {
                Ok(parent_rows) => {
                    let ratio = if parent_rows > 0 {
                        Some(((row_count as f64 / parent_rows as f64) * 10000.0).round() / 10000.0)
                    } else {
                        None
                    };
                    fan_out_ratio = ratio;
                    parent_audit = json!({
                        "parent": parent_rel,
                        "parent_rows": parent_rows,
                        "view_rows": row_count,
                        "fan_out_ratio": ratio,
                    });
                    if let Some(r) = ratio {
                        if r > 1.001 {
                            let msg = format!(
                                "Row fan-out detected vs @parent '{parent_rel}': {parent_rows} -> {row_count} ({r:.4}x)."
                            );
                            warnings.push(msg.clone());
                            violations.push(msg);
                        }
                    }
                }
                Err(e) => {
                    warnings.push(format!("Could not audit @parent '{parent_rel}': {e}"));
                }
            }
        }
    }

    // 3. Metric conservation audit
    let mut conservation_audits: Vec<Value> = Vec::new();
    for expr_spec in &contract.conserve {
        let (v_expr, p_expr) = match expr_spec.split_once('=') {
            Some((l, r)) => (l.trim(), r.trim()),
            None => (expr_spec.as_str(), expr_spec.as_str()),
        };
        let mut entry = Map::new();
        entry.insert("expression".into(), json!(expr_spec));
        entry.insert("view_expr".into(), json!(v_expr));
        entry.insert("parent_expr".into(), json!(p_expr));
        match validate_safe_expr(v_expr, "@conserve view expression") {
            Ok(()) => {
                match con.query_row(
                    &format!("SELECT CAST(({v_expr}) AS DOUBLE) FROM {qv}"),
                    [],
                    |r| r.get::<_, Option<f64>>(0),
                ) {
                    Ok(v_opt) => {
                        let v_val = v_opt.unwrap_or(0.0);
                        entry.insert("view_value".into(), json!((v_val * 10000.0).round() / 10000.0));
                        if let Some(parent_rel) = contract.parent.as_deref() {
                            if validate_safe_expr(p_expr, "@conserve parent expression").is_ok() {
                                if let Ok(p_opt) = con.query_row(
                                    &format!(
                                        "SELECT CAST(({p_expr}) AS DOUBLE) FROM {}",
                                        quote_ident(parent_rel)
                                    ),
                                    [],
                                    |r| r.get::<_, Option<f64>>(0),
                                ) {
                                    let p_val = p_opt.unwrap_or(0.0);
                                    let delta = ((v_val - p_val) * 10000.0).round() / 10000.0;
                                    let delta_pct = if p_val != 0.0 {
                                        ((delta / p_val.abs()) * 100.0 * 10000.0).round() / 10000.0
                                    } else if delta == 0.0 {
                                        0.0
                                    } else {
                                        100.0
                                    };
                                    let conserved =
                                        delta_pct.abs() <= CONSERVE_TOLERANCE_DEFAULT * 100.0;
                                    entry.insert(
                                        "parent_value".into(),
                                        json!((p_val * 10000.0).round() / 10000.0),
                                    );
                                    entry.insert("delta".into(), json!(delta));
                                    entry.insert("delta_pct".into(), json!(delta_pct));
                                    entry.insert("conserved".into(), json!(conserved));
                                    if !conserved {
                                        let msg = format!(
                                            "@conserve mismatch for '{expr_spec}': view={v_val:.2} vs parent '{parent_rel}'={p_val:.2} (delta={delta:+.2}, {delta_pct:+.2}%)."
                                        );
                                        warnings.push(msg.clone());
                                        violations.push(msg);
                                    }
                                }
                            }
                        }
                    }
                    Err(e) => {
                        entry.insert("error".into(), json!(e.to_string()));
                        warnings.push(format!("@conserve evaluation error for '{expr_spec}': {e}"));
                    }
                }
            }
            Err(e) => {
                entry.insert("error".into(), json!(e.message));
                warnings.push(format!(
                    "@conserve evaluation error for '{expr_spec}': {}",
                    e.message
                ));
            }
        }
        conservation_audits.push(Value::Object(entry));
    }

    if strict && !violations.is_empty() {
        if let Some(prev) = prev_sql {
            let prev_c = parse_view_contract(&prev);
            let prev_body = expand_date_macros(&prev, Some(&effective_data_date));
            let prev_body = prev_body.trim().trim_end_matches(';');
            if prev_c.materialized {
                drop_existing_kind("TABLE");
                let _ = con.execute(&format!("CREATE OR REPLACE TABLE {qv} AS\n{prev_body}"), []);
            } else {
                drop_existing_kind("VIEW");
                let _ = con.execute(&format!("CREATE OR REPLACE VIEW {qv} AS\n{prev_body}"), []);
            }
        } else {
            drop_existing_kind("TABLE");
            drop_existing_kind("VIEW");
        }
        let mut details = Map::new();
        details.insert("violations".into(), json!(violations));
        details.insert("grain_audit".into(), grain_audit);
        details.insert("parent_audit".into(), parent_audit);
        details.insert("conservation_audits".into(), json!(conservation_audits));
        return Err(HarnessError::contract_violation(format!(
            "View '{view_name}' failed strict contract audit: {}",
            violations.join("; ")
        ))
        .with_details(details));
    }

    fs::create_dir_all(project.views_dir())?;
    fs::write(project.views_dir().join(format!("{view_name}.sql")), &raw_sql)?;
    update_lineage_for_view(
        project,
        view_name,
        &upstream_tables,
        &contract,
        row_count,
        fan_out_ratio,
    )?;

    if !project.model_stage {
        emit_event(
            workspace,
            "view_upserted",
            json!({
                "project_id": project.project_id,
                "view": view_name,
                "row_count": row_count,
                "warnings": warnings.len(),
            }),
        );
    }

    Ok(json!({
        "status": "ok",
        "project_id": project.project_id,
        "view": view_name,
        "sql_path": format!("views/{view_name}.sql"),
        "data_date_applied": effective_data_date,
        "row_count": row_count,
        "schema": schema,
        "upstream_tables": upstream_tables,
        "loaded_macros": loaded_macros,
        "contract": {
            "grain": contract.grain,
            "parent": contract.parent,
            "conserve": contract.conserve,
            "description": contract.description,
        },
        "audit": {
            "grain": grain_audit,
            "parent": parent_audit,
            "conservation": conservation_audits,
            "warnings": warnings,
            "passed": violations.is_empty(),
        },
    }))
}

fn view_layer_rank(view_name: &str) -> (u8, String) {
    let low = view_name.to_ascii_lowercase();
    if low.starts_with("stg_") {
        (0, low)
    } else if low.starts_with("int_") {
        (1, low)
    } else if low.starts_with("mart_") {
        (3, low)
    } else {
        (2, low)
    }
}

pub fn refresh_all_views(
    workspace: &Workspace,
    project: &ProjectPaths,
    strict: bool,
) -> HarnessResult<Value> {
    let effective_data_date = resolve_project_data_date(Some(project), None);
    if !project.views_dir().is_dir() {
        return Ok(json!({
            "status": "ok",
            "project_id": project.project_id,
            "data_date": effective_data_date,
            "refreshed_count": 0,
            "order": [],
            "results": [],
        }));
    }
    let mut view_files: BTreeMap<String, PathBuf> = BTreeMap::new();
    for entry in fs::read_dir(project.views_dir())?.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some("sql") {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                view_files.insert(stem.to_string(), p);
            }
        }
    }
    let view_names: BTreeSet<String> = view_files.keys().cloned().collect();
    let mut deps: HashMap<String, BTreeSet<String>> = view_names
        .iter()
        .map(|v| (v.clone(), BTreeSet::new()))
        .collect();
    let mut dependents: HashMap<String, BTreeSet<String>> = view_names
        .iter()
        .map(|v| (v.clone(), BTreeSet::new()))
        .collect();

    for (vname, fp) in &view_files {
        let raw_sql = fs::read_to_string(fp)?;
        let expanded = expand_date_macros(&raw_sql, Some(&effective_data_date));
        let (upstream, _) = extract_sql_dependencies(&expanded)?;
        for up in upstream {
            let base = up.rsplit('.').next().unwrap_or(&up);
            if view_names.contains(base) && base != vname {
                deps.get_mut(vname).unwrap().insert(base.to_string());
                dependents.get_mut(base).unwrap().insert(vname.clone());
            }
        }
    }

    let mut in_degree: HashMap<String, usize> = deps
        .iter()
        .map(|(v, d)| (v.clone(), d.len()))
        .collect();
    let mut ready: Vec<String> = in_degree
        .iter()
        .filter(|(_, &deg)| deg == 0)
        .map(|(v, _)| v.clone())
        .collect();
    ready.sort_by_key(|v| view_layer_rank(v));

    let mut ordered = Vec::new();
    while !ready.is_empty() {
        let cur = ready.remove(0);
        ordered.push(cur.clone());
        if let Some(nexts) = dependents.get(&cur) {
            let mut next_vec: Vec<String> = nexts.iter().cloned().collect();
            next_vec.sort_by_key(|v| view_layer_rank(v));
            for nxt in next_vec {
                let deg = in_degree.get_mut(&nxt).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    ready.push(nxt);
                    ready.sort_by_key(|v| view_layer_rank(v));
                }
            }
        }
    }

    if ordered.len() < view_names.len() {
        let mut remaining: Vec<String> = view_names
            .iter()
            .filter(|v| !ordered.contains(v))
            .cloned()
            .collect();
        remaining.sort_by_key(|v| view_layer_rank(v));
        return Err(HarnessError::contract_violation(format!(
            "Cyclic view dependency detected among views: {remaining:?}."
        )));
    }

    let mut results = Vec::new();
    for vname in &ordered {
        let res = upsert_view(
            workspace,
            project,
            vname,
            None,
            Some(&view_files[vname]),
            strict,
        )?;
        results.push(json!({
            "view": vname,
            "row_count": res["row_count"],
            "warnings": res["audit"]["warnings"],
            "passed": res["audit"]["passed"],
        }));
    }

    Ok(json!({
        "status": "ok",
        "project_id": project.project_id,
        "data_date": effective_data_date,
        "refreshed_count": ordered.len(),
        "order": ordered,
        "results": results,
    }))
}

pub fn list_views(project: &ProjectPaths) -> HarnessResult<Vec<Value>> {
    let mut results = Vec::new();
    if !project.document_id.is_empty() {
        let local_path = project.document_dir().join("local.json");
        if !local_path.is_file() {
            return Ok(results);
        }
        let metadata: Value = serde_json::from_str(&fs::read_to_string(local_path)?)?;
        let missing: HashSet<String> = metadata
            .get("missing")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let schemas = metadata.get("schemas").and_then(Value::as_object);
        let con = open_project_db_opts(project, true, false)?;
        let existing: HashSet<String> = list_relations(&con)?
            .into_iter()
            .map(|r| r.name)
            .collect();
        if let Some(views) = metadata.get("views").and_then(Value::as_object) {
            for (name, spec) in views {
                let mut item = spec.as_object().cloned().unwrap_or_default();
                if let Some(cobj) = spec.get("contract").and_then(Value::as_object) {
                    for (k, v) in cobj {
                        item.insert(k.clone(), v.clone());
                    }
                }
                if missing.contains(name) || !existing.contains(name) {
                    item.insert("row_count".into(), Value::Null);
                    item.insert(
                        "schema".into(),
                        schemas
                            .and_then(|m| m.get(name))
                            .cloned()
                            .unwrap_or_else(|| json!([])),
                    );
                    item.insert("active_in_db".into(), json!(false));
                    item.insert("missing".into(), json!(true));
                } else {
                    let rc: i64 = con
                        .query_row(
                            &format!("SELECT COUNT(*) FROM {}", quote_ident(name)),
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    let sc = get_relation_schema(&con, name).unwrap_or_default();
                    item.insert("row_count".into(), json!(rc));
                    item.insert("schema".into(), json!(sc));
                    item.insert("active_in_db".into(), json!(true));
                }
                results.push(Value::Object(item));
            }
        }
        return Ok(results);
    }

    if !project.views_dir().is_dir() {
        return Ok(results);
    }
    let con = open_project_db_opts(project, true, false)?;
    let existing: HashSet<String> = list_relations(&con)?
        .into_iter()
        .map(|r| r.name)
        .collect();
    let mut files: Vec<PathBuf> = fs::read_dir(project.views_dir())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .collect();
    files.sort();
    for sql_file in files {
        let Some(vname) = sql_file.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let sql_text = fs::read_to_string(&sql_file).unwrap_or_default();
        let contract = parse_view_contract(&sql_text);
        let active = existing.contains(vname);
        let (row_count, schema) = if active {
            let rc = con
                .query_row(
                    &format!("SELECT COUNT(*) FROM {}", quote_ident(vname)),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .ok();
            let sc = get_relation_schema(&con, vname).unwrap_or_default();
            (rc, sc)
        } else {
            (None, Vec::new())
        };
        results.push(json!({
            "view": vname,
            "sql_path": format!("views/{vname}.sql"),
            "active_in_db": active,
            "row_count": row_count,
            "schema": schema,
            "grain": contract.grain,
            "parent": contract.parent,
            "conserve": contract.conserve,
            "description": contract.description,
        }));
    }
    Ok(results)
}
