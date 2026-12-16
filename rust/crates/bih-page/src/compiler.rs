//! Semantic query compilation & DuckDB execution mirroring `bi_harness.query.compiler`.

use crate::macros::{
    build_date_macros, expand_date_macros, expand_plain_date_token, iso_date_re,
    resolve_dynamic_date_preset, resolve_filter_defaults,
};
use bih_core::{HarnessError, HarnessResult};
use bih_db::conn::{duck_value_to_json, get_relation_schema, quote_ident, validate_ident, ColumnSchema};
use bih_db::guard::{validate_readonly_query, validate_safe_expr};
use duckdb::{params_from_iter, types::Value as DuckParam, Connection};
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

fn filter_tpl_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{\{filter\.([a-zA-Z0-9_]+)\}\}").unwrap())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompiledQuery {
    pub sql: String,
    pub params: Vec<Value>,
    pub view: String,
    pub referenced_columns: Vec<String>,
    pub applied_filters: Map<String, Value>,
    pub referenced_views: Vec<String>,
}

fn sql_literal(val: &Value) -> String {
    match val {
        Value::Null => "NULL".into(),
        Value::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        other => format!("'{}'", other.to_string().replace('\'', "''")),
    }
}

fn safe_date_literal(val: Option<&str>, fallback: &str) -> String {
    if let Some(s) = val.map(str::trim) {
        if iso_date_re().is_match(s) {
            return format!("'{s}'");
        }
    }
    if iso_date_re().is_match(fallback) {
        return format!("'{fallback}'");
    }
    "'2026-01-01'".into()
}

fn json_to_duck_param(v: &Value) -> DuckParam {
    match v {
        Value::Null => DuckParam::Null,
        Value::Bool(b) => DuckParam::Boolean(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                DuckParam::BigInt(i)
            } else if let Some(f) = n.as_f64() {
                DuckParam::Double(f)
            } else {
                DuckParam::Text(n.to_string())
            }
        }
        Value::String(s) => DuckParam::Text(s.clone()),
        other => DuckParam::Text(other.to_string()),
    }
}

fn compile_measure(measure: &Value, valid_cols: &HashSet<String>) -> HarnessResult<(String, HashSet<String>)> {
    let obj = measure
        .as_object()
        .ok_or_else(|| HarnessError::new("Measure spec must be an object"))?;
    let alias = obj
        .get("alias")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("Measure missing 'alias'"))?;
    validate_ident(alias, "measure alias")?;
    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or("sum")
        .to_ascii_lowercase();
    let mut used = HashSet::new();

    let mut sql_expr = match op.as_str() {
        "sum" | "avg" | "min" | "max" | "count" => {
            let col = obj.get("column").and_then(Value::as_str);
            if op == "count" && (col.is_none() || col == Some("*")) {
                "COUNT(*)".to_string()
            } else {
                let c = col.ok_or_else(|| {
                    HarnessError::new(format!("Measure '{alias}' missing column"))
                })?;
                if !valid_cols.contains(c) {
                    return Err(HarnessError::new(format!(
                        "Measure '{alias}' references unknown column '{c}'."
                    )));
                }
                used.insert(c.to_string());
                format!("{}({})", op.to_ascii_uppercase(), quote_ident(c))
            }
        }
        "count_distinct" => {
            let c = obj
                .get("column")
                .and_then(Value::as_str)
                .ok_or_else(|| HarnessError::new(format!("Measure '{alias}' missing column")))?;
            if !valid_cols.contains(c) {
                return Err(HarnessError::new(format!(
                    "Measure '{alias}' references unknown column '{c}'."
                )));
            }
            used.insert(c.to_string());
            if let Some(where_expr) = obj.get("where").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                validate_safe_expr(where_expr, &format!("measure '{alias}' where"))?;
                format!("COUNT(DISTINCT CASE WHEN ({where_expr}) THEN {} END)", quote_ident(c))
            } else {
                format!("COUNT(DISTINCT {})", quote_ident(c))
            }
        }
        "ratio" => {
            let num = obj
                .get("numerator")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| HarnessError::new(format!("Ratio measure '{alias}' requires 'numerator'.")))?;
            let den = obj
                .get("denominator")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| HarnessError::new(format!("Ratio measure '{alias}' requires 'denominator'.")))?;
            validate_safe_expr(num, &format!("measure '{alias}' numerator"))?;
            validate_safe_expr(den, &format!("measure '{alias}' denominator"))?;
            let scale = obj.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
            let scale_prefix = if (scale - 1.0).abs() > f64::EPSILON {
                format!("{scale} * ")
            } else {
                String::new()
            };
            format!("({scale_prefix}CAST(({num}) AS DOUBLE) / NULLIF(CAST(({den}) AS DOUBLE), 0.0))")
        }
        "expr" => {
            let raw = obj
                .get("expr")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| HarnessError::new(format!("Expression measure '{alias}' requires 'expr'.")))?;
            validate_safe_expr(raw, &format!("measure '{alias}' expr"))?;
            format!("({raw})")
        }
        _ => {
            return Err(HarnessError::new(format!("Unsupported measure op '{op}'.")));
        }
    };

    if let Some(decimals) = obj.get("round").and_then(Value::as_i64) {
        sql_expr = format!("ROUND(CAST({sql_expr} AS DOUBLE), {decimals})");
    }
    Ok((format!("{sql_expr} AS {}", quote_ident(alias)), used))
}

struct WhereResult {
    clauses: Vec<String>,
    dim_clauses: Vec<String>,
    params: Vec<Value>,
    used_cols: HashSet<String>,
    applied: Map<String, Value>,
}

fn build_where_clauses(
    valid_cols: &HashSet<String>,
    static_filters: &[Value],
    active_global: &Map<String, Value>,
    bindings: &HashMap<String, String>,
    ignore_filters: &HashSet<String>,
    inline_literals: bool,
) -> HarnessResult<WhereResult> {
    let mut clauses = Vec::new();
    let mut dim_clauses = Vec::new();
    let mut params = Vec::new();
    let mut used_cols = HashSet::new();
    let mut applied = Map::new();

    let mut push = |expr_param: String, expr_lit: String, pvals: Vec<Value>, is_dim: bool| {
        if inline_literals {
            clauses.push(expr_lit.clone());
            if is_dim {
                dim_clauses.push(expr_lit);
            }
        } else {
            clauses.push(expr_param.clone());
            if is_dim {
                dim_clauses.push(expr_param);
            }
            params.extend(pvals);
        }
    };

    for flt in static_filters {
        let Some(obj) = flt.as_object() else { continue };
        let col = obj.get("column").and_then(Value::as_str).unwrap_or("");
        let op = obj
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("eq")
            .to_ascii_lowercase();
        let val = obj.get("value").cloned().unwrap_or(Value::Null);
        if col.is_empty() || !valid_cols.contains(col) {
            return Err(HarnessError::new(format!(
                "Static filter references unknown column '{col}'."
            )));
        }
        let qc = quote_ident(col);
        used_cols.insert(col.to_string());
        match op.as_str() {
            "eq" | "=" => push(format!("{qc} = ?"), format!("{qc} = {}", sql_literal(&val)), vec![val], true),
            "neq" | "<>" | "!=" => push(format!("{qc} <> ?"), format!("{qc} <> {}", sql_literal(&val)), vec![val], true),
            "gt" | ">" => push(format!("{qc} > ?"), format!("{qc} > {}", sql_literal(&val)), vec![val], true),
            "gte" | ">=" => push(format!("{qc} >= ?"), format!("{qc} >= {}", sql_literal(&val)), vec![val], true),
            "lt" | "<" => push(format!("{qc} < ?"), format!("{qc} < {}", sql_literal(&val)), vec![val], true),
            "lte" | "<=" => push(format!("{qc} <= ?"), format!("{qc} <= {}", sql_literal(&val)), vec![val], true),
            "is_not_null" => push(format!("{qc} IS NOT NULL"), format!("{qc} IS NOT NULL"), vec![], true),
            "is_null" => push(format!("{qc} IS NULL"), format!("{qc} IS NULL"), vec![], true),
            "in" | "not_in" => {
                let arr = val.as_array().ok_or_else(|| {
                    HarnessError::new(format!("Static filter '{op}' on '{col}' requires non-empty array"))
                })?;
                if arr.is_empty() {
                    return Err(HarnessError::new(format!("Static filter '{op}' on '{col}' cannot be empty")));
                }
                let kw = if op == "in" { "IN" } else { "NOT IN" };
                let ph = vec!["?"; arr.len()].join(", ");
                let lits: Vec<String> = arr.iter().map(sql_literal).collect();
                push(
                    format!("{qc} {kw} ({ph})"),
                    format!("{qc} {kw} ({})", lits.join(", ")),
                    arr.clone(),
                    true,
                );
            }
            "between" => {
                let arr = val.as_array().filter(|a| a.len() == 2).ok_or_else(|| {
                    HarnessError::new(format!("Static filter 'between' on '{col}' requires 2 values"))
                })?;
                push(
                    format!("{qc} BETWEEN ? AND ?"),
                    format!("{qc} BETWEEN {} AND {}", sql_literal(&arr[0]), sql_literal(&arr[1])),
                    vec![arr[0].clone(), arr[1].clone()],
                    true,
                );
            }
            _ => {
                return Err(HarnessError::new(format!(
                    "Unsupported static filter op '{op}' on column '{col}'."
                )));
            }
        }
    }

    if ignore_filters.contains("*") {
        return Ok(WhereResult {
            clauses,
            dim_clauses,
            params,
            used_cols,
            applied,
        });
    }

    for (f_id, f_val) in active_global {
        if ignore_filters.contains(f_id) || f_val.is_null() {
            continue;
        }
        if let Some(s) = f_val.as_str() {
            if s.is_empty() || s == "ALL" {
                continue;
            }
        }
        let target_col = bindings.get(f_id).map(String::as_str).unwrap_or(f_id.as_str());
        if !valid_cols.contains(target_col) {
            continue;
        }
        let qc = quote_ident(target_col);

        if let Some(obj) = f_val.as_object() {
            if obj.contains_key("start") || obj.contains_key("end") {
                let start_v = obj.get("start").and_then(Value::as_str).filter(|s| !s.is_empty());
                let end_v = obj.get("end").and_then(Value::as_str).filter(|s| !s.is_empty());
                if let Some(sv) = start_v {
                    push(
                        format!("TRY_CAST({qc} AS DATE) >= TRY_CAST(? AS DATE)"),
                        format!("TRY_CAST({qc} AS DATE) >= TRY_CAST({} AS DATE)", sql_literal(&json!(sv))),
                        vec![json!(sv)],
                        false,
                    );
                }
                if let Some(ev) = end_v {
                    push(
                        format!("TRY_CAST({qc} AS DATE) <= TRY_CAST(? AS DATE)"),
                        format!("TRY_CAST({qc} AS DATE) <= TRY_CAST({} AS DATE)", sql_literal(&json!(ev))),
                        vec![json!(ev)],
                        false,
                    );
                }
                if start_v.is_some() || end_v.is_some() {
                    used_cols.insert(target_col.to_string());
                    applied.insert(f_id.clone(), f_val.clone());
                }
                continue;
            }
        }
        if let Some(arr) = f_val.as_array() {
            let clean: Vec<Value> = arr
                .iter()
                .filter(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.is_empty() && s != "ALL"))
                .cloned()
                .collect();
            if !clean.is_empty() {
                let ph = vec!["?"; clean.len()].join(", ");
                let lits: Vec<String> = clean.iter().map(sql_literal).collect();
                push(
                    format!("{qc} IN ({ph})"),
                    format!("{qc} IN ({})", lits.join(", ")),
                    clean.clone(),
                    true,
                );
                used_cols.insert(target_col.to_string());
                applied.insert(f_id.clone(), Value::Array(clean));
            }
            continue;
        }
        push(
            format!("{qc} = ?"),
            format!("{qc} = {}", sql_literal(f_val)),
            vec![f_val.clone()],
            true,
        );
        used_cols.insert(target_col.to_string());
        applied.insert(f_id.clone(), f_val.clone());
    }

    Ok(WhereResult {
        clauses,
        dim_clauses,
        params,
        used_cols,
        applied,
    })
}

pub fn compile_semantic_query(
    query_spec: &Value,
    view_schema: &[ColumnSchema],
    active_global_filters: Option<&Map<String, Value>>,
    data_date: Option<&str>,
) -> HarnessResult<CompiledQuery> {
    let qobj = query_spec
        .as_object()
        .ok_or_else(|| HarnessError::new("Query spec must be an object"))?;
    let view = qobj
        .get("view")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("Query spec missing 'view'"))?;
    validate_ident(view, "view name")?;

    let valid_cols: HashSet<String> = view_schema.iter().map(|c| c.name.clone()).collect();
    let bindings: HashMap<String, String> = qobj
        .get("filter_bindings")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let ignore_filters: HashSet<String> = qobj
        .get("ignore_filters")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let static_filters: Vec<Value> = qobj
        .get("filters")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let macros = build_date_macros(data_date);
    let empty_map = Map::new();
    let active = resolve_filter_defaults(
        active_global_filters.unwrap_or(&empty_map),
        Some(&macros["data_date"]),
    );

    // Escape hatch: sql_query template
    if let Some(raw_tpl) = qobj
        .get("sql_query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let wr = build_where_clauses(
            &valid_cols,
            &static_filters,
            &active,
            &bindings,
            &ignore_filters,
            true,
        )?;
        let where_expr = if wr.clauses.is_empty() {
            "1=1".to_string()
        } else {
            wr.clauses.join(" AND ")
        };
        let dim_where_expr = if wr.dim_clauses.is_empty() {
            "1=1".to_string()
        } else {
            wr.dim_clauses.join(" AND ")
        };

        let def_start = expand_plain_date_token(
            qobj.get("default_date_start").and_then(Value::as_str),
            Some(&macros["data_date"]),
        )
        .unwrap_or_else(|| macros["data_date_ytd_start"].clone());
        let def_end = expand_plain_date_token(
            qobj.get("default_date_end").and_then(Value::as_str),
            Some(&macros["data_date"]),
        )
        .unwrap_or_else(|| macros["data_date"].clone());
        let date_key = qobj
            .get("date_filter_id")
            .and_then(Value::as_str)
            .unwrap_or("date_range");
        let raw_date = active.get(date_key).or_else(|| active.get("date_range"));
        let (ds_lit, de_lit) = if let Some(rv) = raw_date {
            if let Some(dyn_r) = resolve_dynamic_date_preset(rv, Some(&macros["data_date"]), None) {
                (
                    safe_date_literal(dyn_r.get("start").and_then(Value::as_str), &def_start),
                    safe_date_literal(dyn_r.get("end").and_then(Value::as_str), &def_end),
                )
            } else {
                (
                    safe_date_literal(None, &def_start),
                    safe_date_literal(None, &def_end),
                )
            }
        } else {
            (
                safe_date_literal(None, &def_start),
                safe_date_literal(None, &def_end),
            )
        };

        let mut rendered = raw_tpl
            .trim_end_matches(';')
            .replace("{{filters}}", &where_expr)
            .replace("{{dim_filters}}", &dim_where_expr)
            .replace("{{date_start}}", &ds_lit)
            .replace("{{date_end}}", &de_lit);
        rendered = expand_date_macros(&rendered, Some(&macros["data_date"]));

        let local_defaults = qobj.get("filter_defaults").and_then(Value::as_object);
        rendered = filter_tpl_re()
            .replace_all(&rendered, |caps: &Captures| {
                let fid = &caps[1];
                let val = active
                    .get(fid)
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .or_else(|| local_defaults.and_then(|d| d.get(fid)))
                    .cloned()
                    .unwrap_or_else(|| json!("ALL"));
                if let Some(obj) = val.as_object() {
                    let v = obj
                        .get("end")
                        .or_else(|| obj.get("start"))
                        .cloned()
                        .unwrap_or_else(|| json!(""));
                    sql_literal(&v)
                } else {
                    sql_literal(&val)
                }
            })
            .into_owned();

        validate_readonly_query(&rendered)?;

        let mut ref_cols: BTreeSet<String> = valid_cols.iter().cloned().collect();
        if !wr.used_cols.is_empty() {
            for c in wr.used_cols {
                if valid_cols.contains(&c) {
                    ref_cols.insert(c);
                }
            }
        }
        return Ok(CompiledQuery {
            sql: rendered,
            params: vec![],
            view: view.to_string(),
            referenced_columns: ref_cols.into_iter().collect(),
            applied_filters: wr.applied,
            referenced_views: vec![view.to_ascii_lowercase()],
        });
    }

    let wr = build_where_clauses(
        &valid_cols,
        &static_filters,
        &active,
        &bindings,
        &ignore_filters,
        false,
    )?;

    let dimensions: Vec<String> = qobj
        .get("dimensions")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    let measures: Vec<Value> = qobj
        .get("measures")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let columns: Vec<String> = qobj
        .get("columns")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();

    let mut select_parts = Vec::new();
    let mut group_by_parts = Vec::new();
    let mut valid_sort_fields = HashSet::new();
    let mut used_cols = wr.used_cols;

    if !measures.is_empty() || !dimensions.is_empty() {
        for dim in &dimensions {
            if !valid_cols.contains(dim) {
                return Err(HarnessError::new(format!(
                    "Dimension '{dim}' not found in view '{view}'."
                )));
            }
            let qd = quote_ident(dim);
            select_parts.push(qd.clone());
            group_by_parts.push(qd);
            used_cols.insert(dim.clone());
            valid_sort_fields.insert(dim.clone());
        }
        for m in &measures {
            let (m_sql, m_cols) = compile_measure(m, &valid_cols)?;
            select_parts.push(m_sql);
            used_cols.extend(m_cols);
            if let Some(a) = m.get("alias").and_then(Value::as_str) {
                valid_sort_fields.insert(a.to_string());
            }
        }
    } else {
        let selected: Vec<String> = if !columns.is_empty() {
            columns
        } else {
            view_schema.iter().map(|c| c.name.clone()).collect()
        };
        for col in selected {
            if !valid_cols.contains(&col) {
                return Err(HarnessError::new(format!(
                    "Column '{col}' not found in view '{view}'."
                )));
            }
            select_parts.push(quote_ident(&col));
            used_cols.insert(col.clone());
            valid_sort_fields.insert(col);
        }
    }

    let mut lines = vec![
        format!("SELECT {}", select_parts.join(", ")),
        format!("FROM {}", quote_ident(view)),
    ];
    if !wr.clauses.is_empty() {
        lines.push(format!("WHERE {}", wr.clauses.join(" AND ")));
    }
    if !group_by_parts.is_empty() {
        lines.push(format!("GROUP BY {}", group_by_parts.join(", ")));
    }
    if let Some(sorts) = qobj.get("sort").and_then(Value::as_array) {
        if !sorts.is_empty() {
            let mut order_bits = Vec::new();
            for s in sorts {
                let fld = s.get("field").and_then(Value::as_str).unwrap_or("");
                if !valid_sort_fields.contains(fld) && !valid_cols.contains(fld) {
                    return Err(HarnessError::new(format!(
                        "Sort field '{fld}' is not selected in query."
                    )));
                }
                let dir = if s
                    .get("direction")
                    .and_then(Value::as_str)
                    .is_some_and(|d| d.eq_ignore_ascii_case("desc"))
                {
                    "DESC"
                } else {
                    "ASC"
                };
                order_bits.push(format!("{} {dir}", quote_ident(fld)));
            }
            lines.push(format!("ORDER BY {}", order_bits.join(", ")));
        }
    }
    if let Some(lim) = qobj.get("limit").and_then(Value::as_i64) {
        lines.push(format!("LIMIT {}", lim.clamp(1, 10_000)));
    }

    let ref_cols: BTreeSet<String> = used_cols.intersection(&valid_cols).cloned().collect();
    Ok(CompiledQuery {
        sql: lines.join("\n"),
        params: wr.params,
        view: view.to_string(),
        referenced_columns: ref_cols.into_iter().collect(),
        applied_filters: wr.applied,
        referenced_views: vec![view.to_ascii_lowercase()],
    })
}

pub fn execute_widget_query(
    con: &Connection,
    query_spec: &Value,
    active_global_filters: Option<&Map<String, Value>>,
    data_date: Option<&str>,
) -> HarnessResult<Value> {
    let view = query_spec
        .get("view")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("Query spec missing 'view'"))?;
    let schema = get_relation_schema(con, view)?;
    let compiled = compile_semantic_query(query_spec, &schema, active_global_filters, data_date)?;

    let mut stmt = con
        .prepare(&compiled.sql)
        .map_err(|e| HarnessError::new(format!("Widget SQL 准备失败: {e}")))?;
    let duck_params: Vec<DuckParam> = compiled.params.iter().map(json_to_duck_param).collect();
    let mut cursor = stmt
        .query(params_from_iter(duck_params.iter()))
        .map_err(|e| HarnessError::new(format!("Widget SQL 执行失败: {e}")))?;

    let columns: Vec<String> = cursor
        .as_ref()
        .map(|s| s.column_names())
        .unwrap_or_default();
    let mut rows = Vec::new();
    while let Some(row) = cursor
        .next()
        .map_err(|e| HarnessError::new(format!("读取结果行失败: {e}")))?
    {
        let mut obj = Map::with_capacity(columns.len());
        for (i, col) in columns.iter().enumerate() {
            let v: duckdb::types::Value = row
                .get(i)
                .map_err(|e| HarnessError::new(format!("读取列 '{col}' 失败: {e}")))?;
            obj.insert(col.clone(), duck_value_to_json(v));
        }
        rows.push(Value::Object(obj));
    }

    Ok(json!({
        "view": view,
        "columns": columns,
        "rows": rows,
        "row_count": rows.len(),
        "compiled_sql": compiled.sql,
        "applied_filters": compiled.applied_filters,
        "referenced_columns": compiled.referenced_columns,
        "referenced_views": compiled.referenced_views,
    }))
}
