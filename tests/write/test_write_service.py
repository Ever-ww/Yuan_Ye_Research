"""Lifecycle controls for a temporary Write app. No real pairing or subprocess."""

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from fastapi.responses import StreamingResponse

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write.api import create_app
from write.assistant import Writer

CONTROL = "/_yy/service"
HEADERS = {"x-yy-control": "1"}
IDLE = {"busy": False, "live": False}
LIVE = {"busy": False, "live": True}
DEVICE = {"endpoint": "ws://127.0.0.1:6768", "pairedDeviceId": "dev", "runtimeId": "fixture",
          "hostPublicKeyB64": "test", "credential": {"kind": "token", "deviceToken": "private"}}


class WriteService(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        mock = patch("write.assistant_transport.bridge", new_callable=AsyncMock)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)

        def create_writer(store):
            self.writer = Writer(store)
            return self.writer

        with patch("write.api.assistant.Writer", side_effect=create_writer):
            self.app = create_app(Path(folder.name), "fixture")
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test",
                                        headers={"x-yy-write-token": "fixture"})
        self.addAsyncCleanup(self.client.aclose)

    async def status(self):
        response = await self.client.get(CONTROL, headers=HEADERS)
        self.assertEqual(response.status_code, 200)
        return response.json()

    async def release(self, confirm=True, code=200):
        response = await self.client.post(CONTROL, headers=HEADERS, json={"confirmLive": confirm})
        self.assertEqual(response.status_code, code, response.text)
        return response.json()

    async def test_control_is_private_and_inspection_does_not_launch_orca(self):
        for headers in ({}, {**HEADERS, "x-yy-write-token": "other"}):
            self.assertEqual((await self.client.get(CONTROL, headers=headers)).status_code, 403)
            self.assertEqual((await self.client.post(CONTROL, headers=headers)).status_code, 403)
        self.assertEqual(await self.status(), IDLE)
        self.assertEqual(await self.release(False), IDLE)
        self.bridge.assert_not_called()

    async def test_pairing_requires_confirmation_and_pending_revoke_blocks_shutdown(self):
        self.bridge.return_value = {"live": DEVICE}
        result = await self.client.post("/api/write/assistant/live", json={"connect": True})
        self.assertTrue(result.json()["connected"])
        self.assertEqual(await self.status(), LIVE)
        self.assertEqual(await self.release(False, 409), LIVE)
        self.bridge.assert_awaited_once_with("connect")
        self.bridge.side_effect = HTTPException(502, "private data")
        self.assertEqual(await self.release(True, 409), LIVE)
        self.assertTrue(self.writer.live.state()["pendingDisconnect"])
        self.assertEqual((await self.client.get("/api/write/projects")).status_code, 200)
        self.bridge.side_effect = [{"disconnected": True}]
        self.assertEqual(await self.release(True), IDLE)
        self.assertEqual(await self.status(), IDLE)
        self.assertEqual(self.bridge.await_count, 3)

    async def test_detached_creation_cannot_be_stopped_and_its_temporary_device_is_revoked(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def create(op, **fields):
            started.set()
            await finish.wait()
            return {"state": "created", "pendingDisconnect": DEVICE}

        self.bridge.side_effect = create
        creating = asyncio.create_task(self.writer.creation.submit({"purpose": "test"}))
        try:
            await asyncio.wait_for(started.wait(), 3)
            creating.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await creating
            self.assertEqual(await self.release(True, 409), {"busy": True, "live": False})
        finally:
            finish.set()
            await self.writer.creation.task
        self.assertEqual(await self.status(), LIVE)
        self.assertEqual(await self.release(False, 409), LIVE)
        self.bridge.side_effect = [{"disconnected": True}]
        self.assertEqual(await self.release(), IDLE)
        self.assertEqual(self.bridge.await_args.args[0], "disconnect")
        self.assertNotIn("credential", self.bridge.await_args.kwargs["live"])

    async def test_stream_is_busy_until_last_byte_and_private_turn_stays_busy_after_disconnect(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def chunks():
            yield b"first"
            started.set()
            await finish.wait()
            yield b"last"

        @self.app.get("/api/write/test-stream")
        async def stream():
            return StreamingResponse(chunks())

        transfer = asyncio.create_task(self.client.get("/api/write/test-stream"))
        try:
            await asyncio.wait_for(started.wait(), 3)
            self.assertEqual(await self.status(), {"busy": True, "live": False})
            self.assertEqual(await self.release(True, 409), {"busy": True, "live": False})
        finally:
            finish.set()
        self.assertEqual((await transfer).content, b"firstlast")
        self.writer.running["project"] = object()
        self.assertEqual(await self.release(True, 409), {"busy": True, "live": False})
        self.writer.running.clear()
        self.assertEqual(await self.release(), IDLE)
        self.bridge.assert_not_called()
