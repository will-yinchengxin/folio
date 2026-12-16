"""Document and directory operations with rollback and trash recovery."""
import base64
import ctypes
import errno
import hashlib
import logging
import os
import re
import shutil
import stat
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

from .fileio import _open_regular, atomic_write, check_version, decode, digest, encode, normalize, read_bytes
from .history import SnapshotStore, build_unified_diff, timestamp
from .registry import DEFAULT_REGISTRY
from .security import (
    ConflictError, ForbiddenError, NotFoundError, ValidationError,
    require_exact_path, require_string, resolve_doc_path, resolve_folder, root_online,
    validate_component, validate_entry_name,
)

LOG = logging.getLogger(__name__)


def _rename(source, dest):
    """Do not replace an entry created by another program after our preflight."""
    for parent in {source.parent, dest.parent}:
        if parent.resolve(strict=True) != parent:
            raise ValidationError("父目录已变化，请刷新工作区。")
    if dest.is_symlink() or dest.exists():
        raise ConflictError("已有同名文件或目录。")
    if source.is_symlink():
        raise ValidationError("不允许移动符号链接。")
    if sys.platform not in ("darwin", "linux"):
        return os.rename(source, dest)
    libc = ctypes.CDLL(None, use_errno=True)
    src, dst = os.fsencode(source), os.fsencode(dest)
    if sys.platform == "darwin":
        status = libc.renamex_np(src, dst, 0x04)  # RENAME_EXCL
    elif hasattr(libc, "renameat2"):
        status = libc.renameat2(-100, src, -100, dst, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        return os.rename(source, dest)
    if status:
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            raise ConflictError("已有同名文件或目录。")
        raise OSError(code, os.strerror(code))


def _walk_entries(folder):
    pending = [folder]
    while pending:
        current = pending.pop()
        if current.is_symlink():
            raise ValidationError("目录中含符号链接，请先移除链接。")
        for entry in current.iterdir():
            mode = entry.lstat().st_mode
            directory = stat.S_ISDIR(mode)
            if directory:
                pending.append(entry)
            elif not stat.S_ISREG(mode):
                raise ValidationError("目录中含符号链接或特殊文件，请先移除。")
            yield entry, directory


def _manifest(folder):
    manifest = {}
    for entry, directory in _walk_entries(folder):
        key = entry.relative_to(folder)
        if directory:
            manifest[key] = None
        else:
            sha = hashlib.sha256()
            with open(entry, "rb", opener=_open_regular) as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    sha.update(block)
            manifest[key] = sha.digest()
    return manifest


def _trash_directory(source, dest, rollback):
    try:
        _rename(source, dest)
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
    else:
        rollback.callback(_rename, dest, source)
        return None

    # Keep a reversible source until both the copy and workspace commit succeed.
    staged = Path(tempfile.mkdtemp(prefix=".workspace-", dir=source.parent))
    rollback.callback(staged.rmdir)
    original = staged / "source"
    _rename(source, original)
    rollback.callback(_rename, original, source)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        copy = Path(temp) / "copy"
        shutil.copytree(original, copy, symlinks=True)
        if _manifest(original) != _manifest(copy):
            raise ConflictError("回收站副本校验失败，已中止删除。")
        _rename(copy, dest)
        rollback.callback(shutil.rmtree, dest)
    return staged


class DocumentStorage:
    def __init__(self, workspace, registry=DEFAULT_REGISTRY):
        self.workspace = workspace
        self.registry = registry
        self.snapshots = SnapshotStore(workspace.base)

    def _root(self, root_id, write=False):
        root = self.workspace.get_root(root_id)
        if write and root["readOnly"]:
            raise ForbiddenError("目录为只读，禁止修改。")
        if not root_online(root):
            raise NotFoundError("挂载目录已离线。")
        return root

    def _locate(self, doc_id, *, write=False):
        root_id, separator, rel = require_string(doc_id, "文档 ID").partition(":")
        if not separator or not rel:
            raise ValidationError("文档 ID 必须包含目录 ID 和相对路径。")
        validate_component(root_id)
        root = self._root(root_id, write)
        path = resolve_doc_path(root["path"], rel, builtin=root["builtin"])
        fmt = self.registry.get_doc_type(path)
        if not fmt or not path.is_file():
            raise ValidationError("不是受支持的文档。")
        if write and not fmt.editable:
            raise ForbiddenError("此文档类型不可编辑。")
        return root, path, fmt

    def _describe(self, doc_id, raw, location):
        root, path, fmt = location
        return dict(docId=doc_id, rootId=root["id"], rootName=root["name"],
                    relPath=doc_id.split(":", 1)[1], name=path.name, ext=path.suffix.lower(),
                    kind=fmt.kind, readOnly=root["readOnly"] or not fmt.editable,
                    version=digest(raw), text=decode(raw), size=len(raw),
                    mtimeMs=path.stat().st_mtime_ns // 1_000_000)

    def read_document(self, doc_id):
        location = self._locate(doc_id)
        return self._describe(doc_id, read_bytes(location[1]), location)

    def read_image(self, doc_id, image_path):
        """Read a raster attachment below a Markdown file's directory, never via public GET."""
        root, path, fmt = self._locate(doc_id)
        if fmt.kind != "markdown":
            raise ValidationError("仅 Markdown 支持图片附件。")
        relative = require_string(image_path, "图片路径").removeprefix("./")
        image = resolve_doc_path(path.parent, relative, builtin=root["builtin"])
        suffix = image.suffix.lower()
        if suffix not in (".png", ".jpg", ".jpeg", ".gif", ".webp"):
            raise ValidationError("不支持此图片格式。")
        raw = read_bytes(image)
        mime = "jpeg" if suffix in (".jpg", ".jpeg") else suffix[1:]
        signatures = {"png": (b"\x89PNG\r\n\x1a\n",), "jpeg": (b"\xff\xd8\xff",),
                      "gif": (b"GIF87a", b"GIF89a"), "webp": (b"RIFF",)}
        if not raw.startswith(signatures[mime]) or (mime == "webp" and raw[8:12] != b"WEBP"):
            raise ValidationError("图片格式无效。")
        return "data:image/" + mime + ";base64," + base64.b64encode(raw).decode("ascii")

    def check_document(self, doc_id):
        try:
            doc = self.read_document(doc_id)
        except (NotFoundError, FileNotFoundError):
            return dict(docId=doc_id, version=None, mtimeMs=None, exists=False)
        return dict(docId=doc_id, version=doc["version"], mtimeMs=doc["mtimeMs"], exists=True)

    def _save(self, doc_id, version, make_new, confirm_empty):
        with self.workspace.lock:
            location = self._locate(doc_id, write=True)
            path = location[1]
            old = read_bytes(path)
            check_version(old, version)
            before = decode(old)
            new = make_new(old, before)
            if new != old:
                if before.strip() and not decode(new).strip() and confirm_empty is not True:
                    raise ValidationError("清空文档需要明确确认。")
                snapshot = self.snapshots.backup(doc_id, old)
                try:
                    atomic_write(path, new, old)
                except Exception:
                    snapshot.unlink(missing_ok=True)
                    raise
                self.snapshots.prune(doc_id)
            return self._describe(doc_id, new, location)

    def save_document(self, doc_id, version, text, confirm_empty=False):
        def make_new(old, before):
            return old if normalize(text) == before else encode(text, old)
        return self._save(doc_id, version, make_new, confirm_empty)

    def restore_document(self, doc_id, version, snapshot_id, confirm_empty=False):
        return self._save(doc_id, version, lambda *_: self.snapshots.read(doc_id, snapshot_id),
                          confirm_empty)

    def history(self, doc_id):
        self._locate(doc_id)
        return [dict(snapshotId=path.name, name=path.name, original=key == "original",
                     size=path.stat().st_size, mtimeMs=path.stat().st_mtime_ns // 1_000_000)
                for key, path in self.snapshots.entries(doc_id)]

    def preview(self, doc_id, snapshot_id):
        doc = self.read_document(doc_id)
        raw = self.snapshots.read(doc_id, snapshot_id)
        text = decode(raw)
        return dict(snapshotId=snapshot_id, version=digest(raw), text=text,
                    diff=build_unified_diff(doc["text"], text, doc["relPath"], snapshot_id))

    def diff(self, doc_id, draft_text):
        doc = self.read_document(doc_id)
        encode(draft_text)  # Apply the same encoding and size validation as save.
        return dict(docId=doc_id, version=doc["version"],
                    diff=build_unified_diff(doc["text"], normalize(draft_text), doc["relPath"], "草稿"))

    def _destination(self, root, parent, name, is_dir=False):
        require_string(name, "名称")
        if not is_dir and not Path(name).suffix:
            name += ".md"
        validate_entry_name(name, is_dir, self.registry)
        rel = name if parent == "" else require_string(parent, "父目录") + "/" + name
        path = resolve_doc_path(root["path"], rel, False, builtin=root["builtin"])
        if not path.parent.is_dir():
            raise ValidationError("目标父目录不存在。")
        if path.exists():
            raise ConflictError("已有同名文件或目录。")
        return rel, path

    def create_document(self, root_id, name, folder_path="", content=None):
        with self.workspace.lock:
            root = self._root(root_id, True)
            rel, path = self._destination(root, folder_path, name)
            fmt = self.registry.get_doc_type(path)
            raw = encode(fmt.default_template if content is None else content)
            atomic_write(path, raw, exclusive=True)
            return self._describe(f"{root_id}:{rel}", raw, (root, path, fmt))

    def create_folder(self, root_id, name, parent_path=""):
        with self.workspace.lock:
            root = self._root(root_id, True)
            rel, path = self._destination(root, parent_path, name, True)
            path.mkdir(mode=0o700)
            return rel

    def _relocate(self, source, dest, changes, *, case_only=False, document=None):
        original = source.lstat()
        with ExitStack() as rollback:
            histories = [(old, self.snapshots.migrate(old, new, rollback))
                         for old, new in changes.items()]
            if source.is_symlink() or not os.path.samestat(original, source.lstat()):
                raise ConflictError("源文件或目录已变化，请刷新工作区。")
            if case_only:
                if (source.parent.resolve(strict=True) != source.parent
                        or dest.is_symlink() or not source.samefile(dest)):
                    raise ConflictError("目标目录已变化。")
                os.rename(source, dest)
                rollback.callback(os.rename, dest, source)
            else:
                _rename(source, dest)
                rollback.callback(_rename, dest, source)
            # Read and validate before committing, so a read error also rolls back.
            doc = self.read_document(document) if document else None
            self.workspace.remap_refs(changes)
            rollback.pop_all()
        for old, sources in histories:
            self.snapshots.finish_migration(old, sources)
        return doc

    def rename_document(self, doc_id, new_name):
        with self.workspace.lock:
            root, path, _ = self._locate(doc_id, write=True)
            require_exact_path(root, path)
            parent = doc_id.split(":", 1)[1].rpartition("/")[0]
            rel, dest = self._destination(root, parent, new_name)
            new_id = root["id"] + ":" + rel
            return self._relocate(path, dest, {doc_id: new_id}, document=new_id)

    def move_document(self, doc_id, target_folder):
        with self.workspace.lock:
            root, path, _ = self._locate(doc_id, write=True)
            require_exact_path(root, path)
            dest = resolve_folder(root, target_folder, allow_top=True) / path.name
            if dest == path:
                return dict(doc=self.read_document(doc_id), oldDocId=doc_id, moved=False)
            new_id = root["id"] + ":" + dest.relative_to(root["path"]).as_posix()
            doc = self._relocate(path, dest, {doc_id: new_id}, document=new_id)
            return dict(doc=doc, oldDocId=doc_id, moved=True)

    def _inventory(self, root, path):
        docs = set()
        counts = dict(files=0, folders=0)
        for entry, directory in _walk_entries(path):
            counts["folders" if directory else "files"] += 1
            if not directory and self.registry.is_supported_file(entry):
                rel = entry.relative_to(root["path"]).as_posix()
                try:
                    rel.encode()
                except UnicodeEncodeError:
                    continue
                docs.add(root["id"] + ":" + rel)
        return docs, counts

    def _change_folder(self, root, source, dest, *, rename=False):
        old = source.relative_to(root["path"]).as_posix()
        new = dest.relative_to(root["path"]).as_posix()
        result = dict(oldFolderPath=old, folderPath=new, moved=old != new, movedDocs=[])
        if old == new:
            return result
        case_only = (rename and source.name.casefold() == dest.name.casefold()
                     and not dest.is_symlink() and dest.exists() and source.samefile(dest))
        if not case_only and (dest.is_symlink() or dest.exists()):
            raise ConflictError("已有同名文件或目录。")
        prefix = root["id"] + ":" + old + "/"
        replacement = root["id"] + ":" + new + "/"
        ids, _ = self._inventory(root, source)
        ids.update(self.workspace.referenced_docs(prefix))
        ids.update(self.snapshots.under(prefix))
        changes = {key: replacement + key[len(prefix):] for key in sorted(ids)}
        self._relocate(source, dest, changes, case_only=case_only)
        result["movedDocs"] = [dict(oldDocId=k, newDocId=v) for k, v in changes.items()]
        return result

    def rename_folder(self, root_id, folder_path, new_name):
        with self.workspace.lock:
            root = self._root(root_id, True)
            source = resolve_folder(root, folder_path)
            validate_entry_name(new_name, is_dir=True)
            dest = source.with_name(new_name)
            resolve_doc_path(root["path"], dest.relative_to(root["path"]).as_posix(),
                             False, builtin=root["builtin"])
            return self._change_folder(root, source, dest, rename=True)

    def move_folder(self, root_id, folder_path, target_folder):
        with self.workspace.lock:
            root = self._root(root_id, True)
            source = resolve_folder(root, folder_path)
            if target_folder == folder_path or (isinstance(target_folder, str)
                                                and target_folder.startswith(folder_path + "/")):
                raise ValidationError("不能将目录移动到自身或其子目录中。")
            parent = resolve_folder(root, target_folder, allow_top=True)
            return self._change_folder(root, source, parent / source.name)

    def inspect_folder(self, root_id, folder_path):
        root = self._root(root_id, True)
        ids, counts = self._inventory(root, resolve_folder(root, folder_path))
        return dict(documents=len(ids), **counts)

    def delete_folder(self, root_id, folder_path):
        with self.workspace.lock:
            root = self._root(root_id, True)
            source = resolve_folder(root, folder_path)
            original = source.lstat()
            ids, counts = self._inventory(root, source)
            ids.update(self.workspace.referenced_docs(root_id + ":" + folder_path + "/"))
            trash = resolve_doc_path(self.workspace.base, "backups/trash", False)
            trash.mkdir(mode=0o700, parents=True, exist_ok=True)
            safe = re.sub(r"[^\w.-]", "_", source.name).encode()[:220].decode("utf-8", "ignore")
            dest = trash / f"{timestamp()}_dir_{safe}"
            with ExitStack() as rollback:
                if not os.path.samestat(original, source.lstat()):
                    raise ConflictError("源目录已变化，请刷新工作区。")
                staged = _trash_directory(source, dest, rollback)
                self.workspace.remap_refs(dict.fromkeys(ids))
                rollback.pop_all()
            if staged:
                # The verified copy is committed. Never roll it back after partial cleanup.
                try:
                    shutil.rmtree(staged)
                except OSError as exc:
                    LOG.warning("回收站已备份，临时源目录未完全清理：%s", exc)
            return dict(deletedFolderPath=folder_path, deletedDocIds=sorted(ids),
                        trashName=dest.name, removedCount=counts)

    def delete_document(self, doc_id, version):
        with self.workspace.lock:
            _, path, _ = self._locate(doc_id, write=True)
            raw = read_bytes(path)
            check_version(raw, version)
            decode(raw)
            trash = resolve_doc_path(self.workspace.base, "backups/trash", False)
            trash.mkdir(mode=0o700, parents=True, exist_ok=True)
            safe = re.sub(r"[^\w.-]", "_", path.name).encode()[:220].decode("utf-8", "ignore")
            dest = trash / f"{timestamp()}_{safe}"
            atomic_write(dest, raw, exclusive=True)
            check_version(read_bytes(path), version)
            path.unlink()
            return dest.name
