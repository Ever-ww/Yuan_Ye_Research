"""Preview a pinned public catalog with no local tree, using an isolated SQLite database."""
import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import github
from skills.catalog import Catalog, router
from skills.index import identifier
from yy.skill_sources import Source, fingerprint


def document(path, data):
    return dict(type="file", path=path, size=len(data), sha=fingerprint(data, True),
                encoding="base64", content=base64.encodebytes(data).decode())


class PreviewTest(unittest.IsolatedAsyncioTestCase):
    repo = "example/large-app"
    rev = "a" * 40
    path = "skills/paper review/SKILL.md"
    text = b"---\nname: review\ndescription: Review papers.\n---\n# Review"
    intro = b"# Large collection"

    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.catalog = Catalog(Path(tmp.name))
        self.addCleanup(self.catalog.close)
        self.index = self.catalog.index
        self.uid = identifier(self.repo, self.path)
        self.route = "/catalog/" + self.uid
        meta = dict(repo=self.repo, commit=self.rev, branch="main", url="https://github.com/"+self.repo,
                    seed=False, shared=True, scope="research", updatedAt="", repoDescription="")
        with self.index.db() as db:
            db.execute("INSERT INTO repos VALUES(?,?,?)", (self.repo, json.dumps(meta), "{}"))
            db.execute("INSERT INTO entries VALUES(?,?,?,?,?,?,?)",
                       (self.uid, self.repo, self.path, "review", "", "其他", ""))
        app = FastAPI()
        app.include_router(router(self.catalog))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local")
        self.addAsyncCleanup(self.client.aclose)
        self.calls = []
        real = httpx.Client
        http = patch.object(github.httpx, "Client", side_effect=lambda **kwargs:
                            real(transport=httpx.MockTransport(self.handle), **kwargs))
        http.start()
        self.addCleanup(http.stop)

    def handle(self, req):
        self.assertEqual(req.url.host, "api.github.com")
        self.assertEqual(req.url.params.get("ref"), self.rev)
        self.assertNotIn("authorization", req.headers)
        self.assertEqual(req.headers.get("accept-encoding"), "gzip")
        path = req.url.path.removeprefix("/repos/" + self.repo + "/")
        self.calls.append(path)
        if path == "readme":
            return httpx.Response(200, json=document("README.md", self.intro))
        self.assertEqual(path, "contents/" + self.path)
        return httpx.Response(200, json=document(self.path, self.text))

    async def test_only_requested_document_then_offline_then_clear(self):
        overview = (await self.client.get(self.route+"?grouped=true&preview=readme")).json()
        self.assertEqual(self.calls, ["readme"])
        self.assertEqual(overview["readme"], self.intro.decode())
        self.assertTrue(overview["skillDeferred"])
        self.assertEqual([s["path"] for s in overview["skills"]], [self.path])
        member = (await self.client.get(self.route+"?preview=skill")).json()
        self.assertEqual(member["text"], self.text.decode())
        self.assertEqual(member["files"], ["SKILL.md"])
        self.assertTrue(member["filesDeferred"])
        self.assertEqual(member["version"], "")
        with self.index.db() as db:
            self.assertEqual(db.execute("SELECT tree FROM repos WHERE repo=?", (self.repo,)).fetchone()[0], "{}")
        for mode in ["skill", "readme"]:
            self.assertEqual((await self.client.get(self.route+"?preview="+mode)).status_code, 200)
        self.assertEqual(self.calls, ["readme", "contents/"+self.path])
        self.assertEqual((await self.client.post("/cache/clear")).json()["cleared"], 2)
        with self.index.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM previews").fetchone()[0], 0)
        self.assertEqual((await self.client.get(self.route+"?preview=skill")).status_code, 200)
        self.assertEqual(len(self.calls), 3)

    async def test_directory_readme_when_root_missing_is_cached_without_a_tree(self):
        nested = "skills/paper review/README.md"
        with patch.object(github, "get", side_effect=[HTTPException(404), document(nested, self.intro)]) as request:
            for _ in range(2):
                result = (await self.client.get(self.route+"?preview=readme")).json()
                self.assertEqual(result["readmePath"], nested)
                self.assertEqual(result["readme"], self.intro.decode())
            self.assertEqual(request.call_count, 2)
            self.assertEqual(request.call_args.args[0], "repos/example/large-app/readme/skills/paper%20review")

    async def test_attachment_lookup_is_explicit_and_requires_same_revision(self):
        await self.client.get(self.route+"?preview=skill")
        rev = "?commit="+self.rev
        files = {self.path:self.text, "skills/paper review/notes.txt":b"Read",
                 "skills/paper review/other/SKILL.md":b"Unlisted",
                 "skills/paper review/other/secret.txt":b"Not part of the parent"}
        src = Source("https://github.com/"+self.repo, self.rev, self.repo,
                     tree={p:(fingerprint(b, True), len(b)) for p,b in files.items()})
        with patch.object(github, "skill_tree", return_value=src) as tree:
            bad = "?commit="+"f"*40
            self.assertEqual((await self.client.get(self.route+"/files"+bad)).status_code, 409)
            self.assertEqual((await self.client.get(self.route+"/file"+bad+"&path=notes.txt")).status_code, 409)
            self.assertEqual((await self.client.get(self.route+"/files")).status_code, 422)
            tree.assert_not_called()
            info = (await self.client.get(self.route+"/files"+rev)).json()
            self.assertCountEqual(info["files"], ["SKILL.md", "notes.txt"])
            tree.assert_called_once_with(self.repo, self.rev, self.path, "")
        with self.index.db() as db:
            self.assertEqual(db.execute("SELECT tree FROM repos WHERE repo=?", (self.repo,)).fetchone()[0], "{}")
            self.assertNotIn("other/", db.execute("SELECT tree FROM attachments").fetchone()[0])
        self.assertEqual((await self.client.get(self.route+"/file"+rev+"&path=other/secret.txt")).status_code, 404)
        self.assertEqual((await self.client.get(self.route+"/file"+rev+"&path=../other/SKILL.md")).status_code, 404)
        self.assertEqual((await self.client.get(self.route+"/file"+rev+"&path=SKILL.md")).json()["text"], self.text.decode())
        self.assertEqual(self.calls, ["contents/"+self.path])
        other = identifier(self.repo, "skills/paper review/other/SKILL.md")
        self.assertEqual((await self.client.get("/catalog/"+other+"?preview=skill")).status_code, 404)

    async def test_walk_recurses_only_on_selected_folder_and_rejects_links(self):
        first, second, blob = "b"*40, "c"*40, "d"*40
        root = dict(tree=[dict(mode="040000", type="tree", path="skills", sha=first)])
        parent = dict(tree=[dict(mode="040000", type="tree", path="paper review", sha=second)])
        leaf = dict(sha=second, tree=[dict(mode="100644", type="blob", path="SKILL.md", sha=blob, size=3)])
        with patch.object(github, "get", side_effect=[root, parent, leaf]) as requests:
            src = github.skill_tree(self.repo, self.rev, self.path, "")
        self.assertEqual(list(src.tree), [self.path])
        self.assertFalse(src.archive_eligible)
        self.assertEqual([req.args[0].split("/")[-1] for req in requests.call_args_list], [self.rev, first, second])
        self.assertEqual([req.kwargs.get("params") for req in requests.call_args_list], [None,None,{"recursive":"1"}])
        for invalid in ([dict(tree=[dict(mode="120000",type="blob",path="skills",sha=first)])],
                        [root, parent, dict(leaf, truncated=True)], [root, parent, dict(leaf, sha=blob)]):
            with patch.object(github, "get", side_effect=invalid), self.assertRaises(HTTPException):
                github.skill_tree(self.repo, self.rev, self.path, "")

    async def test_untrusted_or_invalid_response_is_not_cached(self):
        original = document(self.path, self.text)
        for change, status in [({"sha":"0"*40},409), ({"path":"../SKILL.md"},409),
                               ({"type":"symlink"},409), ({"content":"~"},502),
                               ({"size":github.MAX_DOC+1},413), (document(self.path, b"\x00"),422)]:
            with patch.object(github, "get", return_value={**original, **change}) as request:
                self.assertEqual((await self.client.get(self.route+"?preview=skill")).status_code, status)
                self.assertEqual(request.call_count, 1)
        with self.index.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM documents").fetchone()[0], 0)

    async def test_single_retry_for_network_failure_only_and_no_private_file(self):
        with patch.object(github, "get", side_effect=github.Throttled({"retry-after":"20"})) as request:
            self.assertEqual((await self.client.get(self.route+"?preview=skill")).status_code, 429)
            self.assertEqual(request.call_count, 1)
        with patch.object(github, "get", return_value={"private":True}) as request:
            with self.assertRaises(HTTPException) as error:
                self.index.detail(self.uid, "fixture", preview="skill")
            self.assertEqual(error.exception.status_code, 404)
            request.assert_called_once_with("repos/"+self.repo, "fixture")
        with patch.object(github, "get", side_effect=[github.TransientError(504), document(self.path, self.text)]) as request:
            self.assertEqual((await self.client.get(self.route+"?preview=skill")).status_code, 200)
            self.assertEqual(request.call_count, 2)

    async def test_changed_revision_during_fetch_is_not_written(self):
        def update(*args, **kwargs):
            with self.index.db() as db:
                db.execute("UPDATE repos SET meta=json_set(meta,'$.commit',?) WHERE repo=?", ("b"*40,self.repo))
            return document(self.path, self.text)
        with patch.object(github, "get", side_effect=update):
            self.assertEqual((await self.client.get(self.route+"?preview=skill")).status_code, 409)
        with self.index.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM previews").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT description FROM entries WHERE id=?", (self.uid,)).fetchone()[0], "")
