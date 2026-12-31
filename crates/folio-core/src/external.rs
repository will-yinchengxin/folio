use crate::{
    DocumentDto, DocumentSource, FolioError as Error, Result, WorkspaceConfig, WorkspacePaths,
    assets, fileio, registry, security, storage,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

pub const EXTERNAL_DOC_PREFIX: &str = "ext:";

pub fn is_external_doc_id(id: &str) -> bool {
    id.starts_with(EXTERNAL_DOC_PREFIX)
}

pub(crate) fn require_workspace_doc(id: &str) -> Result<()> {
    if is_external_doc_id(id) {
        return Err(Error::invalid("外部文件不支持此工作区操作"));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileEntry {
    pub id: String,
    pub name: String,
    pub ext: String,
    pub kind: String,
    pub display_path: String,
    pub read_only: bool,
    pub generation: u64,
}

struct ExternalFileRecord {
    path: PathBuf,
    entry: ExternalFileEntry,
    generation: u64,
}

#[derive(Default)]
struct Grants {
    files: HashMap<String, ExternalFileRecord>,
    // Survives close/reopen without retaining the paths of closed documents.
    generation: u64,
}

pub(crate) struct ExternalFileRegistry {
    grants: RwLock<Grants>,
    protected: [PathBuf; 3],
}

impl ExternalFileRegistry {
    pub(crate) fn new(paths: &WorkspacePaths) -> Self {
        Self {
            grants: RwLock::default(),
            protected: [
                paths.data.clone(),
                paths.backups.clone(),
                paths.assets.clone(),
            ],
        }
    }

    fn target<'a>(&self, path: &'a Path) -> Result<Target<'a>> {
        let target = Target::open(path)?;
        self.check_protected(path)?;
        Ok(target)
    }

    fn check_protected(&self, path: &Path) -> Result<()> {
        for dir in &self.protected {
            if in_directory(path, dir)? {
                return Err(Error::invalid("禁止打开 Folio 内部数据、备份或资源文件"));
            }
        }
        Ok(())
    }

    pub(crate) fn register(
        &self,
        path: PathBuf,
        cfg: &WorkspaceConfig,
    ) -> Result<ExternalFileEntry> {
        let path = path.canonicalize()?;
        let target = self.target(&path)?;
        let (raw, meta) = target.read()?;
        fileio::validated_text(&raw)?;
        let name = target.leaf()?.to_string_lossy().into_owned();
        let id = format!(
            "{EXTERNAL_DOC_PREFIX}{}",
            &fileio::digest(path.as_os_str().as_encoded_bytes())[..16]
        );
        let read_only = target.read_only(cfg, &meta)?;
        let mut grants = self.grants.write();
        if grants
            .files
            .get(&id)
            .is_some_and(|record| record.path != path)
        {
            return Err(Error::conflict("外部文件 ID 冲突"));
        }
        let generation = grants
            .generation
            .checked_add(1)
            .ok_or_else(|| Error::io("外部授权代次已耗尽"))?;
        grants.generation = generation;
        let entry = ExternalFileEntry {
            id: id.clone(),
            ext: registry::extension(&name),
            kind: registry::lookup(&name).map_or("code", |ty| ty.kind).into(),
            display_path: path.to_string_lossy().into_owned(),
            read_only,
            generation,
            name,
        };
        grants.files.insert(
            id,
            ExternalFileRecord {
                path,
                generation,
                entry: entry.clone(),
            },
        );
        Ok(entry)
    }

    pub(crate) fn unregister(&self, id: &str, generation: Option<u64>) -> bool {
        let mut grants = self.grants.write();
        if generation.is_some_and(|g| grants.files.get(id).is_none_or(|r| r.generation != g)) {
            return false;
        }
        grants.files.remove(id).is_some()
    }

    pub(crate) fn read(&self, id: &str, cfg: &WorkspaceConfig) -> Result<DocumentDto> {
        let grants = self.grants.read();
        let record = authorized(&grants.files, id)?;
        let target = self.target(&record.path)?;
        let (raw, meta) = target.read()?;
        record.document(&raw, fileio::mtime(&meta), target.read_only(cfg, &meta)?)
    }

    pub(crate) fn read_image(&self, id: &str, path: &str) -> Result<(&'static str, Vec<u8>)> {
        let grants = self.grants.read();
        let record = authorized(&grants.files, id)?;
        if !registry::lookup(&record.entry.name).is_some_and(registry::DocType::supports_images) {
            return Err(Error::invalid("仅 Markdown 和文本笔记支持图片"));
        }
        if assets::parse_asset_uri(path).is_some() {
            return Err(Error::invalid("外部文件不支持引用工作区集中资源"));
        }
        let doc_dir = record
            .path
            .parent()
            .ok_or_else(|| Error::invalid("缺少父目录"))?;
        self.check_protected(&record.path)?;
        let relative = security::local_image_path(doc_dir, path)?;
        let image = security::resolve(doc_dir, relative, false)?;
        let (bytes, _) = self.target(&image)?.read()?;
        Ok((storage::mime(relative, &bytes)?, bytes))
    }

    pub(crate) fn check(&self, id: &str, cfg: &WorkspaceConfig) -> Result<Value> {
        let grants = self.grants.read();
        let record = authorized(&grants.files, id)?;
        // A revoked grant is a 404, only a missing authorized file gets exists:false.
        crate::storage::DocCheck::response(id, || {
            let target = self.target(&record.path)?;
            let (raw, meta) = target.read()?;
            let read_only = target.read_only(cfg, &meta)?;
            Ok((raw, meta, read_only))
        })
    }

    pub(crate) fn save(
        &self,
        id: &str,
        version: &str,
        text: &str,
        confirm_empty: bool,
        cfg: &WorkspaceConfig,
    ) -> Result<DocumentDto> {
        // The service write lock is held. Keep the grant live through publication.
        let grants = self.grants.read();
        let record = authorized(&grants.files, id)?;
        let target = self.target(&record.path).map_err(stale_if_missing)?;
        let (old, meta) = target.writable(cfg)?;
        fileio::check(&old, version)?;
        let new = fileio::encode(text, &old)?;
        let mtime = if new == old {
            fileio::mtime(&meta)
        } else {
            fileio::confirm_empty(&old, &new, confirm_empty)?;
            #[cfg(unix)]
            {
                target
                    .dir
                    .replace(target.leaf()?, &new, meta.permissions(), || {
                        let (current, latest) = target.writable(cfg)?;
                        if current != old
                            || !same_file(&meta, &latest)
                            || meta.permissions() != latest.permissions()
                        {
                            return Err(Error::stale(Some(fileio::digest(&current))));
                        }
                        target.verify_path(&latest)
                    })?
            }
            #[cfg(not(unix))]
            fileio::publish(&record.path, &new, fileio::Publish::Compare(&old))?
        };
        record.document(&new, mtime, false)
    }

    pub(crate) fn reveal_path(&self, id: &str) -> Result<PathBuf> {
        let grants = self.grants.read();
        let record = authorized(&grants.files, id)?;
        let target = self.target(&record.path)?;
        let (_, meta) = target.regular()?;
        target.verify_path(&meta)?;
        Ok(record.path.clone())
    }
}

fn stale_if_missing(e: Error) -> Error {
    if e.status() == 404 {
        Error::stale(None)
    } else {
        e
    }
}

struct Target<'a> {
    path: &'a Path,
    #[cfg(unix)]
    dir: fileio::Directory,
}

impl<'a> Target<'a> {
    fn open(path: &'a Path) -> Result<Self> {
        Ok(Self {
            path,
            #[cfg(unix)]
            dir: fileio::Directory::open(
                path.parent().ok_or_else(|| Error::invalid("缺少父目录"))?,
            )?,
        })
    }

    fn leaf(&self) -> Result<&std::ffi::OsStr> {
        self.path
            .file_name()
            .ok_or_else(|| Error::invalid("缺少外部文件名"))
    }

    fn regular(&self) -> Result<(fs::File, fs::Metadata)> {
        #[cfg(unix)]
        return self.dir.single_link_regular(Path::new(self.leaf()?));
        #[cfg(not(unix))]
        {
            let file = fileio::regular(self.path)?;
            let meta = file.metadata()?;
            Ok((file, meta))
        }
    }

    fn verify_path(&self, expected: &fs::Metadata) -> Result<()> {
        let (_, actual) = Self::open(self.path)?.regular()?;
        if !same_file(expected, &actual) {
            return Err(Error::conflict("外部文件路径已变化"));
        }
        Ok(())
    }

    fn read(&self) -> Result<(Vec<u8>, fs::Metadata)> {
        let (file, meta) = self.regular()?;
        Ok((fileio::read_file(file, fileio::MAX_BYTES)?, meta))
    }

    fn read_only(&self, cfg: &WorkspaceConfig, meta: &fs::Metadata) -> Result<bool> {
        for root in cfg.roots.iter().filter(|r| r.read_only) {
            if in_directory(self.path, &root.path)? {
                return Ok(true);
            }
        }
        read_only(self.path, meta)
    }

    fn writable(&self, cfg: &WorkspaceConfig) -> Result<(Vec<u8>, fs::Metadata)> {
        let (raw, meta) = self.read().map_err(stale_if_missing)?;
        if self.read_only(cfg, &meta)? {
            return Err(Error::forbidden("外部文件为只读"));
        }
        Ok((raw, meta))
    }
}

fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        a.len() == b.len() && a.modified().ok() == b.modified().ok()
    }
}

fn authorized<'a>(
    files: &'a HashMap<String, ExternalFileRecord>,
    id: &str,
) -> Result<&'a ExternalFileRecord> {
    files
        .get(id)
        .ok_or_else(|| Error::missing("外部文件未打开或授权已关闭"))
}

impl ExternalFileRecord {
    fn document(&self, raw: &[u8], mtime_ms: u64, read_only: bool) -> Result<DocumentDto> {
        let entry = &self.entry;
        Ok(DocumentDto {
            doc_id: entry.id.clone(),
            root_id: "external".into(),
            root_name: "外部文件".into(),
            rel_path: entry.name.clone(),
            name: entry.name.clone(),
            ext: entry.ext.clone(),
            kind: entry.kind.clone(),
            read_only,
            version: fileio::digest(raw),
            size: raw.len(),
            mtime_ms,
            text: fileio::decode(raw)?,
            source: DocumentSource::External,
            external_path: Some(entry.display_path.clone()),
            external_generation: Some(self.generation),
        })
    }
}

fn in_directory(path: &Path, dir: &Path) -> Result<bool> {
    if path.starts_with(dir) {
        return Ok(true);
    }
    #[cfg(unix)]
    {
        // Directory identity also covers differently cased paths on case-insensitive volumes.
        let protected = match dir.metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        for parent in path.ancestors().skip(1) {
            let meta = parent.metadata()?;
            if same_file(&meta, &protected) {
                return Ok(true);
            }
        }
    }
    #[cfg(not(unix))]
    if dir.try_exists()? && path.starts_with(dir.canonicalize()?) {
        return Ok(true);
    }
    Ok(false)
}

pub(crate) fn read_only(path: &Path, meta: &fs::Metadata) -> Result<bool> {
    let parent = path.parent().ok_or_else(|| Error::invalid("缺少父目录"))?;
    if meta.permissions().readonly() || parent.metadata()?.permissions().readonly() {
        return Ok(true);
    }
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let file = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| Error::invalid("路径包含空字节"))?;
        // SAFETY: file is a live, NUL-terminated path.
        if unsafe { libc::access(file.as_ptr(), libc::W_OK) } != 0 {
            return Ok(true);
        }
        let parent = CString::new(parent.as_os_str().as_bytes())
            .map_err(|_| Error::invalid("路径包含空字节"))?;
        // SAFETY: parent is a live, NUL-terminated path.
        if unsafe {
            libc::faccessat(
                libc::AT_FDCWD,
                parent.as_ptr(),
                libc::W_OK | libc::X_OK,
                libc::AT_EACCESS,
            )
        } != 0
        {
            return Ok(true);
        }
    }
    Ok(false)
}
