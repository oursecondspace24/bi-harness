//! DuckDB connection lifecycle, identifier validation, and JSON-safe result serialization.

use bih_core::{HarnessError, HarnessResult, ProjectPaths};
use duckdb::{types::Value as DuckValue, AccessMode, Config, Connection};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value as JsonValue};
use std::fs;
use std::sync::OnceLock;

fn ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_]*$").unwrap())
}

pub fn validate_ident<'a>(name: &'a str, kind: &str) -> HarnessResult<&'a str> {
    if !ident_re().is_match(name) {
        return Err(HarnessError::new(format!(
            "Invalid {kind} '{name}'. Must start with letter/underscore and contain only [a-zA-Z0-9_]."
        )));
    }
    Ok(name)
}

pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Open workspace/snapshot DuckDB safely, disabling external file access on read-only & BIHX document queries.
pub fn open_project_db(project: &ProjectPaths, read_only: bool) -> HarnessResult<Connection> {
    open_project_db_opts(project, read_only, false)
}

pub fn open_project_db_opts(
    project: &ProjectPaths,
    read_only: bool,
    attach_scratch: bool,
) -> HarnessResult<Connection> {
    let path = project.duckdb_path();
    if !project.document_id.is_empty() && !read_only {
        return Err(HarnessError::new(
            "看板快照不能直接写入，请使用文档导入或视图接口",
        ));
    }

    if read_only && !path.exists() {
        if !project.document_id.is_empty() {
            return Err(HarnessError::new("看板缓存不存在，请重新打开已保存的文件"));
        }
        let cfg = Config::default()
            .enable_external_access(false)
            .map_err(|e| HarnessError::new(format!("DuckDB 配置失败: {e}")))?;
        return Connection::open_in_memory_with_flags(cfg)
            .map_err(|e| HarnessError::new(format!("打开内存 DuckDB 失败: {e}")));
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mut cfg = Config::default();
    if read_only {
        cfg = cfg
            .access_mode(AccessMode::ReadOnly)
            .map_err(|e| HarnessError::new(format!("DuckDB 只读配置失败: {e}")))?;
    }
    if !project.document_id.is_empty() || (read_only && !attach_scratch) {
        cfg = cfg
            .enable_external_access(false)
            .map_err(|e| HarnessError::new(format!("DuckDB 安全配置失败: {e}")))?;
    }

    let con = Connection::open_with_flags(&path, cfg)
        .map_err(|e| HarnessError::new(format!("打开 DuckDB 失败 ({}): {e}", path.display())))?;

    if attach_scratch && project.document_id.is_empty() {
        let scratch = project.scratch_duckdb_path();
        if scratch.is_file() {
            let escaped = scratch.to_string_lossy().replace('\'', "''");
            let _ = con.execute(
                &format!("ATTACH '{escaped}' AS scratch (READ_ONLY)"),
                [],
            );
        }
        if read_only {
            let _ = con.execute("SET enable_external_access = false", []);
        }
    }

    Ok(con)
}

pub fn macro_files(project: &ProjectPaths) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    let global_macros = bih_core::get_effective_global_shared_dir().join("macros.sql");
    if global_macros.is_file() {
        files.push(global_macros);
    }
    let ws_macros = project.workspace_root.join("shared").join("macros.sql");
    if ws_macros.is_file() && !files.contains(&ws_macros) {
        files.push(ws_macros);
    }
    let st = bih_core::StateManager::new(project.clone()).load_state();
    if let Some(enabled) = st.get("enabled_skills").and_then(JsonValue::as_array) {
        for s in enabled.iter().filter_map(JsonValue::as_str) {
            for base in [
                project.local_skills_dir(),
                project.workspace_root.join("skills"),
            ] {
                let candidate = base.join(s).join("macros.sql");
                if candidate.is_file() && !files.contains(&candidate) {
                    files.push(candidate);
                }
            }
        }
    }
    files
}

pub fn load_all_macros(con: &Connection, project: &ProjectPaths) -> Vec<String> {
    let mut loaded = Vec::new();
    for path in macro_files(project) {
        if let Ok(sql) = fs::read_to_string(&path) {
            if !sql.trim().is_empty() && con.execute_batch(&sql).is_ok() {
                loaded.push(path.to_string_lossy().to_string());
            }
        }
    }
    loaded
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelationInfo {
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ColumnSchema {
    pub name: String,
    #[serde(rename = "type")]
    pub col_type: String,
    pub nullable: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Map<String, JsonValue>>,
    pub row_count: usize,
}

pub fn list_relations(con: &Connection) -> HarnessResult<Vec<RelationInfo>> {
    let mut stmt = con
        .prepare(
            "SELECT table_name, table_type \
             FROM information_schema.tables \
             WHERE table_schema = 'main' \
             ORDER BY table_type, table_name",
        )
        .map_err(|e| HarnessError::new(format!("读取关系列表失败: {e}")))?;

    let iter = stmt
        .query_map([], |row| {
            let name: String = row.get(0)?;
            let table_type: String = row.get(1)?;
            let kind = if table_type.to_uppercase().contains("VIEW") {
                "view".to_string()
            } else {
                "table".to_string()
            };
            Ok(RelationInfo { name, kind })
        })
        .map_err(|e| HarnessError::new(format!("查询关系列表失败: {e}")))?;

    let mut out = Vec::new();
    for item in iter {
        out.push(item.map_err(|e| HarnessError::new(e.to_string()))?);
    }
    Ok(out)
}

pub fn get_relation_schema(con: &Connection, name: &str) -> HarnessResult<Vec<ColumnSchema>> {
    validate_ident(name, "table/view name")?;
    let sql = format!("DESCRIBE {}", quote_ident(name));
    let mut stmt = con
        .prepare(&sql)
        .map_err(|e| HarnessError::new(format!("读取表结构失败 '{name}': {e}")))?;

    let iter = stmt
        .query_map([], |row| {
            let col_name: String = row.get(0)?;
            let col_type: String = row.get(1)?;
            let nullable: String = row.get(2)?;
            Ok(ColumnSchema {
                name: col_name,
                col_type,
                nullable,
            })
        })
        .map_err(|e| HarnessError::new(format!("执行 DESCRIBE 失败 '{name}': {e}")))?;

    let mut cols = Vec::new();
    for item in iter {
        cols.push(item.map_err(|e| HarnessError::new(e.to_string()))?);
    }
    Ok(cols)
}

pub fn duck_value_to_json(val: DuckValue) -> JsonValue {
    match val {
        DuckValue::Null => JsonValue::Null,
        DuckValue::Boolean(b) => JsonValue::Bool(b),
        DuckValue::TinyInt(n) => JsonValue::from(n),
        DuckValue::SmallInt(n) => JsonValue::from(n),
        DuckValue::Int(n) => JsonValue::from(n),
        DuckValue::BigInt(n) => JsonValue::from(n),
        DuckValue::HugeInt(n) => {
            if let Ok(i) = i64::try_from(n) {
                JsonValue::from(i)
            } else {
                JsonValue::String(n.to_string())
            }
        }
        DuckValue::UTinyInt(n) => JsonValue::from(n),
        DuckValue::USmallInt(n) => JsonValue::from(n),
        DuckValue::UInt(n) => JsonValue::from(n),
        DuckValue::UBigInt(n) => JsonValue::from(n),
        DuckValue::Float(f) => Number::from_f64(f as f64)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        DuckValue::Double(f) => Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        DuckValue::Decimal(d) => {
            let s = d.to_string();
            s.parse::<f64>()
                .ok()
                .and_then(Number::from_f64)
                .map(JsonValue::Number)
                .unwrap_or(JsonValue::String(s))
        }
        DuckValue::Text(s) => JsonValue::String(s),
        DuckValue::Blob(bytes) => JsonValue::String(format!("<blob {} bytes>", bytes.len())),
        DuckValue::Date32(days) => {
            chrono::NaiveDate::from_num_days_from_ce_opt(days + 719_163)
                .map(|d| JsonValue::String(d.format("%Y-%m-%d").to_string()))
                .unwrap_or_else(|| JsonValue::from(days))
        }
        DuckValue::Timestamp(_, micros) => {
            chrono::DateTime::from_timestamp_micros(micros)
                .map(|dt| JsonValue::String(dt.to_rfc3339()))
                .unwrap_or_else(|| JsonValue::from(micros))
        }
        DuckValue::List(items) | DuckValue::Array(items) => {
            JsonValue::Array(items.into_iter().map(duck_value_to_json).collect())
        }
        DuckValue::Struct(fields) => {
            let mut map = Map::new();
            for (k, v) in fields.iter() {
                map.insert(k.clone(), duck_value_to_json(v.clone()));
            }
            JsonValue::Object(map)
        }
        other => JsonValue::String(format!("{other:?}")),
    }
}

/// Execute a validated read-only SQL query and return JSON-safe column names & rows (capped at `max_rows`).
pub fn query_json(con: &Connection, sql: &str, max_rows: usize) -> HarnessResult<QueryResult> {
    let mut stmt = con
        .prepare(sql)
        .map_err(|e| HarnessError::new(format!("SQL 准备失败: {e}")))?;

    let mut rows_cursor = stmt
        .query([])
        .map_err(|e| HarnessError::new(format!("SQL 执行失败: {e}")))?;

    let columns: Vec<String> = rows_cursor
        .as_ref()
        .map(|s| s.column_names())
        .unwrap_or_default();

    let mut rows = Vec::new();
    while let Some(row) = rows_cursor
        .next()
        .map_err(|e| HarnessError::new(format!("读取结果行失败: {e}")))?
    {
        if rows.len() >= max_rows {
            break;
        }
        let mut obj = Map::with_capacity(columns.len());
        for (idx, col) in columns.iter().enumerate() {
            let v: DuckValue = row
                .get(idx)
                .map_err(|e| HarnessError::new(format!("读取列 '{col}' 失败: {e}")))?;
            obj.insert(col.clone(), duck_value_to_json(v));
        }
        rows.push(obj);
    }

    let row_count = rows.len();
    Ok(QueryResult {
        columns,
        rows,
        row_count,
    })
}
