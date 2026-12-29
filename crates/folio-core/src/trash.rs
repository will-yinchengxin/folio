use crate::{
    FolioError as Error, Result,
    fileio::{self, MAX_BYTES, Publish},
    history, indexer, security,
    storage::{self, inventory},
    workspace::{Changes, WorkspaceConfig, WorkspacePaths},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};
use walkdir::WalkDir;

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub original_root_id: Option<String>,
    pub original_rel_path: Option<String>,
    pub deleted_at_ms: u64,
    pub size: u64,
    pub file_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history: Option<Vec<String>>,
}
pub struct TrashStore(pub PathBuf);
fn remove(path: &Path) -> Result<()> {
    if path.symlink_metadata()?.is_dir() {
        fs::remove_dir_all(path)?
    } else {
        fs::remove_file(path)?
    }
    Ok(())
}

// Cross-device moves publish a verified copy and keep the original in
// reversible staging until the workspace commit succeeds.
fn transfer(src: &Path, dst: &Path, commit: impl FnOnce() -> Result<()>) -> Result<()> {
    let parent = dst.parent().unwrap();
    #[cfg(unix)]
    let cross = {
        use std::os::unix::fs::MetadataExt;
        src.symlink_metadata()?.dev() != parent.metadata()?.dev()
    };
    #[cfg(not(unix))]
    let cross = false;
    if !cross {
        fileio::rename_new(src, dst)?;
        if let Err(err) = commit() {
            fileio::rename_new(dst, src)?;
            return Err(err);
        }
        return Ok(());
    }
    cross_volume(src, dst, commit)
}

type Manifest = std::collections::BTreeMap<PathBuf, Option<[u8; 32]>>;

fn manifest(root: &Path) -> Result<Manifest> {
    use sha2::Digest;
    let mut entries = Manifest::new();
    for entry in WalkDir::new(root).follow_root_links(false) {
        let entry = entry.map_err(|e| Error::io(e.to_string()))?;
        let hash = if entry.file_type().is_dir() {
            None
        } else {
            let mut digest = sha2::Sha256::new();
            io::copy(&mut fileio::regular(entry.path())?, &mut digest)?;
            Some(digest.finalize().into())
        };
        entries.insert(entry.path().strip_prefix(root).unwrap().to_owned(), hash);
    }
    Ok(entries)
}

#[cfg(target_os = "macos")]
fn copy_tree(src: &Path, dst: &Path, _entries: &Manifest) -> Result<()> {
    let status = std::process::Command::new("/usr/bin/ditto")
        .args(["--rsrc", "--extattr", "--acl"])
        .arg(src)
        .arg(dst)
        .status()?;
    if !status.success() {
        return Err(Error::io("ditto 跨卷复制失败"));
    }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn copy_tree(src: &Path, dst: &Path, entries: &Manifest) -> Result<()> {
    let child = |base: &Path, rel: &Path| {
        if rel.as_os_str().is_empty() {
            base.to_owned()
        } else {
            base.join(rel)
        }
    };
    for (rel, hash) in entries {
        let target = child(dst, rel);
        if hash.is_none() {
            fs::create_dir(target)?;
        } else {
            let mut from = fileio::regular(&child(src, rel))?;
            let mut to = fs::File::create_new(&target)?;
            io::copy(&mut from, &mut to)?;
            to.sync_all()?;
        }
    }
    // Apply directory timestamps and restrictive permissions after children.
    for rel in entries.keys().rev() {
        let meta = child(src, rel).symlink_metadata()?;
        let target = child(dst, rel);
        fs::File::open(&target)?.set_modified(meta.modified()?)?;
        fs::set_permissions(target, meta.permissions())?;
    }
    Ok(())
}

fn cross_volume(src: &Path, dst: &Path, commit: impl FnOnce() -> Result<()>) -> Result<()> {
    let staging = tempfile::tempdir_in(src.parent().unwrap())?;
    let original = staging.path().join("original");
    let marker = staging.path().join(".pending");
    fileio::atomic(
        &marker,
        &serde_json::to_vec(&json!({"source":src,"destination":dst}))?,
        Publish::Create,
    )?;
    // Never let a temporary directory destructor remove the only original.
    let stage = staging.keep();
    if let Err(err) = fileio::rename_new(src, &original) {
        fs::remove_dir_all(stage)?;
        return Err(err);
    }
    let result = (|| -> Result<Manifest> {
        let temp = tempfile::tempdir_in(dst.parent().unwrap())?;
        let out = temp.path().join("payload");
        let before = manifest(&original)?;
        copy_tree(&original, &out, &before)?;
        if manifest(&out)? != before || manifest(&original)? != before {
            return Err(Error::conflict("跨卷副本校验失败"));
        }
        fileio::rename_new(&out, dst)?;
        if let Err(err) = commit() {
            // Don't remove a destination modified by another writer.
            if manifest(dst)? == before {
                remove(dst)?;
            }
            return Err(err);
        }
        Ok(before)
    })();
    match result {
        Err(err) => {
            fileio::rename_new(&original, src)?;
            fs::remove_dir_all(stage)?;
            Err(err)
        }
        Ok(before) => {
            // After commit, a late external write must leave a recoverable
            // original and marker, never roll back a committed workspace.
            if !(manifest(&original).is_ok_and(|m| m == before)
                && manifest(dst).is_ok_and(|m| m == before)
                && remove(&original).is_ok()
                && fs::remove_file(marker).is_ok()
                && fs::remove_dir(&stage).is_ok())
            {
                eprintln!("跨卷迁移已提交，待检查暂存目录 {}", stage.display());
            }
            Ok(())
        }
    }
}

impl TrashStore {
    fn dir(&self) -> Result<PathBuf> {
        security::resolve(&self.0, "backups/trash", false)
    }
    fn paths(&self, id: &str) -> Result<(PathBuf, PathBuf)> {
        security::component(id)?;
        if id.ends_with(".meta.json") {
            return Err(Error::invalid("无效的回收站 ID"));
        }
        let dir = self.dir()?;
        Ok((
            security::resolve(&dir, id, false)?,
            security::resolve(&dir, &format!("{id}.meta.json"), false)?,
        ))
    }
    fn metadata(id: &str, p: &Path, meta: &Path) -> Result<(fs::Metadata, Option<TrashItem>)> {
        let info = p.symlink_metadata()?;
        if !info.is_dir() && !info.is_file() {
            return Err(Error::invalid("无效的回收站条目"));
        }
        let kind = if info.is_dir() { "folder" } else { "file" };
        if meta.try_exists()? {
            let item: TrashItem = serde_json::from_slice(&fileio::read(meta, MAX_BYTES)?)?;
            if item.id != id || item.kind != kind {
                return Err(Error::invalid("回收站索引不符"));
            }
            return Ok((info, Some(item)));
        }
        Ok((info, None))
    }
    // Use enumerated payload names and validate sidecars without walking legacy folders.
    pub(crate) fn count(&self) -> Result<usize> {
        let mut count = 0;
        for (id, path) in self.payloads(false)? {
            let name = format!("{id}.meta.json");
            if security::component(&id).is_ok()
                && security::component(&name).is_ok()
                && Self::metadata(&id, &path, &path.with_file_name(name)).is_ok()
            {
                count += 1;
            }
        }
        Ok(count)
    }
    fn item(&self, id: &str) -> Result<TrashItem> {
        let (p, meta) = self.paths(id)?;
        let (info, item) = Self::metadata(id, &p, &meta)?;
        if let Some(item) = item {
            return Ok(item);
        }
        let kind = if info.is_dir() { "folder" } else { "file" };
        let inv = inventory(&p, None)?;
        let suffix = id
            .get(..22)
            .filter(|s| history::stamp(s))
            .and_then(|_| id.get(22..)?.strip_prefix('_'))
            .unwrap_or(id);
        let name = if info.is_dir() {
            suffix.strip_prefix("dir_").unwrap_or(suffix)
        } else {
            suffix
        };
        Ok(TrashItem {
            id: id.into(),
            name: name.into(),
            kind: kind.into(),
            original_root_id: None,
            original_rel_path: None,
            deleted_at_ms: fileio::mtime(&info),
            size: inv.size,
            file_count: inv.files,
            history: None,
        })
    }
    fn payloads(&self, strict: bool) -> Result<Vec<(String, PathBuf)>> {
        let dir = self.dir()?;
        let mut payloads = vec![];
        if dir.try_exists()? {
            for e in fs::read_dir(dir)? {
                let entry = e?;
                let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
                    if strict {
                        return Err(Error::conflict("无法解码回收站条目路径"));
                    }
                    continue;
                };
                if !id.starts_with('.')
                    && !id.ends_with(".meta.json")
                    && !entry.file_type()?.is_symlink()
                {
                    payloads.push((id, entry.path()));
                }
            }
        }
        Ok(payloads)
    }
    pub fn list(&self) -> Result<Vec<TrashItem>> {
        let mut items = vec![];
        for (id, _) in self.payloads(false)? {
            match self.item(&id) {
                Ok(item) => items.push(item),
                Err(e) => eprintln!("跳过无法读取的回收站条目 {id:?}：{e}"),
            }
        }
        items.sort_by_key(|i| std::cmp::Reverse(i.deleted_at_ms));
        Ok(items)
    }
    pub fn trash(
        &self,
        paths: &WorkspacePaths,
        cfg: &WorkspaceConfig,
        root: &str,
        rel: &str,
        version: Option<&str>,
    ) -> Result<(WorkspaceConfig, Value)> {
        let r = cfg.root(root, true)?;
        let doc_id = format!("{root}:{rel}");
        let src = if version.is_some() {
            storage::locate(cfg, &doc_id, true)?.1
        } else {
            security::folder(r, rel, false)?
        };
        let inv = inventory(&src, Some(r))?;
        let name = src.file_name().unwrap().to_string_lossy().into_owned();
        let file = version.is_some();
        let kind = if file { "file" } else { "folder" };
        let ext = if file {
            crate::registry::extension(&name)
        } else {
            String::new()
        };
        let id = format!(
            "{}_{kind}_{}{ext}",
            history::timestamp(),
            &fileio::digest(doc_id.as_bytes())[..12]
        );
        security::ensure_dir(&self.0, "backups/trash")?;
        let (payload, meta) = self.paths(&id)?;
        let store = history::SnapshotStore(self.0.clone());
        let archive = history::archive_root(&id);
        let mut ids = inv.docs;
        if !file {
            let prefix = format!("{doc_id}/");
            ids.extend(cfg.references(&prefix));
            ids.extend(store.under(&prefix)?);
        }
        let mut archive_changes = Changes::new();
        let mut suffixes = vec![];
        for source in &ids {
            if store.has_snapshots(source)? {
                let suffix = &source[doc_id.len()..];
                archive_changes.insert(source.clone(), Some(format!("{archive}:item{suffix}")));
                suffixes.push(suffix.to_owned());
            }
        }
        let item = TrashItem {
            id: id.clone(),
            kind: kind.into(),
            name,
            original_root_id: Some(root.into()),
            original_rel_path: Some(rel.into()),
            deleted_at_ms: chrono::Local::now().timestamp_millis() as u64,
            size: inv.size,
            file_count: inv.files,
            history: Some(suffixes),
        };
        let changes: Changes = ids.iter().map(|id| (id.clone(), None)).collect();
        let mut next = cfg.clone();
        next.remap(&changes);
        if let Some(v) = version {
            let raw = fileio::read(&src, MAX_BYTES)?;
            fileio::check(&raw, v)?;
            fileio::decode(&raw)?;
        }
        transfer(&src, &payload, || {
            if let Some(v) = version {
                fileio::check(&fileio::read(&payload, MAX_BYTES)?, v)?
            }
            let staged = store.stage(&archive_changes)?;
            let raw = serde_json::to_vec(&item)?;
            if raw.len() > MAX_BYTES {
                return Err(Error::invalid("回收站历史索引过大"));
            }
            fileio::atomic(&meta, &raw, Publish::Create)?;
            if let Err(err) = next.persist(paths) {
                fs::remove_file(&meta)?;
                return Err(err);
            }
            staged.commit();
            Ok(())
        })?;
        let result = if file {
            json!({"deletedDocId":doc_id,"trashItem":item})
        } else {
            json!({"deletedFolderPath":rel,"deletedDocIds":ids,"trashItem":item,"removedCount":{"files":inv.files,"folders":inv.folders}})
        };
        Ok((next, result))
    }
    pub fn restore(
        &self,
        cfg: &WorkspaceConfig,
        id: &str,
        target_root: Option<&str>,
        folder: Option<&str>,
    ) -> Result<(String, String, bool)> {
        let item = self.item(id)?;
        let root = target_root
            .or(item.original_root_id.as_deref())
            .unwrap_or("default");
        let r = cfg.root(root, true)?;
        let parent = folder
            .or_else(|| {
                item.original_rel_path
                    .as_deref()?
                    .rsplit_once('/')
                    .map(|t| t.0)
            })
            .unwrap_or("");
        let is_dir = item.kind == "folder";
        let (rel, dst) = storage::destination(r, parent, &item.name, is_dir)?;
        let (src, meta) = self.paths(id)?;
        let targets = storage::inventory_at(&src, Some(&format!("{root}:{rel}")))?;
        let store = history::SnapshotStore(self.0.clone());
        let mut changes = Changes::new();
        let archive = history::archive_root(id);
        if let Some(suffixes) = &item.history {
            for suffix in suffixes {
                if (is_dir && !suffix.starts_with('/')) || (!is_dir && !suffix.is_empty()) {
                    return Err(Error::invalid("回收站历史索引无效"));
                }
                let source = format!("{archive}:item{suffix}");
                if !store.has_snapshots(&source)? {
                    return Err(Error::conflict("回收站快照缺失"));
                }
                changes.insert(source, Some(format!("{root}:{rel}{suffix}")));
            }
            for target in targets.docs {
                if store.has_snapshots(&target)? {
                    return Err(Error::conflict("目标已有历史记录"));
                }
            }
        }
        let archive_dir = store.archive_dir(id)?;
        transfer(&src, &dst, || {
            let staged = store.stage(&changes)?;
            if meta.try_exists()? {
                fs::remove_file(&meta)?
            }
            staged.commit();
            Ok(())
        })?;
        let _ = fs::remove_dir(archive_dir);
        Ok((root.into(), rel, is_dir))
    }
    pub fn delete(&self, id: &str) -> Result<()> {
        let item = self.item(id)?;
        let (payload, meta) = self.paths(id)?;
        let archive = history::SnapshotStore(self.0.clone()).archive_dir(id)?;
        remove(&payload)?;
        if item.history.is_some() && archive.try_exists()? {
            fs::remove_dir_all(archive)?;
        }
        if meta.try_exists()? {
            fs::remove_file(meta)?
        }
        Ok(())
    }
    pub fn item_asset_references(&self, id: &str) -> Result<BTreeSet<String>> {
        let (payload, _) = self.paths(id)?;
        Self::payload_asset_references(&payload)
    }
    fn payload_asset_references(payload: &Path) -> Result<BTreeSet<String>> {
        let mut ids = BTreeSet::new();
        indexer::scan_asset_documents(payload, None, |_, _, asset| {
            ids.insert(asset);
        })?;
        Ok(ids)
    }
    pub fn asset_references(&self) -> Result<BTreeMap<String, usize>> {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        // Even an item with a corrupt sidecar can still own images.
        for (_, path) in self.payloads(true)? {
            for asset_id in Self::payload_asset_references(&path)? {
                *counts.entry(asset_id).or_default() += 1;
            }
        }
        Ok(counts)
    }
    pub fn empty(&self) -> Result<usize> {
        let items = self.list()?;
        for i in &items {
            self.delete(&i.id)?
        }
        Ok(items.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cross_volume_checks_manifest_metadata_and_rollback() {
        let t = tempfile::tempdir().unwrap();
        let base = t.path().canonicalize().unwrap();
        let src = base.join("source");
        let dst = base.join("target");
        fs::create_dir_all(src.join("empty")).unwrap();
        let file = src.join("note.md");
        fs::write(&file, b"alpha").unwrap();
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1234567890);
        fs::File::open(&file)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&src, fs::Permissions::from_mode(0o750)).unwrap();
        }
        #[cfg(target_os = "macos")]
        assert!(
            std::process::Command::new("/usr/bin/xattr")
                .args(["-w", "com.folio.test", "metadata"])
                .arg(&file)
                .status()
                .unwrap()
                .success()
        );
        let pending = || {
            WalkDir::new(&base)
                .into_iter()
                .flatten()
                .any(|e| e.file_name() == ".pending")
        };
        let attempt = cross_volume(&src, &dst, || {
            assert!(pending());
            assert_eq!(fs::read(dst.join("note.md"))?, b"alpha");
            Err(Error::io("commit failed"))
        });
        assert!(attempt.is_err());
        assert!(!pending() && !dst.exists());
        assert_eq!(fs::read(&file).unwrap(), b"alpha");
        let expected = manifest(&src).unwrap();
        cross_volume(&src, &dst, || Ok(())).unwrap();
        assert!(!pending() && !src.exists());
        assert_eq!(
            dst.join("note.md").metadata().unwrap().modified().unwrap(),
            modified
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dst.metadata().unwrap().permissions().mode() & 0o777, 0o750);
        }
        #[cfg(target_os = "macos")]
        assert_eq!(
            std::process::Command::new("/usr/bin/xattr")
                .args(["-p", "com.folio.test"])
                .arg(dst.join("note.md"))
                .output()
                .unwrap()
                .stdout,
            b"metadata\n"
        );
        assert_eq!(manifest(&dst).unwrap(), expected);
        fs::remove_dir(dst.join("empty")).unwrap();
        assert_ne!(manifest(&dst).unwrap(), expected);
        fs::create_dir(dst.join("empty")).unwrap();
        fs::write(dst.join("note.md"), b"bravo").unwrap();
        assert_ne!(manifest(&dst).unwrap(), expected);
    }
}
