use crate::{
    desktop_prefs::{DesktopPrefs, PrefsStore, PreviousHandler},
    open_files::OpenFilesState,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    id: &'static str,
    category: &'static str,
    category_label: &'static str,
    label: &'static str,
    extensions: &'static [&'static str],
    recommended: bool,
}

const fn group(
    id: &'static str,
    category: (&'static str, &'static str),
    label: &'static str,
    extensions: &'static [&'static str],
    recommended: bool,
) -> Group {
    Group {
        id,
        category: category.0,
        category_label: category.1,
        label,
        extensions,
        recommended,
    }
}

const DOCS: (&str, &str) = ("docs", "文档与笔记");
const DATA: (&str, &str) = ("data", "日志与数据");
const SCRIPTS: (&str, &str) = ("scripts", "配置与脚本");
const GROUPS: &[Group] = &[
    group(
        "md",
        DOCS,
        "Markdown 文档",
        &["md", "markdown", "mdx"],
        true,
    ),
    group("txt", DOCS, "纯文本", &["txt"], true),
    group("log", DATA, "日志文件", &["log"], true),
    group("json", DATA, "JSON 数据", &["json"], false),
    group("yaml", DATA, "YAML 配置", &["yaml", "yml"], false),
    group("toml", DATA, "TOML 配置", &["toml"], false),
    group("xml", DATA, "XML 文档", &["xml"], false),
    group("csv", DATA, "CSV 表格", &["csv"], false),
    group("sql", SCRIPTS, "SQL 脚本", &["sql"], false),
    group("ini", SCRIPTS, "配置文件", &["ini", "conf", "cfg"], false),
    group(
        "shell",
        SCRIPTS,
        "Shell 脚本",
        &["sh", "zsh", "bash"],
        false,
    ),
];

fn normalize(input: &str) -> Result<String, String> {
    let ext = input.trim().trim_start_matches('.').to_ascii_lowercase();
    if !(1..=16).contains(&ext.len())
        || !ext.as_bytes()[0].is_ascii_alphanumeric()
        || !ext
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(
            "扩展名须为 1 至 16 位，以英文字母或数字开头，仅允许字母、数字、下划线和连字符".into(),
        );
    }
    Ok(ext)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DefaultAppRuntimeStatus {
    platform: &'static str,
    supported: bool,
    is_app_bundle: bool,
    can_manage_defaults: bool,
    app_bundle_path: Option<String>,
    app_bundle_id: Option<String>,
    unsupported_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppHandlerInfo {
    app_name: String,
    bundle_id: Option<String>,
    app_path: String,
    uti: Option<String>,
    #[serde(default)]
    is_folio: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedPreviousHandler {
    #[serde(flatten)]
    handler: PreviousHandler,
    exists_on_disk: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExtensionHandlerStatus {
    ext: String,
    uti: Option<String>,
    current: Option<AppHandlerInfo>,
    is_folio: bool,
    previous: Option<SavedPreviousHandler>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileAssociationItem {
    #[serde(flatten)]
    group: &'static Group,
    is_folio: bool,
    is_partial_folio: bool,
    primary_handler: Option<AppHandlerInfo>,
    previous_handler: Option<SavedPreviousHandler>,
    details: Vec<ExtensionHandlerStatus>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DefaultAppState {
    runtime: DefaultAppRuntimeStatus,
    onboarding_completed: bool,
    should_show_onboarding: bool,
    items: Vec<FileAssociationItem>,
    custom_items: Vec<ExtensionHandlerStatus>,
}

#[derive(Serialize)]
struct Failure {
    ext: String,
    error: String,
}

#[derive(Serialize)]
pub(crate) struct DefaultAppMutationResult {
    ok: bool,
    updated: Vec<String>,
    failed: Vec<Failure>,
    state: DefaultAppState,
}

#[derive(Default, Deserialize)]
struct Lookup {
    uti: Option<String>,
    current: Option<AppHandlerInfo>,
}

trait Workspace {
    fn query(&self, ext: &str) -> Result<Lookup, String>;
    fn set(&self, uti: &str, path: &str, bundle_id: Option<&str>) -> Result<(), String>;
}

struct System;

#[cfg(not(target_os = "macos"))]
impl System {
    fn runtime() -> Result<DefaultAppRuntimeStatus, String> {
        Ok(DefaultAppRuntimeStatus {
            platform: std::env::consts::OS,
            supported: false,
            is_app_bundle: false,
            can_manage_defaults: false,
            app_bundle_path: None,
            app_bundle_id: None,
            unsupported_reason: Some("仅 macOS 12 或更高版本支持管理默认应用".into()),
        })
    }
}

#[cfg(not(target_os = "macos"))]
impl Workspace for System {
    fn query(&self, _: &str) -> Result<Lookup, String> {
        Ok(Lookup::default())
    }
    fn set(&self, _: &str, _: &str, _: Option<&str>) -> Result<(), String> {
        Err("当前系统不支持管理默认应用".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::{CStr, CString, c_char};

    unsafe extern "C" {
        fn folio_runtime() -> *mut c_char;
        fn folio_handler(extension: *const c_char) -> *mut c_char;
        fn folio_set_handler(
            uti: *const c_char,
            path: *const c_char,
            bundle_id: *const c_char,
            error: *mut *mut c_char,
        ) -> bool;
        fn folio_free_string(raw: *mut c_char);
    }

    // SAFETY: raw must be null or an owned, NUL-terminated bridge result.
    unsafe fn take(raw: *mut c_char) -> Option<String> {
        if raw.is_null() {
            return None;
        }
        let value = unsafe { CStr::from_ptr(raw) }
            .to_string_lossy()
            .into_owned();
        unsafe { folio_free_string(raw) };
        Some(value)
    }

    fn decode<T: serde::de::DeserializeOwned>(value: Option<String>) -> Result<T, String> {
        serde_json::from_str(&value.ok_or("无法读取 macOS 默认应用信息")?)
            .map_err(|e| format!("无法解析默认应用信息：{e}"))
    }

    fn cstring(s: &str) -> Result<CString, String> {
        CString::new(s).map_err(|_| "应用路径或类型包含空字节".into())
    }

    fn set_result(success: bool, message: Option<String>) -> Result<(), String> {
        if success {
            Ok(())
        } else {
            Err(format!(
                "无法设置默认应用：{}",
                message.as_deref().unwrap_or("系统未提供错误详情")
            ))
        }
    }

    #[test]
    fn failed_set_without_an_allocated_message_is_an_error() {
        assert!(
            set_result(false, None)
                .unwrap_err()
                .contains("无法设置默认应用")
        );
        assert!(set_result(true, None).is_ok());
        // SAFETY: these invalid inputs must be rejected before reaching Launch Services.
        unsafe {
            assert!(folio_handler(std::ptr::null()).is_null());
            let mut raw = std::ptr::null_mut();
            assert!(!folio_set_handler(
                std::ptr::null(),
                c"/".as_ptr(),
                std::ptr::null(),
                &mut raw
            ));
            assert!(set_result(false, take(raw)).is_err());
            assert!(!folio_set_handler(
                c"public.text".as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut()
            ));
        }
    }

    impl System {
        pub(super) fn runtime() -> Result<DefaultAppRuntimeStatus, String> {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Bundle {
                supported: bool,
                app_bundle_path: Option<String>,
                app_bundle_id: Option<String>,
            }
            // SAFETY: each newly allocated bridge result is consumed exactly once.
            let bundle: Bundle = decode(unsafe { take(folio_runtime()) })?;
            let is_app_bundle = bundle.app_bundle_path.is_some();
            let reason = if !bundle.supported {
                Some("管理默认应用需要 macOS 12 或更高版本")
            } else if !is_app_bundle || bundle.app_bundle_id.is_none() {
                Some("当前为开发模式，请打开打包后的 Folio.app 再修改默认应用")
            } else {
                None
            };
            Ok(DefaultAppRuntimeStatus {
                platform: "macos",
                supported: bundle.supported,
                is_app_bundle,
                can_manage_defaults: reason.is_none(),
                app_bundle_path: bundle.app_bundle_path,
                app_bundle_id: bundle.app_bundle_id,
                unsupported_reason: reason.map(str::to_owned),
            })
        }
    }

    impl Workspace for System {
        fn query(&self, ext: &str) -> Result<Lookup, String> {
            let ext = cstring(ext)?;
            // SAFETY: the CString stays alive for the synchronous bridge call.
            decode(unsafe { take(folio_handler(ext.as_ptr())) })
        }

        fn set(&self, uti: &str, path: &str, bundle_id: Option<&str>) -> Result<(), String> {
            let uti = cstring(uti)?;
            let path = cstring(path)?;
            let id = bundle_id.map(cstring).transpose()?;
            let mut raw = std::ptr::null_mut();
            // SAFETY: the input strings and out pointer live through the call.
            // Obj-C copies inputs and returns an optional owned error buffer.
            unsafe {
                let success = folio_set_handler(
                    uti.as_ptr(),
                    path.as_ptr(),
                    id.as_ref().map_or(std::ptr::null(), |id| id.as_ptr()),
                    &mut raw,
                );
                set_result(success, take(raw))
            }
        }
    }
}

struct Associations<'a> {
    runtime: DefaultAppRuntimeStatus,
    system: &'a dyn Workspace,
    prefs: DesktopPrefs,
    path: &'a Path,
    opens: &'a OpenFilesState,
}

impl Associations<'_> {
    fn status(&self, ext: &str) -> Result<ExtensionHandlerStatus, String> {
        Ok(self.describe(ext, self.system.query(ext)?))
    }

    fn describe(&self, ext: &str, Lookup { uti, mut current }: Lookup) -> ExtensionHandlerStatus {
        let id = self
            .runtime
            .app_bundle_id
            .as_deref()
            .unwrap_or("app.folio.workbench");
        if let Some(handler) = &mut current {
            handler.is_folio = handler.bundle_id.as_deref() == Some(id)
                || self.runtime.app_bundle_path.as_deref() == Some(&handler.app_path);
        }
        let previous = self
            .prefs
            .previous_handlers
            .get(ext)
            .map(|handler| SavedPreviousHandler {
                exists_on_disk: Path::new(&handler.app_path).is_dir(),
                handler: handler.clone(),
            });
        ExtensionHandlerStatus {
            ext: ext.into(),
            uti,
            is_folio: current.as_ref().is_some_and(|h| h.is_folio),
            current,
            previous,
        }
    }

    fn item(
        group: &'static Group,
        query: &mut impl FnMut(&str) -> Result<ExtensionHandlerStatus, String>,
    ) -> Result<FileAssociationItem, String> {
        let details = group
            .extensions
            .iter()
            .map(|ext| query(ext))
            .collect::<Result<Vec<_>, _>>()?;
        let is_folio = details.iter().all(|d| d.is_folio);
        Ok(FileAssociationItem {
            group,
            is_folio,
            is_partial_folio: !is_folio && details.iter().any(|d| d.is_folio),
            primary_handler: details[0].current.clone(),
            previous_handler: details.iter().find_map(|d| d.previous.clone()),
            details,
        })
    }

    fn state(&self) -> Result<DefaultAppState, String> {
        self.state_with(|ext| self.status(ext))
    }

    fn state_with(
        &self,
        mut query: impl FnMut(&str) -> Result<ExtensionHandlerStatus, String>,
    ) -> Result<DefaultAppState, String> {
        let items = GROUPS
            .iter()
            .map(|g| Self::item(g, &mut query))
            .collect::<Result<_, _>>()?;
        let custom_items = self
            .prefs
            .custom_extensions
            .iter()
            .map(|e| query(e))
            .collect::<Result<_, _>>()?;
        let onboarding_completed = self.prefs.default_app_onboarding_completed;
        Ok(DefaultAppState {
            runtime: self.runtime.clone(),
            onboarding_completed,
            items,
            custom_items,
            should_show_onboarding: self.runtime.can_manage_defaults
                && !onboarding_completed
                && !self.opens.opened_on_launch(),
        })
    }

    fn custom(&mut self, ext: String, remember: bool) -> Result<ExtensionHandlerStatus, String> {
        let status = self.status(&ext)?;
        if remember
            && !GROUPS.iter().any(|g| g.extensions.contains(&ext.as_str()))
            && !self.prefs.custom_extensions.contains(&ext)
        {
            self.prefs.custom_extensions.push(ext);
            self.prefs.save(self.path)?;
        }
        Ok(status)
    }

    fn snapshot(&mut self, before: &[ExtensionHandlerStatus]) -> Result<(), String> {
        let saved_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let mut changed = false;
        for status in before {
            if let Some(handler) = &status.current
                && !handler.is_folio
                && Path::new(&handler.app_path).is_dir()
            {
                self.prefs.previous_handlers.insert(
                    status.ext.clone(),
                    PreviousHandler {
                        app_name: handler.app_name.clone(),
                        bundle_id: handler.bundle_id.clone(),
                        app_path: handler.app_path.clone(),
                        uti: status.uti.clone(),
                        saved_at_ms,
                    },
                );
                changed = true;
            }
        }
        if changed {
            self.prefs.save(self.path)?;
        }
        Ok(())
    }

    fn target<'a>(
        &'a self,
        status: &'a ExtensionHandlerStatus,
        restore: bool,
    ) -> Result<(&'a str, Option<&'a str>), String> {
        if !restore {
            let path = self
                .runtime
                .app_bundle_path
                .as_deref()
                .ok_or("找不到 Folio.app")?;
            return Ok((path, self.runtime.app_bundle_id.as_deref()));
        }
        let previous = status.previous.as_ref().ok_or("没有保存原默认应用")?;
        if !previous.exists_on_disk {
            return Err("原默认应用已卸载或移动".into());
        }
        let handler = &previous.handler;
        if handler.uti.is_some() && handler.uti != status.uti {
            return Err("文件类型已变化，无法安全恢复".into());
        }
        Ok((&handler.app_path, handler.bundle_id.as_deref()))
    }

    fn apply(&self, before: &[ExtensionHandlerStatus], restore: bool) -> Vec<Result<(), String>> {
        let mut writes = HashMap::new();
        before
            .iter()
            .map(|status| {
                let uti = status.uti.as_deref().ok_or("无法识别文件类型")?;
                if matches!(uti, "public.data" | "public.item") {
                    return Err("不能修改通用文件类型".into());
                }
                let (path, id) = self.target(status, restore)?;
                // Only recheck before a physical write. An alias sharing the same
                // UTI will already see the restored handler after the first write.
                let write = || {
                    if restore {
                        let live = self.status(&status.ext)?;
                        if !live.is_folio || live.uti != status.uti {
                            return Err("当前默认应用已变化，请先刷新并确认后再恢复".into());
                        }
                    }
                    self.system.set(uti, path, id)
                };
                let (target, result) = writes.entry(uti).or_insert_with(|| (path, write()));
                if *target != path {
                    return Err("相同文件类型的原应用不一致".into());
                }
                result.clone()
            })
            .collect()
    }

    fn mutate(
        &mut self,
        extensions: Vec<String>,
        restore: bool,
    ) -> Result<DefaultAppMutationResult, String> {
        if !self.runtime.can_manage_defaults {
            return Err(self
                .runtime
                .unsupported_reason
                .clone()
                .unwrap_or_else(|| "无法管理默认应用".into()));
        }
        let mut failed = Vec::new();
        let mut before = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for input in extensions {
            let ext = normalize(&input)?;
            if seen.insert(ext.clone()) {
                match self.status(&ext) {
                    Ok(status) => before.push(status),
                    Err(error) => failed.push(Failure { ext, error }),
                }
            }
        }
        // Aliases may share a UTI. Capture every original before changing any of them.
        if !restore {
            self.snapshot(&before)?;
        }

        let outcomes = self.apply(&before, restore);

        // Read back after the entire batch, including failed callbacks and unremembered types.
        let state = self.state_with(|ext| {
            self.status(ext).or_else(|error| {
                if !failed.iter().any(|f| f.ext == ext) {
                    failed.push(Failure {
                        ext: ext.into(),
                        error,
                    });
                }
                Ok(self.describe(ext, Lookup::default()))
            })
        })?;
        let mut updated = Vec::new();
        for (status, write) in before.into_iter().zip(outcomes) {
            let ext = status.ext;
            if failed.iter().any(|f| f.ext == ext) {
                continue;
            }
            let actual = state
                .items
                .iter()
                .flat_map(|item| &item.details)
                .chain(&state.custom_items)
                .find(|d| d.ext == ext)
                .cloned()
                .map_or_else(|| self.status(&ext), Ok);
            let actual = match actual {
                Ok(actual) => actual,
                Err(error) => {
                    failed.push(Failure { ext, error });
                    continue;
                }
            };
            let matches = if restore {
                status.previous.is_some_and(|saved| {
                    actual
                        .current
                        .as_ref()
                        .is_some_and(|h| h.app_path == saved.handler.app_path)
                })
            } else {
                actual.is_folio
            };
            if let Err(error) = write {
                failed.push(Failure { ext, error });
            } else if !matches {
                failed.push(Failure {
                    ext,
                    error: "系统回读的默认应用与请求不一致，请确认系统提示后重试".into(),
                });
            } else {
                updated.push(ext);
            }
        }
        Ok(DefaultAppMutationResult {
            ok: failed.is_empty(),
            updated,
            failed,
            state,
        })
    }
}

async fn run<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&mut Associations<'_>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<PrefsStore>();
        let path = store.0.lock().map_err(|_| "桌面偏好锁不可用")?;
        operation(&mut Associations {
            runtime: System::runtime()?,
            system: &System,
            prefs: DesktopPrefs::load(&path)?,
            path: &path,
            opens: &app.state::<OpenFilesState>(),
        })
    })
    .await
    .map_err(|e| format!("默认应用操作失败：{e}"))?
}

#[tauri::command]
pub(crate) async fn get_default_app_state(app: AppHandle) -> Result<DefaultAppState, String> {
    run(app, |a| a.state()).await
}

#[tauri::command]
pub(crate) async fn set_default_app_extensions(
    app: AppHandle,
    extensions: Vec<String>,
) -> Result<DefaultAppMutationResult, String> {
    run(app, move |a| a.mutate(extensions, false)).await
}

#[tauri::command]
pub(crate) async fn restore_default_app_extensions(
    app: AppHandle,
    extensions: Vec<String>,
) -> Result<DefaultAppMutationResult, String> {
    run(app, move |a| a.mutate(extensions, true)).await
}

#[tauri::command]
pub(crate) async fn query_custom_extension(
    app: AppHandle,
    extension: String,
    remember: Option<bool>,
) -> Result<ExtensionHandlerStatus, String> {
    let ext = normalize(&extension)?;
    run(app, move |a| a.custom(ext, remember.unwrap_or(false))).await
}

#[tauri::command]
pub(crate) async fn remove_custom_extension(
    app: AppHandle,
    extension: String,
) -> Result<DefaultAppState, String> {
    let ext = normalize(&extension)?;
    run(app, move |a| {
        a.prefs.custom_extensions.retain(|e| e != &ext);
        a.prefs.save(a.path)?;
        a.state()
    })
    .await
}

#[tauri::command]
pub(crate) async fn complete_default_app_onboarding(
    app: AppHandle,
) -> Result<DefaultAppState, String> {
    run(app, |a| {
        a.prefs.default_app_onboarding_completed = true;
        a.prefs.save(a.path)?;
        a.state()
    })
    .await
}

#[cfg(test)]
mod tests;
