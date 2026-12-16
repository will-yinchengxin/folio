"""Snapshot retention, migration and line-level diffs."""
import difflib
import json
import logging
import os
import re
from datetime import datetime

from .fileio import atomic_write, decode, digest, read_bytes
from .security import LEGACY_ID, ConflictError, ValidationError, resolve_doc_path

LOG = logging.getLogger(__name__)
STAMP = re.compile(r"[0-9]{8}_[0-9]{6}_[0-9]{6}")


def timestamp():
    return datetime.now().strftime("%Y%m%d_%H%M%S_%f")


def build_unified_diff(old_text, new_text, from_label, to_label):
    result = dict(hasChanges=old_text != new_text, added=0, removed=0, hunks=[])
    raw = []
    changes = difflib.unified_diff(old_text.splitlines(True), new_text.splitlines(True),
                                   from_label, to_label)
    for index, part in enumerate(changes):
        raw.append(part)
        if not part.endswith("\n"):
            raw.append("\n\\ No newline at end of file\n")
        if index < 2:
            continue
        if part.startswith("@@"):
            old, new = map(int, re.match(r"@@ -(\d+)(?:,\d+)? \+(\d+)", part).groups())
            lines = []
            result["hunks"].append(dict(header=part.rstrip("\n"), lines=lines))
            continue
        kind = {" ": "context", "+": "add", "-": "del"}[part[0]]
        lines.append(dict(type=kind, oldLine=None if kind == "add" else old,
                          newLine=None if kind == "del" else new, text=part[1:].rstrip("\n")))
        result["added"] += kind == "add"
        result["removed"] += kind == "del"
        old += kind != "add"
        new += kind != "del"
    result["raw"] = "".join(raw)
    return result


class SnapshotStore:
    def __init__(self, base):
        self.base = base

    def directory(self, doc_id):
        rel = "backups"
        if doc_id != LEGACY_ID:
            rel += "/docs/" + digest(doc_id.encode())[:16]
        return resolve_doc_path(self.base, rel, False)

    @staticmethod
    def filename(doc_id, key):
        return f"kiwear_{key}.txt" if doc_id == LEGACY_ID else f"{key}.bak"

    def entries(self, doc_id):
        folder = self.directory(doc_id)
        if not folder.exists():
            return []
        entries = []
        for path in folder.iterdir():
            key = path.stem.removeprefix("kiwear_") if doc_id == LEGACY_ID else path.stem
            if ((key == "original" or STAMP.fullmatch(key))
                    and path.name == self.filename(doc_id, key)
                    and not path.is_symlink() and path.is_file()):
                entries.append((key, path))
        return sorted(entries, key=lambda pair: "" if pair[0] == "original" else pair[0], reverse=True)

    def read(self, doc_id, snapshot_id):
        for _, path in self.entries(doc_id):
            if path.name == snapshot_id:
                raw = read_bytes(path)
                decode(raw)
                return raw
        raise ValidationError("历史版本不存在或名称无效。")

    def prepare(self, doc_id):
        folder = self.directory(doc_id)
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        if doc_id != LEGACY_ID:
            meta = dict(docId=doc_id, relPath=doc_id.split(":", 1)[1])
            path = folder / "meta.json"
            raw = json.dumps(meta, ensure_ascii=False).encode()
            if not path.exists():
                atomic_write(path, raw, exclusive=True)
            elif json.loads(read_bytes(path)) != meta:
                raise ConflictError("备份目录已属于其他文档。")
        return folder

    def backup(self, doc_id, old):
        folder = self.prepare(doc_id)
        original = folder / self.filename(doc_id, "original")
        if original.is_symlink():
            raise ValidationError("原始备份不能是符号链接。")
        if not original.exists():
            atomic_write(original, old, exclusive=True)
        path = folder / self.filename(doc_id, timestamp())
        atomic_write(path, old, exclusive=True)
        return path

    def prune(self, doc_id):
        try:
            daily = [path for key, path in self.entries(doc_id) if key != "original"]
            for path in daily[50:]:
                path.unlink()
        except OSError as exc:
            LOG.warning("旧快照清理失败：%s", exc)

    def under(self, prefix):
        """Also find histories whose documents were removed outside the app."""
        base = resolve_doc_path(self.base, "backups/docs", False)
        if not base.exists():
            return
        for folder in base.iterdir():
            if (not re.fullmatch("[a-f0-9]{16}", folder.name) or folder.is_symlink()
                    or not folder.is_dir()):
                continue
            meta = folder / "meta.json"
            if not meta.is_file() or meta.is_symlink():
                continue
            try:
                info = json.loads(read_bytes(meta))
            except (ValueError, ValidationError):
                continue
            key = info.get("docId") if isinstance(info, dict) else None
            if isinstance(key, str) and key.startswith(prefix) and self.directory(key) == folder:
                yield key

    def migrate(self, old, new, rollback):
        """Stage snapshot links, leaving source history intact until commit."""
        entries = self.entries(old)
        if self.entries(new):
            raise ConflictError("目标名称已有历史版本，无法合并。")
        if not entries:
            return
        target = self.directory(new)
        if new != LEGACY_ID:
            if not target.exists():
                target.mkdir(mode=0o700, parents=True)
                rollback.callback(target.rmdir)
            meta = target / "meta.json"
            if not meta.exists() and not meta.is_symlink():
                rollback.callback(meta.unlink, missing_ok=True)
        self.prepare(new)
        for key, path in entries:
            dest = target / self.filename(new, key)
            os.link(path, dest)
            rollback.callback(dest.unlink)
        return [p for _, p in entries]

    def finish_migration(self, old, sources):
        if not sources:
            return
        try:
            for path in sources:
                path.unlink()
            if old != LEGACY_ID:
                folder = self.directory(old)
                (folder / "meta.json").unlink(missing_ok=True)
                folder.rmdir()
        except OSError as exc:
            LOG.warning("旧备份目录未完全清理：%s", exc)
