"""Versioned workspace configuration. Publish changes only after persistence."""
import hashlib
import json
import logging
import re
import threading
from copy import deepcopy
from pathlib import Path

from .security import (
    LEGACY_ID, DANGEROUS_ROOTS, ConflictError, ForbiddenError, NotFoundError,
    ValidationError, WorkspaceError, require_string, resolve_doc_path, validate_mount_path,
)
from .fileio import MAX_BYTES, atomic_write, read_bytes

LOG = logging.getLogger(__name__)


def _read_config(path):
    value = json.loads(read_bytes(path))
    # Reject lone surrogates and non-finite numbers before they reach an HTTP reply.
    json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    return value


def _string_list(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _validate_prefs(prefs):
    if not isinstance(prefs, dict):
        raise ValidationError("偏好必须是对象。")
    for key in ("stars", "recentSections", "originalOrder"):
        if key in prefs and not _string_list(prefs[key]):
            raise ValidationError("章节偏好必须是字符串数组。")


def legacy_preferences(settings):
    if not isinstance(settings, dict):
        raise ValidationError("旧偏好格式无效。")
    prefs = {key: settings.get(old, []) for key, old in (
        ("stars", "stars"), ("recentSections", "recent"), ("originalOrder", "originalOrder")
    )}
    _validate_prefs(prefs)
    return {"preferences": {"theme": require_string(settings.get("theme", "auto"), "主题")},
            "docId": LEGACY_ID, "docPrefs": prefs}


class WorkspaceManager:
    def __init__(self, root_dir):
        self.base = Path(root_dir).resolve(strict=True)
        self.lock = threading.RLock()
        self._state = self._load()
        if self._state["separateNotes"]:
            notes = resolve_doc_path(self.base, "notes", False)
            notes.mkdir(mode=0o700, exist_ok=True)

    def _defaults(self, *, separate_notes=False):
        # Older configurations use project-relative IDs. Never silently rebase them.
        folder = self.base / "notes" if separate_notes else self.base
        return {
            "schemaVersion": 2, "separateNotes": separate_notes,
            "roots": [{"id": "default", "name": "本地知识库", "path": str(folder),
                       "builtin": True, "readOnly": False}],
            "preferences": {"theme": "auto", "fontSize": "md", "contentWidth": "comfortable",
                            "sidebarWidth": 268, "outlineOpen": True, "lastDocId": None if separate_notes else LEGACY_ID},
            "starredDocs": [], "recentDocs": [], "docPrefs": {},
        }

    def _load(self):
        separate = False
        state = self._defaults()
        try:
            config = resolve_doc_path(self.base, "data/workspace.json", False)
            if config.exists():
                raw = _read_config(config)
                if (not isinstance(raw, dict) or raw.get("schemaVersion") != 2
                        or not isinstance(raw.get("roots"), list)
                        or not isinstance(raw.get("docPrefs"), dict)):
                    raise ValidationError("工作区结构无效。")
                separate = raw.get("separateNotes") is True
                state = self._defaults(separate_notes=separate)
                for root in raw["roots"]:
                    if not isinstance(root, dict):
                        raise ValidationError("挂载配置无效。")
                    if root.get("id") == "default":
                        # Only the display name is configurable. Keep the injected base and flags.
                        if "name" in root:
                            state["roots"][0]["name"] = require_string(root["name"], "目录名")
                        continue
                    path = Path(require_string(root.get("path"), "路径"))
                    if (not re.fullmatch(r"root_(?:[a-f0-9]{8}|tip)", require_string(root.get("id"), "目录 ID"))
                            or not path.is_absolute() or ".." in path.parts
                            or str(path).casefold() in DANGEROUS_ROOTS
                            or not isinstance(root.get("readOnly"), bool)):
                        raise ValidationError("挂载配置无效。")
                    self._check_root(state, path, root["id"], root["readOnly"])
                    state["roots"].append(dict(id=root["id"], path=str(path), builtin=False,
                                               name=require_string(root.get("name"), "目录名"),
                                               readOnly=root["readOnly"]))
                for doc_id, prefs in raw["docPrefs"].items():
                    _validate_prefs(prefs)
                    state["docPrefs"][doc_id] = prefs
                self._patch(state, {k: raw[k] for k in ("preferences", "starredDocs", "recentDocs")})
                return state
            old = resolve_doc_path(self.base, "data/settings.json", False)
            if old.exists():
                self._patch(state, legacy_preferences(_read_config(old)))
            elif not (self.base / LEGACY_ID.partition(":")[2]).exists():
                state = self._defaults(separate_notes=True)
        except (OSError, ValueError, KeyError, RecursionError, WorkspaceError) as exc:
            LOG.warning("工作区配置读取失败，使用默认配置：%s", exc)
            return self._defaults(separate_notes=separate or (self.base / "notes").is_dir())
        try:
            self._persist(state)
        except (OSError, WorkspaceError) as exc:
            LOG.warning("暂时无法写入工作区配置：%s", exc)
        return state

    def _persist(self, state):
        config = resolve_doc_path(self.base, "data/workspace.json", False)
        config.parent.mkdir(mode=0o700, exist_ok=True)
        raw = json.dumps(state, ensure_ascii=False, indent=2, allow_nan=False).encode()
        if len(raw) > MAX_BYTES:
            raise ValidationError("工作区配置不能超过 16 MiB。")
        atomic_write(config, raw)

    def _commit(self, state):
        self._persist(state)
        self._state = state
        return deepcopy(state)

    @property
    def workspace(self):
        with self.lock:
            return deepcopy(self._state)

    @property
    def roots(self):
        with self.lock:
            return deepcopy(self._state["roots"])

    def get_root(self, root_id):
        require_string(root_id, "目录 ID")
        for root in self.roots:
            if root["id"] == root_id:
                return root
        raise NotFoundError("找不到该挂载目录。")

    def _check_root(self, state, path, root_id, read_only):
        if state["separateNotes"] and path.is_relative_to(self.base):
            raise ForbiddenError("不能挂载 Folio 项目内部目录。")
        for root in state["roots"]:
            other = Path(root["path"])
            try:
                same = path.samefile(other)
            except OSError:
                same = False  # An offline root still owns its configured path and ID.
            if same or path == other or root_id == root["id"]:
                raise ConflictError("目录已挂载或目录 ID 重复。")
            if path.is_relative_to(other) or other.is_relative_to(path):
                if root["builtin"] or root["readOnly"] != read_only:
                    raise ForbiddenError("挂载路径与内置目录或不同权限的目录重叠。")

    def add_root(self, path, name=None, read_only=False):
        path = validate_mount_path(path)
        if not isinstance(read_only, bool):
            raise ValidationError("只读标记必须是布尔值。")
        root_id = "root_" + hashlib.sha256(str(path).encode()).hexdigest()[:8]
        root = dict(id=root_id, path=str(path), builtin=False, readOnly=read_only,
                    name=path.name if name is None else require_string(name, "目录名").strip())
        with self.lock:
            state = self.workspace
            self._check_root(state, path, root_id, read_only)
            state["roots"].append(root)
            self._commit(state)
            return root.copy()

    def remove_root(self, root_id):
        with self.lock:
            if self.get_root(root_id)["builtin"]:
                raise ForbiddenError("不能移除内置目录。")
            state = self.workspace
            state["roots"] = [r for r in state["roots"] if r["id"] != root_id]
            return self._commit(state)["roots"]

    @staticmethod
    def _patch(state, patch):
        if not isinstance(patch, dict) or set(patch) - {
                "preferences", "starredDocs", "recentDocs", "docId", "docPrefs"}:
            raise ValidationError("偏好更新字段无效。")
        if "preferences" in patch:
            prefs = patch["preferences"]
            if not isinstance(prefs, dict):
                raise ValidationError("全局偏好必须是对象。")
            for key in ("theme", "fontSize", "contentWidth", "lastDocId"):
                if key in prefs and not (key == "lastDocId" and prefs[key] is None):
                    require_string(prefs[key], key)
            if "outlineOpen" in prefs and not isinstance(prefs["outlineOpen"], bool):
                raise ValidationError("大纲显示状态必须是布尔值。")
            if "sidebarWidth" in prefs and type(prefs["sidebarWidth"]) not in (int, float):
                raise ValidationError("侧栏宽度必须是数字。")
            state["preferences"].update(prefs)
        for key in ("starredDocs", "recentDocs"):
            if key in patch:
                if not _string_list(patch[key]):
                    raise ValidationError("文档列表必须是字符串数组。")
                state[key] = patch[key]
        if "docPrefs" in patch:
            doc_id = require_string(patch.get("docId"), "文档 ID")
            _validate_prefs(patch["docPrefs"])
            state["docPrefs"].setdefault(doc_id, {}).update(patch["docPrefs"])

    def update_prefs(self, patch):
        with self.lock:
            state = self.workspace
            self._patch(state, deepcopy(patch))
            return self._commit(state)

    def referenced_docs(self, prefix):
        with self.lock:
            state = self._state
            ids = set(state["docPrefs"]).union(state["starredDocs"], state["recentDocs"])
            ids.add(state["preferences"]["lastDocId"])
            return {key for key in ids if key and key.startswith(prefix)}

    def remap_refs(self, changes):
        """Commit the entire subtree in one write. None means removal."""
        with self.lock:
            state = self.workspace
            prefs = state["docPrefs"]
            for old, new in changes.items():
                if old in prefs:
                    value = prefs.pop(old)
                    if new is not None:
                        prefs[new] = value
            for key in ("starredDocs", "recentDocs"):
                mapped = (changes.get(item, item) for item in state[key])
                state[key] = list(dict.fromkeys(item for item in mapped if item is not None))
            last = state["preferences"]["lastDocId"]
            state["preferences"]["lastDocId"] = changes.get(last, last)
            self._commit(state)
