"""Workspace operations and compatibility routes shared by HTTP clients."""
from .indexer import WorkspaceIndexer, iter_files
from .registry import DocRegistry
from .security import LEGACY_ID, NotFoundError, ValidationError
from .storage import DocumentStorage
from .workspace import WorkspaceManager, legacy_preferences


class WorkspaceService:
    def __init__(self, root_dir, registry=None):
        self.registry = registry or DocRegistry()
        self.manager = WorkspaceManager(root_dir)
        self.lock = self.manager.lock
        self.storage = DocumentStorage(self.manager, self.registry)
        self.indexer = WorkspaceIndexer(self.registry)

    def _tree(self):
        return self.indexer.build_tree(self.manager.roots)

    def _roots(self):
        tree = self._tree()
        roots = [dict(root, exists=node["exists"]) for root, node in zip(self.manager.roots, tree)]
        return dict(roots=roots, tree=tree)

    def bootstrap(self):
        view = self._roots()
        state = self.manager.workspace
        state["roots"] = view["roots"]
        types = [dict(kind=t.kind, label=t.label, extensions=t.extensions, editable=t.editable,
                      supportsSections=t.supports_sections, supportsReorder=t.supports_reorder,
                      defaultTemplate=t.default_template) for t in self.registry.list_doc_types()]
        preferred = state["preferences"]["lastDocId"]
        available = {node["docId"]: None for node in iter_files(view["tree"])}
        default = next((key for key in (preferred, LEGACY_ID) if key in available),
                       next(iter(available), None))
        return dict(workspace=state, tree=view["tree"], docTypes=types, defaultDocId=default)

    def list_history(self, doc_id):
        with self.lock:
            return self.storage.history(doc_id)

    def preview_snapshot(self, doc_id, snapshot_id):
        with self.lock:
            return self.storage.preview(doc_id, snapshot_id)

    def diff(self, doc_id, draft_text):
        with self.lock:
            return self.storage.diff(doc_id, draft_text)

    def dispatch(self, path, body):
        if not isinstance(body, dict):
            raise ValidationError("请求正文必须是 JSON 对象。")
        with self.lock:
            if path.startswith("/api/v1/"):
                return self._api(path[len("/api/v1/"):], body)
            return self._legacy(path, body)

    def _api(self, route, body):
        storage = self.storage
        doc_id = body.get("docId")
        root_id = body.get("rootId")
        if route == "bootstrap":
            return self.bootstrap()
        if route == "tree":
            return self._roots()
        if route == "roots/add":
            root = self.manager.add_root(body["path"], body.get("name"), body.get("readOnly", False))
            return dict(root=root, **self._roots())
        if route == "roots/remove":
            self.manager.remove_root(root_id)
            return self._roots()
        if route == "prefs/update":
            return dict(workspace=self.manager.update_prefs(body))
        if route == "search":
            return self.indexer.search_workspace(self.manager.roots, body["query"], root_id,
                                                 body.get("kind"), body.get("ext"))
        if route == "doc/read":
            if "imagePath" in body:
                return dict(image=storage.read_image(doc_id, body["imagePath"]))
            doc = storage.read_document(doc_id)
            return dict(doc=doc, docPrefs=self.manager.workspace["docPrefs"].get(doc_id, {}))
        if route == "doc/check":
            return storage.check_document(doc_id)
        if route == "doc/save":
            return dict(doc=storage.save_document(doc_id, body["version"], body["text"],
                                                  body.get("confirmEmpty", False)))
        if route == "doc/create":
            doc = storage.create_document(root_id, body["name"], body.get("folderPath", ""),
                                          body.get("content"))
            return dict(doc=doc, tree=self._tree())
        if route == "doc/folder":
            rel = storage.create_folder(root_id, body["name"], body.get("parentPath", ""))
            return dict(folderPath=rel, tree=self._tree())
        if route == "doc/rename":
            doc = storage.rename_document(doc_id, body["newName"])
            return dict(doc=doc, oldDocId=doc_id, tree=self._tree())
        if route in ("doc/move", "folder/move", "folder/rename", "folder/delete", "folder/inspect"):
            if "targetRootId" in body:
                raise ValidationError("仅支持在同一知识库内移动。")
            folder = body.get("folderPath")
            if route == "folder/inspect":
                return storage.inspect_folder(root_id, folder)
            if route == "doc/move":
                result = storage.move_document(doc_id, body["targetFolder"])
            elif route == "folder/move":
                result = storage.move_folder(root_id, folder, body["targetFolder"])
            elif route == "folder/rename":
                result = storage.rename_folder(root_id, folder, body["newName"])
            else:
                result = storage.delete_folder(root_id, folder)
            return dict(result, tree=self._tree())
        if route == "doc/delete":
            trash = storage.delete_document(doc_id, body["version"])
            return dict(deletedDocId=doc_id, trashName=trash, tree=self._tree())
        if route == "doc/history":
            return dict(docId=doc_id, snapshots=self.list_history(doc_id))
        if route == "doc/preview":
            return self.preview_snapshot(doc_id, body["snapshotId"])
        if route == "doc/diff":
            return self.diff(doc_id, body["draftText"])
        if route == "doc/restore":
            return dict(doc=storage.restore_document(doc_id, body["version"], body["snapshotId"],
                                                     body.get("confirmEmpty", False)))
        raise NotFoundError("接口不存在。")

    def _legacy(self, path, body):
        """Keep the original page functional without ever writing settings.json."""
        if path == "/read":
            doc = self.storage.read_document(LEGACY_ID)
            state = self.manager.workspace
            prefs = state["docPrefs"].get(LEGACY_ID, {})
            doc["settings"] = dict(theme=state["preferences"]["theme"], stars=prefs.get("stars", []),
                                   recent=prefs.get("recentSections", []))
            if prefs.get("originalOrder"):
                doc["settings"]["originalOrder"] = prefs["originalOrder"]
            return doc
        if path == "/settings":
            self.manager.update_prefs(legacy_preferences(body))
            return {}
        if path == "/history":
            return [item["snapshotId"] for item in self.storage.history(LEGACY_ID)]
        if path == "/preview":
            return self.storage.preview(LEGACY_ID, body["name"])
        if path == "/check":
            return self.storage.check_document(LEGACY_ID)
        if path == "/save":
            if "restore" in body:
                return self.storage.restore_document(LEGACY_ID, body["version"], body["restore"],
                                                     body.get("confirmEmpty", False))
            return self.storage.save_document(LEGACY_ID, body["version"], body["text"],
                                              body.get("confirmEmpty", False))
        raise NotFoundError("接口不存在。")
