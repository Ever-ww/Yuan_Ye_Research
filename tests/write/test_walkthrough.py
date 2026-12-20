"""Write's tutorial may run a fixed example, never a user's project or assistant."""

import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import httpx

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend/src"))
from write import tex, walkthrough
from write.api import create_app


class Walkthrough(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        isolated = patch.dict(os.environ, YY_NOTE_DATA="", YY_SHARED_SKILLS_DATA="", YY_WRITE_ORCA_DISABLED="1")
        isolated.start()
        self.addCleanup(isolated.stop)
        bridge = patch("write.assistant.bridge", side_effect=AssertionError("unexpected assistant request"))
        self.assistant = bridge.start()
        self.addCleanup(bridge.stop)
        app = create_app(Path(data.name), "test")
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                        base_url="http://test/api/write/", headers={"x-yy-write-token": "test"})
        self.addAsyncCleanup(self.client.aclose)

    async def asyncTearDown(self):
        self.assistant.assert_not_called()
        self.assertEqual((await self.client.get("projects")).json(), [])

    async def test_sample_zip_opens_in_existing_import_preview(self):
        data = (await self.client.get("sample")).json()
        self.assertEqual(data["main"], "main.tex")
        self.assertIn("Sparse attention reduces the cost", data["files"]["main.tex"])
        download = await self.client.get("sample.zip")
        self.assertEqual(download.headers["content-type"], "application/zip")
        with ZipFile(io.BytesIO(download.content)) as bundle:
            self.assertEqual({name: bundle.read(name).decode() for name in bundle.namelist()}, data["files"])
        preview = await self.client.post("import/preview", files={"file": ("sample.zip", download.content)})
        self.assertEqual(preview.status_code, 200)
        self.assertEqual(preview.json()["main"], data["main"])
        self.assertEqual({row["path"] for row in preview.json()["files"] if row["kind"] == "file"}, set(data["files"]))

    async def test_compile_is_explicit_fixed_and_disposable(self):
        paths = []

        def build(work, files, main, engine, stop_on_error):
            paths.append(work)
            self.assertEqual(list(work.iterdir()), [])
            self.assertEqual({name: data.decode() for name, data in files.items()}, walkthrough.SOURCES)
            self.assertEqual((main, engine, stop_on_error), ("main.tex", "pdflatex", True))
            if len(paths) == 1:
                raise tex.BuildError("private compiler details")
            pdf = work / "main.pdf"
            pdf.write_bytes(b"%PDF-test")
            return pdf, "", False

        with patch.object(tex, "build", side_effect=build):
            self.assertEqual((await self.client.get("sample/compile")).status_code, 405)
            for fields in [{"path": "../x"}, {"files": {}}, {"engine": "unknown"}, {"args": ["extra"]}]:
                response = await self.client.post("sample/compile", json={"engine": "pdflatex", **fields})
                self.assertEqual(response.status_code, 422)
            self.assertEqual(paths, [])
            failed = await self.client.post("sample/compile", json={"engine": "pdflatex"})
            self.assertEqual(failed.status_code, 422)
            self.assertNotIn("private compiler details", failed.text)
            result = await self.client.post("sample/compile", json={"engine": "pdflatex"})
            self.assertEqual(result.content, b"%PDF-test")
        self.assertEqual(len(paths), 2)
        self.assertTrue(all(not folder.exists() for folder in paths))

    async def test_real_example_with_available_pdflatex(self):
        cached = ROOT / ".cache/TinyTeX/bin/windows"
        path = os.pathsep.join((os.environ.get("PATH", ""), str(cached)))
        with patch.dict(os.environ, PATH=path):
            if not tex.executable("pdflatex"):
                self.skipTest("local pdfLaTeX unavailable")
            result = await self.client.post("sample/compile", json={"engine": "pdflatex"})
            self.assertEqual(result.status_code, 200, result.content[:200])
            self.assertEqual(result.headers["content-type"], "application/pdf")
            self.assertTrue(result.content.startswith(b"%PDF-") and result.content.rstrip().endswith(b"%%EOF"))


if __name__ == "__main__":
    unittest.main()
