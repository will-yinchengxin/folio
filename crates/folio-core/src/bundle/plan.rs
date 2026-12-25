use super::*;
use crate::workspace::Root;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn containing<'a>(cfg: &'a WorkspaceConfig, path: &Path) -> Option<&'a Root> {
    cfg.roots
        .iter()
        .filter(|r| path.starts_with(&r.path))
        .max_by_key(|r| r.path.components().count())
}

pub(super) fn check_access(
    cfg: &WorkspaceConfig,
    paths: &WorkspacePaths,
    path: &Path,
) -> Result<()> {
    security::safe_root(path)?;
    if path.ancestors().any(Path::is_symlink) {
        return Err(Error::invalid("路径含符号链接"));
    }
    if (cfg.separate_notes && path.starts_with(&paths.base) && !path.starts_with(&paths.notes))
        || [&paths.data, &paths.assets, &paths.backups]
            .iter()
            .any(|p| path.starts_with(p))
    {
        return Err(Error::forbidden("禁止写入工作区内部目录"));
    }
    if let Some(root) = containing(cfg, path) {
        cfg.root(&root.id, true)?;
        let rel = path
            .strip_prefix(&root.path)
            .map_err(|_| Error::invalid("目标超出挂载目录"))?;
        for (i, part) in rel.iter().enumerate() {
            if !part
                .to_str()
                .is_some_and(|s| security::allowed(s, i == 0 && root.repository))
            {
                return Err(Error::forbidden("目标包含保留名称"));
            }
        }
    }
    Ok(())
}

fn writable(path: &Path) -> Result<()> {
    let mut allowed = !path.metadata()?.permissions().readonly();
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let name =
            CString::new(path.as_os_str().as_bytes()).map_err(|_| Error::invalid("路径无效"))?;
        let mode = if path.is_dir() {
            libc::W_OK | libc::X_OK
        } else {
            libc::W_OK
        };
        // SAFETY: name is a live NUL-terminated path for the duration of access.
        allowed &= unsafe { libc::access(name.as_ptr(), mode) } == 0;
    }
    if !allowed {
        return Err(Error::forbidden(format!("路径不可写：{}", path.display())));
    }
    Ok(())
}

fn mount_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

impl BundleImportItemPlan {
    fn new(entry: &BundleEntry, mode: BundleTargetMode) -> Self {
        let root = &entry.root;
        Self {
            entry_id: entry.entry_id.clone(),
            kind: entry.kind,
            source_name: if entry.kind == BundleKind::Root {
                root.name.clone()
            } else {
                mount_name(Path::new(&entry.rel_path))
            },
            source_root_name: root.name.clone(),
            source_builtin: root.builtin,
            source_portable_path: root.portable_path.clone(),
            source_original_path: root.original_path.clone(),
            source_rel_path: entry.rel_path.clone(),
            mode,
            resolved_target_dir: PathBuf::new(),
            resolved_mount_dir: PathBuf::new(),
            resolved_root_name: root.name.clone(),
            already_mounted_root_id: None,
            will_mount_new_root: false,
            target_exists: false,
            needs_create_dir: false,
            home_mapped: false,
            stats: BundleStats::count(&entry.files),
            conflict_count: 0,
            conflict_samples: vec![],
            error: None,
        }
    }

    fn resolve(
        &mut self,
        target: &BundleEntryTargetRequest,
        cfg: &WorkspaceConfig,
        home: &Path,
    ) -> Result<()> {
        let mut mount = true;
        let (base, dir) = match self.mode {
            BundleTargetMode::Original => {
                let base = if self.source_builtin {
                    cfg.root("default", true)?.path.clone()
                } else if let Some(portable) = &self.source_portable_path {
                    self.home_mapped = true;
                    expand(portable, home)?
                } else {
                    let original = self
                        .source_original_path
                        .as_deref()
                        .and_then(Path::to_str)
                        .filter(|s| Path::new(s).is_absolute())
                        .ok_or_else(|| Error::invalid("缺少原始绝对路径，请选择导入位置"))?;
                    let dir = expand(original, home)?;
                    if let Ok(under_home) = dir.strip_prefix(home)
                        && !under_home.as_os_str().is_empty()
                    {
                        external_tail(&posix(under_home)?)?;
                    }
                    dir
                };
                let rel = Path::new(&self.source_rel_path);
                let suffix = if self.kind == BundleKind::File {
                    rel.parent()
                        .ok_or_else(|| Error::invalid("缺少文件父目录"))?
                } else {
                    rel
                };
                let dir = base.join(suffix);
                (base, dir)
            }
            BundleTargetMode::ExistingRoot => {
                let root = cfg.root(target.existing_root_id.as_deref().unwrap_or(""), true)?;
                let mut dir = root.path.clone();
                if let Some(sub) = target.sub_path.as_deref().filter(|s| !s.is_empty()) {
                    relative(sub)?;
                    dir.push(sub);
                }
                if self.kind == BundleKind::Folder {
                    dir.push(&self.source_name);
                }
                (root.path.clone(), dir)
            }
            BundleTargetMode::CustomPath => {
                let dir = expand(target.custom_path.as_deref().unwrap_or(""), home)?;
                mount = target.mount_as_root.unwrap_or(true);
                self.resolved_root_name = target
                    .root_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        if self.kind == BundleKind::File {
                            mount_name(&dir)
                        } else {
                            self.source_name.clone()
                        }
                    });
                (dir.clone(), dir)
            }
        };
        self.resolved_target_dir = expand(&posix(&dir)?, home)?;
        self.resolved_mount_dir = base;
        self.target_exists = self.resolved_target_dir.is_dir();
        self.needs_create_dir = !self.target_exists;
        if let Some(root) = containing(cfg, &self.resolved_mount_dir) {
            self.already_mounted_root_id = Some(root.id.clone());
            self.resolved_root_name.clone_from(&root.name);
        } else if mount {
            if cfg
                .roots
                .iter()
                .any(|r| (r.builtin || r.read_only) && r.path.starts_with(&self.resolved_mount_dir))
            {
                return Err(Error::forbidden("挂载目录权限重叠"));
            }
            self.will_mount_new_root = true;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) enum Action {
    Create,
    Skip,
    Overwrite,
    Rename,
}
#[derive(Serialize)]
pub(super) struct Destination {
    pub path: PathBuf,
    pub action: Action,
    pub original_sha256: Option<String>,
}

#[derive(Default)]
struct Layout {
    directories: BTreeSet<PathBuf>,
    missing: BTreeSet<PathBuf>,
    reserved: BTreeSet<PathBuf>,
    files: BTreeMap<String, Destination>,
}

impl Layout {
    fn require_dir(&mut self, dir: &Path, ctx: &Context) -> Result<()> {
        for p in dir.ancestors() {
            if !self.directories.insert(p.into()) {
                break;
            }
            if p.is_symlink() || self.reserved.contains(p) {
                return Err(Error::invalid(format!(
                    "目录路径冲突或含符号链接：{}",
                    p.display()
                )));
            }
            if p.try_exists()? {
                if !security::online(p) {
                    return Err(Error::invalid(format!("目标不是可用目录：{}", p.display())));
                }
                writable(p)?;
                break;
            }
            check_access(ctx.cfg, ctx.paths, p)?;
            self.missing.insert(p.into());
        }
        Ok(())
    }
    fn rename(&self, path: &Path) -> Result<PathBuf> {
        let stem = path
            .file_stem()
            .ok_or_else(|| Error::invalid("缺少文件名"))?
            .to_string_lossy();
        let ext = path
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        for i in 1..=MAX_FILES {
            let n = if i == 1 {
                String::new()
            } else {
                format!(" {i}")
            };
            let candidate = path.with_file_name(format!("{stem} (imported{n}){ext}"));
            if !candidate.try_exists()?
                && !candidate.is_symlink()
                && !self.reserved.contains(&candidate)
                && !self.directories.contains(&candidate)
            {
                return Ok(candidate);
            }
        }
        Err(Error::conflict("无法生成不冲突的文件名"))
    }

    fn place(
        &mut self,
        entry: &BundleEntry,
        item: &mut BundleImportItemPlan,
        ctx: &Context,
    ) -> Result<()> {
        check_access(ctx.cfg, ctx.paths, &item.resolved_target_dir)?;
        self.require_dir(&item.resolved_target_dir, ctx)?;
        for file in &entry.files {
            let mut path = item.resolved_target_dir.join(&file.rel_path);
            check_access(ctx.cfg, ctx.paths, &path)?;
            self.require_dir(
                path.parent()
                    .ok_or_else(|| Error::invalid("缺少目标父目录"))?,
                ctx,
            )?;
            if path.is_symlink()
                || self.directories.contains(&path)
                || (path.try_exists()? && !path.is_file())
            {
                return Err(Error::invalid(format!(
                    "文件目标冲突或含符号链接：{}",
                    path.display()
                )));
            }
            let action = if path.exists() || self.reserved.contains(&path) {
                item.conflict_count += 1;
                if item.conflict_samples.len() < 5 {
                    item.conflict_samples.push(file.rel_path.clone());
                }
                match ctx.policy {
                    ConflictPolicy::Skip => Action::Skip,
                    ConflictPolicy::Overwrite => {
                        if self.reserved.contains(&path) {
                            return Err(Error::conflict("多个项目将覆盖同一文件，请调整目标目录"));
                        }
                        if path == ctx.source {
                            return Err(Error::conflict("不能覆盖分享包自身"));
                        }
                        if path.exists() {
                            writable(&path)?;
                        }
                        Action::Overwrite
                    }
                    ConflictPolicy::Rename => {
                        path = self.rename(&path)?;
                        check_access(ctx.cfg, ctx.paths, &path)?;
                        Action::Rename
                    }
                }
            } else {
                Action::Create
            };
            let original_sha256 = (action == Action::Overwrite)
                .then(|| checksum(&path))
                .transpose()?;
            self.reserved.insert(path.clone());
            self.files.insert(
                file.archive_path.clone(),
                Destination {
                    path,
                    action,
                    original_sha256,
                },
            );
        }
        Ok(())
    }
}

struct Context<'a> {
    cfg: &'a WorkspaceConfig,
    paths: &'a WorkspacePaths,
    policy: ConflictPolicy,
    source: &'a Path,
}
pub(crate) struct Preflight {
    pub(crate) plan: BundleImportPlan,
    pub(super) files: BTreeMap<String, Destination>,
}

impl Bundle {
    pub(crate) fn plan(
        &self,
        cfg: &WorkspaceConfig,
        paths: &WorkspacePaths,
        home: &Path,
        policy: ConflictPolicy,
        targets: &[BundleEntryTargetRequest],
    ) -> Result<Preflight> {
        let ctx = Context {
            cfg,
            paths,
            policy,
            source: &self.path,
        };
        let mut by_id = BTreeMap::new();
        for t in targets {
            if by_id.insert(&t.entry_id, t).is_some() {
                return Err(Error::invalid("重复的导入项目"));
            }
        }
        let mut layout = Layout::default();
        let mut items = vec![];
        let default = BundleEntryTargetRequest::default();
        for entry in &self.manifest.entries {
            let target = by_id.remove(&entry.entry_id).unwrap_or(&default);
            let mut item = BundleImportItemPlan::new(entry, target.mode);
            if let Err(e) = item
                .resolve(target, cfg, home)
                .and_then(|_| layout.place(entry, &mut item, &ctx))
            {
                item.error = Some(
                    if !item.source_builtin && item.mode == BundleTargetMode::Original {
                        format!("{}，请选择自定义目录", e.error)
                    } else {
                        e.error
                    },
                );
            }
            items.push(item);
        }
        if !by_id.is_empty() {
            return Err(Error::invalid("未知导入项目"));
        }
        let mut plan = BundleImportPlan {
            plan_digest: String::new(),
            home_dir: home.into(),
            conflict_policy: policy,
            missing_directories: layout.missing.into_iter().collect(),
            has_conflicts: items.iter().any(|i| i.conflict_count > 0),
            can_import: items.iter().all(|i| i.error.is_none()),
            items,
        };
        // Ordered destinations bind every conflict (including those outside the samples)
        // and the actual rename choices. Hash the plan with an empty digest field.
        let mut hash = sha2::Sha256::default();
        serde_json::to_writer(&mut hash, &(&self.digest, &plan, &layout.files))?;
        plan.plan_digest = format!("{:x}", sha2::Digest::finalize(hash));
        Ok(Preflight {
            plan,
            files: layout.files,
        })
    }
}
