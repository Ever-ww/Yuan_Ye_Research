"""Only temporary catalogs and synthetic GitHub HTTP responses are used here."""
import gzip
import os
import sys
import tempfile
import threading
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import github
from skills.catalog import Catalog, Settings, Sync, github_token, router, search_window
from yy.skill_sources import fingerprint


def repo(name="sample/papers"):
    return dict(full_name=name, private=False, visibility="public", default_branch="main", stargazers_count=7,
                forks_count=3, pushed_at="2005-05-06T07:00:00Z", archived=True, topics=["research"],
                license={"spdx_id": "MIT"}, description="Example repository")


class Fixture:
    def __init__(self):
        self.meta = repo()
        self.rev = "a" * 40
        self.truncated = False
        self.requests = []
        self.files = {
            "README.md": b"# Example",
            "tools/a/SKILL.md": b"---\nname: a\ndescription: Academic citation management\n---\nAlways review.",
            "tools/a/code.py": b'raise AssertionError("untrusted input must not run")',
            "tools/a/resource": b"\x00",
            "tools/a/b/SKILL.md": b"---\nname: b\ndescription: |\n  Chart plotting\n  for papers\n---",
            "tools/a/b/readme.md": b"# Local README",
            "tools/../SKILL.md": b"invalid",
        }

    def handle(self, request):
        self.requests.append(request)
        assert request.method == "GET"
        if request.url.host == "raw.githubusercontent.com":
            assert "Authorization" not in request.headers
            path = request.url.path.split("/", 4)[4]
            return httpx.Response(200, content=self.files[path])
        assert request.url.host == "api.github.com"
        endpoint = request.url.path
        if endpoint == "/rate_limit":
            return httpx.Response(200, json={"rate": {"remaining": 45}})
        if endpoint == "/search/repositories":
            return httpx.Response(200, json={"items": [self.meta, dict(self.meta, private=True, full_name="bad/bad")],
                                             "incomplete_results": False, "total_count": 50})
        if endpoint == "/repos/sample/papers":
            return httpx.Response(200, json=self.meta)
        if endpoint == "/repos/sample/papers/commits/main":
            return httpx.Response(200, content=self.rev)
        if endpoint == "/repos/sample/papers/git/trees/compressed":
            assert request.headers.get("Accept-Encoding") == "gzip"
            payload = gzip.compress(b'{"tree":[],"padding":"' + b'x' * 100000 + b'"}')
            return httpx.Response(200, headers={"Content-Encoding":"gzip"}, stream=httpx.ByteStream(payload))
        if endpoint == "/repos/sample/papers/git/trees/" + self.rev:
            tree = [dict(mode="100644", type="blob", path=p, size=len(content), sha=fingerprint(content, True))
                    for p, content in self.files.items()]
            tree.append(dict(tree[0], mode="120000", path="symlink/SKILL.md"))
            return httpx.Response(200, json={"tree": tree, "truncated": self.truncated})
        return httpx.Response(404)


class CatalogTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name)
        self.catalog = Catalog(self.data)
        self.addCleanup(self.catalog.close)
        app = FastAPI()
        app.include_router(router(self.catalog))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.fixture = Fixture()
        real = httpx.Client
        mock = patch.object(github.httpx, "Client", side_effect=lambda **kwargs:
                            real(transport=httpx.MockTransport(self.fixture.handle), **kwargs))
        mock.start()
        self.addCleanup(mock.stop)

    def finish(self):
        self.catalog.worker.join(4)
        self.assertFalse(self.catalog.busy)
        return self.catalog.status()

    async def sync(self):
        response = await self.client.post("/sync", json={"repos": ["sample/papers", "sample/papers"]})
        self.assertTrue(response.json()["running"])
        return self.finish()

    async def test_compressed_tree_uses_decoded_size_limit(self):
        path = "repos/sample/papers/git/trees/compressed"
        self.assertEqual(github.get(path)["tree"], [])
        with self.assertRaises(HTTPException) as caught:
            github.get(path, limit=5000)
        self.assertEqual(caught.exception.status_code, 413)

    async def test_settings_expose_public_metrics_without_contacting_github(self):
        empty = (await self.client.get("/settings")).json()
        self.assertEqual(empty["catalogStatus"], "unknown")
        self.assertIsNone(empty["catalogPending"])
        self.assertIsNone(empty["catalogNextCheck"])
        start = datetime.fromisoformat("2026-01-03T09:42:00+00:00")
        self.catalog.index.save("snapshot", dict(repo="team/index", count=9, packages=4, described=2, pending=0,
                                                 generatedAt="2026-01-02T08:24:00Z", checkedAt="2026-01-03T09:40:00Z",
                                                 nextRunAt="2026-01-03T10:17:00Z", runStatus="ok"))
        with patch("skills.catalog.now", return_value=start):
            response = await self.client.patch("/settings", json={"catalogRepo": "team/index"})
            self.assertEqual(response.status_code, 200)
            data = (await self.client.get("/settings")).json()
            self.assertEqual(response.json(), data)
            self.assertEqual((data["catalogPackages"], data["catalogCount"], data["catalogDescribed"],
                              data["catalogPending"], data["catalogStatus"]), (4, 9, 2, 0, "ok"))
            self.assertEqual(data["catalogNextCheck"], start.isoformat())
            self.assertEqual(data["catalogNextRunAt"], "2026-01-03T10:17:00Z")
            self.assertEqual(data["catalogCheckedAt"], "2026-01-03T09:40:00Z")
            self.assertEqual(data["catalogUpdatedAt"], "2026-01-02T08:24:00Z")
            self.assertEqual((await self.client.patch("/settings", json={"catalogPending": 10})).status_code, 422)
        self.assertFalse(self.fixture.requests)

    async def test_offline_list_search_filters_pagination_and_credentials(self):
        one = (await self.client.get("/catalog?size=1&page=2")).json()
        self.assertTrue(one["items"][0]["seed"])
        self.assertIsNone(one["items"][0]["stars"])
        self.assertEqual(len(one["items"]), 1)
        found = (await self.client.get("/catalog", params={"q": "https://github.com/PM-Shawn/tikz-scientific-figures",
                                                           "category": "科研绘图"})).json()
        self.assertEqual(found["total"], 1)
        self.assertFalse(self.fixture.requests)
        change = {"token": "ignored_test_token", "keywords": [], "topics": ["SCIENCE", "science", "research"]}
        response = await self.client.patch("/settings", json=change)
        self.assertEqual(response.json()["topics"], ["science", "research"])
        self.assertTrue(response.json()["hasToken"])
        self.assertNotIn(change["token"], response.text)
        self.assertEqual(github_token(self.data), change["token"])
        if os.name == "nt":
            self.assertNotIn(change["token"].encode(), (self.data / "github.dat").read_bytes())
        self.assertNotIn(change["token"].encode(), self.catalog.index.path.read_bytes())
        self.assertEqual((await self.client.post("/test")).json()["remaining"], 45)
        self.assertEqual(self.fixture.requests[-1].headers["Authorization"], "Bearer " + change["token"])
        self.assertEqual((await self.client.patch("/settings", json={"syncTime": "40:13"})).status_code, 422)
        self.assertEqual((await self.client.patch("/settings", json={"topics": ["../bad"]})).status_code, 422)
        self.assertFalse((await self.client.patch("/settings", json={"token": ""})).json()["hasToken"])
        self.assertFalse(github_token(self.data))

    async def test_recursive_collection_pinned_files_offline_docs_and_incremental(self):
        await self.client.patch("/settings", json={"token": "test_token"})
        result = await self.sync()
        self.assertEqual(result["errors"], [])
        self.assertEqual((result["found"], result["done"]), (2, 1))
        items = (await self.client.get("/catalog?topic=research&repos=sample/papers")).json()["items"]
        self.assertEqual({i["name"] for i in items}, {"a", "b"})
        a, b = sorted(items, key=lambda item: item["name"])
        self.assertEqual([a["stars"], a["license"], a["archived"], a["stale"]], [7, "MIT", True, True])
        self.assertEqual([a["category"], b["category"]], ["引用管理", "科研绘图"])
        self.assertEqual(b["description"], "Chart plotting for papers")
        detail = "/catalog/" + a["id"]
        full = (await self.client.get(detail)).json()
        self.assertEqual(full["readme"], "# Example")
        self.assertEqual(full["files"], ["SKILL.md", "code.py", "resource"])
        self.assertEqual((await self.client.get("/catalog/" + b["id"])).json()["readme"], "# Local README")
        self.assertEqual((await self.client.get(detail + "/file?path=../README.md")).status_code, 404)
        self.assertEqual((await self.client.get(detail + "/file?path=b/SKILL.md")).status_code, 404)
        self.assertTrue((await self.client.get(detail + "/file?path=resource")).json()["binary"])
        self.assertIn("AssertionError", (await self.client.get(detail + "/file?path=code.py")).json()["text"])
        self.fixture.requests.clear()
        self.assertEqual((await self.client.get(detail)).json()["readme"], "# Example")
        self.assertFalse(self.fixture.requests)
        self.fixture.meta["stargazers_count"] = 10
        self.assertFalse((await self.sync())["errors"])
        self.assertEqual(len(self.fixture.requests), 1)  # only repository metadata
        self.assertEqual((await self.client.get(detail)).json()["stars"], 10)
        self.assertGreater((await self.client.post("/cache/clear")).json()["cleared"], 0)
        self.fixture.files["README.md"] = b"# Changed"
        self.assertIn("readmeError", (await self.client.get(detail)).json())
        self.fixture.meta["pushed_at"] = "2020-01-01T00:00:00Z"
        self.fixture.rev = "b" * 40
        self.fixture.truncated = True
        self.assertTrue((await self.sync())["errors"])
        self.assertEqual((await self.client.get(detail)).json()["commit"], "a" * 40)
        self.fixture.truncated = False
        self.fixture.files.pop("tools/a/b/SKILL.md")
        self.assertEqual((await self.sync())["found"], 1)
        self.assertEqual((await self.client.get(detail)).json()["readme"], "# Changed")
        self.assertEqual((await self.client.get("/catalog/" + b["id"])).status_code, 404)

    async def test_grouped_search_pages_repositories_after_matching_skills(self):
        await self.client.patch("/settings", json={"token": "test_token"})
        self.assertEqual((await self.sync())["found"], 2)
        self.fixture.requests.clear()
        params = dict(grouped=True, size=1, sort="relevance",
                      repos="SAMPLE/Papers,K-Dense-AI/scientific-agent-skills")
        first = (await self.client.get("/catalog", params=params)).json()
        second = (await self.client.get("/catalog", params=dict(params, page=2))).json()
        self.assertEqual([first["total"], second["total"]], [2, 2])
        self.assertEqual(first["items"][0]["repo"], "sample/papers")
        self.assertEqual(second["items"][0]["repo"], "K-Dense-AI/scientific-agent-skills")
        self.assertFalse((await self.client.get("/catalog", params=dict(params, page=3))).json()["items"])
        for filters in (dict(q="plotting"), dict(category="科研绘图", topic="research")):
            match = (await self.client.get("/catalog", params=dict(params, **filters))).json()
            self.assertEqual(match["total"], 1)
            item, = match["items"]
            self.assertEqual(item["name"], "b")
            self.assertEqual(item["skillCount"], 2)
            self.assertCountEqual(item["paths"], ["tools/a/SKILL.md", "tools/a/b/SKILL.md"])
            self.assertCountEqual(item["categories"], ["科研绘图", "引用管理"])
        self.assertFalse(self.fixture.requests)
        detail = "/catalog/" + item["id"]
        for query, expected in (("画图", ["b"]), ("参考文献", ["a"]), ("example repository", [])):
            narrowed = (await self.client.get(detail + "/members", params={"q": query})).json()
            self.assertEqual(narrowed["commit"], self.fixture.rev)
            members = (await self.client.get(detail + "/members")).json()["skills"]
            self.assertEqual([s["name"] for s in members if s["id"] in narrowed["matches"]], expected)
        self.assertFalse(self.fixture.requests)
        info = (await self.client.get(detail, params={"grouped": True})).json()
        self.assertEqual(info["readme"], "# Example")
        self.assertEqual(info["readmePath"], "README.md")
        self.assertEqual([s["name"] for s in info["skills"]], ["b", "a"])
        self.assertEqual(info["skillCount"], 2)
        self.assertEqual(info["skills"][0]["id"], item["id"])
        self.assertEqual((info["text"], info["files"]), ("", []))
        self.assertEqual(len(self.fixture.requests), 1)
        self.assertEqual((await self.client.get(detail)).json()["readme"], "# Local README")

    async def test_grouped_detail_defers_bad_member_and_supports_missing_readme(self):
        self.fixture.files = {"one/SKILL.md": b"good", "SKILL.md": b"\x00invalid"}
        self.assertEqual((await self.sync())["found"], 2)
        item, = (await self.client.get("/catalog?grouped=true&repo=sample/papers")).json()["items"]
        self.assertEqual(item["path"], "SKILL.md")
        self.fixture.requests.clear()
        detail = "/catalog/" + item["id"]
        manifest = (await self.client.get(detail + "/members")).json()
        self.assertEqual(manifest["commit"], self.fixture.rev)
        self.assertEqual([s["path"] for s in manifest["skills"]], ["SKILL.md", "one/SKILL.md"])
        self.assertEqual((await self.client.get("/catalog/missing/members")).status_code, 404)
        self.assertFalse(self.fixture.requests)
        info = (await self.client.get(detail + "?grouped=true")).json()
        self.assertEqual(info["readme"], "")
        self.assertEqual(len(info["skills"]), 2)
        self.assertFalse(self.fixture.requests)
        self.assertEqual((await self.client.get(detail)).status_code, 422)
        other = "/catalog/" + info["skills"][1]["id"]
        self.assertEqual((await self.client.get(other)).json()["text"], "good")

    async def test_grouped_single_skill_keeps_files_but_prefers_repository_readme(self):
        self.fixture.files.pop("tools/a/SKILL.md")
        self.assertEqual((await self.sync())["found"], 1)
        item, = (await self.client.get("/catalog?grouped=true&repo=sample/papers")).json()["items"]
        detail = "/catalog/" + item["id"]
        info = (await self.client.get(detail + "?grouped=true")).json()
        self.assertEqual(info["skillCount"], 1)
        self.assertEqual(info["readme"], "# Example")
        self.assertIn("Chart plotting", info["text"])
        self.assertIn("SKILL.md", info["files"])
        self.assertEqual(info["skills"][0]["description"], info["description"])
        self.assertEqual((await self.client.get(detail)).json()["readme"], "# Local README")

    async def test_public_only_and_rate_limit_cancellation(self):
        for bad in ("x/..", "../../bad", "https://example.org/repo", "https://github.com/user/name?bad=true"):
            self.assertEqual((await self.client.post("/sync", json={"repos": [bad]})).status_code, 422)
        self.fixture.meta["private"] = True
        self.assertTrue((await self.sync())["errors"])
        self.assertEqual(len(self.fixture.requests), 1)
        started, unblock = threading.Event(), threading.Event()

        def paused(*_args):
            started.set()
            unblock.wait(3)
            return repo()

        with patch.object(github, "public_repo", side_effect=paused):
            self.catalog.run(Sync(repos=["sample/papers"]))
            self.assertTrue(started.wait(1))
            self.assertEqual((await self.client.post("/sync")).status_code, 409)
            await self.client.post("/sync/cancel")
            unblock.set()
            self.assertEqual(self.finish()["message"], "同步已停止")
        self.fixture.handle = lambda req: httpx.Response(429, headers={"retry-after": "60"})
        status = await self.sync()
        self.assertTrue(status["nextRetry"])
        self.assertIn("限流", str(status["errors"]))
        self.assertEqual((await self.client.post("/sync")).status_code, 429)

    async def test_raw_unreachable_uses_public_api_and_checks_blob_before_cache(self):
        original = self.fixture.handle
        requests = []

        def restricted(request):
            requests.append(request)
            if request.url.host == "raw.githubusercontent.com":
                raise httpx.ConnectError("offline")
            if "/git/blobs/" in request.url.path:
                self.assertEqual(request.headers["accept"], "application/vnd.github.raw+json")
                prefix = request.url.path.rsplit("/", 1)[1]
                content = next(data for data in self.fixture.files.values() if fingerprint(data, True) == prefix)
                return httpx.Response(200, content=content)
            return original(request)

        self.fixture.handle = restricted
        self.assertFalse((await self.sync())["errors"])
        item = (await self.client.get("/catalog?repo=sample/papers&sort=relevance&q=citation")).json()["items"][0]
        detail = "/catalog/" + item["id"]
        data = (await self.client.get(detail)).json()
        self.assertEqual(data["readme"], "# Example")
        self.assertEqual(data["name"], "a")
        self.assertEqual(sum(req.url.host == "raw.githubusercontent.com" for req in requests), 1)
        self.assertTrue(all("Authorization" not in req.headers for req in requests))
        await self.client.post("/cache/clear")
        self.fixture.handle = lambda req: httpx.Response(200, content=b"tampered")
        self.assertEqual((await self.client.get(detail)).status_code, 409)
        self.assertEqual((await self.client.post("/cache/clear")).json()["cleared"], 0)

    async def test_transient_failure_kept_for_retry_and_old_entries_survive(self):
        self.catalog.update(Settings(topics=["research"], keywords=[]))
        with patch.object(github, "public_repo", side_effect=HTTPException(502, "offline")):
            self.catalog.run(Sync())
            self.assertTrue(self.finish()["errors"])
        with self.catalog.index.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM pending WHERE repo='sample/papers'").fetchone()[0], 1)
        self.assertTrue((await self.client.get("/catalog?size=1")).json()["items"][0]["seed"])
        with patch.object(github, "search", return_value=([],0,False)):
            self.catalog.run(Sync())
            self.assertEqual(self.finish()["found"], 2)
        with self.catalog.index.db() as db:
            self.assertFalse(db.execute("SELECT 1 FROM pending WHERE repo='sample/papers'").fetchone())
        self.assertEqual((await self.client.get("/catalog?topic=research")).json()["total"], 2)

    async def test_scheduler_once_daily_and_search_page_resume(self):
        self.catalog.update(Settings(autoSync=True, syncTime="12:00", topics=["research"], keywords=[]))
        self.catalog.tick(datetime(2026, 12, 19, 11, 59))
        self.assertIsNone(self.catalog.worker)
        self.catalog.tick(datetime(2026, 12, 19, 12, 1))
        self.finish()
        first = self.catalog.worker
        self.catalog.tick(datetime(2026, 12, 19, 14, 0))
        self.assertIs(first, self.catalog.worker)
        self.catalog.tick(datetime(2026, 12, 20, 12, 0))
        self.assertFalse(self.finish()["errors"])
        pages = [r.url.params["page"] for r in self.fixture.requests if r.url.path == "/search/repositories"]
        self.assertEqual(pages, ["1", "2"])
        self.assertFalse(any("/bad/bad" in r.url.path for r in self.fixture.requests))
        with self.assertRaises(HTTPException):
            github.repository("..")

    async def test_creation_windows_above_thousand_resume_across_restart(self):
        self.catalog.update(Settings(topics=["academic"], keywords=[]))
        calls = []

        def search(term, page, token):
            left, right = term.split("created:")[1].split("..")
            stamps = [int(datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()) for v in (left, right)]
            calls.append((*stamps, page))
            number = {1: 3500, 2: 21, 3: 21, 4: 1}[len(calls)]
            return [repo("demo/r" + str(len(calls)))], number, False

        with patch.object(github, "search", side_effect=search):
            for batch in range(4):
                # Fresh instance each time. Drain this batch without networking.
                worker = Catalog(self.data)
                candidates = worker.discover("", "")
                self.assertIn("demo/r" + str(batch + 1), candidates)
                with worker.index.db() as db:
                    db.execute("DELETE FROM pending")
                worker.close()
        low, high, _ = calls[0]
        self.assertEqual(calls[1], ((low + high) // 2 + 1, high, 1))
        self.assertEqual(calls[2], (*calls[1][:2], 2))
        self.assertEqual(calls[3], (low, calls[1][0] - 1, 1))
        self.assertFalse(any(self.catalog.index.pref("pages").values()))
        with patch.object(github, "search", return_value=([repo()], 2001, False)):
            _, cursor, warning = search_window("skill", [(10, 10, 50)], "")
            self.assertFalse(cursor)
            self.assertIn("未收录", warning)
        with patch.object(github, "search", return_value=([], 3, True)):
            _, cursor, warning = search_window("skill", [(10, 13, 1)], "")
            self.assertEqual(cursor, [(10, 11, 1), (12, 13, 1)])
            self.assertFalse(warning)


if __name__ == "__main__":
    unittest.main()
