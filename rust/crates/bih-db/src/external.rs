//! Read-only adapters for user-selected external files (DuckDB, SQLite, Excel, CSV/TSV/JSON/Parquet).
//! Mirrors `bi_harness.data.external`.

use crate::conn::{open_project_db, quote_ident, validate_ident};
use crate::ingest::{profile_table, suggest_table_name};
use bih_core::{HarnessError, HarnessResult, ProjectPaths};
use calamine::{open_workbook_auto, Reader};
use duckdb::{AccessMode, Config, Connection as DuckConnection};
use rusqlite::{types::ValueRef as SqliteValueRef, Connection as SqliteConnection, OpenFlags};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

pub const SQLITE_EXTS: &[&str] = &[".sqlite", ".sqlite3", ".db"];
pub const DATABASE_EXTS: &[&str] = &[".sqlite", ".sqlite3", ".db", ".duckdb"];
pub const SOURCE_FILE_EXTS: &[&str] = &[
    ".csv", ".tsv", ".xlsx", ".xls", ".xlsm", ".xlsb", ".ods", ".parquet", ".json", ".jsonl",
    ".ndjson",
];

pub fn ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default()
}

pub fn is_sqlite_ext(ext: &str) -> bool {
    SQLITE_EXTS.contains(&ext)
}

pub fn is_database_ext(ext: &str) -> bool {
    DATABASE_EXTS.contains(&ext)
}

pub fn is_supported_ext(ext: &str) -> bool {
    DATABASE_EXTS.contains(&ext) || SOURCE_FILE_EXTS.contains(&ext)
}

pub fn check_file(path: &Path) -> HarnessResult<&Path> {
    if !path.is_file() {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        return Err(HarnessError::new(format!(
            "找不到源文件 {name}，请重新连接"
        )));
    }
    let ext = ext_lower(path);
    if !is_supported_ext(&ext) {
        return Err(HarnessError::new(
            "请选择 DuckDB、SQLite、Excel、CSV、TSV、JSON、JSONL 或 Parquet 文件",
        ));
    }
    Ok(path)
}

fn open_sqlite_ro(path: &Path) -> HarnessResult<SqliteConnection> {
    let con = SqliteConnection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| HarnessError::new(format!("打开 SQLite 失败: {e}")))?;
    let _ = con.execute_batch("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
    Ok(con)
}

fn open_duckdb_ro(path: &Path) -> HarnessResult<DuckConnection> {
    let cfg = Config::default()
        .access_mode(AccessMode::ReadOnly)
        .map_err(|e| HarnessError::new(e.to_string()))?
        .enable_external_access(false)
        .map_err(|e| HarnessError::new(e.to_string()))?;
    DuckConnection::open_with_flags(path, cfg)
        .map_err(|e| HarnessError::new(format!("打开 DuckDB 失败: {e}")))
}

pub fn inspect_external_file(path: &Path) -> HarnessResult<Value> {
    check_file(path)?;
    let ext = ext_lower(path);
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("source");
    let mut tables: Vec<Value> = Vec::new();

    if is_sqlite_ext(&ext) {
        let db = open_sqlite_ro(path)?;
        let mut stmt = db
            .prepare(
                "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') \
                 AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
            )
            .map_err(|e| HarnessError::new(format!("读取 SQLite 元数据失败: {e}")))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| HarnessError::new(e.to_string()))?;
        for r in rows {
            let (name, kind) = r.map_err(|e| HarnessError::new(e.to_string()))?;
            tables.push(json!({"source_table": name, "kind": kind}));
        }
    } else if ext == ".duckdb" {
        let db = open_duckdb_ro(path)?;
        let mut stmt = db
            .prepare(
                "SELECT table_schema, table_name, table_type FROM information_schema.tables \
                 WHERE table_catalog = current_database() ORDER BY 1, 2",
            )
            .map_err(|e| HarnessError::new(format!("读取 DuckDB 元数据失败: {e}")))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| HarnessError::new(e.to_string()))?;
        for r in rows {
            let (schema, name, kind) = r.map_err(|e| HarnessError::new(e.to_string()))?;
            tables.push(json!({
                "source_schema": schema,
                "source_table": name,
                "kind": if kind.eq_ignore_ascii_case("VIEW") { "view" } else { "table" }
            }));
        }
    } else if matches!(ext.as_str(), ".xlsx" | ".xlsm" | ".xls" | ".xlsb" | ".ods") {
        let wb = open_workbook_auto(path)
            .map_err(|e| HarnessError::new(format!("读取 Excel 失败: {e}")))?;
        for s in wb.sheet_names() {
            tables.push(json!({"sheet_name": s, "kind": "sheet"}));
        }
    } else {
        tables.push(json!({"kind": "file"}));
    }

    for item in &mut tables {
        let sub = item
            .get("source_table")
            .or_else(|| item.get("sheet_name"))
            .and_then(Value::as_str);
        let suggested = suggest_table_name(fname, sub);
        if let Some(obj) = item.as_object_mut() {
            obj.insert("table_name".into(), json!(suggested));
        }
    }

    if tables.is_empty() {
        return Err(HarnessError::new("没有可用的数据表或工作表"));
    }

    let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(json!({
        "filename": fname,
        "size_bytes": size_bytes,
        "tables": tables,
    }))
}

fn sqlite_type_to_duck(declared: &str) -> &'static str {
    let up = declared.to_ascii_uppercase();
    if up.contains("INT") {
        "BIGINT"
    } else if ["FLOAT", "REAL", "DOUBLE", "NUMERIC", "DECIMAL"]
        .iter()
        .any(|k| up.contains(k))
    {
        "DOUBLE"
    } else if up.contains("BLOB") {
        "BLOB"
    } else {
        "VARCHAR"
    }
}

fn copy_sqlite_table(
    path: &Path,
    source_table: &str,
    db: &DuckConnection,
    target_table: &str,
) -> HarnessResult<()> {
    let src = open_sqlite_ro(path)?;
    let mut info_stmt = src
        .prepare("SELECT name, type FROM pragma_table_xinfo(?1) WHERE hidden != 1")
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let fields: Vec<(String, String)> = info_stmt
        .query_map([source_table], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
            ))
        })
        .map_err(|e| HarnessError::new(e.to_string()))?
        .collect::<Result<_, _>>()
        .map_err(|e| HarnessError::new(e.to_string()))?;
    if fields.is_empty() {
        return Err(HarnessError::new(format!(
            "SQLite 表或视图不存在：{source_table}"
        )));
    }
    let col_defs: Vec<String> = fields
        .iter()
        .map(|(n, t)| format!("{} {}", quote_ident(n), sqlite_type_to_duck(t)))
        .collect();
    let qt = quote_ident(target_table);
    db.execute(
        &format!("CREATE OR REPLACE TABLE {qt} ({})", col_defs.join(", ")),
        [],
    )
    .map_err(|e| HarnessError::new(e.to_string()))?;

    let placeholders = vec!["?"; fields.len()].join(", ");
    let mut ins = db
        .prepare(&format!("INSERT INTO {qt} VALUES ({placeholders})"))
        .map_err(|e| HarnessError::new(e.to_string()))?;

    let mut q = src
        .prepare(&format!("SELECT * FROM {}", quote_ident(source_table)))
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let mut rows = q.query([]).map_err(|e| HarnessError::new(e.to_string()))?;
    while let Some(row) = rows.next().map_err(|e| HarnessError::new(e.to_string()))? {
        let mut vals: Vec<duckdb::types::Value> = Vec::with_capacity(fields.len());
        for i in 0..fields.len() {
            let v = match row
                .get_ref(i)
                .map_err(|e| HarnessError::new(e.to_string()))?
            {
                SqliteValueRef::Null => duckdb::types::Value::Null,
                SqliteValueRef::Integer(n) => duckdb::types::Value::BigInt(n),
                SqliteValueRef::Real(f) => duckdb::types::Value::Double(f),
                SqliteValueRef::Text(b) => {
                    duckdb::types::Value::Text(String::from_utf8_lossy(b).into_owned())
                }
                SqliteValueRef::Blob(b) => duckdb::types::Value::Blob(b.to_vec()),
            };
            vals.push(v);
        }
        ins.execute(duckdb::params_from_iter(vals.iter()))
            .map_err(|e| HarnessError::new(e.to_string()))?;
    }
    Ok(())
}

pub fn import_database(
    stage: &ProjectPaths,
    target_table: &str,
    path: &Path,
    source_table: Option<&str>,
    source_schema: Option<&str>,
) -> HarnessResult<Value> {
    check_file(path)?;
    validate_ident(target_table, "target table")?;
    let tbl = source_table
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HarnessError::new("请选择数据库中的表或视图（source_table）"))?;
    let db = open_project_db(stage, false)?;
    let ext = ext_lower(path);
    if is_sqlite_ext(&ext) {
        copy_sqlite_table(path, tbl, &db, target_table)?;
    } else {
        let schema = source_schema.unwrap_or("main");
        let src_ref = format!("{}.{}", quote_ident(schema), quote_ident(tbl));
        let escaped = path.to_string_lossy().replace('\'', "''");
        db.execute(&format!("ATTACH '{escaped}' AS incoming (READ_ONLY)"), [])
            .map_err(|e| HarnessError::new(format!("挂载外部 DuckDB 失败: {e}")))?;
        let _ = db.execute("SET enable_external_access = false", []);
        db.execute(
            &format!(
                "CREATE OR REPLACE TABLE {} AS SELECT * FROM incoming.{src_ref}",
                quote_ident(target_table)
            ),
            [],
        )
        .map_err(|e| HarnessError::new(format!("导入外部 DuckDB 表失败: {e}")))?;
    }
    profile_table(&db, target_table)
}

pub fn copy_original(path: &Path, target: &Path) -> HarnessResult<()> {
    check_file(path)?;
    let ext = ext_lower(path);
    if is_sqlite_ext(&ext) {
        let src = open_sqlite_ro(path)?;
        let _ = fs::remove_file(target);
        src.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])
            .map_err(|e| HarnessError::new(format!("SQLite 备份失败: {e}")))?;
    } else if ext == ".duckdb" {
        let _ = open_duckdb_ro(path)?;
        let wal = Path::new(&format!("{}.wal", path.to_string_lossy())).to_path_buf();
        if wal.is_file() && fs::metadata(&wal).map(|m| m.len()).unwrap_or(0) > 0 {
            return Err(HarnessError::new(
                "DuckDB 存在尚未写回的事务，请先在原应用保存、关闭后重试",
            ));
        }
        fs::copy(path, target)?;
    } else {
        fs::copy(path, target)?;
    }
    Ok(())
}

/// Read only the selected SQLite sample. Avoid scanning unrelated tables on each click.
pub fn inspect_sqlite(path: &Path, table: Option<&str>) -> HarnessResult<Value> {
    let db = open_sqlite_ro(path)?;
    let error = |e: rusqlite::Error| HarnessError::new(e.to_string());
    let mut stmt = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' ORDER BY name").map_err(error)?;
    let mut relations = Vec::new();
    let tables = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(error)?;
    for entry in tables {
        let (name, kind) = entry.map_err(error)?;
        let quoted = quote_ident(&name);
        if let Some(requested) = table {
            if name != requested {
                continue;
            }
            let mut q = db
                .prepare(&format!("SELECT * FROM {quoted} LIMIT 100"))
                .map_err(error)?;
            let count = q.column_count();
            let rows = q
                .query_map([], |row| {
                    (0..count)
                        .map(|i| {
                            Ok(match row.get_ref(i)? {
                                SqliteValueRef::Null => Value::Null,
                                SqliteValueRef::Integer(n) => json!(n),
                                SqliteValueRef::Real(n) => json!(n),
                                SqliteValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                                SqliteValueRef::Blob(b) => json!(format!("[BLOB · {} B]", b.len())),
                            })
                        })
                        .collect::<rusqlite::Result<Vec<Value>>>()
                })
                .map_err(error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(error)?;
            return Ok(json!({"columns": q.column_names(), "rows":rows}));
        }
        let count: Option<i64> = db
            .query_row(&format!("SELECT COUNT(*) FROM {quoted}"), [], |r| r.get(0))
            .ok();
        let mut info = db
            .prepare("SELECT name, type FROM pragma_table_xinfo(?1) WHERE hidden != 1")
            .map_err(error)?;
        let columns = info
            .query_map([&name], |r| {
                Ok(json!({"name": r.get::<_, String>(0)?, "type": r.get::<_,String>(1)?}))
            })
            .map_err(error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap_or_default();
        relations.push(json!({"name":name,"kind":kind,"columns":columns,"row_count":count}));
    }
    if let Some(t) = table {
        return Err(HarnessError::not_found(format!("找不到表或视图：{t}")));
    }
    Ok(json!({"size":path.metadata()?.len(),"relations":relations}))
}
