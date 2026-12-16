//! Declarative BI page engine, semantic SQL compiler, BIHX v3 documents, external sources,
//! document-local models, 4-layer catalog, SQLite change log, and standalone HTML export.

pub mod board_assets;
pub mod catalog;
pub mod changes;
pub mod compiler;
pub mod documents;
pub mod export;
pub mod external;
pub mod html_data;
pub mod macros;
pub mod manager;
pub mod models;
pub mod provenance;
pub mod schemas;
pub mod sections;
pub mod tree;

pub use catalog::CatalogManager;
pub use compiler::{compile_semantic_query, execute_widget_query};
pub use documents::{create_draft, document, info, listing, open_file, refresh, save, save_with_datasets, schema};
pub use export::export_page;
pub use manager::{check_manifest, deep_merge_patch, PageManager};
pub use schemas::{get_block_schema, list_all_schemas, validate_widget_spec};
pub use sections::{adapt_section_cards, section_card_id, HERO_CARD_ID, HERO_TEXT_FIELDS};
pub use tree::{restructure, subtree_ids, subtree_revision, subtree_revisions, validate_tree};
