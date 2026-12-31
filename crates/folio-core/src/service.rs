use crate::{
    DocumentDto, ExternalFileEntry, FolioError as Error, Result, WorkspaceConfig, WorkspaceEvent,
    WorkspacePaths,
    assets::{self, AssetReferences, AssetStore},
    bundle::{
        self, Bundle, BundleEntryTargetRequest, BundleExportRequest, BundleSource, ConflictPolicy,
    },
    external::{ExternalFileRegistry, is_external_doc_id, require_workspace_doc},
    fileio,
    history::{self, SnapshotStore},
    indexer::{Search, Tasks, WorkspaceIndex, collect_strict_asset_references},
    metadata, registry, security,
    storage::{self, MoveTo, Revision},
    trash::TrashStore,
    watcher::Monitor,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeSet, path::PathBuf, sync::Arc};
use tokio::sync::broadcast;

#[derive(Deserialize, Debug)]
#[serde(rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Command {
    BundleExport(BundleExportRequest),
    BundleInspect {
        source: BundleSource,
    },
    BundlePlan {
        source: BundleSource,
        conflict_policy: ConflictPolicy,
        targets: Vec<BundleEntryTargetRequest>,
    },
    BundleImport {
        plan_digest: String,
        source: BundleSource,
        conflict_policy: ConflictPolicy,
        create_missing_dirs: bool,
        targets: Vec<BundleEntryTargetRequest>,
    },
    Bootstrap {},
    Tree {},
    AddRoot {
        path: PathBuf,
        name: Option<String>,
        #[serde(default)]
        read_only: bool,
    },
    UpdateRoot {
        root_id: String,
        name: Option<String>,
        read_only: Option<bool>,
    },
    RemoveRoot {
        root_id: String,
    },
    Preferences(Map<String, Value>),
    Search(Search),
    Tasks(Tasks),
    Tags {
        root_id: Option<String>,
    },
    Read {
        doc_id: String,
        image_path: Option<String>,
    },
    Upload {
        doc_id: String,
        filename: String,
        content_base64: String,
        #[serde(default)]
        original_size: Option<u64>,
    },
    AssetsList {},
    AssetsTrash {
        ids: Vec<String>,
        #[serde(default)]
        force: bool,
    },
    AssetsRestore {
        ids: Vec<String>,
    },
    AssetsDelete {
        ids: Vec<String>,
    },
    AssetsCleanup {
        mode: String,
        #[serde(default)]
        exclude_ids: Vec<String>,
    },
    Check {
        doc_id: String,
    },
    CloseExternal {
        doc_id: String,
        generation: Option<u64>,
    },
    Save {
        doc_id: String,
        version: String,
        text: String,
        #[serde(default)]
        confirm_empty: bool,
    },
    Restore {
        doc_id: String,
        version: String,
        snapshot_id: String,
        #[serde(default)]
        confirm_empty: bool,
    },
    Create {
        root_id: String,
        name: String,
        #[serde(default)]
        folder_path: String,
        #[serde(default)]
        content: String,
    },
    CreateFolder {
        root_id: String,
        name: String,
        #[serde(default)]
        parent_path: String,
    },
    Rename {
        doc_id: String,
        new_name: String,
    },
    Move {
        doc_id: String,
        target_folder: String,
    },
    Delete {
        doc_id: String,
        version: String,
    },
    Inspect {
        root_id: String,
        folder_path: String,
    },
    RenameFolder {
        root_id: String,
        folder_path: String,
        new_name: String,
    },
    MoveFolder {
        root_id: String,
        folder_path: String,
        target_folder: String,
    },
    DeleteFolder {
        root_id: String,
        folder_path: String,
    },
    History {
        doc_id: String,
    },
    Preview {
        doc_id: String,
        snapshot_id: String,
        include_unified: Option<bool>,
    },
    Diff {
        doc_id: String,
        draft_text: String,
    },
    Backlinks {
        doc_id: String,
    },
    ResolveLink {
        target: String,
        from_doc_id: Option<String>,
    },
    TrashList {},
    TrashRestore {
        id: String,
        target_root_id: Option<String>,
        target_folder: Option<String>,
    },
    TrashDelete {
        id: String,
    },
    TrashEmpty {},
}

struct State {
    cfg: WorkspaceConfig,
    index: WorkspaceIndex,
}
pub(crate) struct Shared {
    state: RwLock<State>,
    events: broadcast::Sender<WorkspaceEvent>,
}

impl Shared {
    pub fn roots(&self) -> Vec<PathBuf> {
        self.state
            .read()
            .cfg
            .roots
            .iter()
            .map(|r| r.path.clone())
            .collect()
    }
    pub fn initialize_index(&self) {
        // The watcher is subscribed, but open() has not returned to any event consumers yet.
        let State { cfg, index } = &mut *self.state.write();
        for root in &cfg.roots {
            index.scan(root, "", None);
        }
    }
    pub fn changed(&self, paths: BTreeSet<PathBuf>) {
        let State { cfg, index } = &mut *self.state.write();
        for r in &cfg.roots {
            let mut seen = Vec::<PathBuf>::new();
            for path in &paths {
                let Ok(rel) = path.strip_prefix(&r.path) else {
                    continue;
                };
                let Some(name) = rel.to_str() else { continue };
                if seen.iter().any(|p| rel.starts_with(p)) {
                    continue;
                }
                if !name.is_empty()
                    && name
                        .split('/')
                        .enumerate()
                        .any(|(i, n)| !security::allowed(n, i == 0 && r.repository))
                {
                    continue;
                }
                seen.push(rel.to_owned());
                for e in index.refresh(r, name) {
                    let _ = self.events.send(e);
                }
            }
        }
    }
}

pub struct FolioService {
    shared: Arc<Shared>,
    monitor: Monitor,
    paths: WorkspacePaths,
    history: SnapshotStore,
    trash: TrashStore,
    assets: AssetStore,
    external: ExternalFileRegistry,
}
impl FolioService {
    pub fn open(paths: WorkspacePaths) -> Result<Self> {
        let cfg = WorkspaceConfig::load(&paths)?;
        let shared = Arc::new(Shared {
            state: RwLock::new(State {
                cfg,
                index: WorkspaceIndex::default(),
            }),
            events: broadcast::channel(1024).0,
        });
        let monitor = Monitor::start(Arc::downgrade(&shared))?;
        Ok(Self {
            shared,
            monitor,
            history: SnapshotStore(paths.base.clone()),
            trash: TrashStore(paths.base.clone()),
            assets: AssetStore::new(paths.base.clone()),
            external: ExternalFileRegistry::new(&paths),
            paths,
        })
    }
    pub fn subscribe(&self) -> broadcast::Receiver<WorkspaceEvent> {
        self.shared.events.subscribe()
    }
    pub fn register_external_file(&self, path: PathBuf) -> Result<ExternalFileEntry> {
        self.external.register(path, &self.shared.state.read().cfg)
    }
    pub fn unregister_external_file(&self, doc_id: &str) -> bool {
        self.external.unregister(doc_id, None)
    }
    pub fn export_markdown(
        &self,
        id: &str,
        text: Option<String>,
    ) -> Result<bundle::PortableExport> {
        let snapshot = bundle::snapshot(&self.shared.state.read().cfg, id, text)?;
        bundle::export_markdown(snapshot, &self.assets)
    }
    pub fn image(&self, id: &str, path: &str) -> Result<(&'static str, Vec<u8>)> {
        if is_external_doc_id(id) {
            return self.external.read_image(id, path);
        }
        let state = self.shared.state.read();
        if let Some(asset_id) = assets::parse_asset_uri(path) {
            storage::image_doc_dir(&state.cfg, id, false)?;
            return self.assets.read(asset_id, false);
        }
        storage::image(&state.cfg, id, path)
    }
    pub fn asset(&self, asset_id: &str, trashed: bool) -> Result<(&'static str, Vec<u8>)> {
        let _state = self.shared.state.read();
        self.assets.read(asset_id, trashed)
    }
    pub fn reveal_path(
        &self,
        doc: Option<&str>,
        root: Option<&str>,
        folder: Option<&str>,
    ) -> Result<PathBuf> {
        if let Some(id) = doc.filter(|id| is_external_doc_id(id)) {
            return self.external.reveal_path(id);
        }
        let state = self.shared.state.read();
        if let Some(id) = doc {
            return Ok(storage::locate(&state.cfg, id, false)?.1);
        }
        let r = state
            .cfg
            .root(root.ok_or_else(|| Error::invalid("缺少 rootId"))?, false)?;
        security::folder(r, folder.unwrap_or(""), true)
    }
    fn refresh(&self, s: &mut State, root: &str, rel: &str) {
        if let Some(r) = s.cfg.roots.iter().find(|r| r.id == root) {
            for e in s.index.refresh(r, rel) {
                let _ = self.shared.events.send(e);
            }
        }
    }
    fn document(&self, s: &State, id: &str, doc: Value) -> Result<Value> {
        let meta = metadata::document_metadata(doc["text"].as_str().unwrap());
        let prefs = s.cfg.doc_prefs.get(id).cloned().unwrap_or_default();
        let mut result =
            json!({"docPrefs":prefs,"metadata":meta,"backlinks":s.index.backlinks(id)});
        result["doc"] = doc;
        Ok(result)
    }
    fn external_document(doc: DocumentDto) -> Value {
        let metadata = if doc.kind == "code" {
            json!({"frontmatter":{},"tags":[],"links":[],"tasks":[]})
        } else {
            json!(metadata::for_index(&doc.text, &doc.kind))
        };
        json!({"doc":doc,"docPrefs":{},"metadata":metadata,"backlinks":[]})
    }
    pub fn execute(&self, cmd: Command) -> Result<Value> {
        use Command::*;
        let cmd = match cmd {
            Read {
                doc_id,
                image_path: Some(path),
            } => {
                let (mime, bytes) = self.image(&doc_id, &path)?;
                return Ok(
                    json!({"image": format!("data:{mime};base64,{}", STANDARD.encode(bytes))}),
                );
            }
            Read {
                doc_id,
                image_path: None,
            } if is_external_doc_id(&doc_id) => {
                let doc = self.external.read(&doc_id, &self.shared.state.read().cfg)?;
                return Ok(Self::external_document(doc));
            }
            Check { doc_id } if is_external_doc_id(&doc_id) => {
                return self.external.check(&doc_id, &self.shared.state.read().cfg);
            }
            Save {
                doc_id,
                version,
                text,
                confirm_empty,
            } if is_external_doc_id(&doc_id) => {
                // The same path may also have a workspace ID. Serialize the whole
                // compare/publish with workspace mutations, without updating workspace state.
                let doc = self.external.save(
                    &doc_id,
                    &version,
                    &text,
                    confirm_empty,
                    &self.shared.state.write().cfg,
                )?;
                return Ok(Self::external_document(doc));
            }
            CloseExternal { doc_id, generation } => {
                return Ok(
                    json!({"ok":true,"closed":self.external.unregister(&doc_id,generation)}),
                );
            }
            cmd => cmd,
        };
        let s = self.shared.state.read();
        let cfg = &s.cfg;
        let idx = &s.index;
        match cmd {
            BundleExport(request) => Ok(json!(bundle::export(
                cfg,
                &self.paths,
                &self.assets,
                &bundle::home()?,
                request
            )?)),
            BundleInspect { source } => {
                let home = bundle::home()?;
                let bundle = Bundle::open(source, &home)?;
                let plan = bundle
                    .plan(cfg, &self.paths, &home, ConflictPolicy::Skip, &[])?
                    .plan;
                Ok(json!({"manifest":bundle.manifest.summary(),"defaultPlan":plan}))
            }
            BundlePlan {
                source,
                conflict_policy,
                targets,
            } => {
                let home = bundle::home()?;
                let bundle = Bundle::open(source, &home)?;
                Ok(json!(
                    bundle
                        .plan(cfg, &self.paths, &home, conflict_policy, &targets)?
                        .plan
                ))
            }
            Bootstrap {} => {
                let (roots, tree) = idx.tree(&cfg.roots);
                let mut workspace = json!(cfg);
                workspace["roots"] = json!(roots);
                let default = idx.default_doc(
                    &cfg.roots,
                    cfg.preferences.get("lastDocId").and_then(Value::as_str),
                );
                let trash_count = match self.trash.count() {
                    Ok(count) => count,
                    Err(e) => {
                        eprintln!("无法统计回收站条目：{e}");
                        0
                    }
                };
                let mut result = json!({
                    "workspaceId": cfg.workspace_id, "workspace": workspace, "tree": tree,
                    "docTypes": registry::TYPES, "defaultDocId": default, "tags": idx.tags(None),
                    "trashCount": trash_count
                });
                // The optional badge must not prevent opening an otherwise usable workspace.
                // Leave reference counts unclassified until AssetsList reads history and trash.
                result["assetSummary"] = self
                    .assets
                    .summary(None)
                    .map(|mut summary| {
                        summary["offlineRoots"] = json!(idx.has_offline_roots(&cfg.roots));
                        summary
                    })
                    .unwrap_or_else(|e| {
                        eprintln!("无法统计图片摘要：{e}");
                        assets::empty_summary()
                    });
                Ok(result)
            }
            Tree {} => Ok(s.view()),
            Tags { root_id } => Ok(json!({"tags":idx.tags(root_id.as_deref())})),
            Search(search) => Ok(idx.search(&search)),
            Tasks(filters) => idx.tasks(&cfg.roots, &filters),
            AssetsList {} => self.assets.list(&self.asset_references(&s)?),
            Read { doc_id, .. } => self.document(&s, &doc_id, storage::read(cfg, &doc_id)?),
            Check { doc_id } => storage::check(cfg, &doc_id),
            History { doc_id } => {
                storage::locate(cfg, &doc_id, false)?;
                Ok(json!({"docId":doc_id,"snapshots":self.history.list(&doc_id)?}))
            }
            Preview {
                doc_id,
                snapshot_id,
                include_unified,
            } => {
                let current = storage::current(cfg, &doc_id)?;
                let raw = self.history.read(&doc_id, &snapshot_id)?;
                let text = fileio::decode(&raw)?;
                let diff = history::preview_diff(
                    &current.text,
                    &text,
                    current.rel,
                    &snapshot_id,
                    include_unified.unwrap_or(true),
                );
                let mut result = json!({"snapshotId":snapshot_id,"version":fileio::digest(&raw),
                    "currentVersion":current.version,"readonly":current.root.read_only});
                result["text"] = Value::String(text);
                result["diff"] = diff;
                Ok(result)
            }
            Diff { doc_id, draft_text } => {
                let current = storage::current(cfg, &doc_id)?;
                let diff = history::diff(
                    &current.text,
                    &fileio::normalize(&draft_text)?,
                    current.rel,
                    "草稿",
                );
                let mut result = json!({"docId":doc_id,"version":current.version});
                result["diff"] = diff;
                Ok(result)
            }
            Inspect {
                root_id,
                folder_path,
            } => {
                let r = cfg.root(&root_id, false)?;
                let inv = storage::inventory(&security::folder(r, &folder_path, false)?, Some(r))?;
                Ok(json!({"documents":inv.docs.len(),"files":inv.files,"folders":inv.folders}))
            }
            Backlinks { doc_id } => {
                storage::locate(cfg, &doc_id, false)?;
                Ok(json!({"docId":doc_id,"backlinks":idx.backlinks(&doc_id)}))
            }
            ResolveLink {
                target,
                from_doc_id,
            } => {
                if let Some(id) = &from_doc_id {
                    require_workspace_doc(id)?;
                }
                Ok(idx.resolve(&target, from_doc_id.as_deref()))
            }
            TrashList {} => Ok(json!({"items":self.trash.list()?})),
            cmd => {
                drop(s);
                self.write(cmd)
            }
        }
    }
    fn write(&self, cmd: Command) -> Result<Value> {
        use Command::*;
        let mut state = self.shared.state.write();
        let s = &mut *state;
        match cmd {
            BundleImport {
                plan_digest,
                source,
                conflict_policy,
                targets,
                create_missing_dirs,
            } => {
                let home = bundle::home()?;
                let bundle = Bundle::open(source, &home)?;
                if targets.len() != bundle.manifest.entries.len() {
                    return Err(Error::invalid("导入目标必须显式覆盖全部项目"));
                }
                let preflight =
                    bundle.plan(&s.cfg, &self.paths, &home, conflict_policy, &targets)?;
                if preflight.plan.plan_digest != plan_digest {
                    return Err(Error::conflict("导入计划已变化，请重新检查并确认"));
                }
                let outcome = bundle.import(
                    s.cfg.clone(),
                    &self.paths,
                    &self.assets,
                    &self.history,
                    preflight,
                    create_missing_dirs,
                );
                if let Ok((cfg, _)) = &outcome {
                    s.cfg = cfg.clone();
                }
                self.assets.invalidate();
                for root in &s.cfg.roots {
                    for event in s.index.refresh(root, "") {
                        let _ = self.shared.events.send(event);
                    }
                }
                self.monitor.sync();
                let _ = self.shared.events.send(WorkspaceEvent::tree(None));
                Ok(json!(outcome?.1))
            }
            AddRoot {
                path,
                name,
                read_only,
            } => {
                let mut cfg = s.cfg.clone();
                let root = cfg.add(&self.paths.base, &path, name, read_only)?;
                cfg.persist(&self.paths)?;
                s.cfg = cfg;
                self.refresh(s, &root.id, "");
                self.monitor.sync();
                let mut v = s.view();
                v["root"] = json!(root);
                Ok(v)
            }
            UpdateRoot {
                root_id,
                name,
                read_only,
            } => {
                let mut cfg = s.cfg.clone();
                let root = cfg.update_root(&root_id, name, read_only)?;
                cfg.persist(&self.paths)?;
                s.cfg = cfg;
                s.index.update_root_name(&root);
                let _ = self
                    .shared
                    .events
                    .send(WorkspaceEvent::tree(Some(&root_id)));
                let mut result = s.view();
                result["root"] = json!(root);
                Ok(result)
            }
            RemoveRoot { root_id } => {
                let mut cfg = s.cfg.clone();
                cfg.remove(&root_id)?;
                cfg.persist(&self.paths)?;
                s.cfg = cfg;
                s.index.unmount(&root_id);
                self.monitor.sync();
                let _ = self
                    .shared
                    .events
                    .send(WorkspaceEvent::tree(Some(&root_id)));
                Ok(s.view())
            }
            Preferences(patch) => {
                let mut cfg = s.cfg.clone();
                cfg.patch(patch)?;
                cfg.persist(&self.paths)?;
                s.cfg = cfg;
                Ok(json!({"workspace":s.cfg}))
            }
            Upload {
                doc_id,
                filename,
                content_base64,
                original_size,
            } => {
                storage::image_doc_dir(&s.cfg, &doc_id, true)?;
                self.assets
                    .upload(&filename, &content_base64, original_size)
            }
            AssetsTrash { ids, force } => {
                let refs = self.cleanup_references(s)?;
                let (count, bytes) = self.assets.trash(&ids, &refs, force)?;
                let summary = self.assets.summary(Some(&refs))?;
                Ok(json!({"affectedCount":count,"affectedBytes":bytes,"summary":summary}))
            }
            AssetsRestore { ids } => {
                let refs = self.asset_references(s)?;
                let count = self.assets.restore(&ids)?;
                let summary = self.assets.summary(Some(&refs))?;
                Ok(json!({"affectedCount":count,"summary":summary}))
            }
            AssetsDelete { ids } => {
                let refs = self.cleanup_references(s)?;
                let (count, freed) = self.assets.delete(&ids, &refs)?;
                let summary = self.assets.summary(Some(&refs))?;
                Ok(json!({"affectedCount":count,"freedBytes":freed,"summary":summary}))
            }
            AssetsCleanup { mode, exclude_ids } => {
                let refs = self.cleanup_references(s)?;
                let exclude = exclude_ids.into_iter().collect();
                let (count, bytes) = self.assets.cleanup(&mode, &exclude, &refs)?;
                let summary = self.assets.summary(Some(&refs))?;
                Ok(json!({"affectedCount":count,"freedBytes":bytes,"summary":summary}))
            }
            Save {
                doc_id,
                version,
                text,
                confirm_empty,
            } => self.save(s, &doc_id, &version, Revision::Text(&text), confirm_empty),
            Restore {
                doc_id,
                version,
                snapshot_id,
                confirm_empty,
            } => self.save(
                s,
                &doc_id,
                &version,
                Revision::Snapshot(&snapshot_id),
                confirm_empty,
            ),
            Create {
                root_id,
                name,
                folder_path,
                content,
            } => {
                let rel = storage::create(
                    s.cfg.root(&root_id, true)?,
                    &folder_path,
                    &name,
                    &content,
                    false,
                )?;
                self.refresh(s, &root_id, &rel);
                Ok(s.with_tree(json!({"doc":storage::read(&s.cfg,&format!("{root_id}:{rel}"))?})))
            }
            CreateFolder {
                root_id,
                name,
                parent_path,
            } => {
                let rel =
                    storage::create(s.cfg.root(&root_id, true)?, &parent_path, &name, "", true)?;
                self.refresh(s, &root_id, &rel);
                Ok(s.with_tree(json!({"folderPath":rel})))
            }
            Rename { doc_id, new_name } => self.relocate(
                s,
                storage::parts(&doc_id)?,
                false,
                MoveTo::Rename(&new_name),
            ),
            Move {
                doc_id,
                target_folder,
            } => self.relocate(
                s,
                storage::parts(&doc_id)?,
                false,
                MoveTo::Folder(&target_folder),
            ),
            RenameFolder {
                root_id,
                folder_path,
                new_name,
            } => self.relocate(s, (&root_id, &folder_path), true, MoveTo::Rename(&new_name)),
            MoveFolder {
                root_id,
                folder_path,
                target_folder,
            } => self.relocate(
                s,
                (&root_id, &folder_path),
                true,
                MoveTo::Folder(&target_folder),
            ),
            Delete { doc_id, version } => self.remove(s, storage::parts(&doc_id)?, Some(&version)),
            DeleteFolder {
                root_id,
                folder_path,
            } => self.remove(s, (&root_id, &folder_path), None),
            TrashRestore {
                id,
                target_root_id,
                target_folder,
            } => {
                let (root, rel, folder) = self.trash.restore(
                    &s.cfg,
                    &id,
                    target_root_id.as_deref(),
                    target_folder.as_deref(),
                )?;
                self.refresh(s, &root, &rel);
                Ok(s.with_tree(json!({"restoredPath":rel,"restoredDocId":(!folder).then(||format!("{root}:{rel}")),"trashCount":self.trash.list()?.len()})))
            }
            TrashDelete { id } => {
                let candidates = self.trash.item_asset_references(&id)?;
                self.trash.delete(&id)?;
                self.after_trash_deletion(s, candidates, json!({"deletedId":id}))
            }
            TrashEmpty {} => {
                let mut candidates = BTreeSet::new();
                for item in self.trash.list()? {
                    candidates.extend(self.trash.item_asset_references(&item.id)?);
                }
                let removed = self.trash.empty()?;
                self.after_trash_deletion(s, candidates, json!({"removedCount":removed}))
            }
            _ => unreachable!("read commands handled before taking write lock"),
        }
    }
    fn asset_references(&self, s: &State) -> Result<AssetReferences> {
        self.scan_references(s, false)
    }

    fn cleanup_references(&self, s: &State) -> Result<AssetReferences> {
        self.scan_references(s, true)
    }

    fn scan_references(&self, s: &State, strict: bool) -> Result<AssetReferences> {
        let offline = s.cfg.roots.iter().any(|root| !security::online(&root.path));
        if strict && offline {
            return Err(Error {
                details: json!({"offlineRoots":true}),
                ..Error::conflict("有挂载目录离线，无法核实图片引用，请重新连接后再清理")
            });
        }
        Ok(AssetReferences {
            live: if strict {
                collect_strict_asset_references(&s.cfg.roots)?
            } else {
                s.index.asset_references()
            },
            trash: self
                .trash
                .asset_references()
                .map_err(|e| Error::conflict(format!("无法核实回收站中的图片引用：{e}")))?,
            snapshots: self
                .history
                .asset_references()
                .map_err(|e| Error::conflict(format!("无法核实历史快照中的图片引用：{e}")))?,
            offline_roots: offline || (!strict && s.index.has_offline_roots(&s.cfg.roots)),
        })
    }

    fn after_trash_deletion(
        &self,
        s: &mut State,
        candidates: BTreeSet<String>,
        mut result: Value,
    ) -> Result<Value> {
        result["trashCount"] = json!(self.trash.list()?.len());
        result["recycledAssets"] = json!(0);
        if !candidates.is_empty() {
            // Document deletion is already committed. Report any failure of
            // the optional recycling step separately to avoid retrying it.
            match self.cleanup_references(s).and_then(|refs| {
                self.assets
                    .recycle_orphans(&refs, |id| candidates.contains(id))
            }) {
                Ok((count, _)) => result["recycledAssets"] = json!(count),
                Err(e) => result["recycleWarning"] = json!(e.error),
            }
        }
        Ok(result)
    }

    fn save(
        &self,
        s: &mut State,
        id: &str,
        version: &str,
        revision: Revision<'_>,
        confirm: bool,
    ) -> Result<Value> {
        let receipt =
            storage::save_document(&s.cfg, &self.history, id, version, revision, confirm)?;
        // Index the published bytes, even if an external writer immediately replaces the file.
        let mut events = Vec::new();
        let added = s.index.index_document(
            receipt.root,
            receipt.rel,
            id.to_owned(),
            receipt.version.clone(),
            || (receipt.text.clone(), receipt.mtime),
            Some(&mut events),
        );
        if added {
            events.push(WorkspaceEvent::tree(Some(&receipt.root.id)));
        }
        for event in events {
            let _ = self.shared.events.send(event);
        }
        self.document(s, id, receipt.into_json())
    }
    fn relocate(
        &self,
        s: &mut State,
        (root, rel): (&str, &str),
        folder: bool,
        to: MoveTo<'_>,
    ) -> Result<Value> {
        let change = storage::relocate(&self.paths, &s.cfg, root, rel, folder, to)?;
        s.cfg = change.config;
        self.refresh(s, root, rel);
        self.refresh(s, root, &change.new_rel);
        Ok(s.with_tree(change.result))
    }
    fn remove(
        &self,
        s: &mut State,
        (root, rel): (&str, &str),
        version: Option<&str>,
    ) -> Result<Value> {
        let (cfg, result) = self.trash.trash(&self.paths, &s.cfg, root, rel, version)?;
        s.cfg = cfg;
        self.refresh(s, root, rel);
        Ok(s.with_tree(result))
    }
}
impl State {
    fn view(&self) -> Value {
        let (roots, tree) = self.index.tree(&self.cfg.roots);
        json!({"roots":roots,"tree":tree})
    }
    fn with_tree(&self, mut result: Value) -> Value {
        result["tree"] = Value::Array(self.index.tree(&self.cfg.roots).1);
        result
    }
}
