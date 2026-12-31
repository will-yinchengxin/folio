use crate::{ApiError, ApiResult, AppState, auth};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, OriginalUri, State, rejection::JsonRejection},
    http::{
        HeaderMap, Method, Uri,
        header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE},
    },
    middleware,
    response::{Html, IntoResponse, Response, Sse, sse::Event},
    routing::{get, post},
};
use folio_core::{
    BundleExportItem, BundleExportRequest, BundleSource, Command, FolioError as Error, Result,
    WorkspaceEvent, fileio, security,
};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{convert::Infallible, env, time::Duration};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, watch};

const ASSET_CACHE: &str = "private, no-store";
const IMMUTABLE: &str = "private, max-age=31536000, immutable";

pub(super) fn router(s: AppState) -> Router {
    if let Err(e) = staging_dir().and_then(|dir| clean_staging(&dir)) {
        eprintln!("暂存包清理失败：{e}");
    }
    const MIB: usize = 1024 * 1024;
    // Six bytes per escaped control character, plus room for the JSON envelope.
    let document_limit = DefaultBodyLimit::max(97 * MIB);
    let document = post(command).layer(document_limit);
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
        .route(
            "/api/v1/doc/export-markdown",
            post(download_markdown).layer(document_limit),
        )
        .route("/api/v1/doc/create", document.clone())
        .route("/api/v1/doc/diff", document)
        .route("/api/v1/assets/upload", upload)
        .route("/api/v1/bundle/export-download", post(download_bundle))
        .route(
            "/api/v1/bundle/upload",
            post(upload_bundle).layer(DefaultBodyLimit::max(UPLOAD_LIMIT)),
        )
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

fn json_error(e: JsonRejection) -> Error {
    if e.status() == axum::http::StatusCode::PAYLOAD_TOO_LARGE {
        Error::too_large("请求正文超过接口大小限制")
    } else {
        Error::invalid("需要合法的 JSON 请求")
    }
}

async fn command(
    State(s): State<AppState>,
    OriginalUri(uri): OriginalUri,
    payload: std::result::Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(body) = payload.map_err(json_error)?;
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
        "bundle/export" => "BundleExport",
        "bundle/inspect" => "BundleInspect",
        "bundle/plan" => "BundlePlan",
        "bundle/import" => "BundleImport",
        "bootstrap" => "Bootstrap",
        "tree" => "Tree",
        "roots/add" => "AddRoot",
        "roots/update" => "UpdateRoot",
        "roots/remove" => "RemoveRoot",
        "prefs/update" => "Preferences",
        "search" => "Search",
        "tags" => "Tags",
        "tasks" => "Tasks",
        "doc/read" => "Read",
        "assets/upload" => "Upload",
        "assets/list" => "AssetsList",
        "assets/trash" => "AssetsTrash",
        "assets/restore" => "AssetsRestore",
        "assets/delete" => "AssetsDelete",
        "assets/cleanup" => "AssetsCleanup",
        "doc/check" => "Check",
        "doc/external/close" => "CloseExternal",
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
        "system/reveal" | "doc/reveal" => {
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
    let mut cmd: Command = serde_json::from_value(Value::Object(
        [(variant.to_owned(), body)].into_iter().collect(),
    ))
    .map_err(Error::from)?;
    let mut result = blocking(move || {
        let cleanup = resolve_staged(&mut cmd)?;
        let result = s.service.execute(cmd)?;
        if let Some(path) = cleanup
            && let Err(e) = fs::remove_file(path)
        {
            eprintln!("清理已导入的暂存包失败：{e}");
        }
        Ok(result)
    })
    .await?;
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
        if q.doc_id.is_some() || q.path.is_some() {
            return Err(Error::invalid("assetId 不能与 docId 或 path 混用").into());
        }
        let trashed = q.trashed;
        let (mime, bytes) = blocking(move || s.service.asset(&asset_id, trashed)).await?;
        return Ok(([(CONTENT_TYPE, mime), (CACHE_CONTROL, ASSET_CACHE)], bytes).into_response());
    }
    if q.trashed {
        return Err(Error::invalid("trashed=true 仅适用于 assetId").into());
    }
    let (Some(doc_id), Some(path)) = (q.doc_id, q.path) else {
        return Err(Error::invalid("缺少 docId 或 path").into());
    };
    let centralized = path.starts_with("folio-asset://");
    let (mime, bytes) = blocking(move || s.service.image(&doc_id, &path)).await?;
    if centralized {
        Ok(([(CONTENT_TYPE, mime), (CACHE_CONTROL, ASSET_CACHE)], bytes).into_response())
    } else {
        Ok(([(CONTENT_TYPE, mime)], bytes).into_response())
    }
}

async fn events(State(s): State<AppState>) -> Response {
    workspace_events(s.service.subscribe(), s.stop)
}

fn workspace_events(
    mut rx: broadcast::Receiver<WorkspaceEvent>,
    mut stop: watch::Receiver<bool>,
) -> Response {
    let stream = async_stream::stream! {
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        while !*stop.borrow() {
            let event = tokio::select! {
                _ = stop.changed() => break,
                _ = heartbeat.tick() => Ok(WorkspaceEvent::heartbeat()),
                event = rx.recv() => event,
            };
            let message = match event {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    let data = json!({"type":"resync","reason":"lagged","skipped":skipped});
                    yield Ok::<Event, Infallible>(Event::default().event("workspace").data(data.to_string()));
                    // Older clients ignore unknown types but can still refresh the tree.
                    WorkspaceEvent::tree(None)
                }
                Err(broadcast::error::RecvError::Closed) => break,
            };
            yield Ok(Event::default().event("workspace").data(json!(message).to_string()));
        }
    };
    ([(CACHE_CONTROL, "no-store")], Sse::new(stream)).into_response()
}

// Vite uses an eight-character URL-safe hash before the extension.
fn hashed_asset(rel: &str) -> bool {
    let Some((stem, ext)) = rel
        .strip_prefix("assets/")
        .and_then(|path| path.rsplit('/').next())
        .and_then(|name| name.rsplit_once('.'))
    else {
        return false;
    };
    let name = stem.as_bytes();
    !ext.is_empty()
        && !ext.eq_ignore_ascii_case("html")
        && name.len() > 9
        && name[name.len() - 9] == b'-'
        && name[name.len() - 8..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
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
        let mut response = ([(CONTENT_TYPE, mime.to_string())], raw).into_response();
        if hashed_asset(&rel) {
            response.headers_mut().insert(
                CACHE_CONTROL,
                axum::http::HeaderValue::from_static(IMMUTABLE),
            );
        }
        Ok(response)
    })
    .await;
    match result {
        Err(e) if index && e.0.status() == 404 => Ok(hint()),
        other => other,
    }
}

const UPLOAD_LIMIT: usize = 512 * 1024 * 1024;
const STAGING_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const DEFAULT_NAME: &str = "folio-export.folio.zip";

fn staging_dir() -> Result<PathBuf> {
    let dir = env::temp_dir().canonicalize()?.join("folio-bundle-staging");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(e) = builder.create(&dir)
        && e.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    if !security::online(&dir) {
        return Err(Error::forbidden("暂存目录不安全"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if dir.metadata()?.mode() & 0o077 != 0 {
            return Err(Error::forbidden("暂存目录权限不安全"));
        }
    }
    Ok(dir)
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn expired(path: &Path) -> Result<bool> {
    Ok(path
        .symlink_metadata()?
        .modified()?
        .elapsed()
        .unwrap_or_default()
        > STAGING_TTL)
}

fn clean_staging(dir: &Path) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && entry
                .file_name()
                .to_str()
                .and_then(|n| n.strip_suffix(".folio.zip"))
                .is_some_and(valid_id)
            && expired(&entry.path()).unwrap_or(false)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

fn resolve_staged(cmd: &mut Command) -> Result<Option<PathBuf>> {
    let importing = matches!(cmd, Command::BundleImport { .. });
    let source = match cmd {
        Command::BundleInspect { source }
        | Command::BundlePlan { source, .. }
        | Command::BundleImport { source, .. } => source,
        _ => return Ok(None),
    };
    let BundleSource::Staged { staged_id } = source else {
        return Ok(None);
    };
    if !valid_id(staged_id) {
        return Err(Error::invalid("无效的 stagedId"));
    }
    let path = staging_dir()?.join(format!("{staged_id}.folio.zip"));
    if path.is_symlink() {
        return Err(Error::invalid("暂存路径无效"));
    }
    if expired(&path)? {
        let _ = fs::remove_file(&path);
        return Err(Error::missing("暂存包已过期或无效"));
    }
    *source = BundleSource::Path {
        path: path.to_string_lossy().into_owned(),
    };
    Ok(importing.then_some(path))
}

fn bundle_name(name: Option<&str>) -> String {
    let name = name
        .and_then(|n| n.rsplit(['/', '\\']).next())
        .unwrap_or_default();
    let mut safe: String = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | ':' | ';'))
        .take(120)
        .collect();
    if safe.trim().is_empty() || safe.starts_with('.') {
        return DEFAULT_NAME.into();
    }
    if !safe.to_ascii_lowercase().ends_with(".zip") {
        safe.push_str(".folio.zip");
    }
    safe
}

async fn upload_bundle(headers: HeaderMap, mut body: Body) -> ApiResult<Json<Value>> {
    if headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .is_some_and(|n| n > UPLOAD_LIMIT as u64)
    {
        return Err(Error::too_large("分享包超过 512 MiB").into());
    }
    let file_name = bundle_name(
        headers
            .get("x-file-name")
            .and_then(|v| v.to_str().ok())
            .and_then(|n| percent_encoding::percent_decode_str(n).decode_utf8().ok())
            .as_deref(),
    );
    let id = crate::secret();
    let (tmp, dir) = blocking(|| {
        let dir = staging_dir()?;
        clean_staging(&dir)?;
        Ok((tempfile::NamedTempFile::new_in(&dir)?, dir))
    })
    .await?;
    let (file, temp_path) = tmp.into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut size = 0;
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame.map_err(|_| Error::invalid("上传中断"))?.into_data() else {
            continue;
        };
        size += data.len();
        if size > UPLOAD_LIMIT {
            return Err(Error::too_large("分享包超过 512 MiB").into());
        }
        file.write_all(&data).await.map_err(Error::from)?;
    }
    if size == 0 {
        return Err(Error::invalid("上传文件为空").into());
    }
    file.flush().await.map_err(Error::from)?;
    drop(file);
    temp_path
        .persist_noclobber(dir.join(format!("{id}.folio.zip")))
        .map_err(|e| Error::from(e.error))?;
    Ok(Json(
        json!({"stagedId":id,"fileName":file_name,"sizeBytes":size}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Download {
    items: Vec<BundleExportItem>,
    include_attachments: Option<bool>,
    file_name: Option<String>,
}

async fn download_bundle(
    State(s): State<AppState>,
    payload: std::result::Result<Json<Download>, JsonRejection>,
) -> ApiResult<Response> {
    let Json(request) = payload.map_err(|_| Error::invalid("需要合法的导出请求"))?;
    let name = bundle_name(request.file_name.as_deref());
    let (dir, file, size) = blocking(move || {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(DEFAULT_NAME);
        s.service
            .execute(Command::BundleExport(BundleExportRequest {
                items: request.items,
                include_attachments: request.include_attachments,
                output_path: path.to_string_lossy().into_owned(),
            }))?;
        let file = fs::File::open(path)?;
        let size = file.metadata()?.len();
        Ok((dir, file, size))
    })
    .await?;
    Ok(zip_response(file, size, Some(dir), &name, DEFAULT_NAME))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkdownDownload {
    doc_id: String,
    text: Option<String>,
}

async fn download_markdown(
    State(s): State<AppState>,
    payload: std::result::Result<Json<MarkdownDownload>, JsonRejection>,
) -> ApiResult<Response> {
    let Json(request) = payload.map_err(json_error)?;
    let export = blocking(move || s.service.export_markdown(&request.doc_id, request.text)).await?;
    let response = zip_response(
        export.file,
        export.archive_bytes,
        None,
        &export.file_name,
        "folio-export.zip",
    );
    Ok((
        [
            ("X-Folio-Export-Assets", export.asset_count.to_string()),
            ("X-Folio-Export-Warnings", export.warning_count.to_string()),
            (
                "Access-Control-Expose-Headers",
                "Content-Disposition, X-Folio-Export-Assets, X-Folio-Export-Warnings".to_owned(),
            ),
        ],
        response,
    )
        .into_response())
}

fn zip_response(
    file: fs::File,
    size: u64,
    dir: Option<tempfile::TempDir>,
    name: &str,
    fallback: &str,
) -> Response {
    let ascii = if name.is_ascii() { name } else { fallback };
    const ENCODE: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC.remove(b'.');
    let encoded = percent_encoding::utf8_percent_encode(name, ENCODE);
    let disposition = format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}");
    let stream = async_stream::stream! {
        // Keep the directory alive until EOF or cancellation.
        let _dir=dir;
        let mut file=tokio::fs::File::from_std(file);
        let mut buf=vec![0;64*1024];
        loop{
            match file.read(&mut buf).await{
                Ok(0)=>break,
                Ok(n)=>yield Ok(buf[..n].to_vec()),
                Err(e)=>{yield Err(e);break}
            }
        }
    };
    (
        [
            (CONTENT_TYPE, "application/zip".to_owned()),
            (CONTENT_DISPOSITION, disposition),
            (CONTENT_LENGTH, size.to_string()),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lagged_sse_reports_gap_then_continues_with_retained_events() {
        let (tx, rx) = broadcast::channel(1);
        let (_signal, stop) = watch::channel(false);
        for _ in 0..3 {
            tx.send(WorkspaceEvent::doc("r", "r:m.md", None)).unwrap();
        }
        drop(tx);
        let bytes = workspace_events(rx, stop)
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes();
        let events: Vec<Value> = std::str::from_utf8(&bytes)
            .unwrap()
            .split_terminator("\n\n")
            .map(|frame| {
                serde_json::from_str(frame.strip_prefix("event: workspace\ndata: ").unwrap())
                    .unwrap()
            })
            .filter(|event: &Value| event["type"] != "heartbeat")
            .collect();
        assert_eq!(
            events,
            [
                json!({"type":"resync","reason":"lagged","skipped":2}),
                json!({"type":"tree_changed"}),
                json!({"type":"doc_deleted","docId":"r:m.md","rootId":"r"}),
            ]
        );
    }

    #[test]
    fn expired_access_removes_the_staged_file() {
        let staged_id = crate::secret();
        let path = staging_dir()
            .unwrap()
            .join(format!("{staged_id}.folio.zip"));
        fs::File::create_new(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - STAGING_TTL - Duration::from_secs(1))
            .unwrap();
        let mut cmd = Command::BundleInspect {
            source: BundleSource::Staged { staged_id },
        };
        assert_eq!(resolve_staged(&mut cmd).unwrap_err().status(), 404);
        assert!(!path.exists());
    }

    #[test]
    fn staging_cleanup_only_expires_bundle_files() {
        let dir = tempfile::tempdir().unwrap();
        let stale = dir.path().join(format!("{}.folio.zip", crate::secret()));
        let fresh = dir.path().join(format!("{}.folio.zip", crate::secret()));
        let unrelated = dir.path().join("other.folio.zip");
        for path in [&stale, &unrelated] {
            fs::File::create(path)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - STAGING_TTL - Duration::from_secs(1))
                .unwrap();
        }
        fs::write(&fresh, b"fresh").unwrap();
        clean_staging(dir.path()).unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists() && unrelated.exists());
    }
}
