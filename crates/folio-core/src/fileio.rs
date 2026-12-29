use crate::{FolioError as Error, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    time::UNIX_EPOCH,
};
use tempfile::NamedTempFile;

pub const MAX_BYTES: usize = 16 * 1024 * 1024;
const BOM: &[u8] = b"\xef\xbb\xbf";

pub fn digest(raw: &[u8]) -> String {
    format!("{:x}", Sha256::digest(raw))
}
pub fn mtime(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}
#[cfg(test)]
thread_local! {
    pub(crate) static READS: std::cell::RefCell<Option<Vec<std::path::PathBuf>>> = const { std::cell::RefCell::new(None) };
}
pub fn regular(path: &Path) -> Result<fs::File> {
    #[cfg(test)]
    READS.with_borrow_mut(|reads| {
        if let Some(paths) = reads {
            paths.push(path.to_owned());
        }
    });
    let parent = path.parent().ok_or_else(|| Error::invalid("缺少父目录"))?;
    if parent.canonicalize()? != parent {
        return Err(Error::invalid("父目录包含符号链接"));
    }
    if !path.symlink_metadata()?.is_file() {
        return Err(Error::invalid("只能读取普通文件"));
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.read(true).open(path)?;
    if !file.metadata()?.is_file() {
        return Err(Error::invalid("需要普通文件"));
    }
    Ok(file)
}
pub fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    read_file(regular(path)?, limit)
}

pub(crate) fn read_file(f: fs::File, limit: usize) -> Result<Vec<u8>> {
    let size = f.metadata()?.len();
    if size > limit as u64 {
        return Err(Error::invalid("文件过大"));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    f.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(Error::invalid("文件过大"));
    }
    Ok(bytes)
}
fn validate(s: &str) -> Result<&str> {
    if s.contains('\0') || s.len() > MAX_BYTES {
        return Err(Error::invalid("仅支持 16 MiB 以内的 UTF-8 文本"));
    }
    Ok(s)
}
fn normalize_endings(s: &str) -> String {
    if s.contains('\r') {
        s.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        s.to_owned()
    }
}
pub fn normalize(s: &str) -> Result<String> {
    validate(s).map(normalize_endings)
}
pub fn decode(raw: &[u8]) -> Result<String> {
    validated_text(raw).map(normalize_endings)
}
pub(crate) fn validated_text(raw: &[u8]) -> Result<&str> {
    validate(
        std::str::from_utf8(raw.strip_prefix(BOM).unwrap_or(raw))
            .map_err(|_| Error::invalid("文件不是 UTF-8 文本"))?,
    )
}
pub fn encode(text: &str, old: &[u8]) -> Result<Vec<u8>> {
    let mut s = normalize(text)?;
    if !old.is_empty() && decode(old)? == s {
        return Ok(old.to_vec());
    }
    let crlf = old.windows(2).filter(|w| *w == b"\r\n").count();
    if crlf > 0 && old.iter().filter(|&&b| b == b'\r' || b == b'\n').count() == crlf * 2 {
        s = s.replace('\n', "\r\n");
    }
    if old.starts_with(BOM) {
        s.insert(0, '\u{feff}')
    }
    if s.len() > MAX_BYTES {
        return Err(Error::invalid("文件超过 16 MiB"));
    }
    Ok(s.into_bytes())
}
pub fn check(raw: &[u8], expected: &str) -> Result<()> {
    let now = digest(raw);
    if now != expected {
        return Err(Error::stale(Some(now)));
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub enum Publish<'a> {
    Create,
    Replace,
    Compare(&'a [u8]),
}

pub fn atomic(path: &Path, bytes: &[u8], mode: Publish<'_>) -> Result<()> {
    publish(path, bytes, mode).map(|_| ())
}
pub(crate) fn publish(path: &Path, bytes: &[u8], mode: Publish<'_>) -> Result<u64> {
    let parent = path.parent().ok_or_else(|| Error::invalid("缺少父目录"))?;
    if parent.canonicalize()? != parent || path.is_symlink() {
        return Err(Error::invalid("路径含符号链接"));
    }
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    if !matches!(mode, Publish::Create)
        && let Ok(meta) = path.symlink_metadata()
    {
        if !meta.is_file() {
            return Err(Error::invalid("目标不是普通文件"));
        }
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    tmp.as_file().sync_all()?;
    let modified = mtime(&tmp.as_file().metadata()?);
    if let Publish::Compare(old) = mode {
        let current = read(path, MAX_BYTES).map_err(|e| {
            if e.status() == 404 {
                Error::stale(None)
            } else {
                e
            }
        })?;
        if current != old {
            return Err(Error::stale(Some(digest(&current))));
        }
    }
    if path.is_symlink() || parent.canonicalize()? != parent {
        return Err(Error::invalid("路径已变化"));
    }
    if matches!(mode, Publish::Create) {
        fs::hard_link(tmp.path(), path)?;
    } else {
        tmp.persist(path).map_err(|e| e.error)?;
    }
    Ok(modified)
}

// Never clobber an entry created between the existence check and the rename.
pub fn rename_new(src: &Path, dst: &Path) -> Result<()> {
    for p in [src, dst] {
        let parent = p.parent().ok_or_else(|| Error::invalid("无效路径"))?;
        if p.is_symlink() || parent.canonicalize()? != parent {
            return Err(Error::invalid("路径含符号链接"));
        }
    }
    if dst.try_exists()? {
        return Err(Error::conflict("目标已存在"));
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let cpath = |p: &Path| {
            CString::new(p.as_os_str().as_bytes()).map_err(|_| Error::invalid("路径包含空字节"))
        };
        let (a, b) = (cpath(src)?, cpath(dst)?);
        // SAFETY: both NUL-terminated path buffers live across the syscall.
        #[cfg(target_os = "macos")]
        let rc = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(target_os = "linux")]
        let rc = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                a.as_ptr(),
                libc::AT_FDCWD,
                b.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error().into());
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fs::rename(src, dst)?;
    Ok(())
}

// Pin the canonical workspace root before releasing the workspace lock. Traversing
// from / also prevents following a substituted ancestor of the root itself.
#[cfg(unix)]
pub(crate) struct Directory(fs::File);

#[cfg(unix)]
impl Directory {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let relative = path
            .strip_prefix("/")
            .map_err(|_| Error::invalid("需要绝对目录"))?;
        let mut dir = fs::File::open("/")?;
        for part in relative.components() {
            dir = Self::child(&dir, part, libc::O_DIRECTORY)?;
        }
        Ok(Self(dir))
    }

    fn child(
        dir: &fs::File,
        part: std::path::Component<'_>,
        flags: libc::c_int,
    ) -> Result<fs::File> {
        use std::{
            ffi::CString,
            os::{
                fd::{AsRawFd, FromRawFd},
                unix::ffi::OsStrExt,
            },
        };
        let std::path::Component::Normal(name) = part else {
            return Err(Error::invalid("图片路径越界"));
        };
        let name = CString::new(name.as_bytes()).map_err(|_| Error::invalid("路径包含空字节"))?;
        let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | flags;
        // SAFETY: dir and the NUL-terminated single component live through openat.
        // Neither caller passes O_CREAT or O_TMPFILE, so no mode argument is needed.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: successful openat returned a new descriptor owned solely by this File.
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }

    pub(crate) fn regular(&self, relative: &Path) -> Result<fs::File> {
        let mut parts = relative.components();
        let leaf = parts
            .next_back()
            .ok_or_else(|| Error::invalid("缺少文件名"))?;
        let mut parent = None;
        for part in parts {
            parent = Some(Self::child(
                parent.as_ref().unwrap_or(&self.0),
                part,
                libc::O_DIRECTORY,
            )?);
        }
        let file = Self::child(parent.as_ref().unwrap_or(&self.0), leaf, 0)?;
        if !file.metadata()?.is_file() {
            return Err(Error::invalid("需要普通文件"));
        }
        Ok(file)
    }
}
