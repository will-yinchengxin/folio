use super::*;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeSet,
    fs,
};

#[test]
fn builtins_match_the_native_registry_once_and_in_ui_order() {
    let ids: Vec<_> = GROUPS.iter().map(|g| g.id).collect();
    assert_eq!(
        ids,
        [
            "md", "txt", "log", "json", "yaml", "toml", "xml", "csv", "sql", "ini", "shell"
        ]
    );
    let recommended: Vec<_> = GROUPS
        .iter()
        .filter(|g| g.recommended)
        .map(|g| g.id)
        .collect();
    assert_eq!(recommended, ["md", "txt", "log"]);
    let builtins: Vec<_> = GROUPS
        .iter()
        .flat_map(|g| g.extensions.iter().copied())
        .collect();
    assert_eq!(builtins.len(), 18);
    let registry: BTreeSet<_> = folio_core::registry::TYPES
        .iter()
        .flat_map(|doc| doc.extensions.iter().map(|ext| ext.trim_start_matches('.')))
        .collect();
    assert_eq!(registry.len(), 18);
    assert_eq!(registry, builtins.into_iter().collect());
}

#[test]
fn extensions_are_ascii_and_bounded() {
    for (input, ext) in [
        ("  .YML  ", "yml"),
        ("...3D_1-A", "3d_1-a"),
        ("abcdefghijklmnop", "abcdefghijklmnop"),
    ] {
        assert_eq!(normalize(input).unwrap(), ext);
    }
    for bad in [
        "",
        " . ",
        "-",
        "_a",
        "*",
        "a.b",
        "a+b",
        "a/b",
        "a b",
        "配置",
        "abcdefghijklmnopq",
        "x\0",
    ] {
        assert!(normalize(bad).unwrap_err().contains("扩展名"));
    }
}

#[test]
fn unpackaged_runtime_rejects_both_writes_before_calling_the_system() {
    let runtime = System::runtime().unwrap();
    assert!(!runtime.is_app_bundle && !runtime.can_manage_defaults);
    assert!(runtime.app_bundle_path.is_none());
    let reason = runtime.unsupported_reason.clone().unwrap();
    assert!(reason.contains("默认应用"));
    let mut a = Associations {
        runtime,
        system: &System,
        prefs: DesktopPrefs::default(),
        path: Path::new("unused"),
        opens: &OpenFilesState::default(),
    };
    for restore in [true, false] {
        assert_eq!(
            a.mutate(vec!["txt".into()], restore).err(),
            Some(reason.clone())
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn real_workspace_reads_types_and_applications_without_an_app_bundle() {
    let runtime = System::runtime().unwrap();
    let mut handlers = 0;
    for ext in ["txt", "json", "log", "sql", "yaml"] {
        let lookup = System.query(ext).unwrap();
        if runtime.supported {
            let uti = lookup.uti.unwrap();
            assert!(!uti.is_empty());
            if ext == "txt" {
                assert_eq!(uti, "public.plain-text");
            }
            if let Some(app) = lookup.current {
                assert!(!app.app_name.is_empty() && Path::new(&app.app_path).is_dir());
                assert_eq!(app.uti.as_deref(), Some(uti.as_str()));
                println!("{ext} -> {uti} -> {}", app.app_name);
                handlers += 1;
            }
        } else {
            assert!(lookup.uti.is_none() && lookup.current.is_none());
        }
    }
    if runtime.supported {
        assert!(handlers > 0, "Launch Services 未返回任何应用");
    }
}

struct FakeWorkspace {
    original: String,
    defaults: RefCell<HashMap<String, String>>,
    writes: Cell<usize>,
    fail_readback: Cell<bool>,
}

impl Workspace for FakeWorkspace {
    fn query(&self, ext: &str) -> Result<Lookup, String> {
        if self.fail_readback.get() && self.writes.get() > 0 && matches!(ext, "txt" | "rs") {
            return Err("模拟查询失败".into());
        }
        let uti = if ext == "markdown" { "md" } else { ext };
        let current = self
            .defaults
            .borrow()
            .get(uti)
            .unwrap_or(&self.original)
            .clone();
        Ok(Lookup {
            uti: Some(uti.into()),
            current: Some(AppHandlerInfo {
                app_name: "Editor".into(),
                bundle_id: None,
                app_path: current,
                uti: Some(uti.into()),
                is_folio: false,
            }),
        })
    }

    fn set(&self, uti: &str, path: &str, _: Option<&str>) -> Result<(), String> {
        self.writes.set(self.writes.get() + 1);
        match uti {
            "json" => return Err("系统拒绝".into()),
            "log" => return Ok(()), // A successful callback without an actual change.
            _ => self.defaults.borrow_mut().insert(uti.into(), path.into()),
        };
        Ok(())
    }
}

fn with_fake(test: impl FnOnce(&mut Associations<'_>, &FakeWorkspace)) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let original = root.join("Editor.app");
    fs::create_dir(&original).unwrap();
    let system = FakeWorkspace {
        original: original.to_string_lossy().into_owned(),
        defaults: RefCell::default(),
        writes: Cell::new(0),
        fail_readback: Cell::new(false),
    };
    let mut a = Associations {
        runtime: DefaultAppRuntimeStatus {
            platform: "macos",
            supported: true,
            is_app_bundle: true,
            can_manage_defaults: true,
            app_bundle_path: Some("/Applications/Folio.app".into()),
            app_bundle_id: Some("app.folio.workbench".into()),
            unsupported_reason: None,
        },
        system: &system,
        prefs: DesktopPrefs::default(),
        path: &root.join("desktop-prefs.json"),
        opens: &OpenFilesState::default(),
    };
    test(&mut a, &system)
}

#[test]
fn snapshots_precede_deduplicated_writes_and_survive_repeating_and_restoring() {
    with_fake(|a, system| {
        let md = || vec![".MD".into(), "markdown".into(), "md".into()];
        let first = a.mutate(md(), false).unwrap();
        assert!(first.ok);
        assert_eq!(first.updated, ["md", "markdown"]);
        assert_eq!(system.writes.get(), 1);
        let item = &first.state.items[0];
        assert!(!item.is_folio && item.is_partial_folio);
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json["state"]["items"][0]["categoryLabel"], "文档与笔记");
        assert_eq!(
            json["state"]["items"][0]["previousHandler"]["existsOnDisk"],
            true
        );
        assert_eq!(
            json["state"]["items"][0]["details"][1]["previous"]["appPath"],
            system.original
        );
        let saved = fs::read(a.path).unwrap();
        assert!(a.mutate(md(), false).unwrap().ok);
        assert_eq!(fs::read(a.path).unwrap(), saved);
        a.prefs = DesktopPrefs::load(a.path).unwrap();
        assert_eq!(a.prefs.previous_handlers.len(), 2);
        let restored = a.mutate(md(), true).unwrap();
        assert!(restored.ok);
        assert_eq!(system.writes.get(), 3);
        assert_eq!(restored.updated, ["md", "markdown"]);
        assert!(!restored.state.items[0].is_partial_folio);
        assert_eq!(
            restored.state.items[0]
                .primary_handler
                .as_ref()
                .unwrap()
                .app_path,
            system.original
        );
        fs::remove_dir(&system.original).unwrap();
        let missing = a.mutate(md(), true).unwrap();
        assert!(!missing.ok && missing.updated.is_empty());
        assert_eq!(missing.failed.len(), 2);
        assert!(missing.failed[0].error.contains("卸载"));
        assert!(
            !missing.state.items[0]
                .previous_handler
                .as_ref()
                .unwrap()
                .exists_on_disk
        );
        assert_eq!(system.writes.get(), 3);
    });
}

#[test]
fn partial_failure_is_reported_from_the_callback_and_final_readback() {
    with_fake(|a, _| {
        let result = a
            .mutate(
                vec!["log".into(), "json".into(), "txt".into(), "rs".into()],
                false,
            )
            .unwrap();
        assert!(!result.ok);
        assert_eq!(result.updated, ["txt", "rs"]);
        assert_eq!(result.failed.len(), 2);
        assert!(result.failed[0].error.contains("回读"));
        assert!(result.failed[1].error.contains("拒绝"));
        assert!(!result.state.items[2].is_folio);
        assert!(result.state.items[1].is_folio);
    });
}

#[test]
fn invalid_batch_or_failed_snapshot_never_changes_the_system() {
    with_fake(|a, system| {
        assert!(a.mutate(vec!["md".into(), "*".into()], false).is_err());
        fs::create_dir(a.path).unwrap();
        assert!(
            a.mutate(vec!["md".into()], false)
                .err()
                .unwrap()
                .contains("保存")
        );
        assert_eq!(system.writes.get(), 0);
    });
}

#[test]
fn cold_open_defers_onboarding_and_custom_queries_only_remember_on_request() {
    with_fake(|a, _| {
        assert!(a.state().unwrap().should_show_onboarding);
        a.opens.receive(vec!["a.md".into()]);
        let state = a.state().unwrap();
        assert!(!state.should_show_onboarding && !state.onboarding_completed);
        a.custom("rs".into(), false).unwrap();
        a.custom("md".into(), true).unwrap();
        assert!(!a.path.exists());
        a.custom("rs".into(), true).unwrap();
        a.custom("rs".into(), true).unwrap();
        assert_eq!(
            DesktopPrefs::load(a.path).unwrap().custom_extensions,
            ["rs"]
        );
        assert_eq!(a.state().unwrap().custom_items.len(), 1);
    });
}

#[cfg(target_os = "macos")]
#[test]
fn plist_declares_only_native_types_as_alternate_editors() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    assert!(config["bundle"]["fileAssociations"].is_null());
    assert_eq!(config["identifier"], "app.folio.workbench");
    let output = std::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("Info.plist"))
        .output()
        .unwrap();
    assert!(output.status.success());
    let plist: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut types = HashMap::new();
    let mut extensions = BTreeSet::new();
    for doc in plist["CFBundleDocumentTypes"].as_array().unwrap() {
        assert_eq!(doc["CFBundleTypeRole"], "Editor");
        assert_eq!(doc["LSHandlerRank"], "Alternate");
        for ext in doc["CFBundleTypeExtensions"].as_array().unwrap() {
            assert!(extensions.insert(ext.as_str().unwrap()));
        }
        for uti in doc["LSItemContentTypes"].as_array().unwrap() {
            let uti = uti.as_str().unwrap();
            assert!(!matches!(uti, "public.data" | "public.item"));
            assert!(types.insert(uti, &doc["CFBundleTypeExtensions"]).is_none());
        }
    }
    assert_eq!(
        extensions,
        GROUPS
            .iter()
            .flat_map(|g| g.extensions.iter().copied())
            .collect()
    );
    let mut imported = BTreeSet::new();
    for decl in plist["UTImportedTypeDeclarations"].as_array().unwrap() {
        let uti = decl["UTTypeIdentifier"].as_str().unwrap();
        assert!(imported.insert(uti));
        assert!(matches!(
            decl["UTTypeConformsTo"][0].as_str(),
            Some("public.plain-text" | "public.source-code")
        ));
        assert_eq!(
            types[uti],
            &decl["UTTypeTagSpecification"]["public.filename-extension"]
        );
    }
}

#[test]
fn readback_errors_do_not_discard_other_results() {
    with_fake(|a, system| {
        system.fail_readback.set(true);
        let result = a
            .mutate(vec!["txt".into(), "rs".into(), "md".into()], false)
            .unwrap();
        assert!(!result.ok);
        assert_eq!(result.updated, ["md"]);
        assert_eq!(result.failed.len(), 2);
        for ext in ["txt", "rs"] {
            assert!(
                result
                    .failed
                    .iter()
                    .any(|f| f.ext == ext && f.error.contains("查询失败"))
            );
        }
        assert!(result.state.items[0].is_partial_folio);
    });
}

#[test]
fn restore_rechecks_handler_immediately_before_writing() {
    with_fake(|a, system| {
        assert!(a.mutate(vec!["txt".into()], false).unwrap().ok);
        let stale = a.status("txt").unwrap();
        system
            .defaults
            .borrow_mut()
            .insert("txt".into(), "Other.app".into());
        let outcome = a.apply(&[stale], true);
        assert!(outcome[0].as_ref().unwrap_err().contains("刷新"));
        let result = a.mutate(vec!["txt".into()], true).unwrap();
        assert!(!result.ok && result.updated.is_empty());
        assert!(result.failed[0].error.contains("刷新"));
        assert_eq!(system.writes.get(), 1);
        assert_eq!(system.defaults.borrow()["txt"], "Other.app");
    });
}
