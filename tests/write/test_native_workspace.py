"""Integration checks on an isolated project. Never launch a user's Orca or call a model."""

import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import assistant, compiler, projects
from write.assistant_transport import BridgeError
from write.store import Store


BOT = {"name": "小编", "id": "editor", "agent": "codex", "model": "demo"}
PDF = b"%PDF-1.4\n%%EOF"


class NativeWorkspace(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        project = self.store.create("paper", files={"src/main.tex": b"one\n", "src/remove.tex": b"old\n"})
        self.uid = project["id"]
        self.root = self.store.root(self.uid)
        self.out = self.root / "src" / ".yy-build"
        self.out.mkdir()
        self.body = {"revision": project["revision"], "botId": BOT["id"], "path": "src/main.tex",
                     "turnId": str(uuid4()), "instruction": "编辑", "mode": "draft"}
        fake = patch("write.assistant.bridge", new_callable=AsyncMock)
        self.bridge = fake.start()
        self.addCleanup(fake.stop)
        self.install()

    def install(self):
        writer = assistant.Writer(self.store)
        writer.bots = {BOT["id"]: assistant.Bot(**BOT)}
        app = FastAPI()
        for route in [assistant.router(self.store, writer), projects.router(self.store, writer),
                      compiler.router(self.store)]:
            app.include_router(route)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                      base_url=f"http://local/projects/{self.uid}/")
        self.addAsyncCleanup(self.http.aclose)

    async def status(self, route="sync"):
        response = await self.http.get(route)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def send(self, path="assistant"):
        response = await self.http.post(path, json=self.body)
        return [json.loads(line) for line in response.text.splitlines()]

    @staticmethod
    def checkpoint(fields):
        prompt = fields["instruction"] + "\n\n" + fields["text"]
        fields["turn"].record({"id": "local", "requestId": "sent",
                               "promptHash": hashlib.sha256(prompt.encode()).hexdigest()})

    async def test_live_task_delta_counts_and_undo_restore_only_the_task(self):
        original = await self.http.post("file", json={"revision": self.body["revision"], "action": "save",
                                                    "path": "src/main.tex", "text": "my draft\n"})
        draft = self.body["revision"] = original.json()["revision"]
        start = asyncio.Event()
        done = asyncio.Event()

        async def agent(op, **kw):
            self.checkpoint(kw)
            kw["turn"].on_control({"blockedOn": "permission"}, None)
            (self.root / "src/main.tex").write_bytes(b"temp")
            start.set()
            await done.wait()
            kw["turn"].on_control({"blockedOn": ""}, None)
            return {"text": "done", "paperChat": {"id": "local", "lastTurn": "e" * 64}}

        self.bridge.side_effect = agent
        result = asyncio.create_task(self.send())
        await asyncio.wait_for(start.wait(), 5)
        try:
            live = await self.status()
            self.assertTrue(live["taskActive"])
            self.assertFalse(live["taskUncertain"])
            self.assertEqual((await self.http.get("file?path=src/main.tex")).content, b"temp")
            refused = await self.http.post("file", json={"revision": live["project"]["revision"],
                                                        "path": "src/main.tex", "text": "conflict", "action": "save"})
            self.assertEqual(refused.status_code, 409)
            self.assertEqual(len(await self.status("history")), 1)
            (self.root / "src/main.tex").write_bytes(b"changed\n")
            (self.root / "src/remove.tex").unlink()
            (self.root / "fig").mkdir()
            (self.root / "fig/new.tikz").write_bytes(b"line 1\nline 2")
            (self.out / "main.pdf").write_bytes(PDF)
        finally:
            done.set()
        frames = await result
        self.assertEqual([item["blockedOn"] for item in frames[:-1]], ["permission", ""])
        final = frames[-1]
        self.assertEqual(final["before"], draft)
        self.assertEqual(final["counts"], {"added": 3, "removed": 2})
        self.assertEqual(set(final["files"]), {"src/main.tex", "src/remove.tex", "fig/new.tikz"})
        self.assertEqual(len(await self.status("history")), 2)
        self.assertEqual((await self.http.get("pdf")).content, PDF)
        current = final["revision"]
        self.assertNotIn("files", await self.status(f"sync?revision={current}"))
        diff = await self.status(f"diff?fromRevision={draft}&toRevision={current}")
        self.assertIn("-my draft", next(c["diff"] for c in diff if c["path"] == "src/main.tex"))
        self.store = Store(self.store.data)
        self.install()
        message = (await self.status("messages?botId=editor"))[-1]
        self.assertEqual(message["before"], draft)
        self.assertEqual(message["counts"], final["counts"])
        undo = await self.http.post("restore", json={"revision": current, "target": message["before"]})
        self.assertEqual(undo.status_code, 200)
        self.assertEqual(self.store.read(self.uid, "src/main.tex"), b"my draft\n")
        self.assertEqual(self.store.read(self.uid, "src/remove.tex"), b"old\n")
        self.assertFalse((self.root / "fig/new.tikz").exists())

    async def test_incomplete_and_fatal_outputs_never_displace_good_pdf(self):
        initial = await self.status()
        pdf = self.out / "main.pdf"
        pdf.write_bytes(PDF)
        complete = await self.status()
        self.assertNotEqual(complete["buildKey"], initial["buildKey"])
        pdf.write_bytes(b"%PDF-incomplete")
        self.assertEqual((await self.status())["buildKey"], complete["buildKey"])
        (self.out / "main.log").write_text("! Emergency stop.\nFatal error occurred, no output PDF file produced!")
        failure = await self.status()
        self.assertNotEqual(failure["buildKey"], complete["buildKey"])
        status = await self.status("build")
        self.assertFalse(status["ok"])
        self.assertTrue(status["hasPdf"] and status["hasLastGood"])
        self.assertEqual((await self.http.get("pdf?lastGood=true")).content, PDF)
        (self.out / "main.log").write_text("Output written on main.pdf (1 page).")
        pdf.write_bytes(PDF.replace(b"1.4", b"1.55"))
        latest = await self.status()
        self.assertNotEqual(latest["buildKey"], failure["buildKey"])
        self.assertTrue((await self.status("build"))["ok"])
        self.assertEqual((await self.status())["buildKey"], latest["buildKey"])
        self.assertEqual(len(await self.status("history")), 1)

    async def test_output_hardlinks_are_ignored_and_older_pdf_not_relabelled(self):
        await self.status()
        source = self.root.parent / "outside.pdf"
        source.write_bytes(PDF)
        (self.out / "main.pdf").hardlink_to(source)
        self.assertEqual((await self.status())["buildKey"], "")
        self.assertEqual((await self.http.get("pdf")).status_code, 404)
        (self.out / "main.pdf").unlink()
        stale = self.out / "main.pdf"
        stale.write_bytes(PDF)
        import os
        os.utime(stale, (1_600_000_000, 1_600_000_000))
        (self.root / "src/main.tex").write_bytes(b"new")
        self.assertEqual((await self.status())["buildKey"], "")

    async def test_manual_build_checkpoint_is_idempotent(self):
        response = await self.http.post("file", json={"revision": self.body["revision"], "action": "save",
                                                     "path": "src/main.tex", "text": "draft"})
        revision = response.json()["revision"]
        with patch.object(compiler.tex, "build", side_effect=compiler.tex.BuildError("bad command")):
            for manual, total in [(False, 1), (True, 2), (True, 2)]:
                response = await self.http.post("compile", json={"revision": revision, "manual": manual,
                                                                "engine": "pdflatex"})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(len(await self.status("history")), total)
        response = await self.http.post("history", json={"revision": revision, "label": "manual snapshot"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(await self.status("history")), 3)

    async def test_terminal_failure_preserves_partial_work_in_one_undoable_version(self):
        async def dispatch(op, **kw):
            self.checkpoint(kw)
            (self.root / "src/main.tex").write_bytes(b"partial")
            raise BridgeError("agent_failure")

        self.bridge.side_effect = dispatch
        terminal = (await self.send())[-1]
        self.assertEqual(terminal["reason"], "agent_failure")
        self.assertEqual(terminal["files"], ["src/main.tex"])
        self.assertEqual(terminal["changes"], [{"path": "src/main.tex", "kind": "file",
                                                "added": 1, "removed": 1}])
        messages = await self.status("messages?botId=editor")
        self.assertEqual(messages[-1]["changes"], terminal["changes"])
        recovered = (await self.send("assistant/recover"))[-1]
        self.assertEqual(recovered["error"], terminal["error"])
        self.assertEqual(recovered["changes"], terminal["changes"])
        self.assertFalse(recovered["done"])
        self.assertFalse(self.store.task_active(self.uid))
        self.assertEqual(len(await self.status("history")), 2)
        self.store.restore(self.uid, terminal["revision"], terminal["before"])
        self.assertEqual(self.store.read(self.uid, "src/main.tex"), b"one\n")

    async def test_confirmed_empty_answer_closes_the_turn_and_preserves_changes(self):
        async def dispatch(op, **kw):
            self.checkpoint(kw)
            (self.root / "src/main.tex").write_bytes(b"changed")
            return {"text": "", "emptyReply": True, "paperChat": {"id": "local", "lastTurn": "f" * 64}}
        self.bridge.side_effect = dispatch
        terminal = (await self.send())[-1]
        self.assertEqual(terminal["reason"], "empty_reply")
        self.assertEqual(terminal["files"], ["src/main.tex"])
        self.assertFalse(self.store.task_active(self.uid))
        self.assertFalse((await self.status("assistant/previous?botId=editor"))["available"])

    async def test_full_per_file_patch_and_summary_across_previous_size_limits(self):
        before = self.body["revision"]
        text = ("line\n" * 50_000 + "Z" * 4_200_000 + "LAST_LINE").encode()
        after = self.store.apply(self.uid, {
            "long.tex": text, "file.png": b"binary", "src/main.tex": b"one\ntwo\n",
        }, before, "large")["revision"]
        url = f"diff?fromRevision={before}&toRevision={after}"
        summary = {item["path"]: item for item in await self.status(url + "&summary=true")}
        self.assertEqual(summary["long.tex"]["added"], 50_001)
        self.assertTrue(all(not item["diff"] for item in summary.values()))
        self.assertTrue(summary["file.png"]["binary"])
        # File-scoped history never opens unrelated manuscript data.
        from write import versions
        with patch.object(versions, "load", wraps=versions.load) as read:
            portion = await self.status(url + "&path=src/main.tex&kind=file")
        self.assertEqual([d["path"] for d in portion], ["src/main.tex"])
        self.assertEqual({call.args[1] for call in read.call_args_list}, {"src/main.tex"})
        full = (await self.status(url + "&path=long.tex"))[0]
        self.assertEqual(full["added"], 50_001)
        self.assertIn("LAST_LINE", full["diff"])
        self.assertNotIn("已截断", full["diff"])
        self.assertEqual((await self.http.get(url + "&path=../other.tex")).status_code, 422)

    async def test_reject_caller_workspace_and_tool_policy(self):
        for key, val in (("cwd", "D:\\"), ("projectName", "another"), ("permissionMode", "auto")):
            response = await self.http.post("assistant", json={**self.body, key: val})
            self.assertEqual(response.status_code, 422)
        self.bridge.assert_not_called()

    async def test_can_recreate_deleted_manuscript_under_new_filename(self):
        for file in (self.root / "src").glob("*.tex"):
            file.unlink()
        empty = await self.status()
        created = await self.http.post("file", json={"revision": empty["project"]["revision"],
                                                     "action": "create", "path": "paper.tex", "text": "draft"})
        self.assertEqual(created.status_code, 200)
        self.assertEqual(created.json()["main"], "paper.tex")
        self.assertEqual(self.store.read(self.uid, "paper.tex"), b"draft")

    async def test_confirmed_cancel_records_real_changes_without_an_extra_user_step(self):
        started = asyncio.Event()
        halted = asyncio.Event()
        async def cancel(op, **kw):
            if op == "recover":
                self.assertEqual(kw["paperChat"]["requestId"], "sent")
                raise BridgeError("agent_failure")
            self.checkpoint(kw)
            kw["turn"].stop = halted.set
            (self.root / "src/main.tex").write_bytes(b"pre-stop")
            started.set()
            await halted.wait()
            raise BridgeError("pending")

        self.bridge.side_effect = cancel
        task = asyncio.create_task(self.send())
        await asyncio.wait_for(started.wait(), 5)
        result = await self.http.post("assistant/stop", json={"turnId": self.body["turnId"]})
        self.assertTrue(result.json()["stopped"])
        terminal = (await task)[-1]
        self.assertIn("error", terminal)
        self.assertEqual(terminal["files"], ["src/main.tex"])
        self.assertFalse((await self.status())["taskActive"])
        self.assertEqual(len(await self.status("history")), 2)

    async def test_lost_admission_keeps_task_boundary_across_restart_without_resending(self):
        async def lost(op, **kw):
            kw["turn"].on_control({"dispatching": True}, None)
            raise BridgeError("transport")

        self.bridge.side_effect = lost
        self.assertIn("error", (await self.send())[-1])
        self.store = Store(self.store.data)
        self.install()
        (self.root / "src/main.tex").write_bytes(b"late change")
        state = await self.status()
        self.assertTrue(state["taskUncertain"])
        self.assertEqual(len(await self.status("history")), 1)
        self.assertIn("error", (await self.send("assistant/recover"))[-1])
        self.body.update(turnId=str(uuid4()), revision=state["project"]["revision"])
        self.assertIn("error", (await self.send())[-1])
        self.bridge.assert_awaited_once()
        confirmed = await self.http.post("assistant/finish", json={"confirm": True, "revision": self.body["revision"]})
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertEqual(confirmed.json()["files"], ["src/main.tex"])
        self.assertEqual(len(await self.status("history")), 2)
        self.assertFalse((await self.status())["taskActive"])
