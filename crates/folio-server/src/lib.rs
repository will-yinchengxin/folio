mod auth;
mod routes;

use axum::{
    Json, Router,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use folio_core::{FolioError, FolioService, WorkspacePaths};
use std::{
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};
use tokio::{net::TcpListener, sync::watch, task::JoinHandle};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: Option<PathBuf>,
    pub base_dir: Option<PathBuf>,
    pub web_dir: Option<PathBuf>,
}
impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".into(),
            port: 18761,
            data_dir: None,
            base_dir: None,
            web_dir: None,
        }
    }
}

pub struct ServerHandle {
    pub addr: SocketAddr,
    pub port: u16,
    pub token: String,
    pub bootstrap_code: Option<String>,
    pub shutdown: watch::Sender<bool>,
    pub service: Arc<FolioService>,
    task: JoinHandle<std::io::Result<()>>,
}
impl ServerHandle {
    pub async fn shutdown(mut self) -> std::io::Result<()> {
        self.shutdown.send_replace(true);
        match tokio::time::timeout(std::time::Duration::from_secs(3), &mut self.task).await {
            Ok(joined) => joined.map_err(std::io::Error::other)?,
            Err(_) => {
                self.task.abort();
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "服务退出超时",
                ))
            }
        }
    }
}

#[derive(Clone)]
struct AppState {
    service: Arc<FolioService>,
    port: u16,
    token: Arc<str>,
    web: Option<PathBuf>,
    bootstrap: Arc<std::sync::Mutex<Option<String>>>,
    stop: watch::Receiver<bool>,
}
struct ApiError(FolioError);
impl From<FolioError> for ApiError {
    fn from(e: FolioError) -> Self {
        Self(e)
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            StatusCode::from_u16(self.0.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(self.0),
        )
            .into_response()
    }
}
type ApiResult<T> = Result<T, ApiError>;

pub fn build_router(
    service: Arc<FolioService>,
    port: u16,
    token: String,
    web_dir: Option<PathBuf>,
    stop: watch::Receiver<bool>,
) -> Router {
    prepare_router(service, port, token, web_dir, stop).0
}

fn prepare_router(
    service: Arc<FolioService>,
    port: u16,
    token: String,
    web_dir: Option<PathBuf>,
    stop: watch::Receiver<bool>,
) -> (Router, Option<String>) {
    let web = web_dir.filter(|p| !p.as_os_str().is_empty());
    let code = web.as_ref().map(|_| secret());
    let app = routes::router(AppState {
        service,
        port,
        token: token.into(),
        web,
        bootstrap: Arc::new(std::sync::Mutex::new(code.clone())),
        stop,
    });
    (app, code)
}

fn secret() -> String {
    rand::random::<[u8; 32]>()
        .iter()
        .fold(String::with_capacity(64), |mut out, b| {
            use std::fmt::Write;
            write!(out, "{b:02x}").unwrap();
            out
        })
}

pub async fn start_server(config: ServerConfig) -> folio_core::Result<ServerHandle> {
    if !matches!(config.host.as_str(), "127.0.0.1" | "localhost") {
        return Err(FolioError::forbidden("仅允许本地回环地址"));
    }
    let bind_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, config.port));
    let listener = TcpListener::bind(bind_addr).await.map_err(|err| {
        let message = format!("无法监听 {bind_addr}，{err}");
        if err.kind() == std::io::ErrorKind::PermissionDenied {
            FolioError::forbidden(message)
        } else {
            FolioError::io(message)
        }
    })?;
    let addr = listener.local_addr()?;
    let port = addr.port();
    let token = secret();
    let service = tokio::task::spawn_blocking(move || {
        FolioService::open(WorkspacePaths::resolve(
            config.data_dir.as_deref(),
            config.base_dir.as_deref(),
        )?)
    })
    .await
    .map_err(|e| FolioError::io(e.to_string()))??;
    let service = Arc::new(service);
    let (shutdown, mut stop) = watch::channel(false);
    let (app, bootstrap_code) = prepare_router(
        Arc::clone(&service),
        port,
        token.clone(),
        config.web_dir,
        stop.clone(),
    );
    let task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = stop.changed().await;
            })
            .await
    });
    Ok(ServerHandle {
        addr,
        port,
        token,
        bootstrap_code,
        shutdown,
        service,
        task,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_bounds_stalled_connections() {
        let dir = tempfile::tempdir().unwrap();
        let paths = WorkspacePaths::resolve(Some(dir.path()), None).unwrap();
        let handle = ServerHandle {
            addr: "127.0.0.1:0".parse().unwrap(),
            port: 0,
            token: String::new(),
            bootstrap_code: None,
            shutdown: watch::channel(false).0,
            service: Arc::new(FolioService::open(paths).unwrap()),
            task: tokio::spawn(std::future::pending()),
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), handle.shutdown())
            .await
            .unwrap();
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
    }

    struct Connection(Option<tokio::io::DuplexStream>);
    impl axum::serve::Listener for Connection {
        type Io = tokio::io::DuplexStream;
        type Addr = ();
        async fn accept(&mut self) -> (Self::Io, ()) {
            match self.0.take() {
                Some(io) => (io, ()),
                None => std::future::pending().await,
            }
        }
        fn local_addr(&self) -> std::io::Result<()> {
            Ok(())
        }
    }
    async fn request(app: &Router, method: &str, path: &str, headers: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut client, server) = tokio::io::duplex(16384 + headers.len());
        let app = app.clone();
        let task =
            tokio::spawn(async move { axum::serve(Connection(Some(server)), app).await.unwrap() });
        let raw = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:8765\r\nConnection: close\r\n{headers}\r\n"
        );
        client.write_all(raw.as_bytes()).await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        task.abort();
        response
    }
    #[tokio::test]
    async fn update_root_and_inspect_before_trash() {
        use serde_json::{Value, json};
        use tempfile::TempDir;
        let dir = TempDir::new().unwrap();
        let paths = WorkspacePaths::resolve(Some(dir.path()), None).unwrap();
        let app = build_router(
            Arc::new(FolioService::open(paths).unwrap()),
            8765,
            "secret".into(),
            None,
            watch::channel(false).1,
        );
        let post = async |route: &str, body: Value| {
            let body = body.to_string();
            let headers = format!(
                "X-Workspace-Token: secret\r\nOrigin: tauri://localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let response = request(&app, "POST", &format!("/api/v1/{route}"), &headers).await;
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            serde_json::from_str::<Value>(response.split_once("\r\n\r\n").unwrap().1).unwrap()
        };
        let ext = TempDir::new().unwrap();
        let root = post("roots/add", json!({"path":ext.path(),"readOnly":true})).await;
        let id = &root["root"]["id"];
        let updated = post(
            "roots/update",
            json!({"rootId":id,"name":"示例","readOnly":false}),
        )
        .await;
        assert_eq!(updated["tree"][1]["name"], "示例");
        assert_eq!(updated["roots"][1]["readOnly"], false);
        assert_eq!(updated["root"]["id"], *id);
        post("doc/folder", json!({"rootId":id,"name":"章节"})).await;
        post(
            "doc/folder",
            json!({"rootId":id,"parentPath":"章节","name":"子目录"}),
        )
        .await;
        post(
            "doc/create",
            json!({"rootId":id,"folderPath":"章节/子目录","name":"备注.txt"}),
        )
        .await;
        std::fs::write(ext.path().join("章节/示例.bin"), b"demo").unwrap();
        let folder = json!({"rootId":id,"folderPath":"章节"});
        assert_eq!(
            post("folder/inspect", folder.clone()).await,
            json!({"files":2,"documents":1,"folders":1})
        );
        let deleted = post("folder/delete", folder).await;
        assert_eq!(deleted["removedCount"], json!({"files":2,"folders":1}));
        assert!(!ext.path().join("章节").exists());
    }

    #[tokio::test]
    async fn static_bootstrap_is_single_use_and_origin_matches_host() {
        let dir = tempfile::tempdir().unwrap();
        let web = dir.path().join("web");
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("index.html"), "<head></head>__TOKEN__").unwrap();
        let paths = WorkspacePaths::resolve(Some(dir.path()), None).unwrap();
        let service = Arc::new(FolioService::open(paths).unwrap());
        let (app, code) = prepare_router(
            service.clone(),
            8765,
            "secret".into(),
            Some(web),
            watch::channel(false).1,
        );
        let (desktop, no_code) = prepare_router(
            service,
            8765,
            "secret".into(),
            None,
            watch::channel(false).1,
        );
        assert!(no_code.is_none());
        assert!(!request(&desktop, "GET", "/", "").await.contains("secret"));
        for origin in ["tauri://localhost", "http://tauri.localhost"] {
            let headers = format!(
                "X-Workspace-Token: secret\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
            );
            assert!(
                request(&desktop, "POST", "/api/v1/bootstrap", &headers)
                    .await
                    .starts_with("HTTP/1.1 200")
            );
        }
        let code = code.unwrap();
        let path = format!("/?code={code}");
        for p in [
            "/",
            "/index.html",
            "/?code=wrong",
            &format!("{path}&code={code}"),
            &format!("/index.html?code={code}"),
        ] {
            let body = request(&app, "GET", p, "").await;
            assert!(body.starts_with("HTTP/1.1 200") && !body.contains("secret"));
        }
        let (a, b) = tokio::join!(
            request(&app, "GET", &path, ""),
            request(&app, "GET", &path, "")
        );
        assert_ne!(a.contains("secret"), b.contains("secret"));
        assert!(!request(&app, "GET", &path, "").await.contains("secret"));
        for header in [
            "Origin: http://localhost:8765",
            "Origin: tauri://localhost",
            "Origin: null",
            "Sec-Fetch-Site: same-origin",
            "User-Agent: Mozilla/5.0",
        ] {
            let headers = format!("X-Workspace-Token: secret\r\n{header}\r\n");
            assert!(
                request(&app, "POST", "/api/v1/bootstrap", &headers)
                    .await
                    .starts_with("HTTP/1.1 403")
            );
        }
        let valid = "X-Workspace-Token: secret\r\nOrigin: http://127.0.0.1:8765\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";
        assert!(
            request(&app, "POST", "/api/v1/bootstrap", valid)
                .await
                .starts_with("HTTP/1.1 200")
        );
    }
    fn test_app(dir: &tempfile::TempDir) -> Router {
        let paths = WorkspacePaths::resolve(Some(dir.path()), None).unwrap();
        build_router(
            Arc::new(FolioService::open(paths).unwrap()),
            8765,
            "secret".into(),
            None,
            watch::channel(false).1,
        )
    }

    async fn post_json(app: &Router, path: &str, body: serde_json::Value) -> String {
        let body = body.to_string();
        let headers = format!(
            "X-Workspace-Token: secret\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        request(app, "POST", path, &headers).await
    }

    fn assert_rejection(response: &str, status: u16) {
        let headers = response.split_once("\r\n\r\n").unwrap().0;
        assert!(
            headers.starts_with(&format!("HTTP/1.1 {status} ")),
            "{headers}"
        );
        for expected in [
            "cache-control: no-store",
            "x-content-type-options: nosniff",
            "referrer-policy: strict-origin",
            "x-frame-options: DENY",
            "content-security-policy: default-src 'self'",
        ] {
            assert!(headers.contains(expected), "{headers}");
        }
    }

    #[tokio::test]
    async fn default_auth_and_rejection_headers() {
        let dir = tempfile::tempdir().unwrap();
        let app = test_app(&dir);
        for (method, path) in [
            ("GET", "/api/future"),
            ("GET", "/api/v1/bootstrap"),
            ("POST", "/api/v1/health"),
            ("GET", "/api/v1/events"),
            ("GET", "/api/v1/assets/raw"),
            ("DELETE", "/api/v1/new"),
            ("GET", "/api/v1/new?token=secret"),
            ("GET", "/private"),
        ] {
            assert_rejection(&request(&app, method, path, "").await, 401);
        }
        assert_rejection(
            &request(&app, "GET", "/", "Origin: https://invalid.test\r\n").await,
            403,
        );
        assert_rejection(
            &request(&app, "GET", "/api/new", "X-Workspace-Token: secret\r\n").await,
            404,
        );
        assert_rejection(
            &request(&app, "GET", "/api/v1/assets/raw?token=secret", "").await,
            400,
        );
        assert!(
            request(&app, "GET", "/api/v1/health", "")
                .await
                .starts_with("HTTP/1.1 200")
        );
        assert!(
            request(
                &app,
                "OPTIONS",
                "/api/v1/tree",
                "Origin: tauri://localhost\r\n"
            )
            .await
            .starts_with("HTTP/1.1 204")
        );
    }

    #[tokio::test]
    async fn raw_trash_flags_and_compatibility_path() {
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let app = test_app(&dir);
        let upload = post_json(
            &app,
            "/api/v1/assets/upload",
            json!({"docId":"default:欢迎使用 Folio.md","filename":"a.gif","contentBase64":"R0lGODlh"}),
        ).await;
        assert!(upload.starts_with("HTTP/1.1 200"), "{upload}");
        let id = format!("{}.gif", &folio_core::fileio::digest(b"GIF89a")[..16]);
        assert!(
            post_json(&app, "/api/v1/assets/trash", json!({"ids":[id]}))
                .await
                .starts_with("HTTP/1.1 200")
        );
        for route in ["/api/v1/assets/raw", "/api/asset"] {
            for (flag, status) in [
                ("true", 200),
                ("1", 200),
                ("false", 404),
                ("0", 404),
                ("abc", 400),
            ] {
                let path = format!("{route}?token=secret&assetId={id}&trashed={flag}");
                let res = request(&app, "GET", &path, "").await;
                if status == 200 {
                    assert!(
                        res.starts_with("HTTP/1.1 200") && res.ends_with("GIF89a"),
                        "{res}"
                    );
                } else {
                    assert_rejection(&res, status);
                }
            }
        }
    }

    #[tokio::test]
    async fn command_body_limits_preserve_maximum_save_and_upload() {
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let app = test_app(&dir);
        const MIB: usize = 1024 * 1024;
        let big = post_json(&app, "/api/v1/search", json!({"query":"a".repeat(2*MIB)})).await;
        assert_rejection(&big, 413);
        assert!(big.contains("PAYLOAD_TOO_LARGE"));
        let doc = "default:欢迎使用 Folio.md";
        let path = dir.path().join("notes/欢迎使用 Folio.md");
        let version = folio_core::fileio::digest(&std::fs::read(&path).unwrap());
        let text = format!("```\n{}", "a".repeat(16 * MIB - 4));
        let saved = post_json(
            &app,
            "/api/v1/doc/save",
            json!({"docId":doc,"version":version,"text":text}),
        )
        .await;
        assert!(saved.starts_with("HTTP/1.1 200"));
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 16 * 1024 * 1024);
        // GIF89a followed by zero bytes. 10 MiB leaves one byte in the final group.
        let encoded = format!("R0lGODlh{}==", "A".repeat((10 * MIB).div_ceil(3) * 4 - 10));
        let uploaded = post_json(
            &app,
            "/api/v1/assets/upload",
            json!({"docId":doc,"filename":"a.gif","contentBase64":encoded}),
        )
        .await;
        assert!(
            uploaded.starts_with("HTTP/1.1 200") && uploaded.contains("\"size\":10485760"),
            "{uploaded}"
        );
        let too_large =
            post_json(&app, "/api/v1/doc/save", json!({"text":"b".repeat(24*MIB)})).await;
        assert_rejection(&too_large, 413);
    }

    #[tokio::test]
    async fn worst_case_six_byte_escaped_maximum_document_saves_successfully() {
        let dir = tempfile::tempdir().unwrap();
        let app = test_app(&dir);
        let path = dir.path().join("notes/欢迎使用 Folio.md");
        let version = folio_core::fileio::digest(&std::fs::read(&path).unwrap());
        let text = "\u{0001}".repeat(16 * 1024 * 1024);
        let saved = post_json(
            &app,
            "/api/v1/doc/save",
            serde_json::json!({"docId":"default:欢迎使用 Folio.md","version":version,"text":text}),
        )
        .await;
        assert!(
            saved.starts_with("HTTP/1.1 200"),
            "{:?}",
            saved.lines().next()
        );
        assert_eq!(std::fs::read(path).unwrap(), text.as_bytes());
    }

    #[tokio::test]
    async fn escaped_maximum_document_fits_only_document_routes() {
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let app = test_app(&dir);
        let path = dir.path().join("notes/欢迎使用 Folio.md");
        let version = folio_core::fileio::digest(&std::fs::read(&path).unwrap());
        let doc = "default:欢迎使用 Folio.md";
        let text = "\\".repeat(folio_core::fileio::MAX_BYTES);
        let saved = post_json(
            &app,
            "/api/v1/doc/save",
            json!({"docId":doc,"version":version,"text":text}),
        )
        .await;
        assert!(saved.starts_with("HTTP/1.1 200"));
        assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes());
        let big = post_json(
            &app,
            "/api/v1/search",
            json!({"query":"a".repeat(2*1024*1024)}),
        )
        .await;
        assert_rejection(&big, 413);
        let upload = post_json(
            &app,
            "/api/v1/assets/upload",
            json!({"contentBase64":"a".repeat(24*1024*1024)}),
        )
        .await;
        assert_rejection(&upload, 413);
        for (route, field) in [
            ("save", "text"),
            ("create", "content"),
            ("diff", "draftText"),
        ] {
            let body = json!({(field): "x".repeat(folio_core::fileio::MAX_BYTES+1)});
            assert_rejection(
                &post_json(&app, &format!("/api/v1/doc/{route}"), body).await,
                413,
            );
        }
    }
}
