"""Installation and upgrade behavior, using only disposable workspaces."""
import json
import tempfile
import unittest
from pathlib import Path

from app.backend.security import ForbiddenError, ValidationError
from app.backend.service import WorkspaceService


class WorkspaceLayoutTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        (self.root / "README.md").write_text("project")

    def test_fresh_workspace_keeps_notes_separate_after_restart(self):
        service = WorkspaceService(self.root)
        self.assertIsNone(service.bootstrap()["defaultDocId"])
        doc = service.storage.create_document("default", "README.md", content="private")
        self.assertEqual((self.root / "README.md").read_text(), "project")
        self.assertEqual((self.root / "notes/README.md").read_text(), "private")
        restarted = WorkspaceService(self.root)
        self.assertEqual(restarted.bootstrap()["defaultDocId"], doc["docId"])
        self.assertEqual(restarted.storage.read_document(doc["docId"])["text"], "private")
        with self.assertRaises(ForbiddenError):
            restarted.manager.add_root(self.root / "data")

    def test_existing_v2_workspace_keeps_project_relative_ids(self):
        config = self.root / "data/workspace.json"
        config.parent.mkdir()
        config.write_text(json.dumps({
            "schemaVersion": 2, "roots": [], "preferences": {"lastDocId": "default:old.md"},
            "docPrefs": {}, "starredDocs": [], "recentDocs": [],
        }))
        (self.root / "old.md").write_text("existing")
        service = WorkspaceService(self.root)
        self.assertEqual(service.bootstrap()["defaultDocId"], "default:old.md")
        self.assertEqual(service.storage.read_document("default:old.md")["text"], "existing")
        self.assertFalse((self.root / "notes").exists())

    def test_reject_symlink_in_place_of_notes(self):
        (self.root / "notes").symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(ValidationError):
            WorkspaceService(self.root)
