use folio_core::fileio::{self, Publish};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

// Serialize the whole read / snapshot / system change / readback transaction.
pub(crate) struct PrefsStore(pub Mutex<PathBuf>);

impl PrefsStore {
    pub fn new(data_dir: &Path) -> Self {
        Self(Mutex::new(data_dir.join("data/desktop-prefs.json")))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviousHandler {
    pub app_name: String,
    pub bundle_id: Option<String>,
    pub app_path: String,
    pub uti: Option<String>,
    pub saved_at_ms: u64,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct DesktopPrefs {
    pub default_app_onboarding_completed: bool,
    pub previous_handlers: BTreeMap<String, PreviousHandler>,
    pub custom_extensions: Vec<String>,
}

impl DesktopPrefs {
    pub fn load(path: &Path) -> Result<Self, String> {
        match fileio::read(path, fileio::MAX_BYTES) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(prefs) => Ok(prefs),
                Err(_) => {
                    // Never overwrite an earlier recovery copy, even on repeated corruption.
                    let mut backup = path.with_extension("json.corrupt");
                    let mut n = 0u64;
                    while backup
                        .try_exists()
                        .map_err(|e| format!("无法检查桌面偏好备份：{e}"))?
                    {
                        n += 1;
                        backup = path.with_extension(format!("json.corrupt.{n}"));
                    }
                    fileio::rename_new(path, &backup)
                        .map_err(|e| format!("无法备份损坏的桌面偏好：{e}"))?;
                    Ok(Self::default())
                }
            },
            Err(e) if e.status() == 404 => Ok(Self::default()),
            Err(e) => Err(format!("无法读取桌面偏好：{e}")),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        fileio::atomic(path, &bytes, Publish::Replace).map_err(|e| format!("无法保存桌面偏好：{e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Read};

    #[test]
    fn missing_corrupt_and_atomic_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir(root.join("data")).unwrap();
        let path = PrefsStore::new(&root).0.into_inner().unwrap();
        assert_eq!(path, root.join("data/desktop-prefs.json"));
        assert!(
            !DesktopPrefs::load(&path)
                .unwrap()
                .default_app_onboarding_completed
        );
        fs::write(&path, "{truncated").unwrap();
        let mut prefs = DesktopPrefs::load(&path).unwrap();
        assert!(prefs.previous_handlers.is_empty() && prefs.custom_extensions.is_empty());
        let corrupt = path.with_extension("json.corrupt");
        assert_eq!(fs::read(&corrupt).unwrap(), b"{truncated");
        assert!(!path.exists());
        fs::write(&path, "[broken").unwrap();
        DesktopPrefs::load(&path).unwrap();
        assert_eq!(fs::read(&corrupt).unwrap(), b"{truncated");
        assert_eq!(
            fs::read(path.with_extension("json.corrupt.1")).unwrap(),
            b"[broken"
        );
        prefs.custom_extensions.push("rs".into());
        prefs.save(&path).unwrap();
        let mut before = fs::File::open(&path).unwrap();
        prefs.default_app_onboarding_completed = true;
        prefs.save(&path).unwrap();
        let mut original = String::new();
        before.read_to_string(&mut original).unwrap();
        assert!(
            !serde_json::from_str::<DesktopPrefs>(&original)
                .unwrap()
                .default_app_onboarding_completed
        );
        let reloaded = DesktopPrefs::load(&path).unwrap();
        assert!(reloaded.default_app_onboarding_completed);
        assert_eq!(reloaded.custom_extensions, ["rs"]);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 3);
    }
}
