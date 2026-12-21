"""Do not log TeX arguments, build output, or Orca recovery payloads."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src"))
from write import assistant, tex
from write.store import Store
from yy.diagnostics import worker_logging


class WriteDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def test_compile_and_recovery(self):
        def fail(args, **kwargs):
            kwargs["stdout"].write(b"secret-tex-log")
            return SimpleNamespace(returncode=3)

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, YY_LOG_DIR=tmp, YY_LOG_LEVEL="debug"):
            writer = assistant.Writer(Store(Path(tmp)))
            uid = writer.store.create("secret-project", files={"main.tex": b"secret-tex"})["id"]
            turn = Mock(detached=False, previous={"requestId": "secret-receipt"})
            turn.delivery.wait_frame.return_value = {}
            result = {"text": "secret-reply"}
            with worker_logging("write"):
                with patch.object(tex.subprocess, "run", side_effect=fail), self.assertRaises(tex.ToolError):
                    tex._run(Path("xelatex"), ["secret-name.tex"], Path(tmp), time.monotonic() + 20)
                with patch.object(assistant, "bridge", side_effect=[assistant.BridgeError("pending"), result]):
                    self.assertEqual(await writer.recover(uid, SimpleNamespace(id="secret-bot"), turn), result)
            raw = next(Path(tmp).glob("write-*.jsonl")).read_text(encoding="utf8")
            self.assertNotIn("secret", raw)
            items = {event["event"]: event for event in map(json.loads, raw.splitlines())}
            self.assertEqual(items["tex.exit"]["tool"], "xelatex")
            self.assertEqual(items["tex.exit"]["exitCode"], 3)
            self.assertEqual(items["assistant.recovery.done"]["attempts"], 2)
