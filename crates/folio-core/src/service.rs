use crate::{
    FolioError as Error, Result, WorkspaceConfig, WorkspaceEvent, WorkspacePaths, fileio,
    history::{self, SnapshotStore},
    indexer::{Search, WorkspaceIndex},
    metadata, registry, security,
    storage::{self, MoveTo, Revision},
    trash::TrashStore,
    watcher::Monitor,
};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeSet, path::PathBuf, sync::Arc};
use tokio::sync::broadcast;

#[derive(Deserialize, Debug)]
#[serde(rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Command {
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
    },
    Check {
        doc_id: String,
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
    pub fn changed(&self, paths: BTreeSet<PathBuf>) {
        let mut state = self.state.write();
        for r in state.cfg.roots.clone() {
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
                for e in state.index.refresh(&r, name) {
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
            paths,
        })
    }
    pub fn subscribe(&self) -> broadcast::Receiver<WorkspaceEvent> {
        self.shared.events.subscribe()
    }
    pub fn image(&self, id: &str, path: &str) -> Result<(&'static str, Vec<u8>)> {
        storage::image(&self.shared.state.read().cfg, id, path)
    }
    pub fn reveal_path(
        &self,
        doc: Option<&str>,
        root: Option<&str>,
        folder: Option<&str>,
    ) -> Result<PathBuf> {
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
        let meta = metadata::parse(doc["text"].as_str().unwrap());
        let prefs = s.cfg.doc_prefs.get(id).cloned().unwrap_or_default();
        Ok(json!({"doc":doc,"docPrefs":prefs,"metadata":meta,"backlinks":s.index.backlinks(id)}))
    }
    pub fn execute(&self, cmd: Command) -> Result<Value> {
        use Command::*;
        let s = self.shared.state.read();
        let cfg = &s.cfg;
        let idx = &s.index;
        match cmd {
            Bootstrap {} => {
                let (roots, tree) = idx.tree(&cfg.roots);
                let mut workspace = json!(cfg);
                workspace["roots"] = json!(roots);
                let default = idx.default_doc(
                    &cfg.roots,
                    cfg.preferences.get("lastDocId").and_then(Value::as_str),
                );
                Ok(
                    json!({"workspace":workspace,"tree":tree,"docTypes":registry::TYPES,"defaultDocId":default,"tags":idx.tags(None),"trashCount":self.trash.list()?.len()}),
                )
            }
            Tree {} => Ok(s.view()),
            Tags { root_id } => Ok(json!({"tags":idx.tags(root_id.as_deref())})),
            Search(search) => Ok(idx.search(&search)),
            Read {
                doc_id,
                image_path: Some(path),
            } => storage::image_url(cfg, &doc_id, &path),
            Read { doc_id, .. } => self.document(&s, &doc_id, storage::read(cfg, &doc_id)?),
            Check { doc_id } => match storage::read(cfg, &doc_id) {
                Ok(doc) => Ok(
                    json!({"docId":doc_id,"version":doc["version"],"mtimeMs":doc["mtimeMs"],"exists":true}),
                ),
                Err(e) if e.status() == 404 => {
                    Ok(json!({"docId":doc_id,"version":null,"mtimeMs":null,"exists":false}))
                }
                Err(e) => Err(e),
            },
            History { doc_id } => {
                storage::locate(cfg, &doc_id, false)?;
                Ok(json!({"docId":doc_id,"snapshots":self.history.list(&doc_id)?}))
            }
            Preview {
                doc_id,
                snapshot_id,
            } => {
                let doc = storage::read(cfg, &doc_id)?;
                let raw = self.history.read(&doc_id, &snapshot_id)?;
                let text = fileio::decode(&raw)?;
                let diff = history::diff(
                    doc["text"].as_str().unwrap(),
                    &text,
                    storage::parts(&doc_id)?.1,
                    &snapshot_id,
                );
                Ok(
                    json!({"snapshotId":snapshot_id,"version":fileio::digest(&raw),"text":text,"diff":diff}),
                )
            }
            Diff { doc_id, draft_text } => {
                let doc = storage::read(cfg, &doc_id)?;
                let diff = history::diff(
                    doc["text"].as_str().unwrap(),
                    &fileio::normalize(&draft_text)?,
                    storage::parts(&doc_id)?.1,
                    "草稿",
                );
                Ok(json!({"docId":doc_id,"version":doc["version"],"diff":diff}))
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
            } => Ok(idx.resolve(&target, from_doc_id.as_deref())),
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
            } => {
                let v = storage::upload(&s.cfg, &doc_id, &filename, &content_base64)?;
                let (root, rel) = storage::parts(&doc_id)?;
                self.refresh(
                    s,
                    root,
                    &storage::join(rel.rsplit_once('/').map_or("", |x| x.0), "assets"),
                );
                Ok(v)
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
                self.trash.delete(&id)?;
                Ok(json!({"deletedId":id,"trashCount":self.trash.list()?.len()}))
            }
            TrashEmpty {} => Ok(
                json!({"removedCount":self.trash.empty()?,"trashCount":self.trash.list()?.len()}),
            ),
            _ => unreachable!("read commands handled before taking write lock"),
        }
    }
    fn save(
        &self,
        s: &mut State,
        id: &str,
        version: &str,
        revision: Revision<'_>,
        confirm: bool,
    ) -> Result<Value> {
        let receipt = storage::save(&s.cfg, &self.history, id, version, revision, confirm)?;
        let (root, rel) = storage::parts(id)?;
        self.refresh(s, root, rel);
        self.document(s, id, receipt)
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
