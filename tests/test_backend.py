"""Every writable path, including the HTTP server's base, is a temporary fixture."""
import errno
import hashlib
import http.client
import json
import os
import runpy
import shutil
import stat
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO, StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from app.backend.indexer import WorkspaceIndexer, iter_files
from app.backend.registry import DocRegistry, DocType, get_doc_type, is_supported_file, list_doc_types
from app.backend.security import (
    LEGACY_ID, ConflictError, ValidationError, resolve_doc_path, validate_entry_name, validate_mount_path,
)
from app.backend.server import Handler, WorkspaceService, create_server
from app.backend.fileio import MAX_BYTES, atomic_write
from app.backend.history import build_unified_diff
from app.backend.storage import _rename
from app.backend.workspace import WorkspaceManager

OLD_NAME = "kiwear_20261212_115959_000123.txt"
ORIGINAL = "kiwear_original.txt"
SETTINGS = dict(theme="dark", stars=["星|1"], recent=["最近|1"], originalOrder=["初始|1"])
CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "project"
        self.ext = self.base / "external"
        self.ext.mkdir()
        self.root.mkdir()
        self.app = self.root / "app"
        self.app.mkdir()
        self.archive = self.root / "backups"
        self.archive.mkdir()
        (self.root / "data").mkdir()
        self.config = self.root / "data/workspace.json"
        self.settings = self.root / "data/settings.json"
        self.settings.write_bytes(json.dumps(SETTINGS).encode())
        self.note = self.root / "kiwear.txt"
        self.note.write_bytes("######## 初始 ########\n页面内容\n".encode())
        (self.archive / ORIGINAL).write_bytes(b"first\n")
        (self.archive / OLD_NAME).write_bytes(b"old\n")
        (self.app / "index.html").write_bytes(b'<meta name="kiwear-token" content="__TOKEN__">')
        (self.app / "app.js").write_bytes(b"legacy")
        (self.app / "style.css").write_bytes(b"body{}")


class EngineTests(Fixture):
    def test_cli_entrypoint(self):
        entry = Path(__file__).resolve().parents[1] / "app/server.py"
        for args, port in (([], 18761), (["12345"], 12345), (["--no-browser"], 18761), (["0"], 0)):
            with patch("app.backend.server.__file__", str(self.app / "backend/server.py")), \
                    patch("app.backend.server.create_server") as factory, \
                    patch("app.backend.server.os.umask"), patch("webbrowser.open") as launch, \
                    patch.object(sys, "argv", [str(entry)] + args), patch.object(sys, "path", sys.path[:]), \
                    patch("sys.stdout", new_callable=StringIO):
                runpy.run_path(str(entry), run_name="__main__")
                factory.assert_called_once_with(self.root, port)
                server = factory.return_value.__enter__.return_value
                server.serve_forever.assert_called_once_with()
                if args:
                    launch.assert_not_called()
                else:
                    launch.assert_called_once_with(server.origin)

    def test_registry_extension_and_injection(self):
        self.assertEqual(get_doc_type(".MD"), get_doc_type(Path("x.mdx")))
        self.assertTrue(get_doc_type("abc.TXT").supports_reorder)
        self.assertFalse(get_doc_type(".toml").supports_sections)
        self.assertFalse(is_supported_file("image.png"))
        self.assertEqual(len(list_doc_types()), 3)
        custom = DocType("custom", "自定义", (".xyz",), True, False, False, "模板")
        service = WorkspaceService(self.root, DocRegistry([custom]))
        doc = service.storage.create_document("default", "x.xyz")
        self.assertEqual(doc["text"], "模板")
        self.assertEqual(service.bootstrap()["tree"][0]["fileCount"], 1)

    def test_names_and_mount_guards(self):
        for name in ("", ".", "..", ".abc", "a/b", "a\\b", "a\0b", "x\nb", "a..b", "C:\\foo"):
            with self.subTest(name=name), self.assertRaises(ValidationError):
                validate_entry_name(name, is_dir=True)
        for name in ("x", "x.exe", "x.png", "x.bin"):
            with self.assertRaises(ValidationError):
                validate_entry_name(name)
        for path in ("/", "/System", "/Library", "/usr", "/etc", "/bin", "/sbin", "/var",
                     "/private", "/Volumes", "/dev", "/proc", self.note, self.base / "missing"):
            with self.subTest(path=path), self.assertRaises(ValidationError):
                validate_mount_path(path)
        with patch.dict(os.environ, HOME=str(self.base)):
            self.assertEqual(validate_mount_path("~/external"), self.ext)

    def test_atomic_failure_cleanup_and_symlink(self):
        before = self.note.read_bytes()
        with self.assertRaises(ConflictError):
            atomic_write(self.note, b"new", b"stale")
        for operation in ("fsync", "replace"):
            with patch("app.backend.fileio.os." + operation, side_effect=OSError):
                with self.assertRaises(OSError):
                    atomic_write(self.note, b"new", before)
            self.assertEqual(before, self.note.read_bytes())
            self.assertFalse(list(self.root.glob(".workspace-*")))
        link = self.root / "alias.txt"
        link.symlink_to(self.note)
        with self.assertRaises(ValidationError):
            atomic_write(link, b"x", before)
        with self.assertRaises(ValidationError):
            resolve_doc_path(self.root, link.name)
        self.assertEqual(before, self.note.read_bytes())

    def test_corrupt_config_and_settings(self):
        for path, bad in ((self.settings, b"["), (self.config, b"{"), (self.config, b"[]"),
                          (self.config, b'{"schemaVersion":2,"roots":[{}],"docPrefs":{}}')):
            path.write_bytes(bad)
            with self.assertLogs("app.backend.workspace", level="WARNING"):
                service = WorkspaceService(self.root)
            state = service.bootstrap()["workspace"]
            self.assertEqual(state["preferences"]["theme"], "auto")
            self.assertEqual(state["docPrefs"], {})
            self.assertEqual(service.storage.read_document(LEGACY_ID)["text"], self.note.read_text())
            self.assertEqual(path.read_bytes(), bad)

    def test_config_and_archive_symlinks(self):
        self.config.symlink_to(self.ext / "target.json")
        with self.assertLogs("app.backend.workspace", level="WARNING"):
            service = WorkspaceService(self.root)
        with self.assertRaises(ValidationError):
            service.manager.update_prefs({"preferences": {"theme": "light"}})
        (self.archive / "docs").symlink_to(self.ext, target_is_directory=True)
        doc = service.storage.create_document("default", "test.md", content="old")
        with self.assertRaises(ValidationError):
            service.storage.save_document(doc["docId"], doc["version"], "new")
        self.assertEqual(list(self.ext.iterdir()), [])
        self.assertEqual((self.root / "test.md").read_text(), "old")

    def test_atomic_preference_patches(self):
        manager = WorkspaceManager(self.root)
        def update(index):
            manager.update_prefs({"docId": LEGACY_ID, "docPrefs": {str(index): index}})
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(update, range(12)))
        state = WorkspaceManager(self.root).workspace
        self.assertEqual(state, manager.workspace)
        self.assertTrue(all(state["docPrefs"][LEGACY_ID][str(i)] == i for i in range(12)))
        with patch("app.backend.workspace.atomic_write", side_effect=OSError):
            with self.assertRaises(OSError):
                manager.update_prefs({"preferences": {"theme": "auto"}})
        self.assertEqual(state, manager.workspace)

    def test_rename_failure_rollback(self):
        storage = WorkspaceService(self.root).storage
        doc = storage.create_document("default", "first.md", content="before")
        storage.save_document(doc["docId"], doc["version"], "after")
        with patch("app.backend.workspace.atomic_write", side_effect=OSError):
            with self.assertRaises(OSError):
                storage.rename_document(doc["docId"], "second.md")
        self.assertEqual((self.root / "first.md").read_text(), "after")
        self.assertFalse((self.root / "second.md").exists())
        self.assertFalse(storage.snapshots.directory("default:second.md").exists())
        self.assertEqual(len(storage.history(doc["docId"])), 2)
        storage.rename_document(doc["docId"], "second.md")
        self.assertEqual(len(storage.history("default:second.md")), 2)

    def test_legacy_rename_round_trip(self):
        storage = WorkspaceService(self.root).storage
        doc = storage.rename_document(LEGACY_ID, "moved.txt")
        self.assertEqual(storage.preview(doc["docId"], "original.bak")["text"], "first\n")
        storage.rename_document(doc["docId"], "kiwear.txt")
        self.assertEqual(storage.preview(LEGACY_ID, OLD_NAME)["text"], "old\n")
        self.assertEqual(storage.workspace.workspace["preferences"]["lastDocId"], LEGACY_ID)

    def test_subtree_rollback_and_snapshot_collision(self):
        storage = WorkspaceService(self.root).storage
        storage.create_folder("default", "A")
        originals = []
        for name in ("a", "b"):
            doc = storage.create_document("default", name, "A", "v1")
            storage.save_document(doc["docId"], doc["version"], "v2")
            originals.append(doc["docId"])
        state = storage.workspace.update_prefs(dict(starredDocs=originals))
        with patch("app.backend.workspace.atomic_write", side_effect=OSError):
            for operation in (lambda: storage.rename_folder("default", "A", "B"),
                              lambda: storage.delete_folder("default", "A"),
                              lambda: storage.move_document(LEGACY_ID, "A")):
                with self.assertRaises(OSError):
                    operation()
                self.assertEqual(storage.workspace.workspace, state)
                self.assertEqual(WorkspaceManager(self.root).workspace, state)
                self.assertFalse((self.root / "B").exists())
                self.assertEqual(len(storage.history(LEGACY_ID)), 2)
                for key in originals:
                    self.assertEqual(storage.read_document(key)["text"], "v2")
                    self.assertEqual(len(storage.history(key)), 2)
                    self.assertFalse(storage.snapshots.directory(key.replace(":A/", ":B/")).exists())
        self.assertFalse(list((self.archive / "trash").iterdir()))
        storage.snapshots.backup("default:B/b.md", b"other")
        with self.assertRaises(ConflictError):
            storage.rename_folder("default", "A", "B")
        self.assertFalse(storage.snapshots.directory("default:B/a.md").exists())
        self.assertEqual(storage.snapshots.read("default:B/b.md", "original.bak"), b"other")
        self.assertEqual(len(storage.history(originals[0])), 2)

    def test_subtree_includes_truncated_and_history_only_docs(self):
        service = WorkspaceService(self.root)
        service.indexer.max_files = 1
        storage = service.storage
        storage.create_folder("default", "old")
        for name in ("one.md", "two.md", "missing.md"):
            doc = storage.create_document("default", name, "old", "before")
            storage.save_document(doc["docId"], doc["version"], "after")
        (self.root / "old/missing.md").unlink()
        self.assertTrue(service.bootstrap()["tree"][0]["truncated"])
        result = service.dispatch("/api/v1/folder/rename", dict(rootId="default", folderPath="old", newName="new"))
        self.assertEqual(len(result["movedDocs"]), 3)
        for item in result["movedDocs"]:
            self.assertFalse(storage.snapshots.directory(item["oldDocId"]).exists())
            self.assertEqual(storage.snapshots.read(item["newDocId"], "original.bak"), b"before")

    @unittest.skipUnless(sys.platform in ("darwin", "linux"), "requires exclusive native rename")
    def test_concurrent_destination_does_not_overwrite(self):
        source, dest = self.root / "source.md", self.root / "target.md"
        source.write_bytes(b"original")
        exists = Path.exists

        def create_after_check(path):
            present = exists(path)
            if path == dest and not present:
                dest.write_bytes(b"concurrent")
            return present

        with patch.object(Path, "exists", create_after_check), self.assertRaises(ConflictError):
            _rename(source, dest)
        self.assertEqual(source.read_bytes(), b"original")
        self.assertEqual(dest.read_bytes(), b"concurrent")

    def test_cross_device_trash_verification_and_rollback(self):
        storage = WorkspaceService(self.root).storage
        rid = storage.workspace.add_root(self.ext)["id"]
        folder = self.ext / "images"
        folder.mkdir()
        (folder / "empty").mkdir()
        image = folder / "photo.jpg"
        image.write_bytes(b"image")
        copytree = shutil.copytree

        def move(src, dest):
            if src == folder and dest.parent == self.archive / "trash":
                raise OSError(errno.EXDEV, "different volumes")
            return _rename(src, dest)

        def corrupt(src, dest, *args, **kwargs):
            copytree(src, dest, *args, **kwargs)
            if Path(src).name == "source":
                (dest / "photo.jpg").write_bytes(b"wrong")

        with patch("app.backend.storage._rename", side_effect=move):
            with patch("app.backend.storage.shutil.copytree", side_effect=corrupt), self.assertRaises(ConflictError):
                storage.delete_folder(rid, "images")
            with patch("app.backend.workspace.atomic_write", side_effect=OSError), self.assertRaises(OSError):
                storage.delete_folder(rid, "images")
            self.assertFalse(list((self.archive / "trash").iterdir()))
            self.assertEqual(image.read_bytes(), b"image")
            result = storage.delete_folder(rid, "images")
        self.assertFalse(list(self.ext.iterdir()))
        copy = self.archive / "trash" / result["trashName"]
        self.assertTrue((copy / "empty").is_dir())
        self.assertEqual((copy / "photo.jpg").read_bytes(), b"image")

    def test_retention_and_isolation(self):
        storage = WorkspaceService(self.root).storage
        for doc in (storage.read_document(LEGACY_ID), storage.create_document("default", "x.md")):
            doc_id = doc["docId"]
            folder = storage.snapshots.prepare(doc_id)
            for i in range(52):
                name = storage.snapshots.filename(doc_id, f"20200101_000000_{i:06}")
                (folder / name).write_bytes(b"history")
            storage.save_document(doc_id, doc["version"], "saved")
            history = storage.history(doc_id)
            self.assertEqual(len(history), 51)
            self.assertTrue(history[-1]["original"])
            self.assertFalse(any("20200101_000000_000000" in s["name"] for s in history))
        self.assertEqual((self.archive / ORIGINAL).read_bytes(), b"first\n")
        self.assertEqual(storage.preview("default:x.md", "original.bak")["text"], "")
        with self.assertRaises(ValidationError):
            storage.preview("default:x.md", OLD_NAME)

    def test_diff_hunks_and_line_numbers(self):
        before = "++ start\n" + "equal\n" * 10 + "old"
        after = "-- start\n" + "equal\n" * 10 + "new\n"
        diff = build_unified_diff(before, after, "from", "to")
        self.assertEqual((diff["added"], diff["removed"], len(diff["hunks"])), (2, 2, 2))
        self.assertTrue(diff["raw"].startswith("--- from\n+++ to\n@@"))
        self.assertIn("No newline at end of file", diff["raw"])
        deleted, added, context = diff["hunks"][0]["lines"][:3]
        self.assertEqual(deleted, dict(type="del", text="++ start", oldLine=1, newLine=None))
        self.assertEqual(added, dict(type="add", text="-- start", oldLine=None, newLine=1))
        self.assertEqual(context["oldLine"], 2)
        self.assertEqual(diff["hunks"][1]["lines"][-1]["newLine"], 12)
        self.assertFalse(build_unified_diff("x", "x", "a", "b")["hasChanges"])

    def test_launchers_hidden_only_at_builtin_top(self):
        nested = self.root / "scripts"
        nested.mkdir()
        names = ("start_folio.sh", "start_kiwear.sh", "打开知识库.command")
        for folder in (self.root, nested, self.ext):
            for name in names:
                (folder / name).write_text("echo old")
        (self.root / "other.sh").write_text("echo other")
        service = WorkspaceService(self.root)
        external = service.manager.add_root(self.ext)["id"]
        visible = {node["docId"] for node in iter_files(service.bootstrap()["tree"])}
        self.assertIn("default:other.sh", visible)
        for name in names:
            self.assertNotIn("default:" + name, visible)
            with self.assertRaises(ValidationError):
                resolve_doc_path(self.root, name, builtin=True)
        for name in names[:2]:
            with self.assertRaises(ValidationError):
                service.storage.read_document("default:" + name.upper())
            for prefix in ("default:scripts/", external + ":"):
                doc_id = prefix + name
                self.assertIn(doc_id, visible)
                doc = service.storage.read_document(doc_id)
                saved = service.storage.save_document(doc_id, doc["version"], "echo new")
                self.assertEqual(saved["text"], "echo new")

    def test_tip_workspace_reload_and_history(self):
        state = WorkspaceManager(self.root).workspace
        state["roots"][0].update(name="Folio 工作区", path=str(self.ext))
        state["roots"].append(dict(id="root_tip", path=str(self.ext), name="tip",
                                   builtin=False, readOnly=False))
        doc_id = "root_tip:kiwear.txt"
        state["preferences"]["lastDocId"] = doc_id
        self.config.write_text(json.dumps(state))
        (self.ext / "kiwear.txt").write_text("current")
        service = WorkspaceService(self.root)
        view = service.bootstrap()
        self.assertEqual(view["defaultDocId"], doc_id)
        self.assertEqual(view["tree"][0]["name"], "Folio 工作区")
        self.assertEqual(view["tree"][0]["path"], str(self.root))
        service.storage.snapshots.backup(doc_id, b"previous")
        self.assertEqual(len(service.list_history(doc_id)), 2)
        preview = service.preview_snapshot(doc_id, "original.bak")
        self.assertEqual(preview["text"], "previous")
        self.assertEqual(preview["diff"]["hunks"], service.diff(doc_id, "previous")["diff"]["hunks"])
        state["roots"][1]["id"] = "root_tip:invalid"
        self.config.write_text(json.dumps(state))
        with self.assertLogs("app.backend.workspace", level="WARNING"):
            self.assertEqual(len(WorkspaceManager(self.root).roots), 1)

    def test_scan_and_search_limits(self):
        for i in range(5):
            (self.root / f"{i}.md").write_bytes(b"hit\n" * 10)
        roots = WorkspaceManager(self.root).roots
        tree = WorkspaceIndexer(max_files=3).build_tree(roots)[0]
        self.assertTrue(tree["truncated"])
        self.assertEqual(tree["fileCount"], 3)
        result = WorkspaceIndexer().search_workspace(roots, "hit", max_docs=2, max_matches_per_doc=3)
        self.assertEqual((result["totalDocs"], result["totalMatches"]), (5, 50))
        self.assertEqual(len(result["results"]), 2)
        self.assertEqual(len(result["results"][0]["matches"]), 3)
        self.assertTrue(result["truncated"])


class MemoryTransport:
    """Run the actual HTTP parsers on both sides when TCP bind is denied."""
    def __init__(self, server):
        self.server = server
        self.request = BytesIO()
        self.output = BytesIO()

    def sendall(self, data):
        self.request.write(data)

    def makefile(self, mode):
        endpoint = SimpleNamespace(makefile=lambda *_: BytesIO(self.request.getvalue()),
                                   sendall=self.output.write)
        Handler(endpoint, ("127.0.0.1", 1), self.server)
        return BytesIO(self.output.getvalue())

    def close(self):
        pass


class HTTPTests(Fixture):
    def setUp(self):
        super().setUp()
        try:
            self.server = create_server(self.root, 0)
        except PermissionError as exc:
            self.bind_error = exc
            self.server = SimpleNamespace(service=WorkspaceService(self.root), token="fixture",
                                          host="127.0.0.1:8000", origin="http://127.0.0.1:8000",
                                          server_address=("127.0.0.1", 8000))
        else:
            self.bind_error = None
            self.addCleanup(self.server.server_close)
            thread = threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            self.addCleanup(thread.join, 2)
            self.addCleanup(self.server.shutdown)
        self.headers = {"Content-Type": "application/json", "Origin": self.server.origin,
                        "X-Workspace-Token": self.server.token}

    def exchange(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=10)
        if self.bind_error:
            connection.sock = MemoryTransport(self.server)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response, response.read()
        finally:
            connection.close()

    def request(self, method, path, body=None, headers=None, status=200):
        response, raw = self.exchange(method, path, body, headers)
        self.assertEqual(response.status, status, (path, raw[:300]))
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(response.getheader("Content-Security-Policy"), CSP)
        if response.getheader("Content-Type").startswith("application/json"):
            data = json.loads(raw)
            if status >= 400:
                self.assertEqual(set(data), {"code", "error", "details"})
                self.assertTrue(data["error"])
            return data
        return raw

    def test_live_threading_server(self):
        if self.bind_error:
            self.skipTest(f"TCP bind denied, HTTP cases use in-memory transport: {self.bind_error}")
        self.assertGreater(self.server.server_port, 0)
        self.assertIn(self.server.token.encode(), self.request("GET", "/"))
        self.assertEqual(self.api("doc/read", docId=LEGACY_ID)["doc"]["text"], self.note.read_text())

    def api(self, route, status=200, **payload):
        return self.request("POST", "/api/v1/" + route, json.dumps(payload), self.headers, status)

    def test_bootstrap_tree_and_migration(self):
        for name in ("folder10", "Folder2", "node_modules", ".git", ".hidden", "tests", ".venv"):
            (self.root / name).mkdir()
            (self.root / name / "file.md").write_bytes(b"hello")
        for name in ("x10.md", "X2.md", ".hidden.md", "image.png"):
            (self.root / name).write_bytes(b"hello")
        result = self.api("bootstrap")
        self.assertEqual(result["defaultDocId"], LEGACY_ID)
        self.assertEqual(len(result["docTypes"]), 3)
        state = result["workspace"]
        self.assertEqual(state["schemaVersion"], 2)
        self.assertEqual(state["preferences"]["theme"], "dark")
        self.assertEqual(state["docPrefs"][LEGACY_ID],
                         dict(stars=["星|1"], recentSections=["最近|1"], originalOrder=["初始|1"]))
        self.assertEqual(json.loads(self.config.read_bytes())["docPrefs"], state["docPrefs"])
        self.assertEqual(self.settings.read_bytes(), json.dumps(SETTINGS).encode())
        tree = result["tree"][0]
        self.assertEqual((tree["fileCount"], tree["folderCount"]), (5, 2))
        self.assertEqual([n["name"] for n in tree["children"]],
                         ["Folder2", "folder10", "kiwear.txt", "X2.md", "x10.md"])
        self.assertEqual(tree["children"][0]["children"][0]["docId"], "default:Folder2/file.md")

    def test_mount_persistence_offline_remove(self):
        (self.ext / "app").mkdir()
        (self.ext / "app/config.yaml").write_bytes(b"hello")
        result = self.api("roots/add", path=str(self.ext), name="外部")
        root_id = result["root"]["id"]
        self.assertRegex(root_id, "^root_[0-9a-f]{8}$")
        self.assertEqual(result["tree"][1]["fileCount"], 1)
        self.assertEqual(WorkspaceManager(self.root).roots[1]["id"], root_id)
        alias = self.base / "alias"
        alias.symlink_to(self.ext, target_is_directory=True)
        self.api("roots/add", 409, path=str(alias))
        for path in ("/etc", "/", "/usr", str(self.note)):
            self.api("roots/add", 400, path=path)
        self.api("roots/remove", 403, rootId="default")
        shutil.rmtree(self.ext)
        self.assertFalse(self.api("tree")["roots"][1]["exists"])
        self.assertFalse(self.api("bootstrap")["tree"][1]["exists"])
        self.assertFalse(WorkspaceService(self.root).bootstrap()["tree"][1]["exists"])
        self.assertEqual(len(self.api("roots/remove", rootId=root_id)["tree"]), 1)

    def test_missing_last_doc_and_mount_replaced_by_symlink(self):
        (self.ext / "readme.md").write_bytes(b"safe")
        rid = self.api("roots/add", path=str(self.ext))["root"]["id"]
        doc_id = rid + ":readme.md"
        self.api("prefs/update", preferences={"lastDocId": doc_id})
        self.assertEqual(self.api("bootstrap")["defaultDocId"], doc_id)
        self.ext.rename(self.base / "original")
        self.ext.symlink_to(self.root, target_is_directory=True)
        self.assertFalse(self.api("tree")["tree"][1]["exists"])
        self.api("doc/read", 404, docId=rid + ":kiwear.txt")
        self.assertEqual(self.api("bootstrap")["defaultDocId"], LEGACY_ID)
        self.note.unlink()
        self.assertIsNone(self.api("bootstrap")["defaultDocId"])

    def test_auth_and_static_fallback(self):
        self.assertIn(self.server.token.encode(), self.request("GET", "/"))
        self.assertEqual(self.request("GET", "/app.js"), b"legacy")
        self.request("GET", "/server.py", status=404)
        self.request("GET", "/", headers={"Host": "malicious.example"}, status=403)
        for key in ("Origin", "X-Workspace-Token", "Host"):
            headers = dict(self.headers)
            headers[key] = "wrong"
            for route in ("tree", "doc/move", "folder/rename", "folder/move", "folder/delete", "folder/inspect"):
                self.request("POST", "/api/v1/" + route, "{}", headers, 403)
            if key != "Host":
                del headers[key]
                self.request("POST", "/api/v1/tree", "{}", headers, 403)
        web = self.app / "web"
        (web / "core").mkdir(parents=True)
        (web / "index.html").write_bytes(b'<meta name="workspace-token" content="__TOKEN__">')
        (web / "core/main.js").write_bytes(b"module")
        (web / "core/leak.js").symlink_to(self.note)
        self.assertEqual(self.request("GET", "/"),
                         f'<meta name="workspace-token" content="{self.server.token}">'.encode())
        self.assertEqual(self.request("GET", "/core/main.js?v=1"), b"module")
        self.request("GET", "/app.js", status=404)
        self.request("GET", "/core/leak.js", status=400)
        self.request("GET", "/%2e%2e/server.py", status=400)

    def test_invalid_requests(self):
        for body in ("{", "null", "1", "[]"):
            self.request("POST", "/api/v1/tree", body, self.headers, 400)
        self.request("POST", "/api/v1/tree", "{}", dict(self.headers, **{"Content-Type": "text/plain"}), 400)
        self.api("prefs/update", 400, roots=[])
        self.api("prefs/update", 400, docPrefs=[], docId=LEGACY_ID)
        self.api("doc/create", 400, rootId="default", name="x.exe")
        self.api("doc/read", 400)
        self.api("unknown", 404)

    def test_legacy_routes(self):
        headers = dict(self.headers)
        headers["X-Kiwear"] = headers.pop("X-Workspace-Token")
        def post(route, **payload):
            return self.request("POST", "/" + route, json.dumps(payload), headers)
        before = self.settings.read_bytes()
        self.assertEqual(post("read")["settings"], SETTINGS)
        post("settings", theme="light", stars=["1"], recent=["2"])
        self.assertEqual(self.api("bootstrap")["workspace"]["preferences"]["theme"], "light")
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertIn(OLD_NAME, post("history"))
        self.assertEqual(post("preview", name=OLD_NAME)["text"], "old\n")
        saved = post("save", version=post("check")["version"], text="edited")
        restored = post("save", version=saved["version"], restore=ORIGINAL)
        self.assertEqual(restored["text"], "first\n")

    def test_paths_and_symlink_escape(self):
        target = self.ext / "secret.txt"
        target.write_bytes(b"untouched")
        (self.root / "link").symlink_to(self.ext, target_is_directory=True)
        (self.root / "alias.txt").symlink_to(target)
        for value in ("../etc/passwd", "/etc/passwd", "%2E%2E/secret.txt", "../external:secret.txt"):
            self.api("doc/read", 400, docId=value)
        for rel in ("../external/secret.txt", "/etc/passwd", str(target), "a/../../secret.txt",
                    "%2e%2e/external/secret.txt", "%252e%252e%252fsecret.txt", "a\\b.txt",
                    "x\0.txt", "link/secret.txt", "alias.txt", "backups/" + ORIGINAL,
                    ".hidden.md", "data/settings.json", "APP/app.js"):
            with self.subTest(path=rel):
                self.api("doc/read", 400, docId="default:" + rel)
                self.api("doc/save", 400, docId="default:" + rel, version=sha(b"untouched"), text="x")
        self.api("doc/create", 400, rootId="default", folderPath="link", name="file.txt")
        self.api("doc/folder", 400, rootId="default", parentPath="link", name="folder")
        self.api("doc/rename", 400, docId=LEGACY_ID, newName="../oops.txt")
        self.api("doc/preview", 400, docId=LEGACY_ID, snapshotId="../kiwear.txt")
        self.assertEqual(self.api("search", query="untouched")["results"], [])
        self.assertEqual(list(self.ext.iterdir()), [target])
        self.assertEqual(target.read_bytes(), b"untouched")

    def test_read_only_root(self):
        path = self.ext / "a.txt"
        path.write_bytes(b"read only")
        rid = self.api("roots/add", path=str(self.ext), readOnly=True)["root"]["id"]
        doc_id = rid + ":a.txt"
        doc = self.api("doc/read", docId=doc_id)["doc"]
        self.assertTrue(doc["readOnly"])
        self.api("doc/create", 403, rootId=rid, name="new")
        self.api("doc/folder", 403, rootId=rid, name="folder")
        self.api("doc/rename", 403, docId=doc_id, newName="new.md")
        self.api("doc/move", 403, docId=doc_id, targetFolder="")
        for route in ("rename", "move", "delete", "inspect"):
            self.api("folder/" + route, 403, rootId=rid, folderPath="a", newName="b", targetFolder="")
        self.api("doc/delete", 403, docId=doc_id, version=doc["version"])
        self.api("doc/save", 403, docId=doc_id, version=doc["version"], text="x")
        self.api("doc/restore", 403, docId=doc_id, version=doc["version"], snapshotId="x")
        self.assertEqual(path.read_bytes(), b"read only")
        self.assertEqual(list(self.ext.iterdir()), [path])

    def test_move_legacy_doc_subtree_and_history_roundtrip(self):
        for name in ("Work", "docs"):
            self.api("doc/folder", rootId="default", name=name)
        self.api("doc/folder", rootId="default", parentPath="Work", name="sub")
        key = "default:Work/sub/kiwear.txt"
        self.api("prefs/update", starredDocs=[LEGACY_ID, "default:Work2/a.md"],
                 recentDocs=[LEGACY_ID, "default:Work/missing.md"])
        self.assertFalse(self.api("doc/move", docId=LEGACY_ID, targetFolder="")["moved"])
        move = self.api("doc/move", docId=LEGACY_ID, targetFolder="Work/sub")
        self.assertTrue(move["moved"])
        self.assertEqual(move["oldDocId"], LEGACY_ID)
        self.assertEqual(move["doc"]["docId"], key)
        other = self.api("doc/create", rootId="default", folderPath="Work", name="other")["doc"]
        self.api("doc/save", docId=other["docId"], version=other["version"], text="other")
        self.assertFalse(self.api("folder/move", rootId="default", folderPath="Work", targetFolder="")["moved"])
        for route, old, new, args in (
                ("rename", "Work", "work", dict(newName="work")),
                ("move", "work", "docs/work", dict(targetFolder="docs")),
                ("move", "docs/work", "work", dict(targetFolder=""))):
            result = self.api("folder/" + route, rootId="default", folderPath=old, **args)
            self.assertEqual((result["oldFolderPath"], result["folderPath"]), (old, new))
            self.assertTrue(result["moved"])
            self.assertIn(Path(new).name, os.listdir((self.root / new).parent))
            next_key = "default:" + new + "/sub/kiwear.txt"
            self.assertIn(dict(oldDocId=key, newDocId=next_key), result["movedDocs"])
            key = next_key
            state = WorkspaceManager(self.root).workspace
            self.assertEqual(state["docPrefs"][key]["stars"], SETTINGS["stars"])
            self.assertEqual(state["starredDocs"], [key, "default:Work2/a.md"])
            self.assertEqual(state["recentDocs"], [key, "default:" + new + "/missing.md"])
            self.assertEqual(state["preferences"]["lastDocId"], key)
            preview = self.api("doc/preview", docId=key, snapshotId="original.bak")
            self.assertEqual(preview["text"], "first\n")
            self.assertTrue(preview["diff"]["hasChanges"])
            self.assertEqual(len(self.api("doc/history", docId="default:" + new + "/other.md")["snapshots"]), 2)
        self.api("doc/move", docId=key, targetFolder="")
        self.assertEqual(self.api("doc/preview", docId=LEGACY_ID, snapshotId=OLD_NAME)["text"], "old\n")

    def test_move_delete_guards_and_conflicts(self):
        (self.root / "A/sub").mkdir(parents=True)
        (self.root / "B/A").mkdir(parents=True)
        (self.root / "B/kiwear.txt").mkdir()
        (self.root / "alias").symlink_to(self.ext)
        (self.root / "alias.txt").symlink_to(self.note)
        self.api("doc/move", 400, docId="default:alias.txt", targetFolder="A")
        folder = dict(rootId="default", folderPath="A")
        for target in ("A", "A/sub", "A/missing"):
            result = self.api("folder/move", 400, **folder, targetFolder=target)
            self.assertEqual(result["error"], "不能将目录移动到自身或其子目录中。")
        for rel in ("..", "/etc", "a\x00b", "A/../B", "A//sub", "alias", ".hidden", "app",
                    "backups", "DATA", "tests", "node_modules", "kiwear.txt"):
            self.api("doc/move", 400, docId=LEGACY_ID, targetFolder=rel)
            self.api("folder/move", 400, **folder, targetFolder=rel)
            for action in ("move", "delete", "rename"):
                self.api("folder/" + action, 400, rootId="default", folderPath=rel, targetFolder="", newName="c")
        self.api("folder/delete", 400, rootId="default", folderPath="")
        self.api("doc/move", 404, docId=LEGACY_ID, targetFolder="missing")
        self.api("doc/move", 400, docId=LEGACY_ID, targetFolder="A", targetRootId="other")
        self.api("doc/move", 409, docId=LEGACY_ID, targetFolder="B")
        self.api("folder/move", 409, **folder, targetFolder="B")
        for name in ("kiwear.txt", "B"):
            self.api("folder/rename", 409, **folder, newName=name)
        for name in ("../oops", "app", ".hidden"):
            self.api("folder/rename", 400, **folder, newName=name)
        (self.root / "A/sub/link").symlink_to(self.ext)
        self.api("folder/delete", 400, **folder)
        self.api("folder/rename", 400, **folder, newName="ok")
        self.assertTrue((self.root / "A/sub/link").is_symlink())
        self.assertTrue(self.note.is_file())
        self.assertTrue((self.root / "B/kiwear.txt").is_dir())
        self.assertEqual(list(self.ext.iterdir()), [])

    def test_delete_folder_counts_cleanup_and_restore(self):
        folder = self.root / "notes"
        (folder / "sub/deep").mkdir(parents=True)
        (folder / "sub/deep/a.md").write_text("note")
        (folder / "sub/p.png").write_bytes(b"photo")
        (folder / ".hidden").write_bytes(b"hidden")
        key = "default:notes/sub/deep/a.md"
        ids = [key, "default:notes/missing.txt", "default:notes2/a.md"]
        self.api("prefs/update", starredDocs=ids, recentDocs=ids, preferences=dict(lastDocId=key),
                 docId=key, docPrefs=dict(stars=["a"]))
        args = dict(rootId="default", folderPath="notes")
        self.assertEqual(self.api("folder/inspect", **args), dict(documents=1, files=3, folders=2))
        result = self.api("folder/delete", **args)
        self.assertEqual(result["deletedFolderPath"], "notes")
        self.assertCountEqual(result["deletedDocIds"], ids[:2])
        self.assertEqual(result["removedCount"], dict(files=3, folders=2))
        self.assertRegex(result["trashName"], r"^\d{8}_\d{6}_\d{6}_dir_notes$")
        self.assertFalse(folder.exists())
        state = WorkspaceManager(self.root).workspace
        self.assertEqual(state["starredDocs"], ids[2:])
        self.assertEqual(state["recentDocs"], ids[2:])
        self.assertIsNone(state["preferences"]["lastDocId"])
        self.assertNotIn(key, state["docPrefs"])
        (self.archive / "trash" / result["trashName"]).rename(folder)
        self.assertEqual((folder / "sub/p.png").read_bytes(), b"photo")
        self.assertEqual((folder / ".hidden").read_bytes(), b"hidden")
        self.assertEqual(self.api("doc/read", docId=key)["doc"]["text"], "note")
        (self.root / "empty").mkdir()
        empty = self.api("folder/delete", rootId="default", folderPath="empty")
        self.assertEqual(empty["removedCount"], dict(files=0, folders=0))
        self.assertTrue((self.archive / "trash" / empty["trashName"]).is_dir())

    def test_create_rename_preferences_trash(self):
        rid = self.api("roots/add", path=str(self.ext))["root"]["id"]
        self.api("doc/folder", rootId=rid, name="notes")
        folder = self.api("doc/folder", rootId=rid, parentPath="notes", name="二级")["folderPath"]
        self.assertEqual(folder, "notes/二级")
        args = dict(rootId=rid, folderPath=folder, name="test", content="initial")
        doc = self.api("doc/create", **args)["doc"]
        self.api("doc/create", 409, **args)
        old = doc["docId"]
        self.assertEqual(old, rid + ":notes/二级/test.md")
        self.api("prefs/update", docId=old, docPrefs={"stars": ["a"]}, starredDocs=[old],
                 recentDocs=[old, LEGACY_ID], preferences={"lastDocId": old})
        self.api("doc/save", docId=old, version=doc["version"], text="edited")
        (self.ext / folder / "occupied.md").write_bytes(b"mine")
        self.api("doc/rename", 409, docId=old, newName="occupied.md")
        result = self.api("doc/rename", docId=old, newName="renamed.md")
        self.assertEqual(result["oldDocId"], old)
        new = result["doc"]["docId"]
        state = WorkspaceManager(self.root).workspace
        self.assertNotIn(old, state["docPrefs"])
        self.assertEqual(state["docPrefs"][new]["stars"], ["a"])
        self.assertEqual(state["preferences"]["lastDocId"], new)
        self.assertEqual(state["starredDocs"], [new])
        self.assertEqual(state["recentDocs"], [new, LEGACY_ID])
        self.assertEqual(self.api("doc/read", docId=new)["docPrefs"], state["docPrefs"][new])
        folder_path = self.archive / "docs" / sha(new.encode())[:16]
        self.assertFalse((self.archive / "docs" / sha(old.encode())[:16]).exists())
        self.assertEqual(json.loads((folder_path / "meta.json").read_bytes()),
                         dict(docId=new, relPath=folder + "/renamed.md"))
        self.assertEqual(self.api("doc/preview", docId=new, snapshotId="original.bak")["text"], "initial")
        self.api("doc/delete", 409, docId=new, version=doc["version"])
        deleted = self.api("doc/delete", docId=new, version=result["doc"]["version"])
        self.assertEqual(deleted["deletedDocId"], new)
        self.assertEqual((self.archive / "trash" / deleted["trashName"]).read_bytes(), b"edited")
        self.assertFalse(self.api("doc/check", docId=new)["exists"])
        self.assertEqual((self.ext / folder / "occupied.md").read_bytes(), b"mine")

    def test_save_formats_bom_crlf_and_permissions(self):
        for name in ("data.json", "notes.md", "notes.txt"):
            path = self.root / name
            old = b'\xef\xbb\xbf{\r\n}\r\n'
            path.write_bytes(old)
            path.chmod(0o640)
            doc_id = "default:" + name
            doc = self.api("doc/read", docId=doc_id)["doc"]
            self.assertEqual(doc["version"], sha(old))
            self.assertEqual(doc["text"], "{\n}\n")
            self.api("doc/save", docId=doc_id, version=doc["version"], text=doc["text"])
            self.assertEqual(self.api("doc/history", docId=doc_id)["snapshots"], [])
            saved = self.api("doc/save", docId=doc_id, version=doc["version"], text='{"x":1}\r\n')["doc"]
            self.assertEqual(path.read_bytes(), b'\xef\xbb\xbf{"x":1}\r\n')
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)
            self.assertEqual(self.api("doc/check", docId=doc_id)["version"], saved["version"])
            self.api("doc/restore", docId=doc_id, version=saved["version"], snapshotId="original.bak")
            self.assertEqual(path.read_bytes(), old)

    def test_binary_size_and_empty_guards(self):
        path = self.root / "invalid.txt"
        for raw in (b"\xff\xfe", b"ab\0cd"):
            path.write_bytes(raw)
            self.api("doc/read", 400, docId="default:invalid.txt")
            self.api("doc/save", 400, docId="default:invalid.txt", version=sha(raw), text="x")
            self.assertEqual(raw, path.read_bytes())
        with path.open("wb") as stream:
            stream.truncate(MAX_BYTES + 1)
        self.api("doc/read", 400, docId="default:invalid.txt")
        version = sha(self.note.read_bytes())
        for text in (" " * 4, "x" * (MAX_BYTES + 1)):
            self.api("doc/save", 400, docId=LEGACY_ID, version=version, text=text)
        self.api("doc/save", 400, docId=LEGACY_ID, version=version, text="", confirmEmpty=1)
        self.api("doc/save", docId=LEGACY_ID, version=version, text="", confirmEmpty=True)
        self.assertEqual(self.note.read_bytes(), b"")

    def test_concurrent_conflict(self):
        version = sha(self.note.read_bytes())
        barrier = threading.Barrier(2)
        def write(value):
            body = json.dumps(dict(docId=LEGACY_ID, version=version, text=value))
            barrier.wait(timeout=5)
            return self.exchange("POST", "/api/v1/doc/save", body, self.headers)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(write, ["one", "two"]))
        self.assertEqual(sorted(response.status for response, _ in results), [200, 409])
        conflict = next(json.loads(raw) for response, raw in results if response.status == 409)
        self.assertEqual(conflict["details"]["currentVersion"], sha(self.note.read_bytes()))
        self.assertIn(self.note.read_text(), ("one", "two"))
        self.assertEqual(len(self.api("doc/history", docId=LEGACY_ID)["snapshots"]), 3)
        self.assertFalse(list(self.root.rglob(".workspace-*")))

    def test_legacy_history_diff_restore(self):
        before = self.note.read_bytes()
        version = sha(before)
        history = self.api("doc/history", docId=LEGACY_ID)["snapshots"]
        self.assertEqual([s["snapshotId"] for s in history], [OLD_NAME, ORIGINAL])
        preview = self.api("doc/preview", docId=LEGACY_ID, snapshotId=OLD_NAME)
        self.assertEqual(preview["text"], "old\n")
        self.assertEqual(preview["version"], sha(b"old\n"))
        self.assertTrue(preview["diff"]["hasChanges"])
        self.assertEqual(preview["diff"]["removed"], 2)
        diff = self.api("doc/diff", docId=LEGACY_ID, draftText=before.decode() + "line\n")
        self.assertEqual((diff["version"], diff["diff"]["added"]), (version, 1))
        restored = self.api("doc/restore", docId=LEGACY_ID, version=version, snapshotId=OLD_NAME)["doc"]
        self.assertEqual(self.note.read_bytes(), b"old\n")
        self.api("doc/restore", 409, docId=LEGACY_ID, version=version, snapshotId=ORIGINAL)
        self.api("doc/restore", docId=LEGACY_ID, version=restored["version"], snapshotId=ORIGINAL)
        self.assertEqual(self.note.read_bytes(), b"first\n")
        history = self.api("doc/history", docId=LEGACY_ID)["snapshots"]
        self.assertEqual(len(history), 4)
        self.assertRegex(history[0]["snapshotId"], r"^kiwear_\d{8}_\d{6}_\d{6}\.txt$")
        self.assertEqual((self.archive / history[1]["snapshotId"]).read_bytes(), before)
        self.assertEqual((self.archive / OLD_NAME).read_bytes(), b"old\n")
        self.assertEqual((self.archive / ORIGINAL).read_bytes(), b"first\n")

    def test_search_across_roots_and_filters(self):
        (self.root / "Alpha.md").write_bytes(b"# Heading\nbeta here\n")
        (self.ext / "more.txt").write_bytes(b"######## Topic ########\nALPHA\nBeta\n")
        (self.ext / "big.md").write_bytes(b"hiddenword" + b" " * (2 * 1024 * 1024))
        rid = self.api("roots/add", path=str(self.ext))["root"]["id"]
        result = self.api("search", query="alpha BETA")
        self.assertEqual(result["totalDocs"], 2)
        self.assertEqual(result["results"][0]["matches"][0],
                         dict(lineNumber=2, line="beta here", sectionTitle="Heading"))
        self.assertEqual(result["results"][1]["matches"][1]["sectionTitle"], "Topic")
        for filters in (dict(rootId=rid), dict(kind="structured-txt"), dict(ext="TXT")):
            filtered = self.api("search", query="alpha beta", **filters)
            self.assertEqual(filtered["totalDocs"], 1)
            self.assertEqual(filtered["results"][0]["docId"], rid + ":more.txt")
        self.assertEqual(self.api("search", query="hiddenword")["totalDocs"], 0)
        self.assertTrue(self.api("search", query="big")["results"][0]["filenameMatch"])
        self.assertEqual(self.api("search", query="alpha missing")["totalDocs"], 0)
