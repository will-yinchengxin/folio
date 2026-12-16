use crate::{Result, security, service::Shared};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Weak, mpsc},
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

enum Message {
    Files(notify::Result<notify::Event>),
    Roots,
    Stop,
}
pub(crate) struct Monitor {
    tx: mpsc::Sender<Message>,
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
        let _ = self.tx.send(Message::Roots);
    }
    pub fn start(shared: Weak<Shared>) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let sender = tx.clone();
        let (ready, started) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("folio-watch".into())
            .spawn(move || {
                let observer = notify::RecommendedWatcher::new(
                    move |e| {
                        let _ = sender.send(Message::Files(e));
                    },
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
                            state.changed(std::mem::take(&mut paths));
                            let _ = ready.send(Ok(()));
                            first = false;
                        } else if !paths.is_empty() {
                            deadline = Some(Instant::now())
                        }
                    }
                    if deadline.is_some_and(|t| Instant::now() >= t) {
                        let Some(state) = shared.upgrade() else { break };
                        state.changed(std::mem::take(&mut paths));
                        deadline = None;
                    }
                    match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(Message::Roots) => reconcile = true,
                        Ok(Message::Files(Ok(e))) if matches!(e.kind, EventKind::Access(_)) => {
                            continue;
                        }
                        Ok(Message::Files(e)) => {
                            match e {
                                Ok(e) if !e.need_rescan() && !e.paths.is_empty() => {
                                    paths.extend(e.paths)
                                }
                                _ => paths.extend(watched.iter().cloned()),
                            }
                            deadline
                                .get_or_insert_with(|| Instant::now() + Duration::from_millis(250));
                        }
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
