"""Real disk edits in isolated projects, without Orca credentials or model calls."""

import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import working_tree
from write.store import Store


class WorkingTreeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        self.original = {"main.tex": b"Hello\nworld\n", "sec/intro.tex": b"intro\n", "fig.pdf": b"%PDF"}
        self.project = self.store.create("paper", files=self.original.copy())
        self.uid = self.project["id"]
        self.initial = self.project["revision"]
        self.root = self.store.root(self.uid)
        self.main = self.root / "main.tex"

    def history(self, *, all_drafts=False):
        return [v["revision"] for v in self.store.history(self.uid, include_hidden=all_drafts)]

    def save(self, content):
        rev = self.store.project(self.uid)["revision"]
        return self.store.edit(self.uid, rev, "save", "main.tex", content=content)["revision"]

    def test_hidden_autosaves_deduplicated_builds_and_explicit_snapshots(self):
        self.store.checkpoint_compile(self.uid, self.initial)
        self.assertEqual(self.save(self.original["main.tex"]), self.initial)
        self.save(b"work in progress")
        stable = self.save(b"saved")
        self.assertEqual(self.history(), [self.initial])
        for _ in range(2):
            self.assertEqual(self.store.checkpoint_compile(self.uid, stable)["revision"], stable)
        self.assertEqual(self.history(), [stable, self.initial])
        self.save(b"transient")
        same = self.save(b"saved")
        self.store.checkpoint_compile(self.uid, same)
        self.assertEqual(self.history(), [stable, self.initial])
        named = self.store.apply(self.uid, {}, same, "备份")["revision"]
        again = self.store.apply(self.uid, {}, named, "保留")["revision"]
        self.store.checkpoint_compile(self.uid, again)
        self.assertEqual(self.history(), [again, named, stable, self.initial])
        self.store.restore(self.uid, again, self.initial)
        self.assertEqual(self.store.snapshot(self.uid)[1], self.original)

    def test_identical_autosave_does_not_mask_a_conflict(self):
        self.main.write_bytes(b"external edit")
        with self.assertRaises(HTTPException):
            self.save(self.original["main.tex"])
        self.assertEqual(self.main.read_bytes(), b"external edit")
        self.assertEqual(self.history(all_drafts=True), [self.initial])

    def test_all_agent_iterations_fold_into_one_exact_reversible_change(self):
        start = self.save(b"draft\nunchanged\n")
        self.store.begin_task(self.uid, start)
        self.assertEqual(self.store.task_revision(self.uid), start)
        self.main.write_bytes(b"test\n")
        (self.root / "sec/intro.tex").unlink()
        (self.root / "sec/paper.tex").write_bytes(b"unfinished")
        (self.root / "notes.md").write_bytes(b"temporary")
        first = self.store.sync(self.uid)["revision"]
        self.store.checkpoint_compile(self.uid, first)
        self.assertEqual(self.history(), [self.initial])
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"test\n")
        # A worker restart must preserve both the boundary and the current draft.
        self.store = Store(self.store.data)
        self.assertEqual(self.store.task_revision(self.uid), start)
        self.assertEqual(self.store.begin_task(self.uid, start)["revision"], first)
        self.main.write_bytes(b"edited\nunchanged\nnew line\n")
        (self.root / "sec/paper.tex").write_bytes(b"updated\n")
        (self.root / "notes.md").unlink()
        second = self.store.sync(self.uid)["revision"]
        self.assertNotEqual(first, second)
        self.assertEqual(self.history(), [self.initial])
        self.assertEqual(self.history(all_drafts=True), [second, start, self.initial])
        result = self.store.finish_task(self.uid, start)
        self.assertTrue(result["changed"])
        self.assertEqual(result["before"], start)
        self.assertFalse(self.store.task_active(self.uid))
        self.assertEqual(self.history(), [second, self.initial])
        self.assertEqual(result["diff"], self.store.diff(self.uid, start, second))
        self.assertEqual([(d["path"], d["added"], d["removed"]) for d in result["diff"]], [
            ("main.tex", 2, 1), ("sec/intro.tex", 0, 1), ("sec/paper.tex", 1, 0)])
        self.assertIn("-draft", result["diff"][0]["diff"])
        self.assertIn("+edited", result["diff"][0]["diff"])
        self.store.checkpoint_compile(self.uid, second)
        self.assertEqual(self.history(), [second, self.initial])
        restored = self.store.restore(self.uid, second, start)
        self.assertEqual(self.store.snapshot(self.uid)[1], {**self.original, "main.tex": b"draft\nunchanged\n"})
        self.store.restore(self.uid, restored["revision"], self.initial)
        self.assertEqual(self.store.snapshot(self.uid)[1], self.original)

    def test_ignore_build_files_and_never_create_version_for_net_zero_task(self):
        self.store.begin_task(self.uid, self.initial)
        (self.root / ".yy-build").mkdir()
        (self.root / ".yy-build/main.pdf").write_bytes(b"output")
        for file in ("main.pdf", "main.bbl", "main.log", "main.aux", ".private.tex", "draft.tmp"):
            (self.root / file).write_bytes(b"not source")
        self.assertEqual(self.store.sync(self.uid), self.project)
        self.main.unlink()
        self.assertEqual(self.store.sync(self.uid)["main"], "sec/intro.tex")
        self.main.write_bytes(self.original["main.tex"])
        result = self.store.finish_task(self.uid, self.initial)
        self.assertFalse(result["changed"])
        self.assertEqual(result["project"]["main"], "main.tex")
        self.assertEqual(self.history(), [self.initial])
        self.assertEqual(self.store.snapshot(self.uid)[1], self.original)

    def test_no_extra_reads_on_poll_and_file_hash_updates(self):
        self.store.begin_task(self.uid, self.initial)
        old_hash = next(f["hash"] for f in self.store.files(self.uid) if f["path"] == "main.tex")
        with patch.object(working_tree, "_read", wraps=working_tree._read) as read:
            self.store.sync(self.uid)
            self.store.sync(self.uid)
            read.assert_not_called()
            self.main.write_bytes(b"longer file\ncontent\n")
            self.store.sync(self.uid)
            self.store.sync(self.uid)
            self.assertEqual(read.call_count, 1)
        current = next(f["hash"] for f in self.store.files(self.uid) if f["path"] == "main.tex")
        self.assertNotEqual(old_hash, current)

    def test_preexisting_main_pdf_is_an_asset_and_can_be_restored(self):
        asset = self.store.edit(self.uid, self.initial, "upload", "main.pdf", content=b"asset")
        self.store.begin_task(self.uid, asset["revision"])
        (self.root / "main.pdf").write_bytes(b"edited")
        result = self.store.finish_task(self.uid, asset["revision"])
        self.assertEqual([item["path"] for item in result["diff"]], ["main.pdf"])
        self.store.restore(self.uid, result["project"]["revision"], asset["revision"])
        self.assertEqual((self.root / "main.pdf").read_bytes(), b"asset")

    def test_agent_edit_conflict_and_stale_undo(self):
        self.store.begin_task(self.uid, self.initial)
        with self.assertRaises(HTTPException) as conflict:
            self.save(b"unsaved draft")
        self.assertEqual(conflict.exception.status_code, 409)
        with self.assertRaises(HTTPException):
            self.store.update(self.uid, {"deleted": True})
        self.main.write_bytes(b"Agent")
        with self.assertRaises(HTTPException):
            self.store.finish_task(self.uid, "not this task")
        self.assertTrue(self.store.task_active(self.uid))
        after = self.store.finish_task(self.uid, self.initial)["project"]["revision"]
        # A change after the last sync but before clicking undo must be preserved.
        (self.root / "fig.pdf").write_bytes(b"another editor")
        with self.assertRaises(HTTPException) as conflict:
            self.store.restore(self.uid, after, self.initial)
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(self.main.read_bytes(), b"Agent")
        self.assertEqual(self.store.read(self.uid, "fig.pdf"), b"another editor")

    def test_request_identity_and_ancestor_deletion_are_guarded_after_restart(self):
        folder = self.store.create("Library", kind="folder")
        self.store.update(self.uid, {"parentId": folder["id"]})
        self.store.begin_task(self.uid, self.initial, owner="turn A")
        self.store = Store(self.store.data)
        self.assertEqual(self.store.task_owner(self.uid), "turn A")
        for operation in (self.store.begin_task, self.store.finish_task):
            for other in (None, "turn B"):
                with self.assertRaises(HTTPException):
                    operation(self.uid, self.initial, owner=other)
        with self.assertRaises(HTTPException):
            self.store.update(folder["id"], {"deleted": True})
        self.assertEqual(self.store.begin_task(self.uid, self.initial, owner="turn A"), self.store.project(self.uid))
        self.store.finish_task(self.uid, self.initial, owner="turn A")
        self.assertIsNone(self.store.task_owner(self.uid))
        self.store.begin_task(self.uid, self.initial, owner="turn B")
        with self.assertRaises(HTTPException):
            self.store.finish_task(self.uid, self.initial, owner="turn A")
        self.store.finish_task(self.uid, self.initial, owner="turn B")
        self.store.update(folder["id"], {"deleted": True})
        self.store.purge(folder["id"])
        self.assertFalse(self.root.exists())

    def test_rename_delete_recreate_and_reverse_multiple_tasks_including_binary_and_empty_files(self):
        rev = self.initial
        snapshots = [(rev, self.original)]
        fig = self.root / "fig.pdf"
        intro = self.root / "sec/intro.tex"
        for i in range(3):
            self.store.begin_task(self.uid, rev, owner=str(i))
            self.main.write_bytes(f"final {i}\n".encode())
            fig.unlink()
            intro.rename(self.root / "renamed.tex")
            (self.root / "sec").rmdir()
            self.store.sync(self.uid)
            fig.write_bytes(bytes([i]) * (i * 1024))
            (self.root / "sec").mkdir()
            (self.root / "renamed.tex").rename(intro)
            intro.write_bytes(b"")
            self.store.sync(self.uid)
            intro.write_bytes(f"intro {i}\n".encode())
            self.store.sync(self.uid)
            result = self.store.finish_task(self.uid, rev, owner=str(i))
            self.assertEqual([d["path"] for d in result["diff"]], ["fig.pdf", "main.tex", "sec/intro.tex"])
            rev = result["project"]["revision"]
            snapshots.append((rev, self.store.snapshot(self.uid)[1]))
        self.assertEqual(len(self.history(all_drafts=True)), 4)
        self.store = Store(self.store.data)
        for target, expected in [*reversed(snapshots[:-1]), snapshots[-1]]:
            rev = self.store.restore(self.uid, rev, target)["revision"]
            self.assertEqual(self.store.snapshot(self.uid)[1], expected)

    def test_links_fail_closed_without_losing_the_previous_state(self):
        self.store.begin_task(self.uid, self.initial)
        source = self.store.data / "external.tex"
        source.write_bytes(b"private")
        link = self.root / "unexpected.tex"
        os.link(source, link)
        with self.assertRaises(HTTPException):
            self.store.sync(self.uid)
        self.assertNotIn("unexpected.tex", {f["path"] for f in self.store.files(self.uid)})
        link.unlink()
        self.assertFalse(self.store.finish_task(self.uid, self.initial)["changed"])
        self.assertEqual(source.read_bytes(), b"private")

    def test_upgrade_legacy_project_and_reject_unknown_baseline(self):
        with self.store.connect(True) as db:
            db.execute("DELETE FROM working_files")
        self.main.write_bytes(b"pre-upgrade change")
        with self.assertRaises(HTTPException):
            self.store.begin_task(self.uid, self.initial)
        self.assertFalse(self.store.task_active(self.uid))
        self.main.write_bytes(self.original["main.tex"])
        self.store.sync(self.uid)
        self.main.write_bytes(b"outside editor")
        self.store = Store(self.store.data)
        with self.assertRaises(HTTPException):
            self.store.begin_task(self.uid, self.initial)
        current = self.store.sync(self.uid)
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"outside editor")
        self.assertEqual(self.history(), [self.initial])
        self.store.restore(self.uid, current["revision"], self.initial)
        self.assertEqual(self.store.snapshot(self.uid)[1], self.original)
