"""Optional live translation. All credentials and all Orca responses here are synthetic."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app  # noqa: E402
from yy import orca_bridge  # noqa: E402
from read import orca_translate as orca  # noqa: E402


DETECTED = {"botId": "", "agent": "codex", "model": "demo",
            "agentOptions": [{"id": "codex", "model": "demo"}]}
LIVE = {
    "endpoint": "ws://127.0.0.1:6768", "hostPublicKeyB64": "fixture-public-key",
    "runtimeId": "fixture-runtime", "pairedDeviceId": "fixture-device",
    "credential": {"kind": "token", "deviceToken": "fixture-private"},
}
SELECTION = {"provider": "orca", "model": "demo", "text": "paper", "source": "en", "target": "zh"}
PENDING = {"connected": False, "pendingDisconnect": True}


class LiveTranslation(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        env = patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1", "LOCALAPPDATA": folder.name}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.app = create_app(self.root, "test")
        self.client = self.client_for(self.app)
        self.xiaoyi = orca.Xiaoyi(orca.Provider("orca"))
        mock = patch.object(orca, "_bridge", side_effect=self.respond)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)

    def client_for(self, app):
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test/api/read/",
                                   headers={"x-yy-read-token": "test"})
        self.addAsyncCleanup(client.aclose)
        return client

    async def respond(self, op, **kwargs):
        if op == "detect":
            return DETECTED
        if op == "connect":
            return {"live": dict(LIVE)}
        if op == "disconnect":
            return {"disconnected": True}
        if op == "translate":
            if "emit" in kwargs:
                await kwargs["emit"]("译文")
            return {"text": "译文"}
        self.fail("unexpected operation")

    def ops(self):
        return [call.args[0] for call in self.bridge.await_args_list]

    async def toggle(self, connect, status=200):
        response = await self.client.post("orca/live", json={"connect": connect})
        self.assertEqual(response.status_code, status, response.text)
        self.assertNotIn("fixture-", response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()

    async def test_read_only_status_and_invalid_inputs_never_authorize(self):
        for method in ("GET", "POST"):
            response = await self.client.request(method, "orca/live", headers={"x-yy-read-token": "invalid"},
                                                 json={"connect": True})
            self.assertEqual(response.status_code, 403)
        for data in [{}, {"connect": None}, {"connect": "true"}, {"connect": 1},
                     {"connect": True, "live": LIVE}, {"connect": True, "agent": "other"}]:
            response = await self.client.post("orca/live", json=data)
            self.assertEqual(response.status_code, 422)
            self.assertNotIn("fixture-", response.text)
        self.assertEqual((await self.client.get("orca/live")).json(), {"connected": False})
        self.assertEqual(await self.toggle(False), {"connected": False})
        self.bridge.assert_not_called()
        await self.client.get("settings")
        await self.client.get("providers")
        await self.client.post("translate?stream=true", json=SELECTION)
        self.assertEqual(self.ops(), ["detect", "translate"])
        self.assertNotIn("live", self.bridge.await_args.kwargs)

    async def test_authorized_live_is_process_private_and_only_forwarded_for_streaming(self):
        async with self.app.router.lifespan_context(self.app):
            self.assertEqual(await self.toggle(True), {"connected": True})
            self.assertEqual(await self.toggle(True), {"connected": True})
            self.assertEqual((await self.client.get("orca/live")).json(), {"connected": True})
            second = self.client_for(create_app(self.root, "test"))
            self.assertEqual((await second.get("orca/live")).json(), {"connected": False})
            self.assertFalse((self.root / "translation-settings").exists())
            for path in ("settings", "providers", "providers?cached=true"):
                self.assertNotIn("fixture-", (await self.client.get(path)).text)
            self.assertEqual(self.ops(), ["detect", "connect"])
            normal = await self.client.post("translate", json=SELECTION)
            self.assertEqual(normal.json(), {"text": "译文"})
            self.assertNotIn("live", self.bridge.await_args.kwargs)
            stream = await self.client.post("translate?stream=true", json=SELECTION)
            self.assertEqual([json.loads(line) for line in stream.text.splitlines()],
                             [{"delta": "译文"}, {"text": "译文"}])
            self.assertEqual(self.bridge.await_args.kwargs["live"], LIVE)
            self.assertEqual(await self.toggle(False), {"connected": False})
            self.assertEqual(await self.toggle(False), {"connected": False})
        self.assertEqual(self.ops(), ["detect", "connect", "translate", "translate", "disconnect"])
        self.bridge.assert_awaited_with("disconnect", live=LIVE)

    async def test_concurrent_clicks_share_one_pairing_even_on_failure(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def delayed(op, **kwargs):
            if op == "connect":
                started.set()
                await finish.wait()
                raise HTTPException(409, "fixture-private")
            return await self.respond(op, **kwargs)

        self.bridge.side_effect = delayed
        first = asyncio.create_task(self.xiaoyi.set_live(True))
        await asyncio.wait_for(started.wait(), 2)
        second = asyncio.create_task(self.xiaoyi.set_live(True))
        await asyncio.sleep(0)
        finish.set()
        errors = await asyncio.gather(first, second, return_exceptions=True)
        for error in errors:
            self.assertIsInstance(error, HTTPException)
            self.assertNotIn("fixture-", error.detail)
        self.assertEqual(self.ops(), ["detect", "connect"])
        self.bridge.side_effect = self.respond
        await asyncio.gather(*(self.xiaoyi.set_live(True) for _ in range(4)))
        await asyncio.gather(*(self.xiaoyi.set_live(False) for _ in range(4)))
        self.assertEqual(self.ops(), ["detect", "connect", "connect", "disconnect"])

    async def test_not_available_or_invalid_pairing_does_not_activate(self):
        self.bridge.side_effect = [{"botId": "", "agentOptions": [], "unavailable": "missing"}]
        await self.toggle(True, 409)
        self.assertEqual(self.ops(), ["detect"])
        for changes in [{"endpoint": "ws://example.invalid:6768"}, {"runtimeId": ""},
                        {"credential": {"kind": "token"}}, {"pairedDeviceId": None}, {"hostPublicKeyB64": 42}]:
            with self.subTest(changes=changes):
                self.bridge.side_effect = [DETECTED, {"live": {**LIVE, **changes}}]
                self.client = self.client_for(create_app(self.root, "test"))
                await self.toggle(True, 502)
                self.assertEqual((await self.client.get("orca/live")).json(), {"connected": False})

    async def test_failed_handshake_with_pending_cleanup_does_not_grant_or_repeat(self):
        device = {key: LIVE[key] for key in ("endpoint", "pairedDeviceId")}
        self.bridge.side_effect = [DETECTED, {"pendingDisconnect": device}, {"disconnected": True}]
        await self.toggle(True, 409)
        self.assertEqual((await self.client.get("orca/live")).json(), PENDING)
        await self.toggle(True, 409)
        self.assertEqual(await self.toggle(False), {"connected": False})
        self.bridge.assert_awaited_with("disconnect", live=device)
        self.assertEqual(self.ops(), ["detect", "connect", "disconnect"])

    async def test_unconfirmed_disconnect_blocks_repairing_and_suppresses_credentials(self):
        self.bridge.side_effect = [DETECTED, {"live": LIVE}, {"disconnected": False},
                                   {"text": "译文"}, {"disconnected": True}]
        await self.toggle(True)
        failure = await self.toggle(False, 502)
        self.assertIn("撤销", failure["detail"])
        self.assertEqual((await self.client.get("orca/live")).json(), PENDING)
        await self.toggle(True, 409)
        await self.client.post("translate?stream=true", json=SELECTION)
        self.assertNotIn("live", self.bridge.await_args.kwargs)
        self.assertEqual(await self.toggle(False), {"connected": False})
        self.bridge.assert_awaited_with("disconnect", live=LIVE)
        self.assertEqual(self.ops(), ["detect", "connect", "disconnect", "translate", "disconnect"])

    async def test_live_failure_preserves_translation_and_retires_only_affected_pairing(self):
        self.bridge.side_effect = [DETECTED, {"live": LIVE}, {"text": "译文", "liveFailed": True},
                                   HTTPException(409, "fixture-private"), {"disconnected": True}]
        await self.toggle(True)
        response = await self.client.post("translate?stream=true", json=SELECTION)
        self.assertEqual(response.json(), {"text": "译文"})
        self.assertEqual((await self.client.get("orca/live")).json(), PENDING)
        self.bridge.assert_awaited_with("disconnect", live=LIVE)
        self.assertEqual(await self.toggle(False), {"connected": False})
        self.assertEqual(self.ops(), ["detect", "connect", "translate", "disconnect", "disconnect"])

    async def test_old_inflight_failure_never_revokes_replacement_connection(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def delayed(op, **kwargs):
            if op == "translate":
                started.set()
                await finish.wait()
                return {"text": "译文", "liveFailed": True}
            return await self.respond(op, **kwargs)

        self.bridge.side_effect = delayed
        await self.xiaoyi.set_live(True)
        task = asyncio.create_task(self.xiaoyi.send(self.xiaoyi.current, "translate", "paper", emit=AsyncMock()))
        await asyncio.wait_for(started.wait(), 2)
        await self.xiaoyi.set_live(False)
        await self.xiaoyi.set_live(True)
        finish.set()
        self.assertEqual(await task, "译文")
        self.assertEqual(self.xiaoyi.live_status(), {"connected": True})
        self.assertEqual(self.ops(), ["detect", "connect", "translate", "disconnect", "connect"])
        await self.xiaoyi.close_live()

    async def test_shutdown_revokes_even_if_the_pairing_caller_went_away(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def delayed(op, **kwargs):
            if op == "connect":
                started.set()
                await finish.wait()
            return await self.respond(op, **kwargs)

        self.bridge.side_effect = delayed
        async with self.app.router.lifespan_context(self.app):
            client = asyncio.create_task(self.toggle(True))
            await asyncio.wait_for(started.wait(), 2)
            client.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await client
            finish.set()
        self.assertEqual(self.ops(), ["detect", "connect", "disconnect"])
        self.bridge.assert_awaited_with("disconnect", live=LIVE)

    async def test_shutdown_is_bounded_and_skips_unused_connection(self):
        async with self.app.router.lifespan_context(self.app):
            pass
        self.bridge.assert_not_called()

        async def stuck(op, **kwargs):
            if op == "disconnect":
                await asyncio.Future()
            return await self.respond(op, **kwargs)

        self.bridge.side_effect = stuck
        with patch.object(orca, "_CLOSE_TIMEOUT", 0.03):
            async with self.app.router.lifespan_context(self.app):
                await self.toggle(True)
        self.assertEqual(self.ops(), ["detect", "connect", "disconnect"])


class LiveBridge(unittest.IsolatedAsyncioTestCase):
    async def test_bridge_uses_private_stdin_and_separate_connection_deadline(self):
        signed = (0, json.dumps({"launcher": r"C:\Program Files\Orca\orca.exe",
                                 "node": r"C:\Program Files\nodejs\node.exe"}), "")
        replies = [signed, (0, json.dumps({"live": LIVE}), ""),
                   signed, (0, '{"disconnected":true}', "")]
        with patch.dict(os.environ, {"SystemRoot": r"C:\Windows", "YY_READ_ORCA_DISABLED": "0"}), \
                patch.object(sys, "platform", "win32"), patch.object(orca_bridge, "_run", side_effect=replies) as run:
            result = await orca._bridge("connect")
            await orca._bridge("disconnect", live=result["live"])
        _, connect, _, disconnect = run.await_args_list
        self.assertEqual(connect.kwargs["timeout"], 30)
        self.assertEqual(json.loads(connect.kwargs["data"])["op"], "connect")
        self.assertNotIn("fixture-", str(disconnect.args))
        self.assertEqual(json.loads(disconnect.kwargs["data"])["live"], LIVE)
