"""Exercise YY's plugin events in a disposable, standalone vault."""
import json
import logging
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[2] / "backend/src"
sys.path[:0] = [str(SRC / "note"), str(SRC)]
from backend import note_index
from backend.read_notes import Draft
from plugins.research_notes import Plugin
from yy.diagnostics import worker_logging


class NoteDiagnostics(unittest.TestCase):
    def test_vault_events_omit_paths_and_private_text(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, YY_LOG_DIR=tmp, YY_LOG_LEVEL="debug"):
            vault = Path(tmp).resolve() / "secret-folder"
            vault.mkdir()
            note_index.get_index().reset()
            self.addCleanup(note_index.get_index().reset)
            plugin = Plugin()
            plugin.setup(SimpleNamespace(notes_dir=vault, logger=logging.getLogger("test")))
            draft = Draft(id="b" * 32, title="secret-title", filename="secret.pdf", page=1,
                          rects=[dict(x=.1, y=.1, w=.2, h=.1, page=1)], quote="secret-quote", text="secret-content")
            with worker_logging("note"):
                plugin.on_app_startup()
                saved = plugin._selections("a" * 32, draft)
                plugin._selections("a" * 32)
                plugin._selections("a" * 32, remove=saved)
            raw = next(Path(tmp).glob("note-*.jsonl")).read_text(encoding="utf8")
            self.assertNotIn("secret", raw)
            self.assertNotIn("a" * 32, raw)
            self.assertNotIn("b" * 32, raw)
            items = {event["event"]: event for event in map(json.loads, raw.splitlines())}
            self.assertTrue(items["vault.startup.done"]["firstRun"])
            self.assertFalse(items["selection.save.done"]["editing"])
            self.assertEqual(items["selection.load.done"]["count"], 1)
            self.assertIn("selection.delete.done", items)
