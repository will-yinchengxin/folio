mod desktop_prefs;
mod file_associations;
mod open_files;

use folio_server::{ServerConfig, ServerHandle, start_server};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Serialize)]
struct ServerInfo {
    port: u16,
    token: String,
}

struct DesktopServer {
    info: ServerInfo,
    handle: Mutex<Option<ServerHandle>>,
    client: reqwest::Client,
}

fn desktop_data_dir(
    configured: Option<PathBuf>,
    cwd: &Path,
    debug: bool,
) -> folio_core::Result<PathBuf> {
    let path = match configured.filter(|path| !path.as_os_str().is_empty()) {
        Some(path) => cwd.join(path),
        None if debug && cwd.join("data/workspace.json").is_file() => cwd.to_owned(),
        None => dirs::data_local_dir()
            .ok_or_else(|| folio_core::FolioError::io("找不到应用数据目录"))?
            .join("Folio"),
    };
    if path.ancestors().any(|part| {
        part.extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("app"))
    }) {
        return Err(folio_core::FolioError::invalid("数据目录不能位于应用包内"));
    }
    Ok(path)
}

impl DesktopServer {
    async fn start(data_dir: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?;
        let handle = start_server(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: Some(data_dir),
            // Only the CLI opts into static hosting and browser bootstrap.
            web_dir: None,
            ..ServerConfig::default()
        })
        .await?;
        Ok(Self {
            info: ServerInfo {
                port: handle.port,
                token: handle.token.clone(),
            },
            handle: Mutex::new(Some(handle)),
            client,
        })
    }

    async fn reveal(&self, target: RevealTarget) -> Result<(), String> {
        // The server validates against its live mount table with
        // FolioService::reveal_path before running /usr/bin/open -R.
        let response = self
            .client
            .post(format!(
                "http://127.0.0.1:{}/api/v1/system/reveal",
                self.info.port
            ))
            .header("X-Workspace-Token", &self.info.token)
            .json(&target)
            .send()
            .await
            .map_err(|error| format!("无法请求 Finder 定位：{error}"))?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        #[derive(Deserialize)]
        struct Problem {
            error: String,
        }
        Err(response.json::<Problem>().await.map_or_else(
            |_| format!("无法在 Finder 显示（HTTP {status}）"),
            |problem| problem.error,
        ))
    }

    fn shutdown(&self) {
        let handle = self.handle.lock().unwrap().take();
        if let Some(handle) = handle
            && let Err(error) = tauri::async_runtime::block_on(handle.shutdown())
        {
            eprintln!("Folio 服务退出失败：{error}");
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RevealTarget {
    doc_id: Option<String>,
    root_id: Option<String>,
    folder_path: Option<String>,
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("找不到主窗口")?;
    window.show().map_err(|e| e.to_string())
}

#[derive(Default)]
struct UnsavedExternalState {
    dirty: AtomicBool,
    closing_confirmed: AtomicBool,
}

impl UnsavedExternalState {
    fn set_dirty(&self, dirty: bool) {
        if dirty {
            self.closing_confirmed.store(false, Ordering::SeqCst);
        }
        self.dirty.store(dirty, Ordering::SeqCst);
    }

    fn should_prevent(&self) -> bool {
        self.dirty.load(Ordering::SeqCst) && !self.closing_confirmed.load(Ordering::SeqCst)
    }

    fn confirm(&self) {
        self.closing_confirmed.store(true, Ordering::SeqCst);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseRequest {
    exit_app: bool,
}

fn wake_main(app: &tauri::AppHandle, event: &str, payload: impl Serialize + Clone) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Err(error) = window.emit_to("main", event, payload) {
            eprintln!("无法通知主窗口 {event}：{error}");
        }
    }
}

#[tauri::command]
fn set_unsaved_external_state(
    dirty: bool,
    state: State<'_, UnsavedExternalState>,
) -> Result<(), String> {
    state.set_dirty(dirty);
    Ok(())
}

#[tauri::command]
fn confirm_close_window(exit_app: bool, app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<UnsavedExternalState>();
    if exit_app {
        state.confirm();
        app.exit(0);
    } else {
        let main = app.get_webview_window("main").ok_or("找不到主窗口")?;
        state.confirm();
        if let Err(e) = main.close() {
            state.closing_confirmed.store(false, Ordering::SeqCst);
            return Err(e.to_string());
        }
    }
    Ok(())
}

const FIRST_FRAME_TIMEOUT: Duration = Duration::from_millis(1200);

async fn show_after_timeout(visible: impl FnOnce() -> bool, show: impl FnOnce()) {
    tokio::time::sleep(FIRST_FRAME_TIMEOUT).await;
    if !visible() {
        show();
    }
}

#[tauri::command]
fn get_server_info(server: State<'_, DesktopServer>) -> ServerInfo {
    server.info.clone()
}

#[tauri::command]
async fn pick_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            parent
                .dialog()
                .file()
                .set_parent(&parent)
                .pick_folder(move |folder| {
                    let _ = send.send(folder);
                });
        })
        .map_err(|error| format!("无法打开文件选择器：{error}"))?;
    receive
        .await
        .map_err(|_| "无法打开文件选择器".to_owned())?
        .map(|folder| {
            folder
                .into_path()
                .map_err(|error| error.to_string())?
                .into_os_string()
                .into_string()
                .map_err(|_| "目录路径无法以 UTF-8 表示".to_owned())
        })
        .transpose()
}

#[tauri::command]
async fn pick_save_bundle_file(
    window: tauri::Window,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let name = default_name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "folio-export.folio.zip".into());
    bundle_dialog(window, Some(name)).await
}

#[tauri::command]
async fn pick_open_bundle_file(window: tauri::Window) -> Result<Option<String>, String> {
    bundle_dialog(window, None).await
}

async fn bundle_dialog(
    window: tauri::Window,
    save_as: Option<String>,
) -> Result<Option<String>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let dialog = parent
                .dialog()
                .file()
                .set_parent(&parent)
                .add_filter("Folio 分享包", &["zip"]);
            let done = move |file| {
                let _ = send.send(file);
            };
            match save_as {
                Some(name) => dialog.set_file_name(name).save_file(done),
                None => dialog.pick_file(done),
            }
        })
        .map_err(|e| format!("无法打开文件选择器：{e}"))?;
    receive
        .await
        .map_err(|_| "无法打开文件选择器".to_string())?
        .map(|file| {
            file.into_path()
                .map_err(|e| e.to_string())?
                .into_os_string()
                .into_string()
                .map_err(|_| "文件路径无法以 UTF-8 表示".to_string())
        })
        .transpose()
}

#[tauri::command]
async fn reveal_in_finder(
    server: State<'_, DesktopServer>,
    doc_id: Option<String>,
    root_id: Option<String>,
    folder_path: Option<String>,
) -> Result<(), String> {
    server
        .reveal(RevealTarget {
            doc_id,
            root_id,
            folder_path,
        })
        .await
}

#[cfg(any(target_os = "macos", test))]
const DISCORD_INVITE: &str = "https://discord.gg/ZzfFUWAV7Q";

#[cfg(target_os = "macos")]
fn mac_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem as Native, SubmenuBuilder};

    let folio = SubmenuBuilder::new(app, "Folio")
        .item(&Native::about(app, None, None)?)
        .separator()
        .item(&Native::hide(app, None)?)
        .item(&Native::hide_others(app, None)?)
        .item(&Native::show_all(app, None)?)
        .separator()
        .item(&Native::quit(app, None)?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .item(&Native::undo(app, None)?)
        .item(&Native::redo(app, None)?)
        .separator()
        .item(&Native::cut(app, None)?)
        .item(&Native::copy(app, None)?)
        .item(&Native::paste(app, None)?)
        .item(&Native::select_all(app, None)?)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .item(&Native::minimize(app, None)?)
        .item(&MenuItem::with_id(
            app,
            "close-window",
            "Close Window",
            true,
            Some("CmdOrCtrl+Shift+W"),
        )?)
        .build()?;
    #[cfg(debug_assertions)]
    let view = SubmenuBuilder::new(app, "View")
        .item(&MenuItem::with_id(
            app,
            "developer-tools",
            "Developer Tools",
            true,
            Some("CmdOrCtrl+Alt+I"),
        )?)
        .build()?;
    let help = SubmenuBuilder::with_id(app, tauri::menu::HELP_SUBMENU_ID, "帮助")
        .text("join-discord", "加入 Folio Discord 社区")
        .build()?;
    let menu = MenuBuilder::new(app).items(&[&folio, &edit]);
    #[cfg(debug_assertions)]
    let menu = menu.item(&view);
    menu.items(&[&window, &help]).build()
}

pub fn run() {
    let builder = tauri::Builder::default()
        .manage(open_files::OpenFilesState::from_cli())
        .manage(UnsavedExternalState::default())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
                && window.state::<UnsavedExternalState>().should_prevent()
            {
                api.prevent_close();
                wake_main(
                    window.app_handle(),
                    "folio://window-close-requested",
                    CloseRequest { exit_app: false },
                );
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            set_unsaved_external_state,
            confirm_close_window,
            get_server_info,
            show_main_window,
            pick_folder,
            pick_save_bundle_file,
            pick_open_bundle_file,
            reveal_in_finder,
            open_files::take_pending_external_files,
            open_files::get_pending_external_files,
            open_files::ack_external_files,
            file_associations::get_default_app_state,
            file_associations::set_default_app_extensions,
            file_associations::restore_default_app_extensions,
            file_associations::query_custom_extension,
            file_associations::remove_custom_extension,
            file_associations::complete_default_app_onboarding
        ])
        .setup(|app| {
            let data_dir = desktop_data_dir(
                std::env::var_os("FOLIO_DATA_DIR").map(PathBuf::from),
                &std::env::current_dir()?,
                cfg!(debug_assertions),
            )?;
            let server = tauri::async_runtime::block_on(DesktopServer::start(data_dir.clone()))?;
            app.manage(desktop_prefs::PrefsStore::new(&data_dir.canonicalize()?));
            app.manage(server);
            open_files::start(app.handle());
            let main = app.get_webview_window("main").ok_or("找不到主窗口")?;
            tauri::async_runtime::spawn(async move {
                show_after_timeout(
                    || main.is_visible().unwrap_or(false),
                    || {
                        if let Err(error) = main.show() {
                            eprintln!("无法显示 Folio 主窗口：{error}");
                        }
                    },
                )
                .await;
            });
            Ok(())
        });
    #[cfg(target_os = "macos")]
    let builder = builder.menu(mac_menu).on_menu_event(|app, event| {
        if event.id().as_ref() == "join-discord" {
            // Only open the fixed community invite. No document data leaves Folio.
            let result = std::process::Command::new("/usr/bin/open")
                .arg(DISCORD_INVITE)
                .status();
            if !result.is_ok_and(|status| status.success()) {
                app.dialog()
                    .message(format!("请在浏览器中打开 {DISCORD_INVITE}"))
                    .title("无法打开 Discord 邀请")
                    .show(|_| {});
            }
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            match event.id().as_ref() {
                "close-window" => {
                    if let Err(error) = window.close() {
                        eprintln!("无法关闭 Folio 窗口：{error}");
                    }
                }
                #[cfg(debug_assertions)]
                "developer-tools" if window.is_devtools_open() => window.close_devtools(),
                #[cfg(debug_assertions)]
                "developer-tools" => window.open_devtools(),
                _ => {}
            }
        }
    });
    builder
        .build(tauri::generate_context!())
        .expect("无法启动 Folio 桌面应用")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => open_files::opened(app, urls),
            RunEvent::ExitRequested { api, .. }
                if app.state::<UnsavedExternalState>().should_prevent() =>
            {
                api.prevent_exit();
                wake_main(
                    app,
                    "folio://window-close-requested",
                    CloseRequest { exit_app: true },
                );
            }
            RunEvent::Exit => app.state::<DesktopServer>().shutdown(),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discord_invite_matches_about_panel_readme_and_release_notes() {
        for text in [
            include_str!("../Credits.html"),
            include_str!("../../README.md"),
            include_str!("../../.github/workflows/tests.yml"),
        ] {
            assert!(text.contains(DISCORD_INVITE));
        }
    }

    #[test]
    fn main_starts_hidden_and_fallback_only_shows_a_missing_first_frame() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = &config["app"]["windows"][0];
        assert_eq!(main["label"], "main");
        assert_eq!(main["visible"], false);
        let _: fn(tauri::AppHandle) -> Result<(), String> = show_main_window;
        tauri::async_runtime::block_on(async {
            let start = std::time::Instant::now();
            let mut shown = false;
            tokio::join!(
                show_after_timeout(|| false, || shown = true),
                show_after_timeout(|| true, || panic!("already visible")),
            );
            assert!(shown);
            assert!(start.elapsed() >= FIRST_FRAME_TIMEOUT);
        });
    }

    #[test]
    fn only_debug_defaults_to_an_existing_checkout_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let checkout = temp.path();
        let production = dirs::data_local_dir().unwrap().join("Folio");
        assert_eq!(desktop_data_dir(None, checkout, true).unwrap(), production);
        std::fs::create_dir(checkout.join("data")).unwrap();
        std::fs::write(checkout.join("data/workspace.json"), "{}").unwrap();
        assert_eq!(desktop_data_dir(None, checkout, true).unwrap(), checkout);
        assert_eq!(desktop_data_dir(None, checkout, false).unwrap(), production);
        let configured = Some(PathBuf::from("portable"));
        assert_eq!(
            desktop_data_dir(configured, checkout, false).unwrap(),
            checkout.join("portable")
        );
        assert!(
            desktop_data_dir(
                Some(PathBuf::from("./data")),
                &checkout.join("Folio.app/Contents/MacOS"),
                false,
            )
            .is_err()
        );
    }

    #[test]
    fn embedded_server_has_a_random_port_and_drains_sse_on_exit() {
        let workspace = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let server =
            tauri::async_runtime::block_on(DesktopServer::start(workspace.path().into())).unwrap();
        let second =
            tauri::async_runtime::block_on(DesktopServer::start(other.path().into())).unwrap();
        assert!(
            server
                .handle
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .bootstrap_code
                .is_none()
        );
        assert_ne!(server.info.port, second.info.port);
        assert_ne!(server.info.token, second.info.token);
        assert!(workspace.path().join("notes/欢迎使用 Folio.md").is_file());
        let mut events = tauri::async_runtime::block_on(async {
            let base = format!("http://127.0.0.1:{}", server.info.port);
            for origin in ["tauri://localhost", "http://tauri.localhost"] {
                let response = server
                    .client
                    .post(format!("{base}/api/v1/bootstrap"))
                    .header("Origin", origin)
                    .header("X-Workspace-Token", &server.info.token)
                    .json(&serde_json::json!({}))
                    .send()
                    .await
                    .unwrap();
                assert!(response.status().is_success());
                assert_eq!(response.headers()["access-control-allow-origin"], origin);
            }
            let error = server
                .reveal(RevealTarget {
                    doc_id: None,
                    root_id: Some("root_unmounted".into()),
                    folder_path: None,
                })
                .await
                .unwrap_err();
            assert_eq!(error, "找不到挂载目录");
            let error = server
                .reveal(RevealTarget {
                    doc_id: None,
                    root_id: Some("default".into()),
                    folder_path: Some("../data".into()),
                })
                .await
                .unwrap_err();
            assert_eq!(error, "路径包含非法或保留名称");
            let mut events = server
                .client
                .get(format!("{base}/api/v1/events"))
                .query(&[("token", &server.info.token)])
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            assert!(events.chunk().await.unwrap().is_some());
            events
        });
        server.shutdown();
        tauri::async_runtime::block_on(async { while events.chunk().await.unwrap().is_some() {} });
        assert!(std::net::TcpStream::connect(("127.0.0.1", server.info.port)).is_err());
        second.shutdown();
    }
}

#[cfg(test)]
#[test]
fn dirty_external_close_requires_confirmation_and_rearms() {
    let state = UnsavedExternalState::default();
    assert!(!state.should_prevent());
    state.set_dirty(true);
    assert!(state.should_prevent());
    assert!(state.should_prevent());
    state.confirm();
    assert!(!state.should_prevent());
    state.set_dirty(false);
    assert!(!state.should_prevent());
    state.set_dirty(true);
    assert!(state.should_prevent());
    state.set_dirty(false);
    assert!(!state.should_prevent());
    assert_eq!(
        serde_json::to_value(CloseRequest { exit_app: true }).unwrap(),
        serde_json::json!({"exitApp":true})
    );
}
