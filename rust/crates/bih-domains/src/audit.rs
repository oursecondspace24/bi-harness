//! Blind multi-table relationship discovery & cross-table metric reconciliation via DuckDB.
//! Mirrors `bi_harness.audit.{discover, reconcile}`.

use bih_core::{HarnessError, HarnessResult, ProjectPaths, Workspace};
use bih_db::conn::{
    get_relation_schema, list_relations, open_project_db_opts, query_json, quote_ident,
    validate_ident,
};
use serde_json::{json, Value};

pub fn discover_relationships(
    _workspace: &Workspace,
    project: &ProjectPaths,
    tables: Option<&[String]>,
) -> HarnessResult<Value> {
    let con = open_project_db_opts(project, true, true)?;
    let all_rels = list_relations(&con)?;
    let target_tables: Vec<String> = match tables.filter(|t| !t.is_empty()) {
        Some(list) => list.to_vec(),
        None => all_rels.into_iter().map(|r| r.name).collect(),
    };

    let mut profiles = Vec::new();
    let mut schemas: Vec<(String, Vec<String>)> = Vec::new();
    for t in &target_tables {
        if validate_ident(t, "table").is_err() {
            continue;
        }
        let cols = get_relation_schema(&con, t).unwrap_or_default();
        let rc: i64 = con
            .query_row(&format!("SELECT COUNT(*) FROM {}", quote_ident(t)), [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        schemas.push((t.clone(), cols.iter().map(|c| c.name.clone()).collect()));
        profiles.push(json!({"table": t, "row_count": rc, "columns": cols}));
    }

    let mut relationships = Vec::new();
    for i in 0..schemas.len() {
        for j in (i + 1)..schemas.len() {
            let (t1, c1) = &schemas[i];
            let (t2, c2) = &schemas[j];
            for col in c1 {
                if !c2.iter().any(|x| x.eq_ignore_ascii_case(col)) {
                    continue;
                }
                let c2_match = c2
                    .iter()
                    .find(|x| x.eq_ignore_ascii_case(col))
                    .unwrap();
                let qt1 = quote_ident(t1);
                let qt2 = quote_ident(t2);
                let qc1 = quote_ident(col);
                let qc2 = quote_ident(c2_match);
                let sql = format!(
                    "WITH l AS (SELECT DISTINCT TRIM(CAST({qc1} AS VARCHAR)) AS k FROM {qt1} WHERE {qc1} IS NOT NULL), \
                     r AS (SELECT DISTINCT TRIM(CAST({qc2} AS VARCHAR)) AS k FROM {qt2} WHERE {qc2} IS NOT NULL) \
                     SELECT (SELECT COUNT(*) FROM l) AS l_cnt, \
                            (SELECT COUNT(*) FROM r) AS r_cnt, \
                            (SELECT COUNT(*) FROM l INNER JOIN r ON l.k = r.k) AS overlap"
                );
                if let Ok((l_cnt, r_cnt, overlap)) = con.query_row(&sql, [], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                }) {
                    if overlap > 0 {
                        let denom = l_cnt.max(r_cnt).max(1) as f64;
                        let jaccard = (overlap as f64 / denom * 10000.0).round() / 10000.0;
                        relationships.push(json!({
                            "left_table": t1,
                            "left_column": col,
                            "right_table": t2,
                            "right_column": c2_match,
                            "left_distinct": l_cnt,
                            "right_distinct": r_cnt,
                            "overlap_keys": overlap,
                            "overlap_ratio": jaccard,
                        }));
                    }
                }
            }
        }
    }

    Ok(json!({
        "status": "ok",
        "project_id": project.project_id,
        "tables": profiles,
        "relationships": relationships,
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn reconcile_metrics(
    _workspace: &Workspace,
    project: &ProjectPaths,
    left_relation: &str,
    right_relation: &str,
    key: &str,
    metric: &str,
    right_key: Option<&str>,
    right_metric: Option<&str>,
    dims: Option<&[String]>,
    ignore_zero_diff: bool,
) -> HarnessResult<Value> {
    validate_ident(left_relation, "left_relation")?;
    validate_ident(right_relation, "right_relation")?;
    let rkey_raw = right_key.unwrap_or(key);
    let rmet = right_metric.unwrap_or(metric);
    validate_ident(metric, "metric")?;
    validate_ident(rmet, "right_metric")?;

    let lkeys: Vec<&str> = key
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let rkeys: Vec<&str> = rkey_raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if lkeys.is_empty() || lkeys.len() != rkeys.len() {
        return Err(HarnessError::new("左右关联键数量必须一致且不能为空"));
    }
    for k in lkeys.iter().chain(rkeys.iter()) {
        validate_ident(k, "key column")?;
    }

    let con = open_project_db_opts(project, true, true)?;
    let ql = quote_ident(left_relation);
    let qr = quote_ident(right_relation);
    let qm_l = quote_ident(metric);
    let qm_r = quote_ident(rmet);

    let lkey_expr = lkeys
        .iter()
        .map(|k| format!("COALESCE(TRIM(CAST({} AS VARCHAR)), '__NULL__')", quote_ident(k)))
        .collect::<Vec<_>>()
        .join(" || '|' || ");
    let rkey_expr = rkeys
        .iter()
        .map(|k| format!("COALESCE(TRIM(CAST({} AS VARCHAR)), '__NULL__')", quote_ident(k)))
        .collect::<Vec<_>>()
        .join(" || '|' || ");

    let summary_sql = format!(
        "WITH l AS (SELECT ({lkey_expr}) AS _k, SUM(CAST({qm_l} AS DOUBLE)) AS v FROM {ql} GROUP BY 1), \
         r AS (SELECT ({rkey_expr}) AS _k, SUM(CAST({qm_r} AS DOUBLE)) AS v FROM {qr} GROUP BY 1), \
         j AS (SELECT COALESCE(l._k, r._k) AS k, COALESCE(l.v, 0.0) AS lv, COALESCE(r.v, 0.0) AS rv, \
                      (l._k IS NOT NULL) AS in_l, (r._k IS NOT NULL) AS in_r \
               FROM l FULL OUTER JOIN r ON l._k = r._k) \
         SELECT COALESCE(SUM(lv), 0.0), COALESCE(SUM(rv), 0.0), COALESCE(SUM(rv - lv), 0.0), \
                COUNT(*), \
                SUM(CASE WHEN in_l AND NOT in_r THEN 1 ELSE 0 END), \
                SUM(CASE WHEN NOT in_l AND in_r THEN 1 ELSE 0 END), \
                SUM(CASE WHEN in_l AND in_r AND ABS(rv - lv) > 1e-6 THEN 1 ELSE 0 END) \
         FROM j"
    );

    let (left_total, right_total, diff, total_keys, left_only, right_only, value_mismatch): (
        f64,
        f64,
        f64,
        i64,
        i64,
        i64,
        i64,
    ) = con
        .query_row(&summary_sql, [], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })
        .map_err(|e| HarnessError::new(format!("对账汇总执行失败: {e}")))?;

    let diff_pct = if left_total.abs() > 1e-9 {
        ((diff / left_total.abs()) * 10000.0).round() / 100.0
    } else {
        0.0
    };

    let sample_filter = if ignore_zero_diff {
        "WHERE ABS(COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) > 1e-6"
    } else {
        "WHERE ABS(COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) > 1e-6 OR l._k IS NULL OR r._k IS NULL"
    };
    let sample_sql = format!(
        "WITH l AS (SELECT ({lkey_expr}) AS _k, SUM(CAST({qm_l} AS DOUBLE)) AS v FROM {ql} GROUP BY 1), \
         r AS (SELECT ({rkey_expr}) AS _k, SUM(CAST({qm_r} AS DOUBLE)) AS v FROM {qr} GROUP BY 1) \
         SELECT COALESCE(l._k, r._k) AS key, COALESCE(l.v, 0.0) AS left_val, COALESCE(r.v, 0.0) AS right_val, \
                (COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) AS diff, \
                CASE WHEN l._k IS NULL THEN 'right_only' WHEN r._k IS NULL THEN 'left_only' ELSE 'value_diff' END AS cause \
         FROM l FULL OUTER JOIN r ON l._k = r._k \
         {sample_filter} \
         ORDER BY ABS(COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) DESC LIMIT 25"
    );
    let sample_res = query_json(&con, &sample_sql, 25)?;

    let mut dim_slices = Vec::new();
    if let Some(dim_list) = dims {
        for dim in dim_list {
            if validate_ident(dim, "dim").is_err() {
                continue;
            }
            let qd = quote_ident(dim);
            let slice_sql = format!(
                "WITH l AS (SELECT COALESCE(CAST({qd} AS VARCHAR), '(NULL)') AS d, SUM(CAST({qm_l} AS DOUBLE)) AS v FROM {ql} GROUP BY 1), \
                 r AS (SELECT COALESCE(CAST({qd} AS VARCHAR), '(NULL)') AS d, SUM(CAST({qm_r} AS DOUBLE)) AS v FROM {qr} GROUP BY 1) \
                 SELECT COALESCE(l.d, r.d) AS slice, COALESCE(l.v, 0.0) AS left_val, COALESCE(r.v, 0.0) AS right_val, \
                        (COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) AS diff \
                 FROM l FULL OUTER JOIN r ON l.d = r.d \
                 ORDER BY ABS(COALESCE(r.v, 0.0) - COALESCE(l.v, 0.0)) DESC LIMIT 15"
            );
            if let Ok(sr) = query_json(&con, &slice_sql, 15) {
                dim_slices.push(json!({"dimension": dim, "rows": sr.rows}));
            }
        }
    }

    Ok(json!({
        "status": "ok",
        "left_relation": left_relation,
        "right_relation": right_relation,
        "key": key,
        "right_key": rkey_raw,
        "metric": metric,
        "right_metric": rmet,
        "left_total": (left_total * 10000.0).round() / 10000.0,
        "right_total": (right_total * 10000.0).round() / 10000.0,
        "diff": (diff * 10000.0).round() / 10000.0,
        "diff_pct": diff_pct,
        "total_keys": total_keys,
        "left_only_keys": left_only,
        "right_only_keys": right_only,
        "value_mismatch_keys": value_mismatch,
        "sample_diffs": sample_res.rows,
        "slices": dim_slices,
    }))
}
