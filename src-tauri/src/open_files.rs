use crate::DesktopServer;
use folio_core::FolioService;
use serde::Serialize;
use std::{
    collections::VecDeque,
    ffi::OsString,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{Manager, State};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalOpenPayload {
    seq: u64,
    generation: Option<u64>,
    path: String,
    doc_id: Option<String>,
    name: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingExternalFilesResult {
    files: Vec<ExternalOpenPayload>,
    opened_on_launch: bool,
}

#[derive(Default)]
pub(crate) struct OpenFilesState {
    queue: Mutex<Queue>,
    published: tokio::sync::watch::Sender<u64>,
}

#[derive(Default)]
struct Queue {
    frontend_ready: bool,
    opened_on_launch: bool,
    running: bool,
    received: u64,
    batches: VecDeque<(u64, Vec<PathBuf>)>,
    pending: VecDeque<ExternalOpenPayload>,
}

fn cli_files(args: impl IntoIterator<Item = OsString>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut args = args.into_iter().peekable();
    while let Some(arg) = args.next() {
        if arg == "--" {
            paths.extend(args.filter(|arg| !arg.is_empty()).map(PathBuf::from));
            break;
        }
        if matches!(
            arg.to_str(),
            Some(
                "--host"
                    | "--port"
                    | "--data-dir"
                    | "--web-dir"
                    | "-NSDocumentRevisionsDebugMode"
                    | "-AppleLanguages"
                    | "-AppleLocale"
                    | "-NSOpen"
                    | "-NSPrint"
            )
        ) {
            args.next_if(|value| value != "--");
        } else if !arg.is_empty() && !arg.as_encoded_bytes().starts_with(b"-") {
            // Ignore Finder's -psn_*, switches and --key=value until the delimiter.
            paths.push(PathBuf::from(arg));
        }
    }
    paths
}

#[cfg(any(target_os = "macos", test))]
fn local_files(urls: Vec<tauri::Url>) -> Vec<PathBuf> {
    urls.into_iter()
        .filter(|url| url.scheme() == "file")
        .filter_map(|url| url.to_file_path().ok())
        .collect()
}

impl OpenFilesState {
    pub fn from_cli() -> Self {
        let state = Self::default();
        state.receive(cli_files(std::env::args_os().skip(1)));
        state
    }

    // Called synchronously on arrival. No file I/O while holding the queue lock.
    pub(crate) fn receive(&self, paths: Vec<PathBuf>) {
        if paths.is_empty() {
            return;
        }
        let mut queue = self.queue.lock().unwrap();
        if !queue.frontend_ready {
            queue.opened_on_launch = true;
        }
        let first = queue.received + 1;
        queue.received += paths.len() as u64;
        queue.batches.push_back((first, paths));
    }

    fn claim_worker(&self) -> bool {
        let mut queue = self.queue.lock().unwrap();
        if queue.running || queue.batches.is_empty() {
            return false;
        }
        queue.running = true;
        true
    }

    fn drain(&self, service: &FolioService, wake: impl Fn()) {
        loop {
            let (first, paths) = {
                let mut queue = self.queue.lock().unwrap();
                let Some(batch) = queue.batches.pop_front() else {
                    queue.running = false;
                    return;
                };
                batch
            };
            let files = register(service, first, paths);
            let last = first + files.len() as u64 - 1;
            self.queue.lock().unwrap().pending.extend(files);
            self.published.send_replace(last);
            wake();
        }
    }

    async fn pending(&self) -> Result<PendingExternalFilesResult, String> {
        // Include every batch already received, even if the launch wakeup was missed.
        let through = {
            let mut queue = self.queue.lock().unwrap();
            queue.frontend_ready = true;
            queue.received
        };
        self.published
            .subscribe()
            .wait_for(|seq| *seq >= through)
            .await
            .map_err(|_| "外部文件队列已关闭")?;
        let queue = self.queue.lock().unwrap();
        Ok(PendingExternalFilesResult {
            files: queue.pending.iter().cloned().collect(),
            opened_on_launch: queue.opened_on_launch,
        })
    }

    fn ack(&self, up_to_seq: u64) {
        let mut queue = self.queue.lock().unwrap();
        while queue
            .pending
            .front()
            .is_some_and(|file| file.seq <= up_to_seq)
        {
            queue.pending.pop_front();
        }
    }

    pub fn opened_on_launch(&self) -> bool {
        self.queue.lock().unwrap().opened_on_launch
    }
}

fn service(server: &DesktopServer) -> Result<Arc<FolioService>, String> {
    server
        .handle
        .lock()
        .unwrap()
        .as_ref()
        .map(|handle| handle.service.clone())
        .ok_or_else(|| "Folio 服务已关闭".into())
}

fn register(service: &FolioService, first: u64, paths: Vec<PathBuf>) -> Vec<ExternalOpenPayload> {
    paths
        .into_iter()
        .enumerate()
        .map(|(offset, path)| {
            let seq = first + offset as u64;
            let display = path.to_string_lossy().into_owned();
            match service.register_external_file(path) {
                Ok(entry) => ExternalOpenPayload {
                    seq,
                    generation: Some(entry.generation),
                    path: entry.display_path,
                    doc_id: Some(entry.id),
                    name: Some(entry.name),
                    error: None,
                },
                Err(error) => ExternalOpenPayload {
                    seq,
                    generation: None,
                    path: display,
                    doc_id: None,
                    name: None,
                    error: Some(format!("无法打开文件：{error}")),
                },
            }
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn get_pending_external_files(
    state: State<'_, OpenFilesState>,
) -> Result<PendingExternalFilesResult, String> {
    state.pending().await
}

#[tauri::command]
pub(crate) async fn take_pending_external_files(
    state: State<'_, OpenFilesState>,
) -> Result<PendingExternalFilesResult, String> {
    get_pending_external_files(state).await
}

#[tauri::command]
pub(crate) fn ack_external_files(
    up_to_seq: u64,
    state: State<'_, OpenFilesState>,
) -> Result<(), String> {
    state.ack(up_to_seq);
    Ok(())
}

pub(crate) fn start(app: &tauri::AppHandle) {
    let Ok(service) = service(&app.state::<DesktopServer>()) else {
        return;
    };
    if !app.state::<OpenFilesState>().claim_worker() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<OpenFilesState>().drain(&service, || {
            crate::wake_main(&app, "folio://external-files-available", ());
        });
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn opened(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    app.state::<OpenFilesState>().receive(local_files(urls));
    start(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_and_finder_preserve_order_across_the_ready_boundary() {
        let workspace = tempfile::tempdir().unwrap();
        let service = FolioService::open(
            folio_core::WorkspacePaths::resolve(Some(workspace.path()), None).unwrap(),
        )
        .unwrap();
        let args = ["-psn_0_812", "--debug", "", "a.md", "--", "-b.txt"].map(OsString::from);
        let state = OpenFilesState::default();
        assert!(!state.opened_on_launch());
        state.receive(cli_files(args));
        assert!(state.claim_worker());
        let root = tempfile::tempdir().unwrap();
        let text = root.path().canonicalize().unwrap().join("c d.sql");
        std::fs::write(&text, "ok").unwrap();
        let other = root.path().join("e.yaml");
        let urls = [
            tauri::Url::parse("https://example.org").unwrap(),
            tauri::Url::from_file_path(&text).unwrap(),
            tauri::Url::from_file_path(&other).unwrap(),
        ];
        state.receive(local_files(urls.into()));
        assert!(!state.claim_worker());
        assert!(state.opened_on_launch());
        let wakes = std::cell::Cell::new(0);
        state.drain(&service, || wakes.set(wakes.get() + 1));
        assert_eq!(wakes.get(), 2);
        let pull = || tauri::async_runtime::block_on(state.pending()).unwrap();
        let cold = pull();
        assert!(cold.opened_on_launch);
        assert_eq!(
            cold.files
                .iter()
                .map(|p| PathBuf::from(&p.path))
                .collect::<Vec<_>>(),
            [PathBuf::from("a.md"), "-b.txt".into(), text.clone(), other]
        );
        assert_eq!(
            cold.files.iter().map(|p| p.seq).collect::<Vec<_>>(),
            [1, 2, 3, 4]
        );
        assert_eq!(
            serde_json::to_value(pull()).unwrap(),
            serde_json::to_value(&cold).unwrap()
        );
        let first = cold.files[2].generation.unwrap();
        state.ack(2);
        state.ack(1);
        state.receive(vec![text.clone()]);
        assert!(state.claim_worker());
        state.drain(&service, || wakes.set(wakes.get() + 1));
        assert_eq!(wakes.get(), 3);
        let hot = pull();
        assert!(hot.opened_on_launch);
        assert_eq!(
            hot.files.iter().map(|p| p.seq).collect::<Vec<_>>(),
            [3, 4, 5]
        );
        assert_eq!(hot.files[0].generation, Some(first));
        assert_eq!(hot.files[0].doc_id, hot.files[2].doc_id);
        assert!(hot.files[2].generation.unwrap() > first);
        state.ack(5);
        assert!(pull().files.is_empty());
        let regular = OpenFilesState::default();
        regular.receive(vec![]);
        assert!(
            !tauri::async_runtime::block_on(regular.pending())
                .unwrap()
                .opened_on_launch
        );
        regular.receive(vec![text]);
        assert!(regular.claim_worker());
        regular.drain(&service, || {});
        assert!(!regular.opened_on_launch());
        assert_eq!(
            tauri::async_runtime::block_on(regular.pending())
                .unwrap()
                .files
                .len(),
            1
        );
    }

    #[test]
    fn flags_with_values_are_not_launch_files() {
        let args = [
            "-psn_0_88",
            "-h",
            "-v",
            "--debug",
            "-NSDocumentRevisionsDebugMode",
            "YES",
            "--data-dir",
            "/tmp/folio",
            "--port=1234",
        ]
        .map(OsString::from);
        assert!(cli_files(args).is_empty());
    }

    #[test]
    fn authorized_files_and_errors_are_delivered_together() {
        let workspace = tempfile::tempdir().unwrap();
        let files = tempfile::tempdir().unwrap();
        let server =
            tauri::async_runtime::block_on(DesktopServer::start(workspace.path().into())).unwrap();
        let service = service(&server).unwrap();
        let text = files.path().join("note.md");
        let binary = files.path().join("binary");
        std::fs::write(&text, "ok").unwrap();
        std::fs::write(&binary, [0, 255]).unwrap();
        let results = register(
            &service,
            1,
            vec![
                text,
                binary,
                workspace.path().join("data/workspace.json"),
                files.path().join("missing"),
            ],
        );
        assert_eq!(results.len(), 4);
        assert_eq!(results[0].name.as_deref(), Some("note.md"));
        assert!(results[0].error.is_none());
        assert!(service.unregister_external_file(results[0].doc_id.as_ref().unwrap()));
        for failure in &results[1..] {
            assert!(failure.doc_id.is_none());
            assert!(failure.generation.is_none());
            assert!(failure.error.as_ref().unwrap().contains("无法打开文件"));
        }
        assert!(results[2].error.as_ref().unwrap().contains("内部数据"));
        server.shutdown();
    }
}
