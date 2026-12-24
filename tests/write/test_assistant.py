"""No Orca process, network, user project or real pairing is used."""

import asyncio
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from yy import orca_bridge
from write import assistant, assistant_transport
from write.assistant_edits import Ask, RULES, prompt
from write.assistant_transport import Live
from write.store import Store

BOT = {"name": "小编", "id": "editor", "agent": "codex", "model": "example"}
BEFORE = b"\\section{Method}\r\nOnly this sentence is quoted.\r\nNo change here.\r\n"
REPLY = "已更新一处。"


def approval():
    return {"id": str(uuid4()), "kind": "approval", "title": "允许执行编译？",
            "toolName": "latex", "detail": "pdflatex main.tex", "personOnly": True, "declineFeedback": True,
            "options": [{"id": "o1", "label": "同意一次", "intent": "allow_once"},
                        {"id": "o2", "label": "拒绝一次", "intent": "reject_once"}]}


class Fixture:
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        isolated = patch.dict(os.environ, {"YY_SHARED_SKILLS_DATA": "", "YY_NOTE_DATA": ""})
        isolated.start()
        self.addCleanup(isolated.stop)
        self.store = Store(Path(tmp.name))
        self.project = self.store.create("论文", files={"main.tex": BEFORE, "other.tex": b"Elsewhere."})
        self.uid = self.project["id"]
        self.body = {"turnId": str(uuid4()), "mode": "draft", "revision": self.project["revision"], "botId": BOT["id"],
                     "instruction": "润色并配图", "path": "main.tex"}
        self.quote = {"text": "this sentence", "path": "main.tex", "start": 2, "end": 2}


class NativePromptTest(Fixture, unittest.TestCase):
    def test_note_reader_tracks_the_active_project_and_rejects_missing_vault(self):
        self.assertNotIn("笔记只读技能", json.loads(prompt(self.store, self.uid, Ask(**self.body))))
        lookup = Ask(**{**self.body, "instruction": "/yy-note-read 参考项目思路"})
        self.assertIsNone(lookup.command_text())
        with self.assertRaises(HTTPException) as caught:
            prompt(self.store, self.uid, lookup)
        self.assertEqual(caught.exception.status_code, 409)
        other = self.store.create("另一篇", files={"main.tex": BEFORE})
        with tempfile.TemporaryDirectory() as vault, patch.dict(os.environ, YY_NOTE_DATA=vault):
            for project in (self.project, other):
                request = Ask(**{**self.body, "revision": project["revision"]})
                fields = json.loads(prompt(self.store, project["id"], request))
                self.assertEqual(fields["笔记只读技能"]["write_project_id"], project["id"])
                self.assertEqual(fields["笔记只读技能"]["vault"], vault)
                self.assertNotIn("本轮指定技能", fields)

    def test_prompt_and_skill_scope(self):
        root = self.store.root(self.uid)
        folder = root / ".agents" / "skills"
        for name in ["chosen", "ignore"]:
            (folder / name).mkdir(parents=True)
            (folder / name / "SKILL.md").write_text(name + " text")
        body = Ask(**self.body, reference=self.quote, skills=["chosen"])
        fields = json.loads(prompt(self.store, self.uid, body))
        self.assertEqual(fields["项目目录"], str(root))
        self.assertEqual(fields["当前文件"], "main.tex")
        self.assertEqual(fields["选用技能"], {"chosen": ".agents/skills/chosen/SKILL.md"})
        self.assertEqual(list(fields)[-2:], ["引用", "用户需求"])
        self.assertEqual(fields["引用"], {"文件名": "main.tex", "起始行": 2, "结束行": 2, "原文": "this sentence"})
        self.assertNotIn("TikZ", RULES)
        self.assertNotIn("PGFPlots", RULES)
        self.assertIn("不调用生图模型", RULES)
        self.assertNotIn("引用", json.loads(prompt(self.store, self.uid, Ask(**self.body))))
        with self.assertRaises(HTTPException):
            prompt(self.store, self.uid, Ask(**self.body, skills=["uninstalled"]))

    def test_academic_skill_size_limit_applies_to_all_selected_instructions(self):
        root = self.store.root(self.uid) / ".agents" / "skills"
        for name, length in [("academic-pipeline", 62), ("academic-paper", 74)]:
            (root / name).mkdir(parents=True)
            (root / name / "SKILL.md").write_text("x" * (length * 1024))
        body = Ask(**self.body, skills=["academic-pipeline"])
        fields = json.loads(prompt(self.store, self.uid, body))
        self.assertEqual(fields["选用技能"]["academic-pipeline"], ".agents/skills/academic-pipeline/SKILL.md")
        with self.assertRaises(HTTPException) as err:
            prompt(self.store, self.uid, Ask(**self.body, skills=["academic-pipeline", "academic-paper"]))
        self.assertEqual(err.exception.status_code, 413)

    def test_native_prompt_only_includes_explicit_source_context(self):
        fields = json.loads(prompt(self.store, self.uid, Ask(**self.body)))
        self.assertNotIn("源码上下文", fields)
        self.assertNotIn("YY_EDIT", RULES)
        self.assertIn("原生工具", RULES)
        self.assertIn("编译", RULES)
        self.assertIn("审批", RULES)

    def test_pdf_line_location_and_stale_selection(self):
        self.body.update(mode="refine")
        selection = {"page": 7, "text": "Only this sentence is quoted."}
        unknown = Ask(**self.body, reference=selection)
        details = json.loads(prompt(self.store, self.uid, unknown))
        self.assertEqual(details["引用"]["PDF页码"], 7)
        self.assertIn("定位", details["修改范围"])
        selection.update(path="main.tex", line=2, endLine=2)
        with self.assertRaises(HTTPException):
            prompt(self.store, self.uid, Ask(**self.body, reference={**selection, "revision": "stale"}))
        body = Ask(**self.body, reference=selection)
        self.assertEqual(json.loads(prompt(self.store, self.uid, body))["引用"]["起始行"], 2)

    def test_concurrent_user_changes_win(self):
        self.store.apply(self.uid, {"main.tex": b"user"}, self.project["revision"], "user")
        with self.assertRaises(HTTPException):
            prompt(self.store, self.uid, Ask(**self.body))
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"user")

    def test_utf16_columns_pin_the_second_identical_phrase(self):
        source = "🧪 sample sample"
        project = self.store.apply(self.uid, {"main.tex": source.encode()}, self.project["revision"], "edit")
        self.body.update(mode="refine",revision=project["revision"],
                         reference={"text": "sample", "start": 1, "end": 1, "column": 11})
        body = Ask(**self.body)
        prompt(self.store, self.uid, body)
        self.assertEqual(json.loads(prompt(self.store, self.uid, body))["引用"]["列"], 11)
        with self.assertRaises(HTTPException):
            prompt(self.store, self.uid, body.model_copy(update={"reference":body.reference.model_copy(update={"column": 9})}))


class AssistantTest(Fixture, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        fake = patch("write.assistant.bridge", new_callable=AsyncMock)
        self.bridge = fake.start()
        self.addCleanup(fake.stop)
        app = FastAPI()
        self.writer = assistant.Writer(self.store)
        app.include_router(assistant.router(self.store, self.writer))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.bridge.return_value = {"bots": [{**BOT, "id": "other", "name": "Other"}, BOT]}
        status = await self.client.get("/assistant")
        self.assertEqual(status.json()["bots"], [BOT])
        self.assertFalse(status.json()["connected"])
        self.assertNotIn("turnRecovery", status.json())
        self.assertNotIn("previousReply", status.json())
        self.bridge.assert_awaited_once_with("list")

    async def ask(self, body=None, uid=None):
        response = await self.client.post(f"/projects/{uid or self.uid}/assistant", json=body or {**self.body, "turnId": str(uuid4())})
        self.assertEqual(response.status_code, 200, response.text)
        return [json.loads(line) for line in response.text.splitlines()]

    async def open_pipe(self, *, live=False, valid=True):
        """Exercise the real HTTP routes, write payload and NDJSON reader with in-memory pipes."""
        self.commands = asyncio.Queue()
        self.child = Mock(wait=AsyncMock(), stdout=asyncio.StreamReader())
        self.child.stdin.write.side_effect = self.commands.put_nowait
        self.child.stdin.drain = AsyncMock()

        async def launch(args, *, verify=False, **kw):
            if verify:
                return 0, json.dumps({"launcher": r"C:\fake\orca.exe", "node": r"C:\fake\node.exe"}), ""
            if json.loads(kw["data"])["op"] == "recover":
                return 0, json.dumps({"error": "agent_failure"}), ""
            result, _ = await orca_bridge._stream_bridge(self.child, kw["data"], kw["emit"], kw["turn"])
            return 0, result.decode(), ""

        for fake in (patch.object(orca_bridge, "_run", side_effect=launch),
                     patch.dict(os.environ, {"SystemRoot": r"C:\Windows", "YY_WRITE_ORCA_DISABLED": "0"}),
                     patch.object(sys, "platform", "win32")):
            fake.start()
            self.addCleanup(fake.stop)
        self.bridge.side_effect = assistant_transport.bridge
        self.endpoint = f"/projects/{self.uid}/assistant"
        self.turn_id = str(uuid4())
        if live:
            self.writer.live.device = {"pairedDeviceId": "private-device"}
        body = {**self.body, "turnId": self.turn_id}
        self.running = asyncio.create_task(self.ask(body))
        payload = json.loads(await asyncio.wait_for(self.commands.get(), 5))
        self.assertEqual(payload["op"], "write")
        self.assertTrue(payload["steerable"])
        self.assertTrue(payload["prompts"])
        self.assertNotIn(self.turn_id, json.dumps(payload))
        prompt = payload.get("commandText") or payload["instruction"] + "\n\n" + payload["text"].strip()
        prompt += "\n[image]" * len(payload.get("images", []))
        digest = hashlib.sha256(prompt.encode()).hexdigest() if valid else "a" * 64
        self.frame(checkpoint={"id": "private-chat", "requestId": "request", "promptHash": digest})
        return payload

    def frame(self, **data):
        self.child.stdout.feed_data((json.dumps(data) + "\n").encode())

    async def finish_pipe(self):
        self.frame(text=REPLY, paperChat={"id": "private-chat", "lastTurn": "b" * 64})
        self.child.stdout.feed_eof()
        result = await asyncio.wait_for(self.running, 5)
        self.child.stdin.close.assert_called_once()
        self.assertTrue(self.commands.empty())
        return result

    async def steer(self, text, **fields):
        body = {"turnId": self.turn_id, "instruction": text, **fields}
        return await asyncio.wait_for(self.client.post(self.endpoint + "/steer", json=body), 5)

    async def wait_card(self, card):
        async def observed():
            while self.writer.running[self.uid].delivery.prompt != card:
                await asyncio.sleep(.001)
        await asyncio.wait_for(observed(), 2)

    async def rejoin_state(self):
        stream = self.writer.frames(self.uid, Ask(**{**self.body, "turnId": self.turn_id}),
                                    self.writer.bots[BOT["id"]], resume=True)
        try:
            return json.loads(await asyncio.wait_for(anext(stream), 1))
        finally:
            await stream.aclose()

    async def respond(self, card, **fields):
        body = {"turnId": self.turn_id, "promptId": card["id"], **fields}
        return await asyncio.wait_for(self.client.post(self.endpoint + "/respond", json=body), 5)

    async def test_image_send_is_bound_to_the_receipt_and_omitted_from_text_and_history(self):
        image = {"name": "figure.png", "mimeType": "image/png",
                 "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="}
        url = f"/projects/{self.uid}/assistant"
        for invalid in [[{**image, "name": "../fig.png"}], [{**image, "mimeType": "image/gif"}],
                        [image] * 5, [{**image, "data": "not an image"}], [{**image, "path": "other"}]]:
            response = await self.client.post(url, json={**self.body, "images": invalid})
            self.assertEqual(response.status_code, 422)
        self.body.update(images=[image], reference=self.quote)
        payload = await self.open_pipe()
        self.assertEqual(payload["images"], [image])
        self.assertIn("引用", json.loads(payload["text"]))
        self.assertNotIn(image["data"], payload["text"])
        frames = await self.finish_pipe()
        self.assertEqual(frames[-1]["text"], REPLY)
        self.assertNotIn(image["data"], json.dumps(frames))
        history = await self.client.get(f"/projects/{self.uid}/messages?botId=editor")
        self.assertNotIn(image["data"], history.text)

    async def test_native_commands_keep_first_character_and_use_only_the_stored_chat(self):
        url = f"/projects/{self.uid}/assistant/commands"
        selection = {"botId": BOT["id"], "agent": "codex"}
        for invalid in [{"sessionId": "other"}, {"command": "shell"}, {"cwd": "outside"}]:
            self.assertEqual((await self.client.post(url, json={**selection, **invalid})).status_code, 422)
        self.assertEqual((await self.client.post(url, json=selection)).json(), {"commands": []})
        self.body.update(instruction="/review current changes")
        payload = await self.open_pipe()
        self.assertEqual(payload["commandText"], self.body["instruction"])
        self.assertEqual((await self.finish_pipe())[-1]["text"], REPLY)
        async def command(op, **fields):
            self.assertEqual(op, "commands")
            self.assertEqual(fields["turn"].previous, {"id": "private-chat", "lastTurn": "b" * 64})
            self.assertEqual(fields["cwd"], str(self.store.root(self.uid)))
            return {"commands": [{"name": "review", "description": "Review"}]}
        self.bridge.side_effect = command
        self.assertEqual((await self.client.post(url, json=selection)).json()["commands"][0]["name"], "review")

    async def test_project_skill_preserves_editor_context(self):
        folder = self.store.root(self.uid) / ".agents" / "skills" / "paper-edit"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text("Example")
        self.body.update(instruction="/paper-edit revise", skills=["paper-edit"], reference=self.quote)
        payload = await self.open_pipe()
        self.assertNotIn("commandText", payload)
        fields = json.loads(payload["text"])
        self.assertEqual(fields["本轮指定技能"], ".agents/skills/paper-edit/SKILL.md")
        self.assertEqual(fields["引用"]["原文"], self.quote["text"])
        self.assertEqual((await self.finish_pipe())[-1]["text"], REPLY)

    async def test_note_reader_slash_uses_regular_scoped_prompt_and_keeps_the_quote(self):
        with tempfile.TemporaryDirectory() as vault, patch.dict(os.environ, YY_NOTE_DATA=vault):
            private = "private-write-note-body"
            (Path(vault) / "paper.md").write_text(private, encoding="utf-8")
            skill = Path(__file__).resolve().parents[2] / "backend/src/yy/skills/yy-note-read/SKILL.md"
            self.body.update(instruction="/yy-note-read 查找这篇的实验记录", reference=self.quote)
            for field in ("noteReader", "vault", "write_project_id"):
                forged = await self.client.post(f"/projects/{self.uid}/assistant",
                                                json={**self.body, field: "outside"})
                self.assertEqual(forged.status_code, 422)
            self.bridge.assert_awaited_once_with("list")
            payload = await self.open_pipe()
            frames = await self.finish_pipe()
            self.assertNotIn("commandText", payload)
            fields = json.loads(payload["text"])
            self.assertEqual(fields["笔记只读技能"], {
                "name": "yy-note-read", "file": str(skill), "vault": vault, "write_project_id": self.uid,
            })
            self.assertEqual(fields["本轮指定技能"], str(skill))
            self.assertEqual(fields["选用技能"], {})
            self.assertEqual(fields["引用"]["原文"], self.quote["text"])
            self.assertEqual(fields["用户需求"], self.body["instruction"])
            self.assertNotIn(private, str(payload))
            self.assertEqual(frames[-1]["text"], REPLY)
            history = await self.client.get(f"/projects/{self.uid}/messages?botId=editor")
            self.assertEqual(history.status_code, 200)
            self.assertNotIn(Path(vault).name, history.text)
            self.assertNotIn(private, history.text)

    async def test_plain_approval_replays_only_until_resolved_and_requires_current_project_and_receipt(self):
        other = self.store.create("另一个论文")
        await self.open_pipe()
        card = approval()
        # A harness without Steer can still ask a question or request approval.
        self.frame(control={"ready": False})
        self.frame(control={"blockedOn": "permission", "prompt": card})
        await self.wait_card(card)
        self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": "permission", "prompt": card})
        url = f"/projects/{other['id']}/assistant/respond"
        body = {"turnId": self.turn_id, "promptId": card["id"], "optionId": "o1"}
        self.assertEqual((await self.client.post(url, json=body)).status_code, 409)
        for field in ["turnId", "promptId"]:
            self.assertEqual((await self.respond(card, **{**body, field: str(uuid4())})).status_code, 409)
        for fields in [{"optionId": "o3"}, {"optionId": "o1", "feedback": "x"},
                       {"optionId": "o2", "feedback": " "}, {"optionId": "o2", "feedback": "🌳" * 8193},
                       {"optionId": "o2", "feedback": None}, {"optionId": "o1", "sessionId": "private-chat"},
                       {"answers": [{"questionId": "q1", "optionIds": ["o1"]}]}]:
            self.assertEqual((await self.respond(card, **fields)).status_code, 422)
        self.assertTrue(self.commands.empty())
        task = asyncio.create_task(self.respond(card, optionId="o2", feedback="请改用其他方式"))
        wire = json.loads(await asyncio.wait_for(self.commands.get(), 2))
        self.assertEqual(wire, {"id": 1, "promptId": card["id"], "optionId": "o2", "feedback": "请改用其他方式"})
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)
        self.assertEqual((await self.steer("切换")).status_code, 409)
        self.frame(control={"id": 1, "status": "accepted"})
        self.assertEqual((await task).json(), {"accepted": True})
        self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": ""})
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)
        frames = await self.finish_pipe()
        self.assertEqual(frames[-1]["text"], REPLY)
        self.assertNotIn("请改用其他方式", json.dumps(frames, ensure_ascii=False))
        self.assertNotIn("private-chat", json.dumps(frames))
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json()
        self.assertEqual([item["text"] for item in messages], [self.body["instruction"], REPLY])
        self.assertNotIn(card["id"], json.dumps(messages))
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)

    async def test_live_questions_validate_current_choices_and_ack_does_not_clear_a_new_prompt(self):
        await self.open_pipe(live=True)
        self.frame(control={"ready": True})
        card = {"id": str(uuid4()), "kind": "question", "questions": [
            {"id": "q1", "question": "选择章节", "multiSelect": True, "options": [
                {"id": "o1", "label": "方法"}, {"id": "o2", "label": "实验"}]},
            {"id": "q2", "question": "引用格式", "multiSelect": False, "freeText": True,
             "options": [{"id": "o1", "label": "默认"}]},
            {"id": "q3", "question": "其他", "multiSelect": False, "freeText": True, "skippable": True,
             "options": []}]}
        self.frame(control={"blockedOn": "question", "prompt": card})
        await self.wait_card(card)
        answers = [{"questionId": "q1", "optionIds": ["o2", "o1"]},
                   {"questionId": "q2", "optionIds": [], "other": "按期刊要求"},
                   {"questionId": "q3", "optionIds": []}]
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 422)
        self.assertEqual((await self.respond(card, answers=answers[:-1])).status_code, 422)
        for index, update in [(0, {"questionId": "q2"}), (0, {"optionIds": []}), (0, {"other": "extra"}),
                              (0, {"optionIds": ["o2", "o2"]}), (1, {"optionIds": ["o1"]}),
                              (1, {"other": " "}), (1, {"other": "x\x00"}), (2, {"optionIds": ["o1"]}),
                              (1, {"attachments": []})]:
            invalid = [dict(a) for a in answers]
            invalid[index].update(update)
            self.assertEqual((await self.respond(card, answers=invalid)).status_code, 422)
        large = [answers[0], dict(answers[1], other="文" * 20000), answers[2]]
        self.assertEqual((await self.respond(card, answers=large)).status_code, 413)
        self.assertTrue(self.commands.empty())
        task = asyncio.create_task(self.respond(card, answers=answers))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2)),
                         {"id": 1, "promptId": card["id"], "answers": answers})
        newer = approval()
        self.frame(control={"blockedOn": "permission", "prompt": newer})
        self.frame(control={"id": 1, "status": "accepted"})
        self.frame(control={"blockedOn": "question", "prompt": card})
        self.assertEqual((await task).json(), {"accepted": True})
        self.assertEqual((await self.rejoin_state())["prompt"], newer)
        self.assertEqual((await self.respond(card, answers=answers)).status_code, 409)
        self.frame(control={"blockedOn": ""})
        await self.wait_card(None)
        self.assertEqual((await self.respond(newer, optionId="o1")).status_code, 409)
        steer = asyncio.create_task(self.steer("继续"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2)), {"id": 2, "instruction": "继续"})
        self.frame(control={"id": 2, "status": "accepted"})
        self.assertEqual((await steer).status_code, 200)
        frames = await self.finish_pipe()
        self.assertNotIn("按期刊要求", json.dumps(frames, ensure_ascii=False))
        self.assertTrue(frames[-1]["done"])

    async def test_refused_can_be_corrected_but_unknown_timeout_never_retries_or_loses_the_reply(self):
        await self.open_pipe()
        card = approval()
        self.frame(control={"blockedOn": "permission", "prompt": card})
        await self.wait_card(card)
        task = asyncio.create_task(self.respond(card, optionId="o1"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2))["id"], 1)
        self.frame(control={"id": 1, "status": "refused"})
        self.assertEqual((await task).status_code, 422)
        self.assertEqual((await self.rejoin_state())["prompt"], card)
        with patch.object(assistant_transport, "_RESPONSE_TIMEOUT", .01):
            self.assertEqual((await self.respond(card, optionId="o2")).status_code, 503)
        self.assertEqual(json.loads(await self.commands.get())["id"], 2)
        self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": "permission"})
        self.frame(control={"id": 2, "status": "accepted"})
        self.frame(control={"blockedOn": "permission", "prompt": card})
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)
        frames = await self.finish_pipe()
        self.assertTrue(frames[-1]["done"])
        self.assertEqual(sum("prompt" in frame for frame in frames), 1)

    async def test_unverified_or_private_prompt_does_not_expose_or_authorize_a_decision(self):
        await self.open_pipe()
        card = approval()
        for invalid in [dict(card, sessionId="private-session"), dict(card, title="bad\x00"),
                        dict(card, detail="unsafe\u202epath"),
                        dict(card, options=[]), dict(card, detail="a" * 50000),
                        dict(card, options=[card["options"][0]] * 2)]:
            self.frame(control={"blockedOn": "permission", "prompt": invalid})
        self.frame(control={"blockedOn": "question", "prompt": card})
        self.frame(control={"ready": True})
        await asyncio.wait_for(self.writer.running[self.uid].ready.wait(), 2)
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)
        self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": "question"})
        frames = await self.finish_pipe()
        self.assertFalse(any("prompt" in frame for frame in frames))
        self.assertNotIn("private-session", json.dumps(frames))

    async def test_prompt_waits_for_steer_and_accepts_no_stale_reply_after_native_resolution(self):
        await self.open_pipe()
        self.frame(control={"ready": True})
        steer = asyncio.create_task(self.steer("请继续"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2))["id"], 1)
        card = approval()
        self.frame(control={"blockedOn": "permission", "prompt": card})
        await self.wait_card(card)
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 423)
        self.frame(control={"id": 1, "status": "refused"})
        self.assertEqual((await steer).status_code, 409)
        task = asyncio.create_task(self.respond(card, optionId="o1"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2))["id"], 2)
        self.frame(control={"blockedOn": ""})
        self.frame(control={"id": 2, "status": "inactive"})
        self.assertEqual((await task).status_code, 409)
        self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": ""})
        self.assertEqual((await self.respond(card, optionId="o2")).status_code, 409)
        self.assertTrue((await self.finish_pipe())[-1]["done"])

    async def test_stop_during_approval_resolves_http_without_any_fallback_command(self):
        await self.open_pipe()
        card = approval()
        self.frame(control={"blockedOn": "permission", "prompt": card})
        await self.wait_card(card)
        task = asyncio.create_task(self.respond(card, optionId="o1"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2))["id"], 1)
        await self.client.post(self.endpoint + "/stop", json={"turnId": self.turn_id})
        self.assertEqual((await task).status_code, 503)
        self.assertEqual(await self.commands.get(), b"stop\n")
        self.assertEqual((await self.respond(card, optionId="o1")).status_code, 409)
        self.frame(control={"id": 1, "status": "accepted"})
        self.assertIn("error", (await self.finish_pipe())[-1])

    async def test_steer_requires_project_turn_and_only_accepts_text(self):
        endpoint = f"/projects/{self.uid}/assistant"
        for bad in ("private-chat", "0" * 36, 42):
            response = await self.client.post(endpoint, json={**self.body, "turnId": bad})
            self.assertEqual(response.status_code, 422)
        other = self.store.create("另一个项目")
        await self.open_pipe()
        self.frame(control={"ready": True})
        for body in ({"instruction": "无 ID"}, {"turnId": self.turn_id}, {"turnId": "private-chat", "instruction": "x"}):
            self.assertEqual((await self.client.post(endpoint + "/steer", json=body)).status_code, 422)
        for bad in ("", " \n", "x" * 12001, 42):
            self.assertEqual((await self.steer(bad)).status_code, 422)
        self.assertEqual((await self.steer("非法指定会话", sessionId="private-chat")).status_code, 422)
        another = f"/projects/{other['id']}/assistant"
        for path, token in ((another, self.turn_id), (endpoint, str(uuid4()))):
            response = await self.client.post(path + "/steer", json={"turnId": token, "instruction": "外来消息"})
            self.assertEqual(response.status_code, 409)
            stop = await self.client.post(path + "/stop", json={"turnId": token})
            self.assertEqual(stop.json(), {"stopped": False})
        self.assertEqual((await self.client.post(endpoint + "/stop")).status_code, 422)
        self.assertTrue((await self.finish_pipe())[-1]["done"])
        self.assertEqual((await self.steer("过期消息")).status_code, 409)
        stop = await self.client.post(endpoint + "/stop", json={"turnId": self.turn_id})
        self.assertEqual(stop.json(), {"stopped": False})

    async def test_only_acknowledged_steers_appear_in_one_exchange(self):
        await self.open_pipe(live=True)
        # A user can press Steer before the launcher has proved this turn supports it.
        first = asyncio.create_task(self.steer("  先校对\n再润色  "))
        self.frame(control={"ready": True})
        self.frame(delta="正在处理")
        command = json.loads(await asyncio.wait_for(self.commands.get(), 5))
        self.assertEqual(command, {"id": 1, "instruction": "先校对\n再润色"})
        self.assertEqual((await self.steer("并发重复提交")).status_code, 409)
        self.frame(control={"id": 1, "status": "accepted"})
        self.assertEqual((await first).json(), {"accepted": True})
        rejected = asyncio.create_task(self.steer("拒绝的要求"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 5))["id"], 2)
        self.frame(control={"id": 2, "status": "refused"})
        self.assertEqual((await rejected).status_code, 409)
        last = asyncio.create_task(self.steer("保留引用"))
        command = json.loads(await asyncio.wait_for(self.commands.get(), 5))
        self.assertEqual(command, {"id": 3, "instruction": "保留引用"})
        # Ack and terminal result can be buffered together, before the HTTP task resumes.
        self.frame(control={"id": 3, "status": "accepted"})
        (self.store.root(self.uid) / "main.tex").write_bytes(BEFORE.replace(b"sentence", b"example"))
        frames = await self.finish_pipe()
        self.assertEqual((await last).json(), {"accepted": True})
        self.assertTrue(frames[-1]["done"])
        self.assertEqual(frames[:-1], [{"delta": "正在处理"}])
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE.replace(b"sentence", b"example"))
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json()
        self.assertEqual([m["role"] for m in messages], ["user", "assistant"])
        self.assertEqual(messages[0]["text"], "润色并配图\n\n补充要求：先校对\n再润色\n\n补充要求：保留引用")
        self.assertNotIn("private-chat", json.dumps([frames, messages]))

    async def test_live_only_forwards_public_current_turn_fields_and_no_private_reasoning(self):
        await self.open_pipe(live=True)
        tool = {"id": "run-1", "name": "latex", "state": "running", "input": "pdflatex main.tex"}
        self.frame(tool={**tool, "private": "do not forward"})
        self.frame(tool={**tool, "state": "malformed"})
        self.frame(tool={**tool, "id": "../bogus"})
        self.frame(delta="<think>hidden</think>progress")
        self.frame(tool={"id": tool["id"], "name": "latex", "state": "done", "output": "ok"})
        frames = await self.finish_pipe()
        self.assertEqual(frames[:-1], [{"tool": tool}, {"delta": "progress"},
                                       {"tool": {**tool, "state": "done", "output": "ok"}}])
        self.assertEqual(frames[-1]["text"], REPLY)
        self.assertNotIn("private-device", json.dumps(frames))
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json()
        self.assertNotIn("pdflatex main.tex", json.dumps(messages))

    async def test_mismatched_receipt_prevents_live_preview(self):
        await self.open_pipe(live=True, valid=False)
        self.frame(control={"blockedOn": "permission", "prompt": approval()})
        self.frame(tool={"id": "old", "name": "read", "state": "done"})
        self.frame(delta="stale preview")
        frames = await self.finish_pipe()
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["text"], REPLY)

    async def test_plain_pipe_ignores_tools_and_uses_only_terminal_answer(self):
        await self.open_pipe()
        self.frame(tool={"id": "old", "name": "read", "state": "done"})
        self.frame(delta="commentary")
        self.frame(delta="</thinking>")
        frames = await self.finish_pipe()
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["text"], REPLY)

    async def test_refine_never_subscribes_or_replays_previews_but_keeps_prompts_and_history(self):
        self.body["mode"] = "refine"
        payload = await self.open_pipe(live=True)
        self.assertIsNone(payload["live"])
        self.assertNotIn("private-device", json.dumps(payload))
        device = self.writer.live.device
        self.frame(delta="不展示的片段")
        self.frame(tool={"id": "current", "name": "latex", "state": "running"})
        card = approval()
        question = {"id": str(uuid4()), "kind": "question", "questions": [
            {"id": "q1", "question": "标题？", "multiSelect": False, "options": [], "freeText": True}]}
        for i, (reason, prompt, fields) in enumerate([
            ("permission", card, {"optionId": "o2"}),
            ("question", question, {"answers": [{"questionId": "q1", "optionIds": [], "other": "摘要"}]}),
        ], 1):
            self.frame(control={"blockedOn": reason, "prompt": prompt})
            await self.wait_card(prompt)
            self.assertEqual(await self.rejoin_state(), {"delta": "", "blockedOn": reason, "prompt": prompt})
            task = asyncio.create_task(self.respond(prompt, **fields))
            self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 2)),
                             {"id": i, "promptId": prompt["id"], **fields})
            self.frame(control={"id": i, "status": "accepted"})
            self.assertEqual((await task).json(), {"accepted": True})
        frames = await self.finish_pipe()
        self.assertEqual([f["blockedOn"] for f in frames[:-1]], ["permission", "", "question", ""])
        self.assertFalse(any(f.get("delta") or "tool" in f for f in frames))
        self.assertEqual(frames[-1]["text"], REPLY)
        self.assertTrue(frames[-1]["live"]["connected"])
        self.assertIs(self.writer.live.device, device)
        messages = (await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json()
        self.assertEqual([row["text"] for row in messages], [self.body["instruction"], REPLY])
        resumed = await self.client.post(self.endpoint + "/recover", json={**self.body, "turnId": self.turn_id})
        self.assertEqual(json.loads(resumed.text)["assistantMessage"], messages[-1])

    async def test_turn_id_is_required_before_sending_or_recovering(self):
        body = dict(self.body)
        del body["turnId"]
        self.bridge.reset_mock()
        for suffix in ("", "/recover"):
            result = await self.client.post(f"/projects/{self.uid}/assistant{suffix}", json=body)
            self.assertEqual(result.status_code, 422)
        self.bridge.assert_not_awaited()
        self.assertFalse(self.store.task_active(self.uid))

    async def test_ending_before_steer_is_ready_releases_waiter_without_sending(self):
        await self.open_pipe()
        early = asyncio.create_task(self.client.post(self.endpoint + "/steer",
                                                     json={"turnId": self.turn_id, "instruction": "提前补充"}))
        await asyncio.sleep(0)
        self.assertFalse(early.done())
        self.assertTrue((await self.finish_pipe())[-1]["done"])
        self.assertEqual((await asyncio.wait_for(early, 5)).status_code, 409)

    async def test_unsupported_steer_writes_no_command(self):
        await self.open_pipe()
        self.frame(control={"ready": False})
        response = await self.steer("请补充")
        self.assertEqual(response.status_code, 409)
        self.assertIn("不支持", response.json()["detail"])
        self.assertTrue((await self.finish_pipe())[-1]["done"])

    async def test_unacknowledged_steer_blocks_commit_even_with_valid_final_reply(self):
        await self.open_pipe()
        self.frame(control={"ready": True})
        pending = asyncio.create_task(self.steer("不要改正文"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 5))["instruction"], "不要改正文")
        self.assertIn("error", (await self.finish_pipe())[-1])
        self.assertEqual((await pending).status_code, 409)
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)
        self.assertEqual((await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json(), [])
        with assistant._history(self.store, self.uid) as db:
            chat = json.loads(db.execute("SELECT state FROM chats").fetchone()[0])
            self.assertEqual(chat["requestId"], "request")
            self.assertNotIn("lastTurn", chat)

    async def test_unmatched_steer_acknowledgement_aborts_stream(self):
        await self.open_pipe()
        self.frame(control={"ready": True})
        pending = asyncio.create_task(self.steer("不得串轮"))
        command = json.loads(await asyncio.wait_for(self.commands.get(), 5))
        self.frame(control={"id": command["id"] + 1, "status": "accepted"})
        self.assertIn("error", (await self.finish_pipe())[-1])
        self.assertEqual((await pending).status_code, 409)
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)

    async def test_stop_targets_turn_and_releases_pending_steer(self):
        await self.open_pipe()
        self.frame(control={"ready": True})
        pending = asyncio.create_task(self.steer("还未确认"))
        self.assertEqual(json.loads(await asyncio.wait_for(self.commands.get(), 5))["instruction"], "还未确认")
        stop = await self.client.post(self.endpoint + "/stop", json={"turnId": self.turn_id})
        self.assertEqual(stop.json(), {"stopped": True})
        self.assertEqual(await asyncio.wait_for(self.commands.get(), 5), b"stop\n")
        self.assertEqual((await pending).status_code, 409)
        self.assertEqual((await self.steer("停止后追加")).status_code, 409)
        self.assertIn("error", (await self.finish_pipe())[-1])
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)
        self.assertEqual((await self.client.get(f"/projects/{self.uid}/messages?botId=editor")).json(), [])

    async def test_project_branch_reuse_and_plain_final_only(self):
        previous = []
        async def dispatch(op, **kw):
            self.assertEqual(op, "write")
            self.assertIsNone(kw["live"])
            turn = kw["turn"]
            previous.append(turn.previous)
            session = turn.previous and turn.previous["id"] or f"session-{len(previous)}"
            turn.record({"id": session})
            self.assertEqual(kw["cwd"], json.loads(kw["text"])["项目目录"])
            if len(previous) == 1:
                (Path(kw["cwd"]) / "main.tex").write_bytes(BEFORE.replace(b"sentence", b"example"))
            for step in ["已更新", "一处。"]:
                await kw["emit"](step)
            return {"text": REPLY if len(previous) == 1 else "已读",
                    "paperChat": {"id": session, "lastTurn": "b" * 64}}
        self.bridge.side_effect = dispatch
        frames = await self.ask()
        self.assertTrue(frames[-1]["done"])
        self.assertEqual(frames[:-1], [])
        self.assertEqual(frames[-1]["text"], REPLY)
        self.assertEqual(frames[-1]["files"], ["main.tex"])
        self.body.update(revision=frames[-1]["revision"], mode="refine")
        followup = await self.ask()
        self.assertEqual(len(followup), 1)
        self.assertEqual(followup[-1]["text"], "已读")
        other = self.store.create("论文2")
        await self.ask({**self.body, "revision": other["revision"]}, other["id"])
        denied = await self.client.post(f"/projects/{self.uid}/assistant", json={**self.body, "botId": "other"})
        self.assertEqual(denied.status_code, 409)
        self.assertEqual(previous, [None, {"id": "session-1", "lastTurn": "b" * 64}, None])
        messages = await self.client.get(f"/projects/{self.uid}/messages?botId=editor")
        self.assertEqual([row["role"] for row in messages.json()], ["user", "assistant"] * 2)
        self.assertNotIn("paperChat", messages.text)
        self.assertNotIn("session-1", messages.text)

    async def test_one_writer_chat_across_preferences_and_service_restart(self):
        self.bridge.return_value = {"text": "第一轮", "paperChat": {"id": "original", "lastTurn": "b" * 64}}
        await self.ask()
        writer = assistant.Writer(self.store)
        self.bridge.return_value = {"bots": [{**BOT, "model": "next", "agent": "copilot"}]}
        await writer.status()
        selection = {"agent": "codex", "model": "new", "effort": "low"}
        async def dispatch(op, **kw):
            self.assertEqual(kw["turn"].previous, {"id": "original", "lastTurn": "b" * 64})
            self.assertEqual(kw["selection"], selection)
            return {"text": "复用", "paperChat": {"id": "original", "lastTurn": "c" * 64}}
        self.bridge.side_effect = dispatch
        frames = [json.loads(frame) async for frame in writer.frames(
            self.uid, Ask(**self.body, selection=selection), writer.bots["editor"])]
        self.assertEqual(frames[-1]["text"], "复用")

    async def test_unrelated_chats_are_not_used_for_project_tasks(self):
        old = {"id": "old-model", "lastTurn": "a" * 64}
        with assistant._history(self.store, self.uid) as db:
            db.executemany("INSERT INTO chats VALUES (?,?)", [
                ("b" * 64, json.dumps(old)),
                ("c" * 64, json.dumps({"id": "other-bot", "lastTurn": "c" * 64})),
            ])
        previous = []

        async def dispatch(op, **kw):
            self.assertNotEqual(op, "resolve")
            previous.append(kw["turn"].previous)
            return {"text": "复用", "paperChat": {"id": old["id"], "lastTurn": "d" * 64}}

        self.bridge.side_effect = dispatch
        for _ in range(2):
            self.assertTrue((await self.ask())[-1]["done"])
        self.assertEqual(previous, [None, {**old, "lastTurn": "d" * 64}])

    async def test_parallel_projects_do_not_share_empty_or_pending_branch(self):
        other = self.store.create("并行论文")
        entered, allow_receipt, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()
        reservations = []

        async def dispatch(op, **kw):
            reservations.append(kw["reserved"])
            first = len(reservations) == 1
            chat = {"id": "first" if first else "other"}
            turn = kw["turn"]
            turn.record(chat)
            if first:
                entered.set()
                await allow_receipt.wait()
            turn.record({**chat, "requestId": "sent", "promptHash": "e" * 64})
            if first:
                await finish.wait()
            return {"text": "收到", "paperChat": {**chat, "lastTurn": "f" * 64}}

        self.bridge.side_effect = dispatch
        first = asyncio.create_task(self.ask())
        await asyncio.wait_for(entered.wait(), 5)
        second = asyncio.create_task(self.ask({**self.body, "revision": other["revision"]}, other["id"]))
        try:
            await asyncio.sleep(0)
            self.assertEqual(reservations, [[]])
            allow_receipt.set()
            self.assertTrue((await asyncio.wait_for(second, 5))[-1]["done"])
            self.assertEqual(reservations, [[], ["first"]])
        finally:
            allow_receipt.set()
            finish.set()
        self.assertTrue((await asyncio.wait_for(first, 5))[-1]["done"])
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM writer_opening").fetchone()[0], 0)

    async def test_only_confirmed_missing_writer_prompts_creation(self):
        for reason, label in (("missing", "创建小编"), ("paused", "暂停"), ("disabled", "Bot 功能已停用"),
                              ("ambiguous", "多个同名"), ("unavailable", "不可用")):
            with self.subTest(reason=reason):
                self.bridge.return_value = {"bots": [], "reason": reason}
                result = (await self.client.get("/assistant")).json()
                self.assertEqual(result["reason"], reason)
                self.assertIn(label, result["hint"])
                self.assertEqual("创建小编" in result["hint"], reason == "missing")
                self.assertFalse(result["bots"])
                self.assertFalse(result["agents"])
                self.assertFalse(self.writer.bots)

        for malformed in ({"bots": []}, {"bots": [], "reason": "unexpected"}, {"bots": None, "reason": "missing"},
                          {"bots": [BOT], "reason": "missing"}, HTTPException(503, "无法连接本机 Orca。"),
                          assistant_transport.BridgeError("timeout")):
            with self.subTest(response=malformed):
                self.bridge.side_effect = [malformed]
                result = (await self.client.get("/assistant")).json()
                self.assertEqual(result["reason"], "failed")
                self.assertFalse(result["bots"])
                self.assertTrue(result["hint"])
                self.assertNotIn("创建", result["hint"])
                self.assertNotIn("未重发", result["hint"])

    async def test_duplicate_writer_and_arbitrary_options_are_rejected(self):
        invalid = {"agent": "codex", "permissionMode": "auto"}
        endpoint = f"/projects/{self.uid}/assistant"
        self.assertEqual((await self.client.post(endpoint, json={**self.body, "selection": invalid})).status_code, 422)
        self.bridge.return_value = {"bots": [BOT, {**BOT, "id": "other"}]}
        status = (await self.client.get("/assistant")).json()
        self.assertEqual(status["bots"], [])
        self.assertEqual(status["reason"], "ambiguous")
        self.assertEqual((await self.client.post(endpoint, json=self.body)).status_code, 409)

    async def test_old_markers_are_plain_text_not_commands(self):
        message = "<<<YY_EDIT main.tex>>>\nthis sentence\n<<<YY_NEW>>>\nchanged\n<<<YY_END>>>"
        self.bridge.return_value = {"text": message, "paperChat": {"id": "window", "lastTurn": "a" * 64}}
        frame = (await self.ask())[-1]
        self.assertEqual(frame["text"], message)
        self.assertFalse(frame["files"])
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)
        self.assertEqual(len(self.store.history(self.uid)), 1)

    async def test_stopped_task_never_commits(self):
        running, cancel = asyncio.Event(), asyncio.Event()
        async def dispatch(op, **kw):
            kw["turn"].stop = cancel.set
            running.set()
            await cancel.wait()
            return {"text": REPLY, "paperChat": {"id": "session", "lastTurn": "e" * 64}}
        self.bridge.side_effect = dispatch
        task = asyncio.create_task(self.ask(self.body))
        await asyncio.wait_for(running.wait(), 5)
        self.assertIn("error", (await self.ask())[-1])
        result = await self.client.post(f"/projects/{self.uid}/assistant/stop", json={"turnId": self.body["turnId"]})
        self.assertTrue(result.json()["stopped"])
        self.assertIn("error", (await asyncio.wait_for(task, 5))[-1])
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)

    async def test_unverified_or_incomplete_reply_not_applied(self):
        self.bridge.return_value = {"text": REPLY}
        self.assertIn("error", (await self.ask())[-1])
        self.assertEqual(self.store.read(self.uid, "main.tex"), BEFORE)
        response = await self.client.post(f"/projects/{self.uid}/assistant", json={**self.body, "botId": "absent"})
        self.assertEqual(response.status_code, 409)

    async def test_explicit_live_only_and_no_device_in_response(self):
        live = Live()
        device = {"endpoint": "ws://127.0.0.1:6768", "runtimeId": "runtime", "pairedDeviceId": "test",
                  "hostPublicKeyB64": "host", "credential": {"kind": "token", "deviceToken": "fake"}}
        with patch("write.assistant_transport.bridge", new_callable=AsyncMock) as fake:
            fake.side_effect = [{"live": device}, {}, {"disconnected": True}]
            fake.assert_not_called()
            self.assertEqual(await live.change(True), {"connected": True, "pendingDisconnect": False})
            self.assertEqual(await live.change(False), {"connected": False, "pendingDisconnect": True})
            await live.close()
            self.assertFalse(live.state()["pendingDisconnect"])
            self.assertEqual([call.args[0] for call in fake.await_args_list], ["connect", "disconnect", "disconnect"])

    async def test_creation_is_explicit_and_separate_from_chat_and_read(self):
        options = {"defaultAgent": "codex", "agents": [{"id": "codex", "models": [], "permissions": ["ask"]}]}
        fields = {"confirm": True, "purpose": "论文写作", "agent": "codex"}
        device = {"endpoint": "ws://127.0.0.1:6768", "pairedDeviceId": "creation"}
        with patch("write.assistant_transport.bridge", new_callable=AsyncMock) as fake:
            fake.side_effect = [options, {"state": "unknown", "pendingDisconnect": {**device, "credential": "fake"}},
                                {"disconnected": True}]
            self.assertEqual((await self.client.get("/assistant/options")).json(), {**options, "pendingDisconnect": False})
            for change in ({"name": "小释"}, {"confirm": False}, {"live": {}}):
                response = await self.client.post("/assistant/create", json={**fields, **change})
                self.assertEqual(response.status_code, 422)
            fake.assert_awaited_once_with("options")
            response = await self.client.post("/assistant/create", json=fields)
            self.assertEqual(response.json(), {"state": "unknown", "pendingDisconnect": True})
            self.assertEqual(fake.await_args.kwargs, {"fields": {"purpose": "论文写作", "agent": "codex"}, "confirm": True})
            self.assertFalse((await self.client.get("/assistant")).json()["connected"])
            await self.client.post("/assistant/create", json=fields)
            self.assertEqual(fake.await_count, 2)
            response = await self.client.post("/assistant/create/disconnect", json={"confirm": True})
            self.assertEqual(response.json(), {"pendingDisconnect": False})
            fake.assert_awaited_with("disconnect", live=device)


if __name__ == "__main__":
    unittest.main()
