use super::*;
use crate::{
    fileio,
    history::{self, Migration},
};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{self, Write},
};
use tempfile::{NamedTempFile, TempDir};

pub(super) enum Kind {
    Document(String),
    Loose,
    Internal,
}

struct Change {
    path: PathBuf,
    next: Option<PathBuf>,
    old: Option<PathBuf>,
    kind: Kind,
}

fn parent(path: &Path) -> Result<&Path> {
    path.parent()
        .ok_or_else(|| Error::invalid("缺少目标父目录"))
}

fn ensure_parent(path: &Path) -> Result<()> {
    if !security::online(parent(path)?) || path.is_symlink() {
        return Err(Error::conflict("目标路径已变化"));
    }
    Ok(())
}

// Match Publish::Compare for streaming payloads. Do all potentially slow writes
// and syncs on the target volume before reading the target's final version.
fn prepare(path: &Path, source: &Path, replace: bool) -> Result<NamedTempFile> {
    ensure_parent(path)?;
    let mut tmp = NamedTempFile::new_in(parent(path)?)?;
    io::copy(&mut fileio::regular(source)?, &mut tmp)?;
    if replace {
        tmp.as_file()
            .set_permissions(fileio::regular(path)?.metadata()?.permissions())?;
    }
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

fn verify_version(path: &Path, expected: &Path) -> Result<()> {
    let wanted = checksum(expected)?;
    if checksum(path).map_err(|_| Error::stale(None))? != wanted {
        return Err(Error::conflict("覆盖目标已变化，请重新检查并确认"));
    }
    Ok(())
}

fn publish_ready(path: &Path, tmp: NamedTempFile, expected: Option<&Path>) -> Result<()> {
    ensure_parent(path)?;
    if let Some(previous) = expected {
        verify_version(path, previous)?;
        ensure_parent(path)?;
        tmp.persist(path).map_err(|e| e.error)?;
    } else {
        tmp.persist_noclobber(path).map_err(|e| e.error)?;
    }
    Ok(())
}

fn publish(path: &Path, source: Option<&Path>, expected: Option<&Path>) -> Result<()> {
    if let Some(source) = source {
        let tmp = prepare(path, source, expected.is_some())?;
        publish_ready(path, tmp, expected)
    } else {
        ensure_parent(path)?;
        verify_version(
            path,
            expected.ok_or_else(|| Error::invalid("缺少删除前版本"))?,
        )?;
        Ok(fs::remove_file(path)?)
    }
}

impl Change {
    fn apply(&self) -> Result<()> {
        if let (Kind::Document(_), Some(old), Some(next)) = (&self.kind, &self.old, &self.next) {
            let original = fileio::read(old, fileio::MAX_BYTES)?;
            let new = fileio::read(next, fileio::MAX_BYTES)?;
            return fileio::atomic(&self.path, &new, fileio::Publish::Compare(&original));
        }
        publish(&self.path, self.next.as_deref(), self.old.as_deref())
    }

    fn undo(&self) -> Result<()> {
        publish(&self.path, self.old.as_deref(), self.next.as_deref())
    }
}

pub(super) struct Batch {
    stage: TempDir,
    changes: Vec<Change>,
    dirs: BTreeSet<PathBuf>,
}

impl Batch {
    pub fn new(missing: &[PathBuf]) -> Result<Self> {
        Ok(Self {
            stage: tempfile::tempdir()?,
            changes: vec![],
            dirs: missing.iter().cloned().collect(),
        })
    }

    fn staged_path(&self, suffix: &str) -> Result<PathBuf> {
        Ok(self
            .stage
            .path()
            .canonicalize()?
            .join(format!("{}-{suffix}", self.changes.len())))
    }

    pub fn add(
        &mut self,
        path: &Path,
        kind: Kind,
        expected: Option<&str>,
        write: impl FnOnce(&mut File) -> Result<()>,
    ) -> Result<()> {
        let next = self.staged_path("next")?;
        write(&mut File::create_new(&next)?)?;
        self.record(path, kind, expected, Some(next))
    }

    fn record(
        &mut self,
        path: &Path,
        kind: Kind,
        expected: Option<&str>,
        next: Option<PathBuf>,
    ) -> Result<()> {
        let old = if let Some(expected) = expected {
            let old = self.staged_path("old")?;
            let mut file = File::create_new(&old)?;
            io::copy(&mut fileio::regular(path)?, &mut file)?;
            file.sync_all()?;
            if checksum(&old)? != expected {
                return Err(Error::conflict("覆盖目标已变化，请重新检查并确认"));
            }
            Some(old)
        } else {
            None
        };
        self.changes.push(Change {
            path: path.into(),
            next,
            old,
            kind,
        });
        Ok(())
    }

    pub fn asset(&mut self, path: PathBuf, bytes: Option<&[u8]>) -> Result<()> {
        let version = path.try_exists()?.then(|| checksum(&path)).transpose()?;
        if let Some(bytes) = bytes {
            for dir in parent(&path)?.ancestors() {
                if dir.try_exists()? {
                    break;
                }
                self.dirs.insert(dir.into());
            }
            self.add(&path, Kind::Internal, version.as_deref(), |file| {
                Ok(file.write_all(bytes)?)
            })
        } else {
            self.record(&path, Kind::Internal, version.as_deref(), None)
        }
    }

    fn backup(
        &self,
        paths: &WorkspacePaths,
        history: &SnapshotStore,
        journal: &mut Journal,
    ) -> Result<()> {
        let mut entries = vec![];
        for change in &self.changes {
            let Some(old) = &change.old else { continue };
            match &change.kind {
                Kind::Internal => continue,
                Kind::Document(id) => {
                    let raw = fileio::read(old, fileio::MAX_BYTES)?;
                    let docs = paths.backups.join("docs");
                    if id != crate::workspace::LEGACY && !docs.try_exists()? {
                        journal.mkdir(&docs)?;
                    }
                    let snapshot = history.backup(id, &raw)?;
                    snapshot.verify_backup(&raw)?;
                    journal.snapshots.push(snapshot);
                }
                Kind::Loose => {
                    if journal.backup.is_none() {
                        let dir = security::resolve(&paths.backups, "bundle-import", false)?;
                        if !dir.try_exists()? {
                            journal.mkdir(&dir)?;
                        }
                        if !security::online(&dir) {
                            return Err(Error::invalid("备份目录不可用"));
                        }
                        journal.backup = Some(
                            tempfile::Builder::new()
                                .prefix(&format!("{}-", history::timestamp()))
                                .tempdir_in(dir)?,
                        );
                    }
                    let dir = journal
                        .backup
                        .as_ref()
                        .ok_or_else(|| Error::io("备份目录不可用"))?;
                    let rel = format!("{}.bin", entries.len());
                    let dest = dir.path().join(&rel);
                    publish(&dest, Some(old), None)?;
                    let sha = checksum(&dest)?;
                    if sha != checksum(old)? {
                        return Err(Error::io("备份校验失败"));
                    }
                    entries.push(serde_json::json!({"originalPath":change.path,"backupPath":rel,"sha256":sha}));
                }
            }
        }
        if let Some(dir) = &journal.backup {
            let manifest = serde_json::to_vec_pretty(&serde_json::json!({"files":entries}))?;
            let path = dir.path().join("manifest.json");
            fileio::atomic(&path, &manifest, fileio::Publish::Create)?;
            if checksum(&path)? != fileio::digest(&manifest) {
                return Err(Error::io("备份清单校验失败"));
            }
        }
        Ok(())
    }

    // The private stage also covers tracked documents and internal sidecars.
    // Keep a path map alongside their bytes in case a rollback itself fails.
    fn recovery_manifest(&self) -> Result<()> {
        let root = self.stage.path().canonicalize()?;
        let entries = self.changes.iter().map(|change| {
            serde_json::json!({
                "originalPath": change.path,
                "backupPath": change.old.as_deref().and_then(Path::file_name).and_then(|s| s.to_str()),
                "incomingPath": change.next.as_deref().and_then(Path::file_name).and_then(|s| s.to_str())
            })
        }).collect::<Vec<_>>();
        let bytes = serde_json::to_vec(&serde_json::json!({"files":entries}))?;
        fileio::atomic(&root.join("manifest.json"), &bytes, fileio::Publish::Create)
    }

    pub fn commit(
        self,
        paths: &WorkspacePaths,
        history: &SnapshotStore,
        config: Option<&WorkspaceConfig>,
    ) -> Result<Option<PathBuf>> {
        self.recovery_manifest()?;
        let mut journal = Journal::default();
        let result = (|| {
            self.backup(paths, history, &mut journal)?;
            for dir in &self.dirs {
                journal.mkdir(dir)?;
            }
            if let Some(cfg) = config {
                for root in cfg.roots.iter().filter(|r| self.dirs.contains(&r.path)) {
                    if security::mount(&root.path)? != root.path {
                        return Err(Error::conflict("挂载路径已变化"));
                    }
                }
            }
            for change in &self.changes {
                change.apply()?;
                journal.applied += 1;
            }
            if let Some(cfg) = config {
                persist(cfg, paths)?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                for snapshot in journal.snapshots {
                    snapshot.commit();
                }
                Ok(journal.backup.map(TempDir::keep))
            }
            Err(e) => {
                if let Err(undo) = journal.rollback(&self.changes) {
                    let recovery = self.stage.keep();
                    return Err(Error {
                        details: serde_json::json!({"recoveryDir":recovery,"backupDir":undo.details["backupDir"]}),
                        ..Error::io(format!(
                            "{e}；回滚未完成：{undo}，保留恢复文件于 {}",
                            recovery.display()
                        ))
                    });
                }
                Err(e)
            }
        }
    }
}

// WorkspaceConfig publishes workspace.json last. If that compare-and-swap fails,
// restore the previous sidecar that persist may already have replaced.
fn persist(cfg: &WorkspaceConfig, paths: &WorkspacePaths) -> Result<()> {
    let backup = security::resolve(&paths.data, "workspace.json.bak", false)?;
    let before = backup
        .try_exists()?
        .then(|| fileio::read(&backup, fileio::MAX_BYTES))
        .transpose()?;
    if let Err(e) = cfg.persist(paths) {
        match before {
            Some(raw) if fileio::read(&backup, fileio::MAX_BYTES).ok().as_ref() != Some(&raw) => {
                fileio::atomic(&backup, &raw, fileio::Publish::Replace)?
            }
            None if backup.try_exists()? => {
                ensure_parent(&backup)?;
                fs::remove_file(backup)?;
            }
            _ => {}
        }
        return Err(e);
    }
    Ok(())
}

#[derive(Default)]
struct Journal {
    applied: usize,
    created: Vec<PathBuf>,
    snapshots: Vec<Migration>,
    backup: Option<TempDir>,
}
impl Journal {
    fn mkdir(&mut self, path: &Path) -> Result<()> {
        ensure_parent(path)?;
        fs::create_dir(path)?;
        self.created.push(path.into());
        Ok(())
    }
    fn rollback(mut self, changes: &[Change]) -> Result<()> {
        let mut errors = vec![];
        for change in changes[..self.applied].iter().rev() {
            if let Err(e) = change.undo() {
                errors.push(format!("{}：{e}", change.path.display()));
            }
        }
        self.snapshots.clear();
        // Defer deleting the durable backups and their parent until all undo
        // operations, including cleanup of new target directories, have succeeded.
        let backup_parent = self
            .backup
            .as_ref()
            .and_then(|d| d.path().parent())
            .map(Path::to_owned);
        for dir in self.created.iter().rev() {
            if Some(dir) == backup_parent.as_ref() {
                continue;
            }
            if let Err(e) = ensure_parent(dir).and_then(|_| Ok(fs::remove_dir(dir)?)) {
                errors.push(format!("{}：{e}", dir.display()));
            }
        }
        if !errors.is_empty() {
            let backup = self.backup.map(TempDir::keep);
            return Err(Error {
                details: serde_json::json!({"backupDir":backup}),
                ..Error::io(errors.join("、"))
            });
        }
        if let Some(dir) = self.backup {
            dir.close()?;
        }
        if let Some(dir) = backup_parent
            && self.created.contains(&dir)
        {
            ensure_parent(&dir)?;
            fs::remove_dir(dir)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn workspace(t: &TempDir) -> (WorkspacePaths, SnapshotStore) {
        let paths = WorkspacePaths::resolve(Some(t.path()), None).unwrap();
        WorkspaceConfig::load(&paths).unwrap();
        let history = SnapshotStore(paths.base.clone());
        (paths, history)
    }

    #[test]
    fn final_compare_checks_after_sync_and_preserves_external_bytes() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().canonicalize().unwrap();
        let src = root.join("new");
        let original = root.join("original");
        let target = root.join("file.pdf");
        fs::write(&src, b"incoming").unwrap();
        fs::write(&original, b"original").unwrap();
        fs::write(&target, b"original").unwrap();
        let tmp = prepare(&target, &src, true).unwrap();
        fs::write(&target, b"external").unwrap();
        let err = publish_ready(&target, tmp, Some(&original)).unwrap_err();
        assert_eq!(err.status(), 409);
        assert_eq!(fs::read(target).unwrap(), b"external");
    }

    #[test]
    fn stale_versions_during_staging_or_commit_never_clobber_changes() {
        let t = tempfile::tempdir().unwrap();
        let (paths, history) = workspace(&t);
        for (name, kind) in [
            ("doc.md", Kind::Document("default:doc.md".into())),
            ("file.pdf", Kind::Loose),
        ] {
            let target = paths.notes.join(name);
            let earlier = paths.notes.join("added.txt");
            fs::write(&target, b"original").unwrap();
            let version = checksum(&target).unwrap();
            fs::write(&target, b"external").unwrap();
            let mut stale = Batch::new(&[]).unwrap();
            let e = stale
                .add(&target, Kind::Loose, Some(&version), |f| {
                    Ok(f.write_all(b"new")?)
                })
                .unwrap_err();
            assert_eq!(e.status(), 409);
            assert_eq!(fs::read(&target).unwrap(), b"external");
            fs::write(&target, b"original").unwrap();
            let mut batch = Batch::new(&[]).unwrap();
            batch
                .add(&earlier, Kind::Loose, None, |f| Ok(f.write_all(b"added")?))
                .unwrap();
            batch
                .add(&target, kind, Some(&version), |f| {
                    Ok(f.write_all(b"incoming")?)
                })
                .unwrap();
            fs::write(&target, b"external").unwrap();
            let e = batch.commit(&paths, &history, None).unwrap_err();
            assert_eq!(e.status(), 409, "{e:?}");
            assert!(!earlier.exists());
            assert_eq!(fs::read(&target).unwrap(), b"external");
            assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
        }
    }

    #[test]
    fn interrupted_rollback_keeps_mapped_backups() {
        let t = tempfile::tempdir().unwrap();
        let (paths, history) = workspace(&t);
        let target = paths.notes.join("file.pdf");
        fs::write(&target, b"original").unwrap();
        let mut batch = Batch::new(&[]).unwrap();
        batch
            .add(
                &target,
                Kind::Loose,
                Some(&checksum(&target).unwrap()),
                |f| Ok(f.write_all(b"incoming")?),
            )
            .unwrap();
        batch.recovery_manifest().unwrap();
        let mut journal = Journal::default();
        batch.backup(&paths, &history, &mut journal).unwrap();
        batch.changes[0].apply().unwrap();
        journal.applied = 1;
        fs::write(&target, b"external").unwrap();
        let e = journal.rollback(&batch.changes).unwrap_err();
        assert_eq!(fs::read(&target).unwrap(), b"external");
        for dir in [
            Path::new(e.details["backupDir"].as_str().unwrap()),
            batch.stage.path(),
        ] {
            let manifest: Value =
                serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
            let entry = &manifest["files"][0];
            assert_eq!(entry["originalPath"], target.to_str().unwrap());
            assert_eq!(
                fs::read(dir.join(entry["backupPath"].as_str().unwrap())).unwrap(),
                b"original"
            );
        }
    }
}
