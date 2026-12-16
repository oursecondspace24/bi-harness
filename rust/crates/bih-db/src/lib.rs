//! DuckDB analytics engine, SQL AST security guardrails, external adapters, views, and file ingestion.

pub mod conn;
pub mod external;
pub mod guard;
pub mod ingest;
pub mod views;

pub use conn::{
    duck_value_to_json, get_relation_schema, list_relations, load_all_macros, macro_files,
    open_project_db, open_project_db_opts, query_json, quote_ident, validate_ident, ColumnSchema,
    QueryResult, RelationInfo,
};
pub use guard::{validate_readonly_query, validate_safe_expr};
pub use ingest::{ingest_data, ingest_file, profile_table, suggest_table_name, IngestResult};
pub use views::{
    extract_sql_dependencies, list_views, parse_view_contract, refresh_all_views, upsert_view,
    ViewContract,
};
