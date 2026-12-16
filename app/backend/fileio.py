"""Bounded file reads, UTF-8 conversion and atomic writes."""
import hashlib
import os
import stat
import tempfile
from pathlib import Path

from .security import ConflictError, ValidationError

MAX_BYTES = 16 * 1024 * 1024
BOM = b"\xef\xbb\xbf"


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _check_size(size):
    if size > MAX_BYTES:
        raise ValidationError("单个文件不能超过 16 MiB。")


def _open_regular(name, flags):
    return os.open(name, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))


def read_bytes(path, limit=MAX_BYTES):
    if path.is_symlink() or not path.is_file():
        raise ValidationError("只能读取普通文件。")
    with open(path, "rb", opener=_open_regular) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValidationError("只能读取普通文件。")
        if info.st_size > limit:
            raise ValidationError(f"文件超过 {limit // (1024 * 1024)} MiB。")
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValidationError("文件超过大小限制。")
    return raw


def normalize(text):
    if not isinstance(text, str) or "\0" in text:
        raise ValidationError("需要 UTF-8 文本，不能包含二进制数据。")
    return text.replace("\r\n", "\n").replace("\r", "\n")


def decode(raw):
    try:
        return normalize(raw.decode("utf-8-sig"))
    except UnicodeDecodeError as exc:
        raise ValidationError("文件不是有效的 UTF-8 文本。") from exc


def encode(text, old=b""):
    text = normalize(text)
    if old.count(b"\n") == old.count(b"\r\n") == old.count(b"\r") > 0:
        text = text.replace("\n", "\r\n")
    try:
        raw = text.encode("utf-8-sig" if old.startswith(BOM) else "utf-8")
    except UnicodeEncodeError as exc:
        raise ValidationError("正文包含无效的 Unicode 字符。") from exc
    _check_size(len(raw))
    return raw


def check_version(raw, version):
    current = digest(raw)
    if version != current:
        raise ConflictError("文件已在别处修改，请重新读取。", currentVersion=current)


def atomic_write(path, raw, expected_old=None, *, exclusive=False):
    """Publish a complete file, using link for atomic create-if-absent."""
    path = Path(path)
    if path.is_symlink():
        raise ValidationError("禁止写入符号链接。")
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".workspace-", delete=False) as stream:
            tmp = Path(stream.name)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        if path.is_symlink():
            raise ValidationError("禁止写入符号链接。")
        if expected_old is not None:
            if not path.exists():
                raise ConflictError("原文件已被移除。", currentVersion=None)
            current = read_bytes(path)
            if current != expected_old:
                raise ConflictError("原文件已发生变化。", currentVersion=digest(current))
        if not exclusive and path.exists():
            os.chmod(tmp, stat.S_IMODE(path.stat().st_mode))
        if exclusive:
            os.link(tmp, path)
        else:
            os.replace(tmp, path)
    except FileExistsError as exc:
        raise ConflictError("同名文件或目录已存在。") from exc
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)
