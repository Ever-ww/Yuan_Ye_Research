"""Verify the installer half of the Windows TinyTeX removal contract."""

import hashlib
import os
import sys
import tempfile
import unittest
from pathlib import Path
from threading import Event, get_ident
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import tex_download, tex_receipt as receipt


class ReceiptTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "TinyTeX"
        self.root.mkdir()
        self.marker = self.root / receipt.RECEIPT
        self.cancelled = Event()

    def test_utf8_file_ids_hashes_and_empty_directories_survive_publish(self):
        folder = self.root / "宏包"
        folder.mkdir()
        empty = self.root / "empty"
        empty.mkdir()
        file = folder / "example.tex"
        file.write_bytes(b"example")
        digest = hashlib.sha256(b"example").hexdigest()
        with patch.object(receipt, "_protect", return_value=b"sealed") as protect:
            receipt.write_receipt(self.root, self.cancelled)
        moved = self.root.rename(self.root.with_name("installed"))
        self.assertEqual((moved / receipt.RECEIPT).read_bytes(), b"sealed")
        text = protect.call_args.args[0].decode("utf-8")
        self.assertNotIn("\r", text)
        header, *items, last = text.split("\n")
        self.assertEqual(header, f"YY-TinyTeX/1\t{tex_download.VERSION}\t{tex_download.SHA256}\t{moved.stat().st_ino}")
        self.assertEqual(last, "")
        self.assertCountEqual(items, [
            f"d\t{(moved / '宏包').stat().st_ino}\t-\t宏包",
            f"d\t{(moved / 'empty').stat().st_ino}\t-\tempty",
            f"f\t{(moved / '宏包/example.tex').stat().st_ino}\t{digest}\t宏包/example.tex",
        ])

    def test_never_replace_or_adopt_an_existing_receipt(self):
        self.marker.write_bytes(b"old")
        with self.assertRaises(receipt.InstallError):
            receipt.write_receipt(self.root, self.cancelled)
        self.assertEqual(self.marker.read_bytes(), b"old")

    def test_progress_counts_only_files_on_the_callers_thread(self):
        for batch in range(3):
            folder = self.root / str(batch)
            folder.mkdir()
            for index in range(71):
                (folder / f"{index}.tex").write_bytes(b"content")
        calls = []
        with patch.object(receipt, "_protect", return_value=b"sealed") as protect:
            receipt.write_receipt(self.root, self.cancelled, lambda n: calls.append((get_ident(), n)))
        self.assertEqual(calls, [(get_ident(), n) for n in (100, 200, 213)])
        lines = protect.call_args.args[0].decode("utf-8").splitlines()[1:]
        self.assertEqual(len({row.split("\t")[-1] for row in lines}), 216)

    def test_progress_can_cancel_without_queuing_full_directory(self):
        for index in range(140):
            (self.root / str(index)).touch()
        calls = []

        class CountPool(receipt.ThreadPoolExecutor):
            def submit(self, fn, /, *args, **kwargs):
                calls.append(args[0])
                return super().submit(fn, *args, **kwargs)

        with patch.object(receipt, "ThreadPoolExecutor", CountPool), patch.object(receipt, "_protect") as protect:
            with self.assertRaisesRegex(receipt.InstallError, "取消"):
                receipt.write_receipt(self.root, self.cancelled, lambda n: self.cancelled.set())
        self.assertGreaterEqual(len(calls), 100)
        self.assertLessEqual(len(calls), 115)
        protect.assert_not_called()
        self.assertFalse(self.marker.exists())

    def test_reject_links_to_external_files_and_directories(self):
        outside = self.root.parent / "outside"
        outside.mkdir()
        keep = outside / "keep"
        keep.write_bytes(b"keep")
        hard = self.root / "hard"
        os.link(keep, hard)
        with self.assertRaises(receipt.InstallError):
            receipt.write_receipt(self.root, self.cancelled)
        hard.unlink()
        link = self.root / "link"
        if sys.platform == "win32":
            import _winapi
            _winapi.CreateJunction(str(outside), str(link))
        else:
            link.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(receipt.InstallError):
            receipt.write_receipt(self.root, self.cancelled)
        self.assertFalse(self.marker.exists())
        self.assertEqual(keep.read_bytes(), b"keep")

    def test_size_limit_and_cancel_during_protection(self):
        with patch.object(receipt, "_LIMIT", 1024), patch.object(receipt, "_protect", return_value=b"x" * 1025):
            with self.assertRaises(receipt.InstallError):
                receipt.write_receipt(self.root, self.cancelled)
        with patch.object(receipt, "_protect", side_effect=lambda _: self.cancelled.set()):
            with self.assertRaisesRegex(receipt.InstallError, "取消"):
                receipt.write_receipt(self.root, self.cancelled)
        self.assertFalse(self.marker.exists())
