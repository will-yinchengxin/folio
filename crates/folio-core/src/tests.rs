use crate::{
    Command, FolioService, WorkspaceConfig, WorkspacePaths, fileio, history::SnapshotStore,
    metadata, security,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::{Arc, Barrier},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn open(t: &TempDir) -> FolioService {
    FolioService::open(WorkspacePaths::resolve(Some(t.path()), None).unwrap()).unwrap()
}
fn run(s: &FolioService, cmd: Value) -> Value {
    s.execute(serde_json::from_value(cmd).unwrap()).unwrap()
}
fn fail(s: &FolioService, cmd: Value, status: u16) -> Value {
    let e = s.execute(serde_json::from_value(cmd).unwrap()).unwrap_err();
    assert_eq!(e.status(), status, "{e:?}");
    assert!(e.details.is_object());
    e.details
}
fn create(s: &FolioService, name: &str, text: &str) -> Value {
    run(
        s,
        json!({"Create":{"rootId":"default","name":name,"content":text}}),
    )["doc"]
        .take()
}
fn version(s: &FolioService, id: &str) -> Value {
    run(s, json!({"Check":{"docId":id}}))["version"].take()
}

#[test]
fn portable_and_legacy_initialization() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let b = run(&s, json!({"Bootstrap":{}}));
    assert_eq!(b["defaultDocId"], "default:欢迎使用 Folio.md");
    assert_eq!(b["workspace"]["separateNotes"], true);
    assert!(t.path().join("notes/欢迎使用 Folio.md").is_file());
    assert!(t.path().join("backups").is_dir());
    drop(s);
    let legacy = TempDir::new().unwrap();
    let base = legacy.path();
    fs::create_dir(base.join("data")).unwrap();
    fs::write(
        base.join("data/settings.json"),
        r#"{"theme":"dark","stars":["S"],"recent":["R"]}"#,
    )
    .unwrap();
    fs::write(base.join("kiwear.txt"), "old").unwrap();
    let s = open(&legacy);
    let b = run(&s, json!({"Bootstrap":{}}));
    assert_eq!(b["defaultDocId"], "default:kiwear.txt");
    assert_eq!(b["workspace"]["preferences"]["theme"], "graphite");
    assert_eq!(
        b["workspace"]["docPrefs"]["default:kiwear.txt"]["recentSections"],
        json!(["R"])
    );
    run(
        &s,
        json!({"Save":{"docId":"default:kiwear.txt","version":fileio::digest(b"old"),"text":"new"}}),
    );
    assert_eq!(
        fs::read(base.join("backups/kiwear_original.txt")).unwrap(),
        b"old"
    );
    assert!(!base.join("notes").exists());
}

#[test]
fn schema_two_roundtrip_and_existing_history() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(t.path()), None).unwrap();
    let id = "root_tip:资料.md";
    let bucket = paths
        .backups
        .join("docs")
        .join(&fileio::digest(id.as_bytes())[..16]);
    fs::create_dir_all(&bucket).unwrap();
    fs::create_dir(&paths.data).unwrap();
    fs::write(ext.path().join("资料.md"), "new").unwrap();
    let config = json!({"schemaVersion":2,"separateNotes":true,
        "roots":[{"id":"default","path":"/old/mac","name":"本地","builtin":true,"readOnly":false},
        {"id":"root_tip","name":"Tip","path":ext.path().canonicalize().unwrap(),"builtin":false,"readOnly":false}],
        "preferences":{"theme":"dark","sidebarClosed":true,"fontSize":"md","lastDocId":id,"openTabs":[id],"future":{"v":3}},
        "starredDocs":[id],"recentDocs":[id],"docPrefs":{(id):{"stars":["A"],"cursor":7}},"extra":42});
    fs::write(paths.data.join("workspace.json"), config.to_string()).unwrap();
    fs::write(
        bucket.join("meta.json"),
        json!({"docId":id,"relPath":"资料.md"}).to_string(),
    )
    .unwrap();
    fs::write(bucket.join("original.bak"), "original").unwrap();
    fs::write(bucket.join("20261216_010203_123456.bak"), "before").unwrap();
    let s = open(&t);
    let b = run(&s, json!({"Bootstrap":{}}));
    assert_eq!(b["defaultDocId"], id);
    assert_eq!(b["workspace"]["roots"][0]["path"], json!(paths.notes));
    assert_eq!(b["workspace"]["roots"][1]["id"], "root_tip");
    assert_eq!(
        run(&s, json!({"History":{"docId":id}}))["snapshots"][0]["snapshotId"],
        "20261216_010203_123456.bak"
    );
    assert_eq!(
        run(
            &s,
            json!({"Preview":{"docId":id,"snapshotId":"original.bak"}})
        )["text"],
        "original"
    );
    run(
        &s,
        json!({"Preferences":{"preferences":{"inspectorWidth":301},"docId":id,"docPrefs":{"stars":["B"]}}}),
    );
    let saved = json!(WorkspaceConfig::load(&paths).unwrap());
    assert_eq!(saved["extra"], 42);
    assert_eq!(saved["preferences"]["future"]["v"], 3);
    assert_eq!(saved["preferences"]["inspectorWidth"], 301);
    assert_eq!(saved["starredDocs"], config["starredDocs"]);
    assert_eq!(saved["recentDocs"], config["recentDocs"]);
    assert_eq!(saved["docPrefs"][id], json!({"stars":["B"],"cursor":7}));
}

#[test]
fn bytes_versions_empty_and_restore() {
    let t = TempDir::new().unwrap();
    let p = t.path().join("notes/m.md");
    fs::create_dir(p.parent().unwrap()).unwrap();
    let bytes = b"\xef\xbb\xbfone\r\ntwo\r\n";
    fs::write(&p, bytes).unwrap();
    let s = open(&t);
    let id = "default:m.md";
    let d = run(&s, json!({"Read":{"docId":id}}));
    assert_eq!(d["doc"]["text"], "one\ntwo\n");
    let initial = fileio::digest(bytes);
    assert_eq!(d["doc"]["version"], initial);
    let save = |v: &str, text: &str| json!({"Save":{"docId":id,"version":v,"text":text}});
    run(&s, save(&initial, "one\ntwo\n"));
    assert_eq!(fs::read(&p).unwrap(), bytes);
    assert_eq!(
        run(&s, json!({"History":{"docId":id}}))["snapshots"],
        json!([])
    );
    fail(&s, save(&initial, "   \n"), 400);
    let new = run(&s, save(&initial, "changed\n"));
    assert_eq!(fs::read(&p).unwrap(), b"\xef\xbb\xbfchanged\r\n");
    assert_eq!(
        fail(&s, save(&initial, "stale"), 409)["currentVersion"],
        new["doc"]["version"]
    );
    let restore =
        |v: Value| json!({"Restore":{"docId":id,"snapshotId":"original.bak","version":v}});
    assert_eq!(
        fail(&s, restore(json!(initial)), 409)["currentVersion"],
        new["doc"]["version"]
    );
    let preview = run(
        &s,
        json!({"Preview":{"docId":id,"snapshotId":"original.bak"}}),
    );
    assert_eq!(preview["diff"]["added"], 2);
    assert_eq!(preview["diff"]["removed"], 1);
    assert_eq!(preview["diff"]["hunks"][0]["lines"][0]["oldLine"], 1);
    run(&s, restore(new["doc"]["version"].clone()));
    assert_eq!(fs::read(&p).unwrap(), bytes);
    run(
        &s,
        json!({"Save":{"docId":id,"version":initial,"text":"","confirmEmpty":true}}),
    );
    assert_eq!(fs::read(&p).unwrap(), b"\xef\xbb\xbf");
    assert_eq!(fileio::encode("a\nb\n", b"a\r\nb\n").unwrap(), b"a\r\nb\n");
    assert!(fileio::decode(&[255]).is_err());
    assert!(fileio::decode(b"bad\0").is_err());
    fs::File::create(t.path().join("large"))
        .unwrap()
        .set_len(fileio::MAX_BYTES as u64 + 1)
        .unwrap();
    assert_eq!(
        fileio::read(&t.path().join("large"), fileio::MAX_BYTES)
            .unwrap_err()
            .status(),
        400
    );
}

#[test]
fn simultaneous_saves_have_one_winner() {
    let t = TempDir::new().unwrap();
    let s = Arc::new(open(&t));
    create(&s, "one", "A");
    let start = Arc::new(Barrier::new(2));
    let tasks = ["B", "C"].map(|value| {
        let (s, start) = (s.clone(), start.clone());
        thread::spawn(move || {
            start.wait();
            s.execute(Command::Save {
                doc_id: "default:one.md".into(),
                text: value.into(),
                version: fileio::digest(b"A"),
                confirm_empty: false,
            })
        })
    });
    let results = tasks.map(|h| h.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    let err = results.into_iter().find_map(|r| r.err()).unwrap();
    assert_eq!(err.status(), 409);
    assert_eq!(err.details["currentVersion"], version(&s, "default:one.md"));
}

#[test]
fn retention_and_migration_rollback() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let store = SnapshotStore(t.path().canonicalize().unwrap());
    let id = "default:a.md";
    create(&s, "a", "0");
    for i in 1..=53 {
        run(
            &s,
            json!({"Save":{"docId":id,"version":version(&s,id),"text":i.to_string()}}),
        );
    }
    let snapshots = store.list(id).unwrap();
    assert_eq!(snapshots.len(), 51);
    assert_eq!(snapshots[50]["snapshotId"], "original.bak");
    assert_eq!(store.read(id, "original.bak").unwrap(), b"0");
    assert_eq!(
        store
            .read(id, snapshots[0]["snapshotId"].as_str().unwrap())
            .unwrap(),
        b"52"
    );
    run(
        &s,
        json!({"Preferences":{"starredDocs":[id],"recentDocs":[id],"preferences":{"lastDocId":id,"openTabs":[id]},"docId":id,"docPrefs":{"stars":["x"]}}}),
    );
    create(&s, "b", "occupied");
    fail(&s, json!({"Rename":{"docId":id,"newName":"b"}}), 409);
    assert!(!store.directory("default:b.md").unwrap().exists());
    assert_eq!(store.list(id).unwrap().len(), 51);
    let config = t.path().join("data/workspace.json");
    let saved = t.path().join("saved.json");
    fs::rename(&config, &saved).unwrap();
    fs::create_dir(&config).unwrap();
    fail(&s, json!({"Rename":{"docId":id,"newName":"c"}}), 400);
    assert!(t.path().join("notes/a.md").exists());
    assert!(!t.path().join("notes/c.md").exists());
    assert!(!store.directory("default:c.md").unwrap().exists());
    assert_eq!(store.list(id).unwrap().len(), 51);
    fs::remove_dir(&config).unwrap();
    fs::rename(saved, config).unwrap();
    run(&s, json!({"Rename":{"docId":id,"newName":"c"}}));
    assert_eq!(store.list("default:c.md").unwrap().len(), 51);
    assert!(!store.directory(id).unwrap().exists());
    let b = run(&s, json!({"Bootstrap":{}}));
    let w = &b["workspace"];
    assert_eq!(w["preferences"]["lastDocId"], "default:c.md");
    assert_eq!(w["preferences"]["openTabs"], json!(["default:c.md"]));
    assert_eq!(w["starredDocs"], json!(["default:c.md"]));
    assert_eq!(w["docPrefs"]["default:c.md"]["stars"], json!(["x"]));
}

#[test]
fn subtree_migration_collision_undoes_prior_links() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let store = SnapshotStore(t.path().canonicalize().unwrap());
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"src"}}),
    );
    for name in ["a", "b"] {
        let id = format!("default:src/{name}.md");
        run(
            &s,
            json!({"Create":{"rootId":"default","name":name,"folderPath":"src","content":"before"}}),
        );
        run(
            &s,
            json!({"Save":{"docId":id,"version":version(&s,&id),"text":"after"}}),
        );
    }
    store
        .backup("default:dst/b.md", b"unrelated")
        .unwrap()
        .commit();
    fail(
        &s,
        json!({"RenameFolder":{"rootId":"default","folderPath":"src","newName":"dst"}}),
        409,
    );
    assert!(!store.directory("default:dst/a.md").unwrap().exists());
    assert_eq!(
        store.read("default:dst/b.md", "original.bak").unwrap(),
        b"unrelated"
    );
    assert_eq!(
        store.read("default:src/a.md", "original.bak").unwrap(),
        b"before"
    );
    assert_eq!(run(&s, json!({"Search":{"query":"after"}}))["totalDocs"], 2);
    assert!(t.path().join("notes/src/b.md").is_file());
    assert!(!t.path().join("notes/dst").exists());
}

#[test]
fn boundaries_and_readonly_mount() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let s = open(&t);
    for root in [
        "/",
        "/System",
        "/Library",
        "/usr",
        "/etc",
        "/private",
        "/private/var",
        "/var",
        "/dev",
    ] {
        assert_eq!(security::mount(Path::new(root)).unwrap_err().status(), 400);
    }
    for path in [
        "../bad.md",
        "%2e%2e/bad.md",
        "%252e%252e/bad.md",
        "a%2fb.md",
        "/a.md",
        "a\\b.md",
        ".hidden.md",
        "node_modules/a.md",
    ] {
        fail(&s, json!({"Read":{"docId":format!("default:{path}")}}), 400);
    }
    let protected = ext.path().join("file.md");
    fs::write(&protected, "keep").unwrap();
    let root = run(&s, json!({"AddRoot":{"path":ext.path(),"readOnly":true}}));
    let rid = root["root"]["id"].as_str().unwrap();
    assert_eq!(
        rid,
        format!(
            "root_{}",
            &fileio::digest(
                ext.path()
                    .canonicalize()
                    .unwrap()
                    .as_os_str()
                    .as_encoded_bytes()
            )[..8]
        )
    );
    let id = format!("{rid}:file.md");
    let v = version(&s, &id);
    for cmd in [
        json!({"Save":{"docId":id,"version":v,"text":"X"}}),
        json!({"Delete":{"docId":id,"version":v}}),
        json!({"Rename":{"docId":id,"newName":"x"}}),
        json!({"Upload":{"docId":id,"filename":"x.png","contentBase64":"iVBORw0KGgo="}}),
        json!({"Create":{"rootId":rid,"name":"x"}}),
    ] {
        fail(&s, cmd, 403);
    }
    assert_eq!(fs::read(&protected).unwrap(), b"keep");
    assert!(!ext.path().join("assets").exists());
    run(&s, json!({"RemoveRoot":{"rootId":rid}}));
    assert_eq!(
        run(&s, json!({"Search":{"query":"keep","rootId":rid}}))["totalDocs"],
        0
    );
    fail(&s, json!({"RemoveRoot":{"rootId":"default"}}), 403);
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(ext.path(), t.path().join("notes/link")).unwrap();
        symlink(&protected, t.path().join("notes/alias.md")).unwrap();
        for id in ["default:link/file.md", "default:alias.md"] {
            fail(&s, json!({"Read":{"docId":id}}), 400);
            fail(
                &s,
                json!({"Save":{"docId":id,"version":v,"text":"bad"}}),
                400,
            );
        }
        fail(
            &s,
            json!({"AddRoot":{"path":t.path().join("notes/link")}}),
            400,
        );
        create(&s, "pic", "");
        symlink(ext.path(), t.path().join("assets")).unwrap();
        fail(
            &s,
            json!({"Upload":{"docId":"default:pic.md","filename":"x.png","contentBase64":"iVBORw0KGgo="}}),
            400,
        );
        assert_eq!(fs::read(protected).unwrap(), b"keep");
    }
}

#[test]
fn metadata_filters_links_and_incremental_search() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let body = "---\ntitle: 设计\ntags: [YAML, 项目/设计]\n---\n# 标题\nRust 方案 #项目/设计 #english [[Note#章节|别名]]\nhttps://a.com#bad `#inline [[No]]`\n~~~\n#hidden [[Bad]]\n~~~\n```rust\n#hidden2 [[Bad]]\n```\n";
    let m = metadata::parse(body);
    assert_eq!(m.frontmatter["title"], "设计");
    assert_eq!(json!(m.tags), json!(["YAML", "english", "项目/设计"]));
    assert_eq!(m.links.len(), 1);
    assert_eq!(m.links[0].alias.as_deref(), Some("别名"));
    assert_eq!(m.links[0].section.as_deref(), Some("章节"));
    let note = create(&s, "Note", "target");
    let d = create(&s, "Roadmap", body);
    let q = json!({"Search":{"query":"road RUST 方案","kind":"markdown","rootId":"default","tag":"项目/设计","ext":"MD"}});
    let res = run(&s, q.clone());
    assert_eq!(res["totalDocs"], 1);
    assert_eq!(res["results"][0]["matches"][0]["sectionTitle"], "标题");
    assert_eq!(res["results"][0]["matches"][0]["lineNumber"], 6);
    let links = json!({"Backlinks":{"docId":note["docId"]}});
    assert_eq!(run(&s, links.clone())["backlinks"][0]["docId"], d["docId"]);
    assert_eq!(
        run(&s, json!({"Search":{"query":"","tag":"english"}}))["totalDocs"],
        1
    );
    run(
        &s,
        json!({"Save":{"docId":d["docId"],"version":d["version"],"text":"many\n".repeat(10)}}),
    );
    assert_eq!(run(&s, q)["totalDocs"], 0);
    assert_eq!(run(&s, links)["backlinks"], json!([]));
    let many = run(&s, json!({"Search":{"query":"many"}}));
    assert_eq!(many["totalMatches"], 10);
    assert_eq!(many["truncated"], true);
    assert_eq!(many["results"][0]["matches"].as_array().unwrap().len(), 8);
}

#[test]
fn trash_legacy_conflicts_and_permanent_removal() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let first = create(&s, "recover", "before");
    let deleted = run(
        &s,
        json!({"Delete":{"docId":first["docId"],"version":first["version"]}}),
    );
    let id = deleted["trashItem"]["id"].as_str().unwrap();
    let dir = t.path().join("backups/trash");
    let meta = dir.join(format!("{id}.meta.json"));
    assert!(meta.is_file());
    create(&s, "recover", "occupied");
    fail(&s, json!({"TrashRestore":{"id":id}}), 409);
    assert!(meta.is_file());
    assert_eq!(fs::read(dir.join(id)).unwrap(), b"before");
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"alt"}}),
    );
    let result = run(&s, json!({"TrashRestore":{"id":id,"targetFolder":"alt"}}));
    assert_eq!(result["restoredDocId"], "default:alt/recover.md");
    assert!(!meta.exists());
    assert_eq!(
        fs::read(t.path().join("notes/alt/recover.md")).unwrap(),
        b"before"
    );
    assert_eq!(
        fs::read(t.path().join("notes/recover.md")).unwrap(),
        b"occupied"
    );
    let legacy = "20261216_010203_123456_old.md";
    fs::write(dir.join(legacy), "legacy").unwrap();
    let list = run(&s, json!({"TrashList":{}}));
    assert_eq!(list["items"][0]["name"], "old.md");
    assert!(list["items"][0]["originalRelPath"].is_null());
    run(&s, json!({"TrashRestore":{"id":legacy}}));
    assert_eq!(fs::read(t.path().join("notes/old.md")).unwrap(), b"legacy");
    fs::write(dir.join("a.md"), "a").unwrap();
    fs::write(dir.join("b.md"), "b").unwrap();
    fail(&s, json!({"TrashDelete":{"id":"../data"}}), 400);
    assert_eq!(
        run(&s, json!({"TrashDelete":{"id":"a.md"}}))["trashCount"],
        1
    );
    assert_eq!(
        run(&s, json!({"TrashEmpty":{}})),
        json!({"removedCount":1,"trashCount":0,"recycledAssets":0})
    );
}

#[test]
fn external_change_broadcast_and_unmount() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let s = open(&t);
    fs::write(ext.path().join("a.md"), "initial").unwrap();
    let added = run(&s, json!({"AddRoot":{"path":ext.path()}}));
    let rid = added["root"]["id"].as_str().unwrap();
    let id = format!("{rid}:a.md");
    let mut rx = s.subscribe();
    // Publish one external revision, without a transient truncate-to-zero event.
    let staged = ext.path().join(".external");
    fs::write(&staged, "changed #external").unwrap();
    fs::rename(staged, ext.path().join("a.md")).unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(e) = rx.try_recv()
            && e.doc_id.as_ref() == Some(&id)
            && e.kind == "doc_changed"
        {
            assert_eq!(e.version.unwrap(), fileio::digest(b"changed #external"));
            break;
        }
        assert!(Instant::now() < end, "missing external change");
        thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        run(&s, json!({"Tags":{"rootId":rid}}))["tags"][0]["tag"],
        "external"
    );
    fs::rename(ext.path().join("a.md"), ext.path().join("b.md")).unwrap();
    run(&s, json!({"RemoveRoot":{"rootId":rid}}));
    assert_eq!(run(&s, json!({"Tags":{"rootId":rid}}))["tags"], json!([]));
}

#[test]
fn offline_root_reconnects_and_can_be_removed() {
    let t = TempDir::new().unwrap();
    let external = TempDir::new().unwrap();
    let mount = external.path().join("mount");
    fs::create_dir(&mount).unwrap();
    let s = open(&t);
    let root = run(&s, json!({"AddRoot":{"path":mount}}));
    let id = &root["root"]["id"];
    drop(s);
    fs::remove_dir(&mount).unwrap();
    let s = open(&t);
    assert_eq!(run(&s, json!({"Tree":{}}))["roots"][1]["exists"], false);
    fs::create_dir(&mount).unwrap();
    fs::write(mount.join("reconnected.md"), "reconnected").unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while run(&s, json!({"Search":{"query":"reconnected","rootId":id}}))["totalDocs"] != 1 {
        assert!(Instant::now() < end, "reconnection did not refresh index");
        thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(run(&s, json!({"Tree":{}}))["roots"][1]["exists"], true);
    fs::rename(&mount, external.path().join("gone")).unwrap();
    assert_eq!(
        run(&s, json!({"RemoveRoot":{"rootId":id}}))["roots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn image_signatures_limits_and_exact_spelling() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let t = TempDir::new().unwrap();
    let s = open(&t);
    create(&s, "Case", "");
    assert!(
        s.execute(Command::Read {
            doc_id: "default:case.md".into(),
            image_path: None
        })
        .is_err()
    );
    let id = "default:Case.md";
    for (name, bytes, mime) in [
        ("a.jpg", b"\xff\xd8\xff".as_slice(), "image/jpeg"),
        ("b.gif", b"GIF89a".as_slice(), "image/gif"),
        ("c.webp", b"RIFF0000WEBP".as_slice(), "image/webp"),
        ("d.png", b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
    ] {
        let cmd =
            json!({"Upload":{"docId":id,"filename":name,"contentBase64":STANDARD.encode(bytes)}});
        let first = run(&s, cmd.clone());
        let second = run(&s, cmd);
        // Content-addressed deduplication reuses the same asset ID.
        assert_eq!(first["assetId"], second["assetId"]);
        assert_eq!(first["markdownPath"], second["markdownPath"]);
        assert_eq!(first["deduplicated"], false);
        assert_eq!(second["deduplicated"], true);
        let uri = first["markdownPath"].as_str().unwrap();
        assert!(uri.starts_with("folio-asset://"));
        let (ty, data) = s.image(id, uri).unwrap();
        assert_eq!(ty, mime);
        assert_eq!(data, bytes);
    }
    for raw in [
        b"RIFF0000FAKE".to_vec(),
        vec![0; crate::storage::IMAGE_LIMIT + 1],
    ] {
        let err = s
            .execute(Command::Upload {
                doc_id: id.into(),
                filename: "bad.webp".into(),
                content_base64: STANDARD.encode(raw),
                original_size: None,
            })
            .unwrap_err();
        assert_eq!(err.status(), 400);
    }
    // Centralized under <workspace>/assets/YYYY-MM/, never polluting notes/.
    assert!(!t.path().join("notes/assets").exists());
    let listed = run(&s, json!({"AssetsList":{}}));
    assert_eq!(listed["summary"]["totalCount"], 4);
    // Legacy relative image paths still resolve cleanly.
    fs::create_dir_all(t.path().join("notes/assets")).unwrap();
    fs::write(
        t.path().join("notes/assets/legacy.png"),
        b"\x89PNG\r\n\x1a\n",
    )
    .unwrap();
    let (ty, data) = s.image(id, "assets/legacy.png").unwrap();
    assert_eq!(ty, "image/png");
    assert_eq!(data, b"\x89PNG\r\n\x1a\n");
}

#[test]
fn centralized_assets_dedup_txt_references_and_recycling() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let t = TempDir::new().unwrap();
    let s = open(&t);

    // 1x2 PNG with valid IHDR header so dimensions are parsed.
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&320u32.to_be_bytes());
    png.extend_from_slice(&200u32.to_be_bytes());
    png.extend_from_slice(&[8, 6, 0, 0, 0]);

    let txt = create(&s, "notes.txt", "# 记录\n");
    let txt_id = txt["docId"].as_str().unwrap().to_owned();
    let code = create(&s, "cfg.json", "{}");
    fail(
        &s,
        json!({"Upload":{"docId":code["docId"],"filename":"a.png","contentBase64":STANDARD.encode(&png)}}),
        400,
    );

    // Upload to .txt succeeds and records original_size + dimensions.
    let up = run(
        &s,
        json!({"Upload":{"docId":txt_id,"filename":"截屏.png","contentBase64":STANDARD.encode(&png),"originalSize":4096}}),
    );
    let asset_id = up["assetId"].as_str().unwrap().to_owned();
    let uri = up["markdownPath"].as_str().unwrap().to_owned();
    assert_eq!(up["width"], 320);
    assert_eq!(up["height"], 200);
    assert_eq!(up["originalSize"], 4096);

    // Upload a second unreferenced orphan image.
    let mut png2 = png.clone();
    png2.push(1);
    let orphan = run(
        &s,
        json!({"Upload":{"docId":txt_id,"filename":"orphan.png","contentBase64":STANDARD.encode(&png2)}}),
    );
    let orphan_id = orphan["assetId"].as_str().unwrap().to_owned();

    // Save txt referencing the first asset.
    let saved = run(
        &s,
        json!({"Save":{"docId":txt_id,"version":txt["version"],"text":format!("# 记录\n![关键截图]({uri})\n")}}),
    );
    let list = run(&s, json!({"AssetsList":{}}));
    assert_eq!(list["summary"]["totalCount"], 2);
    assert_eq!(list["summary"]["referencedCount"], 1);
    assert_eq!(list["summary"]["unreferencedCount"], 1);

    // Trashing a referenced asset without force fails with 409.
    fail(
        &s,
        json!({"AssetsTrash":{"ids":[asset_id],"force":false}}),
        409,
    );

    // Cleanup unreferenced respects excludeIds (e.g. unsaved drafts).
    let skipped = run(
        &s,
        json!({"AssetsCleanup":{"mode":"trash_unreferenced","excludeIds":[orphan_id]}}),
    );
    assert_eq!(skipped["affectedCount"], 0);

    // Cleanup unreferenced moves orphan to asset-trash, keeping referenced asset intact.
    let cleaned = run(
        &s,
        json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}),
    );
    assert_eq!(cleaned["affectedCount"], 1);
    assert_eq!(cleaned["summary"]["trashedCount"], 1);
    assert!(s.asset(&orphan_id, false).is_err());
    assert!(s.asset(&orphan_id, true).is_ok());

    // Re-uploading the same bytes auto-restores from asset-trash!
    let restored_up = run(
        &s,
        json!({"Upload":{"docId":txt_id,"filename":"orphan.png","contentBase64":STANDARD.encode(&png2)}}),
    );
    assert_eq!(restored_up["deduplicated"], true);
    assert_eq!(restored_up["restored"], true);
    assert!(s.asset(&orphan_id, false).is_ok());

    // Trash the orphan again and empty asset-trash permanently.
    run(&s, json!({"AssetsTrash":{"ids":[orphan_id]}}));
    let emptied = run(&s, json!({"AssetsCleanup":{"mode":"empty_trash"}}));
    assert_eq!(emptied["affectedCount"], 1);
    assert!(s.asset(&orphan_id, true).is_err());

    // Moving the doc to Document Trash protects its image (status = trash_referenced).
    let deleted = run(
        &s,
        json!({"Delete":{"docId":txt_id,"version":saved["doc"]["version"]}}),
    );
    let trash_id = deleted["trashItem"]["id"].as_str().unwrap().to_owned();
    let list_during_trash = run(&s, json!({"AssetsList":{}}));
    assert_eq!(list_during_trash["items"][0]["status"], "trash_referenced");
    assert_eq!(list_during_trash["summary"]["unreferencedCount"], 0);

    // Deleting index.json self-heals on next read/list.
    fs::remove_file(t.path().join("assets/index.json")).unwrap();
    let healed = run(&s, json!({"AssetsList":{}}));
    assert_eq!(healed["summary"]["totalCount"], 1);

    // Permanently deleting the doc from Trash automatically recycles its now-orphaned asset!
    let purged = run(&s, json!({"TrashDelete":{"id":trash_id}}));
    assert_eq!(purged["recycledAssets"], 1);
    let after_purge = run(&s, json!({"AssetsList":{}}));
    assert_eq!(after_purge["summary"]["trashedCount"], 1);
    assert_eq!(after_purge["items"][0]["status"], "trashed");

    // Restoring from asset-trash brings it back active.
    run(&s, json!({"AssetsRestore":{"ids":[asset_id]}}));
    assert!(s.asset(&asset_id, false).is_ok());
}

#[test]
fn restoring_empty_snapshot_needs_confirmation() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let doc = create(&s, "empty", "");
    let id = "default:empty.md";
    let saved = run(
        &s,
        json!({"Save":{"docId":id,"version":doc["version"],"text":"content"}}),
    );
    let restore = |ok| json!({"Restore":{"docId":id,"version":saved["doc"]["version"],"snapshotId":"original.bak","confirmEmpty":ok}});
    fail(&s, restore(false), 400);
    assert_eq!(version(&s, id), saved["doc"]["version"]);
    assert_eq!(run(&s, restore(true))["doc"]["text"], "");
}

#[test]
fn repository_guard_is_root_scoped() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let names = [
        "web",
        "src-tauri",
        "scripts",
        "crates",
        "target",
        "app",
        "backups",
        "data",
        "tests",
    ];
    for base in [t.path(), ext.path()] {
        for name in names {
            fs::create_dir(base.join(name)).unwrap();
            fs::write(base.join(name).join("keep.md"), "private-source").unwrap();
        }
        for file in [
            "Cargo.toml",
            "Cargo.lock",
            "package.json",
            "package-lock.json",
        ] {
            fs::write(base.join(file), "private-source").unwrap();
        }
    }
    fs::write(t.path().join("kiwear.txt"), "note").unwrap();
    let s = open(&t);
    assert_eq!(
        run(&s, json!({"Search":{"query":"private-source"}}))["totalDocs"],
        0
    );
    for name in names {
        let id = format!("default:{name}/keep.md");
        fail(&s, json!({"Read":{"docId":id}}), 400);
        fail(
            &s,
            json!({"Create":{"rootId":"default","folderPath":name,"name":"new"}}),
            400,
        );
        fail(
            &s,
            json!({"Move":{"docId":"default:kiwear.txt","targetFolder":name}}),
            400,
        );
        fail(
            &s,
            json!({"DeleteFolder":{"rootId":"default","folderPath":name}}),
            400,
        );
        assert!(s.reveal_path(None, Some("default"), Some(name)).is_err());
    }
    for file in [
        "Cargo.toml",
        "Cargo.lock",
        "package.json",
        "package-lock.json",
    ] {
        let id = format!("default:{file}");
        fail(&s, json!({"Read":{"docId":id}}), 400);
        assert!(s.reveal_path(Some(&id), None, None).is_err());
    }
    let d = create(&s, "safe", "safe");
    let deleted = run(
        &s,
        json!({"Delete":{"docId":d["docId"],"version":d["version"]}}),
    );
    fail(
        &s,
        json!({"TrashRestore":{"id":deleted["trashItem"]["id"],"targetFolder":"web"}}),
        400,
    );
    let r = run(&s, json!({"AddRoot":{"path":ext.path()}}));
    assert_eq!(
        run(
            &s,
            json!({"Search":{"query":"private-source","rootId":r["root"]["id"]}})
        )["totalDocs"],
        12
    );
    let separate = TempDir::new().unwrap();
    let notes = open(&separate);
    for name in names {
        run(
            &notes,
            json!({"CreateFolder":{"rootId":"default","name":name}}),
        );
        run(
            &notes,
            json!({"Create":{"rootId":"default","folderPath":name,"name":"mine"}}),
        );
    }
    create(&notes, "package.json", "mine");
}

#[test]
fn rejects_nested_app_bundle_mounts() {
    let t = TempDir::new().unwrap();
    let dir = t.path().join("Example.APP/Contents/Resources");
    fs::create_dir_all(&dir).unwrap();
    assert!(security::mount(&dir).is_err());
    assert!(security::mount(&t.path().join("Example.APP")).is_err());
}

#[test]
fn theme_defaults_mapping_and_explicit_layout_roundtrip() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let b = run(&s, json!({"Bootstrap":{}}));
    let prefs = &b["workspace"]["preferences"];
    assert_eq!(prefs["theme"], "native");
    assert_eq!(prefs["outlineOpen"], false);
    assert_eq!(prefs["sidebarWidth"], 240);
    assert_eq!(prefs["inspectorWidth"], 240);
    for (input, output) in [
        ("native", "native"),
        ("paper", "paper"),
        ("pro", "pro"),
        ("graphite", "graphite"),
        ("auto", "auto"),
        ("dark", "graphite"),
        ("light", "native"),
        ("future", "native"),
    ] {
        let res = run(
            &s,
            json!({"Preferences":{"preferences":{"theme":input,"outlineOpen":true,"sidebarWidth":310}}}),
        );
        assert_eq!(res["workspace"]["preferences"]["theme"], output);
    }
    drop(s);
    let b = run(&open(&t), json!({"Bootstrap":{}}));
    assert_eq!(b["workspace"]["preferences"]["outlineOpen"], true);
    assert_eq!(b["workspace"]["preferences"]["sidebarWidth"], 310);
}

#[test]
fn bounded_backlinks_deduplicate_source_lines() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    create(&s, "target", "note");
    let body = format!(
        "{}[[target]][[target|another]]\n{}",
        "字".repeat(300),
        "[[target]]\n".repeat(600)
    );
    create(&s, "source", &body);
    let b = run(&s, json!({"Backlinks":{"docId":"default:target.md"}}));
    let rows = b["backlinks"].as_array().unwrap();
    assert_eq!(rows.len(), 200);
    assert_eq!(rows[0]["line"], "字".repeat(240));
    assert_eq!(rows[1]["lineNumber"], 2);
    assert_eq!(metadata::parse(&body).links.len(), 500);
}

#[test]
fn receipt_tracks_published_bytes_after_external_replacement() {
    use crate::storage::{Revision, save};
    let t = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(t.path()), None).unwrap();
    let cfg = WorkspaceConfig::load(&paths).unwrap();
    let history = SnapshotStore(paths.base.clone());
    let path = paths.notes.join("file.md");
    let initial = b"\xef\xbb\xbfold\r\n";
    fs::write(&path, initial).unwrap();
    for (rev, expected, text) in [
        (Revision::Text("new\n"), b"\xef\xbb\xbfnew\r\n", "new\n"),
        (Revision::Snapshot("original.bak"), initial, "old\n"),
    ] {
        let before = fs::read(&path).unwrap();
        let receipt = save(
            &cfg,
            &history,
            "default:file.md",
            &fileio::digest(&before),
            rev,
            false,
        )
        .unwrap();
        let actual = fs::read(&path).unwrap();
        fs::write(&path, "external").unwrap();
        let doc = serde_json::to_value(receipt).unwrap();
        assert_eq!(actual, expected);
        assert_eq!(doc["text"], text);
        assert_eq!(doc["version"], fileio::digest(expected));
        assert_eq!(doc["size"], expected.len());
    }
}

#[test]
fn trash_isolates_history_and_restores_double_dot_names() {
    let t = TempDir::new().unwrap();
    fs::create_dir(t.path().join("notes")).unwrap();
    fs::write(t.path().join("notes/report..final.md"), "first").unwrap();
    let s = open(&t);
    let id = "default:report..final.md";
    let v = run(
        &s,
        json!({"Save":{"docId":id,"version":version(&s,id),"text":"second"}}),
    );
    let history = SnapshotStore(t.path().canonicalize().unwrap());
    let meta = history.directory(id).unwrap().join("meta.json");
    fs::write(
        meta,
        json!({"docId":id,"relPath":"report..final.md","future":{"keep":true}}).to_string(),
    )
    .unwrap();
    let item = run(
        &s,
        json!({"Delete":{"docId":id,"version":v["doc"]["version"]}}),
    );
    fs::write(t.path().join("notes/report..final.md"), "unrelated").unwrap();
    assert_eq!(
        run(&s, json!({"History":{"docId":id}}))["snapshots"],
        json!([])
    );
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"alt"}}),
    );
    let restore = json!({"TrashRestore":{"id":item["trashItem"]["id"],"targetFolder":"alt"}});
    let target = "default:alt/report..final.md";
    history.backup(target, b"keep").unwrap().commit();
    fail(&s, restore, 409);
    assert_eq!(history.read(target, "original.bak").unwrap(), b"keep");
    assert!(!t.path().join("notes/alt/report..final.md").exists());
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"other"}}),
    );
    run(
        &s,
        json!({"TrashRestore":{"id":item["trashItem"]["id"],"targetFolder":"other"}}),
    );
    let meta = history
        .directory("default:other/report..final.md")
        .unwrap()
        .join("meta.json");
    let restored: Value = serde_json::from_slice(&fs::read(meta).unwrap()).unwrap();
    assert_eq!(restored["future"]["keep"], true);
    assert_eq!(
        run(
            &s,
            json!({"Preview":{"docId":"default:other/report..final.md","snapshotId":"original.bak"}})
        )["text"],
        "first"
    );
}

#[test]
fn trash_folder_rollback_and_legacy_snapshot_restore() {
    let t = TempDir::new().unwrap();
    fs::write(t.path().join("kiwear.txt"), "legacy").unwrap();
    let s = open(&t);
    let history = SnapshotStore(t.path().canonicalize().unwrap());
    history
        .backup("default:kiwear.txt", b"initial")
        .unwrap()
        .commit();
    let item = run(
        &s,
        json!({"Delete":{"docId":"default:kiwear.txt","version":fileio::digest(b"legacy")}}),
    );
    assert!(!t.path().join("backups/kiwear_original.txt").exists());
    run(&s, json!({"TrashRestore":{"id":item["trashItem"]["id"]}}));
    assert_eq!(
        fs::read(t.path().join("backups/kiwear_original.txt")).unwrap(),
        b"initial"
    );
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"src"}}),
    );
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"dst"}}),
    );
    run(
        &s,
        json!({"Create":{"rootId":"default","folderPath":"src","name":"a"}}),
    );
    history.backup("default:src/a.md", b"old").unwrap().commit();
    let config = t.path().join("data/workspace.json");
    let saved = t.path().join("saved");
    fs::rename(&config, &saved).unwrap();
    fs::create_dir(&config).unwrap();
    let delete = json!({"DeleteFolder":{"rootId":"default","folderPath":"src"}});
    fail(&s, delete.clone(), 400);
    assert_eq!(
        history.read("default:src/a.md", "original.bak").unwrap(),
        b"old"
    );
    assert!(t.path().join("src/a.md").is_file());
    fs::remove_dir(&config).unwrap();
    fs::rename(saved, config).unwrap();
    let item = run(&s, delete);
    assert!(history.list("default:src/a.md").unwrap().is_empty());
    run(
        &s,
        json!({"TrashRestore":{"id":item["trashItem"]["id"],"targetFolder":"dst"}}),
    );
    assert_eq!(
        history
            .read("default:dst/src/a.md", "original.bak")
            .unwrap(),
        b"old"
    );
}

#[test]
fn restored_folder_cannot_adopt_unrelated_history() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    run(
        &s,
        json!({"CreateFolder":{"rootId":"default","name":"folder"}}),
    );
    run(
        &s,
        json!({"Create":{"rootId":"default","folderPath":"folder","name":"note"}}),
    );
    let item = run(
        &s,
        json!({"DeleteFolder":{"rootId":"default","folderPath":"folder"}}),
    );
    let store = SnapshotStore(t.path().canonicalize().unwrap());
    store
        .backup("default:folder/note.md", b"unrelated")
        .unwrap()
        .commit();
    fail(
        &s,
        json!({"TrashRestore":{"id":item["trashItem"]["id"]}}),
        409,
    );
    assert!(!t.path().join("notes/folder").exists());
    assert_eq!(
        store
            .read("default:folder/note.md", "original.bak")
            .unwrap(),
        b"unrelated"
    );
    assert_eq!(
        run(&s, json!({"TrashList":{}}))["items"][0]["id"],
        item["trashItem"]["id"]
    );
}

#[test]
fn permanent_deletion_removes_only_its_own_archived_history() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let history = SnapshotStore(t.path().canonicalize().unwrap());
    let mut items = vec![];
    for text in ["first", "second"] {
        let doc = create(&s, "same", text);
        history
            .backup("default:same.md", text.as_bytes())
            .unwrap()
            .commit();
        let result = run(
            &s,
            json!({"Delete":{"docId":doc["docId"],"version":doc["version"]}}),
        );
        items.push(result["trashItem"]["id"].as_str().unwrap().to_owned());
    }
    run(&s, json!({"TrashDelete":{"id":items[0]}}));
    assert!(!history.archive_dir(&items[0]).unwrap().exists());
    run(&s, json!({"TrashRestore":{"id":items[1]}}));
    assert_eq!(
        history.read("default:same.md", "original.bak").unwrap(),
        b"second"
    );
}

#[test]
fn root_alias_and_write_policy_are_persistent_and_scoped() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let s = open(&t);
    let root = run(&s, json!({"AddRoot":{"path":ext.path()}}));
    let id = &root["root"]["id"];
    run(&s, json!({"CreateFolder":{"rootId":id,"name":"示例"}}));
    let doc = run(
        &s,
        json!({"Create":{"rootId":id,"folderPath":"示例","name":"章节.md","content":"# 章节一"}}),
    );
    let result = run(
        &s,
        json!({"UpdateRoot":{"rootId":id,"name":"  参考  ","readOnly":true}}),
    );
    assert_eq!(result["root"]["path"], root["root"]["path"]);
    assert_eq!(result["tree"][1]["name"], "参考");
    assert_eq!(result["roots"][1]["readOnly"], true);
    let read = run(&s, json!({"Read":{"docId":doc["doc"]["docId"]}}));
    assert_eq!(read["doc"]["readOnly"], true);
    assert_eq!(
        run(&s, json!({"Search":{"query":"章节一"}}))["results"][0]["rootName"],
        "参考"
    );
    for cmd in [
        json!({"Save":{"docId":doc["doc"]["docId"],"version":doc["doc"]["version"],"text":"改写"}}),
        json!({"CreateFolder":{"rootId":id,"name":"其他"}}),
        json!({"RenameFolder":{"rootId":id,"folderPath":"示例","newName":"其他"}}),
        json!({"MoveFolder":{"rootId":id,"folderPath":"示例","targetFolder":""}}),
        json!({"DeleteFolder":{"rootId":id,"folderPath":"示例"}}),
    ] {
        fail(&s, cmd, 403);
    }
    fail(
        &s,
        json!({"UpdateRoot":{"rootId":"default","readOnly":true}}),
        403,
    );
    fail(
        &s,
        json!({"UpdateRoot":{"rootId":id,"name":"  ","readOnly":false}}),
        400,
    );
    fail(&s, json!({"UpdateRoot":{"rootId":id}}), 400);
    fail(
        &s,
        json!({"UpdateRoot":{"rootId":"missing","name":"其他"}}),
        404,
    );
    run(&s, json!({"UpdateRoot":{"rootId":"default","name":"笔记"}}));
    drop(s);
    let s = open(&t);
    let roots = run(&s, json!({"Tree":{}}));
    assert_eq!(roots["roots"][0]["name"], "笔记");
    assert_eq!(roots["roots"][1]["readOnly"], true);
    run(&s, json!({"UpdateRoot":{"rootId":id,"readOnly":false}}));
    run(
        &s,
        json!({"RenameFolder":{"rootId":id,"folderPath":"示例","newName":"其他"}}),
    );
    assert!(ext.path().join("其他/章节.md").is_file());
}

#[test]
fn root_policy_cannot_bypass_overlapping_mounts() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let child = ext.path().join("子目录");
    fs::create_dir(&child).unwrap();
    let s = open(&t);
    let parent = run(&s, json!({"AddRoot":{"path":ext.path()}}));
    let sub = run(&s, json!({"AddRoot":{"path":child}}));
    for mount in [parent, sub] {
        fail(
            &s,
            json!({"UpdateRoot":{"rootId":mount["root"]["id"],"readOnly":true}}),
            403,
        );
    }
}

#[test]
fn section_edits_and_reorders_snapshot_each_revision_and_reject_stale_writes() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    for name in ["示例.md", "示例.txt"] {
        let path = t.path().join("notes").join(name);
        let id = format!("default:{name}");
        let first = "序言\n# 一\n内容\n\n# 二\n末行";
        let edit = first.replace("内容", "备注");
        let moved = "序言\n# 二\n末行\n\n# 一\n备注";
        let bytes = |text: &str| format!("\u{feff}{}", text.replace('\n', "\r\n")).into_bytes();
        fs::write(&path, bytes(first)).unwrap();
        let save = |v: Value, text: &str| json!({"Save":{"docId":id,"version":v,"text":text}});
        let edited = run(&s, save(version(&s, &id), &edit));
        assert_eq!(fs::read(&path).unwrap(), bytes(&edit));
        let reordered = run(&s, save(edited["doc"]["version"].clone(), moved));
        assert_eq!(fs::read(&path).unwrap(), bytes(moved));
        let history = run(&s, json!({"History":{"docId":id}}));
        let snapshots = &history["snapshots"];
        let store = SnapshotStore(t.path().canonicalize().unwrap());
        assert_eq!(store.read(&id, "original.bak").unwrap(), bytes(first));
        assert_eq!(
            store
                .read(&id, snapshots[0]["snapshotId"].as_str().unwrap())
                .unwrap(),
            bytes(&edit)
        );
        fs::write(&path, "外部版本").unwrap();
        fail(&s, save(reordered["doc"]["version"].clone(), first), 409);
        assert_eq!(fs::read_to_string(&path).unwrap(), "外部版本");
        assert_eq!(run(&s, json!({"History":{"docId":id}})), history);
    }
}
