"""Private lifecycle control with synthetic devices only."""

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app
from read.orca_translate import Xiaoyi

CONTROL = "/_yy/service"
HEADERS = {"x-yy-control": "1"}
IDLE = {"busy": False, "live": False}
LIVE = {"busy": False, "live": True}
DETECTED = {"botId": "test", "agent": "codex", "model": "test",
            "agentOptions": [{"id": "codex", "model": "test"}]}
DEVICE = {"endpoint": "ws://127.0.0.1:6768", "pairedDeviceId": "test", "runtimeId": "fixture",
          "hostPublicKeyB64": "test", "credential": {"kind": "token", "deviceToken": "private"}}


class ReadService(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        mock = patch("read.orca_translate._bridge", new_callable=AsyncMock)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)

        def make_bot(*args, **kwargs):
            self.bot = Xiaoyi(*args, **kwargs)
            return self.bot

        with patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1"}, clear=True), \
                patch("read.api.Xiaoyi", side_effect=make_bot):
            self.app = create_app(Path(folder.name), "fixture")
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test", headers={"x-yy-read-token": "fixture"},
        )
        self.addAsyncCleanup(self.client.aclose)

    async def status(self):
        response = await self.client.get(CONTROL, headers=HEADERS)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()

    async def release(self, confirm=True, code=200):
        response = await self.client.post(CONTROL, headers=HEADERS, json={"confirmLive": confirm})
        self.assertEqual(response.status_code, code, response.text)
        return response.json()

    async def test_control_requires_token_header_and_explicit_boolean(self):
        for headers in ({}, {**HEADERS, "x-yy-read-token": "other"}, {"x-yy-control": "0"}):
            self.assertEqual((await self.client.get(CONTROL, headers=headers)).status_code, 403)
            self.assertEqual((await self.client.post(CONTROL, headers=headers)).status_code, 403)
        for body in ({}, {"confirmLive": 1}, {"confirmLive": "true"}, {"confirmLive": True, "device": "test"}):
            response = await self.client.post(CONTROL, headers=HEADERS, json=body)
            self.assertEqual(response.status_code, 422)
        self.assertEqual(await self.status(), IDLE)
        self.assertEqual(await self.release(False), IDLE)
        self.bridge.assert_not_called()

    async def test_both_live_devices_require_confirmation_and_verified_release(self):
        for role in ("orca", "xiaoshi"):
            self.bridge.side_effect = [DETECTED, {"live": {**DEVICE, "pairedDeviceId": role}}]
            result = await self.client.post(f"/api/read/{role}/live", json={"connect": True})
            self.assertEqual(result.json(), {"connected": True})
        self.bridge.reset_mock()
        self.assertEqual(await self.status(), LIVE)
        self.assertEqual(await self.release(False, 409), LIVE)
        self.bridge.assert_not_called()

        async def revoke(op, live):
            self.assertEqual(op, "disconnect")
            return {"disconnected": live["pairedDeviceId"] == "orca"}

        self.bridge.side_effect = revoke
        self.assertEqual(await self.release(True, 409), LIVE)
        self.assertEqual(self.bridge.await_count, 2)
        self.assertEqual((await self.client.get("/api/read/items")).status_code, 200)
        self.assertTrue((await self.client.get("/api/read/xiaoshi/live")).json()["pendingDisconnect"])
        self.bridge.side_effect = [{"disconnected": True}]
        self.assertEqual(await self.release(), IDLE)
        self.assertEqual(self.bridge.await_args.kwargs["live"]["pairedDeviceId"], "xiaoshi")
        self.assertEqual(await self.status(), IDLE)

    async def test_temporary_creation_pairing_and_concurrent_stop(self):
        self.bridge.side_effect = [{"noBot": True}, {"state": "created", "pendingDisconnect": DEVICE}]
        result = await self.client.post("/api/read/xiaoshi/create", json={"purpose": "test", "confirm": True})
        self.assertTrue(result.json()["pendingDisconnect"])
        self.assertEqual(await self.release(False, 409), LIVE)
        started, finish = asyncio.Event(), asyncio.Event()

        async def revoke(op, live):
            started.set()
            await finish.wait()
            return {"disconnected": True}

        self.bridge.side_effect = revoke
        pending = asyncio.create_task(self.release())
        try:
            await asyncio.wait_for(started.wait(), 3)
            self.assertEqual(await self.status(), {"busy": True, "live": True})
            self.assertEqual(await self.release(True, 409), {"busy": True, "live": True})
            self.assertEqual((await self.client.get("/api/read/items")).status_code, 409)
        finally:
            finish.set()
        self.assertEqual(await pending, IDLE)
        self.assertEqual(self.bridge.await_count, 3)
        self.assertNotIn("credential", self.bridge.await_args.kwargs["live"])

    async def test_detached_orca_turn_prevents_stop(self):
        bot = self.bot
        self.bridge.return_value = DETECTED
        provider = await bot.detect()
        started, finish = asyncio.Event(), asyncio.Event()

        async def send(*args):
            started.set()
            await finish.wait()
            return "translated"

        with patch.object(bot, "_send", side_effect=send), patch.object(bot, "_library", None):
            work = asyncio.create_task(bot.send(provider, "translate", "paper", paper_id="x", context_id="tab"))
            try:
                await asyncio.wait_for(started.wait(), 3)
                work.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await work
                self.assertEqual(await self.release(True, 409), {"busy": True, "live": False})
            finally:
                finish.set()
                await asyncio.gather(*bot._turns)
        self.assertEqual(await self.status(), IDLE)
