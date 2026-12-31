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

pub(crate) fn read_document(path: &Path) -> Result<(Vec<u8>, fs::Metadata)> {
    let file = regular(path)?;
    let meta = file.metadata()?;
    Ok((read_file(file, MAX_BYTES)?, meta))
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
    if s.contains('\0') {
        return Err(Error::invalid("文本包含 NUL 字节"));
    }
    if s.len() > MAX_BYTES {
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

pub(crate) fn confirm_empty(old: &[u8], new: &[u8], confirmed: bool) -> Result<()> {
    if !confirmed && !decode(old)?.trim().is_empty() && decode(new)?.trim().is_empty() {
        return Err(Error::invalid("清空文档需要明确确认"));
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
            return Err(Error::invalid("路径越界"));
        };
        let name = CString::new(name.as_bytes()).map_err(|_| Error::invalid("路径包含空字节"))?;
        let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | flags;
        // SAFETY: dir and the NUL-terminated single component live through openat.
        // Neither caller passes O_CREAT or O_TMPFILE, so no mode argument is needed.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            let error = io::Error::last_os_error();
            if matches!(error.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) {
                return Err(Error::invalid("路径含符号链接或非目录"));
            }
            return Err(error.into());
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

    pub(crate) fn single_link_regular(&self, relative: &Path) -> Result<(fs::File, fs::Metadata)> {
        use std::os::unix::fs::MetadataExt;
        let file = self.regular(relative)?;
        let meta = file.metadata()?;
        if meta.nlink() > 1 {
            return Err(Error::invalid("不支持直接打开多重硬链接文件"));
        }
        Ok((file, meta))
    }
}

#[cfg(unix)]
impl Directory {
    // Keep creation, final comparison, rename and error cleanup relative to the same fd.
    pub(crate) fn replace(
        &self,
        leaf: &std::ffi::OsStr,
        bytes: &[u8],
        permissions: fs::Permissions,
        verify: impl FnOnce() -> Result<()>,
    ) -> Result<u64> {
        use std::{
            ffi::CString,
            hash::{BuildHasher, RandomState},
            os::{
                fd::{AsRawFd, FromRawFd},
                unix::ffi::OsStrExt,
            },
        };
        let name = Path::new(leaf);
        if name.file_name() != Some(leaf) {
            return Err(Error::invalid("需要单个文件名"));
        }
        let target = CString::new(leaf.as_bytes()).map_err(|_| Error::invalid("路径包含空字节"))?;
        let temp = CString::new(format!(
            ".folio-{:016x}.tmp",
            RandomState::new().hash_one(leaf)
        ))
        .unwrap();
        let dir = self.0.as_raw_fd();
        let flags =
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW;
        // SAFETY: both names are single NUL-terminated components, dir stays open throughout.
        let fd = unsafe { libc::openat(dir, temp.as_ptr(), flags, 0o600 as libc::c_uint) };
        if fd < 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: we own the newly created descriptor.
        let mut file = unsafe { fs::File::from_raw_fd(fd) };
        let still_ours = |file: &fs::File| -> Result<bool> {
            use std::os::unix::fs::MetadataExt;
            let meta = file.metadata()?;
            let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
            // SAFETY: fstatat initializes stat on success and never follows a substituted link.
            if unsafe {
                libc::fstatat(
                    dir,
                    temp.as_ptr(),
                    stat.as_mut_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } != 0
            {
                return Ok(false);
            }
            // SAFETY: the successful fstatat initialized the structure.
            let entry = unsafe { stat.assume_init() };
            Ok(entry.st_dev == meta.dev() as libc::dev_t
                && entry.st_ino == meta.ino() as libc::ino_t
                && entry.st_nlink == 1)
        };
        let result = (|| {
            file.write_all(bytes)?;
            file.set_permissions(permissions)?;
            file.sync_all()?;
            let modified = mtime(&file.metadata()?);
            verify()?;
            if !still_ours(&file)? {
                return Err(Error::conflict("写入临时文件已变化"));
            }
            // SAFETY: dir and both name buffers remain live.
            if unsafe { libc::renameat(dir, temp.as_ptr(), dir, target.as_ptr()) } != 0 {
                return Err(io::Error::last_os_error().into());
            }
            Ok(modified)
        })();
        if result.is_err() && still_ours(&file).unwrap_or(false) {
            // SAFETY: remove only the temporary entry in the pinned directory.
            unsafe { libc::unlinkat(dir, temp.as_ptr(), 0) };
        }
        result
    }
}
