use crate::{
    FolioError as Error, Result, assets,
    external::{is_external_doc_id, require_workspace_doc},
    fileio::{self, MAX_BYTES, Publish},
    security,
    workspace::{Changes, LEGACY},
};
use chrono::Local;
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

pub fn timestamp() -> String {
    Local::now().format("%Y%m%d_%H%M%S_%6f").to_string()
}
pub fn stamp(s: &str) -> bool {
    s.len() == 22
        && s.bytes().enumerate().all(|(i, c)| {
            if i == 8 || i == 15 {
                c == b'_'
            } else {
                c.is_ascii_digit()
            }
        })
}
pub fn diff(old: &str, new: &str, from: &str, to: &str) -> Value {
    preview_diff(old, new, from, to, true)
}
pub(crate) fn preview_diff(
    old: &str,
    new: &str,
    from: &str,
    to: &str,
    include_unified: bool,
) -> Value {
    let diff = TextDiff::from_lines(old, new);
    let mut unified = diff.unified_diff();
    unified.context_radius(3).header(from, to);
    let (mut added, mut removed) = (0, 0);
    let mut hunks = vec![];
    for h in unified.iter_hunks() {
        let mut lines = vec![];
        for c in h.iter_changes() {
            let kind = match c.tag() {
                ChangeTag::Equal => "context",
                ChangeTag::Delete => {
                    removed += 1;
                    "del"
                }
                ChangeTag::Insert => {
                    added += 1;
                    "add"
                }
            };
            lines.push(json!({"type":kind,"oldLine":c.old_index().map(|i|i+1),"newLine":c.new_index().map(|i|i+1),"text":c.value().trim_end_matches('\n')}));
        }
        hunks.push(json!({"header":h.header().to_string(),"lines":lines}));
    }
    let mut result = json!({"hasChanges":old!=new,"added":added,"removed":removed});
    result["hunks"] = Value::Array(hunks);
    if include_unified {
        result["raw"] = Value::String(unified.to_string());
    }
    result
}

pub struct SnapshotStore(pub PathBuf);

fn filename(id: &str, key: &str) -> String {
    if id == LEGACY {
        format!("kiwear_{key}.txt")
    } else {
        format!("{key}.bak")
    }
}
// Archived identities are outside the mount namespace. A suffix is relative
// to the deleted file or folder and never becomes a filesystem component.
pub(crate) fn archive_root(item: &str) -> String {
    format!("trash_{}", fileio::digest(item.as_bytes()))
}
fn bucket(id: &str) -> String {
    if let Some((root, _)) = id.split_once(':')
        && root.starts_with("trash_")
    {
        return format!(
            "backups/trash-history/{root}/{}",
            &fileio::digest(id.as_bytes())[..16]
        );
    }
    if id == LEGACY {
        "backups".into()
    } else {
        format!("backups/docs/{}", &fileio::digest(id.as_bytes())[..16])
    }
}

// Ordinary migrations stage hard links. Trash detaches active snapshots
// reversibly so that a reused document ID can never inherit stale links.
#[derive(Default)]
pub struct Migration {
    created: Vec<PathBuf>,
    moved: Vec<(PathBuf, PathBuf)>,
    dirs: Vec<PathBuf>,
    obsolete: Vec<PathBuf>,
    old_dirs: Vec<PathBuf>,
}
impl Migration {
    pub(crate) fn verify_backup(&self, raw: &[u8]) -> Result<()> {
        let snapshot = self
            .created
            .last()
            .ok_or_else(|| Error::io("缺少历史快照"))?;
        if fileio::read(snapshot, MAX_BYTES)? != raw {
            return Err(Error::io("历史快照校验失败"));
        }
        Ok(())
    }
    pub fn commit(mut self) {
        self.created.clear();
        self.moved.clear();
        self.dirs.clear();
        for p in &self.obsolete {
            let _ = fs::remove_file(p);
        }
        for p in &self.old_dirs {
            let _ = fs::remove_dir(p);
        }
    }
}
impl Drop for Migration {
    fn drop(&mut self) {
        for (source, target) in self.moved.iter().rev() {
            if let Err(e) = fileio::rename_new(target, source) {
                eprintln!("快照回滚失败，已保留 {} 供恢复：{e}", target.display());
            }
        }
        for p in self.created.iter().rev() {
            let _ = fs::remove_file(p);
        }
        for p in self.dirs.iter().rev() {
            let _ = fs::remove_dir(p);
        }
    }
}

impl SnapshotStore {
    // Scan the snapshot files themselves: deleted and unmounted documents may
    // have no live docId, and older buckets don't always contain meta.json.
    pub fn asset_references(&self) -> Result<BTreeSet<String>> {
        let base = security::resolve(&self.0, "backups", false)?;
        let mut ids = BTreeSet::new();
        for (root, depth) in [("", 1), ("docs", 2), ("trash-history", 3)] {
            let dir = if root.is_empty() {
                base.clone()
            } else {
                security::resolve(&base, root, false)?
            };
            if !dir.try_exists()? {
                continue;
            }
            for entry in walkdir::WalkDir::new(dir)
                .follow_root_links(false)
                .min_depth(depth)
                .max_depth(depth)
            {
                let entry = entry.map_err(|e| Error::io(e.to_string()))?;
                let Some(name) = entry.file_name().to_str() else {
                    continue;
                };
                let key = if root.is_empty() {
                    name.strip_prefix("kiwear_")
                        .and_then(|n| n.strip_suffix(".txt"))
                } else {
                    name.strip_suffix(".bak")
                };
                if key.is_some_and(|k| k == "original" || stamp(k)) {
                    let raw = fileio::read(entry.path(), MAX_BYTES)?;
                    ids.extend(assets::extract_asset_ids(&fileio::decode(&raw)?));
                }
            }
        }
        Ok(ids)
    }

    pub fn directory(&self, id: &str) -> Result<PathBuf> {
        require_workspace_doc(id)?;
        security::resolve(&self.0, &bucket(id), false)
    }
    fn entries(&self, id: &str) -> Result<Vec<(String, PathBuf)>> {
        let dir = self.directory(id)?;
        if !dir.try_exists()? {
            return Ok(vec![]);
        }
        let meta = dir.join("meta.json");
        if id != LEGACY && (meta.is_symlink() || meta.try_exists()?) {
            let v: Value = serde_json::from_slice(&fileio::read(&meta, MAX_BYTES)?)?;
            if v["docId"] != id || v["relPath"] != id.split_once(':').map_or("", |x| x.1) {
                return Err(Error::conflict("历史目录属于其他文档"));
            }
        }
        let mut entries = vec![];
        for e in fs::read_dir(dir)? {
            let e = e?;
            let path = e.path();
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let key = if id == LEGACY {
                stem.strip_prefix("kiwear_").unwrap_or("")
            } else {
                stem
            };
            if (key == "original" || stamp(key))
                && e.file_name().to_str() == Some(&filename(id, key))
            {
                if !e.file_type()?.is_file() {
                    return Err(Error::invalid("快照不是普通文件"));
                }
                entries.push((key.to_owned(), path));
            }
        }
        entries.sort_by(|a, b| (a.0 == "original", &b.0).cmp(&(b.0 == "original", &a.0)));
        Ok(entries)
    }
    fn prepare(&self, id: &str, source: Option<&str>, tx: &mut Migration) -> Result<PathBuf> {
        let target = self.directory(id)?;
        if !target.try_exists()? {
            security::ensure_dir(&self.0, &bucket(id))?;
            tx.dirs.push(target.clone());
        }
        if id != LEGACY {
            let meta = security::resolve(&target, "meta.json", false)?;
            if !meta.try_exists()? {
                let mut info = json!({});
                if let Some(old) = source.filter(|old| *old != LEGACY) {
                    let previous = self.directory(old)?.join("meta.json");
                    if previous.try_exists()? {
                        info = serde_json::from_slice(&fileio::read(&previous, MAX_BYTES)?)?;
                        if info["docId"] != old {
                            return Err(Error::conflict("历史索引已变化"));
                        }
                    }
                }
                info["docId"] = json!(id);
                info["relPath"] = json!(
                    id.split_once(':')
                        .ok_or_else(|| Error::invalid("文档 ID 错误"))?
                        .1
                );
                let raw = serde_json::to_vec(&info)?;
                if raw.len() > MAX_BYTES {
                    return Err(Error::invalid("历史索引过大"));
                }
                fileio::atomic(&meta, &raw, Publish::Create)?;
                tx.created.push(meta);
            }
        }
        Ok(target)
    }
    pub fn backup(&self, id: &str, raw: &[u8]) -> Result<Migration> {
        let mut tx = Migration::default();
        let entries = self.entries(id)?;
        let dir = self.prepare(id, None, &mut tx)?;
        for key in ["original".to_owned(), timestamp()] {
            if key == "original" && entries.iter().any(|(k, _)| k == &key) {
                continue;
            }
            let p = dir.join(filename(id, &key));
            fileio::atomic(&p, raw, Publish::Create)?;
            tx.created.push(p);
        }
        tx.obsolete.extend(
            entries
                .into_iter()
                .filter(|(k, _)| k != "original")
                .skip(49)
                .map(|(_, p)| p),
        );
        Ok(tx)
    }
    pub fn list(&self, id: &str) -> Result<Vec<Value>> {
        self.entries(id)?.into_iter().map(|(key,p)|{
            let m=p.symlink_metadata()?;
            let name=filename(id,&key);
            Ok(json!({"snapshotId":name,"name":name,"original":key=="original","size":m.len(),"mtimeMs":fileio::mtime(&m)}))
        }).collect()
    }
    pub fn read(&self, id: &str, snapshot: &str) -> Result<Vec<u8>> {
        let (_, p) = self
            .entries(id)?
            .into_iter()
            .find(|(k, _)| filename(id, k) == snapshot)
            .ok_or_else(|| Error::invalid("快照不存在"))?;
        let raw = fileio::read(&p, MAX_BYTES)?;
        fileio::validated_text(&raw)?;
        Ok(raw)
    }
    pub fn under(&self, prefix: &str) -> Result<Vec<String>> {
        let dir = security::resolve(&self.0, "backups/docs", false)?;
        let mut ids = vec![];
        if !dir.try_exists()? {
            return Ok(ids);
        }
        for entry in fs::read_dir(dir)? {
            let e = entry?;
            if !e.file_type()?.is_dir() || e.file_name().len() != 16 {
                continue;
            }
            let meta = e.path().join("meta.json");
            if !meta.try_exists()? {
                continue;
            }
            let info: Value = serde_json::from_slice(&fileio::read(&meta, MAX_BYTES)?)?;
            if let Some(id) = info["docId"].as_str()
                && !is_external_doc_id(id)
                && id.starts_with(prefix)
                && self.directory(id)? == e.path()
            {
                ids.push(id.into())
            }
        }
        Ok(ids)
    }
    pub(crate) fn has_snapshots(&self, id: &str) -> Result<bool> {
        Ok(!self.entries(id)?.is_empty())
    }
    pub(crate) fn archive_dir(&self, item: &str) -> Result<PathBuf> {
        security::resolve(
            &self.0,
            &format!("backups/trash-history/{}", archive_root(item)),
            false,
        )
    }
    pub fn stage(&self, changes: &Changes) -> Result<Migration> {
        let mut tx = Migration::default();
        for (old, new) in changes {
            let Some(new) = new else { continue };
            if !self.entries(new)?.is_empty() {
                return Err(Error::conflict("目标已有历史记录"));
            }
            let entries = self.entries(old)?;
            if entries.is_empty() {
                continue;
            }
            let dst = self.prepare(new, Some(old), &mut tx)?;
            for (k, p) in entries {
                let target = dst.join(filename(new, &k));
                if new.starts_with("trash_") {
                    // Detach before committing deletion. Failure to unlink an
                    // active snapshot must never leak it to a reused docId.
                    fileio::rename_new(&p, &target)?;
                    tx.moved.push((p, target));
                } else {
                    fs::hard_link(&p, &target)?;
                    tx.created.push(target);
                    tx.obsolete.push(p);
                }
            }
            if old != LEGACY {
                let dir = self.directory(old)?;
                tx.obsolete.push(dir.join(Path::new("meta.json")));
                tx.old_dirs.push(dir);
            }
        }
        Ok(tx)
    }
}
