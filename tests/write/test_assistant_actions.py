"""Message actions never call a real Orca instance or touch a user's project."""

from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import assistant, assistant_history
from write.assistant_edits import Ask, prompt
from write.store import Store


BOT = {"name": "小编", "id": "editor", "agent": "codex", "model": "example"}


class MessageActionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        project = self.store.create("论文", files={"main.tex": b"original"})
        self.uid = project["id"]
        self.path = f"/projects/{self.uid}"
        self.body = {"revision": project["revision"], "botId": BOT["id"], "path": "main.tex",
                     "instruction": "提问", "mode": "draft"}
        self.answer = {"text": "回答", "files": [], "revision": project["revision"]}
        self.writer = assistant.Writer(self.store)
        app = FastAPI()
        app.include_router(assistant.router(self.store, self.writer))
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.http.aclose)
        fake = patch.object(assistant, "bridge", new_callable=AsyncMock)
        self.bridge = fake.start()
        self.addCleanup(fake.stop)
        self.bridge.return_value = {"bots": [BOT]}
        self.assertTrue((await self.http.get("/assistant")).json()["messageActions"])
        self.bridge.reset_mock()
        self.dispatched = []

        async def send(op, **kwargs):
            if op != "write":
                raise AssertionError(op)
            previous = kwargs["turn"].previous
            data = json.loads(kwargs["text"])
            self.dispatched.append((previous, data))
            session = previous["id"] if previous else f"private-{len(self.dispatched)}"
            return {"text": "答复" + data["用户需求"], "paperChat": {"id": session, "lastTurn": "b" * 64}}

        self.bridge.side_effect = send

    async def ask(self, instruction, conversation="default", **kwargs):
        body = {**self.body, "instruction": instruction, "conversationId": conversation, **kwargs}
        result = await self.http.post(self.path + "/assistant", json=body)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertNotIn("private-", result.text)
        frame = json.loads(result.text.splitlines()[-1])
        self.assertTrue(frame.get("done"), frame)
        return frame

    async def messages(self, cid="default"):
        result = await self.http.get(self.path + "/messages", params={"botId": BOT["id"], "conversationId": cid})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertNotIn("private-", result.text)
        return result.json()

    async def derive(self, action, message, cid="default"):
        data = {"botId": BOT["id"], "action": action, "messageId": message["id"], "conversationId": cid}
        result = await self.http.post(self.path + "/conversations", json=data)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(set(result.json()), {"id", "title"})
        return result.json()["id"]

    async def test_stable_message_metadata_reply_to_each_role_and_reconnect(self):
        turn_id = str(uuid4())
        first = await self.ask("第一轮", turnId=turn_id)
        original = await self.messages()
        self.assertEqual(original, [first["userMessage"], first["assistantMessage"]])
        for message in original:
            self.assertRegex(message["id"], "^[0-9a-f]{32}$")
            self.assertEqual(datetime.fromisoformat(message["createdAt"]).tzinfo, timezone.utc)
        self.assertNotEqual(original[0]["id"], original[1]["id"])
        self.assertLessEqual(original[0]["createdAt"], original[1]["createdAt"])
        replay = await self.ask("第一轮", turnId=turn_id)
        self.assertEqual(replay["assistantMessage"], original[1])
        self.assertEqual(len(self.dispatched), 1)
        for target in original:
            reply = await self.ask("继续", replyTo=target["id"])
            quote = {key: target[key] for key in ("id", "role", "text")}
            self.assertEqual(reply["userMessage"]["replyTo"], quote)
            self.assertEqual((await self.messages())[-2]["replyTo"], quote)
            context = self.dispatched[-1][1]
            self.assertEqual(context["引用消息"]["原文"], target["text"])
            self.assertNotIn(target["id"], json.dumps(context))
            self.assertEqual(list(context)[-1], "用户需求")
        reopened = Store(self.store.data)
        self.assertEqual(assistant_history.list_messages(reopened, self.uid, BOT["id"], "default"),
                         await self.messages())
        with self.assertRaises(HTTPException):
            assistant_history.find_exchange(reopened, self.uid, BOT["id"], "another", turn_id)

    async def test_branch_and_rewind_keep_immutable_history_without_replaying_later_turns(self):
        first = await self.ask("一")
        await self.ask("二", replyTo=first["assistantMessage"]["id"])
        await self.ask("三")
        source = await self.messages()
        snapshot = self.store.snapshot(self.uid)
        branch = await self.derive("branch", source[3])
        rewind = await self.derive("rewind", source[2])
        empty = await self.derive("rewind", source[0])
        self.assertEqual(len(self.dispatched), 3)
        self.assertEqual(await self.messages(empty), [])
        inherited = await self.messages(branch)
        self.assertEqual([row["text"] for row in inherited], [row["text"] for row in source[:4]])
        self.assertEqual([row["createdAt"] for row in inherited], [row["createdAt"] for row in source[:4]])
        self.assertTrue({m["id"] for m in source}.isdisjoint({m["id"] for m in inherited}))
        self.assertEqual(inherited[2]["replyTo"]["id"], inherited[1]["id"])
        self.assertEqual([m["text"] for m in await self.messages(rewind)], ["一", "答复一"])
        nested = await self.derive("branch", inherited[1], branch)
        await self.ask("分支首轮", branch, replyTo=inherited[2]["id"])
        previous, context = self.dispatched[-1]
        self.assertIsNone(previous)
        self.assertEqual(context["分支对话历史"], [{"用户": "一", "小编": "答复一"}, {"用户": "二", "小编": "答复二"}])
        self.assertEqual(context["引用消息"]["原文"], "二")
        await self.ask("分支继续", branch)
        previous, context = self.dispatched[-1]
        self.assertEqual(previous["id"], "private-4")
        self.assertNotIn("分支对话历史", context)
        for cid in (rewind, nested):
            await self.ask("新要求", cid)
            previous, context = self.dispatched[-1]
            self.assertIsNone(previous)
            self.assertEqual(context["分支对话历史"], [{"用户": "一", "小编": "答复一"}])
        self.assertEqual(await self.messages(), source)
        self.assertEqual(self.store.snapshot(self.uid), snapshot)

    async def test_invalid_actions_and_foreign_or_forged_quotes_are_rejected_before_dispatch(self):
        first = await self.ask("原消息")
        message_id = first["assistantMessage"]["id"]
        branch = await self.derive("branch", first["assistantMessage"])
        other = self.store.create("另一项目")
        action = {"botId": BOT["id"], "conversationId": "default", "messageId": message_id, "action": "branch"}
        self.bridge.reset_mock()
        for changes, code in (({"action": "rewind"}, 422), ({"action": "erase"}, 422),
                              ({"messageId": first["userMessage"]["id"]}, 422), ({"conversationId": branch}, 404),
                              ({"botId": "other"}, 409), ({"text": "伪造上下文"}, 422)):
            result = await self.http.post(self.path + "/conversations", json={**action, **changes})
            self.assertEqual(result.status_code, code, result.text)
        for changes, code in (({"replyTo": {"id": message_id, "text": "伪造"}}, 422),
                              ({"replyTo": message_id, "conversationId": branch}, 404), ({"replyTo": "0" * 32}, 404)):
            result = await self.http.post(self.path + "/assistant", json={**self.body, **changes})
            self.assertEqual(result.status_code, code, result.text)
        foreign = f"/projects/{other['id']}"
        self.assertEqual((await self.http.post(foreign + "/conversations", json=action)).status_code, 404)
        body = {**self.body, "revision": other["revision"], "replyTo": message_id}
        self.assertEqual((await self.http.post(foreign + "/assistant", json=body)).status_code, 404)
        self.writer.running[self.uid] = object()
        try:
            self.assertEqual((await self.http.post(self.path + "/conversations", json=action)).status_code, 409)
        finally:
            self.writer.running.pop(self.uid)
        self.bridge.assert_not_awaited()

    async def test_upgrade_and_recovered_reply_never_fabricate_times_or_send_raw_changes(self):
        folder = self.store.private / self.uid
        folder.mkdir()
        with closing(sqlite3.connect(folder / "writer.sqlite3")) as db, db:
            db.execute("CREATE TABLE exchanges (bot TEXT, question TEXT, answer TEXT, files TEXT, revision TEXT)")
            db.execute("INSERT INTO exchanges VALUES ('editor','旧提问','旧回答','[]',?)", (self.body["revision"],))
        original = await self.messages()
        self.assertTrue(all(item["createdAt"] is None for item in original))
        self.assertEqual(await self.messages(), original)
        raw = "原始补丁\n<<<YY_EDIT main.tex>>>\nunapplied-patch"
        body = Ask(**self.body)
        stored = assistant_history.record_exchange(self.store, self.uid, body, "超时请求", self.answer,
                                                   turn_id="recovered:test", recovered_text=raw)
        result = assistant_history.find_exchange(self.store, self.uid, BOT["id"], "default", "recovered:test")
        self.assertEqual(result["recoveredText"], raw)
        self.assertEqual(result["assistantMessage"], stored["assistantMessage"])
        messages = await self.messages()
        self.assertEqual(messages[-1]["recoveredText"], raw)
        self.assertTrue(all(row["createdAt"] is None for row in messages))
        branch = await self.derive("branch", messages[-1])
        inherited = await self.messages(branch)
        request = Ask(**self.body, conversationId=branch, replyTo=inherited[-1]["id"])
        data = prompt(self.store, self.uid, request)
        self.assertNotIn("unapplied-patch", data)
        self.assertIn(self.answer["text"], data)
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"original")
        self.bridge.assert_not_awaited()

    async def test_history_and_reply_context_are_bounded_and_take_most_recent_turns(self):
        for i in range(15):
            question = f"问题{i} " + "q" * 6000
            answer = {**self.answer, "text": f"答案{i} " + "a" * 8000}
            assistant_history.record_exchange(self.store, self.uid, Ask(**self.body), question, answer)
        messages = await self.messages()
        branch = await self.derive("branch", messages[-1])
        target = (await self.messages(branch))[-1]
        request = Ask(**self.body, conversationId=branch, replyTo=target["id"])
        data = json.loads(prompt(self.store, self.uid, request))
        history = data["分支对话历史"]
        self.assertTrue(history[-1]["用户"].startswith("问题14 "))
        self.assertLessEqual(sum(len(item["用户"]) + len(item["小编"]) for item in history), 16000)
        self.assertLessEqual(len(data["引用消息"]["原文"]), 4096)
        self.assertEqual(len(target["text"]), len(answer["text"]))
