//! Preserve references when import moves a subtree or resolves name conflicts.
use super::{
    plan::{Action, Destination, containing},
    *,
};
use crate::{fileio, metadata, registry, storage};
use regex::Regex;
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Default)]
pub(super) struct Links {
    // Ambiguous names stay untouched so the normal indexer can rank candidates.
    targets: BTreeMap<String, Option<String>>,
}

impl Links {
    pub(super) fn new(
        manifest: &BundleManifest,
        cfg: &WorkspaceConfig,
        files: &BTreeMap<String, Destination>,
    ) -> Result<Self> {
        let mut links = Self::default();
        for entry in &manifest.entries {
            for file in entry
                .files
                .iter()
                .filter(|f| f.kind == BundleFileKind::Document)
            {
                let dest = files
                    .get(&file.archive_path)
                    .ok_or_else(|| Error::invalid("缺少文件计划"))?;
                let original = match entry.kind {
                    BundleKind::File => entry.rel_path.clone(),
                    BundleKind::Folder => storage::join(&entry.rel_path, &file.rel_path),
                    BundleKind::Root => file.rel_path.clone(),
                };
                let Some(root) = containing(cfg, &dest.path) else {
                    continue;
                };
                let target = posix(
                    dest.path
                        .strip_prefix(&root.path)
                        .map_err(|_| Error::invalid("文件不在目标根"))?,
                )?;
                if original.contains('/') {
                    links.record(&original, &target);
                }
                links.record(
                    original.rsplit('/').next().unwrap_or_default(),
                    target.rsplit('/').next().unwrap_or_default(),
                );
            }
        }
        links.targets.retain(|name, replacement| {
            replacement
                .as_ref()
                .is_some_and(|new| new.to_lowercase() != *name)
        });
        Ok(links)
    }

    fn record(&mut self, original: &str, target: &str) {
        let stem = |name: &str| {
            name.rsplit_once('.')
                .map_or(name, |(stem, _)| stem)
                .to_string()
        };
        for (from, to) in [
            (original.to_string(), target.to_string()),
            (stem(original), stem(target)),
        ] {
            self.targets
                .entry(from.to_lowercase())
                .and_modify(|v| *v = None)
                .or_insert(Some(to));
        }
    }

    pub(super) fn rewrite(
        &self,
        raw: Vec<u8>,
        file: &BundleFile,
        files: &BTreeMap<String, Destination>,
    ) -> Result<Vec<u8>> {
        let text = std::str::from_utf8(&raw).map_err(|_| Error::invalid("文档编码无效"))?;
        let parent = file
            .archive_path
            .rsplit_once('/')
            .ok_or_else(|| Error::invalid("无效归档路径"))?
            .0;
        let mut changes = vec![];
        for (range, rel) in export::images(text) {
            if let Some(dest) = files.get(&storage::join(parent, &rel))
                && dest.action == Action::Rename
            {
                const ESCAPE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
                    .remove(b'.')
                    .remove(b'/')
                    .remove(b'-')
                    .remove(b'_');
                let new = Path::new(&rel).with_file_name(
                    dest.path
                        .file_name()
                        .ok_or_else(|| Error::invalid("缺少目标文件名"))?,
                );
                changes.push((
                    range,
                    percent_encoding::utf8_percent_encode(&posix(&new)?, ESCAPE).to_string(),
                ));
            }
        }
        if registry::lookup(&file.rel_path).is_some_and(registry::DocType::is_markdown)
            && !self.targets.is_empty()
            && text.contains("[[")
        {
            static LINK: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"\[\[([^\[\]\n|#]+)(?:[|#][^\[\]\n]*)?\]\]")
                    .expect("静态双链正则表达式")
            });
            let meta = metadata::parse(text);
            let mut links = meta.links.iter().peekable();
            let mut offset = 0;
            for (i, line) in text.split_inclusive('\n').enumerate() {
                if links.peek().is_some_and(|l| l.line_number == i + 1) {
                    let visible = metadata::inline(line);
                    for cap in LINK.captures_iter(&visible) {
                        let Some(m) = cap.get(1) else { continue };
                        let name = m.as_str().trim();
                        if links
                            .next_if(|l| l.line_number == i + 1 && l.target == name)
                            .is_some()
                            && let Some(Some(new)) = self
                                .targets
                                .get(&name.trim_start_matches("./").to_lowercase())
                        {
                            changes.push((offset + m.start()..offset + m.end(), new.clone()));
                        }
                    }
                }
                offset += line.len();
            }
        }
        if changes.is_empty() {
            return Ok(raw);
        }
        changes.sort_by_key(|(range, _)| range.start);
        let mut result = String::new();
        let mut start = 0;
        for (range, replacement) in changes {
            if range.start < start {
                continue;
            }
            result.push_str(&text[start..range.start]);
            result.push_str(&replacement);
            start = range.end;
        }
        result.push_str(&text[start..]);
        fileio::normalize(&result)?;
        Ok(result.into_bytes())
    }
}
