"""Marketplace snapshots, deliberately isolated from real repositories and user state."""
import io
import json
import os
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend/src"))
from skills import github, library
from skills.index import Index, identifier
from write import skills as project_skills
from write.store import Store
from yy import skill_library, skill_sources


def archive(entries):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as target:
        for name, content in entries:
            target.writestr(name, content)
    return data.getvalue()


def markdown(name="figures", text="Draw a chart"):
    return f"---\nname: {name}\n---\n{text}".encode()


def repo_source(files):
    src = skill_sources.Source("https://github.com/demo/project", "a" * 40, "demo/project")
    for name, blob in files.items():
        src.tree[name] = skill_sources.fingerprint(blob, True), len(blob)
    return src


class Library(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.write, self.data = self.home / "write", self.home / "skills"
        self.data.mkdir()
        self.location = self.data / "library"
        config = patch.dict(os.environ, YY_WRITE_DATA=str(self.write), YY_SHARED_SKILLS_DATA=str(self.location))
        config.start()
        self.addCleanup(config.stop)
        network = patch.object(httpx.Client, "stream", side_effect=AssertionError("unexpected network"))
        network.start()
        self.addCleanup(network.stop)
        self.client = self.open()

    def open(self):
        api = FastAPI()
        self.index = Index(self.data)
        api.include_router(library.router(self.data, self.index))
        self.store = Store(self.write)
        api.include_router(project_skills.router(self.store), prefix="/write")
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=api), base_url="http://localhost/")
        self.addAsyncCleanup(client.aclose)
        return client

    async def call(self, route, body, status=200):
        response = await self.client.post(route, json=body)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    async def upload(self, data, filename="SKILL.md", status=200):
        response = await self.client.post("library/upload", files={"file": (filename, data)})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def indexed_request(self, paths, *, scope="research"):
        repo = "demo/project"
        commit = "a" * 40
        meta = dict(repo=repo, commit=commit, scope=scope, shared=True)
        with self.index.db() as db:
            db.execute("INSERT INTO repos VALUES(?,?,?)", (repo, json.dumps(meta), "{}"))
            db.executemany("INSERT INTO entries VALUES(?,?,?,?,?,?,?)",
                           [(identifier(repo, p), repo, p, "", "", "其他", "") for p in paths])
        return dict(url="https://github.com/" + repo, branch="main", commit=commit,
                    catalogId=identifier(repo, paths[0]))

    async def test_inherited_notices_are_previewed_installed_and_verified(self):
        path = "skills/papers/SKILL.md"
        files = {path: markdown("papers"), "LICENSE": b"root", "skills/NOTICE.txt": b"sub",
                 "skills/papers/LICENSE": b"own", "skills/other/LICENSE": b"other",
                 "LICENSE.py": b"not a notice", "skills/LICENSE-MIT.py": b"not a notice"}
        request = self.indexed_request([path])
        source = repo_source(files)
        source.raw.update(files)
        with patch.object(github, "public_repo", return_value={"license": {"spdx_id": "MIT"}}), \
             patch.object(github, "snapshot", return_value=source):
            token = (await self.call("library/github", request))["token"]
            key = dict(token=token, path=path)
            item = await self.call("library/preview", key)
            self.assertCountEqual(item["files"], ["SKILL.md", "LICENSE", "YY-LICENSES/root/LICENSE",
                                                   "YY-LICENSES/level-1/NOTICE.txt"])
            result = await self.call("library/file", dict(key, file="YY-LICENSES/root/LICENSE"))
            self.assertEqual(result["text"], "root")
            await self.call("library/install", dict(key, version=item["version"]))
            saved, data = skill_library.load(library.SharedSkills(self.location, self.write), "papers", item["version"])
            self.assertEqual(data["LICENSE"], b"own")
            self.assertEqual(data["YY-LICENSES/level-1/NOTICE.txt"], b"sub")
            data["YY-LICENSES/root/LICENSE"] = b"modified"
            with self.assertRaises(HTTPException):
                skill_sources.Source.offline(saved, data)

    def test_zip_notice_version_and_conflicts(self):
        path = "sub/SKILL.md"
        def source(text, extra=()):
            return skill_sources.Source.upload("pack.zip", archive([(path, markdown()), ("LICENSE", text), *extra]))
        a, b = source(b"one"), source(b"two")
        self.assertNotEqual(a.selection(path)[1], b.selection(path)[1])
        self.assertEqual(a.package_bytes(path)["YY-LICENSES/root/LICENSE"], b"one")
        with self.assertRaises(HTTPException):
            source(b"a", [("sub/YY-LICENSES/root/LICENSE", b"spoof")]).selection(path)
        spoof = archive([(path, markdown()), ("sub/YY-LICENSES/root/LICENSE", b"MIT")])
        with self.assertRaises(HTTPException):
            skill_sources.Source.upload("pack.zip", spoof).selection(path)

    async def test_zip_nearest_license_conflicts_and_legacy_metadata_recheck(self):
        files = {"LICENSE": b"MIT", "bundle/LICENCE.zh-CN.txt": b"Apache-2.0",
                 "bundle/NOTICE": b"attribution only", "bundle/a/assets/LICENSE": b"GPL-3.0",
                 "bundle/b/COPYING": b"CC-BY-NC-4.0", "bundle/c/LICENSE": b"Research only",
                 "bundle/d/LICENSE-MIT": b"MIT", "bundle/d/LICENSE-APACHE": b"Apache-2.0"}
        paths = [f"bundle/{name}/SKILL.md" for name in "abcd"]
        files.update({path: markdown(name) for name, path in zip("abcd", paths)})
        token = (await self.upload(archive(files.items()), "bundle.zip"))["token"]
        items = (await self.call("library/previews", dict(token=token, paths=paths)))["items"]
        self.assertEqual([(i["licenseStatus"], i["license"]) for i in items],
                         [("identified", "Apache-2.0"), ("identified", "CC-BY-NC-4.0"),
                          ("review", ""), ("review", "")])
        self.assertEqual(items[0]["licensePath"], "bundle/LICENCE.zh-CN.txt")
        self.assertEqual(items[1]["licensePath"], "bundle/b/COPYING")
        self.assertIn("请查看原文", str(items[2]["warnings"]))
        ref = dict(token=token, path=paths[0], version=items[0]["version"])
        await self.call("library/install", ref)
        store = library.SharedSkills(self.location, self.write)
        with store.connect(True) as db:
            row = json.loads(db.execute("SELECT manifest FROM skill_library").fetchone()[0])
            for key in ("licenseStatus", "licensePath"):
                del row[key]
            row["license"] = "MIT"
            db.execute("UPDATE skill_library SET manifest=?", (json.dumps(row),))
        self.assertEqual((await self.catalog())[0]["license"], "Apache-2.0")
        with store.connect() as db:
            saved = json.loads(db.execute("SELECT manifest FROM skill_library").fetchone()[0])
        self.assertEqual(saved["licensePath"], "bundle/LICENCE.zh-CN.txt")
        self.assertEqual(saved["version"], ref["version"])
        stored, data = skill_library.load(store, "a", ref["version"])
        self.assertEqual(stored["licenseStatus"], "identified")
        data["YY-LICENSES/level-1/LICENCE.zh-CN.txt"] = b"changed"
        with self.assertRaises(HTTPException):
            skill_sources.Source.offline(saved, data)

    async def test_pinned_license_shared_across_batch_and_repository_hint_is_not_proof(self):
        paths = ["pack/a/SKILL.md", "pack/b/SKILL.md"]
        files = {paths[0]: markdown("a"), paths[1]: markdown("b"), "LICENSE": b"Apache-2.0"}
        seen = []

        def fetch(url, *_):
            revision = "https://raw.githubusercontent.com/demo/project/" + "a" * 40 + "/"
            self.assertTrue(url.startswith(revision))
            seen.append(url.removeprefix(revision))
            return files[seen[-1]]

        with patch.object(github, "public_repo", return_value={"license": {"spdx_id": "MIT"}}), \
             patch.object(github, "snapshot", return_value=repo_source(files)), \
             patch.object(skill_sources, "download", side_effect=fetch):
            token = (await self.call("library/github", dict(url="https://github.com/demo/project/tree/main/pack")))["token"]
            items = (await self.call("library/previews", dict(token=token, paths=paths)))["items"]
            for item in items:
                self.assertEqual((item["license"], item["licensePath"]), ("Apache-2.0", "LICENSE"))
                self.assertEqual(item["licenseStatus"], "identified")
                await self.call("library/install", dict(token=token, path=item["path"], version=item["version"]))
            self.assertCountEqual(seen, files.keys())

    async def test_unavailable_license_preview_recovers_from_verified_install_bytes(self):
        files = {"SKILL.md": markdown(), "LICENSE": b"ISC"}
        src = repo_source(files)
        src.raw["SKILL.md"] = files["SKILL.md"]
        with patch.object(github, "public_repo", return_value={"license": {"spdx_id": "MIT"}}), \
             patch.object(github, "snapshot", return_value=src), \
             patch.object(skill_sources, "download", side_effect=[HTTPException(429), files["LICENSE"]]) as fetch:
            batch = await self.call("library/github", dict(url=src.origin))
            ref = dict(token=batch["token"], path="SKILL.md")
            item = await self.call("library/preview", ref)
            self.assertEqual((item["license"], item["licenseStatus"]), ("", "review"))
            await self.call("library/install", dict(**ref, version=item["version"]))
            self.assertEqual(fetch.call_count, 2)
        saved = (await self.catalog())[0]
        self.assertEqual((saved["license"], saved["licenseStatus"]), ("ISC", "identified"))

    def test_inline_license_and_custom_terms_do_not_inherit_parent_permissions(self):
        path = "paper/SKILL.md"
        for value, expected in [(b"Apache-2.0", "Apache-2.0"), (b"Only for my lab", "")]:
            raw = markdown().replace(b"name:", b"license: "+value+b"\nname:")
            src = skill_sources.Source.upload("pkg.zip", archive([(path, raw), ("LICENSE", b"MIT")]))
            item = src.preview(path)
            self.assertEqual((item["license"], item["licensePath"]), (expected, path))
            self.assertEqual(item["licenseStatus"], "identified" if expected else "review")

    async def test_catalog_research_download_excludes_other_skills_and_nested_assets(self):
        allowed = ["skills/papers/SKILL.md", "skills/figures/SKILL.md"]
        hidden = "skills/papers/finance/SKILL.md"
        files = {allowed[0]: markdown("papers"), allowed[1]: markdown("figures"),
                 "skills/papers/example.tex": b"example", hidden: markdown("finance"),
                 "skills/papers/finance/private.txt": b"unrelated", "other/SKILL.md": markdown("other")}
        request = self.indexed_request(allowed)
        source = repo_source(files)
        source.archive_eligible = True
        prefix = f"https://raw.githubusercontent.com/demo/project/{request['commit']}/"
        fetched = []

        def raw(url, *_):
            self.assertTrue(url.startswith(prefix))
            path = url.removeprefix(prefix)
            fetched.append(path)
            return files[path]

        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", return_value=source), \
             patch.object(skill_sources, "download", side_effect=raw):
            batch = await self.call("library/github", request)
            self.assertCountEqual([row["path"] for row in batch["items"]], allowed)
            token = batch["token"]
            await self.call("library/preview", dict(token=token, path=hidden), 422)
            await self.call("library/file", dict(token=token, path=hidden, file="SKILL.md"), 422)
            await self.call("library/file", dict(token=token, path=allowed[0], file="finance/private.txt"), 422)
            result = await self.call("library/previews", dict(token=token, paths=allowed + [hidden]))
            self.assertEqual([entry["path"] for entry in result["errors"]], [hidden])
            self.assertEqual(result["items"][0]["files"], ["SKILL.md", "example.tex"])
            for item in result["items"]:
                await self.call("library/install", dict(token=token, path=item["path"], version=item["version"]))
            await self.call("library/install", dict(token=token, path=hidden, version=result["items"][0]["version"]), 409)
            self.assertCountEqual([item["path"] for item in await self.catalog()], allowed)
            self.assertCountEqual(fetched, [*allowed, "skills/papers/example.tex"])

    async def test_catalog_revision_must_match_and_manual_import_remains_independent(self):
        request = self.indexed_request(["a/SKILL.md", "b/SKILL.md"])
        with patch.object(github, "public_repo", return_value={}) as public, \
             patch.object(github, "snapshot", side_effect=lambda *_: repo_source({"a/SKILL.md": markdown()})):
            for change in ({"commit": None}, {"commit": "b" * 40}, {"catalogId": "f" * 32},
                           {"url": "https://github.com/demo/other"}):
                await self.call("library/github", {**request, **change}, 409)
            public.assert_not_called()
            # A stale catalog must not silently fall back to full-repository import.
            await self.call("library/github", request, 409)
            direct = await self.call("library/github", {"url": request["url"]})
            self.assertEqual([row["path"] for row in direct["items"]], ["a/SKILL.md"])

    async def test_full_skill_repositories_still_discover_unindexed_members(self):
        request = self.indexed_request(["a/SKILL.md"], scope=None)
        files = {"a/SKILL.md": markdown(), "b/SKILL.md": markdown("second")}
        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", return_value=repo_source(files)):
            batch = await self.call("library/github", request)
            self.assertCountEqual([item["path"] for item in batch["items"]], files)

    async def test_marketplace_uses_one_pinned_archive_and_rejects_changed_files(self):
        files = {"SKILL.md": markdown(), **{f"figures/{i}.tex": str(i).encode() for i in range(172)}}
        sha = "a" * 40
        tree = [{"type": "blob", "mode": "100644", "path": path, "size": len(raw),
                 "sha": skill_sources.fingerprint(raw, True)} for path, raw in files.items()]
        def zipball(change):
            return archive([("demo-" + sha + "/" + key, change if key == "figures/4.tex" else raw)
                            for key, raw in files.items()])
        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "get", side_effect=[sha.encode(), {"tree": tree}]), \
             patch.object(skill_sources, "download", side_effect=[markdown(), zipball(b"x"), zipball(b"4")]) as fetch:
            ticket = await self.call("library/github", {"url": "https://github.com/demo/project"})
            choice = dict(path="SKILL.md", token=ticket["token"])
            preview = await self.call("library/preview", choice)
            body = {**choice, "version": preview["version"]}
            await self.call("library/install", body, 422)
            self.assertEqual(await self.catalog(), [])
            await self.call("library/install", body)
            self.assertEqual(len((await self.catalog())[0]["files"]), len(files))
            self.assertEqual(fetch.call_count, 3)
            self.assertEqual(fetch.call_args.args[0], f"https://codeload.github.com/demo/project/zip/{sha}")

    async def test_batch_previews_and_download_all_share_one_pinned_archive(self):
        paths = [f"skills/entry-{i}/SKILL.md" for i in range(23)]
        files = {path: markdown(f"entry-{i}") for i, path in enumerate(paths)}
        files.update({"skills/entry-0/scripts/example.py": b"raise Exception('never execute me')",
                      "skills/entry-1/assets/example.png": b"\0png", "README.md": b"unrelated"})
        src, fresh = repo_source(files), repo_source(files)
        src.archive_eligible = fresh.archive_eligible = True
        sha = "a" * 40
        revision = {"url": src.origin, "commit": sha, "branch": "main"}
        bundle = archive([("repo-" + sha + "/" + key, raw) for key, raw in files.items()])
        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", side_effect=[src, fresh]), \
             patch.object(skill_sources, "download", return_value=bundle) as fetch:
            token = (await self.call("library/github", revision))["token"]
            items = []
            for group in [paths[:20], paths[20:]]:
                batch = await self.call("library/previews", {"token": token, "paths": group})
                self.assertEqual(batch["errors"], [])
                self.assertEqual([i["path"] for i in batch["items"]], group)
                self.assertTrue(all(not i["installed"] for i in batch["items"]))
                items.extend(batch["items"])
            self.assertIn("脚本", str(items[0]["warnings"]))
            self.assertEqual(await self.catalog(), [])
            file = await self.call("library/file", {"token": token, "path": paths[0], "file": "scripts/example.py"})
            self.assertIn("never execute", file["text"])
            for item in items:
                await self.call("library/install", {"token": token, "path": item["path"], "version": item["version"]})
            saved = await self.catalog()
            self.assertEqual(len(saved), len(paths))
            self.assertFalse(any(i["bindings"] or "README.md" in i["files"] for i in saved))
            # Returning to the same version also avoids a second archive transfer.
            token = (await self.call("library/github", revision))["token"]
            repeated = await self.call("library/previews", {"token": token, "paths": paths[:3]})
            self.assertTrue(all(i["installed"] for i in repeated["items"]))
            self.assertTrue((await self.call("library/preview", {"token": token, "path": paths[2]}))["installed"])
            fetch.assert_called_once_with(f"https://codeload.github.com/demo/project/zip/{sha}", skill_sources.MAX_SIZE)

    async def test_batch_checks_bounded_selection_review_and_individual_failures(self):
        session = await self.upload(archive([
            ("root/SKILL.md", markdown("root")),
            ("root/sub/SKILL.md", markdown("sub")),
            ("bad/SKILL.md", b"bad\xff"),
            ("large/SKILL.md", markdown("large", "a" * skill_sources.MAX_INSTRUCTIONS)),
        ]), "research.zip")
        token = session["token"]
        path = "root/SKILL.md"
        for bad in [[], [path, path], ["x" * 301], [f"{i}/SKILL.md" for i in range(21)]]:
            await self.call("library/previews", {"token": token, "paths": bad}, 422)
        invalid = ["bad/SKILL.md", "large/SKILL.md", "../SKILL.md"]
        await self.call("library/preview", {"token": token, "path": "large/SKILL.md"}, 422)
        batch = await self.call("library/previews", {"token": token, "paths": [path, *invalid]})
        self.assertEqual([row["path"] for row in batch["errors"]], invalid)
        self.assertEqual(len(batch["items"]), 1)
        item = batch["items"][0]
        self.assertEqual(item["files"], ["SKILL.md"])
        body = {"token": token, "path": path, "version": item["version"]}
        await self.call("library/install", {**body, "path": "root/sub/SKILL.md"}, 409)
        await self.call("library/install", {**body, "version": "1" * 64}, 409)
        await self.call("library/install", body)
        self.assertEqual([row["name"] for row in await self.catalog()], ["root"])
        await self.call("library/cancel", {"token": token})
        await self.call("library/previews", {"token": token, "paths": [path]}, 409)

    async def test_archive_integrity_is_verified_per_selected_package(self):
        files = {"a/SKILL.md": markdown("a"), "a/asset": b"content", "b/SKILL.md": markdown("b"),
                 "c/SKILL.md": markdown("c")}
        src = repo_source(files)
        src.archive_eligible = True
        modified = {**files, "a/asset": b"changed", "c/SKILL.md": markdown("d")}
        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", return_value=src), \
             patch.object(skill_sources, "download", return_value=archive([
                 ("repo-head/" + key, raw) for key, raw in modified.items()])) as fetch:
            token = (await self.call("library/github", {"url": src.origin}))["token"]
            batch = await self.call("library/previews", {"token": token, "paths": [
                "a/SKILL.md", "b/SKILL.md", "c/SKILL.md"]})
            self.assertEqual([e["path"] for e in batch["errors"]], ["c/SKILL.md"])
            for item, status in zip(batch["items"], (422, 200), strict=True):
                await self.call("library/install", {"token": token, "path": item["path"],
                                                  "version": item["version"]}, status)
            self.assertEqual([row["name"] for row in await self.catalog()], ["b"])
            self.assertEqual(fetch.call_count, 1)

    async def test_batch_does_not_retry_rejected_or_throttled_archives(self):
        files = {"a/SKILL.md": markdown("a"), "b/SKILL.md": markdown("b")}
        for failure, status in [(HTTPException(422, "too large"), 502), (github.Throttled({}), 429)]:
            src = repo_source(files)
            src.archive_eligible = True
            with patch.object(github, "public_repo", return_value={}), \
                 patch.object(github, "snapshot", return_value=src), \
                 patch.object(skill_sources, "download", side_effect=failure) as fetch:
                token = (await self.call("library/github", {"url": src.origin}))["token"]
                await self.call("library/previews", {"token": token, "paths": list(files)}, status)
                self.assertEqual(fetch.call_count, 1)
        self.assertEqual(await self.catalog(), [])

    async def test_batch_without_zip_transport_reuses_verified_raw_instructions(self):
        files = {"a/SKILL.md": markdown("a"), "b/SKILL.md": markdown("b")}
        src = repo_source(files)
        src.archive_eligible = True
        with patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", return_value=src), \
             patch.object(skill_sources, "download", side_effect=[
                 HTTPException(502), files["a/SKILL.md"], markdown("c")]) as fetch:
            token = (await self.call("library/github", {"url": src.origin}))["token"]
            batch = await self.call("library/previews", {"token": token, "paths": list(files)})
            self.assertEqual([e["path"] for e in batch["errors"]], ["b/SKILL.md"])
            item, = batch["items"]
            await self.call("library/install", {"token": token, "path": item["path"], "version": item["version"]})
            self.assertEqual([row["name"] for row in await self.catalog()], ["a"])
            self.assertEqual(fetch.call_count, 3)
            self.assertTrue(fetch.call_args_list[0].args[0].startswith("https://codeload.github.com/"))
            self.assertTrue(all(call.args[0].startswith("https://raw.githubusercontent.com/")
                                for call in fetch.call_args_list[1:]))

    async def install(self, data, filename="SKILL.md"):
        ticket = await self.upload(data, filename)
        choice = dict(token=ticket["token"], path="SKILL.md")
        info = await self.call("library/preview", choice)
        ref = {"name": info["name"], "version": info["version"]}
        await self.call("library/install", dict(choice, version=ref["version"]))
        return ref

    async def catalog(self):
        return (await self.client.get("library")).json()["items"]

    async def test_explicit_version_review_passive_files_and_cancellation(self):
        bundle = archive([
            ("a/SKILL.md", markdown(text="use API_KEY, https://example.org")),
            ("a/scripts/test.py", b"raise AssertionError('never execute me')"),
            ("a/images/binary.bin", b"\x00\xff"),
            ("a/sub/SKILL.md", markdown("child")),
            ("b/SKILL.md", markdown("other")),
        ])
        session = await self.upload(bundle, "test.zip")
        self.assertEqual(len(session["items"]), 3)
        choice = {"token": session["token"], "path": "a/SKILL.md"}
        await self.call("library/install", {**choice, "version": "a" * 64}, 409)
        view = await self.call("library/preview", choice)
        self.assertEqual(view["files"], ["SKILL.md", "images/binary.bin", "scripts/test.py"])
        self.assertIn("脚本", str(view["warnings"]))
        self.assertIn("凭据", str(view["warnings"]))
        self.assertIn("外部服务", str(view["warnings"]))
        self.assertEqual(view["consumers"], [])
        await self.call("library/file", {**choice, "file": "sub/SKILL.md"}, 422)
        self.assertTrue((await self.call("library/file", {**choice, "file": "images/binary.bin"}))["binary"])
        self.assertIn("never execute", (await self.call("library/file", {**choice, "file": "scripts/test.py"}))["text"])
        self.assertEqual(await self.catalog(), [])
        await self.call("library/cancel", {"token": choice["token"]})
        await self.call("library/install", {**choice, "version": view["version"]}, 409)
        self.assertEqual(await self.catalog(), [])

    async def test_share_idempotent_use_and_delete_protection(self):
        ref = await self.install(markdown())
        self.assertEqual(ref, await self.install(markdown()))
        self.assertEqual(len(await self.catalog()), 1)
        self.assertEqual((await self.client.get("write/skills")).json()[0]["version"], ref["version"])
        project = self.store.create("新论文")
        base = "write/projects/" + project["id"] + "/skills/"
        await self.call(base + "reuse", ref)
        self.assertIn("新论文", str((await self.catalog())[0]["consumers"]))
        await self.call("library/remove", ref, 409)
        await self.call(base + "manage", {**ref, "action": "disable"})
        await self.call("library/binding", {"consumer": "note", **ref, "enabled": True})
        await self.call("write/skills/remove", ref, 409)
        self.assertTrue((self.store.private / project["id"] / "disabled-skills/figures/SKILL.md").exists())
        await self.call("library/binding", {"consumer": "note", **ref, "enabled": False})
        await self.call("write/skills/remove", ref)
        self.assertEqual(await self.catalog(), [])
        self.client = self.open()
        self.assertEqual(await self.catalog(), [])

    async def test_preserve_existing_write_data_without_reimport_on_removal(self):
        standalone = Store(self.write)
        skill_library.initialize(standalone)
        src = skill_sources.Source.upload("SKILL.md", markdown())
        info = src.preview("SKILL.md")
        skill_library.save(standalone, info, src.raw)
        self.client = self.open()
        self.assertEqual((await self.catalog())[0]["version"], info["version"])
        await self.call("library/remove", {"name": info["name"], "version": info["version"]})
        self.client = self.open()
        self.assertEqual(await self.catalog(), [])
        self.assertEqual(skill_library.name_for(standalone, info["version"]), info["name"])

    async def test_bot_bindings_report_only_metadata_and_verify_each_bots_own_copy(self):
        async def bindings(bot):
            response = await self.client.get("library/bot-bindings", params={"bot": bot})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        ref = await self.install(markdown(text="Private instructions"))
        for bot in ("note", "translate"):
            await self.call("library/binding", {**ref, "consumer": bot, "enabled": True})
        active = {"items": [{**ref, "available": True}]}
        self.assertEqual(await bindings("note"), active)
        self.assertEqual(await bindings("explain"), {"items": []})
        copy = self.location / "note" / ref["version"] / "SKILL.md"
        copy.write_bytes(b"local changes")
        self.assertEqual(await bindings("note"), {"items": [{**ref, "available": False}]})
        self.assertEqual(copy.read_bytes(), b"local changes")
        self.assertEqual(await bindings("translate"), active)
        await self.call("library/binding", {**ref, "consumer": "note", "enabled": False})
        self.assertEqual(await bindings("note"), {"items": []})
        invalid = await self.client.get("library/bot-bindings", params={"bot": "../note"})
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual((await self.client.post("library/bot-bindings")).status_code, 405)

    async def test_native_bot_skills_use_fixed_read_only_bridge_and_handle_unavailable(self):
        from skills import library_orca

        node = str(self.home / "node.exe")
        source = ROOT / "backend/src"
        result = {bot: dict(state="ready", skills=[], agentOnly=[], conflicts=[], unknown=[])
                  for bot in ("note", "translate", "explain", "finder", "write")}
        result["note"]["skills"] = ["NoteDiscovery-markdown"]
        result["write"]["agentOnly"] = [{"name": "figures", "loadedBy": ["claude"]}]
        with patch.object(library_orca, "os") as platform, \
             patch.object(library_orca, "_source_root", return_value=source), \
             patch.object(library_orca, "_environment", return_value={}), \
             patch.object(library_orca.subprocess, "run") as run:
            platform.name = "nt"
            platform.getenv.return_value = node
            run.return_value.stdout = json.dumps(result).encode()
            self.assertEqual((await self.client.post("library/bot-skills")).status_code, 405)
            response = await self.client.get("library/bot-skills", params={"path": "other", "bot": "--install"})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), result)
            run.assert_called_once()
            self.assertEqual(run.call_args.args, ([node, str(source / "orca/skill-projects.mjs"), "--bot-skills"],))
            self.assertEqual(run.call_args.kwargs["stdin"], library_orca.subprocess.DEVNULL)
            self.assertFalse(run.call_args.kwargs.get("shell"))
            run.return_value.stdout = b"[]"
            self.assertEqual((await self.client.get("library/bot-skills")).status_code, 503)
            run.side_effect = OSError("private details")
            unavailable = await self.client.get("library/bot-skills")
            self.assertEqual(unavailable.status_code, 503)
            self.assertNotIn("private details", unavailable.text)

    async def test_note_snapshot_protection_disable_and_builtin_conflict(self):
        data = archive([("SKILL.md", markdown()), ("references/a.md", b"test")])
        ref = await self.install(data, "a.zip")
        copy = self.location / "note" / ref["version"]
        self.assertFalse(copy.exists())
        await self.call("library/note", {**ref, "enabled": True}, 404)
        await self.call("library/binding", {"consumer": "note", **ref, "enabled": True})
        self.assertEqual((await self.catalog())[0]["bindings"], ["note"])
        self.assertEqual((copy / "references/a.md").read_bytes(), b"test")
        await self.call("library/remove", ref, 409)
        other = await self.install(markdown(text="new version"))
        await self.call("library/binding", {"consumer": "note", **other, "enabled": True}, 409)
        (copy / "SKILL.md").write_bytes(b"local")
        await self.call("library/binding", {"consumer": "note", **ref, "enabled": False})
        self.assertEqual((copy / "SKILL.md").read_bytes(), b"local")
        await self.call("library/binding", {"consumer": "note", **ref, "enabled": True}, 409)
        existing = await self.install(markdown("notediscovery-markdown"))
        await self.call("library/binding", {"consumer": "note", **existing, "enabled": True}, 409)
        await self.call("library/binding", {"consumer": "note", **other, "enabled": True})
        await self.call("library/binding", {"consumer": "note", **other, "enabled": False})
        self.assertFalse((self.location / "note" / other["version"]).exists())

    async def test_dangerous_archives_are_refused(self):
        link = zipfile.ZipInfo("scripts/s")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for entries in [[("../escape", b"x")], [("../", b"")], [("C:/outside", b"x")], [(link, b"file")],
                        [("refs/file", b"x"), ("refs", b"x")], [("x/file", b"x"), ("X/f", b"x")],
                        [("same", b"a"), ("SAME", b"b")], [("bomb", b"0" * 1200000)]]:
            with self.subTest(names=[key for key, value in entries]):
                await self.upload(archive([("SKILL.md", markdown())] + entries), "a.zip", 422)
        self.assertFalse((self.location / "note").exists())
        self.assertEqual(await self.catalog(), [])

    async def test_github_metadata_integrity_update_and_no_token_on_raw_download(self):
        old = {"p/SKILL.md": markdown(), "p/assets/data.txt": b"asset"}
        new = {**old, "p/assets/data.txt": b"newer"}
        meta = dict(archived=True, license={"spdx_id": "MIT"}, pushed_at="2020-01-01T00:00:00Z")
        content = dict(old)

        def read(url, *_):
            self.assertTrue(url.startswith("https://raw.githubusercontent.com/demo/project/" + "a" * 40 + "/"))
            return content["p/" + url.split("/p/", 1)[1]]

        with patch.object(library, "github_token", return_value="fake-token"), \
             patch.object(github, "public_repo", return_value=meta), \
             patch.object(github, "snapshot", side_effect=[repo_source(old), repo_source(new)]), \
             patch.object(skill_sources, "download", side_effect=read):
            source = await self.call("library/github", {"url": "https://github.com/demo/project", "branch": "main"})
            choice = {"token": source["token"], "path": "p/SKILL.md"}
            info = await self.call("library/preview", choice)
            self.assertEqual(info["commit"], "a" * 40)
            self.assertEqual(info["license"], "MIT")
            self.assertEqual((info["licenseStatus"], info["licensePath"]), ("review", ""))
            self.assertIn("归档", str(info["warnings"]))
            self.assertIn("一年", str(info["warnings"]))
            self.assertNotIn("fake-token", json.dumps(info))
            await self.call("library/install", {**choice, "version": info["version"]})
            old_ref = dict(name=info["name"], version=info["version"])
            update = await self.call("library/check", old_ref)
            self.assertTrue(update.pop("update"))
            info = await self.call("library/preview", update)
            await self.call("library/install", {**update, "version": info["version"]}, 422)
            self.assertEqual(len(await self.catalog()), 1)
            content.update(new)
            await self.call("library/install", {**update, "version": info["version"]})
            self.assertEqual(len(await self.catalog()), 2)
            self.assertEqual((await self.call("library/file", {**old_ref, "file": "assets/data.txt"}))["text"], "asset")

    async def test_public_blob_fallback_and_extensionless_executable_warning(self):
        files = {"SKILL.md": markdown(), "runner": b"echo example"}
        source = repo_source(files)
        source.executables.add("runner")
        token = "fake-token"
        blobs = {source.tree[path][0]: raw for path, raw in files.items()}

        def read(path, auth, *, blob, limit):
            self.assertEqual(auth, token)
            self.assertTrue(blob)
            self.assertTrue(path.startswith("repos/demo/project/git/blobs/"))
            content = blobs[path.rsplit("/", 1)[-1]]
            self.assertEqual(limit, len(content))
            return content

        with patch.object(library, "github_token", return_value=token), \
             patch.object(github, "public_repo", return_value={}), \
             patch.object(github, "snapshot", return_value=source), \
             patch.object(github, "get", side_effect=read) as fallback, \
             patch.object(skill_sources, "download", side_effect=HTTPException(502)) as raw:
            ticket = await self.call("library/github", {"url": "https://github.com/demo/project"})
            choice = dict(path="SKILL.md", token=ticket["token"])
            info = await self.call("library/preview", choice)
            self.assertIn("可执行资源", str(info["warnings"]))
            await self.call("library/install", {**choice, "version": info["version"]})
            self.assertEqual(fallback.call_count, 2)
            self.assertEqual(raw.call_count, 1)
            self.assertNotIn(token, str(raw.call_args))
            self.assertIn("可执行资源", str((await self.catalog())[0]["warnings"]))

    async def test_invalid_shared_location_does_not_take_down_write_editor(self):
        bad = self.home / "placeholder"
        bad.write_bytes(b"user content")
        with patch.dict(os.environ, YY_SHARED_SKILLS_DATA=str(bad)):
            store = Store(self.write)
            project_skills.router(store)
            self.assertEqual(store.create("fresh")["name"], "fresh")
            with self.assertRaises(HTTPException) as error:
                skill_library.catalog(store)
            self.assertEqual(error.exception.status_code, 503)
        self.assertEqual(bad.read_bytes(), b"user content")


if __name__ == "__main__":
    unittest.main()
