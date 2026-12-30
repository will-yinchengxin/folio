pub mod assets;
pub mod bundle;
pub mod error;
pub mod external;
pub mod fileio;
pub mod history;
pub mod indexer;
pub mod metadata;
pub mod registry;
pub mod security;
pub mod service;
pub mod storage;
pub mod trash;
pub mod watcher;
pub mod workspace;

pub use bundle::*;
pub use error::{FolioError, Result};
pub use external::ExternalFileEntry;
pub use service::{Command, FolioService};
pub use storage::{DocumentDto, DocumentSource};
pub use watcher::WorkspaceEvent;
pub use workspace::{WorkspaceConfig, WorkspacePaths};

#[cfg(test)]
mod tests;
