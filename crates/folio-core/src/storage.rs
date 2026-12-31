use crate::{
    FolioError as Error, Result,
    external::require_workspace_doc,
    fileio::{self, MAX_BYTES, Publish},
    history::{self, SnapshotStore},
    registry, security,
    workspace::{Changes, Root, WorkspaceConfig, WorkspacePaths},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};
use walkdir::WalkDir;

pub const IMAGE_LIMIT: usize = 10 * 1024 * 1024;

pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}
pub fn parts(id: &str) -> Result<(&str, &str)> {
    require_workspace_doc(id)?;
    id.split_once(':')
        .filter(|(r, p)| !r.is_empty() && !p.is_empty())
        .ok_or_else(|| Error::invalid("文档 ID 无效"))
}
pub fn destination(r: &Root, parent: &str, name: &str, folder: bool) -> Result<(String, PathBuf)> {
    security::component(name)?;
    let name = if !folder && Path::new(name).extension().is_none() {
        format!("{name}.md")
    } else {
        name.to_owned()
    };
    if !folder && registry::lookup(&name).is_none() {
        return Err(Error::invalid("文件名或类型无效"));
    }
    security::folder(r, parent, true)?;
    let rel = join(parent, &name);
    let path = security::resolve(&r.path, &rel, r.repository)?;
    Ok((rel, path))
}
pub fn locate<'a>(cfg: &'a WorkspaceConfig, id: &str, write: bool) -> Result<(&'a Root, PathBuf)> {
    let (root, rel) = parts(id)?;
    let r = cfg.root(root, write)?;
    let file = security::resolve(&r.path, rel, r.repository)?;
    if registry::lookup(rel).is_none() || !file.symlink_metadata()?.is_file() {
        return Err(Error::invalid("文档类型无效"));
    }
    Ok((r, file))
}
fn read_bytes<'a>(cfg: &'a WorkspaceConfig, id: &str) -> Result<(&'a Root, Vec<u8>, u64)> {
    let (root, path) = locate(cfg, id, false)?;
    let (raw, meta) = fileio::read_document(&path)?;
    Ok((root, raw, fileio::mtime(&meta)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DocumentSource {
    #[default]
    Workspace,
    External,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentDto {
    pub doc_id: String,
    pub root_id: String,
    pub root_name: String,
    pub rel_path: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub read_only: bool,
    pub version: String,
    pub size: usize,
    pub mtime_ms: u64,
    pub text: String,
    #[serde(default)]
    pub source: DocumentSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_generation: Option<u64>,
}
pub(crate) struct Document<'a> {
    pub root: &'a Root,
    pub rel: &'a str,
    pub text: String,
    pub version: String,
    pub mtime: u64,
    size: usize,
}
impl<'a> Document<'a> {
    fn from_bytes(root: &'a Root, id: &'a str, raw: &[u8], mtime: u64) -> Result<Self> {
        Ok(Self {
            root,
            rel: parts(id)?.1,
            text: fileio::decode(raw)?,
            version: fileio::digest(raw),
            mtime,
            size: raw.len(),
        })
    }
    pub(crate) fn into_json(self) -> Value {
        let r = self.root;
        let rel = self.rel;
        json!(DocumentDto {
            doc_id: format!("{}:{rel}", r.id),
            root_id: r.id.clone(),
            root_name: r.name.clone(),
            rel_path: rel.to_owned(),
            name: rel.rsplit('/').next().unwrap().to_owned(),
            ext: registry::extension(rel),
            kind: registry::lookup(rel).unwrap().kind.to_owned(),
            read_only: r.read_only,
            version: self.version,
            size: self.size,
            mtime_ms: self.mtime,
            text: self.text,
            source: DocumentSource::Workspace,
            external_path: None,
            external_generation: None,
        })
    }
}

pub(crate) fn current<'a>(cfg: &'a WorkspaceConfig, id: &'a str) -> Result<Document<'a>> {
    let (root, raw, mtime) = read_bytes(cfg, id)?;
    Document::from_bytes(root, id, &raw, mtime)
}
pub fn read(cfg: &WorkspaceConfig, id: &str) -> Result<Value> {
    Ok(current(cfg, id)?.into_json())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocCheck<'a> {
    doc_id: &'a str,
    exists: bool,
    version: Option<String>,
    mtime_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_only: Option<bool>,
    // Only external checks include size. A missing external file has size: null.
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<Option<usize>>,
}

impl DocCheck<'_> {
    pub(crate) fn response(
        id: &str,
        read: impl FnOnce() -> Result<(Vec<u8>, fs::Metadata, bool)>,
    ) -> Result<Value> {
        let external = crate::external::is_external_doc_id(id);
        match read() {
            Ok((raw, meta, read_only)) => {
                fileio::validated_text(&raw)?;
                Ok(json!(DocCheck {
                    doc_id: id,
                    exists: true,
                    version: Some(fileio::digest(&raw)),
                    mtime_ms: Some(fileio::mtime(&meta)),
                    read_only: Some(read_only),
                    size: external.then_some(Some(raw.len())),
                }))
            }
            Err(e) if e.status() == 404 => Ok(json!(DocCheck {
                doc_id: id,
                exists: false,
                version: None,
                mtime_ms: None,
                read_only: None,
                size: external.then_some(None),
            })),
            Err(e) => Err(e),
        }
    }
}

pub(crate) fn check(cfg: &WorkspaceConfig, id: &str) -> Result<Value> {
    DocCheck::response(id, || {
        let (root, path) = locate(cfg, id, false)?;
        let (raw, meta) = fileio::read_document(&path)?;
        let read_only = root.read_only || crate::external::read_only(&path, &meta)?;
        Ok((raw, meta, read_only))
    })
}
pub fn create(r: &Root, parent: &str, name: &str, content: &str, folder: bool) -> Result<String> {
    if r.read_only {
        return Err(Error::forbidden("目录只读"));
    }
    let (rel, path) = destination(r, parent, name, folder)?;
    if folder {
        fs::create_dir(path)?
    } else {
        fileio::atomic(&path, &fileio::encode(content, &[])?, Publish::Create)?
    }
    Ok(rel)
}

pub enum Revision<'a> {
    Text(&'a str),
    Snapshot(&'a str),
}
pub fn save(
    cfg: &WorkspaceConfig,
    history: &SnapshotStore,
    id: &str,
    version: &str,
    revision: Revision<'_>,
    confirm: bool,
) -> Result<Value> {
    Ok(save_document(cfg, history, id, version, revision, confirm)?.into_json())
}
pub(crate) fn save_document<'a>(
    cfg: &'a WorkspaceConfig,
    history: &SnapshotStore,
    id: &'a str,
    version: &str,
    revision: Revision<'_>,
    confirm: bool,
) -> Result<Document<'a>> {
    let (r, path) = locate(cfg, id, true)?;
    let old = fileio::read(&path, MAX_BYTES)?;
    fileio::check(&old, version)?;
    let new = match revision {
        Revision::Text(text) => fileio::encode(text, &old)?,
        Revision::Snapshot(key) => history.read(id, key)?,
    };
    if new == old {
        return Document::from_bytes(r, id, &new, fileio::mtime(&path.symlink_metadata()?));
    }
    fileio::confirm_empty(&old, &new, confirm)?;
    let tx = history.backup(id, &old)?;
    let mtime = fileio::publish(&path, &new, Publish::Compare(&old))?;
    tx.commit();
    Document::from_bytes(r, id, &new, mtime)
}

#[derive(Default)]
pub struct Inventory {
    pub docs: BTreeSet<String>,
    pub files: usize,
    pub folders: usize,
    pub size: u64,
}
pub fn inventory(path: &Path, root: Option<&Root>) -> Result<Inventory> {
    let id = root.and_then(|r| {
        path.strip_prefix(&r.path)
            .ok()?
            .to_str()
            .map(|rel| format!("{}:{rel}", r.id))
    });
    inventory_at(path, id.as_deref())
}

// Enumerate a staged payload using the IDs it would occupy at its destination.
pub(crate) fn inventory_at(path: &Path, id: Option<&str>) -> Result<Inventory> {
    let mut inv = Inventory::default();
    for entry in WalkDir::new(path).follow_root_links(false) {
        let entry = entry.map_err(|e| Error::io(e.to_string()))?;
        let ty = entry.file_type();
        if ty.is_dir() {
            inv.folders += usize::from(entry.depth() > 0);
            continue;
        }
        if !ty.is_file() {
            return Err(Error::invalid("含符号链接或特殊文件"));
        }
        inv.files += 1;
        inv.size += entry.path().symlink_metadata()?.len();
        if let Some(base) = id
            && let Some(rel) = entry.path().strip_prefix(path).ok().and_then(Path::to_str)
        {
            let doc_id = if rel.is_empty() {
                base.to_owned()
            } else {
                join(base, rel)
            };
            if registry::lookup(&doc_id).is_some() {
                inv.docs.insert(doc_id);
            }
        }
    }
    Ok(inv)
}

pub enum MoveTo<'a> {
    Rename(&'a str),
    Folder(&'a str),
}
pub struct Relocation {
    pub result: Value,
    pub new_rel: String,
    pub config: WorkspaceConfig,
}
pub fn relocate(
    paths: &WorkspacePaths,
    cfg: &WorkspaceConfig,
    root: &str,
    old: &str,
    folder: bool,
    to: MoveTo<'_>,
) -> Result<Relocation> {
    let r = cfg.root(root, true)?;
    let old_id = format!("{root}:{old}");
    let src = if folder {
        security::folder(r, old, false)?
    } else {
        locate(cfg, &old_id, true)?.1
    };
    let (parent, name) = old.rsplit_once('/').unwrap_or(("", old));
    let (parent, name) = match to {
        MoveTo::Rename(n) => (parent, n),
        MoveTo::Folder(p) => {
            if folder && (p == old || p.starts_with(&format!("{old}/"))) {
                return Err(Error::invalid("不能移动到自身或子目录"));
            }
            (p, name)
        }
    };
    let (new, dst) = destination(r, parent, name, folder)?;
    let history = SnapshotStore(paths.base.clone());
    let mut changes = Changes::new();
    let mut next = cfg.clone();
    let mut document = None;
    let moved = new != old;
    let new_id = format!("{root}:{new}");
    if moved {
        let original = src.symlink_metadata()?;
        if folder {
            let prefix = format!("{old_id}/");
            let mut ids = inventory(&src, Some(r))?.docs;
            ids.extend(cfg.references(&prefix));
            ids.extend(history.under(&prefix)?);
            for id in ids {
                let target = format!("{new_id}/{}", &id[prefix.len()..]);
                changes.insert(id, Some(target));
            }
        } else {
            changes.insert(old_id.clone(), Some(new_id.clone()));
        }
        next.remap(&changes);
        let staged = history.stage(&changes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let current = src.symlink_metadata()?;
            if current.ino() != original.ino() || current.dev() != original.dev() {
                return Err(Error::conflict("源路径已变化"));
            }
        }
        fileio::rename_new(&src, &dst)?;
        let commit = (|| -> Result<()> {
            if !folder {
                document = Some(read(&next, &new_id)?);
            }
            next.persist(paths)
        })();
        if let Err(e) = commit {
            fileio::rename_new(&dst, &src)?;
            return Err(e);
        }
        staged.commit();
    }
    let result = if folder {
        let docs: Vec<_> = changes
            .iter()
            .map(|(id, new)| json!({"oldDocId":id,"newDocId":new}))
            .collect();
        json!({"oldFolderPath":old,"folderPath":new,"moved":moved,"movedDocs":docs})
    } else {
        let doc = match document {
            Some(doc) => doc,
            None => read(&next, &new_id)?,
        };
        json!({"doc":doc,"oldDocId":old_id,"moved":moved})
    };
    Ok(Relocation {
        result,
        new_rel: new,
        config: next,
    })
}

pub(crate) fn image_extension(name: &str) -> Option<&'static str> {
    match registry::extension(name).as_str() {
        ".png" => Some("png"),
        ".jpeg" | ".jpg" => Some("jpg"),
        ".gif" => Some("gif"),
        ".webp" => Some("webp"),
        _ => None,
    }
}
pub(crate) fn mime(name: &str, bytes: &[u8]) -> Result<&'static str> {
    crate::assets::sniff_mime_and_ext(name, bytes).map(|(mime, _)| mime)
}
pub fn supports_images(id: &str) -> bool {
    registry::lookup(id).is_some_and(registry::DocType::supports_images)
}
pub fn image_doc_dir(cfg: &WorkspaceConfig, id: &str, write: bool) -> Result<PathBuf> {
    let (_, path) = locate(cfg, id, write)?;
    if !supports_images(id) {
        return Err(Error::invalid("仅 Markdown 和文本笔记支持图片"));
    }
    Ok(path.parent().unwrap().to_owned())
}
#[cfg(all(test, unix))]
thread_local! {
    pub(crate) static AFTER_IMAGE_RESOLVE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}
pub fn image(cfg: &WorkspaceConfig, id: &str, path: &str) -> Result<(&'static str, Vec<u8>)> {
    let dir = image_doc_dir(cfg, id, false)?;
    let root = cfg.root(parts(id)?.0, false)?;
    let relative = security::local_image_path(&dir, path)?;
    // Pin the directory before checking names. Only open relative to this FD on Unix.
    #[cfg(unix)]
    let pinned = fileio::Directory::open(&dir)?;
    let _resolved = security::resolve(&dir, relative, root.repository && dir == root.path)?;
    #[cfg(all(test, unix))]
    if let Some(after_resolve) = AFTER_IMAGE_RESOLVE.take() {
        after_resolve();
    }
    #[cfg(unix)]
    let (file, _) = pinned.single_link_regular(Path::new(relative))?;
    #[cfg(not(unix))]
    let file = fileio::regular(&_resolved)?;
    let bytes = fileio::read_file(file, MAX_BYTES)?;
    Ok((mime(relative, &bytes)?, bytes))
}
pub fn image_url(cfg: &WorkspaceConfig, id: &str, path: &str) -> Result<Value> {
    let (mime, data) = image(cfg, id, path)?;
    Ok(json!({"image":format!("data:{mime};base64,{}",STANDARD.encode(data))}))
}
pub fn upload(cfg: &WorkspaceConfig, id: &str, filename: &str, encoded: &str) -> Result<Value> {
    let parent = image_doc_dir(cfg, id, true)?;
    security::component(filename)?;
    if encoded.len() > IMAGE_LIMIT.div_ceil(3) * 4 {
        return Err(Error::invalid("图片超过 10 MiB"));
    }
    let raw = STANDARD
        .decode(encoded)
        .map_err(|_| Error::invalid("Base64 无效"))?;
    if raw.len() > IMAGE_LIMIT {
        return Err(Error::invalid("图片超过 10 MiB"));
    }
    mime(filename, &raw)?;
    let assets = security::ensure_dir(&parent, "assets")?;
    let stem: String = filename
        .rsplit_once('.')
        .unwrap()
        .0
        .chars()
        .take(40)
        .map(|c| if c.is_alphanumeric() { c } else { '_' })
        .collect();
    let name = format!(
        "{}_{}{}",
        history::timestamp(),
        stem,
        registry::extension(filename)
    );
    let rel = format!("assets/{name}");
    fileio::atomic(&assets.join(name), &raw, Publish::Create)?;
    Ok(json!({"relPath":rel,"markdownPath":rel}))
}
