use folio_server::{ServerConfig, ServerHandle, start_server};
use reqwest::{Client, RequestBuilder, Response};
use serde_json::{Value, json};
use std::{fs, time::Duration};
use tempfile::TempDir;

const IMMUTABLE: &str = "private, max-age=31536000, immutable";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const PNG_DATA_URL: &str = "data:image/png;base64,iVBORw0KGgo=";

struct Server {
    handle: ServerHandle,
    dir: TempDir,
    client: Client,
}
impl Server {
    async fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let handle = start_server(ServerConfig {
            port: 0,
            data_dir: Some(dir.path().into()),
            ..Default::default()
        })
        .await
        .unwrap();
        assert_ne!(handle.port, 0);
        assert_eq!(handle.addr.port(), handle.port);
        assert_eq!(handle.addr.ip().to_string(), "127.0.0.1");
        assert_eq!(handle.token.len(), 64);
        Self {
            handle,
            dir,
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap(),
        }
    }
    fn url(&self, path: &str) -> String {
        format!("http://{}/api/v1/{path}", self.handle.addr)
    }
    fn request(&self, path: &str) -> RequestBuilder {
        self.client
            .post(self.url(path))
            .header("X-Workspace-Token", &self.handle.token)
    }
    async fn send(&self, path: &str, body: Value, status: u16) -> Value {
        checked(self.request(path).json(&body).send().await.unwrap(), status).await
    }
    async fn post(&self, path: &str, body: Value) -> Value {
        self.send(path, body, 200).await
    }
    async fn raw_image(&self, route: &str, id: &str, path: &str) -> Response {
        self.client
            .get(format!("http://{}{route}", self.handle.addr))
            .query(&[("docId", id), ("path", path), ("token", &self.handle.token)])
            .send()
            .await
            .unwrap()
    }
    async fn stop(self) {
        tokio::time::timeout(Duration::from_secs(5), self.handle.shutdown())
            .await
            .unwrap()
            .unwrap()
    }
}
async fn checked(response: Response, status: u16) -> Value {
    let actual = response.status().as_u16();
    assert_eq!(response.headers()["cache-control"], "no-store");
    if status >= 400 {
        for (name, value) in [
            ("cache-control", "no-store"),
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "strict-origin"),
            ("x-frame-options", "DENY"),
        ] {
            assert_eq!(response.headers()[name], value);
        }
        assert!(
            response.headers()["content-security-policy"]
                .to_str()
                .unwrap()
                .contains("frame-ancestors 'none'")
        );
    }
    let body: Value = response.json().await.unwrap();
    assert_eq!(actual, status, "{body}");
    if status >= 400 {
        assert!(body["error"].is_string());
        assert!(body["details"].is_object());
        assert_eq!(
            body["code"],
            match status {
                400 => "VALIDATION_ERROR",
                401 => "UNAUTHORIZED",
                413 => "PAYLOAD_TOO_LARGE",
                403 => "FORBIDDEN",
                404 => "NOT_FOUND",
                409 => "CONFLICT",
                _ => "IO_ERROR",
            }
        );
    }
    body
}

async fn assert_document_image(s: &Server, id: &str, path: &str, bytes: &[u8], data_url: &str) {
    for route in ["/api/v1/assets/raw", "/api/asset"] {
        let raw = s.raw_image(route, id, path).await;
        assert_eq!(raw.status(), 200, "{route} {path}");
        assert_eq!(raw.headers()["content-type"], "image/png");
        assert_eq!(raw.headers()["cache-control"], "no-store");
        assert_eq!(raw.bytes().await.unwrap().as_ref(), bytes, "{route} {path}");
    }
    assert_eq!(
        s.post("doc/read", json!({"docId":id,"imagePath":path}))
            .await,
        json!({"image": data_url}),
        "{path}"
    );
}

async fn assert_document_image_error(s: &Server, id: &str, path: &str, status: u16, reason: &str) {
    let error = s
        .send("doc/read", json!({"docId":id,"imagePath":path}), status)
        .await;
    assert!(
        error["error"].as_str().unwrap().contains(reason),
        "{path}: {error}"
    );
    for route in ["/api/v1/assets/raw", "/api/asset"] {
        assert_eq!(
            checked(s.raw_image(route, id, path).await, status).await,
            error,
            "{route} {path}"
        );
    }
}

#[tokio::test]
async fn document_images_over_http_support_local_path_forms_and_external_grants() {
    let s = Server::new().await;
    let files = TempDir::new().unwrap();
    let markdown_dir = files.path().join("markdown");
    let text_dir = files.path().join("text");
    for dir in [&markdown_dir, &text_dir] {
        fs::create_dir_all(dir.join("assets")).unwrap();
    }
    let markdown = markdown_dir.join("note.md");
    let text = text_dir.join("note.txt");
    fs::write(&markdown, "# Markdown").unwrap();
    fs::write(&text, "Text").unwrap();
    for file in [
        "top.png",
        "assets/a.png",
        "assets/中文 截图.png",
        "assets/same.png",
    ] {
        fs::write(markdown_dir.join(file), PNG).unwrap();
    }
    let other_png = b"\x89PNG\r\n\x1a\n\x01";
    let other_url = "data:image/png;base64,iVBORw0KGgoB";
    fs::write(text_dir.join("assets/same.png"), other_png).unwrap();

    let service = &s.handle.service;
    let md = service.register_external_file(markdown.clone()).unwrap();
    let txt = service.register_external_file(text).unwrap();
    let absolute = markdown_dir.join("assets/a.png");
    let canonical = absolute.canonicalize().unwrap();
    let chinese = markdown_dir.join("assets/中文 截图.png");
    for path in [
        "top.png",
        "./assets/a.png",
        "assets/中文 截图.png",
        "./assets/中文 截图.png",
        absolute.to_str().unwrap(),
        canonical.to_str().unwrap(),
        chinese.to_str().unwrap(),
        &format!("file://{}", absolute.display()),
        &format!("file://localhost{}", absolute.display()),
    ] {
        assert_document_image(&s, &md.id, path, PNG, PNG_DATA_URL).await;
    }
    let same = "./assets/same.png";
    assert_document_image(&s, &md.id, same, PNG, PNG_DATA_URL).await;
    assert_document_image(&s, &txt.id, same, other_png, other_url).await;
    assert_document_image_error(
        &s,
        &md.id,
        text_dir.join("assets/same.png").to_str().unwrap(),
        400,
        "文档所在目录",
    )
    .await;
    assert_eq!(
        s.post(
            "doc/external/close",
            json!({"docId":md.id,"generation":md.generation})
        )
        .await["closed"],
        true
    );
    assert_document_image_error(&s, &md.id, same, 404, "授权已关闭").await;
    let reopened = service.register_external_file(markdown).unwrap();
    assert_eq!(reopened.id, md.id);
    assert!(reopened.generation > md.generation);
    assert_document_image(&s, &reopened.id, same, PNG, PNG_DATA_URL).await;
    assert_document_image(&s, &txt.id, same, other_png, other_url).await;

    let workspace = s.dir.path().join("notes/workspace.png");
    fs::write(&workspace, PNG).unwrap();
    for path in [
        workspace.to_str().unwrap(),
        &format!("file://{}", workspace.display()),
        &format!("FILE://LOCALHOST{}", workspace.display()),
    ] {
        assert_document_image(&s, "default:欢迎使用 Folio.md", path, PNG, PNG_DATA_URL).await;
    }
    s.stop().await;
}

#[tokio::test]
async fn raw_images_reject_mixed_parameters_and_accept_generation() {
    let s = Server::new().await;
    let notes = s.dir.path().join("notes");
    fs::write(notes.join("local.png"), PNG).unwrap();
    let entry = s
        .handle
        .service
        .register_external_file(notes.join("欢迎使用 Folio.md"))
        .unwrap();
    let upload = s.post("assets/upload", json!({
        "docId":"default:欢迎使用 Folio.md","filename":"a.png","contentBase64":"iVBORw0KGgo="
    })).await;
    let asset = ("assetId", upload["assetId"].as_str().unwrap());
    let doc = ("docId", entry.id.as_str());
    let path = ("path", "local.png");
    for route in ["/api/v1/assets/raw", "/api/asset"] {
        let get = || {
            s.client
                .get(format!("http://{}{route}", s.handle.addr))
                .query(&[("token", &s.handle.token)])
        };
        let raw = get()
            .query(&[doc, path])
            .query(&[("generation", entry.generation)])
            .send()
            .await
            .unwrap();
        assert_eq!(raw.status(), 200);
        assert_eq!(raw.bytes().await.unwrap().as_ref(), PNG);
        for query in [
            &[asset, doc][..],
            &[asset, path],
            &[asset, doc, path],
            &[doc, path, ("trashed", "true")],
            &[doc, path, ("trashed", "1")],
        ] {
            let response = get().query(query).send().await.unwrap();
            assert_eq!(response.status(), 400, "{route} {query:?}");
            checked(response, 400).await;
        }
    }
    s.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn document_images_reject_protected_hard_links_for_both_ids() {
    let s = Server::new().await;
    let notes = s.dir.path().join("notes");
    let entry = s
        .handle
        .service
        .register_external_file(notes.join("欢迎使用 Folio.md"))
        .unwrap();
    let protected = s.dir.path().join("data/private.png");
    fs::write(&protected, PNG).unwrap();
    fs::hard_link(protected, notes.join("hard-link.png")).unwrap();
    for id in [&entry.id, "default:欢迎使用 Folio.md"] {
        assert_document_image_error(&s, id, "hard-link.png", 400, "多重硬链接").await;
    }
    s.stop().await;
}

#[tokio::test]
async fn external_document_images_over_http_enforce_read_boundaries() {
    let s = Server::new().await;
    let files = TempDir::new().unwrap();
    let dir = files.path().join("document");
    fs::create_dir_all(dir.join("assets")).unwrap();
    fs::create_dir(dir.join(".hidden")).unwrap();
    fs::create_dir(dir.join("directory.png")).unwrap();
    let doc = dir.join("note.md");
    let code = dir.join("code.rs");
    fs::write(&doc, "# Markdown").unwrap();
    fs::write(&code, "fn main() {}\n").unwrap();
    let escape = files.path().join("escape.png");
    fs::write(&escape, PNG).unwrap();
    for image in ["assets/a.png", ".hidden/a.png", ".secret.png", "large.png"] {
        fs::write(dir.join(image), PNG).unwrap();
    }
    fs::OpenOptions::new()
        .write(true)
        .open(dir.join("large.png"))
        .unwrap()
        .set_len(folio_core::fileio::MAX_BYTES as u64 + 1)
        .unwrap();
    fs::write(dir.join("fake.png"), "not a PNG").unwrap();

    let service = &s.handle.service;
    let id = service.register_external_file(doc).unwrap().id;
    let code_id = service.register_external_file(code).unwrap().id;
    assert_document_image_error(
        &s,
        &code_id,
        "assets/a.png",
        400,
        "仅 Markdown 和文本笔记支持图片",
    )
    .await;
    let centralized = s.post("assets/upload", json!({
        "docId":"default:欢迎使用 Folio.md","filename":"a.png","contentBase64":"iVBORw0KGgo="
    })).await;
    assert_document_image_error(
        &s,
        &id,
        centralized["markdownPath"].as_str().unwrap(),
        400,
        "外部文件不支持引用工作区集中资源",
    )
    .await;
    for (path, reason) in [
        ("", "路径无效"),
        ("assets/a\n.png", "路径无效"),
        ("assets\\a.png", "路径无效"),
        ("../escape.png", "路径无效"),
        ("%2e%2e/escape.png", "非法或保留名称"),
        ("assets/../../escape.png", "路径无效"),
        ("//evil.org/a.png", "路径无效"),
        ("file://evil.org/a.png", "仅支持本机"),
        ("file:////evil.org/a.png", "路径无效"),
        ("file://localhost//evil.org/a.png", "路径无效"),
        ("https://evil.org/a.png", "路径无效"),
        (escape.to_str().unwrap(), "文档所在目录"),
        ("/etc/passwd", "文档所在目录"),
        (dir.to_str().unwrap(), "文档所在目录"),
        (".hidden/a.png", "非法或保留名称"),
        (".secret.png", "非法或保留名称"),
        ("fake.png", "图片格式无效"),
        ("large.png", "文件过大"),
        ("directory.png", "普通文件"),
    ] {
        assert_document_image_error(&s, &id, path, 400, reason).await;
    }
    assert_document_image_error(&s, &id, "assets/missing.png", 404, "不存在").await;

    let root_doc = s.dir.path().join("external.md");
    fs::write(&root_doc, "outside the protected directories").unwrap();
    let root_id = service.register_external_file(root_doc).unwrap().id;
    for name in ["data", "backups", "assets"] {
        let protected = s.dir.path().join(name);
        fs::create_dir_all(&protected).unwrap();
        let image = protected.join("private.png");
        fs::write(&image, PNG).unwrap();
        for path in [&format!("{name}/private.png"), image.to_str().unwrap()] {
            assert_document_image_error(&s, &root_id, path, 400, "Folio 内部").await;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dir_link = format!("{name}-link");
            let file_link = format!("{name}-link.png");
            symlink(&protected, dir.join(&dir_link)).unwrap();
            symlink(&image, dir.join(&file_link)).unwrap();
            for path in [&format!("{dir_link}/private.png"), &file_link] {
                assert_document_image_error(&s, &id, path, 400, "符号链接").await;
            }
        }
    }
    s.stop().await;
}

#[tokio::test]
async fn external_documents_roundtrip_over_http_without_workspace_writes() {
    let s = Server::new().await;
    let files = TempDir::new().unwrap();
    let initial = s.post("bootstrap", json!({})).await;
    let tree = s.post("tree", json!({})).await;
    let config_path = s.dir.path().join("data/workspace.json");
    let config = fs::read(&config_path).unwrap();
    let config_backup = config_path.with_file_name("workspace.json.bak");
    let backup = fs::read(&config_backup).unwrap();
    let mut events = s.handle.service.subscribe();
    let native = initial["capabilities"]["revealInFinder"] == true;

    for (name, kind, old, new) in [
        ("external.log", "code", "start\r\n", "finish\r\n"),
        (
            "external.json",
            "code",
            "{\"start\":1}\r\n",
            "{\"finish\":2}\r\n",
        ),
        (
            "external.md",
            "markdown",
            "---\r\ntags: [outside]\r\n---\r\n# start\r\n",
            "# finish\r\n",
        ),
        (
            "external.html",
            "code",
            "<p>start</p>\r\n",
            "<p>finish</p>\r\n",
        ),
    ] {
        let path = files.path().join(name);
        fs::write(&path, format!("\u{feff}{old}")).unwrap();
        let entry = s
            .handle
            .service
            .register_external_file(path.clone())
            .unwrap();
        let id = &entry.id;
        assert_eq!(
            s.handle
                .service
                .register_external_file(path.clone())
                .unwrap()
                .id,
            *id
        );
        let target = json!({"docId":id});
        let read = s.post("doc/read", target.clone()).await;
        assert_eq!(read["doc"]["docId"], *id);
        assert_eq!(read["doc"]["source"], "external");
        assert_eq!(read["doc"]["externalPath"], entry.display_path);
        assert_eq!(read["doc"]["rootId"], "external");
        assert_eq!(read["doc"]["rootName"], "外部文件");
        assert_eq!(read["doc"]["relPath"], name);
        assert_eq!(read["doc"]["kind"], kind);
        assert_eq!(read["doc"]["text"], old.replace("\r\n", "\n"));
        assert_eq!(read["doc"]["readOnly"], false);
        assert_eq!(read["docPrefs"], json!({}));
        assert_eq!(read["backlinks"], json!([]));
        if kind == "markdown" {
            assert_eq!(read["metadata"]["tags"], json!(["outside"]));
        }
        let saved = s
            .post(
                "doc/save",
                json!({"docId":id,"version":read["doc"]["version"],
            "text":new.replace("\r\n", "\n")}),
            )
            .await;
        let raw = fs::read(&path).unwrap();
        assert_eq!(raw, format!("\u{feff}{new}").as_bytes());
        assert_eq!(saved["doc"]["source"], "external");
        assert_eq!(saved["doc"]["version"], folio_core::fileio::digest(&raw));
        let check = s.post("doc/check", target.clone()).await;
        assert_eq!(check["exists"], true);
        for field in ["version", "size", "mtimeMs"] {
            assert_eq!(check[field], saved["doc"][field]);
        }
        assert_eq!(
            s.handle.service.reveal_path(Some(id), None, None).unwrap(),
            path.canonicalize().unwrap()
        );
        let reveal = s
            .send("doc/reveal", target.clone(), if native { 200 } else { 500 })
            .await;
        if native {
            assert_eq!(reveal, json!({"ok":true}));
        } else {
            assert_eq!(reveal["error"], "Finder 不可用");
        }
        assert_eq!(
            s.post("doc/external/close", target.clone()).await,
            json!({"ok":true,"closed":true})
        );
        assert_eq!(
            s.post("doc/external/close", target.clone()).await,
            json!({"ok":true,"closed":false})
        );
        s.send("doc/read", target, 404).await;
    }
    let mounted = s
        .post("doc/read", json!({"docId":initial["defaultDocId"]}))
        .await;
    assert_eq!(mounted["doc"]["source"], "workspace");
    assert!(mounted["doc"].get("externalPath").is_none());
    assert_eq!(s.post("tree", json!({})).await, tree);
    assert_eq!(fs::read(config_path).unwrap(), config);
    assert_eq!(fs::read(config_backup).unwrap(), backup);
    assert!(!s.dir.path().join("backups/docs").exists());
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    s.stop().await;
}

#[tokio::test]
async fn external_http_errors_and_workspace_isolation() {
    use folio_core::fileio::digest;

    let s = Server::new().await;
    let files = TempDir::new().unwrap();
    let path = files.path().join("outside.log");
    fs::write(&path, "original").unwrap();
    let missing = "ext:deadbeef12345678";
    for route in ["doc/read", "doc/check", "doc/reveal", "system/reveal"] {
        s.send(route, json!({"docId":missing}), 404).await;
    }
    s.send(
        "doc/save",
        json!({"docId":missing,"version":"x","text":"x"}),
        404,
    )
    .await;
    s.send("doc/external/register", json!({"path":path}), 404)
        .await;
    checked(
        s.client
            .post(s.url("doc/external/close"))
            .json(&json!({"docId":missing}))
            .send()
            .await
            .unwrap(),
        401,
    )
    .await;
    assert_eq!(
        s.post("doc/external/close", json!({"docId":missing})).await["closed"],
        false
    );

    let entry = s
        .handle
        .service
        .register_external_file(path.clone())
        .unwrap();
    let id = &entry.id;
    let target = json!({"docId":id});
    let original = digest(b"original");
    s.send(
        "doc/save",
        json!({"docId":id,"version":original,"text":"  "}),
        400,
    )
    .await;
    assert_eq!(fs::read(&path).unwrap(), b"original");
    fs::write(&path, "modified elsewhere").unwrap();
    let latest = digest(b"modified elsewhere");
    assert_eq!(s.post("doc/check", target.clone()).await["version"], latest);
    let stale = s
        .send(
            "doc/save",
            json!({"docId":id,"version":original,"text":"new"}),
            409,
        )
        .await;
    assert_eq!(stale["details"]["currentVersion"], latest);
    let empty = s
        .post(
            "doc/save",
            json!({"docId":id,"version":latest,"text":"","confirmEmpty":true}),
        )
        .await;
    assert_eq!(empty["doc"]["text"], "");
    assert!(fs::read(&path).unwrap().is_empty());
    fs::remove_file(&path).unwrap();
    assert_eq!(
        s.post("doc/check", target.clone()).await,
        json!({
            "docId":id,"exists":false,"version":null,"size":null,"mtimeMs":null
        })
    );
    s.send(
        "doc/save",
        json!({"docId":id,"version":empty["doc"]["version"],"text":"new"}),
        409,
    )
    .await;
    s.send("doc/reveal", target.clone(), 404).await;

    fs::write(&path, "read-only").unwrap();
    let writable = fs::metadata(&path).unwrap().permissions();
    let mut read_only = writable.clone();
    read_only.set_readonly(true);
    fs::set_permissions(&path, read_only).unwrap();
    let reopened = s
        .handle
        .service
        .register_external_file(path.clone())
        .unwrap();
    assert_eq!(reopened.id, *id);
    assert!(reopened.read_only);
    let read = s.post("doc/read", target.clone()).await;
    assert_eq!(read["doc"]["readOnly"], true);
    assert_eq!(read["doc"]["text"], "read-only");
    s.send(
        "doc/save",
        json!({"docId":id,"version":read["doc"]["version"],"text":"new"}),
        403,
    )
    .await;
    assert_eq!(fs::read(&path).unwrap(), b"read-only");
    fs::set_permissions(&path, writable).unwrap();

    for (route, request) in [
        ("doc/rename", json!({"docId":id,"newName":"changed.md"})),
        ("doc/move", json!({"docId":id,"targetFolder":""})),
        (
            "doc/delete",
            json!({"docId":id,"version":read["doc"]["version"]}),
        ),
        ("doc/history", target.clone()),
        (
            "doc/preview",
            json!({"docId":id,"snapshotId":"original.bak"}),
        ),
        ("doc/diff", json!({"docId":id,"draftText":"draft"})),
        (
            "doc/restore",
            json!({"docId":id,"version":read["doc"]["version"],"snapshotId":"original.bak"}),
        ),
        (
            "assets/upload",
            json!({"docId":id,"filename":"a.gif","contentBase64":"R0lGODlh"}),
        ),
        ("roots/add", json!({"path":path})),
        ("prefs/update", json!({"starredDocs":[id]})),
        (
            "prefs/update",
            json!({"docId":id,"docPrefs":{"stars":["a"]}}),
        ),
    ] {
        s.send(route, request, 400).await;
    }

    let mounted = "default:欢迎使用 Folio.md";
    let result = s
        .post(
            "prefs/update",
            json!({
                "recentDocs":[id,mounted,missing],
                "preferences":{"lastDocId":id,"openTabs":[mounted,id],"pinnedTabs":[id,mounted]}
            }),
        )
        .await;
    let raw = fs::read_to_string(s.dir.path().join("data/workspace.json")).unwrap();
    for cfg in [
        result["workspace"].clone(),
        serde_json::from_str(&raw).unwrap(),
    ] {
        assert_eq!(cfg["recentDocs"], json!([mounted]));
        assert_eq!(cfg["preferences"]["lastDocId"], Value::Null);
        assert_eq!(cfg["preferences"]["openTabs"], json!([mounted]));
        assert_eq!(cfg["preferences"]["pinnedTabs"], json!([mounted]));
    }
    assert!(!raw.contains("ext:"));
    assert_eq!(
        s.post("doc/external/close", target.clone()).await["closed"],
        true
    );
    s.send("doc/check", target.clone(), 404).await;
    assert_eq!(
        s.handle.service.register_external_file(path).unwrap().id,
        *id
    );
    assert_eq!(s.post("doc/read", target).await["doc"]["text"], "read-only");
    s.stop().await;
}

#[tokio::test]
async fn tasks_route_filters_markdown_and_tracks_versioned_writes() {
    let s = Server::new().await;
    checked(
        s.client
            .post(s.url("tasks"))
            .json(&json!({}))
            .send()
            .await
            .unwrap(),
        401,
    )
    .await;
    let invalid = s.send("tasks", json!({"status":"later"}), 400).await;
    assert_eq!(invalid["error"], "无效的任务状态筛选");

    s.post("doc/folder", json!({"rootId":"default","name":"Roadmap"}))
        .await;
    let body = "---\ntags: [task-demo]\nexample: |\n  - [ ] YAML fake\n---\n## Sprint\n> > 2) [ ] Launch\n  + [X] Review\n~~~md\n- [ ] fence fake\n~~~\n";
    let local = s
        .post(
            "doc/create",
            json!({
                "rootId":"default","folderPath":"Roadmap","name":"Plan.md","content":body,
            }),
        )
        .await;
    for (name, content) in [
        ("Code.yaml", "#task-demo\n- [ ] config"),
        ("Text.txt", "#task-demo\n- [ ] text"),
        ("Other.md", "#task-demo\n- [ ] Assemble"),
    ] {
        s.post(
            "doc/create",
            json!({"rootId":"default","name":name,"content":content}),
        )
        .await;
    }
    let external = TempDir::new().unwrap();
    fs::write(
        external.path().join("Remote.markdown"),
        "#task-demo\n* [ ] Remote task",
    )
    .unwrap();
    let mounted = s
        .post(
            "roots/add",
            json!({
                "path":external.path(),"name":"Archive","readOnly":true,
            }),
        )
        .await;
    let root = &mounted["root"]["id"];
    let all = s
        .post("tasks", json!({"status":"all","tag":"#task-demo"}))
        .await;
    assert_eq!(all["total"], 4);
    assert_eq!(all["openCount"], 3);
    assert_eq!(all["doneCount"], 1);
    assert_eq!(all["truncated"], false);
    let items = all["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["text"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Remote task", "Assemble", "Launch", "Review"]
    );
    assert_eq!(items[0]["rootId"], *root);
    assert_eq!(items[0]["readOnly"], true);
    assert_eq!(
        items[2],
        json!({
            "docId":"default:Roadmap/Plan.md", "name":"Plan.md", "rootId":"default",
            "rootName":local["doc"]["rootName"], "relPath":"Roadmap/Plan.md", "lineNumber":7,
            "checked":false, "text":"Launch", "sectionTitle":"Sprint", "readOnly":false,
        })
    );

    let open = s
        .post(
            "tasks",
            json!({"rootId":"default","status":"open","tag":"task-demo"}),
        )
        .await;
    assert_eq!(open["total"], 2);
    assert_eq!(open["openCount"], 2);
    assert_eq!(open["doneCount"], 1);
    let done = s
        .post(
            "tasks",
            json!({"status":"done","tag":"task-demo","query":"sPRINT ROAD plan.MD REVIEW"}),
        )
        .await;
    assert_eq!(done["total"], 1);
    assert_eq!(done["openCount"], 0);
    assert_eq!(done["items"], json!([items[3]]));
    let filtered = s
        .post(
            "tasks",
            json!({"status":"done","tag":"task-demo","query":"road launch"}),
        )
        .await;
    assert_eq!(filtered["total"], 0);
    assert_eq!(filtered["openCount"], 1);
    assert_eq!(filtered["doneCount"], 0);
    assert_eq!(
        s.post("tasks", json!({"rootId":root,"query":"remote"}))
            .await["total"],
        1
    );
    assert_eq!(
        s.post("tasks", json!({"tag":"task-demo","status":""}))
            .await,
        all
    );

    let id = &local["doc"]["docId"];
    let version = &local["doc"]["version"];
    let text = body.replace("[ ] Launch", "[x] Launch");
    s.post(
        "doc/save",
        json!({"docId":id,"version":version,"text":text}),
    )
    .await;
    assert_eq!(
        fs::read_to_string(s.dir.path().join("notes/Roadmap/Plan.md")).unwrap(),
        text
    );
    assert_eq!(
        s.post(
            "doc/preview",
            json!({"docId":id,"snapshotId":"original.bak"})
        )
        .await["text"],
        body
    );
    s.send(
        "doc/save",
        json!({"docId":id,"version":version,"text":body}),
        409,
    )
    .await;
    let updated = s
        .post(
            "tasks",
            json!({"status":"done","query":"Launch","tag":"task-demo"}),
        )
        .await;
    assert_eq!(updated["total"], 1);
    assert_eq!(updated["items"][0]["checked"], true);
    s.send(
        "doc/save",
        json!({"docId":items[0]["docId"],"version":"stale","text":"modified"}),
        403,
    )
    .await;
    s.stop().await;
}

#[tokio::test]
async fn loopback_auth_origin_and_static() {
    let s = Server::new().await;
    let health = checked(s.client.get(s.url("health")).send().await.unwrap(), 200).await;
    assert_eq!(health["ok"], true);
    assert!(health["version"].is_string());
    let url = s.url("bootstrap");
    for req in [
        s.client.post(&url),
        s.client.get(s.url("events")),
        s.client.get(s.url("assets/raw")),
        s.client.get(s.url("unregistered")),
        s.client.get(format!("http://{}/api/future", s.handle.addr)),
    ] {
        checked(req.json(&json!({})).send().await.unwrap(), 401).await;
    }
    for req in [
        s.client.post(&url).header("X-Workspace-Token", "wrong"),
        s.request("bootstrap")
            .header("Origin", "https://evil.example"),
        s.request("bootstrap")
            .header("Origin", "http://localhost:1"),
        s.request("bootstrap").header("Host", "evil.example"),
        s.request("bootstrap")
            .header("Origin", format!("http://localhost:{}", s.handle.port)),
        s.request("bootstrap")
            .header("Sec-Fetch-Site", "same-origin"),
        s.request("bootstrap").header("User-Agent", "Mozilla/5.0"),
        s.request("bootstrap")
            .header("X-Workspace-Token", &s.handle.token),
        s.client.get(s.url("assets/raw?token=bad")),
    ] {
        checked(req.json(&json!({})).send().await.unwrap(), 403).await;
    }
    for origin in [
        "tauri://localhost",
        "http://tauri.localhost",
        &format!("http://{}", s.handle.addr),
    ] {
        let req = s
            .request("bootstrap")
            .header("Origin", origin)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(req.headers()["access-control-allow-origin"], origin);
        let b = checked(req, 200).await;
        assert_eq!(b["workspace"]["schemaVersion"], 2);
        assert_eq!(b["docTypes"].as_array().unwrap().len(), 3);
        assert!(b["capabilities"]["nativePicker"].is_boolean());
        assert_eq!(b["trashCount"], 0);
    }
    let preflight = s
        .client
        .request(reqwest::Method::OPTIONS, &url)
        .header("Origin", "tauri://localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status().as_u16(), 204);
    s.send("doc/read", json!({}), 400).await;
    s.send("missing", json!({}), 404).await;
    s.send(
        "system/reveal",
        json!({"rootId":"default","folderPath":"../"}),
        400,
    )
    .await;
    let home = s
        .client
        .get(format!("http://{}/", s.handle.addr))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(home.contains("Folio"));
    s.stop().await;
    let temp = TempDir::new().unwrap();
    let mut config = ServerConfig {
        host: "0.0.0.0".into(),
        port: 0,
        data_dir: Some(temp.path().join("app")),
        web_dir: Some(temp.path().join("web")),
        ..Default::default()
    };
    assert_eq!(
        start_server(config.clone()).await.err().unwrap().status(),
        403
    );
    config.host = "127.0.0.1".into();
    fs::create_dir(temp.path().join("web")).unwrap();
    fs::write(temp.path().join("web/index.html"), "<head></head>__TOKEN__").unwrap();
    let web = temp.path().join("web");
    fs::create_dir(web.join("assets")).unwrap();
    for name in [
        "assets/app-AbC_97-x.js",
        "assets/app.css",
        "signature-will-yin.png",
        "signature-will-yin-dark.png",
    ] {
        fs::write(web.join(name), name).unwrap();
    }
    let h = start_server(config).await.unwrap();
    let html = Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(format!("http://{}/", h.addr))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!html.contains("workspace-token"));
    assert!(!html.contains(&h.token));
    let code = h.bootstrap_code.as_ref().unwrap();
    assert_ne!(code, &h.token);
    let url = format!("http://{}/?code={code}", h.addr);
    let client = Client::builder().no_proxy().build().unwrap();
    for valid in [true, false] {
        let response = client.get(&url).send().await.unwrap();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let html = response.text().await.unwrap();
        assert_eq!(html.contains(&h.token), valid);
    }
    for (path, cache) in [
        ("", "no-store"),
        ("index.html", "no-store"),
        ("assets/app-AbC_97-x.js", IMMUTABLE),
        ("assets/app.css", "no-store"),
        ("signature-will-yin.png", "no-store"),
        ("signature-will-yin-dark.png", "no-store"),
    ] {
        let response = client
            .get(format!("http://{}/{path}", h.addr))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(response.headers()["cache-control"], cache, "{path}");
        if path.ends_with(".png") {
            assert_eq!(response.headers()["content-type"], "image/png");
            assert_eq!(response.text().await.unwrap(), path);
        }
    }
    for (path, status) in [("assets/missing-AbC_97-x.js", 404), ("private.png", 401)] {
        checked(
            client
                .get(format!("http://{}/{path}", h.addr))
                .send()
                .await
                .unwrap(),
            status,
        )
        .await;
    }
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn http_document_lifecycle_search_graph_history() {
    let s = Server::new().await;
    let note = s
        .post(
            "doc/create",
            json!({"rootId":"default","name":"Note","content":"old\n"}),
        )
        .await;
    let id = "default:Note.md";
    assert_eq!(note["doc"]["docId"], id);
    let v = &note["doc"]["version"];
    let source=s.post("doc/create",json!({"rootId":"default","name":"Source","content":"---\ntags: [主题]\n---\n# Heading\nrust 中文 #项目/设计 [[Note|笔记]]"})).await;
    let sid = &source["doc"]["docId"];
    let read = s.post("doc/read", json!({"docId":sid})).await;
    assert_eq!(read["metadata"]["frontmatter"]["tags"], json!(["主题"]));
    assert_eq!(read["metadata"]["links"][0]["alias"], "笔记");
    let tags = s.post("tags", json!({"rootId":"default"})).await;
    assert!(
        tags["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["tag"] == "项目/设计" && g["docIds"] == json!([sid]))
    );
    let graph = s.post("doc/backlinks", json!({"docId":id})).await;
    assert_eq!(graph["backlinks"][0]["lineNumber"], 5);
    assert_eq!(
        s.post(
            "doc/resolve-link",
            json!({"target":"Note#heading","fromDocId":sid})
        )
        .await["resolvedDocId"],
        id
    );
    let search=s.post("search",json!({"query":"RUST 中文 source","rootId":"default","tag":"项目/设计","kind":"markdown","ext":"md"})).await;
    assert_eq!(search["totalDocs"], 1);
    assert_eq!(
        search["results"][0]["matches"][0]["sectionTitle"],
        "Heading"
    );
    let diff = s
        .post("doc/diff", json!({"docId":id,"draftText":"new\n"}))
        .await;
    assert_eq!(diff["diff"]["removed"], 1);
    assert_eq!(diff["diff"]["added"], 1);
    assert!(diff["diff"]["raw"].as_str().unwrap().contains("-old\n+new"));
    s.send("doc/save", json!({"docId":id,"text":" ","version":v}), 400)
        .await;
    let saved = s
        .post("doc/save", json!({"docId":id,"text":"new","version":v}))
        .await;
    let next = &saved["doc"]["version"];
    assert_ne!(v, next);
    let stale = s
        .send(
            "doc/save",
            json!({"docId":id,"text":"lost","version":v}),
            409,
        )
        .await;
    assert_eq!(stale["details"]["currentVersion"], *next);
    assert_eq!(
        s.post("doc/history", json!({"docId":id})).await["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let preview = s
        .post(
            "doc/preview",
            json!({"docId":id,"snapshotId":"original.bak"}),
        )
        .await;
    assert_eq!(preview["text"], "old\n");
    assert_eq!(preview["version"], *v);
    assert_eq!(preview["currentVersion"], *next);
    assert_eq!(preview["readonly"], false);
    assert!(preview["diff"]["raw"].as_str().unwrap().contains("-new"));
    let compact = s
        .post(
            "doc/preview",
            json!({"docId":id,"snapshotId":"original.bak","includeUnified":false}),
        )
        .await;
    assert!(compact["diff"].get("raw").is_none());
    assert_eq!(compact["diff"]["hunks"], preview["diff"]["hunks"]);
    assert_eq!(compact["currentVersion"], *next);
    let restored = s
        .post(
            "doc/restore",
            json!({"docId":id,"snapshotId":"original.bak","version":next}),
        )
        .await;
    assert_eq!(restored["doc"]["version"], *v);
    let prefs = s
        .post(
            "prefs/update",
            json!({"starredDocs":[id],"docId":id,"docPrefs":{"stars":["A"]}}),
        )
        .await;
    assert_eq!(prefs["workspace"]["starredDocs"], json!([id]));
    let rename = s
        .post("doc/rename", json!({"docId":id,"newName":"Next"}))
        .await;
    assert_eq!(rename["oldDocId"], id);
    assert_eq!(rename["doc"]["docId"], "default:Next.md");
    s.post("doc/folder", json!({"rootId":"default","name":"folder"}))
        .await;
    let moved = s
        .post(
            "doc/move",
            json!({"docId":"default:Next.md","targetFolder":"folder"}),
        )
        .await;
    let new_id = "default:folder/Next.md";
    assert_eq!(moved["doc"]["docId"], new_id);
    assert_eq!(
        s.post("doc/read", json!({"docId":new_id})).await["docPrefs"]["stars"],
        json!(["A"])
    );
    assert_eq!(
        s.post("doc/history", json!({"docId":new_id})).await["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let deleted = s
        .post("doc/delete", json!({"docId":new_id,"version":v}))
        .await;
    let tid = &deleted["trashItem"]["id"];
    assert_eq!(
        s.post("doc/check", json!({"docId":new_id})).await,
        json!({"docId":new_id,"exists":false,"mtimeMs":null,"version":null})
    );
    assert_eq!(
        s.post("trash/list", json!({})).await["items"][0]["id"],
        *tid
    );
    let result = s.post("trash/restore", json!({"id":tid})).await;
    assert_eq!(result["restoredDocId"], new_id);
    assert_eq!(result["trashCount"], 0);
    s.stop().await;
}

#[tokio::test]
async fn http_folders_roots_images_trash() {
    let s = Server::new().await;
    let ext = TempDir::new().unwrap();
    let root = s
        .post("roots/add", json!({"path":ext.path(),"name":"Mounted"}))
        .await;
    let rid = &root["root"]["id"];
    assert_eq!(
        s.post("tree", json!({})).await["roots"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for name in ["a", "b"] {
        s.post("doc/folder", json!({"rootId":rid,"name":name}))
            .await;
    }
    let doc = s
        .post(
            "doc/create",
            json!({"rootId":rid,"folderPath":"a","name":"photo"}),
        )
        .await;
    let id = &doc["doc"]["docId"];
    for (name, encoded) in [
        ("x.jpg", "iVBORw0KGgo="),
        ("x.png", "AAAA"),
        ("../x.png", "iVBORw0KGgo="),
        ("x.svg", "AAAA"),
    ] {
        s.send(
            "assets/upload",
            json!({"docId":id,"filename":name,"contentBase64":encoded}),
            400,
        )
        .await;
    }
    let image = s
        .post(
            "assets/upload",
            json!({"docId":id,"filename":"a b.png","contentBase64":"iVBORw0KGgo="}),
        )
        .await;
    let uri = image["markdownPath"].as_str().unwrap();
    let asset_id = image["assetId"].as_str().unwrap();
    assert!(uri.starts_with("folio-asset://") && !uri.contains(' '));
    assert_eq!(
        s.post("doc/read", json!({"docId":id,"imagePath":uri}))
            .await["image"],
        "data:image/png;base64,iVBORw0KGgo="
    );
    s.send(
        "doc/read",
        json!({"docId":id,"imagePath":"../bad.png"}),
        400,
    )
    .await;
    let raw = s
        .client
        .get(s.url("assets/raw"))
        .query(&[
            ("docId", id.as_str().unwrap()),
            ("path", uri),
            ("token", s.handle.token.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(raw.headers()["cache-control"], "private, no-store");
    assert_eq!(raw.headers()["content-type"], "image/png");
    assert_eq!(raw.bytes().await.unwrap().as_ref(), b"\x89PNG\r\n\x1a\n");
    for url in [
        s.url("assets/raw"),
        format!("http://{}/api/asset", s.handle.addr),
    ] {
        let direct = s
            .client
            .get(url)
            .query(&[("assetId", asset_id), ("token", s.handle.token.as_str())])
            .send()
            .await
            .unwrap();
        assert_eq!(direct.headers()["cache-control"], "private, no-store");
        assert_eq!(direct.headers()["content-type"], "image/png");
        assert_eq!(direct.bytes().await.unwrap().as_ref(), b"\x89PNG\r\n\x1a\n");
    }
    assert_eq!(
        s.post("folder/inspect", json!({"rootId":rid,"folderPath":"a"}))
            .await,
        json!({"documents":1,"files":1,"folders":0})
    );
    s.send(
        "folder/move",
        json!({"rootId":rid,"folderPath":"a","targetFolder":"a/sub"}),
        400,
    )
    .await;
    let renamed = s
        .post(
            "folder/rename",
            json!({"rootId":rid,"folderPath":"a","newName":"photos"}),
        )
        .await;
    assert_eq!(renamed["movedDocs"][0]["oldDocId"], *id);
    let moved = s
        .post(
            "folder/move",
            json!({"rootId":rid,"folderPath":"photos","targetFolder":"b"}),
        )
        .await;
    assert_eq!(moved["folderPath"], "b/photos");
    let delete = json!({"rootId":rid,"folderPath":"b/photos"});
    let deleted = s.post("folder/delete", delete.clone()).await;
    assert_eq!(deleted["removedCount"], json!({"files":1,"folders":0}));
    let restored = s
        .post("trash/restore", json!({"id":deleted["trashItem"]["id"]}))
        .await;
    assert_eq!(restored["restoredPath"], "b/photos");
    assert!(ext.path().join("b/photos/photo.md").is_file());
    // Centralized asset remains accessible after folder moves, deletes, and restores.
    let listed = s.post("assets/list", json!({})).await;
    assert_eq!(listed["summary"]["totalCount"], 1);
    let cleaned = s
        .post("assets/cleanup", json!({"mode":"trash_unreferenced"}))
        .await;
    assert_eq!(cleaned["affectedCount"], 1);
    for (flag, status) in [
        ("true", 200),
        ("1", 200),
        ("false", 404),
        ("0", 404),
        ("invalid", 400),
    ] {
        let preview = s
            .client
            .get(s.url("assets/raw"))
            .query(&[
                ("assetId", asset_id),
                ("trashed", flag),
                ("token", s.handle.token.as_str()),
            ])
            .send()
            .await
            .unwrap();
        if status == 200 {
            assert_eq!(preview.status(), 200);
            assert_eq!(preview.headers()["cache-control"], "private, no-store");
            assert_eq!(
                preview.bytes().await.unwrap().as_ref(),
                b"\x89PNG\r\n\x1a\n"
            );
        } else {
            checked(preview, status).await;
        }
    }
    let restored_asset = s.post("assets/restore", json!({"ids":[asset_id]})).await;
    assert_eq!(restored_asset["affectedCount"], 1);
    let item = s.post("folder/delete", delete).await;
    assert_eq!(
        s.post("trash/delete", json!({"id":item["trashItem"]["id"]}))
            .await["trashCount"],
        0
    );
    s.post("folder/delete", json!({"rootId":rid,"folderPath":"b"}))
        .await;
    assert_eq!(s.post("trash/empty", json!({})).await["removedCount"], 1);
    assert_eq!(
        s.post("roots/remove", json!({"rootId":rid})).await["roots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    s.stop().await;
}

#[tokio::test]
async fn sse_external_write_and_delete() {
    let s = Server::new().await;
    let mut stream = s
        .client
        .get(s.url("events"))
        .query(&[("token", &s.handle.token)])
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status().as_u16(), 200);
    assert_eq!(stream.headers()["cache-control"], "no-store");
    assert!(
        stream.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    let path = s.dir.path().join("notes/external.md");
    fs::write(&path, "External #live").unwrap();
    let mut buf = Vec::new();
    for expected in ["doc_changed", "doc_deleted"] {
        let event = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                if let Some(i) = buf.windows(2).position(|w| w == b"\n\n") {
                    let frame = String::from_utf8(buf.drain(..i + 2).collect()).unwrap();
                    assert!(frame.contains("event: workspace"));
                    let data = frame
                        .lines()
                        .find_map(|l| l.strip_prefix("data: "))
                        .unwrap();
                    let event: Value = serde_json::from_str(data).unwrap();
                    if event["type"] == expected && event["docId"] == "default:external.md" {
                        break event;
                    }
                } else {
                    buf.extend_from_slice(&stream.chunk().await.unwrap().unwrap());
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(event["rootId"], "default");
        if expected == "doc_changed" {
            assert_eq!(
                event["version"],
                folio_core::fileio::digest(b"External #live")
            );
            assert!(event["mtimeMs"].is_number());
            assert_eq!(
                s.post("search", json!({"query":"","tag":"live"})).await["totalDocs"],
                1
            );
            fs::remove_file(&path).unwrap();
        }
    }
    assert_eq!(
        s.post("search", json!({"query":"","tag":"live"})).await["totalDocs"],
        0
    );
    s.stop().await;
}

#[tokio::test]
async fn bundle_browser_roundtrip_and_authentication() {
    let src = Server::new().await;
    let dst = Server::new().await;
    for route in [
        "export",
        "export-download",
        "upload",
        "inspect",
        "plan",
        "import",
    ] {
        checked(
            src.client
                .post(src.url(&format!("bundle/{route}")))
                .send()
                .await
                .unwrap(),
            401,
        )
        .await;
    }
    src.post(
        "doc/create",
        json!({"rootId":"default","name":"分享.md","content":"Hello [[分享]]"}),
    )
    .await;
    let items = json!([{"rootId":"default","kind":"file","relPath":"分享.md"}]);
    let temp = TempDir::new().unwrap();
    let local = temp.path().join("local.folio.zip");
    let export = src
        .post("bundle/export", json!({"items":items,"outputPath":local}))
        .await;
    assert_eq!(export["archiveBytes"], local.metadata().unwrap().len());
    let from_path = src
        .post(
            "bundle/inspect",
            json!({"source":{"kind":"path","path":local}}),
        )
        .await;
    assert_eq!(from_path["defaultPlan"]["hasConflicts"], true);
    let mut overwrite = json!({
        "source":{"kind":"path","path":local},
        "conflictPolicy":"overwrite",
        "targets":[{"entryId":"entry-0","mode":"original"}]
    });
    let preview = src.post("bundle/plan", overwrite.clone()).await;
    assert_eq!(preview["canImport"], true);
    let target = src.dir.path().join("notes/分享.md");
    fs::write(&target, "Other [[分享]]").unwrap();
    overwrite["planDigest"] = preview["planDigest"].clone();
    overwrite["createMissingDirs"] = json!(true);
    let stale = src.send("bundle/import", overwrite, 409).await;
    assert_eq!(stale["error"], "导入计划已变化，请重新检查并确认");
    assert_eq!(fs::read_to_string(&target).unwrap(), "Other [[分享]]");
    fs::write(target, "Hello [[分享]]").unwrap();
    fs::remove_file(local).unwrap();

    let download = src
        .request("bundle/export-download")
        .json(&json!({"items":items,"fileName":"资料.folio.zip"}))
        .send()
        .await
        .unwrap();
    assert_eq!(download.status(), 200);
    assert_eq!(download.headers()["content-type"], "application/zip");
    let header = download.headers()["content-disposition"].to_str().unwrap();
    assert!(header.contains("attachment; filename=\"folio-export.folio.zip\""));
    assert!(header.contains("filename*=UTF-8''%E8%B5%84%E6%96%99"));
    let raw = download.bytes().await.unwrap();
    assert!(raw.starts_with(b"PK"));
    let upload = checked(
        dst.request("bundle/upload")
            .header("X-File-Name", "../demo.folio.zip")
            .body(raw.clone())
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert_eq!(upload["fileName"], "demo.folio.zip");
    assert_eq!(upload["sizeBytes"], raw.len());
    let source = json!({"kind":"staged","stagedId":upload["stagedId"]});
    let stage_path = |id: &str| {
        std::env::temp_dir()
            .join("folio-bundle-staging")
            .join(format!("{id}.folio.zip"))
    };
    let make_stale = |path: &std::path::Path| {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - Duration::from_secs(7201))
            .unwrap()
    };
    for at_startup in [false, true] {
        let old = checked(
            dst.request("bundle/upload")
                .body(raw.clone())
                .send()
                .await
                .unwrap(),
            200,
        )
        .await;
        let expired = stage_path(old["stagedId"].as_str().unwrap());
        make_stale(&expired);
        if at_startup {
            Server::new().await.stop().await;
        } else {
            let fresh = checked(
                dst.request("bundle/upload")
                    .body(raw.clone())
                    .send()
                    .await
                    .unwrap(),
                200,
            )
            .await;
            fs::remove_file(stage_path(fresh["stagedId"].as_str().unwrap())).unwrap();
        }
        assert!(!expired.exists());
        assert!(stage_path(upload["stagedId"].as_str().unwrap()).exists());
    }
    for id in ["../evil", "/tmp/foo", "a\\b", "a%2fb", ""] {
        dst.send(
            "bundle/inspect",
            json!({"source":{"kind":"staged","stagedId":id}}),
            400,
        )
        .await;
    }
    let inspect = dst.post("bundle/inspect", json!({"source":source})).await;
    assert_eq!(inspect["manifest"]["format"], "folio-bundle");
    assert_eq!(inspect["manifest"]["schemaVersion"], 1);
    assert_eq!(inspect["defaultPlan"]["canImport"], true);
    let mut request = json!({"source":source,"conflictPolicy":"skip","targets":[{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":"导入"}]});
    let plan = dst.post("bundle/plan", request.clone()).await;
    assert_eq!(plan["items"][0]["needsCreateDir"], true);
    assert_eq!(plan["missingDirectories"].as_array().unwrap().len(), 1);
    assert_eq!(plan["planDigest"].as_str().unwrap().len(), 64);
    request["createMissingDirs"] = json!(false);
    dst.send("bundle/import", request.clone(), 400).await;
    request["planDigest"] = json!("stale");
    let stale = dst.send("bundle/import", request.clone(), 409).await;
    assert_eq!(stale["error"], "导入计划已变化，请重新检查并确认");
    request["planDigest"] = plan["planDigest"].clone();
    let failure = dst.send("bundle/import", request.clone(), 400).await;
    assert!(failure["error"].as_str().unwrap().contains("导入"));
    assert!(!dst.dir.path().join("notes/导入").exists());
    request["createMissingDirs"] = json!(true);
    let done = dst.post("bundle/import", request).await;
    assert_eq!(done["firstImportedDocId"], "default:导入/分享.md");
    assert_eq!(done["importedFiles"], 1);
    assert_eq!(
        dst.post("doc/read", json!({"docId":done["firstImportedDocId"]}))
            .await["doc"]["text"],
        "Hello [[分享]]"
    );
    dst.send("bundle/inspect", json!({"source":source}), 404)
        .await;
    src.stop().await;
    dst.stop().await;
}

#[tokio::test]
async fn portable_markdown_guards_and_downloads_read_only_drafts() {
    let s = Server::new().await;
    let route = "doc/export-markdown";
    checked(s.client.post(s.url(route)).send().await.unwrap(), 401).await;
    for (header, value) in [("origin", "https://example.org"), ("host", "example.org")] {
        checked(
            s.request(route).header(header, value).send().await.unwrap(),
            403,
        )
        .await;
    }
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join("方案.md"), "disk").unwrap();
    fs::write(dir.path().join("local.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    let mount = s
        .post(
            "roots/add",
            json!({"path":dir.path(),"name":"Archive","readOnly":true}),
        )
        .await;
    let root = mount["root"]["id"].as_str().unwrap();
    let id = format!("{root}:方案.md");
    s.send(
        route,
        json!({"docId":format!("{root}:missing.md"),"text":"draft"}),
        404,
    )
    .await;
    s.send(
        route,
        json!({"docId":id,"text":"界".repeat(16 * 1024 * 1024 / 3 + 1)}),
        413,
    )
    .await;
    let draft = format!(
        "{}\n![](local.png) ![](missing.png) ![](../../secret.png)",
        "x".repeat(2 * 1024 * 1024)
    );
    let response = s
        .request(route)
        .json(&json!({"docId":id,"text":draft}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let headers = response.headers();
    assert_eq!(headers["content-type"], "application/zip");
    assert_eq!(headers["x-folio-export-assets"], "1");
    assert_eq!(headers["x-folio-export-warnings"], "2");
    assert!(
        headers["access-control-expose-headers"]
            .to_str()
            .unwrap()
            .to_lowercase()
            .contains("x-folio-export-warnings")
    );
    let name = headers["content-disposition"].to_str().unwrap();
    assert!(name.starts_with(
        "attachment; filename=\"folio-export.zip\"; filename*=UTF-8''%E6%96%B9%E6%A1%88.zip"
    ));
    let size = headers["content-length"]
        .to_str()
        .unwrap()
        .parse::<usize>()
        .unwrap();
    let raw = response.bytes().await.unwrap();
    assert_eq!(raw.len(), size);
    assert!(raw.starts_with(b"PK\x03\x04"));
    assert_eq!(
        fs::read_to_string(dir.path().join("方案.md")).unwrap(),
        "disk"
    );
    let disk = s
        .request(route)
        .json(&json!({"docId":id}))
        .send()
        .await
        .unwrap();
    assert_eq!(disk.status(), 200);
    assert_eq!(disk.headers()["x-folio-export-assets"], "0");
    assert_eq!(disk.headers()["x-folio-export-warnings"], "0");
    s.stop().await;
}

#[tokio::test]
async fn external_generation_guards_reopened_documents_and_link_resolution() {
    let s = Server::new().await;
    let files = TempDir::new().unwrap();
    let path = files.path().join("a.md");
    fs::write(&path, "abc").unwrap();
    let open = || {
        serde_json::to_value(
            s.handle
                .service
                .register_external_file(path.clone())
                .unwrap(),
        )
        .unwrap()
    };
    let first = open();
    let second = open();
    assert_eq!(first["id"], second["id"]);
    let id = &first["id"];
    let generation = second["generation"].as_u64().unwrap();
    assert!(generation > first["generation"].as_u64().unwrap());
    let close = |g: Value| json!({"docId":id,"generation":g});
    assert_eq!(
        s.post("doc/external/close", close(first["generation"].clone()))
            .await["closed"],
        false
    );
    let read = s.post("doc/read", json!({"docId":id})).await;
    assert_eq!(read["doc"]["externalGeneration"], generation);
    assert_eq!(
        s.post("doc/check", json!({"docId":id})).await["readOnly"],
        false
    );
    s.send(
        "doc/resolve-link",
        json!({"fromDocId":id,"target":"a.md"}),
        400,
    )
    .await;
    assert_eq!(
        s.post("doc/external/close", close(json!(generation))).await["closed"],
        true
    );
    s.send("doc/read", json!({"docId":id}), 404).await;
    assert!(open()["generation"].as_u64().unwrap() > generation);
    s.stop().await;
}
