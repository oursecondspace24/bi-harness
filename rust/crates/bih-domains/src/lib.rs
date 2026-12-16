//! Domain managers for BI Harness: directory sandbox, sources, memory, assets, explore,
//! shared context governance, skills registry/downloads, audit, data docs, and Python sandbox.

pub mod assets;
pub mod audit;
pub mod context;
pub mod doc;
pub mod explore;
pub mod fs;
pub mod memory;
pub mod sandbox;
pub mod skills;
pub mod sources;

pub use assets::{AssetManager, VALID_IMAGE_TAGS};
pub use audit::{discover_relationships, reconcile_metrics};
pub use context::ContextManager;
pub use doc::DataDocManager;
pub use explore::ExploreManager;
pub use fs::{find_host_python, DirectorySandbox};
pub use memory::{search_workspace_memory, ProjectMemoryManager};
pub use sandbox::run_python_sandbox;
pub use skills::{
    change_skill, discard_staged, download_skill_archive, install_staged, inventory,
    issue_skill_link, preview_install, revoke_links, SkillManager,
};
pub use sources::SourceManager;
