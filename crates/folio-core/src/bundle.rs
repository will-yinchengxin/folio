//! Portable Folio archives. Only the HTTP adapter resolves browser staging IDs.
mod archive;
mod export;
mod import;
mod links;
mod plan;
mod portable;
#[cfg(test)]
mod tests;
mod transaction;
mod zip_budget;

use crate::{
    FolioError as Error, Result, WorkspaceConfig, WorkspacePaths, assets::AssetStore,
    history::SnapshotStore, security,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub(crate) use archive::Bundle;
pub(crate) use export::export;
pub use portable::PortableExport;
pub(crate) use portable::{export_markdown, snapshot};

const FORMAT: &str = "folio-bundle";
const MAX_ARCHIVE: u64 = 512 * 1024 * 1024;
const MAX_EXPANDED: u64 = 4 * 1024 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BundleKind {
    Root,
    Folder,
    File,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BundleFileKind {
    Document,
    RelativeAsset,
    Attachment,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ConflictPolicy {
    #[default]
    Skip,
    Overwrite,
    Rename,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum BundleTargetMode {
    #[default]
    Original,
    ExistingRoot,
    CustomPath,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BundleExportItem {
    pub root_id: String,
    pub rel_path: Option<String>,
    pub kind: BundleKind,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BundleExportRequest {
    pub items: Vec<BundleExportItem>,
    pub output_path: String,
    pub include_attachments: Option<bool>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BundleEntryTargetRequest {
    pub entry_id: String,
    pub mode: BundleTargetMode,
    pub existing_root_id: Option<String>,
    pub sub_path: Option<String>,
    pub custom_path: Option<String>,
    pub root_name: Option<String>,
    pub mount_as_root: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum BundleSource {
    Path { path: String },
    Staged { staged_id: String },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleManifest {
    pub schema_version: u32,
    pub format: String,
    pub created_at: String,
    pub app_version: String,
    pub include_attachments: bool,
    pub entries: Vec<BundleEntry>,
    pub assets: Vec<BundleAsset>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleEntry {
    pub entry_id: String,
    pub kind: BundleKind,
    pub archive_prefix: String,
    pub root: BundleRoot,
    pub rel_path: String,
    pub files: Vec<BundleFile>,
    pub stats: BundleStats,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleRoot {
    pub original_id: String,
    pub name: String,
    pub builtin: bool,
    pub read_only: bool,
    pub portable_path: Option<String>,
    pub original_path: Option<PathBuf>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFile {
    pub rel_path: String,
    pub archive_path: String,
    pub size: u64,
    pub kind: BundleFileKind,
}

#[derive(Debug, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundleStats {
    pub doc_count: usize,
    pub file_count: usize,
    pub total_bytes: u64,
}

impl BundleStats {
    fn count(files: &[BundleFile]) -> Self {
        Self {
            doc_count: files
                .iter()
                .filter(|f| f.kind == BundleFileKind::Document)
                .count(),
            file_count: files.len(),
            total_bytes: files.iter().map(|f| f.size).sum(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleAsset {
    pub asset_id: String,
    pub archive_path: String,
    pub sha256: String,
    pub mime: String,
    pub original_name: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleManifestSummary<'a> {
    #[serde(flatten)]
    pub manifest: &'a BundleManifest,
    pub entry_count: usize,
    pub doc_count: usize,
    pub file_count: usize,
    pub asset_count: usize,
    pub total_bytes: u64,
}

impl BundleManifest {
    pub fn summary(&self) -> BundleManifestSummary<'_> {
        BundleManifestSummary {
            manifest: self,
            entry_count: self.entries.len(),
            doc_count: self.entries.iter().map(|e| e.stats.doc_count).sum(),
            file_count: self.entries.iter().map(|e| e.stats.file_count).sum(),
            asset_count: self.assets.len(),
            total_bytes: self
                .entries
                .iter()
                .map(|e| e.stats.total_bytes)
                .sum::<u64>()
                + self.assets.iter().map(|a| a.size).sum::<u64>(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleExportResult {
    pub output_path: PathBuf,
    pub entry_count: usize,
    pub doc_count: usize,
    pub file_count: usize,
    pub asset_count: usize,
    pub total_bytes: u64,
    pub archive_bytes: u64,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportPlan {
    pub plan_digest: String,
    pub home_dir: PathBuf,
    pub conflict_policy: ConflictPolicy,
    pub missing_directories: Vec<PathBuf>,
    pub has_conflicts: bool,
    pub can_import: bool,
    pub items: Vec<BundleImportItemPlan>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportItemPlan {
    pub entry_id: String,
    pub kind: BundleKind,
    pub source_name: String,
    pub source_root_name: String,
    pub source_builtin: bool,
    pub source_portable_path: Option<String>,
    pub source_original_path: Option<PathBuf>,
    pub source_rel_path: String,
    pub mode: BundleTargetMode,
    pub resolved_target_dir: PathBuf,
    pub resolved_mount_dir: PathBuf,
    pub resolved_root_name: String,
    pub already_mounted_root_id: Option<String>,
    pub will_mount_new_root: bool,
    pub target_exists: bool,
    pub needs_create_dir: bool,
    pub home_mapped: bool,
    #[serde(flatten)]
    pub stats: BundleStats,
    pub conflict_count: usize,
    pub conflict_samples: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportResult {
    pub backup_dir: Option<PathBuf>,
    pub imported_files: usize,
    pub skipped_files: usize,
    pub overwritten_files: usize,
    pub renamed_files: usize,
    pub imported_assets: usize,
    pub reused_assets: usize,
    pub created_dirs: Vec<PathBuf>,
    pub mounted_roots: Vec<BundleMountedRoot>,
    pub first_imported_doc_id: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleMountedRoot {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub newly_mounted: bool,
}

pub(crate) fn home() -> Result<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| Error::invalid("找不到用户主目录"))?;
    Ok(home.canonicalize().unwrap_or(home))
}

fn posix(path: &Path) -> Result<String> {
    Ok(path
        .to_str()
        .ok_or_else(|| Error::invalid("路径不是 UTF-8"))?
        .replace(std::path::MAIN_SEPARATOR, "/"))
}

fn relative(path: &str) -> Result<()> {
    if path.len() > 4096 || path.split('/').any(|part| !security::allowed(part, false)) {
        return Err(Error::invalid(format!("非法相对路径：{path}")));
    }
    Ok(())
}

fn home_suffix(s: &str) -> Option<&str> {
    ["~", "$HOME", "${HOME}"].into_iter().find_map(|prefix| {
        let suffix = s.strip_prefix(prefix)?;
        if suffix.is_empty() {
            Some("")
        } else {
            suffix.strip_prefix('/')
        }
    })
}

// Stream attachment fingerprints and detect replacement during a long read.
fn checksum(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut file = crate::fileio::regular(path)?;
    let before = file.metadata()?;
    let mut hash = Sha256::new();
    let len = std::io::copy(&mut file, &mut hash)?;
    let after = path.symlink_metadata()?;
    if !after.is_file()
        || before.len() != len
        || after.len() != len
        || before.modified()? != after.modified()?
    {
        return Err(Error::stale(None));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev()
            || before.ino() != after.ino()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
        {
            return Err(Error::stale(None));
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn external_tail(tail: &str) -> Result<()> {
    if tail.contains(['\0', '\\']) || tail.split('/').any(|s| matches!(s, "" | "." | "..")) {
        return Err(Error::invalid("外部目录路径含跳转或非法路径段"));
    }
    Ok(())
}

fn expand(value: &str, home: &Path) -> Result<PathBuf> {
    if value.trim().is_empty()
        || value.contains(['\0', '\\'])
        || value.split('/').any(|s| s == "..")
    {
        return Err(Error::invalid("绝对路径无效或含路径跳转"));
    }
    let path = if let Some(tail) = home_suffix(value) {
        if !tail.is_empty() {
            external_tail(tail)?;
        }
        home.join(tail)
    } else {
        PathBuf::from(value)
    };
    security::safe_root(&path)?;
    // Resolve the macOS /var and /tmp aliases but never follow user symlinks.
    for p in path.ancestors() {
        if p.is_symlink()
            && !(cfg!(target_os = "macos") && matches!(p.to_str(), Some("/var" | "/tmp")))
        {
            return Err(Error::invalid(format!("路径含符号链接：{}", p.display())));
        }
    }
    let ancestor = path
        .ancestors()
        .find(|p| p.exists())
        .ok_or_else(|| Error::invalid("找不到上级目录"))?;
    let mut canonical = ancestor.canonicalize()?;
    if ancestor != path {
        canonical.push(
            path.strip_prefix(ancestor)
                .map_err(|_| Error::invalid("路径超出上级目录"))?,
        );
    }
    security::safe_root(&canonical)?;
    Ok(canonical)
}
