//! SQL AST security guardrails via `sqlparser` (DuckDB dialect), mirroring `bi_harness.query.compiler`.

use bih_core::{HarnessError, HarnessResult};
use sqlparser::ast::{Expr, Function, Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::DuckDbDialect;
use sqlparser::parser::Parser;
use std::ops::ControlFlow;

const FORBIDDEN_FUNC_PREFIXES: &[&str] = &[
    "read_",
    "parquet_",
    "sniff_",
    "http_",
    "iceberg_",
    "delta_",
    "sqlite_",
    "postgres_",
    "mysql_",
    "duckdb_",
    "pragma_",
];

const FORBIDDEN_FUNCS: &[&str] = &[
    "glob",
    "getenv",
    "st_read",
    "current_setting",
    "set_config",
    "copy",
    "attach",
    "detach",
    "query",
    "query_table",
];

fn is_forbidden_function(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let short = lower.rsplit('.').next().unwrap_or(&lower);
    FORBIDDEN_FUNCS.contains(&short)
        || FORBIDDEN_FUNC_PREFIXES
            .iter()
            .any(|pfx| short.starts_with(pfx))
}

struct ExprGuard {
    allow_subquery: bool,
    query_depth: usize,
    violation: Option<String>,
}

impl Visitor for ExprGuard {
    type Break = ();

    fn pre_visit_query(&mut self, _query: &sqlparser::ast::Query) -> ControlFlow<Self::Break> {
        self.query_depth += 1;
        if !self.allow_subquery && self.query_depth > 1 {
            self.violation = Some("表达式不允许包含子查询".into());
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<Self::Break> {
        match expr {
            Expr::Subquery(_) | Expr::Exists { .. } if !self.allow_subquery => {
                self.violation = Some("表达式不允许包含子查询".into());
                return ControlFlow::Break(());
            }
            Expr::Function(Function { name, .. }) => {
                let fname = name.to_string();
                if is_forbidden_function(&fname) {
                    self.violation = Some(format!("禁止调用受限函数 '{fname}'"));
                    return ControlFlow::Break(());
                }
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<Self::Break> {
        if let TableFactor::Table { name, args, .. } = factor {
            let tname = name.to_string();
            if args.is_some() && is_forbidden_function(&tname) {
                self.violation = Some(format!("禁止调用受限表函数 '{tname}'"));
                return ControlFlow::Break(());
            }
            // Reject file-path table literals such as SELECT * FROM '/etc/passwd'
            let trimmed = tname.trim();
            if (trimmed.starts_with('\'') && trimmed.ends_with('\''))
                || trimmed.contains('/')
                || trimmed.contains('\\')
            {
                self.violation = Some(format!("禁止在只读 SQL 中直接访问文件路径 '{tname}'"));
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }
}

/// Validate a single scalar/aggregate SQL expression (no subqueries, DML/DDL, or file/network I/O functions).
pub fn validate_safe_expr(expr_sql: &str, label: &str) -> HarnessResult<()> {
    let wrapped = format!("SELECT ({expr_sql})");
    let dialect = DuckDbDialect {};
    let stmts = Parser::parse_sql(&dialect, &wrapped)
        .map_err(|e| HarnessError::new(format!("Invalid SQL {label} '{expr_sql}': {e}")))?;
    if stmts.len() != 1 {
        return Err(HarnessError::new(format!(
            "SQL {label} '{expr_sql}' must be a single expression."
        )));
    }
    let mut visitor = ExprGuard {
        allow_subquery: false,
        query_depth: 0,
        violation: None,
    };
    let _ = stmts[0].visit(&mut visitor);
    if let Some(msg) = visitor.violation {
        return Err(HarnessError::new(format!("SQL {label}: {msg}")));
    }
    Ok(())
}

/// Validate that a SQL string is a single read-only SELECT / WITH query without file/system functions.
pub fn validate_readonly_query(sql: &str) -> HarnessResult<()> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(HarnessError::new("SQL 不能为空"));
    }
    let dialect = DuckDbDialect {};
    let stmts = Parser::parse_sql(&dialect, trimmed)
        .map_err(|e| HarnessError::new(format!("SQL 语法错误: {e}")))?;
    if stmts.len() != 1 {
        return Err(HarnessError::new("只读查询仅允许单条 SQL 语句"));
    }
    match &stmts[0] {
        Statement::Query(_) => {}
        other => {
            return Err(HarnessError::sandbox_violation(format!(
                "只读查询拒绝非 SELECT 语句: {other:?}"
            )));
        }
    }
    let mut visitor = ExprGuard {
        allow_subquery: true,
        query_depth: 0,
        violation: None,
    };
    let _ = stmts[0].visit(&mut visitor);
    if let Some(msg) = visitor.violation {
        return Err(HarnessError::sandbox_violation(msg));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_expr_allows_aggregates_and_blocks_subqueries_and_io() {
        assert!(validate_safe_expr("SUM(net_cents) / 100.0", "measure").is_ok());
        assert!(validate_safe_expr("COUNT(DISTINCT company_key)", "measure").is_ok());
        assert!(validate_safe_expr("(SELECT 1)", "measure").is_err());
        assert!(validate_safe_expr("read_csv_auto('/etc/passwd')", "measure").is_err());
        assert!(validate_safe_expr("getenv('OPENAI_API_KEY')", "measure").is_err());
    }

    #[test]
    fn readonly_query_allows_cte_and_blocks_dml_and_file_reads() {
        assert!(
            validate_readonly_query("WITH t AS (SELECT 1 AS a) SELECT a FROM t WHERE a > 0").is_ok()
        );
        assert!(validate_readonly_query("DROP TABLE users").is_err());
        assert!(validate_readonly_query("SELECT 1; DELETE FROM users").is_err());
        assert!(validate_readonly_query("SELECT * FROM read_parquet('/tmp/a.parquet')").is_err());
        assert!(validate_readonly_query("SELECT * FROM '/etc/passwd'").is_err());
        assert!(validate_readonly_query("SELECT current_setting('access_mode')").is_err());
    }
}
