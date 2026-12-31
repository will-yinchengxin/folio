use crate::{FolioError as Error, Result, workspace::Root};
use percent_encoding::percent_decode_str;
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub fn component(name: &str) -> Result<()> {
    let decoded = percent_decode_str(name)
        .decode_utf8()
        .map_err(|_| Error::invalid("路径编码无效"))?;
    if name.trim().is_empty()
        || name.len() > 255
        || decoded.starts_with('.')
        || decoded.contains(['\\', '/', ':'])
        || decoded.chars().any(char::is_control)
        || (decoded != name && decoded.contains('%'))
    {
        return Err(Error::invalid("名称包含隐藏前缀、路径跳转或非法字符"));
    }
    Ok(())
}
pub fn allowed(name: &str, repository: bool) -> bool {
    let key = name.to_ascii_lowercase();
    component(name).is_ok()
        && !matches!(key.as_str(), "node_modules" | "__pycache__" | "venv")
        && !(repository
            && matches!(
                key.as_str(),
                "web"
                    | "src-tauri"
                    | "scripts"
                    | "cargo.toml"
                    | "cargo.lock"
                    | "package.json"
                    | "package-lock.json"
                    | "app"
                    | "assets"
                    | "data"
                    | "backups"
                    | "tests"
                    | "target"
                    | "crates"
                    | "start_folio.sh"
                    | "start_kiwear.sh"
                    | "打开知识库.command"
            ))
}

pub fn safe_root(path: &Path) -> Result<()> {
    let key = path.to_string_lossy().trim_end_matches('/').to_lowercase();
    if path
        .ancestors()
        .any(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")))
    {
        return Err(Error::invalid("禁止挂载应用包或其内部目录"));
    }
    if !path.is_absolute()
        || path.components().any(|x| matches!(x, Component::ParentDir))
        || matches!(
            key.as_str(),
            "" | "/private"
                | "/private/var"
                | "/var"
                | "/users"
                | "/home"
                | "/volumes"
                | "/applications"
                | "/tmp"
                | "/private/tmp"
                | "/opt"
        )
        || [
            "/system",
            "/library",
            "/usr",
            "/sbin",
            "/bin",
            "/etc",
            "/private/etc",
            "/dev",
            "/proc",
            "/sys",
            "/boot",
        ]
        .iter()
        .any(|x| Path::new(&key).starts_with(x))
    {
        return Err(Error::invalid("禁止挂载系统目录或相对路径"));
    }
    Ok(())
}

pub fn mount(path: &Path) -> Result<PathBuf> {
    safe_root(path)?;
    for ancestor in path.ancestors() {
        if ancestor.is_symlink()
            && !(cfg!(target_os = "macos") && matches!(ancestor.to_str(), Some("/var" | "/tmp")))
        {
            return Err(Error::invalid("不能挂载符号链接"));
        }
    }
    let p = path.canonicalize()?;
    safe_root(&p)?;
    if !p.metadata()?.is_dir() {
        return Err(Error::invalid("只能挂载目录"));
    }
    fs::read_dir(&p)?;
    Ok(p)
}

pub fn online(path: &Path) -> bool {
    path.canonicalize().is_ok_and(|p| p == path) && path.is_dir() && fs::read_dir(path).is_ok()
}

pub(crate) fn local_image_path<'a>(doc_dir: &Path, path: &'a str) -> Result<&'a str> {
    if path.is_empty()
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| part == "..")
    {
        return Err(Error::invalid("本地图片路径无效"));
    }
    let path = if path
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("file://"))
    {
        let rest = &path[7..];
        let (host, _) = rest
            .split_once('/')
            .ok_or_else(|| Error::invalid("file URL 缺少绝对路径"))?;
        if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
            return Err(Error::invalid("file URL 仅支持本机路径"));
        }
        &rest[host.len()..]
    } else {
        path
    };

    if let Some(tail) = path.strip_prefix('/') {
        // Keep dot and empty segments from being silently removed by Path components.
        if tail.split('/').any(|part| part.is_empty() || part == ".") {
            return Err(Error::invalid("绝对图片路径无效"));
        }
        let absolute = Path::new(path);
        let relative = absolute.strip_prefix(doc_dir).ok().or_else(|| {
            // doc_dir is canonical. Check prefixes from the root toward the file so
            // a link inside doc_dir cannot be mistaken for the document directory.
            let parents: Vec<_> = absolute.ancestors().skip(1).collect();
            for parent in parents.into_iter().rev() {
                let Ok(canonical) = parent.canonicalize() else {
                    break;
                };
                if canonical.starts_with(doc_dir) {
                    return if canonical == doc_dir {
                        absolute.strip_prefix(parent).ok()
                    } else {
                        None
                    };
                }
            }
            None
        });
        return relative
            .and_then(Path::to_str)
            .filter(|tail| !tail.is_empty())
            .ok_or_else(|| Error::invalid("图片必须位于文档所在目录内"));
    }

    let relative = path.strip_prefix("./").unwrap_or(path);
    if relative
        .split('/')
        .any(|part| part.is_empty() || part == "." || part.contains(':'))
    {
        return Err(Error::invalid("相对图片路径无效"));
    }
    Ok(relative)
}

// A missing final component is allowed for create. Existing components must
// match directory entries verbatim, including on case-insensitive volumes.
pub fn resolve(base: &Path, rel: &str, repository: bool) -> Result<PathBuf> {
    if !online(base) {
        return Err(Error::missing("目录离线"));
    }
    let mut path = base.to_owned();
    for part in rel.split('/') {
        if !allowed(part, repository && path == base) {
            return Err(Error::invalid("路径包含非法或保留名称"));
        }
        let next = path.join(part);
        if next.is_symlink() {
            return Err(Error::invalid("禁止访问符号链接"));
        }
        if next.try_exists()? {
            let mut found = false;
            for entry in fs::read_dir(&path)? {
                if entry?.file_name() == part {
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(Error::invalid("路径大小写不符"));
            }
        }
        path = next;
    }
    Ok(path)
}

pub fn folder(root: &Root, rel: &str, allow_top: bool) -> Result<PathBuf> {
    let path = if rel.is_empty() && allow_top {
        root.path.clone()
    } else {
        resolve(&root.path, rel, root.repository)?
    };
    if !online(&path) {
        return Err(Error::missing("找不到目录"));
    }
    Ok(path)
}

pub fn ensure_dir(base: &Path, rel: &str) -> Result<PathBuf> {
    let mut dir = base.to_owned();
    for name in rel.split('/') {
        dir = resolve(&dir, name, false)?;
        if !dir.try_exists()? {
            fs::create_dir(&dir)?
        }
        if !online(&dir) {
            return Err(Error::invalid("内部目录无效"));
        }
    }
    Ok(dir)
}
