//! Local file ingestion (CSV, TSV, Parquet, JSON/NDJSON, Excel via `calamine`) into DuckDB.

use crate::conn::{get_relation_schema, quote_ident, validate_ident, ColumnSchema};
use bih_core::{HarnessError, HarnessResult};
use calamine::{open_workbook_auto, Data, Reader};
use duckdb::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestResult {
    pub table: String,
    pub rows: usize,
    pub columns: Vec<ColumnSchema>,
}

pub fn suggest_table_name(filename: &str, sheet_or_table: Option<&str>) -> String {
    let raw = match sheet_or_table.filter(|s| !s.trim().is_empty()) {
        Some(s) => s.to_string(),
        None => Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("table")
            .to_string(),
    };
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    let base = if trimmed.is_empty() {
        "tbl".to_string()
    } else if trimmed.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("t_{trimmed}")
    } else {
        trimmed
    };
    base.chars().take(48).collect()
}

pub fn profile_table(con: &Connection, table_name: &str) -> HarnessResult<Value> {
    validate_ident(table_name, "table name")?;
    let qt = quote_ident(table_name);
    let schema = get_relation_schema(con, table_name)?;
    let row_count: i64 = con
        .query_row(&format!("SELECT COUNT(*) FROM {qt}"), [], |r| r.get(0))
        .unwrap_or(0);
    let mut cols_json = Vec::new();
    for col in &schema {
        let qc = quote_ident(&col.name);
        let null_count: i64 = con
            .query_row(
                &format!("SELECT COUNT(*) FROM {qt} WHERE {qc} IS NULL"),
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let distinct_count: i64 = con
            .query_row(&format!("SELECT COUNT(DISTINCT {qc}) FROM {qt}"), [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        let null_rate = if row_count > 0 {
            ((null_count as f64 / row_count as f64) * 10000.0).round() / 100.0
        } else {
            0.0
        };
        cols_json.push(json!({
            "name": col.name,
            "type": col.col_type,
            "nullable": col.nullable,
            "null_count": null_count,
            "null_rate": null_rate,
            "distinct_count": distinct_count,
        }));
    }
    Ok(json!({
        "table": table_name,
        "row_count": row_count,
        "column_count": schema.len(),
        "columns": cols_json,
        "total_sentinel_empty": 0,
        "noise_findings": [],
    }))
}

pub fn ingest_data(
    project: &bih_core::ProjectPaths,
    source: &Path,
    table_name: &str,
    sheet_name: Option<&str>,
) -> HarnessResult<Value> {
    let con = crate::conn::open_project_db(project, false)?;
    let res = ingest_file(&con, source, table_name, sheet_name)?;
    let profile = profile_table(&con, table_name)?;
    Ok(json!({
        "status": "ok",
        "project_id": project.project_id,
        "table": res.table,
        "table_name": res.table,
        "row_count": res.rows,
        "columns": res.columns,
        "profile": profile,
    }))
}

fn sanitize_col_name(raw: &str, idx: usize) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() || trimmed.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("col_{}", idx + 1)
    } else {
        trimmed.to_string()
    }
}

fn ingest_excel(
    con: &Connection,
    path: &Path,
    table_name: &str,
    sheet_name: Option<&str>,
) -> HarnessResult<usize> {
    let mut workbook = open_workbook_auto(path)
        .map_err(|e| HarnessError::new(format!("读取 Excel 文件失败: {e}")))?;
    let target_sheet = match sheet_name {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => workbook
            .sheet_names()
            .first()
            .cloned()
            .ok_or_else(|| HarnessError::new("Excel 文件中没有工作表"))?,
    };
    let range = workbook
        .worksheet_range(&target_sheet)
        .map_err(|e| HarnessError::new(format!("读取工作表 '{target_sheet}' 失败: {e}")))?;

    let mut rows_iter = range.rows();
    let header_row = rows_iter
        .next()
        .ok_or_else(|| HarnessError::new(format!("工作表 '{target_sheet}' 为空")))?;

    let mut col_names = Vec::with_capacity(header_row.len());
    let mut seen = std::collections::HashSet::new();
    for (i, cell) in header_row.iter().enumerate() {
        let base = sanitize_col_name(&cell.to_string(), i);
        let mut name = base.clone();
        let mut n = 2;
        while !seen.insert(name.to_ascii_lowercase()) {
            name = format!("{base}_{n}");
            n += 1;
        }
        col_names.push(name);
    }

    let qtable = quote_ident(table_name);
    let col_defs: Vec<String> = col_names
        .iter()
        .map(|c| format!("{} VARCHAR", quote_ident(c)))
        .collect();
    con.execute(
        &format!("CREATE OR REPLACE TABLE {qtable} ({})", col_defs.join(", ")),
        [],
    )
    .map_err(|e| HarnessError::new(format!("创建目标表失败: {e}")))?;

    let placeholders = vec!["?"; col_names.len()].join(", ");
    let insert_sql = format!("INSERT INTO {qtable} VALUES ({placeholders})");
    let mut stmt = con
        .prepare(&insert_sql)
        .map_err(|e| HarnessError::new(format!("准备插入语句失败: {e}")))?;

    let mut count = 0usize;
    for row in rows_iter {
        if row.iter().all(|c| matches!(c, Data::Empty)) {
            continue;
        }
        let values: Vec<Option<String>> = (0..col_names.len())
            .map(|i| match row.get(i) {
                None | Some(Data::Empty) => None,
                Some(cell) => Some(cell.to_string()),
            })
            .collect();
        stmt.execute(params_from_iter(values.iter()))
            .map_err(|e| HarnessError::new(format!("写入 Excel 行失败: {e}")))?;
        count += 1;
    }
    Ok(count)
}

/// Ingest CSV, TSV, Parquet, JSON/NDJSON, or Excel file into `table_name` in DuckDB.
pub fn ingest_file(
    con: &Connection,
    path: &Path,
    table_name: &str,
    sheet_name: Option<&str>,
) -> HarnessResult<IngestResult> {
    validate_ident(table_name, "table name")?;
    if !path.is_file() {
        return Err(HarnessError::not_found(format!(
            "数据文件不存在: {}",
            path.display()
        )));
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let qtable = quote_ident(table_name);
    let escaped_path = path.to_string_lossy().replace('\'', "''");

    let rows = match ext.as_str() {
        "csv" | "tsv" => {
            con.execute(
                &format!(
                    "CREATE OR REPLACE TABLE {qtable} AS SELECT * FROM read_csv_auto('{escaped_path}')"
                ),
                [],
            )
            .map_err(|e| HarnessError::new(format!("导入 CSV 失败: {e}")))?;
            con.query_row(&format!("SELECT COUNT(*) FROM {qtable}"), [], |r| {
                r.get::<_, usize>(0)
            })
            .map_err(|e| HarnessError::new(e.to_string()))?
        }
        "parquet" => {
            con.execute(
                &format!(
                    "CREATE OR REPLACE TABLE {qtable} AS SELECT * FROM read_parquet('{escaped_path}')"
                ),
                [],
            )
            .map_err(|e| HarnessError::new(format!("导入 Parquet 失败: {e}")))?;
            con.query_row(&format!("SELECT COUNT(*) FROM {qtable}"), [], |r| {
                r.get::<_, usize>(0)
            })
            .map_err(|e| HarnessError::new(e.to_string()))?
        }
        "json" | "jsonl" | "ndjson" => {
            con.execute(
                &format!(
                    "CREATE OR REPLACE TABLE {qtable} AS SELECT * FROM read_json_auto('{escaped_path}')"
                ),
                [],
            )
            .map_err(|e| HarnessError::new(format!("导入 JSON 失败: {e}")))?;
            con.query_row(&format!("SELECT COUNT(*) FROM {qtable}"), [], |r| {
                r.get::<_, usize>(0)
            })
            .map_err(|e| HarnessError::new(e.to_string()))?
        }
        "xlsx" | "xls" | "xlsb" | "ods" => ingest_excel(con, path, table_name, sheet_name)?,
        _ => {
            return Err(HarnessError::new(format!("不支持的数据文件格式: .{ext}")));
        }
    };

    let columns = get_relation_schema(con, table_name)?;
    Ok(IngestResult {
        table: table_name.to_string(),
        rows,
        columns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conn::{list_relations, query_json};
    use std::fs;

    #[test]
    fn ingest_csv_and_query_json_works() {
        let dir = tempfile::tempdir().unwrap();
        let csv_path = dir.path().join("orders.csv");
        fs::write(&csv_path, "order_id,amount,region\n1,120.5,华东\n2,80.0,华北\n").unwrap();

        let con = Connection::open_in_memory().unwrap();
        let res = ingest_file(&con, &csv_path, "orders", None).unwrap();
        assert_eq!(res.rows, 2);
        assert_eq!(res.columns.len(), 3);

        let rels = list_relations(&con).unwrap();
        assert_eq!(rels.len(), 1);
        assert_eq!(rels[0].name, "orders");

        let qr = query_json(
            &con,
            "SELECT region, SUM(amount) AS total FROM orders GROUP BY region ORDER BY total DESC",
            100,
        )
        .unwrap();
        assert_eq!(qr.row_count, 2);
        assert_eq!(qr.rows[0]["region"], "华东");
        assert_eq!(qr.rows[0]["total"], 120.5);
    }
}
