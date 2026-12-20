"""Manual GitHub search uses only synthetic responses and a temporary index."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import catalog, github


def repo(name, **overrides):
    return dict({"full_name": name, "private": False, "visibility": "public", "default_branch": "main",
                 "pushed_at": "2026-11-30T11:22:33Z"}, **overrides)


class ManualSearchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.service = catalog.Catalog(Path(tmp.name))
        self.addCleanup(self.service.close)
        self.requests, self.probed = [], []
        self.pages = {}
        refresh = patch.object(self.service.index, "refresh", return_value=1)
        self.refresh = refresh.start()
        self.addCleanup(refresh.stop)
        http = patch.object(github, "get", side_effect=self.reply)
        http.start()
        self.addCleanup(http.stop)

    def reply(self, path, token, *, params=None):
        if path == "search/repositories":
            self.assertTrue(params["q"].endswith(" is:public"))
            key = (params["q"].split(" created:")[0], params["page"])
            self.requests.append(key)
            result = self.pages[key]
            if isinstance(result, Exception):
                raise result
            rows, total = result
            return dict(items=rows, total_count=total, incomplete_results=False)
        self.assertTrue(path.startswith("repos/"))
        name = path.removeprefix("repos/")
        self.probed.append(name)
        return repo(name)

    def search(self, text):
        self.service.run(catalog.Sync(query=text))
        self.service.worker.join(3)
        self.assertFalse(self.service.busy)
        return self.service.status()

    def scanned(self):
        return [call.args[0]["full_name"] for call in self.refresh.call_args_list]

    def test_bilingual_pages_public_only_balanced_and_deduplicated(self):
        self.pages["文献综述 skill", 1] = ([repo("demo/a"), repo("demo/b"), repo("demo/private", private=True),
                                         repo("demo/internal", visibility="internal"), repo("bad/..")], 5)
        self.pages["literature review skill in:name,description,readme", 1] = ([repo("DEMO/A"), repo("other/docs")], 2)
        result = self.search("文献综述")
        self.assertEqual(result["errors"], [])
        self.assertEqual(self.scanned(), ["demo/a", "other/docs", "demo/b"])
        self.assertFalse(self.probed, "Fresh public search records do not need another API call.")
        with self.service.index.db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM pending").fetchone())
            self.assertFalse(db.execute("SELECT 1 FROM prefs WHERE value LIKE '%文献综述%'").fetchone())

    def test_resume_advances_page_and_rechecks_old_candidates(self):
        self.pages["citation skill", 1] = ([repo(f"demo/p{i}") for i in range(20)], 23)
        self.pages["citation skill", 2] = ([repo("demo/p19"), repo("demo/p20"), repo("demo/p21")], 23)
        self.assertIn("继续", self.search("citation")["message"])
        first = self.scanned()
        self.assertLess(len(first), 20)
        self.assertFalse(self.search("citation")["errors"])
        self.assertEqual(self.requests, [("citation skill", 1), ("citation skill", 2)])
        self.assertEqual(self.scanned(), [f"demo/p{i}" for i in range(22)])
        self.assertEqual(self.probed, [f"demo/p{i}" for i in range(len(first), 20)])

    def test_two_full_pages_are_interleaved_and_token_stays_out_of_progress(self):
        self.pages["画图 skill", 1] = ([repo(f"author/zh-{i}") for i in range(20)], 20)
        self.pages["scientific figures skill in:name,description,readme", 1] = ([repo(f"author/en-{i}") for i in range(20)], 20)
        with patch.object(catalog, "github_token", return_value="test-only"):
            result = self.search("画图")
        self.assertEqual(result["done"], 40)
        self.assertEqual(self.scanned(), [f"author/{lang}-{i}" for i in range(20) for lang in ("zh", "en")])
        self.assertNotIn("test-only", str(result))
        self.assertFalse(self.service.searches)

    def test_second_language_failure_does_not_discard_other_hits(self):
        self.pages["参考文献 skill", 1] = ([repo("demo/first")], 1)
        self.pages["citation skill in:name,description,readme", 1] = HTTPException(502, "unavailable")
        result = self.search("参考文献")
        self.assertEqual(result["done"], 1)
        self.assertIn("继续", result["message"])
        self.pages["citation skill in:name,description,readme", 1] = ([repo("demo/second")], 1)
        self.assertFalse(self.search("参考文献")["errors"])
        self.assertEqual(self.requests.count(("参考文献 skill", 1)), 1)
        self.assertEqual(self.scanned(), ["demo/first", "demo/second"])

    def test_unchanged_catalog_entry_is_skipped_but_newer_revision_checked(self):
        name = "sample/plots"
        with self.service.index.db() as db:
            db.execute("INSERT INTO repos VALUES(?,?,?)", (name, json.dumps({
                "branch": "main", "updatedAt": "2026-11-30T11:22:33Z", "shared": True}), "{}"))
        self.pages["charts skill", 1] = ([repo(name)], 1)
        self.assertEqual(self.search("charts")["done"], 0)
        self.pages["charts skill", 1] = ([repo(name, pushed_at="2026-12-01T00:00:00Z")], 1)
        self.assertEqual(self.search("charts")["done"], 1)
        self.assertEqual(self.scanned(), [name])

    def test_throttled_second_language_preserves_first_page(self):
        self.pages["画图 skill", 1] = ([repo("a/figures")], 1)
        self.pages["scientific figures skill in:name,description,readme", 1] = github.Throttled({"retry-after": "4"})
        result = self.search("画图")
        self.assertTrue(result["tokenRequired"])
        self.assertTrue(result["nextRetry"])
        self.service.index.save("quota", {})  # simulate recovery on the isolated worker
        self.pages["scientific figures skill in:name,description,readme", 1] = ([repo("b/figures")], 1)
        self.assertFalse(self.search("画图")["errors"])
        self.assertEqual(self.requests.count(("画图 skill", 1)), 1)
        self.assertEqual(self.scanned(), ["a/figures", "b/figures"])

    def test_cancellation_and_transient_error_preserve_unfinished_repositories(self):
        self.pages["tables skill", 1] = ([repo("a/one"), repo("b/two"), repo("c/three")], 3)

        def handle(item, *args, **kwargs):
            if item["full_name"] == "c/three":
                self.service.cancel.set()
                return 0
            return 1

        self.refresh.side_effect = handle
        self.assertEqual(self.search("tables")["message"], "同步已停止")
        self.refresh.side_effect = HTTPException(502, "network")
        self.assertTrue(self.search("tables")["errors"])
        self.refresh.side_effect = None
        self.assertEqual(self.search("tables")["done"], 1)
        self.assertEqual(self.scanned(), ["a/one", "b/two", "c/three", "c/three", "c/three"])
        self.assertEqual(len(self.requests), 1)
