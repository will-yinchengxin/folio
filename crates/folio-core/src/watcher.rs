use crate::{Result, security, service::Shared};
use notify::{EventKind, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Arc, Weak, mpsc},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEvent {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<u64>,
}
impl WorkspaceEvent {
    pub fn tree(root: Option<&str>) -> Self {
        Self {
            kind: "tree_changed",
            root_id: root.map(str::to_owned),
            doc_id: None,
            version: None,
            mtime_ms: None,
        }
    }
    pub fn heartbeat() -> Self {
        Self {
            kind: "heartbeat",
            ..Self::tree(None)
        }
    }
    pub fn doc(root: &str, id: &str, data: Option<(String, u64)>) -> Self {
        let kind = if data.is_some() {
            "doc_changed"
        } else {
            "doc_deleted"
        };
        let (version, mtime_ms) = data.unzip();
        Self {
            kind,
            doc_id: Some(id.into()),
            root_id: Some(root.into()),
            version,
            mtime_ms,
        }
    }
}

const PATH_LIMIT: usize = 512;

// Merge before enqueueing. The callback never waits for a scan or the service lock.
#[derive(Default)]
struct Pending {
    roots: BTreeSet<PathBuf>,
    paths: BTreeSet<PathBuf>,
    collapsed: bool,
}

impl Pending {
    fn record(&mut self, event: notify::Result<notify::Event>) {
        let event = match event {
            Ok(e) if e.need_rescan() => None,
            Ok(e) if matches!(e.kind, EventKind::Access(_)) => return,
            Ok(e) if !e.paths.is_empty() => Some(e),
            _ => None,
        };
        let Some(event) = event else {
            self.paths.clone_from(&self.roots);
            self.collapsed = true;
            return;
        };
        for path in event.paths {
            if self.collapsed {
                for root in &self.roots {
                    if path.starts_with(root) && !self.paths.contains(root) {
                        self.paths.insert(root.clone());
                    }
                }
            } else {
                self.paths.insert(path);
                if self.paths.len() > PATH_LIMIT {
                    self.paths = self
                        .roots
                        .iter()
                        .filter(|root| self.paths.iter().any(|p| p.starts_with(root)))
                        .cloned()
                        .collect();
                    self.collapsed = true;
                }
            }
        }
    }

    fn drain(&mut self) -> BTreeSet<PathBuf> {
        self.collapsed = false;
        std::mem::take(&mut self.paths)
    }
}

enum Message {
    Roots,
    Stop,
}
pub(crate) struct Monitor {
    tx: mpsc::SyncSender<Message>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Monitor {
    fn drop(&mut self) {
        let _ = self.tx.send(Message::Stop);
        if let Some(worker) = self.thread.take() {
            let _ = worker.join();
        }
    }
}
impl Monitor {
    pub fn sync(&self) {
        let _ = self.tx.try_send(Message::Roots);
    }
    pub fn start(shared: Weak<Shared>) -> Result<Self> {
        // Only control messages use the channel. One queued reconciliation suffices.
        let (tx, rx) = mpsc::sync_channel(1);
        let (ready, started) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("folio-watch".into())
            .spawn(move || {
                let pending = Arc::new(Mutex::new(Pending::default()));
                let queue = Arc::clone(&pending);
                let observer = notify::RecommendedWatcher::new(
                    move |e| queue.lock().record(e),
                    notify::Config::default().with_follow_symlinks(false),
                );
                let mut watcher = match observer {
                    Ok(watcher) => watcher,
                    Err(e) => {
                        let _ = ready.send(Err(crate::FolioError::io(e.to_string())));
                        return;
                    }
                };
                let mut watched = BTreeSet::<PathBuf>::new();
                let mut paths = BTreeSet::new();
                let mut reconcile = true;
                let mut first = true;
                let mut last = Instant::now();
                let mut deadline = None;
                loop {
                    if reconcile || last.elapsed() >= Duration::from_secs(2) {
                        let Some(state) = shared.upgrade() else { break };
                        let roots = state.roots();
                        let desired: BTreeSet<_> = roots
                            .iter()
                            .filter(|p| security::online(p))
                            .cloned()
                            .collect();
                        pending.lock().roots = desired.clone();
                        for p in watched.difference(&desired) {
                            let _ = watcher.unwatch(p);
                            paths.insert(p.clone());
                        }
                        watched.retain(|p| desired.contains(p));
                        for p in desired {
                            if !watched.contains(&p) {
                                // A failed subscription is retried on the next reconciliation.
                                // In the meantime still index the accessible directory.
                                if watcher.watch(&p, RecursiveMode::Recursive).is_ok() {
                                    watched.insert(p.clone());
                                }
                                paths.insert(p);
                            }
                        }
                        reconcile = false;
                        last = Instant::now();
                        if first {
                            paths.clear();
                            state.initialize_index();
                            let _ = ready.send(Ok(()));
                            first = false;
                        } else if !paths.is_empty() {
                            deadline = Some(Instant::now())
                        }
                    }
                    if deadline.is_none() && !pending.lock().paths.is_empty() {
                        deadline = Some(Instant::now() + Duration::from_millis(250));
                    }
                    if deadline.is_some_and(|t| Instant::now() >= t) {
                        let Some(state) = shared.upgrade() else { break };
                        let batch = pending.lock().drain();
                        paths.extend(batch);
                        state.changed(std::mem::take(&mut paths));
                        deadline = None;
                    }
                    match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(Message::Roots) => reconcile = true,
                        Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                }
            })?;
        started
            .recv()
            .map_err(|_| crate::FolioError::io("监听线程启动失败"))??;
        Ok(Self {
            tx,
            thread: Some(worker),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storm_collapses_only_affected_roots_and_resets_after_drain() {
        let mut pending = Pending {
            roots: ["/a", "/ab", "/b", "/c"].map(PathBuf::from).into(),
            ..Pending::default()
        };
        let change = |path: &str| Ok(notify::Event::new(EventKind::Any).add_path(path.into()));
        for _ in 0..1000 {
            pending.record(change("/b/file"));
        }
        assert_eq!(pending.paths.len(), 1);
        let mut batch = notify::Event::new(EventKind::Any);
        for i in 0..PATH_LIMIT * 4 {
            batch.paths.push(format!("/a/{i}").into());
        }
        pending.record(Ok(batch));
        pending.record(change("/c/late"));
        assert_eq!(
            pending.drain(),
            ["/a", "/b", "/c"].map(PathBuf::from).into()
        );
        pending.record(change("/a/next"));
        assert_eq!(pending.drain(), [PathBuf::from("/a/next")].into());
        pending.record(Err(notify::Error::generic("overflow")));
        assert_eq!(pending.drain(), pending.roots);
    }
}
