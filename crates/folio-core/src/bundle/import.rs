use super::plan::{Action, Preflight, containing};
use super::transaction::{Batch, Kind};
use super::*;
use crate::{assets, fileio, storage};
use std::{collections::BTreeSet, io::Write};

fn confirm_dirs(dirs: &[PathBuf], confirmed: bool) -> Result<()> {
    if !confirmed && !dirs.is_empty() {
        let names = dirs
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>();
        return Err(Error {
            details: serde_json::json!({"missingDirectories":dirs}),
            ..Error::invalid(format!("请先确认创建缺失目录：{}", names.join("、")))
        });
    }
    Ok(())
}

fn mounts(
    cfg: &mut WorkspaceConfig,
    paths: &WorkspacePaths,
    items: &[BundleImportItemPlan],
) -> Result<Vec<BundleMountedRoot>> {
    let mut sorted = items.iter().collect::<Vec<_>>();
    sorted.sort_by_key(|i| i.resolved_mount_dir.components().count());
    let mut roots = Vec::<BundleMountedRoot>::new();
    for item in sorted {
        let dir = &item.resolved_mount_dir;
        let (root, newly_mounted) = if let Some(r) = containing(cfg, dir) {
            (r.clone(), false)
        } else if item.will_mount_new_root {
            (
                cfg.add_planned(
                    &paths.base,
                    dir.clone(),
                    Some(item.resolved_root_name.clone()),
                    false,
                )?,
                true,
            )
        } else {
            continue;
        };
        if !roots.iter().any(|r| r.id == root.id) {
            roots.push(BundleMountedRoot {
                id: root.id,
                name: root.name,
                path: root.path,
                newly_mounted,
            });
        }
    }
    Ok(roots)
}

fn doc_id(cfg: &WorkspaceConfig, path: &Path) -> Result<Option<String>> {
    let Some(root) = containing(cfg, path) else {
        return Ok(None);
    };
    Ok(Some(format!(
        "{}:{}",
        root.id,
        posix(
            path.strip_prefix(&root.path)
                .map_err(|_| Error::invalid("文档超出挂载范围"))?
        )?
    )))
}

impl Bundle {
    fn prepare_files(
        &mut self,
        cfg: &WorkspaceConfig,
        preflight: &Preflight,
        batch: &mut Batch,
        result: &mut BundleImportResult,
    ) -> Result<()> {
        let files = &preflight.files;
        let links = links::Links::new(&self.manifest, cfg, files)?;
        let ids = self
            .manifest
            .assets
            .iter()
            .map(|a| &a.asset_id)
            .collect::<BTreeSet<_>>();
        for file in self.manifest.entries.iter().flat_map(|e| &e.files) {
            let dest = files
                .get(&file.archive_path)
                .ok_or_else(|| Error::invalid("缺少文件计划"))?;
            let overwrite = dest.action == Action::Overwrite;
            let skip = dest.action == Action::Skip;
            if file.kind == BundleFileKind::Document {
                let mut raw = vec![];
                archive::extract(&mut self.zip, file, &mut raw)?;
                let text = fileio::decode(&raw)?;
                for id in assets::extract_asset_ids(&text) {
                    if !ids.contains(&id) {
                        return Err(Error::invalid(format!("分享包缺少集中图片：{id}")));
                    }
                }
                if !skip {
                    if storage::supports_images(&file.rel_path) {
                        raw = links.rewrite(raw, file, files)?;
                    }
                    let id = doc_id(cfg, &dest.path)?;
                    if result.first_imported_doc_id.is_none() {
                        result.first_imported_doc_id = id.clone();
                    }
                    batch.add(
                        &dest.path,
                        id.map_or(Kind::Loose, Kind::Document),
                        dest.original_sha256.as_deref(),
                        |out| Ok(out.write_all(&raw)?),
                    )?;
                }
            } else if skip {
                archive::extract(&mut self.zip, file, &mut std::io::sink())?;
            } else {
                batch.add(
                    &dest.path,
                    Kind::Loose,
                    dest.original_sha256.as_deref(),
                    |out| archive::extract(&mut self.zip, file, out),
                )?;
            }
            result.skipped_files += usize::from(skip);
            result.imported_files += usize::from(!skip);
            result.overwritten_files += usize::from(overwrite);
            result.renamed_files += usize::from(dest.action == Action::Rename);
        }
        Ok(())
    }

    pub(crate) fn import(
        mut self,
        mut cfg: WorkspaceConfig,
        paths: &WorkspacePaths,
        assets: &AssetStore,
        history: &SnapshotStore,
        preflight: Preflight,
        confirmed: bool,
    ) -> Result<(WorkspaceConfig, BundleImportResult)> {
        let plan = &preflight.plan;
        if let Some(e) = plan.items.iter().find_map(|i| i.error.as_ref()) {
            return Err(Error::invalid(e));
        }
        confirm_dirs(&plan.missing_directories, confirmed)?;
        let mut result = BundleImportResult {
            created_dirs: plan.missing_directories.clone(),
            mounted_roots: mounts(&mut cfg, paths, &plan.items)?,
            ..Default::default()
        };
        let changed = result.mounted_roots.iter().any(|r| r.newly_mounted);
        if changed && serde_json::to_vec_pretty(&cfg)?.len() > fileio::MAX_BYTES {
            return Err(Error::invalid("工作区配置过大"));
        }
        let mut batch = Batch::new(&plan.missing_directories)?;
        self.prepare_files(&cfg, &preflight, &mut batch, &mut result)?;
        if !self.manifest.assets.is_empty() {
            let ids = self
                .manifest
                .assets
                .iter()
                .map(|a| a.asset_id.as_str())
                .collect();
            let images = self.manifest.assets.iter().map(|asset| {
                let bytes = Self::asset_bytes(&mut self.zip, asset)?;
                Ok((asset.asset_id.as_str(), asset.original_name.as_str(), bytes))
            });
            (result.imported_assets, result.reused_assets) =
                assets.prepare_assets(&ids, images, |path, raw| batch.asset(path, raw))?;
        }
        result.backup_dir = batch.commit(paths, history, changed.then_some(&cfg))?;
        Ok((cfg, result))
    }
}
