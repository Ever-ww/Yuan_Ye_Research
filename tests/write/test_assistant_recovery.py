"""Only a verified receipt can complete a disconnected project turn."""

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
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import assistant
from write.assistant_edits import Ask
from write.assistant_transport import BridgeError
from write.store import Store

BOT = {"id": "writer", "agent": "codex", "model": "demo", "name": "小编"}
ANSWER = {"text": "已修改。\n<<<YY_EDIT main.tex>>>\nfirst\n<<<YY_NEW>>>\nsecond\n<<<YY_END>>>",
          "paperChat": {"id": "side", "lastTurn": "a" * 64}}


class Recovery(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        project = self.store.create("临时论文", files={"main.tex": b"first"})
        self.uid = project["id"]
        self.url = "/projects/" + self.uid + "/assistant"
        self.body = {"turnId": str(uuid4()), "revision": project["revision"], "path": "main.tex",
                     "instruction": "修改", "mode": "draft", "botId": BOT["id"]}
        mock = patch.object(assistant, "bridge", new_callable=AsyncMock)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)
        self.start()

    def start(self):
        self.writer = assistant.Writer(self.store)
        self.bot = assistant.Bot(**BOT)
        self.writer.bots = {self.bot.id: self.bot}
        app = FastAPI()
        app.include_router(assistant.router(self.store, self.writer))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)

    async def send(self, path="", **changes):
        response = await self.client.post(self.url + path, json={**self.body, **changes})
        return json.loads(response.text.splitlines()[-1])

    def receipt(self, kwargs):
        prompt = kwargs["instruction"] + "\n\n" + kwargs["text"].strip()
        kwargs["turn"].record({"id": "side", "requestId": "original",
                               "promptHash": hashlib.sha256(prompt.encode()).hexdigest()})

    async def test_wait_window_and_lost_pipe_resume_only_original_receipt(self):
        calls = []

        async def respond(op, **kw):
            calls.append(op)
            if op == "write":
                self.receipt(kw)
                (Path(kw["cwd"]) / "main.tex").write_bytes(b"second")
                raise HTTPException(504, "worker timeout")
            self.assertEqual(kw["paperChat"]["requestId"], "original")
            self.assertNotIn("instruction", kw)
            if len(calls) == 2:
                raise BridgeError("pending")
            return ANSWER

        self.bridge.side_effect = respond
        first = await self.send()
        self.assertTrue(first.get("done"), first)
        self.assertEqual(calls, ["write", "recover", "recover"])
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"second")
        # Even a lost terminal frame followed by a server restart cannot write twice.
        self.start()
        for suffix in ["/recover", ""]:
            replay = await self.send(suffix)
            self.assertEqual(replay["revision"], first["revision"])
            self.assertEqual(replay["assistantMessage"]["id"], first["assistantMessage"]["id"])
        self.assertIn("error", await self.send("/recover", instruction="换一条"))
        self.assertIn("error", await self.send("/recover", turnId=str(uuid4())))
        self.assertEqual(self.bridge.await_count, 3)
        self.assertEqual(len(self.store.history(self.uid)), 2)

    async def test_stream_rejoins_before_commit_without_repeating_dispatch(self):
        self.writer.live.device = {"pairedDeviceId": "test"}
        release = asyncio.Event()
        async def respond(op, **kw):
            self.receipt(kw)
            await kw["emit"]("部分")
            kw["turn"].on_tool({"id": "1", "name": "read", "state": "done"})
            await release.wait()
            (Path(kw["cwd"]) / "main.tex").write_bytes(b"second")
            return ANSWER
        self.bridge.side_effect = respond
        stream = self.writer.frames(self.uid, Ask(**self.body), self.bot)
        self.assertIn("部分", await anext(stream))
        await stream.aclose()
        await asyncio.sleep(.02)
        self.assertIn("error", await self.send("/recover", instruction="其他"))
        reconnect = self.writer.frames(self.uid, Ask(**self.body), self.bot, resume=True)
        self.assertEqual(json.loads(await anext(reconnect))["tool"]["state"], "done")
        self.assertEqual(json.loads(await anext(reconnect)), {"delta": "部分", "snapshot": True})
        await reconnect.aclose()
        release.set()
        await asyncio.sleep(.02)
        # The native agent writes even when the browser has disconnected.
        self.assertEqual((self.store.root(self.uid) / "main.tex").read_bytes(), b"second")
        result = await asyncio.wait_for(self.send("/recover"), 3)
        self.assertTrue(result["done"])
        self.assertEqual(self.bridge.await_count, 1)
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"second")

    async def test_pipe_recovery_cannot_replay_or_answer_a_stale_prompt(self):
        card = {"id": str(uuid4()), "kind": "question", "questions": [
            {"id": "q1", "question": "标题", "options": [], "freeText": True, "multiSelect": False}]}
        sent = []
        release = asyncio.Event()

        async def respond(op, **kw):
            if op == "write":
                self.receipt(kw)
                kw["turn"].on_control({"blockedOn": "question", "prompt": card}, sent.append)
                raise BridgeError("transport")
            self.assertEqual(op, "recover")
            self.assertNotIn("turn", kw)
            self.assertEqual(kw["paperChat"]["requestId"], "original")
            await release.wait()
            return ANSWER

        self.bridge.side_effect = respond
        stream = self.writer.frames(self.uid, Ask(**self.body), self.bot)
        self.assertEqual(json.loads(await anext(stream))["prompt"], card)
        self.assertEqual(json.loads(await anext(stream)), {"delta": "", "blockedOn": "question"})
        self.assertTrue(json.loads(await anext(stream))["recovering"])
        stale = {"turnId": self.body["turnId"], "promptId": card["id"],
                 "answers": [{"questionId": "q1", "optionIds": [], "other": "不应发送"}]}
        self.assertEqual((await self.client.post(self.url + "/respond", json=stale)).status_code, 409)
        self.assertEqual(sent, [])
        release.set()
        self.assertTrue(json.loads(await anext(stream))["done"])
        await stream.aclose()
        self.assertEqual(self.bridge.await_count, 2)

    async def test_uncertain_reply_gets_one_read_only_recheck_of_the_same_receipt(self):
        async def respond(op, **kw):
            if op == "write":
                self.receipt(kw)
                raise BridgeError("reply")
            self.assertEqual(op, "recover")
            self.assertEqual(kw["paperChat"]["requestId"], "original")
            self.assertNotIn("instruction", kw)
            return {**ANSWER, "text": "最终答复"}
        self.bridge.side_effect = respond
        result = await self.send()
        self.assertTrue(result["done"])
        self.assertEqual(result["text"], "最终答复")
        self.assertEqual(self.bridge.await_count, 2)

    async def test_closed_project_receipt_restores_only_the_answer_to_the_matching_history(self):
        async def respond(op, **kw):
            if op == "write":
                self.receipt(kw)
                raise BridgeError("context")
            self.assertEqual(op, "recover")
            self.assertEqual(kw["paperChat"]["requestId"], "original")
            self.assertEqual(kw["cwd"], str(self.store.root(self.uid)))
            return {**ANSWER, "text": "只恢复本条正文", "userInstruction": "修改"}
        self.bridge.side_effect = respond
        self.assertIn("error", await self.send())
        ended = await self.client.post(self.url + "/finish", json={"revision": self.body["revision"], "confirm": True})
        self.assertEqual(ended.status_code, 200)
        # Earlier clients marked the task closed without recording its version range.
        with assistant._history(self.store, self.uid) as db:
            db.execute("UPDATE writer_requests SET details=NULL WHERE id=?", (self.body["turnId"],))
        self.store.edit(self.uid, self.body["revision"], "save", "main.tex", content=b"user draft")
        current = self.store.snapshot(self.uid)
        self.start()
        status = self.url + "/previous?botId=writer"
        self.assertEqual((await self.client.get(status)).json(), {"available": True})
        self.assertEqual((await self.client.get(status + "&conversationId=" + "f" * 32)).json(), {"available": False})
        self.assertEqual(self.bridge.await_count, 1)
        result = await self.client.post(self.url + "/recover-previous", json={"botId": "writer"})
        self.assertEqual(result.json(), {"recovered": True, "applied": False, "patches": 0})
        self.assertEqual((await self.client.get(status)).json(), {"available": False})
        self.assertEqual(self.store.snapshot(self.uid), current)
        self.assertEqual(len(self.store.history(self.uid)), 1)
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=writer")).json()
        self.assertEqual([m["text"] for m in messages], ["修改", "只恢复本条正文"])
        self.assertEqual(messages[-1]["files"], [])
        self.assertIsNone(messages[-1]["before"])
        self.assertFalse(messages[-1]["revision"])
        self.assertEqual((await self.send("/recover"))["text"], "只恢复本条正文")
        self.assertEqual(self.bridge.await_count, 2)

    async def test_manually_closed_receipt_uses_the_exact_task_boundaries_after_more_edits(self):
        initial = self.body["revision"]
        draft = self.store.edit(self.uid, initial, "save", "main.tex", content=b"user draft\n")["revision"]
        self.body["revision"] = draft

        async def respond(op, **kw):
            if op == "write":
                self.receipt(kw)
                (Path(kw["cwd"]) / "main.tex").write_bytes(b"agent work\nadded\n")
                raise BridgeError("context")
            self.assertEqual(op, "recover")
            return {**ANSWER, "text": "已完成", "userInstruction": "修改"}

        self.bridge.side_effect = respond
        self.assertIn("error", await self.send())
        after = self.store.sync(self.uid)["revision"]
        ended = await self.client.post(self.url + "/finish", json={"revision": after, "confirm": True})
        self.assertEqual(ended.status_code, 200)
        self.assertEqual(ended.json()["before"], draft)
        self.store.edit(self.uid, after, "save", "main.tex", content=b"new draft\n")
        current, history = self.store.snapshot(self.uid), self.store.history(self.uid, include_hidden=True)
        self.store = Store(self.store.data)
        self.start()
        recovered = await self.client.post(self.url + "/recover-previous", json={"botId": "writer"})
        self.assertEqual(recovered.json(), {"recovered": True, "applied": False, "patches": 0})
        self.assertEqual(self.store.snapshot(self.uid), current)
        self.assertEqual(self.store.history(self.uid, include_hidden=True), history)
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=writer")).json()
        reply = messages[-1]
        self.assertEqual(reply["text"], "已完成")
        self.assertEqual((reply["before"], reply["revision"]), (draft, after))
        self.assertEqual(reply["changes"], [{"kind": "file", "path": "main.tex", "added": 2, "removed": 1}])
        self.assertEqual(reply["counts"], {"added": 2, "removed": 1})
        self.assertEqual((await self.send("/recover"))["changes"], reply["changes"])
        self.assertEqual(self.bridge.await_count, 2)
        self.assertIn("-user draft", self.store.diff(self.uid, draft, after)[0]["diff"])

    async def test_foreign_non_adjacent_or_unpublished_ranges_are_never_attached(self):
        initial = self.body["revision"]
        draft = self.store.edit(self.uid, initial, "save", "main.tex", content=b"draft")["revision"]
        self.store.begin_task(self.uid, draft)
        (self.store.root(self.uid) / "main.tex").write_bytes(b"agent")
        after = self.store.finish_task(self.uid, draft)["project"]["revision"]
        other = self.store.create("other")
        self.store.begin_task(other["id"], other["revision"])
        (self.store.root(other["id"]) / "main.tex").write_bytes(b"other change")
        foreign = self.store.finish_task(other["id"], other["revision"])["project"]["revision"]
        for start, end in [(initial, after), (initial, draft), (draft, draft), (None, after),
                           (other["revision"], foreign), (draft, foreign), (draft, "f" * 32)]:
            pending = {"state": "closed", "details": {"before": start, "revision": end}}
            self.assertEqual(assistant._closed_changes(self.store, self.uid, pending), {})

    async def test_availability_probe_never_creates_a_history_or_calls_orca(self):
        folder = self.store.private / self.uid
        self.assertFalse(folder.exists())
        status = (await self.client.get(self.url + "/previous?botId=writer")).json()
        self.assertEqual(status, {"available": False})
        self.assertFalse(folder.exists())
        self.bridge.assert_not_awaited()

    async def test_agent_timeout_and_agent_failure_are_terminal(self):
        for reason in ("agent_timeout", "agent_failure"):
            async def respond(op, **kw):
                self.receipt(kw)
                raise BridgeError(reason)
            self.bridge.side_effect = respond
            self.body["turnId"] = str(uuid4())
            result = await self.send()
            self.assertEqual(result["reason"], reason)
            self.assertEqual("超时" in result["error"], reason == "agent_timeout")
            self.assertIn("error", await self.send("/recover"))
        self.assertEqual(self.bridge.await_count, 2)
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"first")

    async def test_connection_loss_before_receipt_cannot_reuse_an_old_request(self):
        old = assistant._turn(self.store, self.uid, self.bot)
        old.record({"id": "side", "requestId": "old", "promptHash": "b" * 64})
        self.bridge.side_effect = BridgeError("timeout")
        first = await self.send()
        self.assertNotIn("超时", first["error"])
        self.assertIn("error", await self.send("/recover"))
        self.assertEqual(self.bridge.await_count, 1)

    async def test_project_lock_and_explicit_finish_after_uncertain_stop(self):
        for stop in (True, False):
            started, release = asyncio.Event(), asyncio.Event()
            async def respond(op, **kw):
                if op == "write":
                    self.receipt(kw)
                    raise BridgeError("transport")
                started.set()
                await release.wait()
                return ANSWER
            self.bridge.side_effect = respond
            self.body["turnId"] = str(uuid4())
            task = asyncio.create_task(self.send())
            await asyncio.wait_for(started.wait(), 4)
            if stop:
                res = await self.client.post(self.url + "/stop", json={"turnId": self.body["turnId"]})
                self.assertTrue(res.json()["stopped"])
            else:
                with self.assertRaises(HTTPException):
                    self.store.apply(self.uid, {"main.tex": b"my edit"}, self.body["revision"], "new")
            release.set()
            frame = await task
            if stop:
                self.assertIn("error", frame)
                self.assertIn("error", await self.send("/recover"))
                self.assertTrue(self.store.task_active(self.uid))
                for revision, confirm, code in [("a" * 32, True, 409), (self.body["revision"], False, 409),
                                                (self.body["revision"], True, 200)]:
                    res = await self.client.post(self.url + "/finish", json={"revision": revision, "confirm": confirm})
                    self.assertEqual(res.status_code, code)
            else:
                self.assertTrue(frame["done"])
            self.assertFalse(self.store.task_active(self.uid))
            self.assertEqual(self.store.read(self.uid, "main.tex"), b"first")

    async def test_legacy_unversioned_receipt_recovers_history_not_changes(self):
        old = assistant._turn(self.store, self.uid, self.bot, legacy=True)
        old.record({"id": "side", "requestId": "legacy", "promptHash": "c" * 64})
        self.bridge.return_value = {**ANSWER, "userInstruction": "以前的修改"}
        path = self.url + "/recover-previous"
        body = {"botId": self.bot.id}
        first = await self.client.post(path, json=body)
        self.assertEqual(first.json(), {"recovered": True, "applied": False, "patches": 1})
        self.assertEqual((await self.client.post(path, json=body)).status_code, 409)
        rows = (await self.client.get(f"/projects/{self.uid}/messages?botId=writer")).json()
        self.assertEqual(rows[0]["text"], "以前的修改")
        self.assertEqual(rows[1]["recoveredText"], ANSWER["text"])
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"first")
        self.assertEqual(self.bridge.await_count, 1)
