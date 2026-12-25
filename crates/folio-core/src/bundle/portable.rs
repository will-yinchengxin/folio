//! Single-document ZIP with ordinary relative links, independent of the v1 manifest.
use super::*;
use crate::{assets, fileio, metadata, storage};
use percent_encoding::percent_decode_str;
use std::{
    collections::{BTreeMap, BTreeSet, btree_map::Entry},
    fs::File,
    io::{Seek, Write},
    path::Component,
};
use zip::ZipWriter;

pub struct PortableExport {
    pub file: File,
    pub archive_bytes: u64,
    pub file_name: String,
    pub asset_count: usize,
    pub warning_count: usize,
}

// Use only URL-safe punctuation so the same destination works in Markdown and HTML.
fn clean_stem(name: &str) -> String {
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let mut clean = String::new();
    for ch in stem.trim_matches(['.', ' ']).chars() {
        if clean.len() >= 220 {
            break;
        }
        clean.push(if ch.is_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            ch
        } else {
            '_'
        });
    }
    if clean.is_empty() {
        "Folio".into()
    } else {
        clean
    }
}

#[derive(Default)]
struct Names(BTreeMap<String, usize>);

impl Names {
    fn reserve(&mut self, stem: &str, ext: &str) -> String {
        let base = format!("{stem}.{ext}").to_lowercase();
        loop {
            let n = self.0.entry(base.clone()).or_default();
            *n += 1;
            if *n == 1 {
                return format!("{stem}.{ext}");
            }
            let name = format!("{stem}-{n}.{ext}");
            if let Entry::Vacant(slot) = self.0.entry(name.to_lowercase()) {
                slot.insert(1);
                return name;
            }
        }
    }
}

#[derive(Ord, PartialOrd, Eq, PartialEq)]
enum Source {
    Asset(String),
    Local(PathBuf),
}

impl Source {
    fn resolve(parent: &Path, src: &str) -> Result<Self> {
        if src.starts_with(assets::ASSET_URI_PREFIX) {
            return assets::parse_asset_uri(src)
                .map(|id| Self::Asset(id.to_owned()))
                .ok_or_else(|| Error::invalid("图片 ID 无效"));
        }
        let path = percent_decode_str(src)
            .decode_utf8()
            .map_err(|_| Error::invalid("图片路径编码无效"))?;
        if storage::image_extension(&path).is_none() {
            return Err(Error::invalid("图片格式无效"));
        }
        // Normalize against the document's root-relative directory, never the host filesystem.
        let mut rel = parent.to_owned();
        for part in Path::new(path.as_ref()).components() {
            match part {
                Component::Normal(name) => rel.push(name),
                Component::CurDir => (),
                Component::ParentDir if rel.pop() => (),
                _ => return Err(Error::invalid("图片路径越界")),
            }
        }
        Ok(Self::Local(rel))
    }

    fn read(&self, snapshot: &Snapshot, assets: &AssetStore) -> Result<(String, String, Vec<u8>)> {
        match self {
            Self::Asset(id) => {
                let (asset, bytes) = export::read_asset(assets, id.clone())?;
                Ok((
                    clean_stem(&asset.original_name),
                    crate::registry::extension(id),
                    bytes,
                ))
            }
            Self::Local(path) => {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or_else(|| Error::invalid("图片名称无效"))?;
                let file = snapshot.open_image(path)?;
                let size = file.metadata()?.len();
                let bytes = export::read_relative_image(file, name, size)?;
                Ok((clean_stem(name), crate::registry::extension(name), bytes))
            }
        }
    }
}

// Backtick runs delimit a span only when their lengths match exactly.
// Probe soft breaks with the current container stack. A delimiter belonging
// to a new block (including a nested fence) cannot close an inline span.
fn code_span(rest: &str, width: usize, blocks: &metadata::MarkdownBlocks) -> Option<usize> {
    let mut offset = width;
    let mut continuation = None;
    for (index, line) in rest[width..].split_inclusive('\n').enumerate() {
        if index > 0 {
            let probe = continuation.get_or_insert_with(|| blocks.clone());
            let content = line.trim_end_matches(['\n', '\r']);
            if content.trim().is_empty()
                || metadata::heading_title(content).is_some()
                || !matches!(probe.line(content), metadata::MarkdownLine::Text)
            {
                break;
            }
        }
        let mut remaining = line;
        while let Some(start) = remaining.find('`') {
            let ticks = &remaining[start..];
            remaining = ticks.trim_start_matches('`');
            if ticks.len() - remaining.len() == width {
                return Some(offset + line.len() - remaining.len());
            }
        }
        offset += line.len();
    }
    None
}

// Work on a byte mask only. The ZIP writer copies every untouched byte from
// the original text, including the BOM, CRLFs and multi-byte characters.
fn scan_body(text: &str) -> String {
    let mut mask = text.as_bytes().to_vec();
    let mut blocks = metadata::MarkdownBlocks::default();
    let mut offset = metadata::body_start(text);
    mask[..offset].fill(b' ');
    let mut hidden_until = offset;
    for line in text[offset..].split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        let end = start + line.trim_end_matches(['\n', '\r']).len();
        if start >= hidden_until
            && matches!(blocks.line(&text[start..end]), metadata::MarkdownLine::Code)
        {
            mask[start..end].fill(b' ');
            continue;
        }
        let mut pos = start.max(hidden_until);
        while pos < end {
            let Some(next) = text[pos..end].find(['\\', '`', '<']) else {
                break;
            };
            pos += next;
            let rest = &text[pos..];
            let width = if let Some(comment) = rest.strip_prefix("<!--") {
                comment.find("-->").map_or(rest.len(), |i| i + 7)
            } else if rest.starts_with('`') {
                let ticks = rest.len() - rest.trim_start_matches('`').len();
                let Some(width) = code_span(rest, ticks, &blocks) else {
                    pos += ticks;
                    continue;
                };
                width
            } else {
                // Consume escaped punctuation in pairs so an even backslash
                // count leaves the following image marker active.
                if rest.starts_with("\\![") {
                    mask[pos + 1] = b' ';
                }
                pos += if rest.starts_with('\\')
                    && rest.as_bytes().get(1).is_some_and(u8::is_ascii_punctuation)
                {
                    2
                } else {
                    1
                };
                continue;
            };
            hidden_until = pos + width;
            for byte in &mut mask[pos..hidden_until] {
                if !matches!(*byte, b'\n' | b'\r') {
                    *byte = b' ';
                }
            }
            pos = hidden_until;
        }
    }
    String::from_utf8(mask).expect("only whole UTF-8 characters are masked")
}

pub(crate) struct Snapshot {
    #[cfg(unix)]
    dir: fileio::Directory,
    root: PathBuf,
    repository: bool,
    rel: String,
    text: String,
}

impl Snapshot {
    fn open_image(&self, rel: &Path) -> Result<File> {
        // Preserve exact case, repository exclusions and application bundle policy.
        // On Unix only the pinned descriptor is trusted for the actual open.
        let path = security::resolve(&self.root, &posix(rel)?, self.repository)?;
        security::safe_root(&path)?;
        #[cfg(unix)]
        return self.dir.regular(rel);
        #[cfg(not(unix))]
        fileio::regular(&path)
    }
}

pub(crate) fn snapshot(cfg: &WorkspaceConfig, id: &str, draft: Option<String>) -> Result<Snapshot> {
    let (root, path) = storage::locate(cfg, id, false)?;
    if !storage::supports_images(id) {
        return Err(Error::invalid("仅 Markdown 和文本笔记支持标准导出"));
    }
    let rel = storage::parts(id)?.1;
    #[cfg(unix)]
    let dir = fileio::Directory::open(&root.path)?;
    let text = match draft {
        Some(text) if text.len() > fileio::MAX_BYTES => {
            return Err(Error::too_large("文档正文超过 16 MiB"));
        }
        Some(text) => text,
        None => {
            #[cfg(unix)]
            let file = dir.regular(
                path.strip_prefix(&root.path)
                    .map_err(|_| Error::invalid("文档路径越界"))?,
            )?;
            #[cfg(not(unix))]
            let file = fileio::regular(&path)?;
            String::from_utf8(fileio::read_file(file, fileio::MAX_BYTES)?)
                .map_err(|_| Error::invalid("文件不是 UTF-8 文本"))?
        }
    };
    Ok(Snapshot {
        #[cfg(unix)]
        dir,
        root: root.path.clone(),
        repository: root.repository,
        rel: rel.into(),
        text,
    })
}

pub(crate) fn export_markdown(snapshot: Snapshot, assets: &AssetStore) -> Result<PortableExport> {
    let Snapshot { rel, text, .. } = &snapshot;
    let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    let parent = Path::new(parent);
    let stem = clean_stem(name);
    let mut file = tempfile::tempfile()?;
    let mut zip = ZipWriter::new(&file);
    let mut budget = export::Budget::default();
    let mut names = Names::default();
    let mut packed = BTreeMap::<Source, Option<String>>::new();
    let mut invalid = BTreeSet::new();
    let mut warning_count = 0;
    let mut output = String::with_capacity(text.len());
    let mut start = 0;
    let visible = scan_body(text);
    for range in export::image_sources(&visible) {
        let src = &text[range.clone()];
        if src != &visible[range.clone()] {
            continue;
        }
        if ["https://", "http://", "data:"].iter().any(|prefix| {
            src.get(..prefix.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        }) {
            continue;
        }
        let Ok(source) = Source::resolve(parent, src) else {
            invalid.insert(src);
            continue;
        };
        let member = match packed.entry(source) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let Ok((stem, ext, bytes)) = entry.key().read(&snapshot, assets) else {
                    entry.insert(None);
                    warning_count += 1;
                    continue;
                };
                let name = names.reserve(&stem, ext.trim_start_matches('.'));
                let member = format!("assets/{name}");
                budget.start(&mut zip, &member, bytes.len() as u64)?;
                zip.write_all(&bytes)?;
                if file.metadata()?.len() > MAX_ARCHIVE {
                    return Err(Error::too_large("压缩包超过 512 MiB"));
                }
                entry.insert(Some(member))
            }
        };
        let Some(member) = member else { continue };
        output.push_str(&text[start..range.start]);
        output.push_str("./");
        output.push_str(member);
        start = range.end;
    }
    output.push_str(&text[start..]);
    budget.start(&mut zip, &format!("{stem}.md"), output.len() as u64)?;
    zip.write_all(output.as_bytes())?;
    zip.finish().map_err(archive::invalid_zip)?;
    let archive_bytes = file.metadata()?.len();
    if archive_bytes > MAX_ARCHIVE {
        return Err(Error::too_large("压缩包超过 512 MiB"));
    }
    file.rewind()?;
    Ok(PortableExport {
        file,
        archive_bytes,
        file_name: format!("{stem}.zip"),
        asset_count: packed.values().flatten().count(),
        warning_count: warning_count + invalid.len(),
    })
}
