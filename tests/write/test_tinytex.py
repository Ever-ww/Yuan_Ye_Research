"""Exercise the real Write routes without downloading or installing any binaries."""
import asyncio
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import tex, tex_archive, tex_download as download, tex_receipt
from write.api import create_app
from write.tinytex import Installer

API = "/api/write/"
START = API + "tinytex/install"
CANCEL = API + "tinytex/cancel"
STATUS = API + "compilers"
CONTROL = {"x-yy-control": "1"}
BUNDLE = b"12345678"


class InstallTest(unittest.IsolatedAsyncioTestCase):
    def replace(self, module, key, value):
        mock = patch.object(module, key, value)
        self.addCleanup(mock.stop)
        mock.start()

    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        base = Path(folder.name)
        self.root = base / "YY-Research" / "Tools" / "TinyTeX"
        self.gate = asyncio.Event()
        self.began = asyncio.Event()
        self.transfers = 0
        self.bundle = BUNDLE
        self.replace(tex, "tinytex_root", lambda: self.root)
        self.replace(tex, "executable", lambda engine: engine == "pdflatex" and (self.root / "marker").is_file())
        self.replace(download, "SIZE", len(BUNDLE))
        self.replace(download, "SHA256", hashlib.sha256(BUNDLE).hexdigest())
        if sys.platform != "win32":
            self.replace(tex_receipt, "_protect", lambda plain: b"fixture")

        async def transfer(path, progress):
            self.transfers += 1
            path.write_bytes(self.bundle)
            progress(len(self.bundle), 42)
            self.began.set()
            await self.gate.wait()

        def extract(path, stage, cancelled):
            self.assertEqual(path.read_bytes(), BUNDLE)
            root = stage / "TinyTeX"
            root.mkdir()
            (root / "marker").touch()
            return root

        self.replace(download, "download", transfer)
        self.replace(tex_archive, "unpack", extract)
        self.replace(tex_archive, "verify", lambda root, event: self.assertFalse(self.root.exists()))
        self.installer = Installer()
        with patch("write.api.compiler.Installer", return_value=self.installer):
            app = create_app(base / "data", "fixture")
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test",
                                        headers={"x-yy-write-token": "fixture"})
        self.addAsyncCleanup(self.client.aclose)
        self.addAsyncCleanup(self.installer.close)

    async def finish(self):
        self.gate.set()
        await asyncio.wait_for(asyncio.shield(self.installer.task), 5)
        return (await self.client.get(STATUS)).json()

    async def test_parallel_tabs_share_task_and_plugin_is_busy(self):
        jobs = await asyncio.gather(*(self.client.post(START, json={}) for _ in range(3)))
        await asyncio.wait_for(self.began.wait(), 3)
        ids = {r.json()["tinytex"]["id"] for r in jobs}
        self.assertEqual(len(ids), 1)
        progress = (await self.client.get(STATUS)).json()["tinytex"]
        self.assertEqual(progress["state"], "downloading")
        self.assertEqual(progress["speed"], 42)
        self.assertEqual(progress["downloaded"], len(BUNDLE))
        blocked = await self.client.post("/_yy/service", headers=CONTROL, json={"confirmLive": True})
        self.assertEqual(blocked.status_code, 409)
        self.assertTrue(blocked.json()["busy"])
        data = await self.finish()
        self.assertEqual(data["engines"], ["pdflatex"])
        self.assertEqual(data["tinytex"]["state"], "ready")
        self.assertEqual(data["tinytex"]["recorded"], 1)
        receipt = (self.root / tex_receipt.RECEIPT).read_bytes()
        self.assertTrue(receipt)
        self.assertNotIn(b"YY-TinyTeX/1", receipt)
        self.assertFalse((await self.client.get("/_yy/service", headers=CONTROL)).json()["busy"])
        await self.client.post(START, json={})
        self.assertEqual(self.transfers, 1)
        self.assertEqual(list(self.root.parent.iterdir()), [self.root])

    async def test_cancellation_and_retry_are_bound_to_job(self):
        first = (await self.client.post(START, json={})).json()["tinytex"]["id"]
        await asyncio.wait_for(self.began.wait(), 3)
        cancelled = await self.client.post(CANCEL, json={"id": first})
        self.assertEqual(cancelled.json()["tinytex"]["state"], "cancelled")
        self.assertFalse(list(self.root.parent.iterdir()))
        second = (await self.client.post(START, json={})).json()["tinytex"]["id"]
        self.assertNotEqual(first, second)
        self.assertEqual((await self.client.post(CANCEL, json={"id": first})).status_code, 409)
        self.assertEqual((await self.finish())["tinytex"]["state"], "ready")

    async def test_corruption_never_extracts_and_retry_can_succeed(self):
        self.bundle = b"00000000"
        with patch.object(tex_archive, "unpack") as unpack:
            await self.client.post(START, json={})
            data = await self.finish()
            self.assertIn("校验失败", data["tinytex"]["error"])
            self.assertEqual(data["tinytex"]["state"], "error")
            unpack.assert_not_called()
        self.assertFalse(list(self.root.parent.iterdir()))
        self.bundle = BUNDLE
        await self.client.post(START, json={})
        self.assertEqual((await self.finish())["tinytex"]["state"], "ready")

    async def test_existing_directory_and_failed_probe_never_publish(self):
        with patch.object(tex_archive, "verify", side_effect=OSError("sensitive path")):
            await self.client.post(START, json={})
            data = await self.finish()
            self.assertEqual(data["tinytex"]["state"], "error")
            self.assertNotIn("sensitive", str(data))
            self.assertFalse(self.root.exists())
        self.root.mkdir()
        (self.root / "keep").write_text("keep")
        await self.client.post(START, json={})
        self.assertIn("未覆盖", (await self.finish())["tinytex"]["error"])
        self.assertEqual((self.root / "keep").read_text(), "keep")
        self.assertEqual(self.transfers, 1)

    async def test_failed_receipt_does_not_publish_or_leave_staging_files(self):
        with patch.object(tex_receipt, "_protect", side_effect=OSError("private details")):
            await self.client.post(START, json={})
            data = await self.finish()
        self.assertEqual(data["tinytex"]["state"], "error")
        self.assertIn("安装清单", data["tinytex"]["error"])
        self.assertNotIn("private details", str(data))
        self.assertFalse(list(self.root.parent.iterdir()))

    async def test_only_authorized_empty_body_and_supported_system(self):
        self.assertEqual((await self.client.post(START, json={}, headers={"x-yy-write-token": "wrong"})).status_code, 403)
        self.assertEqual((await self.client.post(START, json={"url": "https://example.org"})).status_code, 422)
        self.installer.root = None
        self.assertFalse((await self.client.get(STATUS)).json()["tinytex"]["supported"])
        self.assertEqual((await self.client.post(START, json={})).status_code, 409)
        self.assertEqual(self.transfers, 0)


class WindowsBuildTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "Windows XeTeX driver handling")
    def test_unicode_tex_installation_uses_own_driver_and_fresh_xdv(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tool = root / "中文路径" / "xelatex.exe"
            calls = []

            def typeset(executable, args, cwd, deadline):
                calls.append(executable)
                if executable == tool:
                    self.assertIn("-no-pdf", args)
                    self.assertFalse((cwd / "my paper.xdv").exists())
                    (cwd / "my paper.xdv").write_bytes(b"new")
                else:
                    self.assertEqual(executable, tool.with_name("xdvipdfmx.exe"))
                    self.assertEqual(args[-2:], ["./my paper.pdf", "./my paper.xdv"])
                    (cwd / "my paper.pdf").write_bytes(b"%PDF-1.7\n%%EOF")
                return ""

            with patch.object(tex, "executable", return_value=tool), patch.object(tex, "_run", typeset):
                tex.build(root, {"my paper.tex": b"source"}, "my paper.tex", "xelatex")
            self.assertEqual(len(calls), 4)


class DownloadTest(unittest.IsolatedAsyncioTestCase):
    async def transfer(self, handler, initial=b""):
        with tempfile.TemporaryDirectory() as tmp, patch.object(download, "SIZE", len(BUNDLE)):
            path = Path(tmp) / "package"
            path.write_bytes(initial)
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                await download._transfer(client, download.SOURCES[0], path, lambda *_: None)
            return path.read_bytes()

    async def test_resume_and_range_ignored(self):
        def resume(request):
            self.assertEqual(request.headers.get("Range"), "bytes=3-")
            if request.url.host == "github.com":
                return httpx.Response(302, headers={"location": "https://release-assets.githubusercontent.com/a"})
            return httpx.Response(206, headers={"content-range": "bytes 3-7/8"}, content=BUNDLE[3:])

        self.assertEqual(await self.transfer(resume, BUNDLE[:3]), BUNDLE)
        self.assertEqual(await self.transfer(lambda _: httpx.Response(200, content=BUNDLE), b"old"), BUNDLE)

    async def test_reject_external_redirects_and_incorrect_lengths(self):
        for url in ("http://github.com/a", "https://example.org/", "https://github.com:123/a", "https://u@github.com/"):
            with self.assertRaisesRegex(tex_archive.InstallError, "受信任"):
                await self.transfer(lambda _: httpx.Response(302, headers={"location": url}))
        with self.assertRaisesRegex(tex_archive.InstallError, "大小"):
            await self.transfer(lambda _: httpx.Response(200, content=BUNDLE + b"!"))
        with self.assertRaisesRegex(tex_archive.InstallError, "范围"):
            await self.transfer(lambda _: httpx.Response(206, content=BUNDLE[3:]), BUNDLE[:3])
