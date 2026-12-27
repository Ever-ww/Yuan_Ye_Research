"""A reimport may recover a processed paper, never another revision or folder."""

import io
import os
import secrets
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException, UploadFile
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))

from read.api import create_app
from read.library import Library, _same_content


def pdf(revision="A"):
    stream = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.add_metadata({"/Title": "Title", "/Subject": revision})
    writer.write(stream)
    return stream.getvalue()


class PaperReimport(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.library = Library(self.root)
        self.data = pdf()

    def upload(self, name="Paper.pdf", parent=None, data=None):
        content = self.data if data is None else data
        return self.library.create(name, parent, UploadFile(file=io.BytesIO(content), size=len(content)))

    def processed(self, parent=None):
        uid = self.upload(parent=parent)["id"]
        with self.library.connect(write=True) as db:
            db.execute("""INSERT INTO paper_processing(paper_id, inspected, note_state, note_abstract, citation_count)
                          VALUES (?, 1, 'done', '中文摘要', 4)""", (uid,))
        return uid

    def trash(self, uid):
        self.library.update(uid, {"deleted": True})

    def outbox(self):
        with self.library.connect() as db:
            return [tuple(row) for row in db.execute("SELECT * FROM paper_outbox ORDER BY seq")]

    async def test_reuse_preserves_details_and_only_signals_restore(self):
        uid = self.processed()
        original = self.library.update(uid, {"favorite": True, "bookmarks": [1], "recent": True})
        with self.library.connect(write=True) as db:
            db.execute("UPDATE items SET title='Corrected', abstract='Original abstract' WHERE id=?", (uid,))
            db.execute("""INSERT INTO paper_annotations(paper_id, id, text, rects)
                          VALUES (?, 'a', 'selected', '[]')""", (uid,))
        self.library.save_paper_chat(uid, "qa", {"id": "session"})
        self.trash(uid)
        before = self.outbox()
        events = []
        token = secrets.token_hex()
        with patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1"}, clear=True):
            app = create_app(self.root, token, paper_created=lambda: events.append("new"),
                             paper_restored=lambda: events.append("restored"))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            with patch("read.ratings.paper_extract.extract_front_page") as extract:
                response = await client.post("/api/read/files", headers={"x-yy-read-token": token},
                                             files={"file": ("PAPER.PDF", self.data)})
                extract.assert_not_called()
        self.assertEqual(response.status_code, 201, response.text)
        result = response.json()
        self.assertEqual(result["id"], uid)
        self.assertEqual(result["name"], "PAPER.PDF")
        self.assertEqual(result["title"], "Corrected")
        self.assertEqual(result["abstract"], "Original abstract")
        self.assertEqual(result["noteAbstract"], "中文摘要")
        self.assertEqual(result["noteState"], "done")
        self.assertEqual(result["citationCount"], 4)
        self.assertNotIn("restored", result)
        for key in ("favorite", "bookmarks", "recent", "modified", "deleted"):
            self.assertEqual(result[key], original[key])
        self.assertEqual(self.library.paper_chat(uid, "qa"), {"id": "session"})
        with self.library.connect() as db:
            self.assertEqual(db.execute("SELECT text FROM paper_annotations WHERE paper_id=?", (uid,)).fetchone()[0],
                             "selected")
        self.assertEqual(events, ["restored"])
        self.assertEqual(before, self.outbox())
        self.assertEqual(len(self.library.items()), 1)

    def test_child_moves_to_chosen_folder_without_restoring_siblings(self):
        old = self.library.create("Old", None)["id"]
        new = self.library.create("New", None)["id"]
        uid = self.processed(old)
        sibling = self.upload("Other.pdf", old)["id"]
        self.trash(old)
        with self.assertRaises(HTTPException) as raised:
            self.upload(parent=old)
        self.assertEqual(raised.exception.status_code, 409)
        recovered = self.upload(parent=new)
        self.assertEqual((recovered["id"], recovered["parentId"]), (uid, new))
        trashed = {item["id"] for item in self.library.items() if item["deleted"]}
        self.assertEqual(trashed, {old, sibling})
        self.library.update(old, {"deleted": False})
        self.assertEqual(next(i for i in self.library.items() if i["id"] == uid)["parentId"], new)

    def test_user_deleted_note_is_not_resubmitted_even_without_processing_state(self):
        uid = self.upload()["id"]
        with self.library.connect(write=True) as db:
            db.execute("INSERT INTO paper_note_links(paper_id, has_summary, has_citation) VALUES (?,0,0)", (uid,))
            db.execute("DELETE FROM paper_outbox WHERE paper_id=?", (uid,))
        self.trash(uid)
        self.assertEqual(self.upload()["id"], uid)
        self.assertEqual(self.outbox(), [])
        with self.library.connect() as db:
            row = db.execute("SELECT has_summary, has_citation FROM paper_note_links WHERE paper_id=?", (uid,)).fetchone()
            self.assertEqual(tuple(row), (0, 0))

    def test_different_revision_or_name_and_unprocessed_item_get_new_ids(self):
        uid = self.processed()
        self.trash(uid)
        revision = pdf("B")
        self.assertEqual(len(self.data), len(revision))
        self.assertNotEqual(revision, self.data)
        other = self.upload(data=revision)["id"]
        self.trash(other)
        again = self.upload(data=revision)["id"]
        renamed = self.upload("Different.pdf")["id"]
        self.assertEqual(len({uid, other, again, renamed}), 4)
        self.assertEqual(len(self.outbox()), 4)
        self.assertEqual(self.library.pdf(again).read_bytes(), revision)

    def test_active_name_collision_keeps_old_item_trashed(self):
        uid = self.processed()
        self.trash(uid)
        active = self.upload(data=pdf("B"))["id"]
        with self.assertRaises(HTTPException) as raised:
            self.upload("paper.PDF")
        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual({i["id"]: i["deleted"] for i in self.library.items()}, {uid: True, active: False})

    def test_same_folder_wins_when_two_identical_copies_have_separate_histories(self):
        folder = self.library.create("Review", None)["id"]
        first = self.processed(folder)
        second = self.processed()
        self.trash(first)
        self.trash(second)
        self.assertEqual(self.upload(parent=folder)["id"], first)
        self.assertEqual(self.upload()["id"], second)
        self.assertEqual(len(self.outbox()), 2)

    def test_hard_link_never_read_or_reused(self):
        uid = self.processed()
        path = self.library.pdf(uid)
        self.trash(uid)
        os.link(path, self.root / "other.pdf")
        with patch("read.library._same_content") as compare:
            self.assertNotEqual(self.upload()["id"], uid)
            compare.assert_not_called()

    def test_redirected_file_never_read_or_reused(self):
        uid = self.processed()
        path = self.library.pdf(uid)
        self.trash(uid)
        resolve = Path.resolve

        def redirected(candidate, *args, **kwargs):
            # Emulate a link resolution even on Windows without symlink privileges.
            if candidate == path:
                return self.root / "other.pdf"
            return resolve(candidate, *args, **kwargs)

        with patch.object(Path, "resolve", redirected), patch("read.library._same_content") as compare:
            self.assertNotEqual(self.upload()["id"], uid)
            compare.assert_not_called()

    def test_rechecks_disk_identity_before_restore(self):
        uid = self.processed()
        path = self.library.pdf(uid)
        self.trash(uid)
        connect = self.library.connect

        def replace_before_write(write=False):
            if write:
                path.rename(self.root / "previous.pdf")
                path.write_bytes(pdf("B"))
            return connect(write=write)

        with patch.object(self.library, "connect", side_effect=replace_before_write), self.assertRaises(HTTPException) as raised:
            self.upload()
        self.assertEqual(raised.exception.status_code, 409)
        self.assertTrue(self.library.items()[0]["deleted"])
        self.assertEqual(len(self.outbox()), 1)

    def test_rechecks_candidate_if_changed_during_unlocked_comparison(self):
        uid = self.processed()
        self.trash(uid)

        def compare(stored, incoming):
            # A different connection can write while the file is compared.
            with self.library.connect(write=True) as db:
                db.execute("UPDATE paper_processing SET note_state='blocked' WHERE paper_id=?", (uid,))
            return _same_content(stored, incoming)

        with patch("read.library._same_content", side_effect=compare), self.assertRaises(HTTPException) as raised:
            self.upload()
        self.assertEqual(raised.exception.status_code, 409)
        self.assertTrue(self.library.items()[0]["deleted"])
        self.assertEqual(len(self.outbox()), 1)
