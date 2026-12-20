"""Offline GitHub quota contract at the Skills worker boundary."""
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import github
from skills.api import create_app


class QuotaTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        isolated = patch.dict(os.environ, YY_SHARED_SKILLS_DATA=str(self.root / "library"),
                              YY_WRITE_DATA=str(self.root / "write"))
        isolated.start()
        self.addCleanup(isolated.stop)
        app = create_app(self.root, "local-worker")
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                      base_url="http://test/api/skills/",
                                      headers={"x-yy-skills-token": "local-worker"})
        self.addAsyncCleanup(self.http.aclose)
        self.status, self.headers, self.message = 429, {"retry-after": "83"}, "hidden-error-data"
        self.requests = []
        client = httpx.Client
        fake = patch.object(github.httpx, "Client", side_effect=lambda **options:
                            client(transport=httpx.MockTransport(self.reply), **options))
        fake.start()
        self.addCleanup(fake.stop)

    def reply(self, request):
        self.requests.append(request)
        return httpx.Response(self.status, headers=self.headers, json={"message": self.message})

    def check_quota(self, response, prompt, seconds):
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers["retry-after"], str(seconds))
        self.assertIs(response.json()["tokenRequired"], prompt)
        self.assertNotIn("hidden-error-data", response.text)
        retry = datetime.fromisoformat(response.json()["retryAt"])
        self.assertEqual(retry.tzinfo, timezone.utc)
        self.assertAlmostEqual((retry - datetime.now(timezone.utc)).total_seconds(), seconds, delta=3)

    async def test_only_anonymous_api_without_saved_token_gets_prompt(self):
        self.check_quota(await self.http.post("test", json={}), True, 83)
        self.assertNotIn("authorization", self.requests[-1].headers)
        value = "fixture-token-only"
        check = await self.http.post("test", json={"token": value})
        self.check_quota(check, False, 83)
        self.assertNotIn(value, check.text)
        self.assertFalse((self.root / "github.dat").exists())
        self.assertEqual((await self.http.patch("settings", json={"token": value})).status_code, 200)
        failure = await self.http.post("library/github", json={"url": "https://github.com/sample/paper"})
        self.check_quota(failure, False, 83)
        self.assertNotIn(value, failure.text)
        self.assertEqual(self.requests[-1].headers["authorization"], "Bearer " + value)
        self.assertFalse(github.quota_hint(self.root, github.Throttled({}))["tokenRequired"])

    async def test_distinguish_forbidden_from_primary_and_secondary_limits(self):
        self.status = 403
        self.headers = {"x-ratelimit-remaining": "17", "x-ratelimit-reset": str(int(time.time()) + 600)}
        denied = await self.http.post("test", json={})
        self.assertEqual(denied.status_code, 403)
        self.assertNotIn("retry-after", denied.headers)
        self.assertNotIn("tokenRequired", denied.json())
        self.assertNotIn(self.message, denied.text)
        self.message = "You have exceeded a secondary rate limit."
        self.check_quota(await self.http.post("test", json={}), True, 60)
        self.headers["x-ratelimit-remaining"] = "0"
        primary = await self.http.post("test", json={})
        self.assertAlmostEqual(int(primary.headers["retry-after"]), 600, delta=3)
        self.check_quota(primary, True, int(primary.headers["retry-after"]))
        self.headers["retry-after"] = "120"
        self.check_quota(await self.http.post("test", json={}), True, 120)

    async def test_raw_and_zip_never_prompt_for_rest_token(self):
        with self.assertRaises(github.Throttled) as raw:
            github.get("sample/repo/main/README.md", raw=True)
        self.assertNotIn("authorization", self.requests[-1].headers)
        self.assertFalse(github.quota_hint(self.root, raw.exception)["tokenRequired"])
        with patch.object(github, "get", side_effect=HTTPException(429, "下载受限")):
            self.check_quota(await self.http.post("test", json={}), False, 60)
