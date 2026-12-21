"""Translation failures can be reported inside a successful HTTP response."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src"))
from read import translation
from yy.diagnostics import worker_logging


class ReadDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def test_vendor_failure_contains_category_but_no_credentials_or_input(self):
        service = translation.Provider("baidu", "https://secret.example", key="secret-key", app_id="secret-id")
        selection = translation.Selection(provider="baidu", source="auto", target="zh", text="secret-passage")
        response = {"error_code": "54001", "error_msg": "secret-upstream-message"}
        with tempfile.TemporaryDirectory() as logs, patch.dict(os.environ, YY_LOG_DIR=logs, YY_LOG_LEVEL="debug"):
            with worker_logging("read"), patch.object(translation, "send", return_value=response):
                with self.assertRaises(HTTPException) as failure:
                    await translation.translate(selection, {"baidu": service})
            self.assertEqual(failure.exception.status_code, 502)
            raw = next(Path(logs).glob("read-*.jsonl")).read_text(encoding="utf8")
            self.assertNotIn("secret", raw)
            items = {event["event"]: event for event in map(json.loads, raw.splitlines())}
            self.assertEqual(items["provider.auth"]["provider"], "baidu")
            self.assertEqual(items["provider.request.error"]["status"], 502)
            self.assertIn("durationMs", items["provider.request.error"])
