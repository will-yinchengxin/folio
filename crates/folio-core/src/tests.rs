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
fn external_registry_accepts_supported_and_unknown_text_types() {
    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let files = TempDir::new().unwrap();
    let cases = crate::registry::TYPES.iter().flat_map(|ty| {
        ty.extensions
            .iter()
            .map(move |ext| (format!("note{ext}"), *ext, ty.kind))
    });
    assert_eq!(cases.clone().count(), 18);
    for (name, ext, kind) in cases.chain([
        ("index.HTML".into(), ".html", "code"),
        (".env".into(), "", "code"),
        ("Makefile".into(), "", "code"),
        ("server.ts".into(), ".ts", "code"),
    ]) {
        let path = files.path().join(&name);
        fs::write(&path, b"hello\r\n").unwrap();
        let entry = service.register_external_file(path.clone()).unwrap();
        let canonical = path.canonicalize().unwrap();
        let digest = fileio::digest(canonical.as_os_str().as_encoded_bytes());
        assert_eq!(entry.id, format!("ext:{}", &digest[..16]));
        assert_eq!(entry.name, name);
        assert_eq!(entry.ext, ext);
        assert_eq!(entry.kind, kind);
        assert_eq!(
            service
                .register_external_file(files.path().join(".").join(&name))
                .unwrap()
                .id,
            entry.id
        );
        let result = run(&service, json!({"Read":{"docId":entry.id}}));
        assert_eq!(result["doc"]["text"], "hello\n");
        assert_eq!(result["doc"]["source"], "external");
        assert_eq!(result["doc"]["externalPath"], entry.display_path);
        assert_eq!(
            service.reveal_path(Some(&entry.id), None, None).unwrap(),
            canonical
        );
        assert!(service.unregister_external_file(&entry.id));
        assert!(!service.unregister_external_file(&entry.id));
        fail(&service, json!({"Read":{"docId":entry.id}}), 404);
    }
    let mut doc = create(&service, "workspace.md", "text");
    assert_eq!(doc["source"], "workspace");
    assert!(doc.get("externalPath").is_none());
    doc.as_object_mut().unwrap().remove("source");
    let old: crate::DocumentDto = serde_json::from_value(doc).unwrap();
    assert_eq!(old.source, crate::DocumentSource::Workspace);
}

#[test]
fn external_registry_rejects_invalid_and_protected_files() {
    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let files = TempDir::new().unwrap();
    for (name, bytes, error) in [
        ("nul.log", b"text\x00".as_slice(), "NUL"),
        ("binary", b"\xff".as_slice(), "不是 UTF-8"),
    ] {
        let path = files.path().join(name);
        fs::write(&path, bytes).unwrap();
        assert!(
            service
                .register_external_file(path)
                .unwrap_err()
                .error
                .contains(error)
        );
    }
    let large = files.path().join("large.txt");
    let file = fs::File::create(&large).unwrap();
    file.set_len(fileio::MAX_BYTES as u64 + 1).unwrap();
    assert!(
        service
            .register_external_file(large)
            .unwrap_err()
            .error
            .contains("过大")
    );
    assert!(
        service
            .register_external_file(files.path().into())
            .unwrap_err()
            .error
            .contains("普通文件")
    );
    assert_eq!(
        service
            .register_external_file(files.path().join("missing"))
            .unwrap_err()
            .status(),
        404
    );
    let snapshot = workspace.path().join("backups/snapshot.txt");
    fs::write(&snapshot, b"snapshot").unwrap();
    for path in [workspace.path().join("data/workspace.json"), snapshot] {
        let error = service.register_external_file(path).unwrap_err();
        assert_eq!(error.status(), 400);
        assert!(error.error.contains("Folio 内部"));
    }
}

#[cfg(unix)]
#[test]
fn external_registry_checks_special_files_aliases_and_parent_permissions() {
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{PermissionsExt, symlink},
    };

    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let files = TempDir::new().unwrap();
    let folder = files.path().join("folder");
    fs::create_dir(&folder).unwrap();
    let path = folder.join("data.log");
    fs::write(&path, "original").unwrap();
    let alias = files.path().join("alias.log");
    symlink(&path, &alias).unwrap();
    let entry = service.register_external_file(alias.clone()).unwrap();
    assert_eq!(
        service.register_external_file(path.clone()).unwrap().id,
        entry.id
    );
    fs::remove_file(&alias).unwrap();
    let internal = workspace.path().join("data/workspace.json");
    symlink(&internal, &alias).unwrap();
    assert_eq!(
        service.register_external_file(alias).unwrap_err().status(),
        400
    );

    let fifo = files.path().join("pipe");
    let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    // SAFETY: name points to a live, NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    assert!(
        service
            .register_external_file(fifo)
            .unwrap_err()
            .error
            .contains("普通文件")
    );

    let writable = fs::metadata(&folder).unwrap().permissions();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o555)).unwrap();
    let read = run(&service, json!({"Read":{"docId":entry.id}}));
    assert_eq!(read["doc"]["readOnly"], true);
    assert!(
        service
            .register_external_file(path.clone())
            .unwrap()
            .read_only
    );
    fail(
        &service,
        json!({"Save":{"docId":entry.id,"version":read["doc"]["version"],"text":"new"}}),
        403,
    );
    fs::set_permissions(&folder, writable).unwrap();

    fs::write(&path, b"updated\0").unwrap();
    fail(&service, json!({"Read":{"docId":entry.id}}), 400);
    fail(&service, json!({"Check":{"docId":entry.id}}), 400);
    fs::remove_file(&path).unwrap();
    symlink(&internal, &path).unwrap();
    fail(&service, json!({"Read":{"docId":entry.id}}), 400);
    assert_eq!(
        service
            .reveal_path(Some(&entry.id), None, None)
            .unwrap_err()
            .status(),
        400
    );
}

#[test]
fn external_saves_compare_and_publish_one_version_at_a_time() {
    let workspace = TempDir::new().unwrap();
    let service = Arc::new(open(&workspace));
    let files = TempDir::new().unwrap();
    let path = files.path().join("concurrent.log");
    fs::write(&path, "first").unwrap();
    let entry = service.register_external_file(path.clone()).unwrap();
    let version = version(&service, &entry.id);
    let ready = Arc::new(Barrier::new(2));
    let writers = ["writer one", "writer two"].map(|text| {
        let (service, ready) = (service.clone(), ready.clone());
        let cmd = Command::Save {
            doc_id: entry.id.clone(),
            version: version.as_str().unwrap().into(),
            text: text.into(),
            confirm_empty: false,
        };
        thread::spawn(move || {
            ready.wait();
            service.execute(cmd)
        })
    });
    let results = writers.map(|writer| writer.join().unwrap());
    let saved = results
        .iter()
        .find_map(|result| result.as_ref().ok())
        .unwrap();
    let error = results
        .iter()
        .find_map(|result| result.as_ref().err())
        .unwrap();
    assert_eq!(error.status(), 409);
    assert_eq!(error.details["currentVersion"], saved["doc"]["version"]);
    assert_eq!(fs::read_to_string(path).unwrap(), saved["doc"]["text"]);
    let history = SnapshotStore(workspace.path().canonicalize().unwrap());
    assert_eq!(
        history.backup(&entry.id, b"first").err().unwrap().status(),
        400
    );
    assert!(!workspace.path().join("backups/docs").exists());
}

#[test]
fn workspace_persist_load_and_recovery_strip_external_references() {
    let workspace = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(workspace.path()), None).unwrap();
    let mut cfg = WorkspaceConfig::load(&paths).unwrap();
    let id = "ext:deadbeef12345678";
    let local = "default:keep.md";
    cfg.starred_docs = vec![id.into(), local.into()];
    cfg.recent_docs = cfg.starred_docs.clone();
    cfg.doc_prefs.insert(
        id.into(),
        serde_json::from_value(json!({"stars":["x"]})).unwrap(),
    );
    cfg.preferences
        .insert("openTabs".into(), json!([id, local]));
    cfg.preferences
        .insert("pinnedTabs".into(), json!([id, local]));
    cfg.preferences.insert("lastDocId".into(), json!(id));
    cfg.preferences
        .insert("future".into(), json!({"keep":true}));
    let primary = paths.data.join("workspace.json");
    let backup = paths.data.join("workspace.json.bak");
    let dirty = serde_json::to_vec(&cfg).unwrap();
    let verify = |raw: &[u8]| {
        let result: Value = serde_json::from_slice(raw).unwrap();
        assert_eq!(result["schemaVersion"], 2);
        assert_eq!(result["starredDocs"], json!([local]));
        assert_eq!(result["recentDocs"], json!([local]));
        assert_eq!(result["preferences"]["openTabs"], json!([local]));
        assert_eq!(result["preferences"]["pinnedTabs"], json!([local]));
        assert_eq!(result["preferences"]["lastDocId"], Value::Null);
        assert_eq!(result["preferences"]["future"], json!({"keep":true}));
        assert!(result["docPrefs"].get(id).is_none());
        assert!(!String::from_utf8_lossy(raw).contains(id));
    };

    cfg.persist(&paths).unwrap();
    verify(&fs::read(&primary).unwrap());
    fs::write(&primary, &dirty).unwrap();
    verify(&serde_json::to_vec(&WorkspaceConfig::load(&paths).unwrap()).unwrap());
    verify(&fs::read(&primary).unwrap());
    verify(&fs::read(&backup).unwrap());
    fs::write(&backup, &dirty).unwrap();
    fs::write(&primary, b"{broken").unwrap();
    verify(&serde_json::to_vec(&WorkspaceConfig::load(&paths).unwrap()).unwrap());
    verify(&fs::read(&primary).unwrap());
    verify(&fs::read(&backup).unwrap());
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
fn welcome_notes_showcase_markdown_and_link_both_ways() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let notes = t.path().join("notes");
    let welcome = fs::read_to_string(notes.join("欢迎使用 Folio.md")).unwrap();
    let guide = fs::read_to_string(notes.join("纸间指南 · 排版与快捷方式.md")).unwrap();
    assert_eq!(fs::read_dir(&notes).unwrap().count(), 2);
    assert!(welcome.starts_with("# 欢迎使用 Folio\n"));
    assert!(welcome.contains("## 3 分钟上手清单"));
    assert_eq!(
        welcome
            .lines()
            .filter(|line| line.starts_with("- [ ] "))
            .count(),
        4
    );
    for sample in [
        "> [!TIP]",
        "| 快捷键 | 操作 |",
        "```mermaid",
        "$a^2 + b^2 = c^2$",
    ] {
        assert!(welcome.contains(sample), "missing {sample}");
    }
    assert_eq!(
        metadata::parse(&welcome).tags,
        ["欢迎".into(), "指南".into()].into()
    );
    assert!(
        guide.contains("\n## ")
            && guide.contains("\n### 快捷键速览")
            && guide.contains("\n```text\n")
    );
    let welcome_id = "default:欢迎使用 Folio.md";
    let guide_id = "default:纸间指南 · 排版与快捷方式.md";
    for (target, source) in [(welcome_id, guide_id), (guide_id, welcome_id)] {
        let result = run(&s, json!({"Backlinks":{"docId":target}}));
        let backlinks = result["backlinks"].as_array().unwrap();
        assert_eq!(backlinks.len(), 1);
        assert_eq!(backlinks[0]["docId"], source);
    }
    assert_eq!(run(&s, json!({"Bootstrap":{}}))["defaultDocId"], welcome_id);
    drop(s);

    fs::remove_file(notes.join("欢迎使用 Folio.md")).unwrap();
    fs::remove_file(notes.join("纸间指南 · 排版与快捷方式.md")).unwrap();
    let _reopened = open(&t);
    assert!(fs::read_dir(notes).unwrap().next().is_none());
}

#[test]
fn welcome_notes_skip_nonempty_and_legacy_workspaces() {
    let t = TempDir::new().unwrap();
    let notes = t.path().join("notes");
    fs::create_dir(&notes).unwrap();
    let existing = notes.join("欢迎使用 Folio.md");
    fs::write(&existing, "用户已有笔记").unwrap();
    let _workspace = open(&t);
    assert_eq!(fs::read_to_string(existing).unwrap(), "用户已有笔记");
    assert_eq!(fs::read_dir(notes).unwrap().count(), 1);

    for (legacy_path, content) in [("data/settings.json", "{}"), ("kiwear.txt", "old")] {
        let legacy = TempDir::new().unwrap();
        fs::create_dir(legacy.path().join("data")).unwrap();
        fs::write(legacy.path().join(legacy_path), content).unwrap();
        let s = open(&legacy);
        assert_eq!(
            run(&s, json!({"Bootstrap":{}}))["workspace"]["separateNotes"],
            false
        );
        assert!(!legacy.path().join("notes").exists());
    }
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
    let p = t.path().canonicalize().unwrap().join("notes/m.md");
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
    let mut events = s.subscribe();
    fileio::READS.set(Some(vec![]));
    let new = run(&s, save(&initial, "changed\n"));
    let reads = fileio::READS.take().unwrap();
    // Only the initial version check and the final compare before replacement.
    assert_eq!(reads.iter().filter(|path| **path == p).count(), 2);
    let event = events.try_recv().unwrap();
    assert_eq!(event.kind, "doc_changed");
    assert_eq!(event.version.unwrap(), new["doc"]["version"]);
    assert_eq!(event.mtime_ms.unwrap(), new["doc"]["mtimeMs"]);
    assert_eq!(
        run(&s, json!({"Search":{"query":"changed"}}))["results"][0]["docId"],
        id
    );
    assert_eq!(
        run(&s, json!({"Check":{"docId":id}})),
        json!({
            "docId":id,"exists":true,"readOnly":false,"version":new["doc"]["version"],"mtimeMs":new["doc"]["mtimeMs"]
        })
    );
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
    fileio::READS.set(Some(vec![]));
    let preview = run(
        &s,
        json!({"Preview":{"docId":id,"snapshotId":"original.bak"}}),
    );
    let reads = fileio::READS.take().unwrap();
    assert_eq!(reads.iter().filter(|path| **path == p).count(), 1);
    assert_eq!(
        reads
            .iter()
            .filter(|path| path.ends_with("original.bak"))
            .count(),
        1
    );
    assert_eq!(preview["currentVersion"], new["doc"]["version"]);
    assert_eq!(preview["version"], initial);
    assert_eq!(preview["readonly"], false);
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
fn task_metadata_tracks_source_lines_and_ignores_non_body_tasks() {
    let source = [
        "---",
        "example: |",
        "  - [ ] YAML example",
        "---",
        "- [ ] before headings",
        "## Sprint ###",
        "  * [X]  finished  ",
        "   > > 12) [x] quoted",
        "1. [ ] ordered",
        "+ [ ] filled",
        "- [ ]no delimiter",
        "- [y] invalid flag",
        "````md",
        "# Not a section",
        "```",
        "- [ ] fake backticks",
        "````",
        "~~~",
        "- [ ] fake tildes",
        "~~~",
        "> ```",
        "> - [ ] fake quote",
        "> ```",
        "> - [ ] after quoted fence",
        "- ```md",
        "  - [ ] fake list example",
        "  ```",
        "- [x] after list fence",
        "~~~",
        "- [ ] fake unterminated fence",
    ]
    .join("\r\n");
    let items = metadata::parse(&source).tasks;
    let actual: Vec<_> = items
        .iter()
        .map(|task| {
            (
                task.line_number,
                task.checked,
                task.text.as_str(),
                task.section_title.as_ref(),
            )
        })
        .collect();
    assert_eq!(
        actual,
        [
            (5, false, "before headings", ""),
            (7, true, "finished", "Sprint"),
            (8, true, "quoted", "Sprint"),
            (9, false, "ordered", "Sprint"),
            (10, false, "filled", "Sprint"),
            (24, false, "after quoted fence", "Sprint"),
            (28, true, "after list fence", "Sprint"),
        ]
    );
    let placeholder = metadata::parse(&source.replace("+ [ ] filled", "+ [ ] "));
    assert_eq!(
        placeholder.tasks,
        items
            .iter()
            .filter(|item| item.line_number != 10)
            .cloned()
            .collect::<Vec<_>>()
    );
    let array = metadata::parse("\u{feff}---\n- [ ] YAML array\n---\n- [ ] visible");
    assert_eq!(array.tasks.len(), 1);
    assert_eq!(array.tasks[0].line_number, 4);
    let quoted = metadata::parse("> ```\n> - [ ] quoted code\n- [ ] unquoted task");
    assert_eq!(quoted.tasks[0].text, "unquoted task");
    let long = metadata::parse(&format!("# {}\n- [ ] task", "节".repeat(300)));
    assert_eq!(long.tasks[0].section_title.chars().count(), 256);
}

#[test]
fn task_query_truncates_after_sorting_and_counts_all_matches() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let doc = create(
        &s,
        "Z-bulk",
        &format!(
            "#bulk\n{}{}",
            "- [x] done\n".repeat(5),
            "- [ ] open\n".repeat(500)
        ),
    );
    create(&s, "A-first", "#bulk\n- [ ] first\n");
    let result = run(&s, json!({"Tasks":{"tag":"bulk"}}));
    assert_eq!(result["total"], 506);
    assert_eq!(result["openCount"], 501);
    assert_eq!(result["doneCount"], 5);
    assert_eq!(result["truncated"], true);
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 500);
    assert_eq!(items[0]["docId"], "default:A-first.md");
    assert_eq!(items[1]["docId"], doc["docId"]);
    assert_eq!(items[1]["lineNumber"], 7);
    assert_eq!(items[499]["lineNumber"], 505);
    assert!(items.iter().all(|item| item["checked"] == false));

    let done = run(&s, json!({"Tasks":{"tag":"bulk","status":"done"}}));
    assert_eq!(done["total"], 5);
    assert_eq!(done["openCount"], 501);
    assert_eq!(done["doneCount"], 5);
    assert_eq!(done["truncated"], false);
    assert_eq!(done["items"].as_array().unwrap().len(), 5);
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
    let path = t.path().join("notes/assets/legacy.png");
    let original = path.to_str().unwrap();
    let canonical = path.canonicalize().unwrap();
    for path in [
        original,
        canonical.to_str().unwrap(),
        &format!("file://{original}"),
        &format!("FiLe://LOCALHOST{original}"),
    ] {
        assert_eq!(s.image(id, path).unwrap(), (ty, data.clone()));
    }
}

#[cfg(unix)]
#[test]
fn local_images_allow_document_ancestor_aliases_but_reject_links_below_them() {
    use std::os::unix::fs::symlink;

    let t = TempDir::new().unwrap();
    let s = open(&t);
    let workspace = create(&s, "note", "text");
    let notes = t.path().join("notes");
    let external = s.register_external_file(notes.join("note.md")).unwrap();
    let images = notes.join("images");
    fs::create_dir(&images).unwrap();
    let png = b"\x89PNG\r\n\x1a\n";
    let image = images.join("a.png");
    fs::write(&image, png).unwrap();
    let outside = t.path().join("outside.png");
    fs::write(&outside, png).unwrap();

    let alias = t.path().join("alias");
    symlink(t.path().canonicalize().unwrap(), &alias).unwrap();
    let alias_notes = alias.join("notes");
    let inside_alias = t.path().join("inside-alias");
    symlink(&images, &inside_alias).unwrap();
    symlink(&notes, images.join("to-notes")).unwrap();
    symlink(&images, notes.join("dir-link")).unwrap();
    symlink(&image, notes.join("file-link.png")).unwrap();
    symlink(&outside, notes.join("escape.png")).unwrap();

    for id in [workspace["docId"].as_str().unwrap(), &external.id] {
        let path = alias_notes.join("images/a.png");
        for path in [
            path.to_str().unwrap(),
            &format!("file://{}", path.display()),
        ] {
            assert_eq!(s.image(id, path).unwrap(), ("image/png", png.to_vec()));
        }
        for path in [
            alias_notes.join("dir-link/a.png"),
            alias_notes.join("file-link.png"),
            alias_notes.join("escape.png"),
            alias_notes.join("images/to-notes/images/a.png"),
            inside_alias.join("to-notes/images/a.png"),
            outside.clone(),
        ] {
            assert_eq!(
                s.image(id, path.to_str().unwrap()).unwrap_err().status(),
                400,
                "{path:?}"
            );
        }
        assert_eq!(
            s.image(id, "images/A.png").unwrap_err().status(),
            if images.join("A.png").exists() {
                400
            } else {
                404
            }
        );
    }

    let protected = t.path().join("data/private.png");
    fs::write(&protected, png).unwrap();
    fs::hard_link(&protected, notes.join("hard-link.png")).unwrap();
    for id in [&external.id, workspace["docId"].as_str().unwrap()] {
        let error = s.image(id, "hard-link.png").unwrap_err();
        assert_eq!(error.status(), 400);
        assert!(error.error.contains("多重硬链接"));
    }
    fs::rename(&notes, t.path().join("old-notes")).unwrap();
    symlink(t.path().join("data"), &notes).unwrap();
    let err = s.image(&external.id, "private.png").unwrap_err();
    assert_eq!(err.status(), 400);
    assert!(err.error.contains("Folio 内部"), "{err}");
}

#[cfg(unix)]
#[test]
fn workspace_image_pins_document_directory_and_rejects_substituted_links() {
    use crate::storage::AFTER_IMAGE_RESOLVE;
    use std::os::unix::fs::symlink;

    let t = TempDir::new().unwrap();
    let service = open(&t);
    let doc = create(&service, "pin.md", "note");
    let id = doc["docId"].as_str().unwrap();
    let dir = t.path().join("notes");
    let original = t.path().join("original");
    let path = "nested/image.png";
    let png = b"\x89PNG\r\n\x1a\n";
    fs::create_dir(dir.join("nested")).unwrap();
    fs::write(dir.join(path), png).unwrap();

    // Swap the document directory after policy checks, before the file is opened.
    let notes = dir.clone();
    AFTER_IMAGE_RESOLVE.set(Some(Box::new(move || {
        fs::rename(&notes, original).unwrap();
        fs::create_dir_all(notes.join("nested")).unwrap();
        fs::write(notes.join("pin.md"), "replacement").unwrap();
        fs::write(notes.join(path), b"\x89PNG\r\n\x1a\nreplacement").unwrap();
    })));
    assert_eq!(service.image(id, path).unwrap().1, png);

    let nested = dir.join("nested");
    let data = t.path().join("data");
    fs::write(data.join("image.png"), png).unwrap();
    AFTER_IMAGE_RESOLVE.set(Some(Box::new(move || {
        fs::rename(&nested, nested.with_file_name("old")).unwrap();
        symlink(data, nested).unwrap();
    })));
    let error = service.image(id, path).unwrap_err();
    assert_eq!(error.status(), 400);
    assert!(error.error.contains("符号链接"));

    fs::create_dir(dir.join("directory.png")).unwrap();
    let error = service.image(id, "directory.png").unwrap_err();
    assert_eq!(error.status(), 400);
    assert!(error.error.contains("普通文件"));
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
    let cleaned = run(&s, json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}));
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
    let protected_image = t.path().join("data/private.png");
    fs::write(&protected_image, b"\x89PNG\r\n\x1a\n").unwrap();
    for path in ["data/private.png", protected_image.to_str().unwrap()] {
        assert_eq!(
            s.image("default:kiwear.txt", path).unwrap_err().status(),
            400
        );
    }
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

fn upload_gif(s: &FolioService, suffix: u8) -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mut raw = b"GIF89a".to_vec();
    raw.push(suffix);
    let result = run(
        s,
        json!({"Upload":{
            "docId":"default:欢迎使用 Folio.md","filename":"photo.gif","contentBase64":STANDARD.encode(raw)
        }}),
    );
    result["assetId"].as_str().unwrap().to_owned()
}

#[test]
fn cached_asset_read_does_not_reconcile_or_publish() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let index = t.path().join("assets/index.json");
    let before = fs::read(&index).unwrap();
    let other = t.path().join("assets/2001-01");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("0123456789abcdef.gif"), b"GIF89a").unwrap();
    assert_eq!(s.asset(&id, false).unwrap().1, b"GIF89a\x01");
    assert_eq!(fs::read(&index).unwrap(), before);
    fs::remove_file(&index).unwrap();
    assert!(s.asset(&id, false).is_ok());
    assert!(!index.exists());
    assert_eq!(
        run(&s, json!({"AssetsList":{}}))["summary"]["totalCount"],
        2
    );
    assert!(index.exists());
}

#[test]
fn concurrent_asset_reads_follow_atomic_moves_and_uploads() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 0);
    let index = t.path().join("assets/index.json");
    let barrier = Barrier::new(5);
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                barrier.wait();
                for _ in 0..100 {
                    assert_eq!(s.asset(&id, true).unwrap().1, b"GIF89a\x00");
                    let disk: Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
                    assert_eq!(disk["items"][&id]["id"], id);
                }
            });
        }
        barrier.wait();
        for i in 1..=10 {
            run(&s, json!({"AssetsTrash":{"ids":[id]}}));
            assert!(s.asset(&id, false).is_err());
            upload_gif(&s, i);
            run(&s, json!({"AssetsRestore":{"ids":[id]}}));
        }
    });
    let disk: Value = serde_json::from_slice(&fs::read(index).unwrap()).unwrap();
    assert_eq!(disk["items"].as_object().unwrap().len(), 11);
    assert!(disk["items"][&id]["trashedAtMs"].is_null());
}

#[test]
fn snapshots_and_archives_protect_assets_during_cleanup_and_auto_recycling() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let uri = format!("folio-asset://{id}");
    let doc = create(&s, "old", &uri);
    let saved = run(
        &s,
        json!({"Save":{"docId":doc["docId"],"version":doc["version"],"text":"new"}}),
    );
    let cleanup = json!({"AssetsCleanup":{"mode":"trash_unreferenced"}});
    assert_eq!(run(&s, cleanup.clone())["affectedCount"], 0);
    assert!(s.asset(&id, false).is_ok());
    run(
        &s,
        json!({"Delete":{"docId":doc["docId"],"version":saved["doc"]["version"]}}),
    );
    assert_eq!(run(&s, cleanup)["affectedCount"], 0);
    let other = create(&s, "other", &uri);
    let item = run(
        &s,
        json!({"Delete":{"docId":other["docId"],"version":other["version"]}}),
    );
    let purged = run(&s, json!({"TrashDelete":{"id":item["trashItem"]["id"]}}));
    assert_eq!(purged["recycledAssets"], 0);
    assert!(s.asset(&id, false).is_ok());
    run(&s, json!({"AssetsTrash":{"ids":[id],"force":true}}));
    fail(&s, json!({"AssetsCleanup":{"mode":"empty_trash"}}), 409);
    assert!(s.asset(&id, true).is_ok());
}

#[test]
fn legacy_snapshot_alone_protects_asset() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    fs::write(
        t.path().join("backups/kiwear_original.txt"),
        format!("folio-asset://{id}"),
    )
    .unwrap();
    assert_eq!(
        run(&s, json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}))["affectedCount"],
        0
    );
    assert!(s.asset(&id, false).is_ok());
}

#[test]
fn purge_rechecks_live_and_trashed_references_before_removing_any_files() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let orphan = upload_gif(&s, 2);
    run(&s, json!({"AssetsTrash":{"ids":[orphan,id]}}));
    let doc = create(&s, "linked", &format!("folio-asset://{id}"));
    let assert_protected = || {
        let details = fail(&s, json!({"AssetsCleanup":{"mode":"empty_trash"}}), 409);
        assert_eq!(details["assetId"], id);
        fail(&s, json!({"AssetsDelete":{"ids":[orphan,id]}}), 409);
        assert!(s.asset(&id, true).is_ok() && s.asset(&orphan, true).is_ok());
    };
    assert_protected();
    run(
        &s,
        json!({"Delete":{"docId":doc["docId"],"version":doc["version"]}}),
    );
    assert_protected();
}

#[test]
fn offline_mount_prevents_cleanup_purge_and_automatic_recycling() {
    let t = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let other = upload_gif(&s, 2);
    run(&s, json!({"AssetsTrash":{"ids":[other]}}));
    let doc = create(&s, "linked", &format!("folio-asset://{id}"));
    run(
        &s,
        json!({"Delete":{"docId":doc["docId"],"version":doc["version"]}}),
    );
    run(&s, json!({"AddRoot":{"path":ext.path()}}));
    drop(ext);
    let result = run(&s, json!({"TrashEmpty":{}}));
    assert_eq!(result["removedCount"], 1);
    assert_eq!(result["recycledAssets"], 0);
    assert!(result["recycleWarning"].as_str().unwrap().contains("离线"));
    for mode in ["empty_trash", "trash_unreferenced"] {
        assert_eq!(
            fail(&s, json!({"AssetsCleanup":{"mode":mode}}), 409)["offlineRoots"],
            true
        );
    }
    fail(&s, json!({"AssetsDelete":{"ids":[other]}}), 409);
    assert!(s.asset(&id, false).is_ok() && s.asset(&other, true).is_ok());
}

#[test]
fn workspace_identity_migrates_and_backup_restores_with_evidence() {
    let t = TempDir::new().unwrap();
    let data = t.path().join("data");
    let path = data.join("workspace.json");
    let backup = data.join("workspace.json.bak");
    drop(open(&t));
    let mut old: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    old.as_object_mut().unwrap().remove("workspaceId");
    old["starredDocs"] = json!(["default:old.md"]);
    fs::write(&path, old.to_string()).unwrap();
    if backup.exists() {
        fs::remove_file(&backup).unwrap();
    }
    let s = open(&t);
    let b = run(&s, json!({"Bootstrap":{}}));
    let id = &b["workspace"]["workspaceId"];
    assert!(id.as_str().is_some_and(|v| !v.is_empty()));
    assert_eq!(b["workspaceId"], *id);
    let migrated = fs::read(&path).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&migrated).unwrap()["workspaceId"],
        *id
    );
    run(&s, json!({"Preferences":{"starredDocs":[]}}));
    assert_eq!(fs::read(&backup).unwrap(), migrated);
    drop(s);
    fs::write(&path, b"{broken").unwrap();
    let restored = run(&open(&t), json!({"Bootstrap":{}}));
    assert_eq!(restored["workspaceId"], *id);
    assert_eq!(restored["workspace"]["starredDocs"], old["starredDocs"]);
    assert_eq!(fs::read(&path).unwrap(), migrated);
    let bad = fs::read_dir(&data)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("workspace.json.corrupt.")
        })
        .unwrap();
    assert_eq!(fs::read(bad).unwrap(), b"{broken");
    assert_eq!(run(&open(&t), json!({"Bootstrap":{}}))["workspaceId"], *id);
    assert_ne!(
        run(&open(&TempDir::new().unwrap()), json!({"Bootstrap":{}}))["workspaceId"],
        *id
    );
}

#[test]
fn corrupt_sidecar_is_isolated_but_payload_still_protects_its_image() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let trash = t.path().join("backups/trash");
    fs::create_dir(&trash).unwrap();
    fs::write(trash.join("good.md"), "good").unwrap();
    fs::write(trash.join("bad.md"), format!("folio-asset://{id}")).unwrap();
    fs::write(trash.join("bad.md.meta.json"), "{").unwrap();
    assert_eq!(run(&s, json!({"Bootstrap":{}}))["trashCount"], 1);
    assert_eq!(
        run(&s, json!({"TrashList":{}}))["items"][0]["id"],
        "good.md"
    );
    assert_eq!(
        run(&s, json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}))["affectedCount"],
        0
    );
    assert!(s.asset(&id, false).is_ok());
    assert_eq!(run(&s, json!({"TrashEmpty":{}}))["removedCount"], 1);
    assert!(trash.join("bad.md").is_file());
}

#[test]
fn initial_backup_preserves_workspace_identity_before_first_preference_change() {
    let t = TempDir::new().unwrap();
    let config = t.path().join("data/workspace.json");
    let first = run(&open(&t), json!({"Bootstrap":{}}));
    fs::write(&config, b"{").unwrap();
    assert_eq!(
        run(&open(&t), json!({"Bootstrap":{}}))["workspaceId"],
        first["workspaceId"]
    );

    let mut legacy: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    legacy.as_object_mut().unwrap().remove("workspaceId");
    fs::write(&config, legacy.to_string()).unwrap();
    let migrated = run(&open(&t), json!({"Bootstrap":{}}));
    fs::write(&config, b"broken again").unwrap();
    assert_eq!(
        run(&open(&t), json!({"Bootstrap":{}}))["workspaceId"],
        migrated["workspaceId"]
    );
}

#[test]
fn unusable_backup_never_displaces_the_damaged_config() {
    let t = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(t.path()), None).unwrap();
    let mut config = json!(WorkspaceConfig::load(&paths).unwrap());
    config["schemaVersion"] = json!(999);
    let primary = paths.data.join("workspace.json");
    fs::write(&primary, b"{").unwrap();
    fs::write(paths.data.join("workspace.json.bak"), config.to_string()).unwrap();
    assert!(WorkspaceConfig::load(&paths).is_err());
    assert_eq!(fs::read(primary).unwrap(), b"{");
}

#[test]
fn unreadable_history_blocks_cleanup_without_blocking_bootstrap() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    fs::write(t.path().join("backups/kiwear_original.txt"), [0xff]).unwrap();
    assert!(run(&s, json!({"Bootstrap":{}}))["workspaceId"].is_string());
    fail(
        &s,
        json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}),
        409,
    );
    assert!(s.asset(&id, false).is_ok());
}

#[test]
fn purge_sees_external_edit_without_waiting_for_watcher() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    run(&s, json!({"AssetsTrash":{"ids":[id]}}));
    fs::write(
        t.path().join("notes/external.md"),
        format!("folio-asset://{id}"),
    )
    .unwrap();
    fail(&s, json!({"AssetsDelete":{"ids":[id]}}), 409);
    assert!(s.asset(&id, true).is_ok());
}

fn assert_scan_blocks_purge(s: &FolioService, id: &str) {
    assert!(run(s, json!({"Bootstrap":{}}))["workspaceId"].is_string());
    for command in [
        json!({"AssetsDelete":{"ids":[id]}}),
        json!({"AssetsCleanup":{"mode":"empty_trash"}}),
        json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}),
    ] {
        fail(s, command, 409);
        assert!(s.asset(id, true).is_ok());
    }
}

#[cfg(unix)]
fn block_access(path: &Path) -> impl Drop + '_ {
    use std::os::unix::fs::PermissionsExt;
    struct Restore<'a>(&'a Path, fs::Permissions);
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            fs::set_permissions(self.0, self.1.clone()).unwrap();
        }
    }
    let restore = Restore(path, fs::metadata(path).unwrap().permissions());
    fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
    restore
}

#[cfg(unix)]
#[test]
fn unreadable_asset_trash_directory_does_not_block_bootstrap() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    run(&s, json!({"AssetsTrash":{"ids":[id]}}));
    drop(s);
    let path = t.path().join("backups/asset-trash");
    let restore = block_access(&path);
    let cold = open(&t);
    let boot = run(&cold, json!({"Bootstrap":{}}));
    assert!(boot["workspaceId"].is_string());
    assert_eq!(
        boot["assetSummary"],
        json!({"totalCount":0,"totalBytes":0,"savedBytes":0,"referencedCount":0,
               "unreferencedCount":0,"unreferencedBytes":0,"trashedCount":0,
               "trashedBytes":0,"offlineRoots":false})
    );
    for command in [
        json!({"AssetsDelete":{"ids":[id]}}),
        json!({"AssetsCleanup":{"mode":"empty_trash"}}),
        json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}),
    ] {
        fail(&cold, command, 409);
    }
    drop(restore);
    assert!(cold.asset(&id, true).is_ok());
    assert_eq!(
        run(&cold, json!({"Bootstrap":{}}))["assetSummary"]["trashedCount"],
        1
    );
}

#[cfg(unix)]
fn blocked_asset_scan(path: &str, directory: bool) {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    run(&s, json!({"AssetsTrash":{"ids":[id]}}));
    let path = t.path().join(path);
    let file = if directory {
        path.join("hidden.md")
    } else {
        path.clone()
    };
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, format!("folio-asset://{id}")).unwrap();
    let _restore = block_access(&path);
    assert!(security::online(
        &t.path().canonicalize().unwrap().join("notes")
    ));
    assert_scan_blocks_purge(&s, &id);
}

#[cfg(unix)]
#[test]
fn unreadable_subdirectory_blocks_asset_purge() {
    blocked_asset_scan("notes/private", true);
}

#[cfg(unix)]
#[test]
fn unreadable_document_blocks_asset_purge() {
    blocked_asset_scan("notes/locked.md", false);
}

#[cfg(unix)]
#[test]
fn unreadable_trash_payload_blocks_asset_purge() {
    blocked_asset_scan("backups/trash/locked.txt", false);
}

#[cfg(unix)]
#[test]
fn unreadable_trash_directory_blocks_asset_purge_but_not_bootstrap() {
    blocked_asset_scan("backups/trash", true);
}

#[test]
fn invalid_or_oversized_documents_block_asset_purge() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    run(&s, json!({"AssetsTrash":{"ids":[id]}}));
    for path in ["notes/bad.md", "backups/trash/folder/bad.txt"] {
        let path = t.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, [0xff]).unwrap();
        assert_scan_blocks_purge(&s, &id);
        fs::File::create(&path)
            .unwrap()
            .set_len(fileio::MAX_BYTES as u64 + 1)
            .unwrap();
        assert_scan_blocks_purge(&s, &id);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn incomplete_scan_skips_automatic_recycling() {
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let id = upload_gif(&s, 1);
    let doc = create(&s, "linked", &format!("folio-asset://{id}"));
    run(
        &s,
        json!({"Delete":{"docId":doc["docId"],"version":doc["version"]}}),
    );
    fs::write(t.path().join("notes/bad.md"), [0xff]).unwrap();
    let result = run(&s, json!({"TrashEmpty":{}}));
    assert_eq!(result["recycledAssets"], 0);
    assert!(result["recycleWarning"].is_string());
    assert!(s.asset(&id, false).is_ok());
}

#[test]
fn task_containers_exclude_code_and_placeholders() {
    let source = concat!(
        "    - [ ] example\n\t- [ ] tab\n\n",
        "- 父项\n    - [ ] 子任务\n",
        "- > ~~~\n  > - [ ] fake\n  > ~~~\n",
        "> - > 1. ```md\n>   >    - [ ] nested fake\n>   >    ```\n",
        "- [ ] \n+ [x]\t \n- [X] real\n",
        "正文\n\n    - [ ] after blank\n",
    );
    let items = metadata::parse(source).tasks;
    assert_eq!(
        items
            .iter()
            .map(|t| (t.line_number, t.text.as_str(), t.checked))
            .collect::<Vec<_>>(),
        [(5, "子任务", false), (14, "real", true)]
    );
}

#[test]
fn dense_tasks_are_bounded_and_document_reads_stay_small() {
    let source = format!("# {}\n{}", "节".repeat(256), "- [ ] dense\n".repeat(3000));
    for kind in ["structured-txt", "code"] {
        assert!(metadata::for_index(&source, kind).tasks.is_empty());
    }
    let tasks = metadata::parse(&source).tasks;
    assert_eq!(tasks.len(), 2000);
    assert_eq!(tasks[1999].line_number, 2001);
    assert!(
        tasks
            .iter()
            .all(|task| Arc::ptr_eq(&task.section_title, &tasks[0].section_title))
    );
    let t = TempDir::new().unwrap();
    let s = open(&t);
    let doc = create(&s, "dense", &source);
    create(&s, "dense.txt", &source);
    let result = run(&s, json!({"Tasks":{"query":"dense"}}));
    assert_eq!(result["total"], 2000);
    assert_eq!(result["openCount"], 2000);
    assert_eq!(result["items"].as_array().unwrap().len(), 500);
    assert_eq!(result["items"][499]["sectionTitle"], "节".repeat(256));
    let read = run(&s, json!({"Read":{"docId":doc["docId"]}}));
    assert_eq!(read["metadata"]["tasks"], json!([]));
    assert_eq!(read["doc"]["text"], source);
}

#[test]
fn commonmark_block_boundaries_keep_code_out_of_tasks() {
    for source in [
        "***\n    - [ ] fake",
        "* * *\n    - [ ] fake",
        "Title\n===\n    - [ ] fake",
        "Title\n- \t\n\t- [ ] fake",
        "> ~~~\n> ~~~\u{00a0}\n> ![](private.png)\n> - [ ] fake\n> ~~~",
        "```\n\u{00a0}```\n- [ ] fake\n```",
    ] {
        assert!(metadata::parse(source).tasks.is_empty(), "{source:?}");
    }
    let source = "\u{00a0}~~~\n- [ ] visible\n~~~\n- [ ] hidden\n   ~~~~ \t\n- [x] done";
    let tasks = metadata::parse(source).tasks;
    assert_eq!(
        tasks
            .iter()
            .map(|task| task.line_number)
            .collect::<Vec<_>>(),
        [2, 6]
    );
}

#[test]
fn commonmark_block_boundaries_preserve_paragraph_continuations() {
    for prefix in [
        "===",
        "Title\n= =",
        "Title\n    ===",
        "**",
        "**_",
        "***\u{00a0}",
    ] {
        let mut blocks = metadata::MarkdownBlocks::default();
        for line in prefix.lines() {
            blocks.line(line);
        }
        assert!(
            matches!(
                blocks.line("    continuation"),
                metadata::MarkdownLine::Text
            ),
            "{prefix:?}"
        );
    }
}

#[test]
fn search_ranks_before_limiting_and_counts_only_body_occurrences() {
    let temp = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(temp.path()), None).unwrap();
    let cfg = WorkspaceConfig::load(&paths).unwrap();
    let root = &cfg.roots[0];
    fs::create_dir(paths.notes.join("a-needle")).unwrap();
    for (name, text) in [
        ("a-needle/path.md", ""),
        ("zneedle.md", ""),
        ("Needle.md", ""),
        ("needle-list.md", ""),
        ("a.md", "needle"),
        ("b.md", "needle"),
        ("c.md", "NEEDLE needle\nneedle"),
    ] {
        fs::write(paths.notes.join(name), text).unwrap();
    }
    let mut index = crate::indexer::WorkspaceIndex::default();
    index.refresh(root, "");
    let search = |index: &crate::indexer::WorkspaceIndex, query: &str| {
        index.search(&crate::indexer::Search {
            query: query.into(),
            ext: Some("md".into()),
            ..Default::default()
        })
    };
    let result = search(&index, " needle ");
    let rows = result["results"].as_array().unwrap();
    assert_eq!(
        rows.iter()
            .map(|v| v["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "Needle.md",
            "needle-list.md",
            "zneedle.md",
            "path.md",
            "c.md",
            "a.md",
            "b.md"
        ]
    );
    assert_eq!(result["totalMatches"], 5);
    assert!(
        rows[..4]
            .iter()
            .all(|v| v["matchCount"] == 0 && v["matches"] == json!([]))
    );
    assert_eq!(rows[4]["matchCount"], 3);
    assert_eq!(rows[4]["matches"].as_array().unwrap().len(), 2);
    assert_eq!(
        search(&index, "NEEDLE.md")["results"][0]["name"],
        "Needle.md"
    );
    let browse = search(&index, "  ");
    assert_eq!(browse["totalMatches"], 0);
    assert!(
        browse["results"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["matchCount"] == 0)
    );
    for i in 0..65 {
        fs::write(paths.notes.join(format!("0{i}.md")), "needle").unwrap();
    }
    index.refresh(root, "");
    let result = search(&index, "needle");
    assert_eq!(result["totalDocs"], 72);
    assert_eq!(result["results"].as_array().unwrap().len(), 60);
    assert_eq!(result["results"][0]["name"], "Needle.md");
    assert_eq!(result["truncated"], true);
}

#[cfg(unix)]
#[test]
fn scan_failure_preserves_only_the_failed_subtree_until_recovery() {
    let temp = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(temp.path()), None).unwrap();
    let cfg = WorkspaceConfig::load(&paths).unwrap();
    let root = &cfg.roots[0];
    let dir = paths.notes.join("blocked");
    fs::create_dir_all(dir.join("sub")).unwrap();
    let doc = dir.join("sub/note.md");
    fs::write(&doc, "#prior").unwrap();
    fs::create_dir(paths.notes.join("blocked-other")).unwrap();
    let other = paths.notes.join("blocked-other/remove.md");
    fs::write(&other, "other").unwrap();
    let mut index = crate::indexer::WorkspaceIndex::default();
    index.refresh(root, "");
    let guard = block_access(&dir);
    fs::remove_file(other).unwrap();
    let events = index.refresh(root, "");
    assert_eq!(
        events
            .iter()
            .filter(|e| e.kind == "doc_deleted")
            .map(|e| e.doc_id.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["default:blocked-other/remove.md"]
    );
    assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], true);
    assert_eq!(
        index.tags(None)[0]["docIds"],
        json!(["default:blocked/sub/note.md"])
    );
    for rel in ["blocked/sub/note.md", "blocked-other"] {
        assert!(
            !index
                .refresh(root, rel)
                .iter()
                .any(|e| e.kind == "doc_deleted")
        );
        assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], true);
    }
    drop(guard);
    fs::write(&doc, "#recovered").unwrap();
    assert!(
        index
            .refresh(root, "blocked")
            .iter()
            .any(|e| e.kind == "doc_changed")
    );
    assert_eq!(index.tags(None)[0]["tag"], "recovered");
    assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], false);
    fs::remove_file(&doc).unwrap();
    assert!(
        index
            .refresh(root, "blocked/sub/note.md")
            .iter()
            .any(|e| e.kind == "doc_deleted")
    );
}

#[test]
fn depth_limit_is_visible_and_scoped_to_the_affected_subtree() {
    let temp = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(temp.path()), None).unwrap();
    let cfg = WorkspaceConfig::load(&paths).unwrap();
    let root = &cfg.roots[0];
    let deep = paths.notes.join("x/".repeat(128));
    fs::create_dir_all(&deep).unwrap();
    fs::write(deep.join("hidden.md"), "deep").unwrap();
    let mut index = crate::indexer::WorkspaceIndex::default();
    index.refresh(root, "");
    assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], true);
    let beyond = format!("{}hidden.md", "x/".repeat(128));
    assert!(index.refresh(root, &beyond).is_empty());
    index.refresh(root, "unrelated.md");
    assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], true);
    fs::remove_dir_all(paths.notes.join("x")).unwrap();
    index.refresh(root, "x");
    assert_eq!(index.tree(&cfg.roots).1[0]["truncated"], false);
}

#[test]
fn bootstrap_does_not_depend_on_snapshot_or_trash_bodies() {
    let temp = TempDir::new().unwrap();
    let s = open(&temp);
    let id = upload_gif(&s, 1);
    let backups = temp.path().canonicalize().unwrap().join("backups");
    fs::create_dir(backups.join("trash")).unwrap();
    for file in ["kiwear_original.txt", "trash/broken.md"] {
        let path = backups.join(file);
        fs::write(&path, [0xff]).unwrap();
        fileio::READS.set(Some(vec![]));
        let boot = run(&s, json!({"Bootstrap":{}}));
        assert!(!fileio::READS.take().unwrap().contains(&path));
        assert_eq!(boot["assetSummary"]["totalCount"], 1);
        assert_eq!(boot["assetSummary"]["unreferencedCount"], 0);
        fail(&s, json!({"AssetsList":{}}), 409);
        fail(
            &s,
            json!({"AssetsCleanup":{"mode":"trash_unreferenced"}}),
            409,
        );
        assert!(s.asset(&id, false).is_ok());
        fs::remove_file(path).unwrap();
    }
    assert_eq!(
        run(&s, json!({"AssetsList":{}}))["summary"]["unreferencedCount"],
        1
    );
}

#[test]
fn preview_reads_disk_version_even_on_readonly_mounts_and_check_validates_text() {
    let temp = TempDir::new().unwrap();
    let ext = TempDir::new().unwrap();
    let s = open(&temp);
    let path = ext.path().join("doc.md");
    fs::write(&path, "old").unwrap();
    let root = run(&s, json!({"AddRoot":{"path":ext.path()}}));
    let rid = root["root"]["id"].as_str().unwrap();
    let id = format!("{rid}:doc.md");
    run(
        &s,
        json!({"Save":{"docId":id,"version":version(&s,&id),"text":"saved"}}),
    );
    run(&s, json!({"UpdateRoot":{"rootId":rid,"readOnly":true}}));
    fs::write(&path, "external").unwrap();
    let preview = run(
        &s,
        json!({"Preview":{"docId":id,"snapshotId":"original.bak","includeUnified":false}}),
    );
    assert_eq!(preview["readonly"], true);
    assert_eq!(preview["currentVersion"], fileio::digest(b"external"));
    assert_eq!(preview["diff"]["hunks"][0]["lines"][0]["text"], "external");
    for bytes in [&[0xff][..], b"bad\0"] {
        fs::write(&path, bytes).unwrap();
        fail(&s, json!({"Check":{"docId":id}}), 400);
    }
}

#[test]
fn watcher_catches_a_burst_and_the_next_edit() {
    let temp = TempDir::new().unwrap();
    let s = open(&temp);
    let notes = temp.path().join("notes");
    for i in 0..550 {
        fs::write(notes.join(format!("burst-{i}.md")), "stormtoken").unwrap();
    }
    let wait_for = |count| {
        let end = Instant::now() + Duration::from_secs(15);
        loop {
            let result = run(&s, json!({"Search":{"query":"stormtoken"}}));
            if result["totalDocs"] == count {
                return;
            }
            assert!(
                Instant::now() < end,
                "expected {count}, saw {}",
                result["totalDocs"]
            );
            thread::sleep(Duration::from_millis(50));
        }
    };
    wait_for(550);
    fs::write(notes.join("burst-549.md"), "later").unwrap();
    fs::remove_file(notes.join("burst-0.md")).unwrap();
    wait_for(548);
}

#[test]
fn external_live_mount_policy_applies_to_both_ids_without_content_changes() {
    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let mount = TempDir::new().unwrap();
    let path = mount.path().join("note.md");
    fs::write(&path, "original").unwrap();
    let root = run(
        &service,
        json!({"AddRoot":{"path":mount.path(),"readOnly":true}}),
    )["root"]["id"]
        .take();
    let mounted = format!("{}:note.md", root.as_str().unwrap());
    let entry = service.register_external_file(path.clone()).unwrap();
    assert!(entry.read_only);
    let version = fileio::digest(b"original");
    let save = json!({"Save":{"docId":entry.id,"version":version,"text":"changed"}});
    for read_only in [true, false, true] {
        run(
            &service,
            json!({"UpdateRoot":{"rootId":root,"readOnly":read_only}}),
        );
        for id in [&mounted, &entry.id] {
            let check = run(&service, json!({"Check":{"docId":id}}));
            assert_eq!(check["version"], version);
            assert_eq!(check["readOnly"], read_only);
            assert_eq!(
                run(&service, json!({"Read":{"docId":id}}))["doc"]["readOnly"],
                read_only
            );
        }
        if read_only {
            fail(&service, save.clone(), 403);
        }
    }
    assert_eq!(fs::read(&path).unwrap(), b"original");
    run(&service, json!({"RemoveRoot":{"rootId":root}}));
    assert_eq!(run(&service, save)["doc"]["text"], "changed");
}

#[test]
fn external_and_workspace_saves_share_a_single_version_check() {
    let workspace = TempDir::new().unwrap();
    let service = Arc::new(open(&workspace));
    let doc = create(&service, "race.md", "original");
    let path = workspace.path().join("notes/race.md");
    let entry = service.register_external_file(path.clone()).unwrap();
    let ready = Arc::new(Barrier::new(2));
    let writers = [doc["docId"].as_str().unwrap().to_owned(), entry.id].map(|doc_id| {
        let (service, ready) = (service.clone(), ready.clone());
        let cmd = Command::Save {
            text: doc_id.clone(),
            doc_id,
            version: fileio::digest(b"original"),
            confirm_empty: false,
        };
        thread::spawn(move || {
            ready.wait();
            service.execute(cmd)
        })
    });
    let results = writers.map(|writer| writer.join().unwrap());
    let saved = results.iter().find_map(|r| r.as_ref().ok()).unwrap();
    let error = results.iter().find_map(|r| r.as_ref().err()).unwrap();
    assert_eq!(error.status(), 409);
    assert_eq!(error.details["currentVersion"], saved["doc"]["version"]);
    assert_eq!(fs::read_to_string(path).unwrap(), saved["doc"]["text"]);
}

#[test]
fn external_assets_are_protected_even_when_created_after_startup() {
    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let assets = workspace.path().join("assets");
    let files = TempDir::new().unwrap();
    let path = files.path().join("ordinary.txt");
    fs::write(&path, "ok").unwrap();
    service.register_external_file(path).unwrap();
    fs::create_dir_all(&assets).unwrap();
    let index = assets.join("index.json");
    fs::write(&index, "{}").unwrap();
    assert_eq!(
        service.register_external_file(index).unwrap_err().status(),
        400
    );
}

#[cfg(unix)]
#[test]
fn external_revalidates_file_permissions_links_and_ancestors() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let workspace = TempDir::new().unwrap();
    let service = open(&workspace);
    let files = TempDir::new().unwrap();
    let folder = files.path().join("folder");
    fs::create_dir(&folder).unwrap();
    let path = folder.join("workspace.json");
    fs::write(&path, "ok").unwrap();
    let entry = service.register_external_file(path.clone()).unwrap();
    let id = entry.id;
    let save = json!({"Save":{"docId":id,"version":fileio::digest(b"ok"),"text":"no"}});
    for (mode, expected) in [(0o444, true), (0o644, false)] {
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        let check = run(&service, json!({"Check":{"docId":id}}));
        assert_eq!(check["version"], fileio::digest(b"ok"));
        assert_eq!(check["readOnly"], expected);
        if expected {
            fail(&service, save.clone(), 403);
            assert!(
                service
                    .register_external_file(path.clone())
                    .unwrap()
                    .read_only
            );
        }
    }
    let data = workspace.path().join("data");
    let internal = data.join("workspace.json");
    let before = fs::read(&internal).unwrap();
    fs::remove_file(&path).unwrap();
    fs::hard_link(&internal, &path).unwrap();
    assert_eq!(
        service
            .register_external_file(path.clone())
            .unwrap_err()
            .error,
        "不支持直接打开多重硬链接文件"
    );
    for linked in [true, false] {
        if !linked {
            fs::remove_file(&path).unwrap();
            fs::remove_dir(&folder).unwrap();
            symlink(&data, &folder).unwrap();
        }
        fail(&service, json!({"Read":{"docId":id}}), 400);
        fail(&service, json!({"Check":{"docId":id}}), 400);
        fail(&service, save.clone(), 400);
        assert_eq!(
            service
                .reveal_path(Some(&id), None, None)
                .unwrap_err()
                .status(),
            400
        );
        assert_eq!(fs::read(&internal).unwrap(), before);
    }
}

#[test]
fn navigation_cleans_invalid_elements_on_load_and_update() {
    let workspace = TempDir::new().unwrap();
    let paths = WorkspacePaths::resolve(Some(workspace.path()), None).unwrap();
    let mut cfg = WorkspaceConfig::load(&paths).unwrap();
    let mixed = json!([false,null,"default:a.md",123,{"id":"ext:x"},["ext:x"],"ext:x"]);
    cfg.preferences.insert("openTabs".into(), mixed.clone());
    cfg.preferences
        .insert("pinnedTabs".into(), json!({"id":"ext:x"}));
    cfg.preferences.insert("lastDocId".into(), json!(["ext:x"]));
    let path = paths.data.join("workspace.json");
    fs::write(&path, serde_json::to_vec(&cfg).unwrap()).unwrap();
    let mut cfg = WorkspaceConfig::load(&paths).unwrap();
    assert_eq!(cfg.preferences["openTabs"], json!(["default:a.md"]));
    assert_eq!(cfg.preferences["pinnedTabs"], json!([]));
    assert_eq!(cfg.preferences["lastDocId"], Value::Null);
    assert!(!fs::read_to_string(path).unwrap().contains("ext:"));
    let patch = |prefs: Value| serde_json::from_value(json!({"preferences":prefs})).unwrap();
    cfg.patch(patch(json!({"pinnedTabs":mixed,"openTabs":mixed})))
        .unwrap();
    for key in ["openTabs", "pinnedTabs"] {
        assert_eq!(cfg.preferences[key], json!(["default:a.md"]));
        assert_eq!(cfg.patch(patch(json!({key:42}))).unwrap_err().status(), 400);
    }
    assert_eq!(
        cfg.patch(patch(json!({"lastDocId":{}})))
            .unwrap_err()
            .status(),
        400
    );
}

#[cfg(unix)]
#[test]
fn external_publication_and_cleanup_stay_in_the_pinned_parent() {
    use std::os::unix::fs::symlink;
    let temp = TempDir::new().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let parent = base.join("parent");
    let moved = base.join("moved");
    let other = base.join("other");
    for dir in [&parent, &other] {
        fs::create_dir(dir).unwrap();
        fs::write(dir.join("a.txt"), "old").unwrap();
    }
    let dir = fileio::Directory::open(&parent).unwrap();
    let mode = fs::metadata(parent.join("a.txt")).unwrap().permissions();
    let publish = |reject: bool| {
        dir.replace("a.txt".as_ref(), b"new", mode.clone(), || {
            fs::rename(&parent, &moved).unwrap();
            symlink(&other, &parent).unwrap();
            if reject {
                return Err(crate::FolioError::stale(None));
            }
            Ok(())
        })
    };
    assert_eq!(publish(true).unwrap_err().status(), 409);
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 1);
    assert_eq!(fs::read(moved.join("a.txt")).unwrap(), b"old");
    fs::remove_file(&parent).unwrap();
    fs::rename(&moved, &parent).unwrap();
    publish(false).unwrap();
    assert_eq!(fs::read(moved.join("a.txt")).unwrap(), b"new");
    assert_eq!(fs::read(other.join("a.txt")).unwrap(), b"old");
    assert_eq!(fs::read_dir(&other).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn external_write_access_checks_the_callers_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let workspace = TempDir::new().unwrap();
    let files = TempDir::new().unwrap();
    let service = open(&workspace);
    let path = files.path().join("mode.md");
    fs::write(&path, "ok").unwrap();
    // Owner can only read, group can write. A privileged test runner may still write.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o464)).unwrap();
    assert!(!path.metadata().unwrap().permissions().readonly());
    let denied = fs::OpenOptions::new().write(true).open(&path).is_err();
    let entry = service.register_external_file(path).unwrap();
    assert_eq!(entry.read_only, denied);
    let check = run(&service, json!({"Check":{"docId":entry.id}}));
    assert_eq!(check["readOnly"], denied);
}

#[cfg(unix)]
#[test]
fn external_publish_rejects_substituted_staging_entry() {
    let temp = TempDir::new().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let path = base.join("a.txt");
    fs::write(&path, "old").unwrap();
    let dir = fileio::Directory::open(&base).unwrap();
    let result = dir.replace(
        "a.txt".as_ref(),
        b"new",
        path.metadata().unwrap().permissions(),
        || {
            let staged = fs::read_dir(&base)
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p != &path)
                .unwrap();
            fs::remove_file(&staged).unwrap();
            fs::write(staged, "other").unwrap();
            Ok(())
        },
    );
    assert_eq!(result.unwrap_err().status(), 409);
    assert_eq!(fs::read(path).unwrap(), b"old");
    assert_eq!(fs::read_dir(&base).unwrap().count(), 2);
}
