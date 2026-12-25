use super::*;
use crate::{assets, fileio, registry, storage, workspace::Root};
use percent_encoding::percent_decode_str;
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{self, Write},
    sync::LazyLock,
};
use tempfile::NamedTempFile;
use walkdir::WalkDir;
use zip::{ZipWriter, write::SimpleFileOptions};

static IMAGES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?im)(?:!\[[^\]\n]*\]\(\s*|^[ \t]*\[([^\]\n]+)\]:\s*|<img\b[^>]*?\s+src\s*=\s*)(?:<([^>]+)>|"([^"]+)"|'([^']+)'|((?:[^\s()>]|\([^()\n]*\))+))"#
    ).expect("静态图片正则表达式")
});

// Locate destinations before applying format-specific path and error policies.
pub(super) fn image_sources(text: &str) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
    static REFS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?").expect("静态图片引用正则表达式")
    });
    let mut labels = REFS
        .captures_iter(text)
        .filter_map(|c| {
            let full = c.get(0)?;
            if c.get(2).is_none() && text[full.end()..].starts_with('(') {
                return None;
            }
            c.get(2)
                .filter(|id| !id.as_str().is_empty())
                .or_else(|| c.get(1))
                .map(|m| m.as_str().trim().to_lowercase())
        })
        .collect::<BTreeSet<_>>();
    IMAGES.captures_iter(text).filter_map(move |caps| {
        if let Some(label) = caps.get(1)
            && !labels.remove(&label.as_str().trim().to_lowercase())
        {
            return None;
        }
        let m = caps.iter().skip(2).flatten().next()?;
        let src = m.as_str().split(['?', '#']).next()?;
        Some(m.start()..m.start() + src.len())
    })
}

pub(super) fn images(text: &str) -> impl Iterator<Item = (std::ops::Range<usize>, String)> + '_ {
    let visible = crate::metadata::visible_body(text);
    image_sources(&visible)
        .filter_map(|range| {
            let decoded = percent_decode_str(&visible[range.clone()])
                .decode_utf8()
                .ok()?;
            let path = decoded.strip_prefix("./").unwrap_or(&decoded);
            if relative(path).is_err() || storage::image_extension(path).is_none() {
                return None;
            }
            Some((range, path.to_owned()))
        })
        .collect::<Vec<_>>()
        .into_iter()
}

fn describe(root: &Root, home: &Path) -> Result<BundleRoot> {
    let portable_path = if !root.builtin
        && let Ok(rel) = root.path.strip_prefix(home)
    {
        Some(
            storage::join("~", &posix(rel)?)
                .trim_end_matches('/')
                .to_owned(),
        )
    } else {
        None
    };
    Ok(BundleRoot {
        original_id: root.id.clone(),
        name: root.name.clone(),
        builtin: root.builtin,
        read_only: root.read_only,
        portable_path,
        original_path: (!root.builtin).then(|| root.path.clone()),
    })
}

fn ignored(name: &str, repository: bool) -> bool {
    !security::allowed(name, repository) || name.eq_ignore_ascii_case("Thumbs.db")
}

struct Selection<'a> {
    root: &'a Root,
    path: PathBuf,
    rel: String,
    kind: BundleKind,
}

fn selections<'a>(
    cfg: &'a WorkspaceConfig,
    items: Vec<BundleExportItem>,
    warnings: &mut Vec<String>,
) -> Result<Vec<Selection<'a>>> {
    if items.is_empty() {
        return Err(Error::invalid("请选择导出项目"));
    }
    let mut selected = Vec::<Selection>::new();
    for item in items {
        let root = cfg.root(&item.root_id, false)?;
        let rel = item.rel_path.unwrap_or_default();
        if (item.kind == BundleKind::Root) != rel.is_empty() {
            return Err(Error::invalid("项目路径与类型不匹配"));
        }
        let path = if item.kind == BundleKind::File {
            let p = security::resolve(&root.path, &rel, root.repository)?;
            if !p.is_file() || ignored(rel.rsplit('/').next().unwrap_or_default(), false) {
                return Err(Error::invalid("请选择普通文件"));
            }
            p
        } else {
            security::folder(root, &rel, true)?
        };
        security::safe_root(&path)?;
        if selected.iter().any(|s| path.starts_with(&s.path)) {
            warnings.push(format!("已跳过重叠项目：{}", path.display()));
            continue;
        }
        selected.retain(|s| {
            let overlap = s.path.starts_with(&path);
            if overlap {
                warnings.push(format!("已合并重叠项目：{}", s.path.display()));
            }
            !overlap
        });
        selected.push(Selection {
            root,
            path,
            rel,
            kind: item.kind,
        });
    }
    Ok(selected)
}

pub(super) fn read_relative_image(file: File, rel: &str, size: u64) -> Result<Vec<u8>> {
    use std::io::Read;
    if size > storage::IMAGE_LIMIT as u64 {
        return Err(Error::too_large("相对图片超过 10 MiB"));
    }
    let mut bytes = vec![];
    file.take(size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size {
        return Err(Error::conflict("导出期间图片已变化"));
    }
    storage::mime(rel, &bytes)?;
    Ok(bytes)
}

pub(super) fn read_asset(assets: &AssetStore, id: String) -> Result<(BundleAsset, Vec<u8>)> {
    let (record, raw) = assets
        .bundle_asset(&id)
        .map_err(|e| Error::invalid(format!("无法读取集中图片 {id}：{e}")))?;
    let asset = BundleAsset {
        archive_path: format!("assets/{id}"),
        asset_id: id,
        sha256: record.sha256,
        mime: record.mime,
        original_name: record.original_name,
        width: record.width,
        height: record.height,
        size: raw.len() as u64,
    };
    asset.validate(&raw)?;
    Ok((asset, raw))
}

struct Writer<'a> {
    zip: ZipWriter<&'a mut File>,
    manifest: BundleManifest,
    ids: BTreeSet<String>,
    warnings: Vec<String>,
    budget: Budget,
}

#[derive(Default)]
pub(super) struct Budget {
    bytes: u64,
    count: usize,
}

impl Budget {
    pub(super) fn start(
        &mut self,
        zip: &mut ZipWriter<impl Write + io::Seek>,
        name: &str,
        size: u64,
    ) -> Result<()> {
        relative(name)?;
        if size > MAX_EXPANDED - self.bytes || self.count >= MAX_FILES {
            return Err(Error::too_large("分享包解压大小或文件数超限"));
        }
        self.count += 1;
        self.bytes += size;
        zip.start_file(
            name,
            SimpleFileOptions::default().large_file(size >= u32::MAX as u64),
        )
        .map_err(archive::invalid_zip)?;
        Ok(())
    }
}

impl Writer<'_> {
    fn start(&mut self, name: &str, size: u64) -> Result<()> {
        self.budget.start(&mut self.zip, name, size)
    }

    fn entry(&mut self, s: Selection, home: &Path, output: &Path) -> Result<()> {
        let n = self.manifest.entries.len();
        let prefix = format!("items/{n}");
        let base = if s.kind == BundleKind::File {
            s.path
                .parent()
                .ok_or_else(|| Error::invalid("缺少导出父目录"))?
        } else {
            &s.path
        };
        let repository = s.root.repository && base == s.root.path;
        let mut files = vec![];
        let mut extras = BTreeMap::new();
        let walker = WalkDir::new(&s.path)
            .follow_root_links(false)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| {
                e.depth() == 0
                    || security::safe_root(e.path()).is_ok()
                        && e.file_name()
                            .to_str()
                            .is_some_and(|name| !ignored(name, repository && e.depth() == 1))
            });
        for entry in walker {
            let entry = entry.map_err(|e| Error::io(e.to_string()))?;
            if entry.file_type().is_symlink() {
                self.warnings
                    .push(format!("已跳过符号链接：{}", entry.path().display()));
                continue;
            }
            if !entry.file_type().is_file() || entry.path() == output {
                continue;
            }
            let rel = posix(
                entry
                    .path()
                    .strip_prefix(base)
                    .map_err(|_| Error::invalid("路径超出导出范围"))?,
            )?;
            if registry::lookup(&rel).is_none() {
                if self.manifest.include_attachments || s.kind == BundleKind::File {
                    extras.entry(rel).or_insert(BundleFileKind::Attachment);
                }
                continue;
            }
            let raw = fileio::read(entry.path(), fileio::MAX_BYTES)?;
            let text = fileio::decode(&raw)?;
            self.ids.extend(assets::extract_asset_ids(&text));
            if storage::supports_images(&rel) {
                let parent = rel.rsplit_once('/').map_or("", |(p, _)| p);
                for (_, img) in images(&text) {
                    extras.insert(storage::join(parent, &img), BundleFileKind::RelativeAsset);
                }
            }
            let archive_path = storage::join(&prefix, &rel);
            self.start(&archive_path, raw.len() as u64)?;
            self.zip.write_all(&raw)?;
            files.push(BundleFile {
                rel_path: rel,
                archive_path,
                size: raw.len() as u64,
                kind: BundleFileKind::Document,
            });
        }
        for (rel, kind) in extras {
            let source = security::resolve(base, &rel, repository).and_then(|path| {
                security::safe_root(&path)?;
                fileio::regular(&path)
            });
            let mut file = match source {
                Ok(file) => file,
                Err(e) if kind == BundleFileKind::RelativeAsset => {
                    self.warnings.push(format!("无法打包相对图片 {rel}：{e}"));
                    continue;
                }
                Err(e) => return Err(e),
            };
            let size = file.metadata()?.len();
            let archive_path = storage::join(&prefix, &rel);
            if kind == BundleFileKind::RelativeAsset {
                let bytes = read_relative_image(file, &rel, size)?;
                self.start(&archive_path, size)?;
                self.zip.write_all(&bytes)?;
            } else {
                self.start(&archive_path, size)?;
                if io::copy(&mut file, &mut self.zip)? != size {
                    return Err(Error::conflict("导出期间文件已变化"));
                }
            }
            files.push(BundleFile {
                rel_path: rel,
                archive_path,
                size,
                kind,
            });
        }
        self.manifest.entries.push(BundleEntry {
            entry_id: format!("entry-{n}"),
            archive_prefix: prefix,
            kind: s.kind,
            root: describe(s.root, home)?,
            rel_path: s.rel,
            stats: BundleStats::count(&files),
            files,
        });
        Ok(())
    }

    fn finish(mut self, assets: &AssetStore, output_path: PathBuf) -> Result<BundleExportResult> {
        for id in std::mem::take(&mut self.ids) {
            let (asset, raw) = read_asset(assets, id)?;
            self.start(&asset.archive_path, asset.size)?;
            self.zip.write_all(&raw)?;
            self.manifest.assets.push(asset);
        }
        let manifest = serde_json::to_vec(&self.manifest)?;
        if manifest.len() as u64 > MAX_MANIFEST {
            return Err(Error::too_large("分享包清单过大"));
        }
        self.start("manifest.json", manifest.len() as u64)?;
        self.zip.write_all(&manifest)?;
        let file = self.zip.finish().map_err(archive::invalid_zip)?;
        file.sync_all()?;
        let summary = self.manifest.summary();
        Ok(BundleExportResult {
            output_path,
            entry_count: summary.entry_count,
            doc_count: summary.doc_count,
            file_count: summary.file_count,
            asset_count: summary.asset_count,
            total_bytes: summary.total_bytes,
            archive_bytes: file.metadata()?.len(),
            warnings: self.warnings,
        })
    }
}

pub(crate) fn export(
    cfg: &WorkspaceConfig,
    paths: &WorkspacePaths,
    assets: &AssetStore,
    home: &Path,
    request: BundleExportRequest,
) -> Result<BundleExportResult> {
    let output = expand(&request.output_path, home)?;
    if !output
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
        || output.is_dir()
    {
        return Err(Error::invalid("请选择 .folio.zip 或 .zip 文件"));
    }
    plan::check_access(cfg, paths, &output)?;
    let mut warnings = vec![];
    let items = selections(cfg, request.items, &mut warnings)?;
    if items.iter().any(|s| s.path == output) {
        return Err(Error::invalid("不能覆盖导出源文件"));
    }
    let mut tmp = NamedTempFile::new_in(
        output
            .parent()
            .ok_or_else(|| Error::invalid("缺少输出父目录"))?,
    )?;
    let mut writer = Writer {
        zip: ZipWriter::new(tmp.as_file_mut()),
        warnings,
        ids: BTreeSet::new(),
        budget: Budget::default(),
        manifest: BundleManifest {
            schema_version: 1,
            format: FORMAT.into(),
            created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            app_version: env!("CARGO_PKG_VERSION").into(),
            include_attachments: request.include_attachments.unwrap_or(true),
            entries: vec![],
            assets: vec![],
        },
    };
    for s in items {
        writer.entry(s, home, &output)?;
    }
    let result = writer.finish(assets, output.clone())?;
    if result.archive_bytes > MAX_ARCHIVE {
        return Err(Error::too_large("分享包超过 512 MiB"));
    }
    tmp.persist(output).map_err(|e| e.error)?;
    Ok(result)
}
