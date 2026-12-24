use folio_server::{ServerConfig, ServerHandle, start_server};
use reqwest::{Client, RequestBuilder, Response};
use serde_json::{Value, json};
use std::{fs, time::Duration};
use tempfile::TempDir;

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
    async fn stop(self) {
        tokio::time::timeout(Duration::from_secs(5), self.handle.shutdown())
            .await
            .unwrap()
            .unwrap()
    }
}
async fn checked(response: Response, status: u16) -> Value {
    let actual = response.status().as_u16();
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
        let html = client.get(&url).send().await.unwrap().text().await.unwrap();
        assert_eq!(html.contains(&h.token), valid);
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
    assert_eq!(raw.headers()["content-type"], "image/png");
    assert_eq!(raw.bytes().await.unwrap().as_ref(), b"\x89PNG\r\n\x1a\n");
    let direct = s
        .client
        .get(s.url("assets/raw"))
        .query(&[("assetId", asset_id), ("token", s.handle.token.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(direct.headers()["content-type"], "image/png");
    assert_eq!(direct.bytes().await.unwrap().as_ref(), b"\x89PNG\r\n\x1a\n");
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
