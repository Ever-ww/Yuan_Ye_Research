"""Exercise conversation isolation through the local API using an in-memory fake bridge."""

import asyncio
from contextlib import closing
import hashlib
import json
from pathlib import Path
import subprocess
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import assistant, compiler, projects, tex
from write.store import Store


BOT = {"name": "小编", "id": "editor", "agent": "codex", "model": "example"}
DEFAULT = {"id": "default", "title": "新对话"}


class ConversationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        self.project = self.store.create("论文", files={"main.tex": b"paper"})
        self.uid = self.project["id"]
        self.path = f"/projects/{self.uid}"
        self.body = {"mode": "draft", "revision": self.project["revision"], "botId": BOT["id"],
                     "instruction": "润色", "path": "main.tex"}
        mock = patch.object(assistant, "bridge", new_callable=AsyncMock)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)

    async def start(self, bot=BOT):
        app = FastAPI()
        app.include_router(assistant.router(self.store))
        app.include_router(compiler.router(self.store))
        app.include_router(projects.router(self.store))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.bridge.side_effect = None
        self.bridge.return_value = {"bots": [bot]}
        status = (await self.client.get("/assistant")).json()
        self.assertTrue(status["conversations"])
        self.assertTrue(status["buildFeedback"])
        self.bridge.reset_mock()

    async def create(self):
        result = await self.client.post(self.path + "/conversations", json={"botId": BOT["id"]})
        self.assertEqual(result.status_code, 200)
        self.assertRegex(result.json()["id"], r"^[0-9a-f]{32}$")
        self.assertEqual(result.json(), {"id": result.json()["id"], "title": "新对话"})
        return result.json()

    async def listing(self, bot=BOT):
        result = await self.client.get(self.path + "/conversations", params={"botId": bot["id"]})
        self.assertEqual(result.status_code, 200)
        return result.json()

    async def messages(self, conversation=None):
        params = {"botId": BOT["id"]}
        if conversation:
            params["conversationId"] = conversation
        result = await self.client.get(self.path + "/messages", params=params)
        self.assertEqual(result.status_code, 200)
        self.assertNotIn("private-", result.text)
        return [row["text"] for row in result.json()]

    async def send(self, session, instruction, conversation="default", previous=None):
        initial = []

        async def dispatch(op, **kwargs):
            initial.append(kwargs["turn"].previous)
            return {"text": "回复", "paperChat": {"id": session, "lastTurn": "b" * 64}}

        self.bridge.side_effect = dispatch
        body = {**self.body, "instruction": instruction, "conversationId": conversation}
        result = await self.client.post(self.path + "/assistant", json=body)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertTrue(json.loads(result.text)["done"])
        self.assertNotIn(session, result.text)
        self.bridge.assert_awaited_once()
        self.assertEqual(self.bridge.await_args.args, ("write",))
        self.assertEqual(initial, [previous])
        self.bridge.reset_mock()

    async def test_lazy_creation_order_titles_and_history_survive_restart(self):
        await self.start()
        self.assertEqual(await self.listing(), [DEFAULT])
        first, second = await self.create(), await self.create()
        self.assertNotEqual(first, second)
        self.assertEqual(await self.listing(), [second, first, DEFAULT])
        self.assertEqual(await self.messages(first["id"]), [])
        self.bridge.assert_not_awaited()
        with assistant._history(self.store, self.uid) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM chats").fetchone()[0], 0)

        await self.send("private-first", "  润色\n  结果  ", first["id"])
        await self.send("private-second", "x" * 40, second["id"])
        await self.send("private-old", "原聊天")
        await self.start({**BOT, "agent": "other", "model": "another"})
        await self.send("private-first", "继续", first["id"], {"id": "private-first", "lastTurn": "b" * 64})
        self.assertEqual(await self.listing(), [
            {**first, "title": "润色 结果"}, {**DEFAULT, "title": "原聊天"}, {**second, "title": "x" * 32 + "…"},
        ])
        self.assertEqual(await self.messages(first["id"]), ["  润色\n  结果  ", "回复", "继续", "回复"])
        self.assertEqual(await self.messages(second["id"]), ["x" * 40, "回复"])
        self.assertEqual(await self.messages(), ["原聊天", "回复"])

    async def test_rejects_unknown_foreign_and_caller_assigned_ids(self):
        await self.start()
        cid = (await self.create())["id"]
        another = self.store.create("论文二")
        other_path = f"/projects/{another['id']}"
        data = {"botId": BOT["id"], "conversationId": cid}
        for path, params in ((other_path, data), (self.path, {**data, "conversationId": "a" * 32})):
            self.assertEqual((await self.client.get(path + "/messages", params=params)).status_code, 404)
            self.assertEqual((await self.client.post(path + "/assistant", json={**self.body, **params})).status_code, 404)
        self.assertEqual((await self.client.post(self.path + "/conversations", json=data)).status_code, 422)
        for invalid in ("private-session", "", "A" * 32, "a" * 33, None):
            response = await self.client.post(self.path + "/assistant", json={**self.body, "conversationId": invalid})
            self.assertEqual(response.status_code, 422)
        self.bridge.assert_not_awaited()

        replacement = {**BOT, "id": "replacement"}
        await self.start(replacement)
        self.assertEqual(await self.listing(replacement), [DEFAULT])
        self.assertEqual((await self.client.get(self.path + "/conversations", params={"botId": BOT["id"]})).status_code, 409)
        self.assertEqual((await self.client.post(self.path + "/conversations", json={"botId": BOT["id"]})).status_code, 409)
        params = {**data, "botId": replacement["id"]}
        self.assertEqual((await self.client.get(self.path + "/messages", params=params)).status_code, 404)
        self.assertEqual((await self.client.post(self.path + "/assistant", json={**self.body, **params})).status_code, 404)
        self.bridge.assert_not_awaited()

    async def test_switching_and_creating_while_writing_keep_one_original_owner_and_isolated_messages(self):
        await self.start()
        await self.send("private-old", "已有历史")
        active = (await self.create())["id"]
        started, complete = asyncio.Event(), asyncio.Event()
        body = {**self.body, "turnId": str(uuid4()), "conversationId": active, "mode": "refine"}
        endpoint = self.path + "/assistant"

        async def dispatch(op, **kw):
            self.assertEqual(op, "write")
            data = kw["instruction"] + "\n\n" + kw["text"].strip()
            kw["turn"].record({"id": "private-active", "requestId": "r",
                               "promptHash": hashlib.sha256(data.encode()).hexdigest()})
            started.set()
            await complete.wait()
            return {"text": "仅原对话可见", "paperChat": {"id": "private-active", "lastTurn": "a" * 64}}

        self.bridge.side_effect = dispatch
        pending = asyncio.create_task(self.client.post(endpoint, json=body))
        await asyncio.wait_for(started.wait(), 3)
        try:
            new = (await self.create())["id"]
            self.assertEqual({c["id"] for c in await self.listing()}, {"default", active, new})
            self.assertEqual(await self.messages(), ["已有历史", "回复"])
            self.assertEqual(await self.messages(new), [])
            self.assertEqual(await self.messages(active), [])
            for suffix, change in [("/recover", {"conversationId": "default"}),
                                   ("/recover", {"conversationId": new}),
                                   ("/recover", {"mode": "draft"}),
                                   ("", {"conversationId": new, "turnId": str(uuid4())})]:
                other = await asyncio.wait_for(self.client.post(endpoint + suffix, json={**body, **change}), 2)
                self.assertEqual(set(json.loads(other.text)), {"error"})
            self.assertEqual(self.store.task_owner(self.uid), body["turnId"])
            self.assertFalse(pending.done())
        finally:
            complete.set()
            result = await asyncio.wait_for(pending, 3)
        self.assertTrue(json.loads(result.text.splitlines()[-1])["done"])
        self.assertEqual(await self.messages(), ["已有历史", "回复"])
        self.assertEqual(await self.messages(active), ["润色", "仅原对话可见"])
        self.assertEqual(await self.messages(new), [])
        wrong = await self.client.post(endpoint + "/recover", json={**body, "conversationId": new})
        self.assertEqual(set(json.loads(wrong.text)), {"error"})
        self.bridge.assert_awaited_once()
        self.bridge.reset_mock()
        await self.send("private-new", "继续新对话", new)

    async def test_legacy_schema_and_bot_identity_are_confined_to_default(self):
        folder = self.store.private / self.uid
        folder.mkdir()
        key = hashlib.sha256(assistant.Bot(**BOT).model_dump_json(exclude={"effort"}).encode()).hexdigest()
        old = {"id": "private-default", "lastTurn": "c" * 64}
        with closing(sqlite3.connect(folder / "writer.sqlite3")) as db, db:
            db.execute("CREATE TABLE exchanges (bot TEXT, question TEXT, answer TEXT, files TEXT, revision TEXT)")
            db.execute("INSERT INTO exchanges VALUES ('editor','旧提问','旧回复','[]',?)", (self.project["revision"],))
            db.execute("CREATE TABLE chats (identity TEXT PRIMARY KEY, state TEXT NOT NULL)")
            db.execute("INSERT INTO chats VALUES (?,?)", (key, json.dumps(old)))
        await self.start()
        first = (await self.create())["id"]
        self.assertEqual(await self.messages(), ["旧提问", "旧回复"])
        self.assertEqual(await self.messages(first), [])
        await self.send("private-new", "新问题", first)
        await self.send("native-project", "继续", previous=None)
        self.assertEqual((await self.listing())[0], {**DEFAULT, "title": "旧提问"})
        self.assertEqual(await self.messages(), ["旧提问", "旧回复", "继续", "回复"])
        self.assertEqual(await self.messages(first), ["新问题", "回复"])

    @unittest.skipUnless(tex.executable("pdflatex"), "needs a local pdflatex")
    async def test_real_latex_feedback_roundtrip_without_live_orca(self):
        await self.start()
        cid = (await self.create())["id"]
        phases = []

        async def dispatch(op, **kw):
            info = json.loads(kw["text"])
            cwd = Path(kw["cwd"])
            params = info["编译配置"]
            (cwd / ".yy-build").mkdir()
            for source in [r"\yyinvalidcommand{paper}", r"\emph{paper}"]:
                (cwd / "main.tex").write_text(
                    "\\documentclass{article}\n\\begin{document}\nTest " + source + ".\n\\end{document}")
                result = subprocess.run([params["程序"], *params["参数"]], cwd=cwd, timeout=30,
                                        capture_output=True, env=tex._environment(Path(params["程序"])))
                state = (await self.client.get(self.path + "/sync")).json()
                status = (await self.client.get(self.path + "/build")).json()
                phases.append((result.returncode, state, status))
            return {"text": "已自主编译并修复。", "paperChat": {"id": "one", "lastTurn": "a" * 64}}

        self.bridge.side_effect = dispatch
        body = {**self.body, "conversationId": cid, "engine": "pdflatex"}
        response = await self.client.post(self.path + "/assistant", json=body)
        frame = json.loads(response.text.splitlines()[-1])
        self.assertEqual(frame.get("files"), ["main.tex"], frame)
        self.assertEqual(len(phases), 2)
        first, second = phases
        self.assertNotEqual(first[0], 0)
        self.assertIn("Undefined control sequence", first[2]["log"])
        self.assertFalse(first[2]["ok"])
        self.assertEqual(second[0], 0)
        self.assertTrue(second[2]["ok"], second[2])
        self.assertTrue(second[2]["native"])
        self.assertNotEqual(first[1]["buildKey"], second[1]["buildKey"])
        self.assertEqual(second[2]["revision"], frame["revision"])
        self.assertEqual(len(self.store.history(self.uid)), 2)
        self.assertEqual(await self.messages(), [])
        self.assertEqual(len(await self.messages(cid)), 2)
        self.assertTrue((await self.client.get(self.path + "/pdf")).content.startswith(b"%PDF-"))
        self.assertEqual(self.bridge.await_count, 1)
        self.store.restore(self.uid, frame["revision"], frame["before"])
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"paper")

    async def test_reserved_empty_branches_isolated_and_purged_with_project(self):
        with self.store.connect(write=True) as db:
            db.execute("""CREATE TABLE writer_opening (
                project TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, session TEXT UNIQUE)""")
            db.execute("INSERT INTO writer_opening VALUES (?,?)", (self.uid, "private-old"))
        await self.start()
        first, second = await self.create(), await self.create()
        reservations = []

        async def interrupted(op, **kw):
            reservations.append(set(kw["reserved"]))
            kw["turn"].record({"id": "private-pending"})
            raise HTTPException(409, "中断")

        self.bridge.side_effect = interrupted
        for row in (first, second):
            response = await self.client.post(self.path + "/assistant", json={**self.body, "conversationId": row["id"]})
            self.assertIn("error", json.loads(response.text))
        self.assertEqual(reservations, [{"private-old"}, {"private-old", "private-pending"}])
        with assistant._history(self.store, self.uid) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM chats").fetchone()[0], 1)
        self.store.update(self.uid, {"deleted": True})
        self.assertEqual((await self.client.get(self.path + "/conversations?botId=editor")).status_code, 404)
        self.store.purge(self.uid)
        self.assertFalse((self.store.private / self.uid).exists())
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM writer_opening").fetchone()[0], 0)
