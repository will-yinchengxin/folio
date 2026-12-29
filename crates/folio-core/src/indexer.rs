use crate::{
    FolioError as Error, Result,
    assets::{self, AssetRef},
    fileio,
    metadata::{self, Metadata},
    registry, security,
    watcher::WorkspaceEvent,
    workspace::Root,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
};
use walkdir::WalkDir;

#[derive(Default, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    pub query: String,
    pub root_id: Option<String>,
    pub kind: Option<String>,
    pub ext: Option<String>,
    pub tag: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tasks {
    pub root_id: Option<String>,
    pub status: Option<String>,
    pub tag: Option<String>,
    pub query: Option<String>,
}

struct Entry {
    root: String,
    root_name: String,
    rel: String,
    name: String,
    kind: &'static str,
    ext: String,
    folded_path: String,
    text: String,
    folded: String,
    metadata: Metadata,
    version: String,
}
impl Entry {
    fn node(&self, id: &str) -> Value {
        json!({"type":"file","rootId":self.root,"relPath":self.rel,"name":self.name,"docId":id,"kind":self.kind,"ext":self.ext})
    }
    fn candidate(&self, id: &str) -> Value {
        json!({"docId":id,"name":self.name,"rootName":self.root_name,"relPath":self.rel})
    }
    fn rank(&self, query: &str, path_match: bool) -> u8 {
        let name = self.folded_path.rsplit('/').next().unwrap();
        if query.is_empty() || name == query || name.strip_suffix(&self.ext) == Some(query) {
            0
        } else if name.starts_with(query) {
            1
        } else if name.contains(query) {
            2
        } else if path_match {
            3
        } else {
            4
        }
    }
    fn snippets(&self, words: &[&str]) -> (Vec<Value>, bool) {
        let mut title = "";
        let mut matches = vec![];
        for (i, (line, folded)) in self.text.lines().zip(self.folded.lines()).enumerate() {
            if let Some(heading) = metadata::heading_title(line) {
                title = heading;
            }
            if words.iter().any(|s| folded.contains(s)) {
                if matches.len() == 8 {
                    return (matches, true);
                }
                matches.push(json!({"lineNumber":i+1,"line":line.chars().take(1000).collect::<String>(),"sectionTitle":title.chars().take(256).collect::<String>()}));
            }
        }
        (matches, false)
    }
}

#[derive(Default)]
pub struct WorkspaceIndex {
    docs: BTreeMap<String, Entry>,
    folders: BTreeSet<String>,
    online: BTreeSet<String>,
    incomplete: HashMap<String, BTreeSet<PathBuf>>,
    tags: BTreeMap<String, BTreeSet<String>>,
    names: HashMap<String, BTreeSet<String>>,
    incoming: HashMap<String, BTreeSet<String>>,
}
fn stem(name: &str) -> String {
    let path = Path::new(name);
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or(name);
    if registry::lookup(name).is_some() {
        name.rsplit_once('.').unwrap().0.to_lowercase()
    } else {
        name.to_lowercase()
    }
}
fn update_set(set: &mut BTreeSet<String>, id: &str, add: bool) {
    if add {
        set.insert(id.to_owned());
    } else {
        set.remove(id);
    }
}

// Destructive operations cannot rely on the best-effort, debounced index.
// Walk the entire allowed tree (no index depth limit), without following links.
pub(crate) fn scan_asset_documents(
    start: &Path,
    root: Option<&Root>,
    mut collect: impl FnMut(&Path, &str, String),
) -> Result<()> {
    let walk = WalkDir::new(start)
        .follow_root_links(false)
        .into_iter()
        .filter_entry(|e| {
            root.is_none_or(|r| {
                e.depth() == 0
                    || e.file_name()
                        .to_str()
                        .is_none_or(|name| security::allowed(name, r.repository && e.depth() == 1))
            })
        });
    for entry in walk {
        let entry = entry.map_err(|e| Error::conflict(format!("无法遍历图片引用目录：{e}")))?;
        if entry.depth() == 0
            && (entry.file_type().is_symlink() || (root.is_some() && !entry.file_type().is_dir()))
        {
            return Err(Error::conflict("图片引用扫描路径已变更"));
        }
        let name = entry
            .file_name()
            .to_str()
            .ok_or_else(|| Error::conflict("无法解码图片引用路径"))?;
        if !entry.file_type().is_file() || registry::lookup(name).is_none() {
            continue;
        }
        let text = fileio::read(entry.path(), fileio::MAX_BYTES)
            .and_then(|raw| fileio::decode(&raw))
            .map_err(|e| Error::conflict(format!("无法核实「{name}」中的图片引用：{e}")))?;
        for asset in assets::extract_asset_ids(&text) {
            collect(entry.path(), name, asset);
        }
    }
    Ok(())
}

pub(crate) fn collect_strict_asset_references(
    roots: &[Root],
) -> Result<BTreeMap<String, Vec<AssetRef>>> {
    let mut refs = BTreeMap::<String, Vec<AssetRef>>::new();
    for root in roots {
        scan_asset_documents(&root.path, Some(root), |path, name, asset| {
            let rel = path.strip_prefix(&root.path).unwrap().to_string_lossy();
            refs.entry(asset).or_default().push(AssetRef {
                doc_id: format!("{}:{rel}", root.id),
                name: name.into(),
                root_name: root.name.clone(),
                rel_path: rel.into_owned(),
            });
        })?;
    }
    Ok(refs)
}

impl WorkspaceIndex {
    fn edges(&mut self, id: &str, e: &Entry, add: bool) {
        for tag in &e.metadata.tags {
            let ids = self.tags.entry(tag.clone()).or_default();
            update_set(ids, id, add);
            if ids.is_empty() {
                self.tags.remove(tag);
            }
        }
        let key = stem(&e.name);
        let ids = self.names.entry(key.clone()).or_default();
        update_set(ids, id, add);
        if ids.is_empty() {
            self.names.remove(&key);
        }
        for l in &e.metadata.links {
            let key = stem(&l.target);
            let ids = self.incoming.entry(key.clone()).or_default();
            update_set(ids, id, add);
            if ids.is_empty() {
                self.incoming.remove(&key);
            }
        }
    }
    fn drop_doc(&mut self, id: &str) {
        if let Some(e) = self.docs.remove(id) {
            self.edges(id, &e, false)
        }
    }
    pub fn unmount(&mut self, root: &str) {
        let prefix = format!("{root}:");
        self.online.remove(root);
        self.incomplete.remove(root);
        self.folders.retain(|id| !id.starts_with(&prefix));
        for id in self
            .docs
            .keys()
            .filter(|id| id.starts_with(&prefix))
            .cloned()
            .collect::<Vec<_>>()
        {
            self.drop_doc(&id)
        }
    }
    pub fn update_root_name(&mut self, root: &Root) {
        for entry in self.docs.values_mut().filter(|e| e.root == root.id) {
            entry.root_name.clone_from(&root.name);
        }
    }
    // Scans decode lazily after the version check. Saves already have normalized text.
    pub(crate) fn index_document(
        &mut self,
        root: &Root,
        rel: &str,
        id: String,
        version: String,
        load: impl FnOnce() -> (String, u64),
        events: Option<&mut Vec<WorkspaceEvent>>,
    ) -> bool {
        if self.docs.get(&id).is_some_and(|old| old.version == version) {
            return false;
        }
        let added = !self.docs.contains_key(&id);
        self.drop_doc(&id);
        let (text, mtime) = load();
        let kind = registry::lookup(rel).unwrap().kind;
        let entry = Entry {
            root: root.id.clone(),
            root_name: root.name.clone(),
            rel: rel.into(),
            name: rel.rsplit('/').next().unwrap().into(),
            ext: registry::extension(rel),
            kind,
            folded_path: rel.to_lowercase(),
            folded: text.to_lowercase(),
            metadata: metadata::for_index(&text, kind),
            text,
            version: version.clone(),
        };
        self.edges(&id, &entry, true);
        if let Some(events) = events {
            events.push(WorkspaceEvent::doc(&root.id, &id, Some((version, mtime))));
        }
        self.docs.insert(id, entry);
        added
    }
    // Walk only the affected subtree. Do not follow symlinks (including
    // the start of a walk), and compare content hashes before emitting.
    pub fn refresh(&mut self, r: &Root, rel: &str) -> Vec<WorkspaceEvent> {
        let mut events = vec![];
        self.scan(r, rel, Some(&mut events));
        events
    }
    pub(crate) fn scan(&mut self, r: &Root, rel: &str, events: Option<&mut Vec<WorkspaceEvent>>) {
        self.scan_after_probe(r, rel, security::online(&r.path), events);
    }
    fn scan_after_probe(
        &mut self,
        r: &Root,
        rel: &str,
        online: bool,
        mut events: Option<&mut Vec<WorkspaceEvent>>,
    ) {
        let key = format!("{}:{rel}", r.id);
        let prefix = if rel.is_empty() {
            key.clone()
        } else {
            format!("{key}/")
        };
        let mut docs: BTreeSet<_> = self
            .docs
            .range(prefix.clone()..)
            .map(|(id, _)| id)
            .take_while(|id| id.starts_with(&prefix))
            .cloned()
            .collect();
        let mut dirs: BTreeSet<_> = self
            .folders
            .range(prefix.clone()..)
            .take_while(|id| id.starts_with(&prefix))
            .cloned()
            .collect();
        if self.docs.contains_key(&key) {
            docs.insert(key.clone());
        }
        if self.folders.contains(&key) {
            dirs.insert(key);
        }
        let mut changed = online != self.online.contains(&r.id);
        update_set(&mut self.online, &r.id, online);
        const MAX_DEPTH: usize = 128;
        let depth = Path::new(rel).components().count();
        let mut failed = BTreeSet::new();
        let start = if !online {
            failed.insert(PathBuf::new());
            None
        } else if depth > MAX_DEPTH {
            failed.insert(Path::new(rel).components().take(MAX_DEPTH).collect());
            None
        } else if rel.is_empty() {
            Some(r.path.clone())
        } else {
            match security::resolve(&r.path, rel, r.repository) {
                Ok(path) => Some(path),
                // A forbidden symlink or a case-only rename no longer belongs in the index.
                Err(e) if e.status() == 400 => None,
                Err(_) => {
                    failed.insert(PathBuf::from(rel));
                    None
                }
            }
        };
        if let Some(start) = start {
            let walk = WalkDir::new(&start)
                .follow_root_links(false)
                .max_depth(MAX_DEPTH - depth)
                .into_iter()
                .filter_entry(|e| {
                    e.path() == r.path
                        || e.file_name().to_str().is_some_and(|s| {
                            security::allowed(s, r.repository && e.path().parent() == Some(&r.path))
                        })
                });
            for item in walk {
                let item = match item {
                    Ok(item) => item,
                    // A missing subtree only confirms deletion while its mount is online.
                    // Losing the mount after the initial probe must preserve the index.
                    Err(e)
                        if e.depth() == 0
                            && e.io_error()
                                .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                            && matches!(start.try_exists(), Ok(false)) =>
                    {
                        if !security::online(&r.path) {
                            changed |= self.online.remove(&r.id);
                            failed.insert(PathBuf::new());
                        } else if rel.is_empty() {
                            failed.insert(PathBuf::new());
                        }
                        continue;
                    }
                    Err(e) => {
                        let path = e
                            .path()
                            .and_then(|p| p.strip_prefix(&r.path).ok())
                            .unwrap_or(Path::new(rel));
                        failed.insert(path.to_owned());
                        continue;
                    }
                };
                let Some(path) = item
                    .path()
                    .strip_prefix(&r.path)
                    .ok()
                    .and_then(Path::to_str)
                else {
                    continue;
                };
                if path.is_empty() {
                    continue;
                }
                let id = format!("{}:{path}", r.id);
                if item.file_type().is_dir() {
                    if depth + item.depth() >= MAX_DEPTH {
                        failed.insert(PathBuf::from(path));
                    }
                    dirs.remove(&id);
                    changed |= self.folders.insert(id);
                    continue;
                }
                if !item.file_type().is_file() || registry::lookup(path).is_none() {
                    continue;
                }
                docs.remove(&id);
                let raw = fileio::read(item.path(), fileio::MAX_BYTES);
                if raw.as_ref().is_err_and(|e| e.status() != 400) {
                    failed.insert(PathBuf::from(path));
                    if self.docs.contains_key(&id) {
                        continue;
                    }
                }
                let version = raw.as_ref().map(|b| fileio::digest(b)).unwrap_or_default();
                let notify = events.is_some();
                changed |= self.index_document(
                    r,
                    path,
                    id,
                    version,
                    || {
                        let text = raw.and_then(|b| fileio::decode(&b)).unwrap_or_default();
                        let mtime = if notify {
                            item.metadata()
                                .map(|m| fileio::mtime(&m))
                                .unwrap_or_default()
                        } else {
                            0
                        };
                        (text, mtime)
                    },
                    events.as_deref_mut(),
                );
            }
        }
        if !failed.is_empty() {
            let confirmed = |id: &String| {
                let path = Path::new(&id[r.id.len() + 1..]);
                !path.ancestors().any(|p| failed.contains(p))
            };
            docs.retain(confirmed);
            dirs.retain(confirmed);
        }
        let incomplete = self.incomplete.entry(r.id.clone()).or_default();
        let was_complete = incomplete.is_empty();
        incomplete.retain(|path| !path.starts_with(rel));
        incomplete.extend(failed);
        changed |= was_complete != incomplete.is_empty();
        changed |= !docs.is_empty() || !dirs.is_empty();
        for id in dirs {
            self.folders.remove(&id);
        }
        for id in docs {
            self.drop_doc(&id);
            if let Some(events) = &mut events {
                events.push(WorkspaceEvent::doc(&r.id, &id, None));
            }
        }
        if changed && let Some(events) = events {
            events.push(WorkspaceEvent::tree(Some(&r.id)))
        }
    }
    pub fn default_doc<'a>(&'a self, roots: &[Root], preferred: Option<&str>) -> Option<&'a str> {
        for id in preferred.into_iter().chain([crate::workspace::LEGACY]) {
            if let Some((k, _)) = self.docs.get_key_value(id) {
                return Some(k);
            }
        }
        roots.iter().find_map(|r| {
            self.docs
                .iter()
                .find(|(_, d)| d.root == r.id)
                .map(|(id, _)| id.as_str())
        })
    }
    pub fn tree(&self, roots: &[Root]) -> (Vec<Value>, Vec<Value>) {
        roots.iter().map(|r| self.root_tree(r)).unzip()
    }
    fn root_tree(&self, r: &Root) -> (Value, Value) {
        let mut root = json!(r);
        root["exists"] = json!(self.online.contains(&r.id));
        let prefix = format!("{}:", r.id);
        // Build bottom-up in reverse path order so every child is already in
        // its bucket. Reverse once per directory to put folders before files.
        let mut by_parent: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
        let mut count = 0;
        for (id, d) in self.docs.iter().rev().filter(|(_, d)| d.root == r.id) {
            count += 1;
            let parent = d.rel.rsplit_once('/').map_or("", |x| x.0);
            by_parent.entry(parent).or_default().push(d.node(id));
        }
        let mut folders = 0;
        for id in self.folders.iter().rev() {
            let Some(rel) = id.strip_prefix(&prefix) else {
                continue;
            };
            folders += 1;
            let (parent, name) = rel.rsplit_once('/').unwrap_or(("", rel));
            let mut children = by_parent.remove(rel).unwrap_or_default();
            children.reverse();
            let mut node = json!({"type":"folder","name":name,"rootId":r.id,"relPath":rel});
            node["children"] = Value::Array(children);
            by_parent.entry(parent).or_default().push(node);
        }
        let mut children = by_parent.remove("").unwrap_or_default();
        children.reverse();
        let mut tree = root.clone();
        tree["type"] = json!("root");
        tree["rootId"] = json!(r.id);
        tree["children"] = Value::Array(children);
        tree["fileCount"] = json!(count);
        tree["folderCount"] = json!(folders);
        tree["truncated"] = json!(
            self.incomplete
                .get(&r.id)
                .is_some_and(|paths| !paths.is_empty())
        );
        (root, tree)
    }
    pub fn tags(&self, root: Option<&str>) -> Vec<Value> {
        let mut groups = vec![];
        for (tag, ids) in &self.tags {
            let ids: Vec<_> = ids
                .iter()
                .filter(|id| root.is_none_or(|r| self.docs[*id].root == r))
                .collect();
            if !ids.is_empty() {
                groups.push(json!({"tag":tag,"count":ids.len(),"docIds":ids}));
            }
        }
        groups.sort_by_key(|g| std::cmp::Reverse(g["count"].as_u64()));
        groups
    }
    pub fn tasks(&self, roots: &[Root], filters: &Tasks) -> Result<Value> {
        let status = match filters.status.as_deref() {
            None | Some("" | "all") => None,
            Some("open") => Some(false),
            Some("done") => Some(true),
            _ => return Err(Error::invalid("无效的任务状态筛选")),
        };
        let query = filters.query.as_deref().unwrap_or("").to_lowercase();
        let words: Vec<_> = query.split_whitespace().collect();
        let tag = filters
            .tag
            .as_deref()
            .map(|tag| tag.trim_start_matches('#'));
        const LIMIT: usize = 500;
        let mut matches = BTreeMap::new();
        let mut total = 0usize;
        let (mut open_count, mut done_count) = (0, 0);
        for (id, doc) in &self.docs {
            if doc.kind != "markdown"
                || filters
                    .root_id
                    .as_ref()
                    .is_some_and(|root| *root != doc.root)
                || tag.is_some_and(|tag| !doc.metadata.tags.contains(tag))
            {
                continue;
            }
            // The folded relative path also contains the file name.
            let task_words: Vec<_> = words
                .iter()
                .filter(|word| !doc.folded_path.contains(**word))
                .collect();
            for task in &doc.metadata.tasks {
                if !task_words.is_empty() {
                    let text = task.text.to_lowercase();
                    let section = task.section_title.to_lowercase();
                    if !task_words
                        .iter()
                        .all(|word| text.contains(**word) || section.contains(**word))
                    {
                        continue;
                    }
                }
                if task.checked {
                    done_count += 1;
                } else {
                    open_count += 1;
                }
                if status.is_none_or(|checked| checked == task.checked) {
                    let key = (task.checked, &doc.root_name, &doc.rel, task.line_number, id);
                    total += 1;
                    if matches.len() == LIMIT {
                        if matches
                            .last_key_value()
                            .is_some_and(|(last, _)| *last <= key)
                        {
                            continue;
                        }
                        matches.pop_last();
                    }
                    matches.insert(key, (doc, task));
                }
            }
        }
        let read_only: HashMap<_, _> = roots
            .iter()
            .map(|root| (&root.id, root.read_only))
            .collect();
        let items: Vec<_> = matches.into_iter().map(|((_, _, _, _, id), (doc, task))| json!({
            "docId": id, "name": doc.name, "rootId": doc.root, "rootName": doc.root_name, "relPath": doc.rel,
            "lineNumber": task.line_number, "checked": task.checked, "text": task.text,
            "sectionTitle": task.section_title.as_ref(), "readOnly": read_only.get(&doc.root).copied().unwrap_or(true),
        })).collect();
        Ok(
            json!({"total": total, "openCount": open_count, "doneCount": done_count, "truncated": total > LIMIT, "items": items}),
        )
    }
    pub fn search(&self, s: &Search) -> Value {
        const LIMIT: usize = 60;
        let folded = s.query.trim().to_lowercase();
        let words: BTreeSet<_> = folded.split_whitespace().collect();
        let words: Vec<_> = words.into_iter().collect();
        let ext = s
            .ext
            .as_ref()
            .map(|e| format!(".{}", e.trim_start_matches('.').to_lowercase()));
        let mut ranked = BTreeMap::new();
        let (mut total, mut hits) = (0usize, 0usize);
        for (id, d) in &self.docs {
            if s.root_id.as_ref().is_some_and(|r| *r != d.root)
                || s.kind.as_deref().is_some_and(|k| k != d.kind)
                || ext.as_ref().is_some_and(|e| *e != d.ext)
                || s.tag
                    .as_ref()
                    .is_some_and(|t| !d.metadata.tags.contains(t.trim_start_matches('#')))
            {
                continue;
            }
            let mut path = !words.is_empty();
            let mut count = 0usize;
            if !words.iter().all(|&word| {
                let in_path = d.folded_path.contains(word);
                path &= in_path;
                let occurrences = d.folded.matches(word).count();
                count += occurrences;
                in_path || occurrences > 0
            }) {
                continue;
            }
            total += 1;
            hits += count;
            let key = (d.rank(&folded, path), std::cmp::Reverse(count), &d.rel, id);
            ranked.insert(key, (d, path, count));
            if ranked.len() > LIMIT {
                ranked.pop_last();
            }
        }
        let mut truncated = total > LIMIT;
        let mut results = Vec::with_capacity(ranked.len());
        for ((_, _, _, id), (d, path, count)) in ranked {
            let (matches, more) = if count > 0 {
                d.snippets(&words)
            } else {
                (vec![], false)
            };
            truncated |= more;
            let mut result = d.node(id);
            result["rootName"] = json!(d.root_name);
            result["filenameMatch"] = json!(path);
            result["matchCount"] = json!(count);
            result["matches"] = Value::Array(matches);
            results.push(result);
        }
        json!({"query":s.query,"totalDocs":total,"totalMatches":hits,"truncated":truncated,"results":results})
    }
    fn candidates(&self, target: &str, from: Option<&str>) -> Vec<(u8, &str)> {
        let target = target
            .split(['|', '#'])
            .next()
            .unwrap_or("")
            .trim()
            .trim_start_matches("./")
            .to_lowercase();
        let src = from.and_then(|id| self.docs.get(id));
        let mut found = vec![];
        for id in self.names.get(&stem(&target)).into_iter().flatten() {
            let d = &self.docs[id];
            let parent = |p: &str| Path::new(p).parent().unwrap_or(Path::new("")).to_path_buf();
            let mut score = 2;
            if let Some(s) = src
                && s.root == d.root
            {
                score = if parent(&s.rel) == parent(&d.rel) {
                    0
                } else {
                    1
                }
            }
            let path = if target.contains('/') {
                d.folded_path.as_str()
            } else {
                d.folded_path.rsplit('/').next().unwrap_or_default()
            };
            if path == target || path.strip_suffix(&d.ext) == Some(&target) {
                found.push((score, id.as_str()))
            }
        }
        found.sort_unstable();
        found
    }
    fn unique<'a>(ids: &[(u8, &'a str)]) -> Option<&'a str> {
        let &(score, id) = ids.first()?;
        ids.get(1).is_none_or(|i| i.0 != score).then_some(id)
    }
    pub fn resolve(&self, target: &str, from: Option<&str>) -> Value {
        let ids = self.candidates(target, from);
        let candidates: Vec<_> = ids
            .iter()
            .map(|(_, id)| self.docs[*id].candidate(id))
            .collect();
        json!({"resolvedDocId":Self::unique(&ids),"candidates":candidates})
    }
    pub fn has_offline_roots(&self, roots: &[Root]) -> bool {
        roots.iter().any(|r| !self.online.contains(&r.id))
    }
    pub fn asset_references(&self) -> BTreeMap<String, Vec<AssetRef>> {
        let mut refs: BTreeMap<String, Vec<AssetRef>> = BTreeMap::new();
        for (doc_id, entry) in &self.docs {
            for asset_id in assets::extract_asset_ids(&entry.text) {
                refs.entry(asset_id).or_default().push(AssetRef {
                    doc_id: doc_id.clone(),
                    name: entry.name.clone(),
                    root_name: entry.root_name.clone(),
                    rel_path: entry.rel.clone(),
                });
            }
        }
        refs
    }
    pub fn backlinks(&self, id: &str) -> Vec<Value> {
        let mut out = vec![];
        let Some(target) = self.docs.get(id) else {
            return out;
        };
        for source in self.incoming.get(&stem(&target.name)).into_iter().flatten() {
            let d = &self.docs[source];
            let mut lines = d.text.lines();
            let mut last = 0;
            for link in &d.metadata.links {
                if link.line_number != last
                    && Self::unique(&self.candidates(&link.target, Some(source))) == Some(id)
                {
                    let mut item = d.candidate(source);
                    item["lineNumber"] = json!(link.line_number);
                    item["line"] = json!(
                        lines
                            .nth(link.line_number - last - 1)
                            .unwrap_or_default()
                            .chars()
                            .take(240)
                            .collect::<String>()
                    );
                    last = link.line_number;
                    out.push(item);
                    if out.len() == 200 {
                        return out;
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn root_disappearing_after_probe_preserves_index_until_reconnected() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let path = base.join("mount");
        fs::create_dir_all(path.join("folder")).unwrap();
        fs::write(path.join("folder/note.md"), "# Note").unwrap();
        let root: Root = serde_json::from_value(json!({
            "id":"r", "name":"Mount", "path":path, "readOnly":false
        }))
        .unwrap();
        let mut index = WorkspaceIndex::default();
        index.refresh(&root, "");
        let online = security::online(&path);
        assert!(online);
        assert!(index.docs.contains_key("r:folder/note.md"));

        fs::rename(&path, base.join("offline")).unwrap();
        let mut events = vec![];
        index.scan_after_probe(&root, "", online, Some(&mut events));
        assert!(!events.iter().any(|e| e.kind == "doc_deleted"));
        assert!(index.docs.contains_key("r:folder/note.md"));
        assert!(index.folders.contains("r:folder"));
        assert!(index.incomplete["r"].contains(Path::new("")));
        assert!(index.has_offline_roots(std::slice::from_ref(&root)));

        fs::rename(base.join("offline"), &path).unwrap();
        index.refresh(&root, "");
        assert!(index.incomplete["r"].is_empty());
        fs::remove_file(path.join("folder/note.md")).unwrap();
        let events = index.refresh(&root, "folder/note.md");
        assert!(events.iter().any(|e| e.kind == "doc_deleted"));
        assert!(!index.docs.contains_key("r:folder/note.md"));
    }
}
