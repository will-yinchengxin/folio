use super::*;
use crate::{FolioService, fileio};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
};
use tempfile::TempDir;
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfolio";
fn paths(dir: &Path) -> WorkspacePaths {
    WorkspacePaths::resolve(Some(dir), None).unwrap()
}
fn call(service: &FolioService, cmd: Value) -> Result<Value> {
    service.execute(serde_json::from_value(cmd).unwrap())
}
fn run(service: &FolioService, cmd: Value) -> Value {
    call(service, cmd).unwrap()
}
fn source(path: &Path) -> Value {
    json!({"kind":"path","path":path})
}
fn pack(service: &FolioService, path: &Path, items: Value, attachments: bool) -> Value {
    run(
        service,
        json!({"BundleExport":{"outputPath":path,"items":items,"includeAttachments":attachments}}),
    )
}
fn plan_for(service: &FolioService, path: &Path, targets: Value) -> Value {
    run(
        service,
        json!({"BundlePlan":{"source":source(path),"conflictPolicy":"skip","targets":targets}}),
    )
}
fn import(
    service: &FolioService,
    path: &Path,
    mut targets: Value,
    policy: &str,
    confirm: bool,
) -> Value {
    if targets == json!([]) {
        targets = json!([{"entryId":"entry-0","mode":"original"}]);
    }
    let plan = run(
        service,
        json!({"BundlePlan":{"source":source(path),"conflictPolicy":policy,"targets":targets}}),
    );
    json!({"BundleImport":{"source":source(path),"conflictPolicy":policy,"createMissingDirs":confirm,"targets":targets,"planDigest":plan["planDigest"]}})
}
fn item(kind: &str, rel: &str) -> Value {
    json!({"rootId":"default","kind":kind,"relPath":rel})
}
fn workspace(t: &TempDir, name: &str) -> FolioService {
    FolioService::open(paths(&t.path().join(name))).unwrap()
}
fn fixture(t: &TempDir) -> (FolioService, PathBuf, String, String) {
    let service = workspace(t, "src");
    let notes = t.path().join("src/notes/上级/运维");
    fs::create_dir_all(notes.join("imgs")).unwrap();
    let asset = fileio::digest(PNG)[..16].to_owned() + ".png";
    let store = AssetStore::new(t.path().join("src").canonicalize().unwrap());
    use base64::{Engine, engine::general_purpose::STANDARD};
    assert_eq!(
        store
            .upload("diagram.png", &STANDARD.encode(PNG), None)
            .unwrap()["assetId"],
        asset
    );
    let text = format!(
        "![集中](folio-asset://{asset})\n![图](./imgs/a%20b.png \"图\")\n<img alt='x' src='./icon.png'>\n![越界](../secret.png)\n![绝对](/secret.png)"
    );
    fs::write(notes.join("K8s.md"), &text).unwrap();
    fs::write(notes.join("imgs/a b.png"), PNG).unwrap();
    fs::write(notes.join("icon.png"), PNG).unwrap();
    fs::write(notes.join("manual.pdf"), b"PDF").unwrap();
    fs::write(notes.parent().unwrap().join("secret.png"), PNG).unwrap();
    (service, t.path().join("test.folio.zip"), asset, text)
}

#[test]
fn single_file_all_targets_keep_images_and_index() {
    let t = TempDir::new().unwrap();
    let (src, path, asset, text) = fixture(&t);
    let export = pack(
        &src,
        &path,
        json!([item("file", "上级/运维/K8s.md")]),
        false,
    );
    assert_eq!(export["assetCount"], 1);
    assert_eq!(export["fileCount"], 3);
    let dst = workspace(&t, "dst");
    let mut events = dst.subscribe();
    let inspect = run(&dst, json!({"BundleInspect":{"source":source(&path)}}));
    let m = &inspect["manifest"];
    assert_eq!(m["assets"][0]["originalName"], "diagram.png");
    assert_eq!(m["assets"][0]["sha256"], fileio::digest(PNG));
    let entry = &m["entries"][0];
    assert_eq!(entry["relPath"], "上级/运维/K8s.md");
    assert_eq!(entry["files"][0]["relPath"], "K8s.md");
    assert_eq!(entry["files"][1]["kind"], "relative_asset");
    assert!(entry["root"]["portablePath"].is_null() && entry["root"]["originalPath"].is_null());
    let custom = t.path().join("external");
    let targets = [
        (json!([]), t.path().join("dst/notes/上级/运维")),
        (
            json!([{"entryId":"entry-0","mode":"customPath","customPath":custom}]),
            custom.clone(),
        ),
        (
            json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":"copy"}]),
            t.path().join("dst/notes/copy"),
        ),
    ];
    for (i, (target, dir)) in targets.into_iter().enumerate() {
        let out = run(&dst, import(&dst, &path, target, "skip", true));
        assert_eq!(out["importedAssets"], usize::from(i == 0));
        assert_eq!(out["reusedAssets"], usize::from(i != 0));
        let id = out["firstImportedDocId"].as_str().unwrap();
        assert_eq!(run(&dst, json!({"Read":{"docId":id}}))["doc"]["text"], text);
        assert_eq!(fs::read(dir.join("K8s.md")).unwrap(), text.as_bytes());
        assert!(!dir.join("manual.pdf").exists());
        for image in [
            format!("folio-asset://{asset}"),
            "./icon.png".into(),
            "imgs/a b.png".into(),
        ] {
            assert_eq!(dst.image(id, &image).unwrap().1, PNG);
        }
        if i == 1 {
            assert_eq!(out["mountedRoots"][0]["name"], "external");
        }
    }
    let index: Value =
        serde_json::from_slice(&fs::read(t.path().join("dst/assets/index.json")).unwrap()).unwrap();
    assert_eq!(index["items"][&asset]["sha256"], fileio::digest(PNG));
    assert!(
        std::iter::from_fn(|| events.try_recv().ok())
            .any(|e| e.kind == "tree_changed" && e.root_id.is_none())
    );
    let target =
        json!([{"entryId":"entry-0","mode":"customPath","customPath":custom.join("child")}]);
    let plan = plan_for(&dst, &path, target);
    assert_eq!(plan["items"][0]["willMountNewRoot"], false);
    assert!(plan["items"][0]["alreadyMountedRootId"].is_string());
    let renamed = run(&dst, import(&dst, &path, json!([]), "rename", true));
    assert_eq!(renamed["renamedFiles"], 3);
    let new_text = run(
        &dst,
        json!({"Read":{"docId":renamed["firstImportedDocId"]}}),
    );
    let refs = export::images(new_text["doc"]["text"].as_str().unwrap())
        .map(|(_, p)| p)
        .collect::<Vec<_>>();
    assert_eq!(refs, ["imgs/a b (imported).png", "icon (imported).png"]);
}

#[test]
fn folder_attachments_and_overlap() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    let dst = workspace(&t, "dst");
    for include in [false, true] {
        let result = pack(
            &src,
            &path,
            json!([
                item("file", "上级/运维/K8s.md"),
                item("folder", "上级/运维"),
                item("folder", "上级/运维")
            ]),
            include,
        );
        assert_eq!(result["entryCount"], 1);
        assert_eq!(result["warnings"].as_array().unwrap().len(), 2);
        assert_eq!(result["fileCount"], if include { 4 } else { 3 });
        let target = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":format!("sub/{include}")}]);
        run(&dst, import(&dst, &path, target, "skip", true));
        let dir = t.path().join(format!("dst/notes/sub/{include}/运维"));
        assert_eq!(fs::read(dir.join("imgs/a b.png")).unwrap(), PNG);
        assert_eq!(dir.join("manual.pdf").exists(), include);
    }
}

#[test]
fn multi_root_home_remap_and_cross_root_links() {
    let t = TempDir::new().unwrap();
    let home = t.path().canonicalize().unwrap();
    let alice = home.join("alice");
    let bob = home.join("bob");
    let src = paths(&alice.join("folio"));
    let dst = paths(&bob.join("folio"));
    let mut cfg = WorkspaceConfig::load(&src).unwrap();
    let mut items = vec![item("root", "")];
    fs::write(src.notes.join("Home.md"), "[[K8s]] [[Local]]").unwrap();
    fs::write(src.notes.join("Local.md"), "[[Home]]").unwrap();
    for (name, file, text) in [
        ("tip", "K8s.md", "[[Guide]] #部署 needle"),
        ("kiwear-doc", "Guide.md", "[[Home]]"),
    ] {
        let dir = alice.join("MyHub").join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(file), text).unwrap();
        let root = cfg.add(&src.base, &dir, None, false).unwrap();
        items.push(json!({"kind":"root","rootId":root.id}));
    }
    let out = export(
        &cfg,
        &src,
        &AssetStore::new(src.base.clone()),
        &alice,
        serde_json::from_value(json!({"items":items,"outputPath":"${HOME}/all.folio.zip"}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(out.entry_count, 3);
    let open = || {
        Bundle::open(
            BundleSource::Path {
                path: out.output_path.to_str().unwrap().into(),
            },
            &bob,
        )
        .unwrap()
    };
    let mut cfg = WorkspaceConfig::load(&dst).unwrap();
    for confirm in [false, true, true] {
        let b = open();
        assert_eq!(
            b.manifest.entries[1].root.portable_path.as_deref(),
            Some("~/MyHub/tip")
        );
        let flight = b.plan(&cfg, &dst, &bob, ConflictPolicy::Skip, &[]).unwrap();
        let tip = &flight.plan.items[1];
        assert!(tip.home_mapped && flight.plan.can_import);
        assert_eq!(tip.resolved_target_dir, bob.join("MyHub/tip"));
        assert_eq!(tip.needs_create_dir, cfg.roots.len() == 1);
        assert_eq!(tip.will_mount_new_root, cfg.roots.len() == 1);
        if !confirm {
            assert!(
                flight
                    .plan
                    .missing_directories
                    .contains(&bob.join("MyHub/tip"))
            );
        }
        let result = b.import(
            cfg.clone(),
            &dst,
            &AssetStore::new(dst.base.clone()),
            &SnapshotStore(dst.base.clone()),
            flight,
            confirm,
        );
        if !confirm {
            assert!(result.unwrap_err().error.contains("MyHub/tip"));
            assert!(!bob.join("MyHub").exists() && !dst.notes.join("Home.md").exists());
        } else {
            let (next, result) = result.unwrap();
            assert_eq!(
                result
                    .mounted_roots
                    .iter()
                    .filter(|r| r.newly_mounted)
                    .count(),
                if cfg.roots.len() == 1 { 2 } else { 0 }
            );
            cfg = next;
            assert_eq!(cfg.roots.len(), 3);
        }
    }
    let service = FolioService::open(dst).unwrap();
    let tip = format!("{}:K8s.md", cfg.roots[1].id);
    let guide = format!("{}:Guide.md", cfg.roots[2].id);
    for (from, target, to) in [
        ("default:Home.md", "Local", "default:Local.md"),
        ("default:Home.md", "K8s", &tip),
        (&tip, "Guide", &guide),
        (&guide, "Home", "default:Home.md"),
    ] {
        assert_eq!(
            run(
                &service,
                json!({"ResolveLink":{"target":target,"fromDocId":from}})
            )["resolvedDocId"],
            to
        );
        let links = run(&service, json!({"Backlinks":{"docId":to}}));
        assert!(
            links["backlinks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|l| l["docId"] == from)
        );
    }
    assert_eq!(
        run(&service, json!({"Search":{"query":"needle","tag":"部署"}}))["results"][0]["docId"],
        tip
    );
    for prefix in ["~", "$HOME", "${HOME}"] {
        assert_eq!(expand(prefix, &bob).unwrap(), bob);
        assert_eq!(
            expand(&format!("{prefix}/folder"), &bob).unwrap(),
            bob.join("folder")
        );
    }
}

#[test]
fn conflicts_keep_snapshot_and_extension() {
    let t = TempDir::new().unwrap();
    let (src, path, _, text) = fixture(&t);
    pack(&src, &path, json!([item("file", "上级/运维/K8s.md")]), true);
    let dst = workspace(&t, "dst");
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default"}]);
    let dir = t.path().join("dst/notes");
    fs::write(dir.join("K8s.md"), "original").unwrap();
    let plan = plan_for(&dst, &path, targets.clone());
    assert_eq!(plan["items"][0]["conflictCount"], 1);
    assert_eq!(plan["items"][0]["conflictSamples"], json!(["K8s.md"]));
    assert_eq!(
        run(&dst, import(&dst, &path, targets.clone(), "skip", true))["skippedFiles"],
        1
    );
    assert_eq!(fs::read_to_string(dir.join("K8s.md")).unwrap(), "original");
    let result = run(
        &dst,
        import(&dst, &path, targets.clone(), "overwrite", false),
    );
    assert_eq!(result["overwrittenFiles"], 3);
    assert_eq!(fs::read_to_string(dir.join("K8s.md")).unwrap(), text);
    assert_eq!(
        SnapshotStore(t.path().join("dst").canonicalize().unwrap())
            .read("default:K8s.md", "original.bak")
            .unwrap(),
        b"original"
    );
    for name in ["K8s (imported).md", "K8s (imported 2).md"] {
        let result = run(&dst, import(&dst, &path, targets.clone(), "rename", false));
        assert_eq!(result["renamedFiles"], 3);
        assert!(dir.join(name).is_file());
    }
}

fn rewrite(path: &Path, out: &Path, extra: Option<&str>, edit: impl Fn(&mut Value)) {
    let mut src = ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut dst = ZipWriter::new(fs::File::create(out).unwrap());
    for i in 0..src.len() {
        let mut member = src.by_index(i).unwrap();
        let mut raw = vec![];
        member.read_to_end(&mut raw).unwrap();
        if member.name() == "manifest.json" {
            let mut m = serde_json::from_slice(&raw).unwrap();
            edit(&mut m);
            raw = serde_json::to_vec(&m).unwrap();
        }
        dst.start_file(member.name(), SimpleFileOptions::default())
            .unwrap();
        dst.write_all(&raw).unwrap();
    }
    if let Some(bad) = extra {
        dst.start_file(bad, SimpleFileOptions::default()).unwrap();
        dst.write_all(b"bad").unwrap();
    }
    dst.finish().unwrap();
}

#[test]
fn hostile_members_manifest_paths_and_asset_hashes() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    pack(
        &src,
        &path,
        json!([item("file", "上级/运维/K8s.md")]),
        false,
    );
    let dst = workspace(&t, "dst");
    let bad = t.path().join("bad.folio.zip");
    let reject = || {
        assert!(call(&dst, json!({"BundleInspect":{"source":source(&bad)}})).is_err());
        assert!(call(&dst,json!({"BundleImport":{"source":source(&bad),"targets":[{"entryId":"entry-0","mode":"original"}],"planDigest":"invalid","conflictPolicy":"overwrite","createMissingDirs":true}})).is_err());
        assert!(!t.path().join("dst/notes/上级").exists());
        assert!(!t.path().join("dst/assets").exists());
        assert!(!t.path().join("evil.txt").exists());
    };
    for member in [
        "../evil.txt",
        "a/../evil.txt",
        "a\\..\\evil.txt",
        "/evil.txt",
        "C:/evil.txt",
    ] {
        rewrite(&path, &bad, Some(member), |_| {});
        reject();
    }
    for (pointer, invalid) in [
        ("/entries/0/relPath", "../a.md"),
        ("/entries/0/files/0/relPath", "..\\evil.txt"),
        ("/entries/0/files/0/archivePath", "items/0/../evil.txt"),
        ("/entries/0/root/portablePath", "~/a/../b"),
        ("/entries/0/root/portablePath", "~/bad\0path"),
        ("/entries/0/root/portablePath", "/tmp/evil"),
        ("/assets/0/assetId", "../evil.png"),
        (
            "/assets/0/sha256",
            "0000000000000000000000000000000000000000000000000000000000000000",
        ),
    ] {
        rewrite(&path, &bad, None, |m| {
            *m.pointer_mut(pointer).unwrap() = json!(invalid)
        });
        reject();
    }
    for sub in ["/etc", "a/../b", "a\\b", "a/%2e%2e", "bad\0path"] {
        let plan = plan_for(
            &dst,
            &path,
            json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":sub}]),
        );
        assert_eq!(plan["canImport"], false);
    }
    for custom in ["", "relative", "~/../escape", "/etc/escape"] {
        let plan = plan_for(
            &dst,
            &path,
            json!([{"entryId":"entry-0","mode":"customPath","customPath":custom}]),
        );
        assert_eq!(plan["canImport"], false);
    }
}

#[test]
fn offline_and_read_only_roots_are_blocked() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    pack(
        &src,
        &path,
        json!([item("file", "上级/运维/K8s.md")]),
        false,
    );
    let dst = workspace(&t, "dst");
    let dir = t.path().join("readonly");
    fs::create_dir(&dir).unwrap();
    let root = run(&dst, json!({"AddRoot":{"path":dir,"readOnly":true}}))["root"]["id"].clone();
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":root}]);
    for target in [
        targets.clone(),
        json!([{"entryId":"entry-0","mode":"customPath","customPath":dir.join("inner"),"mountAsRoot":false}]),
    ] {
        let plan = plan_for(&dst, &path, target.clone());
        assert_eq!(plan["canImport"], false);
        assert!(plan["items"][0]["error"].as_str().unwrap().contains("只读"));
        assert!(call(&dst, import(&dst, &path, target, "overwrite", true)).is_err());
    }
    run(&dst, json!({"UpdateRoot":{"rootId":root,"readOnly":false}}));
    fs::remove_dir(&dir).unwrap();
    let plan = plan_for(&dst, &path, targets);
    assert_eq!(plan["canImport"], false);
    assert!(plan["items"][0]["error"].as_str().unwrap().contains("离线"));
    assert!(
        call(
            &dst,
            json!({"BundleExport":{"items":[{"rootId":root,"kind":"root"}],"outputPath":path}})
        )
        .unwrap_err()
        .error
        .contains("离线")
    );
}

#[cfg(unix)]
#[test]
fn legacy_filters_and_symlink_escape() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let t = TempDir::new().unwrap();
    let base = t.path().join("legacy");
    fs::create_dir_all(&base).unwrap();
    fs::write(base.join("kiwear.txt"), "hello").unwrap();
    let src = workspace(&t, "legacy");
    for folder in [".git", "data", "backups", "assets"] {
        fs::create_dir_all(base.join(folder)).unwrap();
        fs::write(base.join(folder).join("secret.md"), "private").unwrap();
    }
    for name in [".DS_Store", "._stuff", "Thumbs.db", "backups/snapshot.bak"] {
        fs::write(base.join(name), "private").unwrap();
    }
    symlink(base.join("data"), base.join("escape")).unwrap();
    symlink(base.join("kiwear.txt"), base.join("linked.md")).unwrap();
    let path = t.path().join("legacy.folio.zip");
    let result = pack(&src, &path, json!([item("root", "")]), true);
    assert_eq!(result["warnings"].as_array().unwrap().len(), 2);
    assert_eq!(result["fileCount"], 1);
    let mut zip = ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
    assert_eq!(zip.len(), 2);
    assert!(zip.by_name("items/0/kiwear.txt").is_ok());
    let dst = workspace(&t, "dst");
    let outside = t.path().join("outside");
    fs::create_dir(&outside).unwrap();
    symlink(&outside, t.path().join("dst/notes/link")).unwrap();
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":"link/sub"}]);
    assert_eq!(plan_for(&dst, &path, targets.clone())["canImport"], false);
    assert!(call(&dst, import(&dst, &path, targets, "overwrite", true)).is_err());
    assert!(!outside.join("sub").exists());
    symlink(
        outside.join("victim"),
        t.path().join("dst/notes/kiwear.txt"),
    )
    .unwrap();
    assert!(call(&dst, import(&dst, &path, json!([]), "overwrite", true)).is_err());
    assert!(!outside.join("victim").exists());
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o555)).unwrap();
    let plan = plan_for(
        &dst,
        &path,
        json!([{"entryId":"entry-0","mode":"customPath","customPath":outside}]),
    );
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(plan["canImport"], false);
    assert!(
        plan["items"][0]["error"]
            .as_str()
            .unwrap()
            .contains("不可写")
    );
}

#[test]
fn renamed_wiki_links_follow_imported_files_and_moved_folders() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes/docs");
    fs::create_dir(&dir).unwrap();
    fs::write(
        dir.join("from.md"),
        "[[docs/to#章节|详细]]\n[[to]]\n`[[to]]`",
    )
    .unwrap();
    fs::write(dir.join("to.md"), "target").unwrap();
    let path = t.path().join("links.folio.zip");
    pack(&src, &path, json!([item("folder", "docs")]), true);
    let dst = workspace(&t, "dst");
    let dir = t.path().join("dst/notes/new/docs");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("to.md"), "old").unwrap();
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":"new"}]);
    let done = run(&dst, import(&dst, &path, targets, "rename", false));
    assert_eq!(done["renamedFiles"], 1);
    assert_eq!(
        fs::read_to_string(dir.join("from.md")).unwrap(),
        "[[new/docs/to (imported)#章节|详细]]\n[[to (imported)]]\n`[[to]]`"
    );
    let links = run(
        &dst,
        json!({"Backlinks":{"docId":"default:new/docs/to (imported).md"}}),
    );
    assert_eq!(links["backlinks"].as_array().unwrap().len(), 2);
    assert_eq!(links["backlinks"][0]["docId"], "default:new/docs/from.md");
}

#[test]
fn external_file_folder_and_unmounted_destination() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dst = workspace(&t, "dst");
    let root = t.path().join("ext");
    fs::create_dir_all(root.join("a/b")).unwrap();
    fs::write(root.join("a/b/file.md"), "external").unwrap();
    let id = run(&src, json!({"AddRoot":{"path":root}}))["root"]["id"].clone();
    let path = t.path().join("external.folio.zip");
    for (kind, rel) in [("file", "a/b/file.md"), ("folder", "a/b")] {
        pack(
            &src,
            &path,
            json!([{"rootId":id,"kind":kind,"relPath":rel}]),
            true,
        );
        let plan = plan_for(&dst, &path, json!([]));
        let entry = &plan["items"][0];
        assert_eq!(
            entry["resolvedTargetDir"],
            json!(root.join("a/b").canonicalize().unwrap())
        );
        assert_eq!(
            entry["resolvedMountDir"],
            json!(root.canonicalize().unwrap())
        );
        assert_eq!(entry["willMountNewRoot"], true);
        let target = t.path().join(kind);
        let targets = json!([{"entryId":"entry-0","mode":"customPath","customPath":target,"mountAsRoot":false}]);
        let done = run(&dst, import(&dst, &path, targets, "skip", true));
        assert_eq!(done["mountedRoots"], json!([]));
        assert!(done["firstImportedDocId"].is_null());
        assert_eq!(
            fs::read_to_string(target.join("file.md")).unwrap(),
            "external"
        );
    }
}

#[test]
fn bulk_assets_reuse_verified_bytes_only() {
    let t = TempDir::new().unwrap();
    let (src, path, id, _) = fixture(&t);
    let extra = b"GIF89amore";
    let id2 = format!("{}.gif", &fileio::digest(extra)[..16]);
    let src_store = AssetStore::new(t.path().join("src").canonicalize().unwrap());
    use base64::{Engine, engine::general_purpose::STANDARD};
    src_store
        .upload("extra.gif", &STANDARD.encode(extra), None)
        .unwrap();
    fs::write(
        t.path().join("src/notes/both.md"),
        format!("folio-asset://{id}\nfolio-asset://{id2}"),
    )
    .unwrap();
    pack(&src, &path, json!([item("file", "both.md")]), true);
    let dst = workspace(&t, "dst");
    let request = import(&dst, &path, json!([]), "overwrite", false);
    assert_eq!(run(&dst, request.clone())["importedAssets"], 2);
    let request = import(&dst, &path, json!([]), "overwrite", false);
    assert_eq!(run(&dst, request.clone())["reusedAssets"], 2);
    assert_eq!(dst.asset(&id2, false).unwrap().1, extra);
    let base = t.path().join("dst/assets");
    let index: Value = serde_json::from_slice(&fs::read(base.join("index.json")).unwrap()).unwrap();
    fs::write(
        base.join(index["items"][&id]["relPath"].as_str().unwrap()),
        b"\x89PNG\r\n\x1a\nwrong",
    )
    .unwrap();
    let err = call(&dst, request).unwrap_err();
    assert!(err.error.contains("内容不匹配"));
}

#[test]
fn home_itself_and_non_home_external_root_are_distinct() {
    let t = TempDir::new().unwrap();
    let dir = t.path().canonicalize().unwrap();
    let src = paths(&dir.join("workspace"));
    let mut cfg = WorkspaceConfig::load(&src).unwrap();
    let home = dir.join("home");
    let outside = dir.join("home-other");
    let mut items = vec![];
    for path in [&home, &outside] {
        fs::create_dir(path).unwrap();
        let root = cfg.add(&src.base, path, None, false).unwrap();
        items.push(json!({"kind":"root","rootId":root.id}));
    }
    export(
        &cfg,
        &src,
        &AssetStore::new(src.base.clone()),
        &home,
        serde_json::from_value(json!({"items":items,"outputPath":"$HOME/sample.folio.zip"}))
            .unwrap(),
    )
    .unwrap();
    let b = Bundle::open(
        BundleSource::Path {
            path: "~/sample.folio.zip".into(),
        },
        &home,
    )
    .unwrap();
    assert_eq!(
        b.manifest.entries[0].root.portable_path.as_deref(),
        Some("~")
    );
    assert!(b.manifest.entries[1].root.portable_path.is_none());
    assert_eq!(
        b.manifest.entries[1].root.original_path.as_ref(),
        Some(&outside)
    );
    let target: Vec<BundleEntryTargetRequest> = serde_json::from_value(
        json!([{"entryId":"entry-0","mode":"customPath","customPath":"${HOME}/new"}]),
    )
    .unwrap();
    let plan = b
        .plan(&cfg, &src, &home, ConflictPolicy::Skip, &target)
        .unwrap()
        .plan;
    assert_eq!(plan.items[0].resolved_target_dir, home.join("new"));
    assert_eq!(plan.items[1].resolved_target_dir, outside);
    assert!(plan.items.iter().all(|i| !i.will_mount_new_root));
}

fn transform_zip(path: &Path, out: &Path, mut edit: impl FnMut(&mut String, &mut Vec<u8>)) {
    let mut src = ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut dst = ZipWriter::new(fs::File::create(out).unwrap());
    for i in 0..src.len() {
        let mut member = src.by_index(i).unwrap();
        let mut name = member.name().to_owned();
        let mut raw = vec![];
        member.read_to_end(&mut raw).unwrap();
        edit(&mut name, &mut raw);
        dst.start_file(name, SimpleFileOptions::default()).unwrap();
        dst.write_all(&raw).unwrap();
    }
    dst.finish().unwrap();
}

#[test]
fn final_paths_reject_apps_and_export_keeps_user_bak() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let ext = t.path().join("ext");
    for dir in ["Good", "Bad.APP", "folder.bak"] {
        fs::create_dir_all(ext.join(dir)).unwrap();
        fs::write(ext.join(dir).join("x.md"), "test").unwrap();
    }
    fs::write(ext.join("user.bak"), b"attachment").unwrap();
    let id = run(&src, json!({"AddRoot":{"path":ext}}))["root"]["id"].clone();
    let path = t.path().join("source.zip");
    let result = pack(&src, &path, json!([{"rootId":id,"kind":"root"}]), true);
    assert_eq!(result["fileCount"], 3);
    let zip = ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
    assert!(zip.file_names().any(|n| n == "items/0/folder.bak/x.md"));
    assert!(zip.file_names().any(|n| n == "items/0/user.bak"));
    assert!(!zip.file_names().any(|n| n.contains("Bad.APP")));
    let bad = t.path().join("bad.zip");
    transform_zip(&path, &bad, |name, bytes| {
        *name = name.replace("Good/", "Hidden.app/");
        if name == "manifest.json" {
            *bytes = String::from_utf8(bytes.clone())
                .unwrap()
                .replace("Good/", "Hidden.app/")
                .into_bytes();
        }
    });
    let dst = workspace(&t, "dst");
    let target = t.path().join("target");
    let targets = json!([{"entryId":"entry-0","mode":"customPath","customPath":target}]);
    let plan = plan_for(&dst, &bad, targets.clone());
    assert_eq!(plan["canImport"], false);
    assert!(
        plan["items"][0]["error"]
            .as_str()
            .unwrap()
            .contains("应用包")
    );
    assert!(call(&dst, import(&dst, &bad, targets, "rename", true)).is_err());
    assert!(!target.exists());
}

#[test]
fn digest_binds_missing_dirs_archive_conflicts_and_all_targets() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    let selection = json!([item("file", "上级/运维/K8s.md")]);
    pack(&src, &path, selection.clone(), false);
    let dst = workspace(&t, "dst");
    let dir = t.path().join("dst/notes/out");
    fs::create_dir(&dir).unwrap();
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default","subPath":"out"}]);
    let req = || import(&dst, &path, targets.clone(), "skip", true);
    let reject = |request| {
        let e = call(&dst, request).unwrap_err();
        assert_eq!(e.status(), 409);
        assert_eq!(e.error, "导入计划已变化，请重新检查并确认");
        assert!(!dir.join("imgs").exists() && !dir.join("K8s.md").exists());
        assert!(!t.path().join("dst/assets").exists());
    };
    let request = req();
    assert_eq!(
        request["BundleImport"]["planDigest"]
            .as_str()
            .unwrap()
            .len(),
        64
    );
    fs::remove_dir(&dir).unwrap();
    reject(request);
    assert!(!dir.exists());
    fs::create_dir(&dir).unwrap();
    let request = req();
    fs::write(dir.join("icon.png"), "new conflict").unwrap();
    reject(request);
    assert_eq!(fs::read(dir.join("icon.png")).unwrap(), b"new conflict");
    let request = req();
    let replaced = t.path().join("other.zip");
    transform_zip(&path, &replaced, |name, bytes| {
        if name.ends_with("K8s.md") {
            bytes[0] = b'x'
        }
    });
    fs::rename(replaced, &path).unwrap();
    reject(request);

    pack(
        &src,
        &path,
        json!([selection[0], item("file", "欢迎使用 Folio.md")]),
        false,
    );
    let full = json!([targets[0],{"entryId":"entry-1","mode":"original"}]);
    let request = import(&dst, &path, full.clone(), "skip", true);
    for invalid in [
        json!([]),
        targets.clone(),
        json!([targets[0], targets[0]]),
        json!([targets[0],{"entryId":"extra","mode":"original"}]),
        json!([full[0], full[1], full[1]]),
    ] {
        let mut incomplete = request.clone();
        incomplete["BundleImport"]["targets"] = invalid;
        assert!(call(&dst, incomplete).is_err());
        assert!(!dir.join("imgs").exists() && !dir.join("K8s.md").exists());
    }
}

#[test]
fn durable_backups_restore_unmounted_doc_attachment_and_image() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    pack(&src, &path, json!([item("folder", "上级/运维")]), true);
    let dst = workspace(&t, "dst");
    let target = t.path().join("loose");
    fs::create_dir_all(target.join("imgs")).unwrap();
    let old = [
        ("K8s.md", b"old text".as_slice()),
        ("manual.pdf", b"%PDF-1\0\xff"),
        ("imgs/a b.png", b"\x89PNG\0old"),
    ];
    for (name, bytes) in old {
        fs::write(target.join(name), bytes).unwrap();
    }
    let targets =
        json!([{"entryId":"entry-0","mode":"customPath","customPath":target,"mountAsRoot":false}]);
    let out = run(&dst, import(&dst, &path, targets, "overwrite", true));
    assert_eq!(out["overwrittenFiles"], 3);
    let backup = Path::new(out["backupDir"].as_str().unwrap());
    assert!(
        backup.starts_with(
            t.path()
                .canonicalize()
                .unwrap()
                .join("dst/backups/bundle-import")
        )
    );
    let manifest: Value =
        serde_json::from_slice(&fs::read(backup.join("manifest.json")).unwrap()).unwrap();
    let files = manifest["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    for (name, bytes) in old {
        let dest = target.join(name);
        let rec = files
            .iter()
            .find(|r| r["originalPath"] == json!(dest.canonicalize().unwrap()))
            .unwrap();
        assert_eq!(rec["sha256"], fileio::digest(bytes));
        assert_ne!(fs::read(&dest).unwrap(), bytes);
        fs::copy(backup.join(rec["backupPath"].as_str().unwrap()), &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), bytes);
    }
}

#[test]
fn late_config_failure_rolls_back_snapshots_files_assets_and_root() {
    let t = TempDir::new().unwrap();
    let (src, path, id, _) = fixture(&t);
    fs::write(t.path().join("src/notes/extra.md"), "must roll back").unwrap();
    pack(
        &src,
        &path,
        json!([item("folder", "上级/运维"), item("file", "extra.md")]),
        true,
    );
    let dst = workspace(&t, "dst");
    let root = t.path().join("dst");
    let dir = root.join("notes/运维");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("K8s.md"), "old document").unwrap();
    fs::write(dir.join("manual.pdf"), "old PDF").unwrap();
    let custom = t.path().join("new/root");
    let targets = json!([{"entryId":"entry-0","mode":"existingRoot","existingRootId":"default"},{"entryId":"entry-1","mode":"customPath","customPath":custom}]);
    let request = import(&dst, &path, targets, "overwrite", true);
    let original = fs::read(root.join("data/workspace.json")).unwrap();
    // Force the last publication to fail after the new files and asset index have landed.
    let sidecar = root.join("data/workspace.json.bak");
    fs::remove_file(&sidecar).unwrap();
    fs::create_dir(&sidecar).unwrap();
    let error = call(&dst, request.clone()).unwrap_err();
    assert!(error.error.contains("普通文件"), "{error:?}");
    assert!(!t.path().join("new").exists());
    assert_eq!(fs::read(dir.join("K8s.md")).unwrap(), b"old document");
    assert_eq!(fs::read(dir.join("manual.pdf")).unwrap(), b"old PDF");
    assert!(!dir.join("imgs").exists() && !dir.join("icon.png").exists());
    assert_eq!(
        fs::read(root.join("data/workspace.json")).unwrap(),
        original
    );
    assert_eq!(fs::read_dir(root.join("backups")).unwrap().count(), 0);
    assert!(!root.join("assets").exists());
    assert!(dst.asset(&id, false).is_err());
    assert_eq!(
        run(&dst, json!({"Tree":{}}))["roots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        run(&dst, json!({"Search":{"query":"must roll back"}}))["totalDocs"],
        0
    );
    fs::remove_dir(&sidecar).unwrap();
    let success = run(&dst, request);
    assert_eq!(success["importedAssets"], 1);
    assert_eq!(dst.asset(&id, false).unwrap().1, PNG);
    assert!(custom.join("extra.md").exists());
}

#[test]
fn second_asset_conflict_never_publishes_first_or_changes_index() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dst = workspace(&t, "dst");
    let store = AssetStore::new(t.path().join("src").canonicalize().unwrap());
    let mut images = [b"GIF89aONE", b"GIF89aTWO"].map(|raw| {
        let result = store
            .upload("img.gif", &STANDARD.encode(raw), None)
            .unwrap();
        (result["assetId"].as_str().unwrap().to_owned(), raw)
    });
    images.sort();
    let [(first, _), (second, raw)] = images;
    let path = t.path().join("two.zip");
    fs::write(
        t.path().join("src/notes/two.md"),
        format!("folio-asset://{first} folio-asset://{second}"),
    )
    .unwrap();
    pack(&src, &path, json!([item("file", "two.md")]), true);
    let store = AssetStore::new(t.path().join("dst").canonicalize().unwrap());
    let existing = store
        .upload("img.gif", &STANDARD.encode(raw), None)
        .unwrap();
    let dir = t.path().join("dst/assets");
    let file = dir.join(existing["relPath"].as_str().unwrap());
    fs::write(&file, b"GIF89aBAD").unwrap();
    let before = fs::read(dir.join("index.json")).unwrap();
    let custom = t.path().join("new");
    let targets = json!([{"entryId":"entry-0","mode":"customPath","customPath":custom}]);
    let err = call(&dst, import(&dst, &path, targets, "overwrite", true)).unwrap_err();
    assert!(err.error.contains("内容不匹配"));
    assert!(!custom.exists());
    assert!(!file.with_file_name(&first).exists());
    assert_eq!(fs::read(file).unwrap(), b"GIF89aBAD");
    assert_eq!(fs::read(dir.join("index.json")).unwrap(), before);
}

#[test]
fn hidden_home_mount_roundtrips_and_unsafe_mapping_can_be_redirected() {
    let t = TempDir::new().unwrap();
    let base = t.path().canonicalize().unwrap();
    let alice = base.join("Alice");
    let bob = base.join("Bob");
    let ext = alice.join(".local/share/Notes");
    fs::create_dir_all(&ext).unwrap();
    fs::write(ext.join("hidden.md"), "hidden parent").unwrap();
    let src = paths(&alice.join("folio"));
    let dst = paths(&bob.join("folio"));
    let mut cfg = WorkspaceConfig::load(&src).unwrap();
    let id = cfg.add(&src.base, &ext, None, false).unwrap().id;
    let req = serde_json::from_value(
        json!({"items":[{"rootId":id,"kind":"root"}],"outputPath":"~/.local/test.zip"}),
    )
    .unwrap();
    let out = export(&cfg, &src, &AssetStore::new(src.base.clone()), &alice, req).unwrap();
    let bundle = Bundle::open(
        serde_json::from_value(source(&out.output_path)).unwrap(),
        &bob,
    )
    .unwrap();
    assert_eq!(
        bundle.manifest.entries[0].root.portable_path.as_deref(),
        Some("~/.local/share/Notes")
    );
    let cfg = WorkspaceConfig::load(&dst).unwrap();
    let targets: Vec<BundleEntryTargetRequest> =
        serde_json::from_value(json!([{"entryId":"entry-0","mode":"original"}])).unwrap();
    let plan = bundle
        .plan(&cfg, &dst, &bob, ConflictPolicy::Skip, &targets)
        .unwrap();
    assert!(plan.plan.can_import);
    let target = bob.join(".local/share/Notes");
    assert_eq!(plan.plan.items[0].resolved_target_dir, target);
    let (_, done) = bundle
        .import(
            cfg,
            &dst,
            &AssetStore::new(dst.base.clone()),
            &SnapshotStore(dst.base.clone()),
            plan,
            true,
        )
        .unwrap();
    assert_eq!(done.mounted_roots[0].path, target);
    assert_eq!(
        fs::read(target.join("hidden.md")).unwrap(),
        b"hidden parent"
    );

    let bad = base.join("blocked.zip");
    rewrite(&out.output_path, &bad, None, |m| {
        m["entries"][0]["root"]["portablePath"] = json!("~/Example.app/Notes")
    });
    let service = FolioService::open(dst).unwrap();
    let inspect = run(&service, json!({"BundleInspect":{"source":source(&bad)}}));
    assert_eq!(inspect["defaultPlan"]["canImport"], false);
    assert!(
        inspect["defaultPlan"]["items"][0]["error"]
            .as_str()
            .unwrap()
            .contains("自定义目录")
    );
    let redirect =
        json!([{"entryId":"entry-0","mode":"customPath","customPath":base.join("redirect")}]);
    run(&service, import(&service, &bad, redirect, "skip", true));
    assert_eq!(
        fs::read(base.join("redirect/hidden.md")).unwrap(),
        b"hidden parent"
    );
}

#[test]
fn zip_budget_rejects_raw_duplicates_oversize_and_zip64_count() {
    let t = TempDir::new().unwrap();
    let path = t.path().join("test.zip");
    let check = || zip_budget::snapshot(fs::File::open(&path).unwrap()).unwrap_err();
    fs::File::create(&path)
        .unwrap()
        .set_len(MAX_ARCHIVE + 1)
        .unwrap();
    assert_eq!(check().status(), 413);
    let mut zip = ZipWriter::new(fs::File::create(&path).unwrap());
    for name in ["aa.txt", "bb.txt"] {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
    }
    zip.finish().unwrap();
    let mut data = fs::read(&path).unwrap();
    let idx = data.windows(6).rposition(|w| w == b"bb.txt").unwrap();
    data[idx..idx + 6].copy_from_slice(b"aa.txt");
    fs::write(&path, data).unwrap();
    assert!(check().error.contains("重复"));
    let mut data = vec![0; 56 + 20 + 22];
    data[0..4].copy_from_slice(b"PK\x06\x06");
    data[4] = 44;
    for off in [24, 32] {
        data[off..off + 8].copy_from_slice(&(MAX_FILES as u64 + 1).to_le_bytes());
    }
    data[56..60].copy_from_slice(b"PK\x06\x07");
    data[72] = 1;
    data[76..80].copy_from_slice(b"PK\x05\x06");
    data[84..88].fill(255);
    fs::write(&path, data).unwrap();
    assert_eq!(check().status(), 413);
}

#[test]
fn file_relative_assets_need_reference_supported_format_and_real_bytes() {
    let t = TempDir::new().unwrap();
    let (src, path, _, _) = fixture(&t);
    pack(
        &src,
        &path,
        json!([item("file", "上级/运维/K8s.md")]),
        false,
    );
    let dst = workspace(&t, "dst");
    let bad = t.path().join("bad.zip");
    for fake in [false, true] {
        transform_zip(&path, &bad, |name, bytes| {
            if fake && name.ends_with("icon.png") {
                bytes.fill(42);
            }
            if !fake && name.ends_with("K8s.md") {
                *bytes = String::from_utf8(bytes.clone())
                    .unwrap()
                    .replace("icon.png", "none.png")
                    .into_bytes();
            }
        });
        let err = call(&dst, json!({"BundleInspect":{"source":source(&bad)}})).unwrap_err();
        assert!(
            err.error.contains(if fake { "图片格式" } else { "未引用" }),
            "{err:?}"
        );
        assert!(!t.path().join("dst/notes/上级").exists());
    }
    let text =
        "![v](bad.svg) ![a](x.avif) ![b](b.jpg) ![icon][ok]\n[ok]: a.png\n[unused]: other.png";
    assert_eq!(
        export::images(text).map(|(_, p)| p).collect::<Vec<_>>(),
        ["b.jpg", "a.png"]
    );
}

#[test]
fn same_line_code_and_live_link_keep_distinct_offsets() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes");
    fs::write(
        dir.join("from.md"),
        "`[[to]]` 中文 [[to]] ``[[to]]`` [[to|别名]]",
    )
    .unwrap();
    fs::write(dir.join("to.md"), "new").unwrap();
    let path = t.path().join("same-line.zip");
    pack(
        &src,
        &path,
        json!([item("file", "from.md"), item("file", "to.md")]),
        true,
    );
    let dst = workspace(&t, "dst");
    let dir = t.path().join("dst/notes");
    fs::write(dir.join("to.md"), "old").unwrap();
    let targets =
        json!([{"entryId":"entry-0","mode":"original"},{"entryId":"entry-1","mode":"original"}]);
    run(&dst, import(&dst, &path, targets, "rename", false));
    assert_eq!(
        fs::read_to_string(dir.join("from.md")).unwrap(),
        "`[[to]]` 中文 [[to (imported)]] ``[[to]]`` [[to (imported)|别名]]"
    );
}

#[test]
fn rollback_restores_existing_index_and_trashed_asset() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let t = TempDir::new().unwrap();
    let (src, path, asset, _) = fixture(&t);
    pack(
        &src,
        &path,
        json!([item("file", "上级/运维/K8s.md")]),
        false,
    );
    let dst = workspace(&t, "dst");
    let root = t.path().join("dst");
    let store = AssetStore::new(root.canonicalize().unwrap());
    let image = store
        .upload("diagram.png", &STANDARD.encode(PNG), None)
        .unwrap();
    run(&dst, json!({"AssetsTrash":{"ids":[asset],"force":true}}));
    let index = root.join("assets/index.json");
    let before = fs::read(&index).unwrap();
    let sidecar = root.join("data/workspace.json.bak");
    fs::remove_file(&sidecar).unwrap();
    fs::create_dir(&sidecar).unwrap();
    let custom = t.path().join("external");
    let target = json!([{"entryId":"entry-0","mode":"customPath","customPath":custom}]);
    let request = import(&dst, &path, target, "overwrite", true);
    assert!(call(&dst, request).unwrap_err().error.contains("普通文件"));
    assert!(!custom.exists());
    assert_eq!(fs::read(&index).unwrap(), before);
    assert!(
        !root
            .join("assets")
            .join(image["relPath"].as_str().unwrap())
            .exists()
    );
    assert!(dst.asset(&asset, false).is_err());
    assert_eq!(dst.asset(&asset, true).unwrap().1, PNG);
}

#[test]
fn rename_respects_document_types_and_preserves_code_bytes() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dst = workspace(&t, "dst");
    let dir = t.path().join("src/notes/set");
    let dest = t.path().join("dst/notes/set");
    for p in [&dir, &dest] {
        fs::create_dir(p).unwrap();
        fs::write(p.join("1.md"), "note").unwrap();
        fs::write(p.join("plot.png"), PNG).unwrap();
    }
    let data = b"{\"matrix\":[[1]],\"example\":\"![alt](plot.png)\"}\r\n";
    fs::write(dir.join("data.json"), data).unwrap();
    let code = b"\xef\xbb\xbf[[1]] ![alt](plot.png)\r\n";
    let names = [
        "data.yaml",
        "init.sh",
        "file.toml",
        "query.sql",
        "doc.xml",
        "sample.csv",
        "data.log",
        "file.ini",
    ];
    for name in names {
        fs::write(dir.join(name), code).unwrap();
    }
    for name in ["text.txt", "readme.md", "readme.mdx", "readme.markdown"] {
        fs::write(dir.join(name), "[[1]] ![alt](plot.png)\r\n").unwrap();
    }
    let path = t.path().join("types.zip");
    pack(&src, &path, json!([item("folder", "set")]), false);
    let result = run(&dst, import(&dst, &path, json!([]), "rename", true));
    assert_eq!(result["renamedFiles"], 2);
    let raw = fs::read(dest.join("data.json")).unwrap();
    assert_eq!(raw, data);
    assert_eq!(
        serde_json::from_slice::<Value>(&raw).unwrap()["matrix"],
        json!([[1]])
    );
    for name in names {
        assert_eq!(fs::read(dest.join(name)).unwrap(), code, "{name}");
    }
    for name in ["text.txt", "readme.md", "readme.mdx", "readme.markdown"] {
        let text = fs::read_to_string(dest.join(name)).unwrap();
        let prefix = if name == "text.txt" {
            "[[1]] "
        } else {
            "[[1 (imported)]] "
        };
        assert!(
            text.starts_with(prefix) && text.ends_with("\r\n"),
            "{text:?}"
        );
        assert_eq!(
            export::images(&text).next().unwrap().1,
            "plot (imported).png"
        );
    }
}

#[test]
fn visible_image_ranges_match_original_utf8_bytes() {
    let text = concat!(
        "\u{feff}---\r\nexample: '![private](private.png)'\r\n---\r\n",
        "```md\r\n![demo](hidden.png)\r\n```\r\n",
        "`![示例](example.png)` ![正文](图%20片.png?size=2)\r\n"
    );
    let refs = export::images(text).collect::<Vec<_>>();
    assert_eq!(refs.len(), 1);
    assert_eq!(&text[refs[0].0.clone()], "图%20片.png");
    assert_eq!(refs[0].1, "图 片.png");
}

#[test]
fn only_visible_image_references_survive_export_and_archive_validation() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes");
    let text = "![示意图](public.png)\n\n[示意图]: private.png\n```md\n![demo](secret.png)\n```\n~~~\n<img src='hidden.png'>\n~~~\n`![demo](inline.png)` ![alt][named] ![short][] ![bare]\n[named]: n.png\n[short]: s.png\n[bare]: b.png\n";
    let filename = dir.join("note.md");
    fs::write(&filename, text).unwrap();
    let hidden = ["private.png", "secret.png", "hidden.png", "inline.png"];
    for name in hidden
        .into_iter()
        .chain(["public.png", "n.png", "s.png", "b.png"])
    {
        fs::write(dir.join(name), PNG).unwrap();
    }
    let path = t.path().join("visible.zip");
    let what = json!([item("file", "note.md")]);
    pack(&src, &path, what.clone(), true);
    let zip = ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
    let names = zip.file_names().collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        names,
        [
            "manifest.json",
            "items/0/note.md",
            "items/0/public.png",
            "items/0/n.png",
            "items/0/s.png",
            "items/0/b.png"
        ]
        .into_iter()
        .collect()
    );
    let dst = workspace(&t, "dst");
    let bad = t.path().join("bad.zip");
    for name in hidden {
        // Include a legitimate reference, then remove it without changing the declared size.
        let extra = format!("![also]({name})");
        fs::write(&filename, format!("{text}{extra}")).unwrap();
        let valid = t.path().join("extra.zip");
        pack(&src, &valid, what.clone(), true);
        transform_zip(&valid, &bad, |key, bytes| {
            if key.ends_with("/note.md") {
                bytes[text.len()..].fill(b' ');
            }
        });
        let e = call(&dst, json!({"BundleInspect":{"source":source(&bad)}})).unwrap_err();
        assert!(e.error.contains("未引用"), "{name}: {e:?}");
    }
    fs::write(
        dir.join("example.json"),
        r#"{"text":"![demo](private.png)"}"#,
    )
    .unwrap();
    let data = pack(
        &src,
        &t.path().join("data.zip"),
        json!([item("file", "example.json")]),
        true,
    );
    assert_eq!(data["fileCount"], 1);
}

#[test]
fn overwrite_digest_rejects_same_size_external_edits_to_docs_and_attachments() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dst = workspace(&t, "dst");
    let dir = t.path().join("src/notes/set");
    let dest = t.path().join("dst/notes/set");
    fs::create_dir(&dir).unwrap();
    fs::create_dir(&dest).unwrap();
    for name in ["doc.md", "file.pdf"] {
        fs::write(dir.join(name), b"incoming").unwrap();
        fs::write(dest.join(name), b"original").unwrap();
    }
    fs::write(dir.join("first.md"), "first").unwrap();
    let path = t.path().join("overwrite.zip");
    pack(&src, &path, json!([item("folder", "set")]), true);
    let request = || import(&dst, &path, json!([]), "overwrite", true);
    for name in ["doc.md", "file.pdf"] {
        let confirmed = request();
        fs::write(dest.join(name), b"external").unwrap();
        assert_ne!(
            confirmed["BundleImport"]["planDigest"],
            request()["BundleImport"]["planDigest"]
        );
        let e = call(&dst, confirmed).unwrap_err();
        assert_eq!(e.status(), 409);
        assert!(e.error.contains("计划已变化"));
        assert_eq!(fs::read(dest.join(name)).unwrap(), b"external");
        assert!(!dest.join("first.md").exists());
        assert_eq!(
            fs::read_dir(t.path().join("dst/backups")).unwrap().count(),
            0
        );
    }
}

#[test]
fn portable_markdown_preserves_source_except_visible_image_destinations() {
    let t = TempDir::new().unwrap();
    let (src, _, asset, disk) = fixture(&t);
    let dir = t.path().join("src/notes/上级/运维");
    for folder in ["a", "b"] {
        fs::create_dir(dir.join(folder)).unwrap();
        fs::write(
            dir.join(folder).join("x.png"),
            [PNG, folder.as_bytes()].concat(),
        )
        .unwrap();
    }
    let examples = format!(
        "`![demo](icon.png)` ``<img src='icon.png'>``\r\n```md\r\n![](folio-asset://{asset})\r\n```\r\n~~~\n<img src='icon.png'>\n~~~\n[unused]: icon.png\n![](https://e.org/logo.png) ![](http://e.org/logo.png) ![](data:image/png;base64,AA==)"
    );
    let draft = format!(
        "# 草稿\r\n![图](<folio-asset://{asset}> \"标题\") ![again](folio-asset://{asset})\n![a](./a/x.png) ![dup](a/./x.png#part) ![b][REF]\n[ref]: b/x.png 'title'\n<img alt='图' src='./imgs/a%20b.png'>\n![](<imgs/a b.png>)\n{examples}"
    );
    let id = "default:上级/运维/K8s.md";
    let export = src.export_markdown(id, Some(draft)).unwrap();
    assert_eq!((export.asset_count, export.warning_count), (4, 0));
    assert_eq!(export.file_name, "K8s.zip");
    let mut zip = ZipArchive::new(export.file).unwrap();
    assert_eq!(zip.len(), 5);
    let mut text = String::new();
    zip.by_name("K8s.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(
        text,
        format!(
            "# 草稿\r\n![图](<./assets/diagram.png> \"标题\") ![again](./assets/diagram.png)\n![a](./assets/x.png) ![dup](./assets/x.png#part) ![b][REF]\n[ref]: ./assets/x-2.png 'title'\n<img alt='图' src='./assets/a_b.png'>\n![](<./assets/a_b.png>)\n{examples}"
        )
    );
    for (name, suffix) in [
        ("diagram.png", ""),
        ("a_b.png", ""),
        ("x.png", "a"),
        ("x-2.png", "b"),
    ] {
        let mut bytes = vec![];
        zip.by_name(&format!("assets/{name}"))
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, [PNG, suffix.as_bytes()].concat());
    }
    assert_eq!(fs::read_to_string(dir.join("K8s.md")).unwrap(), disk);
}

#[test]
fn portable_markdown_reads_disk_but_never_packages_invalid_or_escaping_files() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes/nested");
    fs::create_dir(&dir).unwrap();
    fs::write(t.path().join("src/secret.png"), PNG).unwrap();
    fs::write(dir.join("fake.png"), b"not a png").unwrap();
    fs::write(dir.join("other.txt"), PNG).unwrap();
    fs::write(dir.join("large.png"), PNG).unwrap();
    fs::File::options()
        .write(true)
        .open(dir.join("large.png"))
        .unwrap()
        .set_len(crate::storage::IMAGE_LIMIT as u64 + 1)
        .unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(t.path().join("src"), dir.join("link")).unwrap();
    let source = "\u{feff}# Test\r\n![](../../secret.png) ![](%2e%2e/%2e%2e/secret.png) ![](missing.png) ![](fake.png) ![](large.png) ![](link/secret.png) ![](other.txt) ![](folio-asset://invalid) ![](folio-asset://0123456789abcdef.png)";
    fs::write(dir.join("Test.md"), source).unwrap();
    let export = src.export_markdown("default:nested/Test.md", None).unwrap();
    assert_eq!((export.asset_count, export.warning_count), (0, 9));
    let mut zip = ZipArchive::new(export.file).unwrap();
    assert_eq!(zip.len(), 1);
    let mut text = String::new();
    zip.by_name("Test.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, source);
}

#[test]
fn portable_markdown_skips_nested_fences_and_multiline_code_in_text_notes() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes");
    fs::create_dir(dir.join("chapter")).unwrap();
    fs::write(dir.join("real.png"), PNG).unwrap();
    fs::write(dir.join("chapter/private.png"), PNG).unwrap();
    let examples = concat!(
        "```md\n> ```\n![](private.png)\n```\n\n",
        "> ```md\n> ![](private.png)\n> ```\n\n",
        "- ~~~\n  <img src='private.png'>\n  ~~~\n\n",
        "Code `line\n![](private.png)\nend`\n\n",
    );
    fs::write(
        dir.join("chapter/Note.txt"),
        format!("{examples}![real](../real.png)"),
    )
    .unwrap();
    let export = src
        .export_markdown("default:chapter/Note.txt", None)
        .unwrap();
    assert_eq!((export.asset_count, export.warning_count), (1, 0));
    let mut zip = ZipArchive::new(export.file).unwrap();
    let mut text = String::new();
    zip.by_name("Note.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, format!("{examples}![real](./assets/real.png)"));
    assert!(zip.by_name("assets/private.png").is_err());
}

#[test]
fn portable_markdown_keeps_hidden_images_verbatim() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes");
    fs::write(dir.join("private.png"), PNG).unwrap();
    let examples = concat!(
        "\u{feff}    ![示例](private.png)\r\n\t<img src='private.png'>\r\n\n",
        "正文 <!-- ![](private.png) --> 末尾\n",
        "<!--\n```\n<img src='private.png'>\n-->\n",
        "\\![转义](private.png) \\\\\\![odd][ref]\n[ref]: private.png\n\n",
        "- > 1. > ~~~\n  >    > ![](private.png)\n  >    > ~~~\n",
        "行内 ``a```\n![](private.png)\nb``\n\n",
        "    ![](private.png)\n",
        "未闭合的行内标记 ```\n```md\n![](private.png)\n```\n",
        "未闭合的行内标记 ```\n- > ```md\n  > ![](private.png)\n  > ```\n",
    );
    fs::write(dir.join("Note.md"), examples).unwrap();
    let export = src.export_markdown("default:Note.md", None).unwrap();
    assert_eq!((export.asset_count, export.warning_count), (0, 0));
    let mut zip = ZipArchive::new(export.file).unwrap();
    assert_eq!(zip.len(), 1);
    let mut text = String::new();
    zip.by_name("Note.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, examples);

    fs::write(dir.join("real.png"), PNG).unwrap();
    let visible = "```inline``` ![](real.png)\n<!-- ``` --> ![](real.png)\n- 父项\n    ![](real.png)\n\n    ![](real.png)\n\\\\![](real.png)";
    let export = src
        .export_markdown("default:Note.md", Some(visible.into()))
        .unwrap();
    assert_eq!((export.asset_count, export.warning_count), (1, 0));
    let mut zip = ZipArchive::new(export.file).unwrap();
    text.clear();
    zip.by_name("Note.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, visible.replace("real.png", "./assets/real.png"));
}

#[test]
fn portable_markdown_warns_once_per_missing_asset() {
    let t = TempDir::new().unwrap();
    let paths = paths(&t.path().join("src"));
    let cfg = WorkspaceConfig::load(&paths).unwrap();
    let assets = AssetStore::new(paths.base.clone());
    let images = "![](folio-asset://0123456789abcdef.png)\n".repeat(100);
    fs::write(t.path().join("src/notes/Test.md"), &images).unwrap();
    let source = snapshot(&cfg, "default:Test.md", None).unwrap();
    let export = export_markdown(source, &assets).unwrap();
    assert_eq!(assets.scans.load(std::sync::atomic::Ordering::Relaxed), 1);
    assert_eq!((export.asset_count, export.warning_count), (0, 1));
    let mut zip = ZipArchive::new(export.file).unwrap();
    let mut text = String::new();
    zip.by_name("Test.md")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, images);
}

#[cfg(unix)]
#[test]
fn portable_directory_pins_root_and_rejects_unsafe_components() {
    use std::os::unix::{fs::symlink, net::UnixListener};
    let t = TempDir::new().unwrap();
    let base = t.path().canonicalize().unwrap();
    let root = base.join("root");
    fs::create_dir_all(root.join("a/b")).unwrap();
    fs::write(root.join("a/b/image.png"), PNG).unwrap();
    fs::write(base.join("outside.png"), b"outside").unwrap();
    symlink(&base, root.join("a/link")).unwrap();
    symlink(base.join("outside.png"), root.join("a/leaf.png")).unwrap();
    let _socket = UnixListener::bind(root.join("a/socket.png")).unwrap();
    let dir = fileio::Directory::open(&root).unwrap();
    for rel in [
        "a/link/outside.png",
        "a/leaf.png",
        "../outside.png",
        "a/../../outside.png",
        "a/b",
        "a/socket.png",
    ] {
        assert!(dir.regular(Path::new(rel)).is_err(), "{rel}");
    }
    assert!(dir.regular(&base.join("outside.png")).is_err());
    let read = || fileio::read_file(dir.regular(Path::new("a/b/image.png")).unwrap(), 128).unwrap();
    assert_eq!(read(), PNG);
    fs::rename(&root, base.join("old")).unwrap();
    fs::create_dir_all(root.join("a/b")).unwrap();
    fs::write(root.join("a/b/image.png"), b"substitution").unwrap();
    assert_eq!(read(), PNG);
}

#[test]
fn commonmark_block_boundaries_preserve_private_images_verbatim() {
    let t = TempDir::new().unwrap();
    let src = workspace(&t, "src");
    let dir = t.path().join("src/notes");
    fs::write(dir.join("private.png"), PNG).unwrap();
    fs::write(dir.join("Note.md"), "").unwrap();
    for source in [
        "***\n    ![](private.png)",
        "   * \t* *\n\t![](private.png)",
        "- - -\n    ![](private.png)",
        "_\t_ _\n    ![](private.png)",
        "Title\n===\n    ![](private.png)",
        "Title\n   -- \t\n\t![](private.png)",
        "> ~~~\n> ~~~\u{00a0}\n> ![](private.png)\n> - [ ] fake\n> ~~~",
        "```\n\u{00a0}```\n![](private.png)\n```",
    ] {
        let export = src
            .export_markdown("default:Note.md", Some(source.into()))
            .unwrap();
        assert_eq!(
            (export.asset_count, export.warning_count),
            (0, 0),
            "{source:?}"
        );
        let mut zip = ZipArchive::new(export.file).unwrap();
        assert_eq!(zip.len(), 1);
        let mut text = String::new();
        zip.by_name("Note.md")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert_eq!(text, source);
    }
}
