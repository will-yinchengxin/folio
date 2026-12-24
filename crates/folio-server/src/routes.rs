use crate::{ApiError, ApiResult, AppState, auth};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, OriginalUri, State, rejection::JsonRejection},
    http::{
        Method, Uri,
        header::{CACHE_CONTROL, CONTENT_TYPE},
    },
    middleware,
    response::{Html, IntoResponse, Response, Sse, sse::Event},
    routing::{get, post},
};
use folio_core::{Command, FolioError as Error, Result, WorkspaceEvent, fileio, security};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{convert::Infallible, env, time::Duration};

pub(super) fn router(s: AppState) -> Router {
    const MIB: usize = 1024 * 1024;
    // Six bytes per escaped control character, plus room for the JSON envelope.
    let document = post(command).layer(DefaultBodyLimit::max(97 * MIB));
    let upload = post(command).layer(DefaultBodyLimit::max(24 * MIB));
    Router::new()
        .route(
            "/api/v1/health",
            get(|| async { Json(json!({"ok":true,"version":env!("CARGO_PKG_VERSION")})) }),
        )
        .route("/api/v1/events", get(events))
        .route("/api/v1/assets/raw", get(raw))
        .route("/api/asset", get(raw))
        .route("/api/v1/doc/save", document.clone())
        .route("/api/v1/doc/create", document.clone())
        .route("/api/v1/doc/diff", document)
        .route("/api/v1/assets/upload", upload)
        .route(
            "/api/v1/{*action}",
            post(command).layer(DefaultBodyLimit::max(2 * MIB)),
        )
        .fallback(static_file)
        .method_not_allowed_fallback(|| async { ApiError(Error::missing("接口不存在")) })
        .layer(middleware::from_fn_with_state(s.clone(), auth::guard))
        .layer(middleware::map_response(auth::security_headers))
        .with_state(s)
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> ApiResult<T> {
    Ok(tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| Error::io(e.to_string()))??)
}

fn native() -> bool {
    if env::var_os("FOLIO_HEADLESS").is_some()
        || env::var_os("SSH_CONNECTION").is_some()
        || env::var_os("CI").is_some()
    {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata("/dev/console").is_ok_and(|m| m.uid() != 0)
    }
    #[cfg(not(target_os = "macos"))]
    {
        cfg!(windows)
            || env::var_os("DISPLAY").is_some()
            || env::var_os("WAYLAND_DISPLAY").is_some()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reveal {
    doc_id: Option<String>,
    root_id: Option<String>,
    folder_path: Option<String>,
}

async fn command(
    State(s): State<AppState>,
    OriginalUri(uri): OriginalUri,
    payload: std::result::Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(body) = payload.map_err(|e| {
        if e.status() == axum::http::StatusCode::PAYLOAD_TOO_LARGE {
            Error::too_large("请求正文超过接口大小限制")
        } else {
            Error::invalid("需要合法的 JSON 请求")
        }
    })?;
    if !body.is_object() {
        return Err(Error::invalid("请求正文必须是对象").into());
    }
    let action = uri.path().trim_start_matches("/api/v1/");
    // Check decoded UTF-8 bytes before deserializing the rest of the command.
    let text_field = match action {
        "doc/save" => Some("text"),
        "doc/create" => Some("content"),
        "doc/diff" => Some("draftText"),
        _ => None,
    };
    if text_field
        .and_then(|key| body[key].as_str())
        .is_some_and(|text| text.len() > fileio::MAX_BYTES)
    {
        return Err(Error::too_large("文档正文超过 16 MiB").into());
    }
    let variant = match action {
        "bootstrap" => "Bootstrap",
        "tree" => "Tree",
        "roots/add" => "AddRoot",
        "roots/update" => "UpdateRoot",
        "roots/remove" => "RemoveRoot",
        "prefs/update" => "Preferences",
        "search" => "Search",
        "tags" => "Tags",
        "doc/read" => "Read",
        "assets/upload" => "Upload",
        "assets/list" => "AssetsList",
        "assets/trash" => "AssetsTrash",
        "assets/restore" => "AssetsRestore",
        "assets/delete" => "AssetsDelete",
        "assets/cleanup" => "AssetsCleanup",
        "doc/check" => "Check",
        "doc/save" => "Save",
        "doc/create" => "Create",
        "doc/folder" => "CreateFolder",
        "doc/rename" => "Rename",
        "doc/move" => "Move",
        "doc/delete" => "Delete",
        "folder/inspect" => "Inspect",
        "folder/rename" => "RenameFolder",
        "folder/move" => "MoveFolder",
        "folder/delete" => "DeleteFolder",
        "doc/history" => "History",
        "doc/preview" => "Preview",
        "doc/diff" => "Diff",
        "doc/restore" => "Restore",
        "doc/backlinks" => "Backlinks",
        "doc/resolve-link" => "ResolveLink",
        "trash/list" => "TrashList",
        "trash/restore" => "TrashRestore",
        "trash/delete" => "TrashDelete",
        "trash/empty" => "TrashEmpty",
        "dialog/pick-folder" => {
            if !native() {
                return Err(Error::io("没有可用的图形会话").into());
            }
            let path = tokio::spawn(async {
                rfd::AsyncFileDialog::new()
                    .pick_folder()
                    .await
                    .map(|file| file.path().to_owned())
            })
            .await
            .map_err(|_| Error::io("无法打开文件选择器"))?;
            return Ok(Json(json!({"path":path})));
        }
        "system/reveal" => {
            let q: Reveal = serde_json::from_value(body).map_err(Error::from)?;
            return Ok(Json(
                blocking(move || {
                    let path = s.service.reveal_path(
                        q.doc_id.as_deref(),
                        q.root_id.as_deref(),
                        q.folder_path.as_deref(),
                    )?;
                    if !cfg!(target_os = "macos") || !native() {
                        return Err(Error::io("Finder 不可用"));
                    }
                    if !std::process::Command::new("/usr/bin/open")
                        .arg("-R")
                        .arg(path)
                        .status()?
                        .success()
                    {
                        return Err(Error::io("无法在 Finder 显示"));
                    }
                    Ok(json!({"ok":true}))
                })
                .await?,
            ));
        }
        _ => return Err(Error::missing("接口不存在").into()),
    };
    let cmd: Command = serde_json::from_value(Value::Object(
        [(variant.to_owned(), body)].into_iter().collect(),
    ))
    .map_err(Error::from)?;
    let mut result = blocking(move || s.service.execute(cmd)).await?;
    if variant == "Bootstrap" {
        result["capabilities"] =
            json!({"nativePicker":native(),"revealInFinder":cfg!(target_os="macos")&&native()})
    }
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Image {
    doc_id: Option<String>,
    path: Option<String>,
    asset_id: Option<String>,
    #[serde(default, deserialize_with = "parse_trashed")]
    trashed: bool,
}
fn parse_trashed<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<bool, D::Error> {
    match String::deserialize(d)?.as_str() {
        "true" | "1" => Ok(true),
        "false" | "0" => Ok(false),
        _ => Err(serde::de::Error::custom("trashed 参数无效")),
    }
}
async fn raw(State(s): State<AppState>, uri: Uri) -> ApiResult<Response> {
    let q: Image = serde_urlencoded::from_str(uri.query().unwrap_or(""))
        .map_err(|_| Error::invalid("缺少图片参数"))?;
    if let Some(asset_id) = q.asset_id {
        let trashed = q.trashed;
        let (mime, bytes) = blocking(move || s.service.asset(&asset_id, trashed)).await?;
        let cache = if trashed {
            "private, no-store"
        } else {
            "private, max-age=31536000, immutable"
        };
        return Ok(([(CONTENT_TYPE, mime), (CACHE_CONTROL, cache)], bytes).into_response());
    }
    let (Some(doc_id), Some(path)) = (q.doc_id, q.path) else {
        return Err(Error::invalid("缺少 docId 或 path").into());
    };
    let immutable = path.starts_with("folio-asset://");
    let (mime, bytes) = blocking(move || s.service.image(&doc_id, &path)).await?;
    if immutable {
        Ok((
            [
                (CONTENT_TYPE, mime),
                (CACHE_CONTROL, "private, max-age=31536000, immutable"),
            ],
            bytes,
        )
            .into_response())
    } else {
        Ok(([(CONTENT_TYPE, mime)], bytes).into_response())
    }
}

async fn events(State(mut s): State<AppState>) -> impl IntoResponse {
    let mut rx = s.service.subscribe();
    let stream = async_stream::stream! {
        let mut heartbeat=tokio::time::interval(Duration::from_secs(15));
        loop{
            if *s.stop.borrow(){break}
            let event=tokio::select!{
                _=s.stop.changed()=>break,
                _=heartbeat.tick()=>WorkspaceEvent::heartbeat(),
                e=rx.recv()=>match e{
                    Ok(e)=>e,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>WorkspaceEvent::tree(None),
                    Err(_)=>break,
                }
            };
            yield Ok::<Event,Infallible>(Event::default().event("workspace").data(json!(event).to_string()));
        }
    };
    Sse::new(stream)
}

async fn static_file(State(s): State<AppState>, method: Method, uri: Uri) -> ApiResult<Response> {
    if uri.path().starts_with("/api/") {
        return Err(Error::missing("接口不存在").into());
    }
    let hint = || {
        Html("<!doctype html><meta charset=utf-8><title>Folio</title><h1>Folio 服务已启动</h1><p>请通过 --web-dir 指定前端构建目录。</p>").into_response()
    };
    let Some(dir) = s.web else { return Ok(hint()) };
    let rel = percent_encoding::percent_decode_str(uri.path().strip_prefix('/').unwrap_or(""))
        .decode_utf8()
        .map_err(|_| Error::invalid("URL 编码无效"))?
        .into_owned();
    let rel = if rel.is_empty() {
        "index.html".into()
    } else {
        rel
    };
    let index = rel == "index.html";
    let code = if method == Method::GET && uri.path() == "/" {
        uri.query()
            .and_then(|q| q.strip_prefix("code="))
            .map(str::to_owned)
    } else {
        None
    };
    let result = blocking(move || {
        let base = security::mount(&std::path::absolute(dir)?)?;
        let path = security::resolve(&base, &rel, false)?;
        let mime = mime_guess::from_path(&path).first_or_octet_stream();
        let mut raw = fileio::read(&path, fileio::MAX_BYTES)?;
        if index {
            let html = String::from_utf8(raw).map_err(|_| Error::invalid("无效的 HTML"))?;
            use subtle::ConstantTimeEq;
            let authorized = {
                let mut pending = s.bootstrap.lock().unwrap();
                pending
                    .take_if(|expected| {
                        code.as_deref().is_some_and(|value| {
                            bool::from(value.as_bytes().ct_eq(expected.as_bytes()))
                        })
                    })
                    .is_some()
            };
            raw = if authorized {
                let meta = format!(r#"<meta name="workspace-token" content="{}">"#, s.token);
                html.replace("__TOKEN__", &s.token).replacen(
                    "</head>",
                    &format!("{meta}</head>"),
                    1,
                )
            } else {
                html.replace("__TOKEN__", "")
            }
            .into_bytes();
        }
        Ok(([(CONTENT_TYPE, mime.to_string())], raw).into_response())
    })
    .await;
    match result {
        Err(e) if index && e.0.status() == 404 => Ok(hint()),
        other => other,
    }
}
