"""Read publication ratings through the real API, PDF store and SQLite database, offline."""

import asyncio
import io
import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import httpx
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app  # noqa: E402
from read.easyscholar import EasyScholarError, KNOWN_METRICS, Ranks, _parse  # noqa: E402
from read.provider_config import write_settings  # noqa: E402
from read.publication import PublicationError  # noqa: E402


KEY = "fixture-easyscholar-key"
OTHER_KEY = "different-test-account"
DOI = "10.1234/yy-test"
BADGES = [{"key": "sci", "label": "JCR", "value": "Q1"}]
DEFAULTS = ["sciif", "sci", "sciUp", "ccf"]


def ranks(metrics):
    return Ranks(metrics, {item["key"]: item["label"] for item in metrics})


class RatingsAPI(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.credentials = self.root / "easyscholar.dat"
        lookup = patch("read.ratings.easyscholar.lookup", return_value=ranks(BADGES))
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

    def assert_options(self, result, *extensions):
        self.assertNotIn("marketSuggestions", result)
        self.assertCountEqual([row["key"] for row in result["metricOptions"]], [*KNOWN_METRICS, *extensions])

    def stored_options(self):
        with closing(sqlite3.connect(self.root / "library.sqlite3")) as db:
            return dict(db.execute("SELECT metric_key, label FROM publication_metric_options"))

    async def change(self, action, status=200, **body):
        result = await self.request("POST", f"easyscholar/{action}", status,
                                    json={"revision": self.revision, **body})
        if status == 200 and action == "sync":
            self.assertEqual(self.revision, result["revision"])
        elif status == 200 and action != "test":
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
        for route in ("easyscholar/settings", "easyscholar/test", "easyscholar/save", "easyscholar/sync",
                      "easyscholar/clear", "easyscholar/clear-cache", f"items/{uid}/rating"):
            await self.request("GET" if route.endswith("settings") else "POST", route, 403,
                               headers={"x-yy-read-token": ""})
        await self.change("test", 409)
        await self.change("sync", 409)
        await self.change("sync", 422, key=KEY)
        await self.change("save", 409, automatic=True)
        await self.change("save", 422, key=KEY, automatic=1)
        await self.change("save", 422, key=KEY, automatic=True, selectedMetrics=["invalid"])
        await self.change("save", 422, key=KEY, automatic=True, selectedMetrics=[KEY])
        await self.change("save", 422, key=KEY, automatic=True, selectedMetrics=[1])
        await self.change("save", 422, key=KEY, automatic=True, url="https://example.org")
        await self.change("test", 422, key=KEY + " invalid")
        await self.query(uid, 422, key=KEY)
        await self.query(uid, 409)
        self.lookup.assert_not_called()
        self.crossref.assert_not_called()
        await self.change("test", key=KEY)
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.lookup.return_value = Ranks([], {"accountField": "accountField"})
        await self.change("test", 502, key=KEY)
        self.assertFalse(self.credentials.exists())
        self.assertFalse((await self.settings())["configured"])
        self.assertEqual((await self.settings())["cacheCount"], 0)
        self.assertNotIn("accountField", str(await self.settings()))
        self.assertEqual(self.stored_options(), {})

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
        await self.change("save", automatic=True, selectedMetrics=["sciif", "ccf"])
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
        self.assertEqual((await self.settings())["selectedMetrics"], ["sciif", "ccf"])
        self.assertEqual((await self.ratings())[uid]["selectedMetrics"], ["sciif", "ccf"])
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

    async def test_default_metrics_and_independent_account_fields(self):
        fresh = await self.settings()
        self.assertFalse(fresh["configured"])
        self.assertNotIn("ratingPreview", fresh)
        self.assert_options(fresh)
        self.assertEqual(fresh["selectedMetrics"], DEFAULTS)
        options = {row["key"]: row for row in fresh["metricOptions"]}
        for key in (*DEFAULTS, "sciif5", "jci", "eii", "cssci"):
            self.assertEqual(options[key]["category"], "publication")
        uibe = options["uibe"]
        self.assertEqual((uibe["key"], uibe["label"], uibe["category"]), ("uibe", "对外经济贸易大学", "school"))
        self.assertIn("外经贸", uibe["aliases"])
        self.assertNotIn("uibe", fresh["selectedMetrics"])
        # Settings for unrelated UI options must not invalidate the saved credential.
        write_settings(self.credentials, {"key": KEY, "automatic": True, "unrelated": ["x"]})
        await self.start()
        stored = await self.settings()
        self.assertTrue(stored["configured"] and stored["automatic"])
        self.assertEqual(stored["selectedMetrics"], DEFAULTS)
        self.lookup.assert_not_called()

    async def test_only_builtin_fields_are_offered_by_default(self):
        settings = await self.settings()
        options = settings["metricOptions"]
        # Check the appendix independently of the dictionary used by the API.
        schools = {
            "fdu": "复旦大学", "sjtu": "上海交通大学", "xmu": "厦门大学", "ruc": "中国人民大学",
            "swufe": "西南财经大学", "swjtu": "西南交通大学", "uibe": "对外经济贸易大学",
            "xdu": "西安电子科技大学", "sdufe": "山东财经大学", "nju": "南京大学",
            "cqu": "重庆大学", "hhu": "河海大学", "xju": "新疆大学", "cug": "中国地质大学",
            "scu": "四川大学", "cju": "长江大学", "zju": "浙江大学", "cufe": "中央财经大学",
            "cpu": "中国药科大学",
        }
        publications = {
            "sci", "sciif", "ccf", "sciUp", "ssci", "sciBase", "sciif5", "jci", "sciwarn", "eii",
            "ahci", "pku", "cssci", "cscd", "zhongguokejihexin", "ajg", "fms", "utd24", "ft50", "esi",
            "sciUpSmall", "sciUpTop", "xr", "xrWarn", "xrTop", "xrSmall",
        }
        self.assertEqual({row["key"]: row["label"] for row in options if row["category"] == "school"}, schools)
        self.assertCountEqual([row["key"] for row in options if row["category"] == "publication"], publications)
        self.assertEqual(len(options), len(schools) + len(publications))
        self.assertNotIn("marketSuggestions", settings)
        self.assertNotIn("上海财经大学", str(settings))
        self.assertNotIn("Scopus", str(settings))
        await self.change("save", 422, key=KEY, automatic=False, selectedMetrics=["SUFE"])
        self.lookup.assert_not_called()

    async def test_only_discovered_sufe_datasets_are_selectable_with_school_aliases(self):
        await self.change("save", key=KEY, automatic=False)
        self.lookup.return_value = _parse({"code": 200, "data": {"customRank": {"rankInfo": [
            {"uuid": "sufe-local", "abbName": "SUFE"},
            {"uuid": "sufe-overseas", "abbName": "SUFE", "name": "国际期刊"},
            {"uuid": "example", "name": "White list"},
        ]}}}, KEY)
        settings = await self.change("sync")
        self.assertNotIn("marketSuggestions", settings)
        self.assert_options(await self.settings())
        custom = [row for row in settings["metricOptions"] if row["category"] == "custom"]
        self.assertEqual(len(custom), 3)
        schools = [row for row in custom if row.get("school")]
        self.assertEqual(len(schools), 2)
        for row in schools:
            self.assertIn("上海财经大学", row["aliases"])
            self.assertIn("上财", row["aliases"])
        selected = [row["key"] for row in schools]
        self.assertEqual(len(set(selected)), 2)
        saved = await self.change("save", automatic=False, selectedMetrics=selected)
        self.assert_options(saved, *selected)
        self.assertEqual([row for row in saved["metricOptions"] if row["category"] == "custom"], schools)
        self.assertEqual(saved["selectedMetrics"], selected)
        self.assertEqual(saved["cacheCount"], 0)
        self.assertNotIn("ratingPreview", saved)
        await self.start()
        self.assert_options(await self.settings(), *selected)
        deselected = await self.change("save", automatic=False, selectedMetrics=selected[:1])
        self.assert_options(deselected, selected[0])
        self.assert_options(await self.settings(), selected[0])
        self.assertEqual(self.stored_options(), {row["key"]: row["label"] for row in custom})
        self.lookup.assert_called_once_with(KEY, "Nature")

    async def test_dynamic_catalog_selections_preview_and_cache_isolation(self):
        await self.change("save", key=KEY, automatic=False)
        with patch("read.paper_extract.extract_front_page", return_value={"year": "2024"}):
            first, second = await self.paper(), await self.paper("b.pdf")
        custom = "custom:" + "c" * 32
        one = [
            {"key": "ccf", "label": "CCF", "value": "A"},
            {"key": "uibe", "label": "对外经济贸易大学", "value": "B"},
            {"key": "新大学", "label": "新大学", "value": "A+"},
            {"key": "newIndex", "label": "newIndex", "value": "0"},
        ]
        two = [{"key": custom, "label": "自定义 · 目录", "value": "A"}]
        self.lookup.return_value = ranks(one)
        yesterday = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        with patch("read.ratings.now", return_value=yesterday):
            result = await self.query(first, publication="ICLR")
        self.assertEqual(result["selectedMetrics"], DEFAULTS)
        self.assertNotIn("metricOptions", result)
        self.assertNotIn("marketSuggestions", result)
        self.assertEqual(result["metrics"], one)
        self.lookup.return_value = ranks(two)
        await self.query(second, publication="Other")
        settings = await self.settings()
        self.assertEqual(settings["ratingPreview"], {"publication": "Other", "year": "2024", "metrics": two})
        self.assert_options(settings)
        directory = {custom: "自定义 · 目录", "新大学": "新大学", "newIndex": "newIndex"}
        self.assertEqual(self.stored_options(), directory)
        self.assertEqual(settings["selectedMetrics"], DEFAULTS)
        complete = await self.change("save", automatic=False, selectedMetrics=list(directory))
        self.assert_options(complete, *directory)
        options = {row["key"]: row for row in complete["metricOptions"]}
        self.assertEqual(options[custom]["category"], "custom")
        self.assertEqual(options["新大学"]["category"], "school")
        self.assertEqual(options["newIndex"]["category"], "publication")
        self.lookup.return_value = ranks([])
        third = await self.paper("empty.pdf")
        await self.query(third, publication="No data")
        self.assertEqual((await self.settings())["ratingPreview"], settings["ratingPreview"])
        await self.request("PATCH", f"items/{second}", json={"deleted": True})
        self.assertEqual((await self.settings())["ratingPreview"],
                         {"publication": "ICLR", "year": "2024", "metrics": one})
        selected = ["uibe", "newIndex", custom]
        saved = await self.change("save", automatic=False, selectedMetrics=[*selected, "uibe"])
        self.assertEqual(saved["selectedMetrics"], selected)
        self.assert_options(saved, "newIndex", custom)
        await self.start()
        self.assert_options(await self.settings(), "newIndex", custom)
        restored = (await self.ratings())[first]
        self.assertEqual(restored["selectedMetrics"], selected)
        self.assertNotIn("metricOptions", restored)
        self.assertNotIn("marketSuggestions", restored)
        self.assertEqual(restored["metrics"], one)
        self.assertTrue((await self.query(first))["fromCache"])
        cleared = await self.change("clear-cache")
        self.assertNotIn("ratingPreview", cleared)
        self.assertEqual(cleared["metricOptions"], saved["metricOptions"])
        self.assert_options(cleared, "newIndex", custom)
        self.assertEqual(cleared["selectedMetrics"], selected)
        self.assert_options(await self.change("save", automatic=False, selectedMetrics=[]))
        await self.start()
        self.assertEqual((await self.settings())["selectedMetrics"], [])
        self.assert_options(await self.settings())
        self.assertEqual(self.stored_options(), directory)
        switched = await self.change("save", key=OTHER_KEY, automatic=False, selectedMetrics=selected)
        self.assertEqual(switched["selectedMetrics"], ["uibe"])
        self.assert_options(switched)
        self.assertEqual(self.stored_options(), {})
        await self.change("save", 422, automatic=False, selectedMetrics=[custom])
        self.assertEqual((await self.change("clear"))["selectedMetrics"], DEFAULTS)
        self.assertEqual(self.lookup.call_count, 3)
        self.crossref.assert_not_called()

    async def test_dataset_catalog_survives_misses_but_never_follows_another_key(self):
        uid = await self.paper()
        await self.change("save", key=KEY, automatic=False)
        custom = {"rankInfo": [{"uuid": "fixture-id", "name": "院内分区", "abbName": "校内", "oneRankText": "A"}]}
        data = {"officialRank": {"all": {"unknownSchool": None}, "select": {"futureIndex": ""}},
                "customRank": custom}
        self.lookup.return_value = _parse({"code": 200, "data": data}, KEY)
        self.assertEqual((await self.query(uid, publication="Journal"))["metrics"], [])
        settings = await self.settings()
        self.assertNotIn("ratingPreview", settings)
        self.assert_options(settings)
        directory = self.stored_options()
        code, = [key for key in directory if key.startswith("custom:")]
        self.assertEqual(directory[code], "自定义 · 院内分区（校内）")
        self.assertTrue({"unknownSchool", "futureIndex"} <= directory.keys())
        self.assertNotIn("fixture-id", str(settings))
        selected = [code, "unknownSchool", "futureIndex"]
        saved = await self.change("save", automatic=False, selectedMetrics=selected)
        self.assert_options(saved, *selected)
        self.assertNotIn("fixture-id", str(saved))
        options = {row["key"]: row for row in saved["metricOptions"]}
        self.assertEqual(options[code]["label"], directory[code])
        await self.start()
        self.assertEqual((await self.settings())["selectedMetrics"], selected)
        self.assertTrue((await self.query(uid))["fromCache"])
        self.assertEqual((await self.ratings())[uid]["metrics"], [])
        self.lookup.assert_called_once_with(KEY, "Journal")
        custom["rank"] = ["fixture-id&&&1"]
        self.lookup.return_value = _parse({"code": 200, "data": data}, KEY)
        hit = await self.query(uid, refresh=True)
        self.assertEqual(hit["metrics"], [{"key": code, "label": options[code]["label"], "value": "A"}])
        self.lookup.return_value = Ranks([], {"lateIndex": "lateIndex"})
        await self.query(uid, 502, refresh=True)
        self.assertIn("lateIndex", self.stored_options())
        self.assert_options(await self.settings(), *selected)
        self.assertEqual((await self.ratings())[uid]["metrics"], hit["metrics"])
        self.assertEqual((await self.change("clear-cache"))["selectedMetrics"], selected)
        switched = await self.change("save", key=OTHER_KEY, automatic=False, selectedMetrics=selected)
        self.assertEqual(switched["selectedMetrics"], [])
        self.assert_options(switched)
        self.assertEqual(self.stored_options(), {})
        self.assertEqual(self.lookup.call_count, 3)
        self.crossref.assert_not_called()

    async def test_sync_only_merges_option_names_for_the_saved_account(self):
        await self.change("save", key=KEY, automatic=True, selectedMetrics=["ccf"])
        uid = await self.paper()
        self.lookup.return_value = Ranks(BADGES, {"priorIndex": "priorIndex"})
        await self.query(uid, publication="Saved venue")
        original = await self.settings()
        self.assert_options(original)
        self.lookup.return_value = _parse({"code": 200, "data": {
            "officialRank": {"all": {"sciif": "99", "unmatchedIndex": None}},
            "customRank": {"rankInfo": [{"uuid": "hidden-id", "name": "示例大学期刊分区", "abbName": "校内"}]},
        }}, KEY)
        await self.change("test", key=OTHER_KEY)
        self.assertEqual(await self.settings(), original)
        self.assertEqual(self.stored_options(), {"priorIndex": "priorIndex"})
        self.lookup.reset_mock()
        await self.change("sync", 422, key=OTHER_KEY)
        await self.change("sync", 409, revision="stale")
        self.lookup.assert_not_called()
        updated = await self.change("sync")
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.assertEqual(await self.settings(), original)
        self.assertEqual(await self.request("GET", "easyscholar/settings?include_discovered=true"), original)
        options = {row["key"]: row for row in updated["metricOptions"]}
        self.assertTrue({"priorIndex", "unmatchedIndex"} <= options.keys())
        custom, = [row for row in options.values() if row["category"] == "custom"]
        self.assertEqual(custom["label"], "自定义 · 示例大学期刊分区（校内）")
        self.assertTrue(custom["school"])
        self.assert_options(updated, "priorIndex", "unmatchedIndex", custom["key"])
        self.assertNotIn("hidden-id", str(updated))
        self.assertEqual({**original, "metricOptions": updated["metricOptions"]}, updated)
        self.assertEqual(updated["cacheCount"], 1)
        self.assertEqual(updated["ratingPreview"]["metrics"], BADGES)
        self.assertEqual((await self.ratings())[uid]["metrics"], BADGES)
        self.lookup.side_effect = EasyScholarError("查询失败。")
        await self.change("sync", 502)
        self.assertEqual(await self.settings(), original)
        self.assertEqual(self.stored_options(), {k: v["label"] for k, v in options.items() if k not in KNOWN_METRICS})
        self.lookup.side_effect = None
        self.lookup.return_value = Ranks([], {"emptyIndex": "emptyIndex"})
        new = await self.change("sync")
        self.assertTrue(options.keys() | {"emptyIndex"} <= {row["key"] for row in new["metricOptions"]})
        saved = await self.change("save", selectedMetrics=[custom["key"], "emptyIndex"], automatic=True)
        self.assert_options(saved, custom["key"], "emptyIndex")
        self.assertEqual(await self.settings(), saved)
        self.assert_options(await self.change("clear"))
        self.assertEqual(self.stored_options(), {})
        self.assertEqual(self.lookup.call_count, 3)
        self.crossref.assert_not_called()

    async def test_sync_rechecks_revision_if_account_changed_during_lookup(self):
        await self.change("save", key=KEY, automatic=True)
        started, resume = threading.Event(), threading.Event()

        def slow_lookup(_key, _venue):
            started.set()
            self.assertTrue(resume.wait(10), "Saving another account waited on a network request")
            return Ranks([], {"firstAccount": "firstAccount"})

        self.lookup.side_effect = slow_lookup
        sync = asyncio.create_task(self.change("sync", 409))
        try:
            self.assertTrue(await asyncio.to_thread(started.wait, 5))
            switched = await asyncio.wait_for(self.change("save", key=OTHER_KEY, automatic=False), timeout=5)
        finally:
            resume.set()
            await sync
        self.lookup.assert_called_once_with(KEY, "Nature")
        self.assertEqual(await self.settings(), switched)
        self.assertNotIn("firstAccount", str(switched))
        self.assertEqual(self.stored_options(), {})

    async def test_cached_label_and_key_corrections_apply_without_refresh(self):
        uid = await self.paper()
        await self.change("save", key=KEY, automatic=False)
        await self.query(uid, publication="Journal")
        write_settings(self.credentials, {"key": KEY, "automatic": False, "selectedMetrics": ["CPU", "uibe", "cpu"]})
        old = [{"key": "CPU", "label": "CPU", "value": "A"},
               {"key": "cpu", "label": "cpu", "value": "A"},
               {"key": "uibe", "label": "uibe", "value": "B"}]
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE publication_ratings SET metrics = ?", (json.dumps(old),))
            db.execute("INSERT INTO publication_metric_options VALUES ('CPU', 'CPU')")
        db.close()
        await self.start()
        settings = await self.settings()
        self.assertEqual(settings["selectedMetrics"], ["cpu", "uibe"])
        option_keys = [row["key"] for row in settings["metricOptions"]]
        self.assertEqual(option_keys.count("cpu"), 1)
        self.assertNotIn("CPU", option_keys)
        expected = [{"key": "cpu", "label": KNOWN_METRICS["cpu"], "value": "A"},
                    {"key": "uibe", "label": "对外经济贸易大学", "value": "B"}]
        self.assertEqual(settings["ratingPreview"]["metrics"], expected)
        self.assertEqual((await self.ratings())[uid]["metrics"], expected)
        saved = await self.change("save", automatic=False, selectedMetrics=["CPU", "cpu"])
        self.assertEqual(saved["selectedMetrics"], ["cpu"])
        cached = await self.query(uid)
        self.assertTrue(cached["fromCache"])
        self.assertEqual(cached["metrics"], expected)
        self.lookup.assert_called_once_with(KEY, "Journal")

    async def test_local_complete_on_import_and_old_pdf_works_offline(self):
        fields = {"year": "2024", "publication": "ICLR", "abstract": "Original paper abstract."}
        with patch("read.paper_extract.extract_front_page", return_value=fields):
            uid = await self.paper()
            active = (await self.request("GET", "items"))[0]
            self.assertEqual(active["abstract"], fields["abstract"])
            self.assertEqual(active["year"], "2024")
            self.assertEqual(active["rating"]["publication"], "ICLR")
            self.assertTrue(active["inspected"])
            other = await self.paper("archived.pdf")
            with sqlite3.connect(self.root / "library.sqlite3") as db:
                db.execute("DELETE FROM paper_outbox WHERE paper_id=?", (other,))
                db.execute("DELETE FROM paper_processing WHERE paper_id=?", (other,))
                db.execute("DELETE FROM paper_publications WHERE paper_id=?", (other,))
                db.execute("UPDATE items SET abstract=NULL,year='2021' WHERE id=?", (other,))
            db.close()
            replay = await self.request("POST", f"items/{other}/complete", json={})
            self.assertEqual(replay["year"], "2021")
            self.assertEqual(replay["abstract"], fields["abstract"])
            self.assertEqual(replay["rating"]["publication"], "ICLR")
            self.assertEqual(replay["noteState"], None)
            await self.change("save", key=KEY, automatic=True)
            self.lookup.assert_not_called()
            await self.query(uid, automatic=True)
            self.assertTrue((await self.query(other, automatic=True))["fromCache"])
            self.lookup.assert_called_once_with(KEY, "ICLR")
            self.crossref.assert_not_called()
            await self.query(other, publication="Edited venue")
            replay = await self.request("POST", f"items/{other}/complete", json={})
            self.assertEqual(replay["rating"]["publication"], "Edited venue")
            await self.request("PATCH", f"items/{uid}", json={"deleted": True})
            await self.request("POST", f"items/{uid}/complete", 404, json={})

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
        self.lookup.return_value = ranks([{"key": "sci", "label": "JCR", "value": "Q2"}])
        self.assertFalse((await self.query(second, refresh=True))["fromCache"])
        self.assertEqual(self.lookup.call_count, 2)
        for rating in (await self.ratings()).values():
            self.assertEqual(rating["metrics"], self.lookup.return_value.metrics)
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
            self.lookup.return_value = ranks([])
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
            return Ranks(BADGES, {"oldAccount": "oldAccount"})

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
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            self.assertEqual(db.execute("SELECT count(*) FROM publication_metric_options").fetchone()[0], 0)
        db.close()
