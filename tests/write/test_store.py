"""Run: python -m unittest discover -s tests/write -p test_store.py"""

import io
import json
import os
import random
import stat
import sys
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import manuscript, projects, versions
from write.api import create_app
from write.store import Store


def archive(files):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return stream.getvalue()


def interrupt_save(store, project):
    """Leave the real transaction journal and swapped file on disk, before SQLite commits."""
    actual_rename = Path.rename

    def crash(source, to):
        dest = actual_rename(source, to)
        if Path(to).name == "main.tex":
            raise InterruptedError
        return dest

    with patch.object(versions, "recover"), patch.object(Path, "rename", crash):
        store.apply(project["id"], {"main.tex": b"interrupted"}, project["revision"], "测试")


class ProjectTests(unittest.TestCase):
    def setUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.store = Store(Path(data.name))
        self.project = self.store.create("TabR")
        self.uid = self.project["id"]
        self.head = self.project["revision"]
        self.original = self.store.read(self.uid, "main.tex")

    def edit(self, action, path, **kwargs):
        project = self.store.edit(self.uid, self.head, action, path, **kwargs)
        self.head = project["revision"]
        return project

    def test_sparse_reverse_patches_and_named_snapshots(self):
        random_bytes = random.Random(8).randbytes(480000)
        self.edit("create", "figures/input.png", content=random_bytes)
        start = self.head
        new = random_bytes[:188080] + b"some new bytes" + random_bytes[188081:]
        revision = self.store.apply(self.uid, {"figures/input.png": new}, start, "修改图")["revision"]
        snapshot = self.store.apply(self.uid, {}, revision, "检查点")["revision"]
        # SQL keeps a tiny inverse splice, not a second copy of the previous image.
        with self.store.connect() as db:
            data = db.execute("SELECT * FROM undo WHERE revision=?", (revision,)).fetchone()
            self.assertLessEqual(len(data["payload"]), 10)
            self.assertEqual(data["prefix"] + data["suffix"], len(random_bytes) - 1)
            self.assertFalse(db.execute("SELECT 1 FROM undo WHERE revision=?", (snapshot,)).fetchone())
        store = Store(self.store.data)
        back = store.restore(self.uid, snapshot, start)
        self.assertEqual(store.read(self.uid, "figures/input.png"), random_bytes)
        store.restore(self.uid, back["revision"], snapshot)
        self.assertEqual(store.read(self.uid, "figures/input.png"), new)
        self.assertEqual(len(store.history(self.uid)), 6)

    def test_reverse_delta_round_trip(self):
        rng = random.Random(3)
        for size in (0, 1, 4, 5000, 11000):
            shared = rng.randbytes(size)
            for a, b in [(b"", b""), (b"", shared), (shared, b""), (shared, shared),
                         (b"abc" + shared, b"x" + shared), (shared + b"before", shared + b"now"),
                         (shared + b"old" + shared, shared + b"new" + shared)]:
                start, end, body = versions.reverse_delta(a, b)
                self.assertEqual(b[:start] + versions.zlib.decompress(body) + b[len(b)-end:], a)

    def test_recursive_move_copy_and_restore_main(self):
        a = self.edit("mkdir", "empty")
        self.edit("move", "main.tex", to="draft/paper.tex")
        self.edit("create", "draft/sections/intro.tex", content="引用".encode())
        self.edit("move", "draft", to="article")
        moved = self.head
        self.edit("copy", "article", to="other")
        with self.assertRaises(HTTPException):
            self.edit("delete", "article")
        self.edit("delete", "other")
        project = self.store.restore(self.uid, self.head, a["revision"])
        self.assertEqual(project["main"], "main.tex")
        self.assertEqual({f["path"] for f in self.store.files(self.uid)}, {"main.tex", "empty"})
        self.assertTrue((self.store.root(self.uid) / "empty").is_dir())
        back = self.store.restore(self.uid, project["revision"], moved)
        self.assertEqual(back["main"], "article/paper.tex")
        self.assertEqual(self.store.read(self.uid, "article/sections/intro.tex"), "引用".encode())

    def test_cross_file_changes_and_undo(self):
        edits = {"main.tex": b"\\input{sec/body}", "sec/body.tex": b"before"}
        start = self.store.apply(self.uid, edits, self.head, "小编修改")["revision"]
        v = self.store.apply(self.uid, {"sec/body.tex": None, "main.tex": b"after"}, start, "更新")["revision"]
        delta = self.store.diff(self.uid, start, v)
        self.assertIn("+after", delta[0]["diff"])
        self.assertIn("-before", delta[1]["diff"])
        self.store.restore(self.uid, v, start)
        self.assertEqual(self.store.snapshot(self.uid)[1], edits)
        with self.assertRaises(HTTPException):
            self.store.restore(self.uid, start, v)
        other = self.store.create("另一个论文")
        with self.assertRaises(HTTPException):
            self.store.diff(other["id"], start)

    def test_library_metadata_folder_trash_and_restore(self):
        folder = self.store.create("该学期", kind="folder")
        child = self.store.create("会议", folder["id"], kind="folder")
        with self.assertRaises(HTTPException):
            self.store.update(folder["id"], {"parentId": child["id"]})
        self.store.update(self.uid, {"parentId": child["id"], "favorite": True})
        another = self.store.copy(self.uid, "副本")
        self.store.update(another["id"], {"deleted": True})
        self.store.update(folder["id"], {"deleted": True})
        with self.assertRaises(HTTPException):
            self.store.root(self.uid)
        self.store.update(folder["id"], {"deleted": False})
        self.assertTrue(self.store.project(self.uid)["favorite"])
        self.assertEqual(self.store.project(self.uid)["parentId"], child["id"])
        with self.assertRaises(HTTPException):
            self.store.project(another["id"])
        private = self.store.private / another["id"]
        private.mkdir()
        (private / "chat.json").write_text("{}", encoding="utf-8")
        self.store.purge(another["id"])
        self.assertFalse(private.exists())
        self.assertTrue(self.store.root(self.uid).is_dir())
        with self.assertRaises(HTTPException):
            self.store.purge(self.uid)

    def test_concurrent_edits_reject_stale_revision(self):
        def edit(body):
            try:
                self.store.apply(self.uid, {"main.tex": body}, self.head, "更新")
                return 200
            except HTTPException as err:
                return err.status_code
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(edit, (b"A", b"B")), [200, 409])
        self.assertEqual(len(self.store.history(self.uid)), 2)

    def test_failed_disk_operation_rolls_back(self):
        actual_rename = Path.rename

        def rename(source, to):
            if Path(to).name == "sub.tex":
                raise PermissionError
            return actual_rename(source, to)

        with patch.object(Path, "rename", rename), self.assertRaises(PermissionError):
            self.store.apply(self.uid, {"main.tex": b"edit", "nested/sub.tex": b"intro"}, self.head, "新增")
        self.assertEqual(self.store.snapshot(self.uid)[1], {"main.tex": self.original})
        self.assertFalse((self.store.root(self.uid) / "nested").exists())
        self.assertEqual(self.store.project(self.uid)["revision"], self.head)
        self.assertEqual(list(self.store.journal.iterdir()), [])

    def test_restart_recovers_uncommitted_edits(self):
        with self.assertRaises(InterruptedError):
            interrupt_save(self.store, self.project)
        reopened = Store(self.store.data)
        self.assertEqual(reopened.snapshot(self.uid)[1], {"main.tex": self.original})
        self.assertEqual(reopened.project(self.uid)["revision"], self.head)

    def test_recovery_conflict_isolated_until_next_clean_restart(self):
        folder = self.store.create("论文", kind="folder")["id"]
        self.store.update(self.uid, {"parentId": folder})
        other = self.store.create("另一篇", folder)
        source = self.store.root(self.uid) / "main.tex"
        stage = self.store.journal / self.uid
        with self.assertRaises(InterruptedError):
            interrupt_save(self.store, self.project)
        plan = (stage / "plan.json").read_bytes()
        source.write_bytes(b"external edit")

        reopened = Store(self.store.data)
        items = {item["id"]: item for item in reopened.items()}
        self.assertIs(items[self.uid]["recoveryPending"], True)
        self.assertEqual(items[other["id"]], other)
        reopened.edit(other["id"], other["revision"], "save", "main.tex", content=b"safe")
        for action, args in (
            (reopened.sync, (self.uid,)),
            (reopened.apply, (self.uid, {"main.tex": b"overwrite"}, self.head, "编辑")),
            (reopened.begin_task, (self.uid, self.head)),
            (reopened.update, (self.uid, {"name": "改名"})),
            (reopened.update, (self.uid, {"deleted": True})),
            (reopened.update, (folder, {"deleted": True})),
        ):
            with self.subTest(action=action.__name__, args=args):
                with self.assertRaises(HTTPException) as error:
                    action(*args)
                self.assertIn(error.exception.status_code, (409, 503))
        self.assertEqual(source.read_bytes(), b"external edit")
        self.assertEqual((stage / "old0").read_bytes(), self.original)
        self.assertEqual((stage / "plan.json").read_bytes(), plan)

        # Simulate resolving the conflict by putting back the exact interrupted state.
        source.write_bytes(b"interrupted")
        recovered = Store(self.store.data)
        self.assertFalse(stage.exists())
        self.assertFalse(any("recoveryPending" in item for item in recovered.items()))
        self.assertEqual(recovered.read(self.uid, "main.tex"), self.original)
        self.assertEqual(recovered.project(self.uid)["revision"], self.head)
        self.assertEqual(recovered.read(other["id"], "main.tex"), b"safe")

    def test_unreadable_plan_blocks_purging_trashed_parent(self):
        folder = self.store.create("旧论文", kind="folder")["id"]
        self.store.update(self.uid, {"parentId": folder})
        source = self.store.root(self.uid) / "main.tex"
        self.store.update(folder, {"deleted": True})
        stage = self.store.journal / self.uid
        stage.mkdir()
        plan = stage / "plan.json"
        plan.write_bytes(b'{"revision":')
        reopened = Store(self.store.data)
        with self.assertRaises(HTTPException) as error:
            reopened.purge(folder)
        self.assertIn(error.exception.status_code, (409, 503))
        self.assertEqual(plan.read_bytes(), b'{"revision":')
        self.assertEqual(source.read_bytes(), self.original)

    def test_missing_and_mismatched_plans_keep_backups_while_valid_plan_recovers(self):
        wrong = self.store.create("记录不匹配")
        valid = self.store.create("可恢复")
        for item in (self.project, wrong, valid):
            with self.assertRaises(InterruptedError):
                interrupt_save(self.store, item)
        (self.store.journal / self.uid / "plan.json").unlink()
        plan = self.store.journal / wrong["id"] / "plan.json"
        data = json.loads(plan.read_bytes())
        data["revision"] = valid["revision"]
        plan.write_text(json.dumps(data), encoding="utf-8")

        reopened = Store(self.store.data)
        items = {item["id"]: item for item in reopened.items()}
        for uid in (self.uid, wrong["id"]):
            self.assertIs(items[uid]["recoveryPending"], True)
            self.assertEqual((reopened.journal / uid / "old0").read_bytes(), self.original)
            self.assertEqual((reopened.work / uid / "main.tex").read_bytes(), b"interrupted")
        self.assertEqual(items[valid["id"]], valid)
        self.assertEqual(reopened.read(valid["id"], "main.tex"), self.original)

    def test_missing_backup_never_discards_the_only_working_file(self):
        source = self.store.root(self.uid) / "main.tex"
        stage = self.store.journal / self.uid
        with self.assertRaises(InterruptedError):
            interrupt_save(self.store, self.project)
        (stage / "old0").unlink()
        reopened = Store(self.store.data)
        self.assertTrue(reopened.items()[0]["recoveryPending"])
        with self.assertRaises(HTTPException):
            reopened.retry_recovery(self.uid, self.head)
        self.assertEqual(source.read_bytes(), b"interrupted")
        self.assertTrue((stage / "plan.json").exists())

    def test_external_edit_during_rollback_is_preserved_across_retries(self):
        stage = self.store.journal / self.uid
        with self.assertRaises(InterruptedError):
            interrupt_save(self.store, self.project)
        rename = Path.rename

        def race(source, target):
            if target == stage / "new0":
                source.write_bytes(b"late change")
            return rename(source, target)

        with patch.object(Path, "rename", race):
            reopened = Store(self.store.data)
        with self.assertRaises(HTTPException):
            reopened.retry_recovery(self.uid, self.head)
        self.assertEqual((stage / "new0").read_bytes(), b"late change")
        self.assertEqual((stage / "old0").read_bytes(), self.original)
        self.assertTrue((stage / "plan.json").is_file())

    def test_stale_external_writes_are_not_overwritten(self):
        old = self.store.root(self.uid) / "main.tex"
        old.write_bytes(b"changed externally")
        with self.assertRaises(HTTPException):
            self.edit("save", "main.tex", content=b"unexpected")
        self.assertEqual(old.read_bytes(), b"changed externally")
        self.assertEqual(len(self.store.history(self.uid)), 1)
        (old.parent / "external.tex").write_bytes(b"untouched")
        with self.assertRaises(HTTPException):
            self.edit("create", "external.tex", content=b"another")
        self.assertEqual((old.parent / "external.tex").read_bytes(), b"untouched")

    def test_external_edit_after_delta_calculation_preserves_entire_transaction(self):
        self.edit("create", "second.tex", content=b"old")
        root = self.store.root(self.uid)
        expected = {"main.tex": self.original, "second.tex": b"old"}
        history = self.store.history(self.uid)
        actual_rename = Path.rename

        def edit_before_second_swap(source, destination):
            if source.parent == root and Path(destination).name == "old1":
                # Same size, different digest. The inverse splice was already computed.
                expected[source.name] = b"X" + expected[source.name][1:]
                source.write_bytes(expected[source.name])
            return actual_rename(source, destination)

        changes = {"main.tex": b"new main", "second.tex": b"new second", "new.tex": b"new"}
        with patch.object(Path, "rename", edit_before_second_swap), self.assertRaises(HTTPException) as error:
            self.store.apply(self.uid, changes, self.head, "批量修改")
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual({p.name: p.read_bytes() for p in root.iterdir()}, expected)
        self.assertEqual(self.store.history(self.uid), history)
        self.assertEqual(self.store.project(self.uid)["revision"], self.head)
        self.assertFalse(list(self.store.journal.iterdir()))

    def test_invalid_paths_and_archives(self):
        for path in ("../paper.tex", "figs/../test.tex", "/outside.tex", "C:/out.tex", "CON.tex",
                     "x./m.tex", "x. /x.tex", "a//b.tex", "abc\\dir\\test.tex", "aaaa.tex:foo",
                     ".agents/skills/external/SKILL.md", ".env", ".git/config", "code.cmd", "run.exe"):
            with self.subTest(path=path), self.assertRaises(HTTPException):
                self.store.apply(self.uid, {path: b""}, self.head, "unexpected")
            with self.subTest(path=path), self.assertRaises(HTTPException):
                # ZipFile.writestr normalizes backslashes on Windows. Construct
                # the untrusted, non-normalized central directory explicitly.
                safe = path.replace("\\", "/")
                raw = archive({safe: b"bad"}).replace(safe.encode(), path.encode())
                manuscript.archive(io.BytesIO(raw))
        link = zipfile.ZipInfo("main.tex")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        with self.assertRaises(HTTPException):
            manuscript.archive(io.BytesIO(archive({link: b"bad"})))
        with self.assertRaises(HTTPException):
            manuscript.archive(io.BytesIO(archive({"a.tex": b"", "A.tex": b""})))
        with self.assertRaises(HTTPException):
            manuscript.archive(io.BytesIO(b"bad archive"))
        with patch.object(manuscript, "MAX_SIZE", 100), self.assertRaises(HTTPException):
            manuscript.archive(io.BytesIO(archive({"main.tex": b"x" * 500})))

    def test_hard_links_cannot_be_read_or_saved(self):
        file = self.store.root(self.uid) / "main.tex"
        alias = self.store.data / "outside.tex"
        os.link(file, alias)
        with self.assertRaises(HTTPException):
            self.store.read(self.uid, "main.tex")
        with self.assertRaises(HTTPException):
            self.edit("save", "main.tex", content=b"changed")
        self.assertEqual(alias.read_bytes(), self.original)

    def test_project_skills_are_not_in_templates_or_versions(self):
        root = self.store.root(self.uid)
        marker = root / ".agents" / "skills" / "private" / "SKILL.md"
        marker.parent.mkdir(parents=True)
        marker.write_bytes(b"private")
        self.edit("save", "main.tex", content=b"updated")
        self.store.restore(self.uid, self.head, self.project["revision"])
        self.assertEqual(marker.read_bytes(), b"private")
        self.assertEqual(self.store.snapshot(self.uid)[1], {"main.tex": self.original})
        with self.assertRaises(HTTPException):
            self.store.read(self.uid, ".agents/skills/private/SKILL.md")
        other = self.store.copy(self.uid, "copy")
        self.assertFalse((self.store.root(other["id"]) / ".agents").exists())


class RouterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.store = Store(Path(data.name))
        app = FastAPI()
        app.include_router(projects.router(self.store), prefix="/api/write")
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                      base_url="http://127.0.0.1/api/write/")
        self.addAsyncCleanup(self.http.aclose)

    def restart_write(self):
        app = create_app(self.store.data, "test")
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                   headers={"x-yy-write-token": "test"},
                                   base_url="http://127.0.0.1/api/write/")
        self.addAsyncCleanup(client.aclose)
        return client

    async def test_write_starts_with_one_invalid_recovery_plan(self):
        affected = self.store.create("待核对")["id"]
        healthy = self.store.create("正常")
        stage = self.store.journal / affected
        stage.mkdir()
        (stage / "plan.json").write_bytes(b"{}")
        client = self.restart_write()
        response = await client.get("projects")
        self.assertEqual(response.status_code, 200)
        items = {item["id"]: item for item in response.json()}
        self.assertIs(items[affected]["recoveryPending"], True)
        self.assertTrue(items[affected]["recoveryDetail"])
        self.assertEqual(items[healthy["id"]], healthy)
        blocked = await client.get(f"projects/{affected}/files")
        self.assertIn(blocked.status_code, (409, 503))
        opened = await client.get(f"projects/{healthy['id']}/files")
        self.assertEqual(opened.json()["project"], healthy)

    async def test_recovery_retry_preserves_conflict_then_unlocks_only_requested_project(self):
        project, other = self.store.create("第一篇"), self.store.create("第二篇")
        original = self.store.read(project["id"], "main.tex")
        for item in (project, other):
            with self.assertRaises(InterruptedError):
                interrupt_save(self.store, item)
            (self.store.work / item["id"] / "main.tex").write_bytes(b"external")
        client = self.restart_write()
        base = "projects/" + project["id"]
        retry = base + "/recovery/retry"
        body = {"revision": project["revision"]}
        source = self.store.work / project["id"] / "main.tex"
        stage = self.store.journal / project["id"]
        self.assertEqual((await client.post(retry, json=body)).status_code, 409)
        self.assertEqual(source.read_bytes(), b"external")
        self.assertEqual((stage / "old0").read_bytes(), original)

        # Both transactions can now be safely recovered, but only one was requested.
        for item in (project, other):
            (self.store.work / item["id"] / "main.tex").write_bytes(b"interrupted")
        stale = await client.post(retry, json={"revision": other["revision"]})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(source.read_bytes(), b"interrupted")
        with patch.object(Path, "rename", side_effect=PermissionError):
            self.assertEqual((await client.post(retry, json=body)).status_code, 503)
        self.assertEqual((stage / "old0").read_bytes(), original)
        self.assertTrue((stage / "plan.json").is_file())
        for _ in range(2):
            result = await client.post(retry, json=body)
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json(), project)
        self.assertFalse(stage.exists())
        self.assertEqual(source.read_bytes(), original)
        items = {item["id"]: item for item in (await client.get("projects")).json()}
        self.assertEqual(items[project["id"]], project)
        self.assertIs(items[other["id"]]["recoveryPending"], True)
        self.assertTrue((self.store.journal / other["id"] / "plan.json").is_file())
        save = {**body, "action": "save", "path": "main.tex", "text": "new edit"}
        self.assertEqual((await client.post(base + "/file", json=save)).status_code, 200)
        self.assertEqual((await client.get(base + "/file?path=main.tex")).content, b"new edit")

    async def preview_conflict(self, project):
        uid = project["id"]
        source = self.store.root(uid) / "main.tex"
        original = source.read_bytes()
        stage = self.store.journal / uid
        with self.assertRaises(InterruptedError):
            interrupt_save(self.store, project)
        source.write_bytes(b"external\n")
        plan = (stage / "plan.json").read_bytes()
        client = self.restart_write()
        base = "projects/" + uid
        response = await client.get(base + "/recovery/preview")
        self.assertEqual(response.status_code, 200, response.text)
        preview = response.json()
        self.assertEqual(preview["revision"], project["revision"])
        self.assertTrue(preview["token"])
        self.assertEqual([c["path"] for c in preview["changes"]], ["main.tex"])
        self.assertIn("-before", preview["changes"][0]["diff"])
        self.assertIn("+external", preview["changes"][0]["diff"])
        self.assertEqual((stage / "old0").read_bytes(), original)
        self.assertEqual((stage / "plan.json").read_bytes(), plan)
        self.assertEqual(source.read_bytes(), b"external\n")
        body = {"revision": preview["revision"], "token": preview["token"]}
        return client, base, source, stage, body

    async def test_keep_external_edit_keeps_both_versions_visible_and_restorable(self):
        for draft in (False, True):
            with self.subTest(draft=draft):
                project = self.store.create("草稿" if draft else "快照", files={"main.tex": b"before\n"})
                uid = project["id"]
                if draft:
                    project = self.store.edit(uid, project["revision"], "save", "main.tex", content=b"before draft\n")
                else:
                    project = self.store.apply(uid, {}, project["revision"], "投稿定稿")
                original = self.store.read(uid, "main.tex")
                previous = self.store.history(uid)
                client, base, source, stage, body = await self.preview_conflict(project)
                result = await client.post(base + "/recovery/keep", json=body)
                self.assertEqual(result.status_code, 200, result.text)
                kept = result.json()
                self.assertEqual(kept["id"], uid)
                self.assertNotIn("recoveryPending", kept)
                self.assertNotEqual(kept["revision"], project["revision"])
                self.assertEqual(source.read_bytes(), b"external\n")
                self.assertFalse(stage.exists())
                history = (await client.get(base + "/history")).json()
                self.assertEqual([h["revision"] for h in history[:2]], [kept["revision"], project["revision"]])
                self.assertEqual(history[2:] if draft else history[1:], previous)
                revision = kept["revision"]
                for target, expected in ((project["revision"], original), (kept["revision"], b"external\n")):
                    response = await client.post(base + "/restore", json={"revision": revision, "target": target})
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(source.read_bytes(), expected)
                    revision = response.json()["revision"]

    async def test_keep_rejects_disk_edit_after_preview(self):
        project = self.store.create("核对后又有修改", files={"main.tex": b"before\n"})
        client, base, source, stage, body = await self.preview_conflict(project)
        source.write_bytes(b"modified\n")  # Same length as the previewed text.
        response = await client.post(base + "/recovery/keep", json=body)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(source.read_bytes(), b"modified\n")
        self.assertEqual((stage / "old0").read_bytes(), b"before\n")
        self.assertTrue((stage / "plan.json").is_file())
        fresh = (await client.get(base + "/recovery/preview")).json()
        self.assertNotEqual(fresh["token"], body["token"])
        self.assertIn("+modified", fresh["changes"][0]["diff"])

    async def test_keep_interrupted_cleanup_resumes_without_replacing_the_external_edit(self):
        project = self.store.create("清理被占用", files={"main.tex": b"before\n"})
        client, base, source, stage, body = await self.preview_conflict(project)
        unlink = Path.unlink

        def locked(target, **kwargs):
            if target == stage / "old0":
                raise PermissionError
            return unlink(target, **kwargs)

        with patch.object(Path, "unlink", locked):
            self.assertEqual((await client.post(base + "/recovery/keep", json=body)).status_code, 503)
        item, = (await client.get("projects")).json()
        self.assertTrue(item["recoveryPending"])
        self.assertNotEqual(item["revision"], project["revision"])
        self.assertTrue((stage / "plan.json").exists())
        self.assertEqual((stage / "old0").read_bytes(), b"before\n")
        restarted = self.restart_write()
        self.assertFalse(stage.exists())
        self.assertEqual(source.read_bytes(), b"external\n")
        history = (await restarted.get(base + "/history")).json()
        self.assertEqual([h["revision"] for h in history], [item["revision"], project["revision"]])

    async def test_keep_rechecks_backup_integrity_and_preserves_damaged_evidence(self):
        project = self.store.create("备份损坏", files={"main.tex": b"before\n"})
        client, base, source, stage, body = await self.preview_conflict(project)
        backup = stage / "old0"
        backup.write_bytes(b"broken\n")
        self.assertEqual((await client.post(base + "/recovery/keep", json=body)).status_code, 409)
        self.assertEqual((await client.get(base + "/recovery/preview")).status_code, 409)
        self.assertEqual(source.read_bytes(), b"external\n")
        self.assertEqual(backup.read_bytes(), b"broken\n")
        self.assertTrue((stage / "plan.json").is_file())
        item, = (await client.get("projects")).json()
        self.assertIs(item["recoveryPending"], True)
        self.assertEqual(item["revision"], project["revision"])

    async def test_recovery_preview_requires_a_single_text_change(self):
        for paths in (("main.tex", "section.tex"), ("plot.png",)):
            with self.subTest(paths=paths):
                files = {"main.tex": b"main", "section.tex": b"section", "plot.png": b"image"}
                project = self.store.create(paths[0], files=files)
                uid = project["id"]
                root, stage = self.store.root(uid), self.store.journal / uid

                def stop_before_commit(folder, path, entry):
                    if folder == stage:  # Backup verification follows the last file swap.
                        raise InterruptedError
                    return manuscript.load(folder, path, entry)

                with patch.object(versions, "recover"), patch.object(versions, "load", stop_before_commit):
                    with self.assertRaises(InterruptedError):
                        self.store.apply(uid, dict.fromkeys(paths, b"save"), project["revision"], "编辑")
                for path in paths:
                    (root / path).write_bytes(b"external")
                client = self.restart_write()
                preview = await client.get(f"projects/{uid}/recovery/preview")
                self.assertEqual(preview.status_code, 409)
                self.assertCountEqual([p.read_bytes() for p in stage.glob("old*")], [files[p] for p in paths])
                for path in paths:
                    self.assertEqual((root / path).read_bytes(), b"external")

    async def test_zip_preview_import_upload_export(self):
        zipped = archive({"master/paper.tex": b"\\documentclass{article}",
                          "master/sections/body.tex": b"", "master/figures/": b""})
        payload = {"file": ("paper.zip", zipped)}
        preview = await self.http.post("import/preview", files=payload)
        self.assertEqual(preview.json()["main"], "paper.tex")
        self.assertEqual((await self.http.get("projects")).json(), [])
        result = (await self.http.post("import", data={"name": "中文测试"}, files=payload)).json()
        base = "projects/" + result["id"]
        current = (await self.http.get(base + "/files")).json()
        self.assertEqual(current["project"], result)
        self.assertIn("figures", [f["path"] for f in current["files"]])
        content = b"\x89PNG"
        resp = await self.http.post(base + "/upload", data={"revision": result["revision"], "path": "figures/a.png"},
                                    files={"file": ("a.png", content)})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual((await self.http.get(base + "/file?path=figures/a.png")).content, content)
        with zipfile.ZipFile(io.BytesIO((await self.http.get(base + "/export")).content)) as z:
            self.assertEqual(z.read("figures/a.png"), content)
            self.assertEqual(z.read("sections/body.tex"), b"")

    async def test_editor_and_history_api(self):
        form = {"name": "测试"}
        project = (await self.http.post("projects", json=form)).json()
        self.assertEqual((await self.http.post("projects", json=form)).status_code, 409)
        base = "projects/" + project["id"]
        save = {"action": "create", "path": "draft.tex", "text": "Test", "revision": project["revision"]}
        revision = (await self.http.post(base + "/file", json=save)).json()["revision"]
        self.assertEqual((await self.http.post(base + "/file", json=save)).status_code, 409)
        updated = (await self.http.patch(base, json={"revision": revision, "main": "draft.tex"})).json()
        self.assertEqual(updated["main"], "draft.tex")
        checkpoint = (await self.http.post(base + "/history",
                                           json={"revision": updated["revision"], "label": "完成"})).json()
        self.assertEqual(len((await self.http.get(base + "/history")).json()), 4)
        diff = (await self.http.get(base + "/diff", params={"fromRevision": project["revision"]})).json()
        self.assertEqual({f["path"] for f in diff}, {"draft.tex", "主文件"})
        restore = {"revision": checkpoint["revision"], "target": project["revision"]}
        self.assertEqual((await self.http.post(base + "/restore", json=restore)).json()["main"], "main.tex")
        await self.http.patch(base, json={"deleted": True})
        self.assertEqual((await self.http.post(base + "/purge", json={"confirm": False})).status_code, 422)
        self.assertEqual((await self.http.post(base + "/purge", json={"confirm": True})).json(), {"ok": True})
        self.assertEqual((await self.http.get("projects")).json(), [])
