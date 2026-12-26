"""Each direct Read form can create only its own Bot after explicit consent."""

import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, call, patch

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app  # noqa: E402
from read.orca_translate import Xiaoshi  # noqa: E402


OPTIONS = {
    "defaultAgent": "codex",
    "agents": [{
        "id": "codex", "permissions": ["ask", "auto"],
        "models": [{"id": "test-model", "label": "Test", "efforts": [{"id": "high", "label": "High"}]}],
    }],
}
FORM = {"confirm": True, "purpose": "请解释选段。"}
DEVICE = {"endpoint": "ws://127.0.0.1:6768", "pairedDeviceId": "temporary-only"}


class XiaoshiCreation(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        mock = patch("read.orca_translate._bridge", new_callable=AsyncMock)
        self.bridge = mock.start()
        self.addCleanup(mock.stop)
        with patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1"}, clear=True):
            self.app = create_app(Path(folder.name), "test-token")
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test/api/read/xiaoshi/", headers={"x-yy-read-token": "test-token"},
        )
        self.addAsyncCleanup(self.client.aclose)

    async def submit(self, body=FORM, *, action="create"):
        response = await self.client.post(action, json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def test_options_only_read_and_whitelist_public_fields(self):
        self.bridge.return_value = {
            **OPTIONS, "pendingDisconnect": True, "credential": "private",
            "agents": [{**OPTIONS["agents"][0], "debug": "private"}],
        }
        response = await self.client.get("options")
        self.assertEqual(response.json(), {**OPTIONS, "pendingDisconnect": False})
        self.bridge.assert_awaited_once_with("xiaoshi-options")
        self.bridge.return_value = {"defaultAgent": 1, "agents": [], "raw": "private"}
        response = await self.client.get("options")
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("private", response.text)

    async def test_invalid_or_unconfirmed_fields_never_reach_orca(self):
        for value in [False, "true", 1, None]:
            for path, body in [("create", {**FORM, "confirm": value}), ("create/disconnect", {"confirm": value})]:
                self.assertEqual((await self.client.post(path, json=body)).status_code, 422)
        for body in [
            {"purpose": "explain"}, {"confirm": True}, {**FORM, "name": "小释"},
            {**FORM, "purpose": "   "}, {**FORM, "purpose": "a\0b"}, {**FORM, "purpose": "x" * 1001},
            {**FORM, "agent": "../../agent"}, {**FORM, "agent": 1}, {**FORM, "model": "x" * 513},
            {**FORM, "model": " x"}, {**FORM, "effort": "x\ny"}, {**FORM, "permissionMode": "{}"},
            {**FORM, "endpoint": DEVICE["endpoint"]}, {**FORM, "op": "other"},
        ]:
            self.assertEqual((await self.client.post("create", json=body)).status_code, 422, repr(body))
        self.assertEqual((await self.client.post("create/disconnect", json={**DEVICE, "confirm": True})).status_code, 422)
        self.assertEqual((await self.client.post("create", json=FORM, headers={"x-yy-read-token": "bad"})).status_code, 403)
        self.assertEqual((await self.client.get("create")).status_code, 405)
        self.bridge.assert_not_awaited()

    async def test_xiaoyi_locks_low_and_ask_at_the_api_boundary(self):
        root = "http://test/api/read/xiaoyi/"
        body = {"purpose": "仅翻译", "confirm": True, "agent": "codex", "model": "quick"}
        for override in ({"confirm": False}, {"model": ""}, {"agent": None}, {"effort": "high"},
                         {"effort": None}, {"permissionMode": "auto"}, {"name": "小释"}):
            response = await self.client.post(root + "create", json={**body, **override})
            self.assertEqual(response.status_code, 422)
        self.bridge.assert_not_awaited()
        built_in = {"agent": "codex", "model": "quick", "botId": "",
                    "agentOptions": [{"id": "codex", "model": "quick"}]}
        self.bridge.side_effect = [
            {"agents": [], "defaultAgent": ""}, {**built_in, "botId": "already"},
            HTTPException(409, "paused"), built_in,
            {"state": "created", "pendingDisconnect": DEVICE}, {"disconnected": True},
        ]
        self.assertEqual((await self.client.get(root + "options")).json()["agents"], [])
        for state in ("existing", "unavailable", "created"):
            self.assertEqual(await self.submit(body, action=root + "create"),
                             {"state": state, "pendingDisconnect": state == "created"})
        self.assertEqual(await self.submit({"confirm": True}, action="create/disconnect"),
                         {"pendingDisconnect": False})
        self.assertEqual(await self.submit({"confirm": True}, action=root + "create/disconnect"),
                         {"pendingDisconnect": False})
        self.assertEqual(self.bridge.await_args_list, [
            call("xiaoyi-options"), call("detect"), call("detect"), call("detect"),
            call("create-xiaoyi", fields={"purpose": "仅翻译", "agent": "codex", "model": "quick",
                                           "effort": "low", "permissionMode": "ask"}, confirm=True),
            call("disconnect", live=DEVICE),
        ])

    async def test_confirmed_create_checks_fresh_status_keeps_choices_and_expires_detection(self):
        self.bridge.side_effect = [
            {"noBot": True}, {"noBot": True}, {"state": "created", "live": "private"},
            {"botId": "new", "agent": "codex", "model": "test-model",
             "agentOptions": [{"id": "codex", "model": "test-model"}]},
        ]
        self.assertEqual((await self.client.get("http://test/api/read/xiaoshi")).json()["state"], "missing")
        fields = {"purpose": FORM["purpose"], "agent": "codex", "model": "test-model",
                  "effort": "high", "permissionMode": "auto"}
        self.assertEqual(await self.submit({"confirm": True, **fields}), {"state": "created", "pendingDisconnect": False})
        self.assertEqual((await self.client.get("http://test/api/read/xiaoshi")).json()["state"], "ready")
        self.assertEqual(self.bridge.await_args_list, [
            call("detect-xiaoshi"), call("detect-xiaoshi"),
            call("create-xiaoshi", fields=fields, confirm=True), call("detect-xiaoshi"),
        ])

    async def test_existing_or_unavailable_target_never_pairs(self):
        self.bridge.side_effect = [
            {"botId": "other", "agent": "codex", "model": "m", "agentOptions": [{"id": "codex", "model": "m"}]},
            HTTPException(409, "ambiguous"),
        ]
        self.assertEqual(await self.submit(), {"state": "existing", "pendingDisconnect": False})
        self.assertEqual(await self.submit(), {"state": "unavailable", "pendingDisconnect": False})
        self.assertEqual(self.bridge.await_args_list, [call("detect-xiaoshi")] * 2)

    async def test_unknown_or_rejected_result_is_not_retried(self):
        for result, expected in [
            (HTTPException(504, "private"), "unknown"), ({"state": "unrecognized"}, "unknown"),
            ({"state": "rejected"}, "rejected"), ({"state": "existing"}, "existing"),
            ({"state": "created", "pendingDisconnect": {**DEVICE, "endpoint": "ws://invalid"}}, "unknown"),
        ]:
            self.bridge.reset_mock()
            self.bridge.side_effect = [{"noBot": True}, result]
            self.assertEqual(await self.submit({**FORM, "model": None}), {"state": expected, "pendingDisconnect": False})
            self.assertEqual(self.bridge.await_args_list, [
                call("detect-xiaoshi"), call("create-xiaoshi", fields={"purpose": FORM["purpose"]}, confirm=True),
            ])

    async def test_pending_revocation_only_uses_its_own_device_and_blocks_new_creation(self):
        self.bridge.side_effect = [
            {"noBot": True}, {"state": "created", "pendingDisconnect": {**DEVICE, "credential": "private"}},
            HTTPException(409, "offline"), HTTPException(409, "offline"), {"disconnected": True}, OPTIONS,
        ]
        self.assertEqual(await self.submit(), {"state": "created", "pendingDisconnect": True})
        self.assertEqual(await self.submit(), {"state": "unavailable", "pendingDisconnect": True})
        self.assertEqual((await self.client.get("options")).json(), {
            "defaultAgent": "", "agents": [], "pendingDisconnect": True,
        })
        self.assertEqual((await self.client.get("live")).json(), {"connected": False})
        for pending in [True, False, False]:
            self.assertEqual(await self.submit({"confirm": True}, action="create/disconnect"),
                             {"pendingDisconnect": pending})
        self.assertEqual((await self.client.get("options")).json(), {**OPTIONS, "pendingDisconnect": False})
        self.assertEqual(self.bridge.await_args_list[-3:-1], [call("disconnect", live=DEVICE)] * 2)

    async def test_concurrent_create_refused_and_closed_tab_still_finishes_and_revokes_on_exit(self):
        started, release = asyncio.Event(), asyncio.Event()

        async def run(op, **params):
            if op == "detect-xiaoshi":
                return {"noBot": True}
            if op == "create-xiaoshi":
                started.set()
                await release.wait()
                return {"state": "unknown", "pendingDisconnect": DEVICE}
            self.assertEqual((op, params), ("disconnect", {"live": DEVICE}))
            return {"disconnected": True}

        self.bridge.side_effect = run
        bot = Xiaoshi()
        task = asyncio.create_task(bot.create({"purpose": "first"}))
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        with self.assertRaises(HTTPException) as exc:
            await bot.create({"purpose": "second"})
        self.assertEqual(exc.exception.status_code, 409)
        release.set()
        await bot.close_live()
        self.assertEqual([entry.args[0] for entry in self.bridge.await_args_list],
                         ["detect-xiaoshi", "create-xiaoshi", "disconnect"])
        self.assertEqual(await bot.disconnect_creation(), {"pendingDisconnect": False})

    async def test_application_shutdown_retries_pending_revocation(self):
        self.bridge.side_effect = [{"noBot": True}, {"state": "rejected", "pendingDisconnect": DEVICE},
                                   {"disconnected": True}]
        async with self.app.router.lifespan_context(self.app):
            self.assertEqual(await self.submit(), {"state": "rejected", "pendingDisconnect": True})
        self.bridge.assert_awaited_with("disconnect", live=DEVICE)
