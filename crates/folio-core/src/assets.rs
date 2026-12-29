use crate::{
    FolioError as Error, Result,
    fileio::{self, MAX_BYTES, Publish},
    security,
    storage::IMAGE_LIMIT,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Local;
use parking_lot::{MappedRwLockWriteGuard, RwLock, RwLockWriteGuard};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    sync::LazyLock,
};

pub const ASSET_URI_PREFIX: &str = "folio-asset://";
const ASSETS_DIR: &str = "assets";
const ASSET_TRASH_DIR: &str = "backups/asset-trash";
const INDEX_FILE: &str = "assets/index.json";

static ASSET_URI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"folio-asset://([0-9a-f]{16}\.(?:png|jpe?g|gif|webp))").unwrap());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRef {
    pub doc_id: String,
    pub name: String,
    pub root_name: String,
    pub rel_path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRecord {
    pub id: String,
    pub sha256: String,
    pub rel_path: String,
    pub original_name: String,
    pub mime: String,
    pub size: u64,
    pub original_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trashed_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetIndex {
    version: u32,
    items: BTreeMap<String, AssetRecord>,
}

impl Default for AssetIndex {
    fn default() -> Self {
        Self {
            version: 1,
            items: BTreeMap::new(),
        }
    }
}

pub fn is_valid_asset_id(id: &str) -> bool {
    let Some((stem, ext)) = id.split_once('.') else {
        return false;
    };
    stem.len() == 16
        && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp")
}

pub fn parse_asset_uri(path: &str) -> Option<&str> {
    let id = path.strip_prefix(ASSET_URI_PREFIX)?;
    is_valid_asset_id(id).then_some(id)
}

pub fn extract_asset_ids(text: &str) -> BTreeSet<String> {
    ASSET_URI_RE
        .captures_iter(text)
        .map(|cap| cap[1].to_owned())
        .collect()
}

pub fn sniff_mime_and_ext(name: &str, bytes: &[u8]) -> Result<(&'static str, &'static str)> {
    match crate::storage::image_extension(name) {
        Some("png") if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(("image/png", "png")),
        Some("jpg") if bytes.starts_with(b"\xff\xd8\xff") => Ok(("image/jpeg", "jpg")),
        Some("gif") if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => {
            Ok(("image/gif", "gif"))
        }
        Some("webp") if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => {
            Ok(("image/webp", "webp"))
        }
        _ => Err(Error::invalid("图片格式无效")),
    }
}

pub fn image_dimensions(mime: &str, bytes: &[u8]) -> Option<(u32, u32)> {
    match mime {
        "image/png" => {
            if bytes.len() >= 24 && &bytes[12..16] == b"IHDR" {
                let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
                let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
                return (w > 0 && h > 0).then_some((w, h));
            }
            None
        }
        "image/gif" => {
            if bytes.len() >= 10 {
                let w = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
                let h = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
                return (w > 0 && h > 0).then_some((w, h));
            }
            None
        }
        "image/webp" => {
            if bytes.len() < 16 {
                return None;
            }
            match &bytes[12..16] {
                b"VP8X" if bytes.len() >= 30 => {
                    let w = 1
                        + (bytes[24] as u32
                            | ((bytes[25] as u32) << 8)
                            | ((bytes[26] as u32) << 16));
                    let h = 1
                        + (bytes[27] as u32
                            | ((bytes[28] as u32) << 8)
                            | ((bytes[29] as u32) << 16));
                    Some((w, h))
                }
                b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2f => {
                    let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
                    let w = (bits & 0x3fff) + 1;
                    let h = ((bits >> 14) & 0x3fff) + 1;
                    Some((w, h))
                }
                b"VP8 " if bytes.len() >= 30 && &bytes[23..26] == b"\x9d\x01\x2a" => {
                    let w = (u16::from_le_bytes(bytes[26..28].try_into().ok()?) & 0x3fff) as u32;
                    let h = (u16::from_le_bytes(bytes[28..30].try_into().ok()?) & 0x3fff) as u32;
                    (w > 0 && h > 0).then_some((w, h))
                }
                _ => None,
            }
        }
        "image/jpeg" => {
            let mut i = 2usize;
            while i + 4 <= bytes.len() {
                if bytes[i] != 0xff {
                    i += 1;
                    continue;
                }
                while i < bytes.len() && bytes[i] == 0xff {
                    i += 1;
                }
                if i >= bytes.len() {
                    break;
                }
                let marker = bytes[i];
                i += 1;
                if matches!(marker, 0xd8 | 0xd9 | 0x01 | 0xd0..=0xd7) {
                    continue;
                }
                if i + 2 > bytes.len() {
                    break;
                }
                let len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
                if len < 2 || i + len > bytes.len() {
                    break;
                }
                if matches!(
                    marker,
                    0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                ) && len >= 7
                {
                    let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                    let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                    return (w > 0 && h > 0).then_some((w, h));
                }
                i += len;
            }
            None
        }
        _ => None,
    }
}

fn is_valid_bucket(name: &str) -> bool {
    name.len() == 7
        && name.as_bytes()[4] == b'-'
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| i == 4 || b.is_ascii_digit())
}

fn sanitize_original_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':'))
        .take(120)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "image".into()
    } else {
        trimmed.into()
    }
}

#[derive(Default)]
pub(crate) struct AssetReferences {
    pub live: BTreeMap<String, Vec<AssetRef>>,
    pub trash: BTreeMap<String, usize>,
    pub snapshots: BTreeSet<String>,
    pub offline_roots: bool,
}

impl AssetReferences {
    fn contains(&self, id: &str) -> bool {
        self.live.contains_key(id) || self.trash.contains_key(id) || self.snapshots.contains(id)
    }
}

pub struct AssetStore {
    base: PathBuf,
    #[cfg(test)]
    pub(crate) scans: std::sync::atomic::AtomicUsize,
    // When both locks are required, always take the service lock first.
    index: RwLock<Option<AssetIndex>>,
}

impl AssetStore {
    pub fn new(base: PathBuf) -> Self {
        Self {
            base,
            index: RwLock::new(None),
            #[cfg(test)]
            scans: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    // Reconcile external changes for explicit listings and mutations. Keep the
    // same guard through each file operation and the final atomic publication.
    fn sync(&self) -> Result<MappedRwLockWriteGuard<'_, AssetIndex>> {
        let mut guard = self.index.write();
        *guard = None;
        *guard = Some(self.load_synced(None)?);
        Ok(RwLockWriteGuard::map(guard, |cache| {
            cache.as_mut().unwrap()
        }))
    }

    fn assets_dir(&self) -> Result<PathBuf> {
        security::resolve(&self.base, ASSETS_DIR, false)
    }

    fn trash_dir(&self) -> Result<PathBuf> {
        security::resolve(&self.base, ASSET_TRASH_DIR, false)
    }

    fn index_path(&self) -> Result<PathBuf> {
        security::resolve(&self.base, INDEX_FILE, false)
    }

    fn persist(&self, index: &AssetIndex) -> Result<()> {
        security::ensure_dir(&self.base, ASSETS_DIR)?;
        let path = self.index_path()?;
        let raw = serde_json::to_vec_pretty(index)?;
        if raw.len() > MAX_BYTES {
            return Err(Error::invalid("图片索引过大"));
        }
        fileio::atomic(&path, &raw, Publish::Replace)
    }

    fn active_file_path(&self, rel_path: &str) -> Result<PathBuf> {
        security::resolve(&self.base, &format!("{ASSETS_DIR}/{rel_path}"), false)
    }

    fn trash_file_path(&self, id: &str) -> Result<PathBuf> {
        if !is_valid_asset_id(id) {
            return Err(Error::invalid("图片 ID 无效"));
        }
        security::resolve(&self.base, &format!("{ASSET_TRASH_DIR}/{id}"), false)
    }

    fn load_synced(&self, importing: Option<&BTreeSet<&str>>) -> Result<AssetIndex> {
        #[cfg(test)]
        self.scans
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let index_path = self.index_path()?;
        let mut index = if index_path.try_exists()? {
            fileio::read(&index_path, MAX_BYTES)
                .ok()
                .and_then(|raw| serde_json::from_slice::<AssetIndex>(&raw).ok())
                .filter(|idx| idx.version == 1)
                .unwrap_or_default()
        } else {
            AssetIndex::default()
        };

        let mut dirty = false;
        let mut discovered_active: BTreeMap<String, (String, PathBuf)> = BTreeMap::new();
        let assets_dir = self.assets_dir()?;
        if assets_dir.try_exists()? {
            if !assets_dir.symlink_metadata()?.is_dir() {
                return Err(Error::invalid("图片目录无效"));
            }
            for entry in fs::read_dir(&assets_dir)? {
                let entry = entry?;
                let ty = entry.file_type()?;
                if ty.is_symlink() || !ty.is_dir() {
                    continue;
                }
                let Some(bucket) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !is_valid_bucket(&bucket) {
                    continue;
                }
                for child in fs::read_dir(entry.path())? {
                    let child = child?;
                    let cty = child.file_type()?;
                    if !cty.is_file() {
                        continue;
                    }
                    let Some(id) = child.file_name().to_str().map(str::to_owned) else {
                        continue;
                    };
                    if is_valid_asset_id(&id) {
                        discovered_active
                            .insert(id.clone(), (format!("{bucket}/{id}"), child.path()));
                    }
                }
            }
        }

        let mut discovered_trash: BTreeMap<String, PathBuf> = BTreeMap::new();
        let trash_dir = self.trash_dir()?;
        if trash_dir.try_exists()? && trash_dir.symlink_metadata()?.is_dir() {
            let unreadable = |e| Error::conflict(format!("无法核实图片回收站内容：{e}"));
            for entry in fs::read_dir(&trash_dir).map_err(unreadable)? {
                let entry = entry.map_err(unreadable)?;
                if !entry.file_type().map_err(unreadable)?.is_file() {
                    continue;
                }
                let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if is_valid_asset_id(&id) {
                    discovered_trash.insert(id, entry.path());
                }
            }
        }

        // Remove stale entries no longer on disk.
        let before_len = index.items.len();
        index.items.retain(|id, _| {
            discovered_active.contains_key(id) || discovered_trash.contains_key(id)
        });
        if index.items.len() != before_len {
            dirty = true;
        }

        // Reconcile active files.
        for (id, (rel_path, path)) in &discovered_active {
            let meta = path.symlink_metadata()?;
            let size = meta.len();
            if let Some(rec) = index.items.get_mut(id) {
                if rec.rel_path != *rel_path || rec.size != size || rec.trashed_at_ms.is_some() {
                    rec.rel_path.clone_from(rel_path);
                    rec.size = size;
                    rec.trashed_at_ms = None;
                    dirty = true;
                }
            } else if let Ok(bytes) = fileio::read(path, IMAGE_LIMIT)
                && let Ok((mime, _)) = sniff_mime_and_ext(id, &bytes)
            {
                let dims = image_dimensions(mime, &bytes);
                index.items.insert(
                    id.clone(),
                    AssetRecord {
                        id: id.clone(),
                        sha256: fileio::digest(&bytes),
                        rel_path: rel_path.clone(),
                        original_name: id.clone(),
                        mime: mime.into(),
                        size,
                        original_size: size,
                        width: dims.map(|d| d.0),
                        height: dims.map(|d| d.1),
                        created_at_ms: fileio::mtime(&meta),
                        trashed_at_ms: None,
                    },
                );
                dirty = true;
            } else if importing.is_some_and(|ids| ids.contains(id.as_str())) {
                // Do not import a second copy over a corrupt, unindexed image.
                return Err(Error::conflict("图片库中同名图片的内容不匹配"));
            }
        }

        // Reconcile trashed files.
        for (id, path) in &discovered_trash {
            if discovered_active.contains_key(id) {
                continue;
            }
            let meta = path.symlink_metadata()?;
            let size = meta.len();
            let mtime = fileio::mtime(&meta);
            if let Some(rec) = index.items.get_mut(id) {
                if rec.size != size || rec.trashed_at_ms.is_none() {
                    rec.size = size;
                    rec.trashed_at_ms = Some(mtime);
                    dirty = true;
                }
            } else if let Ok(bytes) = fileio::read(path, IMAGE_LIMIT)
                && let Ok((mime, _)) = sniff_mime_and_ext(id, &bytes)
            {
                let dims = image_dimensions(mime, &bytes);
                let bucket = Local::now().format("%Y-%m").to_string();
                index.items.insert(
                    id.clone(),
                    AssetRecord {
                        id: id.clone(),
                        sha256: fileio::digest(&bytes),
                        rel_path: format!("{bucket}/{id}"),
                        original_name: id.clone(),
                        mime: mime.into(),
                        size,
                        original_size: size,
                        width: dims.map(|d| d.0),
                        height: dims.map(|d| d.1),
                        created_at_ms: mtime,
                        trashed_at_ms: Some(mtime),
                    },
                );
                dirty = true;
            } else if importing.is_some_and(|ids| ids.contains(id.as_str())) {
                // Do not import a second copy over a corrupt, unindexed image.
                return Err(Error::conflict("图片库中同名图片的内容不匹配"));
            }
        }

        if importing.is_none() && dirty && (assets_dir.try_exists()? || !index.items.is_empty()) {
            self.persist(&index)?;
        }
        Ok(index)
    }

    pub fn upload(
        &self,
        filename: &str,
        encoded: &str,
        original_size: Option<u64>,
    ) -> Result<Value> {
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
        let (_, ext) = sniff_mime_and_ext(filename, &raw)?;
        let sha256 = fileio::digest(&raw);
        let id = format!("{}.{ext}", &sha256[..16]);

        let mut index = self.sync()?;
        let (deduplicated, restored) =
            self.store_bytes(&mut index, filename, original_size, &raw, &id, sha256)?;
        if !deduplicated || restored {
            self.persist(&index)?;
        }
        let record = &index.items[&id];
        Ok(json!({
            "assetId": record.id,
            "relPath": record.rel_path,
            "markdownPath": format!("{ASSET_URI_PREFIX}{}", record.id),
            "mime": record.mime,
            "size": record.size,
            "originalSize": record.original_size,
            "width": record.width,
            "height": record.height,
            "deduplicated": deduplicated,
            "restored": restored,
        }))
    }

    pub(crate) fn bundle_asset(&self, id: &str) -> Result<(AssetRecord, Vec<u8>)> {
        let (_, bytes) = self.read(id, false)?;
        let record = self
            .index
            .read()
            .as_ref()
            .and_then(|index| index.items.get(id))
            .cloned()
            .ok_or_else(|| Error::missing("图片不存在"))?;
        Ok((record, bytes))
    }

    pub(crate) fn invalidate(&self) {
        *self.index.write() = None;
    }

    // Compute the complete new index without publishing any changes. The caller stages
    // bytes as they arrive, including the removal of a restored trash entry.
    pub(crate) fn prepare_assets<'a>(
        &self,
        ids: &BTreeSet<&str>,
        assets: impl Iterator<Item = Result<(&'a str, &'a str, Vec<u8>)>>,
        mut stage: impl FnMut(PathBuf, Option<&[u8]>) -> Result<()>,
    ) -> Result<(usize, usize)> {
        let mut index = self.load_synced(Some(ids))?;
        let (mut added, mut reused) = (0, 0);
        let bucket = Local::now().format("%Y-%m").to_string();
        for asset in assets {
            let (id, name, raw) = asset?;
            let sha = fileio::digest(&raw);
            if !is_valid_asset_id(id) || raw.len() > IMAGE_LIMIT || !sha.starts_with(&id[..16]) {
                return Err(Error::invalid("图片 ID 与哈希不匹配"));
            }
            if let Some(record) = index.items.get_mut(id) {
                if record.sha256 != sha || self.read_record(id, record, true)?.1 != raw {
                    return Err(Error::conflict("图片库中同名图片的内容不匹配"));
                }
                reused += 1;
                if record.trashed_at_ms.is_none() {
                    continue;
                }
                stage(self.trash_file_path(id)?, None)?;
                record.trashed_at_ms = None;
                record.rel_path = format!("{bucket}/{id}");
            } else {
                let record = Self::new_record(id, name, None, &raw, sha, format!("{bucket}/{id}"))?;
                index.items.insert(id.into(), record);
                added += 1;
            }
            let path = self.active_file_path(&format!("{bucket}/{id}"))?;
            if path.try_exists()? {
                return Err(Error::conflict("图片库中同名图片的内容不匹配"));
            }
            stage(path, Some(&raw))?;
        }
        let bytes = serde_json::to_vec_pretty(&index)?;
        if bytes.len() > MAX_BYTES {
            return Err(Error::invalid("图片索引过大"));
        }
        let path = self.index_path()?;
        if !path.try_exists()? || fileio::read(&path, MAX_BYTES)? != bytes {
            stage(path, Some(&bytes))?;
        }
        Ok((added, reused))
    }

    // Returns (deduplicated, restored). Caller publishes the updated index.
    fn store_bytes(
        &self,
        index: &mut AssetIndex,
        filename: &str,
        original_size: Option<u64>,
        raw: &[u8],
        id: &str,
        sha256: String,
    ) -> Result<(bool, bool)> {
        if let Some(existing) = index.items.get(id).cloned() {
            if existing.sha256 != sha256 {
                return Err(Error::conflict("图片哈希冲突"));
            }
            let restored = if existing.trashed_at_ms.is_some() {
                let trash_path = self.trash_file_path(id)?;
                let bucket = existing
                    .rel_path
                    .split_once('/')
                    .map(|(b, _)| b)
                    .filter(|b| is_valid_bucket(b))
                    .map(str::to_owned)
                    .unwrap_or_else(|| Local::now().format("%Y-%m").to_string());
                let rel_path = format!("{bucket}/{id}");
                let dir = security::ensure_dir(&self.base, &format!("{ASSETS_DIR}/{bucket}"))?;
                fileio::rename_new(&trash_path, &dir.join(id))?;
                if let Some(rec) = index.items.get_mut(id) {
                    rec.rel_path = rel_path;
                    rec.trashed_at_ms = None;
                }
                true
            } else {
                false
            };
            return Ok((true, restored));
        }

        let bucket = Local::now().format("%Y-%m").to_string();
        let dir = security::ensure_dir(&self.base, &format!("{ASSETS_DIR}/{bucket}"))?;
        let rel_path = format!("{bucket}/{id}");
        let record = Self::new_record(id, filename, original_size, raw, sha256, rel_path)?;
        fileio::atomic(&dir.join(id), raw, Publish::Create)?;
        index.items.insert(id.into(), record);
        Ok((false, false))
    }

    fn new_record(
        id: &str,
        filename: &str,
        original_size: Option<u64>,
        raw: &[u8],
        sha256: String,
        rel_path: String,
    ) -> Result<AssetRecord> {
        let (mime, _) = sniff_mime_and_ext(id, raw)?;
        let size = raw.len() as u64;
        let orig = original_size.unwrap_or(size).max(size);
        let dims = image_dimensions(mime, raw);
        Ok(AssetRecord {
            id: id.into(),
            sha256,
            rel_path: rel_path.clone(),
            original_name: sanitize_original_name(filename),
            mime: mime.into(),
            size,
            original_size: orig,
            width: dims.map(|d| d.0),
            height: dims.map(|d| d.1),
            created_at_ms: Local::now().timestamp_millis().max(0) as u64,
            trashed_at_ms: None,
        })
    }

    pub fn read(&self, id: &str, allow_trashed: bool) -> Result<(&'static str, Vec<u8>)> {
        if !is_valid_asset_id(id) {
            return Err(Error::invalid("图片 ID 无效"));
        }
        let cache = self.index.read();
        if let Some(rec) = cache.as_ref().and_then(|idx| idx.items.get(id)) {
            return self.read_record(id, rec, allow_trashed);
        }
        drop(cache);
        // A writer or another cold reader may have populated it while we waited.
        let mut cache = self.index.write();
        if !cache.as_ref().is_some_and(|idx| idx.items.contains_key(id)) {
            *cache = Some(self.load_synced(None)?);
        }
        let rec = cache
            .as_ref()
            .unwrap()
            .items
            .get(id)
            .ok_or_else(|| Error::missing("图片不存在"))?;
        self.read_record(id, rec, allow_trashed)
    }

    fn read_record(
        &self,
        id: &str,
        rec: &AssetRecord,
        allow_trashed: bool,
    ) -> Result<(&'static str, Vec<u8>)> {
        // Paths were reconciled from exact directory entries. Validate components
        // locally; fileio::read still rejects symlinks and non-regular files.
        let path = if rec.trashed_at_ms.is_some() {
            if !allow_trashed {
                return Err(Error::missing("图片已移入回收站"));
            }
            self.base.join(ASSET_TRASH_DIR).join(id)
        } else {
            let (bucket, name) = rec
                .rel_path
                .split_once('/')
                .filter(|(bucket, name)| is_valid_bucket(bucket) && *name == id)
                .ok_or_else(|| Error::invalid("图片路径无效"))?;
            self.base.join(ASSETS_DIR).join(bucket).join(name)
        };
        let bytes = fileio::read(&path, IMAGE_LIMIT)?;
        let (mime, _) = sniff_mime_and_ext(id, &bytes)?;
        Ok((mime, bytes))
    }

    pub fn data_url(&self, id: &str) -> Result<Value> {
        let (mime, data) = self.read(id, false)?;
        Ok(json!({
            "image": format!("data:{mime};base64,{}", STANDARD.encode(data))
        }))
    }

    pub(crate) fn summary(&self, refs: Option<&AssetReferences>) -> Result<Value> {
        let cache = self.index.read();
        if let Some(index) = cache.as_ref() {
            return Ok(build_summary(index, refs));
        }
        drop(cache);
        let index = self.sync()?;
        Ok(build_summary(&index, refs))
    }

    pub(crate) fn list(&self, refs: &AssetReferences) -> Result<Value> {
        let index = self.sync()?;
        let mut items: Vec<Value> = index
            .items
            .values()
            .map(|rec| {
                let live = refs
                    .live
                    .get(&rec.id)
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let trash_ref_count = refs.trash.get(&rec.id).copied().unwrap_or(0);
                let status = if rec.trashed_at_ms.is_some() {
                    "trashed"
                } else if !live.is_empty() || refs.snapshots.contains(&rec.id) {
                    "referenced"
                } else if trash_ref_count > 0 {
                    "trash_referenced"
                } else {
                    "unreferenced"
                };
                json!({
                    "id": rec.id,
                    "relPath": rec.rel_path,
                    "markdownPath": format!("{ASSET_URI_PREFIX}{}", rec.id),
                    "originalName": rec.original_name,
                    "mime": rec.mime,
                    "size": rec.size,
                    "originalSize": rec.original_size,
                    "width": rec.width,
                    "height": rec.height,
                    "createdAtMs": rec.created_at_ms,
                    "trashedAtMs": rec.trashed_at_ms,
                    "status": status,
                    "references": live,
                    "snapshotReferenced": refs.snapshots.contains(&rec.id),
                    "trashRefCount": trash_ref_count,
                })
            })
            .collect();
        items.sort_by_key(|v| {
            std::cmp::Reverse(
                v["trashedAtMs"]
                    .as_u64()
                    .or_else(|| v["createdAtMs"].as_u64())
                    .unwrap_or(0),
            )
        });
        let summary = build_summary(&index, Some(refs));
        Ok(json!({ "items": items, "summary": summary }))
    }

    fn move_to_trash(&self, index: &mut AssetIndex, id: &str) -> Result<u64> {
        let rec = index
            .items
            .get(id)
            .ok_or_else(|| Error::missing("图片不存在"))?
            .clone();
        if rec.trashed_at_ms.is_some() {
            return Ok(0);
        }
        let src = self.active_file_path(&rec.rel_path)?;
        security::ensure_dir(&self.base, ASSET_TRASH_DIR)?;
        let dst = self.trash_file_path(id)?;
        fileio::rename_new(&src, &dst)?;
        if let Some(parent) = src.parent() {
            let _ = fs::remove_dir(parent);
        }
        if let Some(entry) = index.items.get_mut(id) {
            entry.trashed_at_ms = Some(Local::now().timestamp_millis().max(0) as u64);
        }
        Ok(rec.size)
    }

    pub(crate) fn trash(
        &self,
        ids: &[String],
        refs: &AssetReferences,
        force: bool,
    ) -> Result<(usize, u64)> {
        if ids.is_empty() {
            return Err(Error::invalid("请选择要移入回收站的图片"));
        }
        for id in ids {
            if !is_valid_asset_id(id) {
                return Err(Error::invalid("图片 ID 无效"));
            }
        }
        let mut index = self.sync()?;
        if !force {
            for id in ids {
                if refs.contains(id) {
                    return Err(Error {
                        details: json!({ "assetId": id, "references": refs.live.get(id), "snapshotReferenced": refs.snapshots.contains(id) }),
                        ..Error::conflict(
                            "图片仍被文档或历史快照引用，移入回收站会导致图片无法显示",
                        )
                    });
                }
            }
        }
        let mut count = 0usize;
        let mut bytes = 0u64;
        for id in ids {
            if let Some(rec) = index.items.get(id)
                && rec.trashed_at_ms.is_none()
            {
                bytes += self.move_to_trash(&mut index, id)?;
                count += 1;
            }
        }
        if count > 0 {
            self.persist(&index)?;
        }
        Ok((count, bytes))
    }

    pub fn restore(&self, ids: &[String]) -> Result<usize> {
        if ids.is_empty() {
            return Err(Error::invalid("请选择要恢复的图片"));
        }
        for id in ids {
            if !is_valid_asset_id(id) {
                return Err(Error::invalid("图片 ID 无效"));
            }
        }
        let mut index = self.sync()?;
        let mut count = 0usize;
        for id in ids {
            let Some(rec) = index.items.get(id).cloned() else {
                return Err(Error::missing("图片不存在"));
            };
            if rec.trashed_at_ms.is_none() {
                continue;
            }
            let src = self.trash_file_path(id)?;
            let bucket = rec
                .rel_path
                .split_once('/')
                .map(|(b, _)| b)
                .filter(|b| is_valid_bucket(b))
                .map(str::to_owned)
                .unwrap_or_else(|| Local::now().format("%Y-%m").to_string());
            let rel_path = format!("{bucket}/{id}");
            let dir = security::ensure_dir(&self.base, &format!("{ASSETS_DIR}/{bucket}"))?;
            fileio::rename_new(&src, &dir.join(id))?;
            if let Some(entry) = index.items.get_mut(id) {
                entry.rel_path = rel_path;
                entry.trashed_at_ms = None;
            }
            count += 1;
        }
        if count > 0 {
            self.persist(&index)?;
        }
        Ok(count)
    }

    pub(crate) fn delete(&self, ids: &[String], refs: &AssetReferences) -> Result<(usize, u64)> {
        if ids.is_empty() {
            return Err(Error::invalid("请选择要彻底删除的图片"));
        }
        let mut index = self.sync()?;
        self.purge(&mut index, ids, refs)
    }

    fn purge(
        &self,
        index: &mut AssetIndex,
        ids: &[String],
        refs: &AssetReferences,
    ) -> Result<(usize, u64)> {
        // Validate the entire selection before unlinking even the first file.
        let mut paths = BTreeMap::new();
        for id in ids {
            let path = self.trash_file_path(id)?;
            let rec = index
                .items
                .get(id)
                .ok_or_else(|| Error::missing("图片不存在"))?;
            if rec.trashed_at_ms.is_none() {
                return Err(Error::conflict("请先将图片移入图片回收站后再彻底删除"));
            }
            if refs.contains(id) {
                return Err(Error {
                    details: json!({"assetId":id}),
                    ..Error::conflict(format!(
                        "图片 {id} 仍被活动文档、回收站文档或历史快照引用，已取消删除"
                    ))
                });
            }
            paths.insert(id, path);
        }
        let count = paths.len();
        let mut freed = 0;
        for (id, path) in paths {
            fs::remove_file(path)?;
            freed += index.items.remove(id).unwrap().size;
        }
        if count > 0 {
            self.persist(index)?;
        }
        Ok((count, freed))
    }

    pub(crate) fn cleanup(
        &self,
        mode: &str,
        exclude_ids: &BTreeSet<String>,
        refs: &AssetReferences,
    ) -> Result<(usize, u64)> {
        match mode {
            "trash_unreferenced" => self.recycle_orphans(refs, |id| !exclude_ids.contains(id)),
            "empty_trash" => {
                let mut index = self.sync()?;
                let targets: Vec<_> = index
                    .items
                    .values()
                    .filter(|rec| rec.trashed_at_ms.is_some() && !exclude_ids.contains(&rec.id))
                    .map(|rec| rec.id.clone())
                    .collect();
                self.purge(&mut index, &targets, refs)
            }
            _ => Err(Error::invalid("无效的图片清理模式")),
        }
    }

    pub(crate) fn recycle_orphans(
        &self,
        refs: &AssetReferences,
        selected: impl Fn(&str) -> bool,
    ) -> Result<(usize, u64)> {
        let mut index = self.sync()?;
        let targets: Vec<_> = index
            .items
            .values()
            .filter(|rec| {
                rec.trashed_at_ms.is_none() && selected(&rec.id) && !refs.contains(&rec.id)
            })
            .map(|rec| rec.id.clone())
            .collect();
        let mut bytes = 0;
        for id in &targets {
            bytes += self.move_to_trash(&mut index, id)?;
        }
        if !targets.is_empty() {
            self.persist(&index)?;
        }
        Ok((targets.len(), bytes))
    }
}

pub(crate) fn empty_summary() -> Value {
    build_summary(&AssetIndex::default(), None)
}

fn build_summary(index: &AssetIndex, refs: Option<&AssetReferences>) -> Value {
    let mut total_count = 0usize;
    let mut total_bytes = 0u64;
    let mut saved_bytes = 0u64;
    let mut referenced_count = 0usize;
    let mut unreferenced_count = 0usize;
    let mut unreferenced_bytes = 0u64;
    let mut trashed_count = 0usize;
    let mut trashed_bytes = 0u64;

    for rec in index.items.values() {
        total_count += 1;
        total_bytes += rec.size;
        saved_bytes += rec.original_size.saturating_sub(rec.size);
        if rec.trashed_at_ms.is_some() {
            trashed_count += 1;
            trashed_bytes += rec.size;
        } else if let Some(refs) = refs {
            if refs.live.contains_key(&rec.id) || refs.snapshots.contains(&rec.id) {
                referenced_count += 1;
            } else if !refs.trash.contains_key(&rec.id) {
                unreferenced_count += 1;
                unreferenced_bytes += rec.size;
            }
        }
    }

    json!({
        "totalCount": total_count,
        "totalBytes": total_bytes,
        "savedBytes": saved_bytes,
        "referencedCount": referenced_count,
        "unreferencedCount": unreferenced_count,
        "unreferencedBytes": unreferenced_bytes,
        "trashedCount": trashed_count,
        "trashedBytes": trashed_bytes,
        "offlineRoots": refs.is_some_and(|refs| refs.offline_roots),
    })
}
