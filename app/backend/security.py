"""Validate untrusted names before touching the filesystem."""
import os
import re
from pathlib import Path, PureWindowsPath
from urllib.parse import unquote

from .registry import DEFAULT_REGISTRY

GLOBAL_IGNORE_DIRS = {"__pycache__", ".git", ".svn", ".hg", "node_modules",
                      ".venv", "venv", ".idea", ".vscode"}
BUILTIN_IGNORE_DIRS = {"app", "backups", "data", "tests"}
BUILTIN_IGNORE_FILES = {"start_folio.sh", "start_kiwear.sh", "打开知识库.command"}
DANGEROUS_ROOTS = {"/", "/system", "/library", "/usr", "/bin", "/sbin", "/etc",
                   "/var", "/private", "/volumes", "/dev", "/proc",
                   "/private/etc", "/private/var"}
LEGACY_ID = "default:kiwear.txt"


class WorkspaceError(Exception):
    status = 400
    code = "VALIDATION_ERROR"

    def __init__(self, message, **details):
        super().__init__(message)
        self.details = details


class ValidationError(WorkspaceError):
    pass


class ForbiddenError(WorkspaceError):
    status = 403
    code = "FORBIDDEN"


class NotFoundError(WorkspaceError):
    status = 404
    code = "NOT_FOUND"


class ConflictError(WorkspaceError):
    status = 409
    code = "CONFLICT"


def require_string(value, label):
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{label}不能为空。")
    return value


def validate_mount_path(raw_path):
    value = require_string(os.fspath(raw_path) if isinstance(raw_path, Path) else raw_path, "目录路径")
    try:
        path = Path(value).expanduser()
        if not path.is_absolute() or str(path).casefold() in DANGEROUS_ROOTS:
            raise ValidationError("不允许挂载该路径，请选择具体的本机目录。")
        resolved = path.resolve(strict=True)
        if str(resolved).casefold() in DANGEROUS_ROOTS:
            raise ValidationError("不允许挂载系统根目录。")
        if not resolved.is_dir() or not os.access(resolved, os.R_OK | os.X_OK):
            raise ValidationError("挂载目录不可读。")
        return resolved
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValidationError("挂载目录不存在或不可访问。") from exc


def root_online(root):
    path = Path(root["path"])
    try:
        return (path.resolve(strict=True) == path and path.is_dir()
                and os.access(path, os.R_OK | os.X_OK))
    except (OSError, RuntimeError, ValueError):
        return False


def ignored_dir(name, builtin):
    key = name.casefold()
    return (name.startswith(".") or key in GLOBAL_IGNORE_DIRS
            or (builtin and key in BUILTIN_IGNORE_DIRS))


def ignored_file(rel_path, builtin):
    return builtin and rel_path.casefold() in BUILTIN_IGNORE_FILES


def validate_component(name):
    require_string(name, "名称")
    if (name.startswith(".") or name == ".." or PureWindowsPath(name).drive
            or re.search(r"[/\\\x00-\x1f\x7f-\x9f\ud800-\udfff]", name)
            or len(name.encode("utf-8")) > 255):
        raise ValidationError("名称含隐藏前缀、路径分隔符、控制字符或过长。")
    decoded = unquote(name)
    if decoded != name and (decoded.startswith(".") or re.search(r"[/\\\x00]|%[0-9a-fA-F]{2}", decoded)):
        raise ValidationError("不允许编码的路径跳转。")


def validate_entry_name(name, is_dir=False, registry=DEFAULT_REGISTRY):
    validate_component(name)
    if ".." in name:
        raise ValidationError("名称不能包含连续的点。")
    if not is_dir and not registry.is_supported_file(name):
        raise ValidationError("不支持该文件扩展名。")
    return name


def resolve_doc_path(root_path, rel_path, must_exist=True, *, builtin=False):
    parts = require_string(rel_path, "相对路径").split("/")
    if ignored_file(rel_path, builtin):
        raise ValidationError("不允许访问内置启动脚本。")
    for part in parts:
        validate_component(part)
        if ignored_dir(part, builtin):
            raise ValidationError("不允许访问保留目录。")
    root = Path(root_path).resolve(strict=True)
    path = root
    for part in parts:
        path = path / part
        if path.is_symlink():
            raise ValidationError("不允许访问符号链接。")
    if not path.resolve(strict=False).is_relative_to(root):
        raise ValidationError("文件超出挂载目录。")
    if must_exist and not path.exists():
        raise NotFoundError("文件或目录不存在。")
    return path


def resolve_folder(root, rel, *, allow_top=False):
    """Require the tree's exact spelling, even on case-insensitive volumes."""
    if allow_top and rel == "":
        return Path(root["path"])
    path = resolve_doc_path(root["path"], rel, builtin=root["builtin"])
    if not path.is_dir():
        raise ValidationError("目标不是目录。")
    require_exact_path(root, path)
    return path


def require_exact_path(root, path):
    base = Path(root["path"])
    for name in path.relative_to(base).parts:
        if name not in os.listdir(base):
            raise ValidationError("路径大小写与磁盘不一致，请刷新工作区。")
        base /= name
