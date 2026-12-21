"""Verify font migration and both HTML rendering paths without a network connection."""
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src/note"))
from backend.export import generate_export_html
from scripts import vendor_assets as vendor


class VectorFonts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dest = Path(folder.name).resolve()
        self.target = self.dest / "mathjax"
        self.spec = next(item for item in vendor.PACKAGES if item["name"] == "mathjax")
        self.pin = vendor.load_json(vendor.LOCK_PATH)["mathjax"]

    def test_archive_is_verified_but_its_vector_files_are_not_extracted(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as archive:
            for key in ["tex-mml-chtml.js", *vendor.VECTOR_FILES]:
                item = tarfile.TarInfo("package/es5/" + key)
                item.size = 3
                archive.addfile(item, io.BytesIO(b"old"))
        with patch.object(vendor, "fetch", return_value=buf.getvalue()):
            with self.assertRaisesRegex(RuntimeError, "Hash mismatch"):
                vendor.vendor_npm(self.spec, self.target, self.pin, False)
            self.assertFalse(self.target.exists())
            fake = {"hashes": {"tarball": vendor.sha256(buf.getvalue())}}
            self.assertEqual(vendor.vendor_npm(self.spec, self.target, fake, False), fake["hashes"])
        self.assertEqual((self.target / "tex-mml-chtml.js").read_bytes(), b"old")
        for key in vendor.VECTOR_FILES:
            self.assertFalse((self.target / key).exists())

    def test_cached_install_replaces_old_fonts_offline_and_detects_stale_copy(self):
        self.target.mkdir()
        marker = self.target / ".complete"
        marker.write_text(self.pin["hashes"]["tarball"], encoding="utf8")
        (self.target / "LICENSE").write_text("test", encoding="utf8")
        for key in vendor.VECTOR_FILES:
            vendor.write_file(self.target / key, b"stale")
        with patch.object(vendor, "PACKAGES", [self.spec]), \
                patch.object(vendor, "fetch", side_effect=AssertionError("unexpected network access")), \
                patch.object(sys, "argv", ["vendor_assets.py", "--dest", str(self.dest)]):
            self.assertEqual(vendor.main(), 0)
            self.assertTrue(vendor.check_complete(self.dest)[0])
            manifest = json.loads((self.dest / "MANIFEST.json").read_text(encoding="utf8"))
            self.assertEqual(manifest["packages"]["mathjax"]["hashes"], self.pin["hashes"])
            self.assertEqual(marker.read_text(), self.pin["hashes"]["tarball"])
            for key, src in vendor.VECTOR_FILES.items():
                self.assertEqual((self.target / key).read_bytes(), src.read_bytes())
                self.assertEqual(vendor.sha256(src.read_bytes()), self.pin["hashes"][key])
            (self.target / next(iter(vendor.VECTOR_FILES))).write_bytes(b"broken")
            self.assertFalse(vendor.check_complete(self.dest)[0])
            self.assertEqual(vendor.main(), 0)
            self.assertTrue(vendor.check_complete(self.dest)[0])

    def test_local_preview_keeps_chtml_and_download_uses_svg(self):
        for local in [True, False]:
            html = generate_export_html("Vectors", r"$\boldsymbol{\vec{x}}$", "", local_assets=local)
            expected = ("/static/vendor/mathjax/tex-mml-chtml.js" if local else
                        "https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-mml-svg.js")
            self.assertIn(expected, html)
            self.assertEqual(html.count("tex-mml-"), 1)
            self.assertIn("MathJax.startup.defaultPageReady()", html)
            self.assertNotIn("MathJax.typeset()", html)
