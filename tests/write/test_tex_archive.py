"""Exercise the staged Windows install with no download or installed TeX."""

import os
import struct
import sys
import tempfile
import threading
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import tex_archive as archive


def payload():
    tail = b"fixture"
    rest = struct.pack("<QQI", 0, len(tail), zlib.crc32(tail))
    return b"7z\xbc\xaf\x27\x1c\x00\x04" + struct.pack("<I", zlib.crc32(rest)) + rest + tail


def row(name, mode=b"-", size=1):
    return mode + b"rwxr-xr-x  0 0 0  %d Dec  4 00:00 %s\n" % (size, name)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.stage = self.base / "stage"
        self.stage.mkdir()
        self.release = self.base / "bundle.download"
        self.release.write_bytes(b"MZ" + archive._MAGIC + b"\x00" * 64 + payload())
        self.cancelled = threading.Event()
        self.tar = self.base / "System32" / "tar.exe"
        self.tar.parent.mkdir()
        self.tar.touch()
        env = patch.dict(os.environ, {"SystemRoot": str(self.base), "USER_TOKEN": "secret"})
        env.start()
        self.addCleanup(env.stop)

    def test_unpack_runs_only_system_tar_on_embedded_payload(self):
        def run(tool, args, cwd, cancelled, timeout, failure, output=None):
            self.assertEqual(tool, self.tar)
            self.assertEqual(cwd, self.stage)
            self.assertEqual((cwd / args[-1]).read_bytes(), payload())
            if "-tvf" in args:
                output.write(row(b"TinyTeX/", b"d") + row(b"TinyTeX/.tinytex"))
            else:
                self.assertIn("-xf", args)
                (cwd / "TinyTeX").mkdir()
                (cwd / "TinyTeX" / ".tinytex").touch()

        with patch.object(archive, "_run", side_effect=run) as calls:
            root = archive.unpack(self.release, self.stage, self.cancelled)
        self.assertEqual(calls.call_count, 2)
        self.assertEqual(list(self.stage.iterdir()), [root])
        self.assertEqual(root, self.stage / "TinyTeX")

    def test_corrupt_or_unsupported_archives_fail_closed(self):
        with patch.object(archive, "_run") as run:
            self.release.write_bytes(self.release.read_bytes()[:-1])
            with self.assertRaisesRegex(archive.InstallError, "安装包"):
                archive.unpack(self.release, self.stage, self.cancelled)
            self.tar.unlink()
            with self.assertRaisesRegex(archive.InstallError, "tar.exe"):
                archive.unpack(self.release, self.stage, self.cancelled)
            run.assert_not_called()

    def test_unsafe_listing_fails_before_extraction(self):
        for record in (row(b"../file"), row(b"TinyTeX/../file"), row(b"TinyTeX/stream:name"),
                       row(b"TinyTeX/folder\\file"), row(b"TinyTeX/.TINYTEX"), row(b"TinyTeX/path."),
                       row(b"TinyTeX/CON.txt"), row(b"TinyTeX/link", b"l"),
                       row(b"TinyTeX/huge", size=2 * 1024**3), b"unsupported format"):
            with self.subTest(record=record), self.assertRaises(archive.InstallError):
                archive._listing([row(b"TinyTeX/.tinytex"), record], self.cancelled)

    def test_verify_only_probes_staged_tools_in_disposable_workspace(self):
        root = self.stage / "TinyTeX"
        binaries = root / "bin" / "windows"
        binaries.mkdir(parents=True)
        for name in ("xelatex.exe", "lualatex.exe", "pdflatex.exe"):
            (binaries / name).touch()
        with patch.object(archive.subprocess, "Popen") as popen:
            proc = popen.return_value.__enter__.return_value
            proc.returncode = 0

            def finish():
                args, kwargs = popen.call_args
                self.assertEqual(Path(args[0][0]).parent, binaries)
                self.assertFalse(kwargs["shell"])
                self.assertNotIn("USER_TOKEN", kwargs["env"])
                self.assertEqual(kwargs["env"]["HOME"], str(kwargs["cwd"]))
                self.assertEqual(kwargs["cwd"].parent, self.stage)
                if "-no-shell-escape" in args[0]:
                    self.assertTrue((kwargs["cwd"] / "check.tex").is_file())
                    if Path(args[0][0]).name == "xelatex.exe":
                        self.assertIn("-no-pdf", args[0])
                        (kwargs["cwd"] / "check.xdv").write_bytes(b"xdv")
                    else:
                        (kwargs["cwd"] / "check.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
                return 0

            proc.poll.side_effect = finish
            archive.verify(root, self.cancelled)
            self.assertEqual(popen.call_count, 3)
            self.assertEqual(list(self.stage.iterdir()), [root])
            proc.poll.side_effect = None
            proc.poll.return_value = 0
            with self.assertRaisesRegex(archive.InstallError, "编译检查"):
                archive.verify(root, self.cancelled)

    def test_cancel_stops_a_running_tool_and_prevents_new_processes(self):
        with patch.object(archive.subprocess, "Popen") as popen:
            proc = popen.return_value.__enter__.return_value
            proc.poll.side_effect = self.cancelled.set
            with self.assertRaisesRegex(archive.InstallError, "取消"):
                archive._run(self.tar, [], self.stage, self.cancelled, 10, "failed")
            proc.kill.assert_called_once()
            with self.assertRaisesRegex(archive.InstallError, "取消"):
                archive.unpack(self.release, self.stage, self.cancelled)
            popen.assert_called_once()
