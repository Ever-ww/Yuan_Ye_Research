"""Connect the real Write routes, stdin/stdout bridge and card handling to one fake RPC runtime."""

import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import FastAPI

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend" / "src"))
from yy.orca_bridge import _run
from write import assistant
from write.assistant_edits import Ask
from write.store import Store


def local_runtime(root, cwd):
    """Only the three CLI modules the real loader needs for a text-only project chat."""
    out = root / "app.asar.unpacked" / "out"
    fixture = json.dumps(str(Path(__file__).with_name("prompt-pipe.cjs").resolve()))
    for path, source in {
        "cli/runtime/client.js": f"exports.RuntimeClient = require({fixture})({json.dumps(str(cwd))})",
        "cli/agents/agent-launch-request.js":
            "exports.callAgentLaunch = (client, launch, req) => client.call('agent.launch', {...launch,...req})",
        "shared/agent-session/lifecycle/operations/structured-agent-session-mutation.js":
            "exports.createStructuredAgentSessionOperationId = uuid => uuid()\n"
            "exports.structuredAgentSessionPayloadFingerprint = ({method}) => method",
    }.items():
        module = out / path
        module.parent.mkdir(parents=True, exist_ok=True)
        module.write_text(source, encoding="utf-8")
    return str(root / "bin" / "orca.exe")


@unittest.skipUnless(shutil.which("node"), "The Write pipe requires Node")
class PromptPipe(unittest.IsolatedAsyncioTestCase):
    async def test_two_interactions_on_the_original_non_steerable_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "write")
            project = store.create("测试", files={"main.tex": b"test"})
            uid = project["id"]
            launcher = local_runtime(Path(tmp), store.root(uid))
            bot = assistant.Bot(id="bot", agent="codex", model="default", name="小编")
            body = Ask(botId=bot.id, revision=project["revision"], mode="refine",
                       turnId=str(uuid4()), path="main.tex", instruction="校对")
            writer = assistant.Writer(store)
            self.addAsyncCleanup(writer.close)
            app = FastAPI()
            app.include_router(assistant.router(store, writer))

            async def run(op, *, turn, emit, **fields):
                self.assertEqual(op, "write")
                data = dict(fields, op=op, launcher=launcher, paperChat=turn.previous,
                            prompts=True, steerable=True)
                script = ROOT / "backend" / "src" / "write" / "orca-writer.cjs"
                code, result, _ = await _run([shutil.which("node"), str(script)], timeout=12,
                                             data=json.dumps(data).encode(), emit=emit, turn=turn)
                self.assertEqual(code, 0)
                return json.loads(result)

            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
                with patch.object(assistant, "bridge", run):
                    kinds = []
                    final = None
                    async for line in writer.frames(uid, body, bot):
                        self.assertNotIn("native-", line)
                        frame = json.loads(line)
                        if "prompt" in frame:
                            prompt = frame["prompt"]
                            kinds.append(prompt["kind"])
                            choice = ({"optionId": "o1"} if prompt["kind"] == "approval" else
                                      {"answers": [{"questionId": "q1", "optionIds": [], "other": "简洁\n保留原意"}]})
                            result = await http.post(f"/projects/{uid}/assistant/respond", json={
                                "turnId": body.turnId, "promptId": prompt["id"], **choice})
                            self.assertEqual(result.json(), {"accepted": True})
                        if "delta" not in frame:
                            final = frame
                    self.assertEqual(kinds, ["approval", "question"])
                    self.assertTrue(final["done"])
                    self.assertEqual(final["text"], "完成校对")
                    self.assertNotIn("保留原意", json.dumps(final, ensure_ascii=False))
