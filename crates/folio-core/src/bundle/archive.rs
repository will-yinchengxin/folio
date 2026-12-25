use super::*;
use crate::{assets, fileio, registry, storage};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Write},
};
use zip::ZipArchive;

pub(super) fn invalid_zip(e: zip::result::ZipError) -> Error {
    Error::invalid(format!("无效的 ZIP 分享包：{e}"))
}

impl BundleAsset {
    pub(super) fn validate(&self, raw: &[u8]) -> Result<()> {
        if !assets::is_valid_asset_id(&self.asset_id)
            || self.sha256 != fileio::digest(raw)
            || !self.sha256.starts_with(&self.asset_id[..16])
            || self.mime != assets::sniff_mime_and_ext(&self.asset_id, raw)?.0
        {
            return Err(Error::invalid("集中图片 ID、格式或 SHA-256 不匹配"));
        }
        Ok(())
    }
}

// Never extract to a path supplied by ZIP. Verify the directory, then bind each
// manifest record to exactly one member before any target filesystem mutation.
fn directory(zip: &mut ZipArchive<File>) -> Result<BTreeMap<String, u64>> {
    if zip.len() > MAX_FILES {
        return Err(Error::too_large("分享包条目过多"));
    }
    let mut files = BTreeMap::new();
    let mut remaining = MAX_EXPANDED;
    for i in 0..zip.len() {
        let file = zip.by_index(i).map_err(invalid_zip)?;
        if file.enclosed_name().is_none()
            || file.is_symlink()
            || file.encrypted()
            || file.name_raw() != file.name().as_bytes()
        {
            return Err(Error::invalid("ZIP 路径或条目类型非法"));
        }
        relative(file.name().trim_end_matches('/'))?;
        remaining = remaining
            .checked_sub(file.size())
            .ok_or_else(|| Error::too_large("分享包解压大小超限"))?;
        if !file.is_dir() {
            files.insert(file.name().into(), file.size());
        }
    }
    Ok(files)
}

fn copy(zip: &mut ZipArchive<File>, name: &str, size: u64, out: &mut impl Write) -> Result<()> {
    let member = zip.by_name(name).map_err(invalid_zip)?;
    if io::copy(&mut member.take(size + 1), out)? != size {
        return Err(Error::invalid(format!("文件大小不匹配：{name}")));
    }
    Ok(())
}

fn validate_entry(
    entry: &BundleEntry,
    index: usize,
    files: &mut BTreeMap<String, u64>,
) -> Result<()> {
    if entry.entry_id != format!("entry-{index}")
        || entry.archive_prefix != format!("items/{index}")
        || entry.root.name.trim().is_empty()
        || (entry.kind == BundleKind::Root) != entry.rel_path.is_empty()
    {
        return Err(Error::invalid("清单项目无效"));
    }
    if !entry.rel_path.is_empty() {
        relative(&entry.rel_path)?;
    }
    if let Some(portable) = &entry.root.portable_path {
        let tail =
            home_suffix(portable).ok_or_else(|| Error::invalid("便携路径必须以用户主目录开头"))?;
        if !tail.is_empty() {
            external_tail(tail)?;
        }
    }
    let main = entry.rel_path.rsplit('/').next().unwrap_or_default();
    let mut found = false;
    for f in &entry.files {
        relative(&f.rel_path)?;
        if f.archive_path != storage::join(&entry.archive_prefix, &f.rel_path)
            || files.remove(&f.archive_path) != Some(f.size)
            || (f.kind == BundleFileKind::Document) != registry::lookup(&f.rel_path).is_some()
            || (f.kind == BundleFileKind::Document && f.size > fileio::MAX_BYTES as u64)
            || (entry.kind == BundleKind::File
                && f.rel_path != main
                && f.kind != BundleFileKind::RelativeAsset)
        {
            return Err(Error::invalid("清单文件路径、类型或大小不匹配"));
        }
        found |= f.rel_path == main;
    }
    if (entry.kind == BundleKind::File && !found) || entry.stats != BundleStats::count(&entry.files)
    {
        return Err(Error::invalid("清单缺少主文件或统计信息不一致"));
    }
    Ok(())
}

fn validate_images(zip: &mut ZipArchive<File>, entry: &BundleEntry) -> Result<()> {
    if !entry
        .files
        .iter()
        .any(|f| f.kind == BundleFileKind::RelativeAsset)
    {
        return Ok(());
    }
    let doc = entry
        .files
        .iter()
        .find(|f| f.kind == BundleFileKind::Document)
        .ok_or_else(|| Error::invalid("相对图片缺少引用文档"))?;
    let mut raw = vec![];
    if !storage::supports_images(&doc.rel_path) {
        return Err(Error::invalid("此文档类型不支持相对图片"));
    }
    extract(zip, doc, &mut raw)?;
    let text = fileio::decode(&raw)?;
    let references = export::images(&text)
        .map(|(_, path)| path)
        .collect::<std::collections::BTreeSet<_>>();
    for image in entry
        .files
        .iter()
        .filter(|f| f.kind == BundleFileKind::RelativeAsset)
    {
        if image.size > storage::IMAGE_LIMIT as u64 || !references.contains(&image.rel_path) {
            return Err(Error::invalid("单文件包包含超限或未引用的相对图片"));
        }
        raw.clear();
        extract(zip, image, &mut raw)?;
        storage::mime(&image.rel_path, &raw)?;
    }
    Ok(())
}

pub(crate) struct Bundle {
    pub(crate) manifest: BundleManifest,
    pub(super) zip: ZipArchive<File>,
    pub(super) path: PathBuf,
    pub(super) digest: String,
}

impl Bundle {
    pub(crate) fn open(source: BundleSource, home: &Path) -> Result<Self> {
        let BundleSource::Path { path } = source else {
            return Err(Error::invalid("暂存文件需由服务器解析"));
        };
        let path = expand(&path, home)?;
        let (file, digest, count) = zip_budget::snapshot(fileio::regular(&path)?)?;
        let mut zip = ZipArchive::new(file).map_err(invalid_zip)?;
        if zip.len() != count {
            return Err(Error::invalid("ZIP 成员数不一致"));
        }
        let mut files = directory(&mut zip)?;
        let size = files
            .remove("manifest.json")
            .filter(|s| *s <= MAX_MANIFEST)
            .ok_or_else(|| Error::invalid("缺少 manifest.json 或清单过大"))?;
        let mut raw = vec![];
        copy(&mut zip, "manifest.json", size, &mut raw)?;
        let manifest: BundleManifest = serde_json::from_slice(&raw)?;
        if manifest.schema_version != 1 || manifest.format != FORMAT || manifest.entries.is_empty()
        {
            return Err(Error::invalid("不支持该分享包格式或版本"));
        }
        for (n, entry) in manifest.entries.iter().enumerate() {
            validate_entry(entry, n, &mut files)?;
            if entry.kind == BundleKind::File {
                validate_images(&mut zip, entry)?;
            }
        }
        for asset in &manifest.assets {
            if !assets::is_valid_asset_id(&asset.asset_id)
                || asset.size > storage::IMAGE_LIMIT as u64
                || asset.archive_path != format!("assets/{}", asset.asset_id)
                || files.remove(&asset.archive_path) != Some(asset.size)
            {
                return Err(Error::invalid("集中图片 ID、路径或大小无效"));
            }
            Self::asset_bytes(&mut zip, asset)?;
        }
        if !files.is_empty() {
            return Err(Error::invalid("分享包包含未声明文件"));
        }
        Ok(Self {
            manifest,
            zip,
            path,
            digest,
        })
    }

    pub(super) fn asset_bytes(zip: &mut ZipArchive<File>, asset: &BundleAsset) -> Result<Vec<u8>> {
        let mut raw = vec![];
        copy(zip, &asset.archive_path, asset.size, &mut raw)?;
        asset.validate(&raw)?;
        Ok(raw)
    }
}

pub(super) fn extract(
    zip: &mut ZipArchive<File>,
    file: &BundleFile,
    out: &mut impl Write,
) -> Result<()> {
    copy(zip, &file.archive_path, file.size, out)
}
