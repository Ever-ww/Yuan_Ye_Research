"""Exercise project opt-in with a real temporary library and no live Orca."""
import io
import sys
import tempfile
import unittest
import zipfile
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src"))
from skills import library_orca as orca
from yy import skill_library
from yy.shared_skills import SharedSkills
from yy.skill_sources import Source


class OrcaBindings(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name).resolve()
        self.write = self.home / "write"
        self.project = self.home / "papers"
        self.project.mkdir()
        self.write.mkdir()
        self.store = SharedSkills(self.home / "skills", self.write)
        self.snapshot = self.install("draw a chart")
        self.choices = orca.local_targets(self.store, [{"path": str(self.project), "name": "Papers"}])
        self.ids = {row["provider"]: key for key, row in self.choices.items()}
        self.dest = self.project / ".agents" / "skills" / "figures"
        resolver = patch.object(orca, "targets", return_value=self.choices)
        self.targets = resolver.start()
        self.addCleanup(resolver.stop)

    def install(self, text):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as payload:
            payload.writestr("SKILL.md", f"---\nname: figures\n---\n{text}")
            payload.writestr("examples/axis.tex", "example")
        source = Source.upload("figures.zip", archive.getvalue())
        info = source.preview("SKILL.md")
        skill_library.save(self.store, info, source.raw)
        return info["version"]

    def change(self, enabled, *, provider="agents", version=None):
        orca.change(self.store, "figures", version or self.snapshot, enabled, self.ids[provider])

    def conflict(self, fn, *args, **kwargs):
        with self.assertRaises(HTTPException) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.status_code, 409)

    def test_download_is_inert_and_native_copies_are_opt_in_per_provider(self):
        self.assertEqual(self.store.consumers(), {})
        self.assertEqual(list(self.project.iterdir()), [])
        self.assertEqual(set(self.ids), {"agents", "claude"})
        claude = self.project / ".claude" / "skills" / "figures"
        self.change(True)
        self.assertFalse(claude.exists())
        self.assertEqual((self.dest / "examples/axis.tex").read_bytes(), b"example")
        self.change(True)
        self.assertEqual(len(self.store.consumers()[self.snapshot]), 1)
        self.change(True, provider="claude")
        self.assertEqual(len(self.store.consumers()[self.snapshot]), 2)
        self.change(False)
        self.change(False)
        self.assertFalse(self.dest.exists())
        self.assertTrue((claude / "SKILL.md").is_file())
        self.conflict(skill_library.remove, self.store, "figures", self.snapshot)
        self.change(False, provider="claude")
        self.assertEqual(self.store.consumers(), {})
        self.assertFalse(claude.exists())
        self.assertEqual(len(skill_library.catalog(self.store)), 1)

    def test_reader_ships_no_vault_or_download_and_supports_safe_offline_revocation(self):
        from skills.library_note import change as change_bot

        name, target = "yy-note-read", self.ids["agents"]
        row, = orca.list_targets(self.store)["readers"]
        version = row["version"]
        self.assertEqual((row["name"], row["bindings"]), (name, []))
        self.assertEqual(list(self.project.iterdir()), [])
        self.conflict(orca.change, self.store, name, "e" * 64, True, target)
        self.conflict(change_bot, self.store, name, version, True, "translate")
        orca.change(self.store, name, version, True, target)
        dest = self.dest.parent / name
        self.assertEqual(list(dest.iterdir()), [dest / "SKILL.md"])
        self.assertEqual((dest / "SKILL.md").read_bytes(), orca.READER_FILE.read_bytes())
        self.assertNotIn(str(self.home), (dest / "SKILL.md").read_text(encoding="utf-8"))
        self.assertEqual([r["name"] for r in skill_library.catalog(self.store)], ["figures"])
        new_version = self.home / "new.md"
        new_version.write_bytes(orca.READER_FILE.read_bytes() + b"\n")
        self.targets.return_value = {}
        with patch.object(orca, "READER_FILE", new_version):
            new, old = orca.list_targets(self.store)["readers"]
            self.assertTrue(old["retired"])
            self.assertEqual(old["bindings"], [target])
            self.assertNotEqual(new["version"], version)
            orca.change(self.store, name, version, False, target)
            self.assertFalse(dest.exists())
            self.assertIsNone(skill_library.name_for(self.store, version))

    def test_existing_native_skill_never_adopted_even_if_identical(self):
        self.dest.mkdir(parents=True)
        _, files = skill_library.load(self.store, "figures", self.snapshot)
        for path, content in files.items():
            file = self.dest / path
            file.parent.mkdir(exist_ok=True)
            file.write_bytes(content)
        self.conflict(self.change, True)
        self.change(False)
        self.assertEqual(self.store.consumers(), {})
        for path, content in files.items():
            self.assertEqual((self.dest / path).read_bytes(), content)

    def test_conflicting_parent_file_remains_untouched(self):
        parent = self.project / ".agents"
        parent.write_text("keep")
        with self.assertRaises(HTTPException):
            self.change(True)
        self.assertEqual(parent.read_text(), "keep")
        self.assertEqual(self.store.consumers(), {})

    def test_database_failure_rolls_back_creation_and_removal(self):
        connect = self.store.connect

        @contextmanager
        def failed_commit(write=False):
            with connect(write) as db:
                yield db
                if write:
                    raise OSError("write failed")

        with patch.object(self.store, "connect", failed_commit):
            self.conflict(self.change, True)
        self.assertFalse(self.dest.exists())
        self.assertFalse(self.store.consumers())
        self.change(True)
        with patch.object(self.store, "connect", failed_commit):
            self.conflict(self.change, False)
        self.assertIn(self.snapshot, self.store.consumers())
        self.assertEqual((self.dest / "examples/axis.tex").read_bytes(), b"example")

    def test_switching_version_requires_disabling_original(self):
        other = self.install("different")
        self.change(True)
        self.conflict(self.change, True, version=other)
        self.conflict(self.change, False, version=other)
        self.assertIn(b"draw a chart", (self.dest / "SKILL.md").read_bytes())
        self.change(False)
        self.change(True, version=other)
        self.assertIn(b"different", (self.dest / "SKILL.md").read_bytes())

    def test_preserve_edits_and_new_files_until_user_moves_them(self):
        self.change(True)
        example = self.dest / "examples/axis.tex"
        example.write_bytes(b"hand edited")
        self.conflict(self.change, True)
        self.conflict(self.change, False)
        self.assertEqual(example.read_bytes(), b"hand edited")
        self.assertIn(self.snapshot, self.store.consumers())
        example.write_bytes(b"example")
        (self.dest / "local.md").write_bytes(b"mine")
        self.conflict(self.change, False)
        backup = self.home / "backup"
        self.dest.rename(backup)
        self.change(False)
        self.assertEqual((backup / "local.md").read_bytes(), b"mine")
        self.assertEqual(self.store.consumers(), {})

    def test_offline_only_allows_revoking_known_copies(self):
        self.change(True)
        self.targets.side_effect = HTTPException(503, "offline")
        status = orca.list_targets(self.store)
        self.assertEqual(status["warning"], "offline")
        self.assertEqual([row["id"] for row in status["items"]], [self.ids["agents"]])
        self.assertFalse(status["items"][0]["available"])
        with self.assertRaises(HTTPException) as caught:
            self.change(True, provider="claude")
        self.assertEqual(caught.exception.status_code, 503)
        self.targets.reset_mock()
        self.change(False)
        self.targets.assert_not_called()
        self.assertFalse(self.dest.exists())
        self.assertEqual(orca.list_targets(self.store)["items"], [])

    def test_target_must_still_be_verified_at_enable_time(self):
        self.targets.return_value = {}
        self.conflict(self.change, True)
        self.assertEqual(list(self.project.iterdir()), [])
        self.assertEqual(self.store.consumers(), {})

    def test_write_and_shared_library_paths_cannot_be_selected_in_orca(self):
        paper = self.write / "projects" / "example"
        paper.mkdir(parents=True)
        reserved = [self.home, self.write, paper, self.store.data, self.home / "missing"]
        projects = [{"path": str(folder)} for folder in reserved]
        projects += [{}, None, {"path": "relative"}, {"path": str(self.project)}]
        choices = orca.local_targets(self.store, projects)
        self.assertEqual(set(choices), set(self.ids.values()))
        self.assertEqual({row["folder"] for row in choices.values()}, {str(self.project)})


if __name__ == "__main__":
    unittest.main()
