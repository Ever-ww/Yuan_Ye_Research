"""The sync thread must retain only safe diagnostic information from its request."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src"))
from skills import catalog, github
from yy.diagnostics import RequestDiagnostics, worker_logging


class SkillsDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def test_quota_in_background_job_has_same_request_id(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, YY_LOG_DIR=tmp, YY_LOG_LEVEL="debug"):
            service = catalog.Catalog(Path(tmp))
            app = FastAPI()
            app.include_router(catalog.router(service))
            transport = httpx.ASGITransport(app=RequestDiagnostics("skills", app))
            limit = github.Throttled({"retry-after": "37"})
            with worker_logging("skills"), patch.object(github, "public_repo", side_effect=limit):
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    res = await client.post("/sync", json={"repos": ["secret-user/secret-repo"]})
                    self.assertEqual(res.status_code, 200)
                    service.worker.join(timeout=5)
                    self.assertFalse(service.busy)
            raw = next(Path(tmp).glob("skills-*.jsonl")).read_text(encoding="utf8")
            self.assertNotIn("secret", raw)
            items = {event["event"]: event for event in map(json.loads, raw.splitlines())}
            self.assertEqual(items["catalog.throttled"]["retryAfterSec"], 37)
            self.assertEqual(items["catalog.sync.finish"]["errors"], 1)
            self.assertEqual(items["catalog.sync.finish"]["requestId"], res.headers["x-yy-request-id"])
