use crate::{
    FolioError as Error, Result,
    fileio::{self, MAX_BYTES, Publish},
    security,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    hash::{BuildHasher, RandomState},
    path::{Path, PathBuf},
};

pub const LEGACY: &str = "default:kiwear.txt";
type Fields = Map<String, Value>;
pub type Changes = BTreeMap<String, Option<String>>;

#[derive(Debug, Clone)]
pub struct WorkspacePaths {
    pub base: PathBuf,
    pub data: PathBuf,
    pub backups: PathBuf,
    pub notes: PathBuf,
    pub assets: PathBuf,
}
impl WorkspacePaths {
    pub fn resolve(
        explicit_data_dir: Option<&Path>,
        explicit_base_dir: Option<&Path>,
    ) -> Result<Self> {
        let cwd = explicit_base_dir
            .map(Path::to_owned)
            .map_or_else(env::current_dir, Ok)?;
        let base = if let Some(dir) = explicit_data_dir.map(Path::to_owned).or_else(|| {
            env::var_os("FOLIO_DATA_DIR")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        }) {
            dir
        } else if explicit_base_dir.is_some()
            || cwd.join("data/workspace.json").is_file()
            || cwd.join("data/settings.json").is_file()
            || cwd.join("kiwear.txt").is_file()
        {
            cwd
        } else {
            dirs::data_local_dir()
                .ok_or_else(|| Error::io("找不到应用数据目录"))?
                .join("Folio")
        };
        let absolute = std::path::absolute(base)?;
        security::safe_root(&absolute)?;
        for p in absolute.ancestors() {
            if p.is_symlink()
                && !(cfg!(target_os = "macos") && matches!(p.to_str(), Some("/tmp" | "/var")))
            {
                return Err(Error::invalid("数据目录不能含符号链接"));
            }
        }
        fs::create_dir_all(&absolute)?;
        let base = security::mount(&absolute)?;
        Ok(Self {
            data: base.join("data"),
            backups: base.join("backups"),
            notes: base.join("notes"),
            assets: base.join("assets"),
            base,
        })
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Root {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    #[serde(default)]
    pub builtin: bool,
    // Only legacy workspaces expose the application base as a notes root.
    #[serde(skip)]
    pub(crate) repository: bool,
    pub read_only: bool,
    #[serde(flatten)]
    extra: Fields,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    pub schema_version: u32,
    #[serde(default)]
    pub workspace_id: String,
    #[serde(default)]
    pub separate_notes: bool,
    pub roots: Vec<Root>,
    pub preferences: Fields,
    pub starred_docs: Vec<String>,
    pub recent_docs: Vec<String>,
    pub doc_prefs: BTreeMap<String, Fields>,
    #[serde(flatten)]
    extra: Fields,
}
fn defaults(separate: bool) -> Fields {
    json!({
        "theme":"native", "fontSize":"md", "contentWidth":"comfortable",
        "sidebarWidth":240, "inspectorWidth":240, "outlineOpen":false,
        "lastDocId":(!separate).then_some(LEGACY)
    })
    .as_object()
    .unwrap()
    .clone()
}
fn normalize_theme(prefs: &mut Fields) {
    if let Some(theme) = prefs.get_mut("theme") {
        match theme.as_str() {
            Some("native" | "paper" | "pro" | "graphite" | "auto") => {}
            Some("dark") => *theme = json!("graphite"),
            _ => *theme = json!("native"),
        }
    }
}
fn validate_sections(p: &Fields) -> Result<()> {
    for k in ["stars", "recentSections", "originalOrder"] {
        if let Some(v) = p.get(k) {
            serde_json::from_value::<Vec<String>>(v.clone())?;
        }
    }
    Ok(())
}

impl WorkspaceConfig {
    pub fn load(paths: &WorkspacePaths) -> Result<Self> {
        let data = security::ensure_dir(&paths.base, "data")?;
        security::ensure_dir(&paths.base, "backups")?;
        let config = security::resolve(&data, "workspace.json", false)?;
        let settings = security::resolve(&data, "settings.json", false)?;
        let backup = security::resolve(&data, "workspace.json.bak", false)?;
        let exists = config.try_exists()?;
        let first = !exists && !backup.try_exists()?;
        let mut recovery = None;
        let mut state = if !first {
            let current = if exists {
                let raw = fileio::read(&config, MAX_BYTES)?;
                Some(serde_json::from_slice::<Self>(&raw))
            } else {
                None
            };
            match current {
                Some(Ok(state)) => state,
                Some(Err(e)) if !backup.try_exists()? => return Err(e.into()),
                _ => {
                    let raw = fileio::read(&backup, MAX_BYTES)?;
                    let state = serde_json::from_slice::<Self>(&raw)?;
                    recovery = Some(raw);
                    state
                }
            }
        } else {
            let separate = !settings.try_exists()? && !paths.base.join("kiwear.txt").exists();
            let mut s = Self {
                schema_version: 2,
                workspace_id: String::new(),
                separate_notes: separate,
                roots: vec![],
                preferences: defaults(separate),
                starred_docs: vec![],
                recent_docs: vec![],
                doc_prefs: BTreeMap::new(),
                extra: Fields::new(),
            };
            if settings.try_exists()? {
                let old: Fields = serde_json::from_slice(&fileio::read(&settings, MAX_BYTES)?)?;
                if let Some(theme) = old.get("theme") {
                    s.preferences.insert("theme".into(), theme.clone());
                }
                let prefs = s.doc_prefs.entry(LEGACY.into()).or_default();
                for (to, from) in [
                    ("stars", "stars"),
                    ("recentSections", "recent"),
                    ("originalOrder", "originalOrder"),
                ] {
                    prefs.insert(to.into(), old.get(from).cloned().unwrap_or(json!([])));
                }
            }
            s
        };
        state.validate()?;
        for (k, v) in defaults(state.separate_notes) {
            state.preferences.entry(k).or_insert(v);
        }
        normalize_theme(&mut state.preferences);
        let builtin = if state.separate_notes {
            security::ensure_dir(&paths.base, "notes")?
        } else {
            paths.base.clone()
        };
        let mut roots = std::mem::take(&mut state.roots);
        let mut default = if let Some(i) = roots.iter().position(|r| r.id == "default") {
            roots.remove(i)
        } else {
            Root {
                id: "default".into(),
                name: "本地知识库".into(),
                path: builtin.clone(),
                builtin: true,
                repository: false,
                read_only: false,
                extra: Fields::new(),
            }
        };
        default.path = builtin;
        default.builtin = true;
        default.repository = !state.separate_notes && default.path == paths.base;
        state.roots.push(default);
        for mut r in roots {
            r.builtin = false;
            state.insert_root(r, &paths.base)?;
        }
        // Do not displace the original until the backup has passed all checks.
        if let Some(raw) = recovery {
            if exists {
                let evidence = data.join(format!(
                    "workspace.json.corrupt.{}",
                    crate::history::timestamp()
                ));
                fileio::rename_new(&config, &evidence)?;
            }
            fileio::atomic(&config, &raw, Publish::Create)?;
        }
        let needs_id = state.workspace_id.trim().is_empty();
        if needs_id {
            // Non-secret identifier. Two independently keyed standard hashers
            // provide random values without relying on a path or clock alone.
            let seed = std::time::SystemTime::now();
            let random = || RandomState::new().hash_one(seed);
            state.workspace_id = format!("{:016x}{:016x}", random(), random());
        }
        if first && state.separate_notes && fs::read_dir(&paths.notes)?.next().is_none() {
            fileio::atomic(
                &paths.notes.join("欢迎使用 Folio.md"),
                "# 欢迎使用 Folio\n\n在这里写下第一篇笔记。用 #标签 和 [[笔记名称]] 组织内容。\n"
                    .as_bytes(),
                Publish::Create,
            )?;
        }
        if first || needs_id {
            state.persist(paths)?;
        }
        Ok(state)
    }
    fn validate(&self) -> Result<()> {
        if self.schema_version != 2 {
            return Err(Error::invalid("不支持该工作区版本"));
        }
        for prefs in self.doc_prefs.values() {
            validate_sections(prefs)?;
        }
        Ok(())
    }

    pub fn persist(&self, paths: &WorkspacePaths) -> Result<()> {
        let path = security::resolve(&paths.base, "data/workspace.json", false)?;
        let raw = serde_json::to_vec_pretty(self)?;
        if raw.len() > MAX_BYTES {
            return Err(Error::invalid("工作区配置过大"));
        }
        let backup = security::resolve(&paths.base, "data/workspace.json.bak", false)?;
        if path.try_exists()? {
            let previous = fileio::read(&path, MAX_BYTES)?;
            let mut old: Self = serde_json::from_slice(&previous)?;
            old.validate()?;
            // Include the new identity in the first backup of a legacy workspace.
            // Subsequent backups retain the exact bytes of the previous revision.
            if old.workspace_id.trim().is_empty() {
                old.workspace_id.clone_from(&self.workspace_id);
                let migrated = serde_json::to_vec(&old)?;
                if migrated.len() > MAX_BYTES {
                    return Err(Error::invalid("工作区备份过大"));
                }
                fileio::atomic(&backup, &migrated, Publish::Replace)?;
            } else {
                fileio::atomic(&backup, &previous, Publish::Replace)?;
            }
            fileio::atomic(&path, &raw, Publish::Compare(&previous))
        } else {
            if !backup.try_exists()? {
                fileio::atomic(&backup, &raw, Publish::Create)?;
            }
            fileio::atomic(&path, &raw, Publish::Create)
        }
    }
    pub fn root(&self, id: &str, write: bool) -> Result<&Root> {
        let r = self
            .roots
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| Error::missing("找不到挂载目录"))?;
        if write && r.read_only {
            return Err(Error::forbidden("目录只读"));
        }
        if !security::online(&r.path) {
            return Err(Error::missing("挂载目录离线"));
        }
        Ok(r)
    }
    fn insert_root(&mut self, r: Root, base: &Path) -> Result<()> {
        security::safe_root(&r.path)?;
        if !r.id.strip_prefix("root_").is_some_and(|id| {
            id == "tip" || (id.len() == 8 && id.bytes().all(|c| c.is_ascii_hexdigit()))
        }) || r.name.trim().is_empty()
        {
            return Err(Error::invalid("挂载信息无效"));
        }
        if self.separate_notes && r.path.starts_with(base) {
            return Err(Error::forbidden("禁止挂载应用内部目录"));
        }
        for other in &self.roots {
            if r.id == other.id || r.path == other.path {
                return Err(Error::conflict("目录已经挂载"));
            }
            if (other.path.starts_with(&r.path) || r.path.starts_with(&other.path))
                && (other.builtin || r.read_only != other.read_only)
            {
                return Err(Error::forbidden("挂载目录权限重叠"));
            }
        }
        self.roots.push(r);
        Ok(())
    }
    pub fn add(
        &mut self,
        base: &Path,
        path: &Path,
        name: Option<String>,
        read_only: bool,
    ) -> Result<Root> {
        self.add_planned(base, security::mount(path)?, name, read_only)
    }
    // Bundle preflight validates mount policy before creating a missing directory.
    pub(crate) fn add_planned(
        &mut self,
        base: &Path,
        path: PathBuf,
        name: Option<String>,
        read_only: bool,
    ) -> Result<Root> {
        let id = format!(
            "root_{}",
            &fileio::digest(path.as_os_str().as_encoded_bytes())[..8]
        );
        let name = name.unwrap_or_else(|| {
            path.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        let root = Root {
            id,
            name,
            path,
            builtin: false,
            repository: false,
            read_only,
            extra: Fields::new(),
        };
        self.insert_root(root.clone(), base)?;
        Ok(root)
    }
    pub fn update_root(
        &mut self,
        id: &str,
        name: Option<String>,
        read_only: Option<bool>,
    ) -> Result<Root> {
        let i = self
            .roots
            .iter()
            .position(|r| r.id == id)
            .ok_or_else(|| Error::missing("挂载目录不存在"))?;
        let mut root = self.roots[i].clone();
        if name.is_none() && read_only.is_none() {
            return Err(Error::invalid("请提供显示名或只读设置"));
        }
        if let Some(name) = name {
            let name = name.trim();
            if name.is_empty() || name.chars().count() > 255 || name.contains(char::is_control) {
                return Err(Error::invalid("挂载显示名无效"));
            }
            root.name = name.to_owned();
        }
        if let Some(value) = read_only {
            if root.builtin {
                return Err(Error::forbidden("内置目录仅允许修改显示名"));
            }
            if self.roots.iter().any(|other| {
                other.id != id
                    && other.read_only != value
                    && (other.path.starts_with(&root.path) || root.path.starts_with(&other.path))
            }) {
                return Err(Error::forbidden("挂载目录权限重叠"));
            }
            root.read_only = value;
        }
        self.roots[i] = root.clone();
        Ok(root)
    }
    pub fn remove(&mut self, id: &str) -> Result<()> {
        let i = self
            .roots
            .iter()
            .position(|r| r.id == id)
            .ok_or_else(|| Error::missing("挂载目录不存在"))?;
        if self.roots[i].builtin {
            return Err(Error::forbidden("内置目录不可移除"));
        }
        self.roots.remove(i);
        Ok(())
    }
    pub fn patch(&mut self, patch: Fields) -> Result<()> {
        for (k, v) in &patch {
            match k.as_str() {
                "preferences" => {
                    let mut prefs: Fields = serde_json::from_value(v.clone())?;
                    normalize_theme(&mut prefs);
                    for (key, value) in &prefs {
                        let valid = match key.as_str() {
                            "lastDocId" if value.is_null() => true,
                            "theme" | "fontSize" | "contentWidth" | "lastDocId"
                            | "inspectorTab" => {
                                value.as_str().is_some_and(|s| !s.trim().is_empty())
                            }
                            "outlineOpen" | "sidebarClosed" => value.is_boolean(),
                            "sidebarWidth" | "inspectorWidth" => value.is_number(),
                            "openTabs" => value.is_array(),
                            _ => true,
                        };
                        if !valid {
                            return Err(Error::invalid("偏好字段类型无效"));
                        }
                    }
                    self.preferences.extend(prefs);
                }
                "starredDocs" => self.starred_docs = serde_json::from_value(v.clone())?,
                "recentDocs" => self.recent_docs = serde_json::from_value(v.clone())?,
                "docId" => {}
                "docPrefs" => {
                    let id = patch
                        .get("docId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| Error::invalid("缺少 docId"))?;
                    let prefs: Fields = serde_json::from_value(v.clone())?;
                    validate_sections(&prefs)?;
                    self.doc_prefs.entry(id.into()).or_default().extend(prefs);
                }
                _ => return Err(Error::invalid("未知偏好字段")),
            }
        }
        Ok(())
    }
    pub fn references(&self, prefix: &str) -> BTreeSet<String> {
        let tabs = self
            .preferences
            .get("openTabs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str);
        self.doc_prefs
            .keys()
            .chain(&self.starred_docs)
            .chain(&self.recent_docs)
            .map(String::as_str)
            .chain(self.preferences.get("lastDocId").and_then(Value::as_str))
            .chain(tabs)
            .filter(|id| id.starts_with(prefix))
            .map(str::to_owned)
            .collect()
    }
    pub fn remap(&mut self, changes: &Changes) {
        for (old, new) in changes {
            if let Some(p) = self.doc_prefs.remove(old)
                && let Some(id) = new
            {
                self.doc_prefs.entry(id.clone()).or_default().extend(p);
            }
        }
        for ids in [&mut self.starred_docs, &mut self.recent_docs] {
            let mut seen = BTreeSet::new();
            ids.retain_mut(|id| {
                if let Some(to) = changes.get(id) {
                    if let Some(s) = to {
                        *id = s.clone()
                    } else {
                        return false;
                    }
                }
                seen.insert(id.clone())
            });
        }
        if let Some(id) = self.preferences.get("lastDocId").and_then(Value::as_str)
            && let Some(new) = changes.get(id)
        {
            self.preferences.insert("lastDocId".into(), json!(new));
        }
        if let Some(tabs) = self
            .preferences
            .get_mut("openTabs")
            .and_then(Value::as_array_mut)
        {
            tabs.retain_mut(|v| {
                if let Some(to) = v.as_str().and_then(|id| changes.get(id)) {
                    *v = json!(to);
                    return to.is_some();
                }
                true
            });
        }
    }
}
