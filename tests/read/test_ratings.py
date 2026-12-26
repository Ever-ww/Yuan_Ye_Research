"""Read publication ratings through the real API, PDF store and SQLite database, offline."""

import asyncio
import io
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import httpx
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app  # noqa: E402
from read.easyscholar import EasyScholarError  # noqa: E402
from read.publication import PublicationError  # noqa: E402


KEY = "fixture-easyscholar-key"
OTHER_KEY = "different-test-account"
DOI = "10.1234/yy-test"
BADGES = [{"key": "sci", "label": "JCR", "value": "Q1"}]


class RatingsAPI(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.credentials = self.root / "easyscholar.dat"
        lookup = patch("read.ratings.easyscholar.lookup", return_value=BADGES)
        self.lookup = lookup.start()
        self.addCleanup(lookup.stop)
        crossref = patch("read.ratings.publication._fetch", return_value={
            "status": "ok", "message": {"type": "journal-article", "DOI": DOI, "container-title": ["Nature"]},
        })
        self.crossref = crossref.start()
        self.addCleanup(crossref.stop)
        await self.start()

    async def start(self):
        with patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1"}, clear=True):
            app = create_app(self.root, "test-token")
        self.client = httpx.AsyncClient(
            base_url="http://test/api/read/", headers={"x-yy-read-token": "test-token"},
            transport=httpx.ASGITransport(app=app),
        )
        self.addAsyncCleanup(self.client.aclose)
        self.revision = (await self.settings())["revision"]

    async def request(self, method, path, status=200, **options):
        res = await self.client.request(method, path, **options)
        self.assertNotIn(KEY, res.text)
        self.assertNotIn(OTHER_KEY, res.text)
        self.assertEqual(res.status_code, status, res.text)
        if status != 403:
            self.assertEqual(res.headers.get("cache-control"), "no-store")
        return res.json()

    async def settings(self):
        return await self.request("GET", "easyscholar/settings")

    async def change(self, action, status=200, **body):
        result = await self.request("POST", f"easyscholar/{action}", status,
                                    json={"revision": self.revision, **body})
        if status == 200 and action != "test":
            self.assertNotEqual(self.revision, result["revision"])
            self.revision = result["revision"]
        return result

    async def paper(self, name="a.pdf", doi=None):
        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        if doi:
            writer.add_metadata({"/DOI": doi})
        data = io.BytesIO()
        writer.write(data)
        item = await self.request("POST", "files", 201, files={"file": (name, data.getvalue())})
        return item["id"]

    async def query(self, uid, status=200, **body):
        return await self.request("POST", f"items/{uid}/rating", status,
                                  json={"revision": self.revision, **body})

    async def ratings(self):
        return {item["id"]: item.get("rating", {}) for item in await self.request("GET", "items")}

    async def test_auth_validation_and_unsaved_connection_test(self):
        uid = await self.paper(doi=DOI)
        self.assertFalse((await self.settings())["configured"])
        self.assertEqual((await self.ratings())[uid], {})
        for route in ("easyscholar/settings", "easyscholar/test", "easyscholar/save",
                      "easyscholar/clear", "easyscholar/clear-cache", f"items/{uid}/rating"):
            await self.request("GET" if route.endswith("settings") else "POST", route, 403,
                               headers={"x-yy-read-token": ""})
        await self.change("test", 409)
        await self.change("save", 409, automatic=True)
        await self.change("save", 422, key=KEY, automatic=1)
        await self.change("save", 422, key=KEY, automatic=True, hiddenMetrics=["invalid"])
        await self.change("save", 422, key=KEY, automatic=True, url="https://example.org")
        await self.change("test", 422, key=KEY + " invalid")
        await self.query(uid, 422, key=KEY)
        await self.query(uid, 409)
        self.lookup.assert_not_called()
        self.crossref.assert_not_called()
        await self.change("test", key=KEY)
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.lookup.return_value = []
        await self.change("test", 502, key=KEY)
        self.assertFalse(self.credentials.exists())
        self.assertFalse((await self.settings())["configured"])
        self.assertEqual((await self.settings())["cacheCount"], 0)

    async def test_secret_roundtrip_revision_and_account_isolation(self):
        uid = await self.paper(doi=DOI)
        stale = self.revision
        await self.change("save", key=KEY, automatic=False)
        self.assertTrue(self.credentials.is_file())
        if os.name == "nt":
            self.assertNotIn(KEY.encode(), self.credentials.read_bytes())
        else:
            self.assertEqual(self.credentials.stat().st_mode & 0o077, 0)
        await self.change("save", 409, revision=stale, key=OTHER_KEY, automatic=True)
        await self.query(uid, 409, revision=stale)
        await self.query(uid, 409, automatic=True)
        await self.change("save", automatic=True, hiddenMetrics=["sciif", "ccf"])
        self.lookup.assert_not_called()
        self.crossref.assert_not_called()
        await self.query(uid, automatic=True)
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.crossref.assert_called_once_with(DOI)
        self.assertNotIn(KEY.encode(), (self.root / "library.sqlite3").read_bytes())
        stale = self.revision
        await self.start()
        self.assertNotEqual(self.revision, stale)
        await self.change("clear", 409, revision=stale)
        self.assertTrue((await self.settings())["automatic"])
        self.assertEqual((await self.settings())["hiddenMetrics"], ["sciif", "ccf"])
        self.assertEqual((await self.ratings())[uid]["hiddenMetrics"], ["sciif", "ccf"])
        self.assertTrue((await self.query(uid, automatic=True))["fromCache"])
        self.lookup.assert_called_once()
        await self.change("test")
        self.lookup.assert_called_with(KEY, "Nature")
        await self.change("test", key=OTHER_KEY)
        self.assertEqual((await self.settings())["cacheCount"], 1)
        await self.change("save", key=OTHER_KEY, automatic=False)
        self.assertEqual((await self.settings())["cacheCount"], 0)
        self.assertNotIn("metrics", (await self.ratings())[uid])
        self.assertFalse((await self.query(uid))["fromCache"])
        self.lookup.assert_called_with(OTHER_KEY, "Nature")
        self.crossref.assert_called_once()
        await self.change("clear")
        self.assertFalse(self.credentials.exists())
        await self.start()
        settings = await self.settings()
        self.assertFalse(settings["configured"])
        self.assertFalse(settings["automatic"])
        self.assertEqual(settings["cacheCount"], 0)
        saved = (await self.ratings())[uid]
        self.assertEqual((saved["doi"], saved["publication"]), (DOI, "Nature"))
        self.assertNotIn("metrics", saved)
        await self.query(uid, 409)

    async def test_auto_guard_and_doi_matching(self):
        await self.change("save", key=KEY, automatic=True)
        uid = await self.paper()
        await self.query(uid, 422, automatic=True)
        for options in ({"refresh": True}, {"publication": "Journal"}, {"doi": DOI}):
            await self.query(uid, 422, automatic=True, **options)
        await self.query(uid, 422, doi="https://example.org/invalid")
        await self.query(uid, 422, doi="10.48550/arXiv.1234.56789")
        self.crossref.assert_not_called()
        self.lookup.assert_not_called()
        answer = await self.query(uid, doi=f"https://doi.org/{DOI}")
        self.assertEqual((answer["doi"], answer["publication"]), (DOI, "Nature"))
        self.crossref.assert_called_once_with(DOI)
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.crossref.side_effect = PublicationError("Crossref 查询失败。")
        await self.query(uid, 422, doi="10.1234/other")
        self.assertEqual((await self.ratings())[uid]["doi"], DOI)
        self.lookup.assert_called_once()

    async def test_clear_correction_reidentifies_pdf_and_invalid_cache_is_repaired(self):
        uid = await self.paper(doi=DOI)
        await self.change("save", key=KEY, automatic=False)
        await self.query(uid, publication="Other journal")
        self.assertEqual((await self.query(uid, refresh=True))["publication"], "Other journal")
        self.crossref.assert_not_called()
        self.assertEqual((await self.query(uid, publication=""))["publication"], "Nature")
        self.crossref.assert_called_once_with(DOI)
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE publication_ratings SET metrics = '[{}]'")
        db.close()
        self.assertNotIn("metrics", (await self.ratings())[uid])
        self.assertFalse((await self.query(uid))["fromCache"])
        self.assertEqual((await self.ratings())[uid]["metrics"], BADGES)
        self.crossref.assert_called_once()

    async def test_concurrent_same_venue_refresh_and_cache_clear(self):
        first, second = await self.paper(doi=DOI), await self.paper("b.pdf")
        await self.change("save", key=KEY, automatic=False)
        one, two = await asyncio.gather(
            self.query(first, publication="  Journal   & Science "),
            self.query(second, publication="journal & Ｓcience"),
        )
        self.assertEqual(one["publication"], "Journal & Science")
        self.assertEqual({one["fromCache"], two["fromCache"]}, {False, True})
        self.lookup.assert_called_once()
        self.crossref.assert_not_called()
        self.assertEqual((await self.settings())["cacheCount"], 1)
        self.lookup.return_value = [{"key": "sci", "label": "JCR", "value": "Q2"}]
        self.assertFalse((await self.query(second, refresh=True))["fromCache"])
        self.assertEqual(self.lookup.call_count, 2)
        for rating in (await self.ratings()).values():
            self.assertEqual(rating["metrics"], self.lookup.return_value)
        cleared = await self.change("clear-cache")
        self.assertTrue(cleared["configured"])
        self.assertEqual(cleared["cacheCount"], 0)
        for rating in (await self.ratings()).values():
            self.assertNotIn("metrics", rating)
        self.assertFalse((await self.query(first))["fromCache"])
        self.lookup.assert_called_with(KEY, "Journal & Science")
        self.crossref.assert_not_called()

    async def test_misses_expire_first_and_failed_refresh_keeps_good_data(self):
        uid, other = await self.paper(), await self.paper("b.pdf")
        await self.change("save", key=KEY, automatic=False)
        old = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        with patch("read.ratings.now", return_value=old):
            await self.query(uid, publication="Nature")
            self.lookup.return_value = []
            await self.query(other, publication="Unknown")
        before = await self.ratings()
        self.assertFalse(before[uid]["stale"])
        self.assertTrue(before[other]["stale"])
        self.assertFalse((await self.query(other))["fromCache"])
        miss = await self.query(other)
        self.assertTrue(miss["fromCache"])
        self.assertEqual(miss["metrics"], [])
        await self.query(uid, 502, refresh=True)
        self.assertEqual((await self.ratings())[uid], before[uid])
        self.lookup.side_effect = EasyScholarError("查询失败。")
        await self.query(uid, 502, refresh=True)
        await self.query(uid, 502, publication="Different venue")
        self.assertEqual((await self.ratings())[uid], before[uid])
        self.assertEqual((await self.settings())["cacheCount"], 2)

    async def test_only_existing_non_deleted_papers_can_be_queried(self):
        folder = await self.request("POST", "folders", 201, json={"name": "folder"})
        uid = await self.paper(doi=DOI)
        await self.change("save", key=KEY, automatic=True)
        await self.request("PATCH", f"items/{uid}", json={"deleted": True})
        ratings = await self.ratings()
        for target in (uid, folder["id"], "0" * 32, "invalid"):
            self.assertFalse(ratings.get(target))
            await self.query(target, 404, publication="Nature")
        self.crossref.assert_not_called()
        self.lookup.assert_not_called()

    async def test_clear_during_lookup_does_not_repopulate_data(self):
        uid = await self.paper()
        await self.change("save", key=KEY, automatic=True)
        started, resume = threading.Event(), threading.Event()

        def wait_for_clear(_secret, _venue):
            started.set()
            self.assertTrue(resume.wait(10), "Clearing settings waited on the network")
            return BADGES

        self.lookup.side_effect = wait_for_clear
        query = asyncio.create_task(self.query(uid, 409, publication="Nature"))
        try:
            self.assertTrue(await asyncio.to_thread(started.wait, 5))
            await asyncio.wait_for(self.change("clear"), timeout=5)
        finally:
            resume.set()
            await query
        self.assertFalse(self.credentials.exists())
        self.assertEqual((await self.settings())["cacheCount"], 0)
        self.assertFalse((await self.ratings())[uid])
