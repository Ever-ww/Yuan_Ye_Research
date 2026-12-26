"""Read settings API integration without real credentials or network traffic."""

import asyncio
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))

from read.api import create_app
from read.provider_config import _protect


class SettingsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        offline = patch.dict(os.environ, YY_READ_ORCA_DISABLED="1")
        offline.start()
        self.addCleanup(offline.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.client = self.start()

    def start(self, **env):
        with patch.dict(os.environ):
            for name in list(os.environ):
                if name.startswith("YY_READ_"):
                    del os.environ[name]
            os.environ.update(env)
            app = create_app(self.root, "test")
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                   headers={"x-yy-read-token": "test"}, base_url="http://test/api/read/")
        self.addAsyncCleanup(client.aclose)
        return client

    async def settings(self):
        res = await self.client.get("settings")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers.get("cache-control"), "no-store")
        return {item["id"]: item for item in res.json()}

    async def post(self, path, status=200, **fields):
        res = await self.client.post("providers/" + path, json=fields)
        self.assertEqual(res.status_code, status, res.text)
        self.assertNotIn("fixture-secret", res.text)
        return res.json()

    async def test_defaults_auth_validation(self):
        res = await self.client.get("settings", headers={"x-yy-read-token": "invalid"})
        self.assertEqual(res.status_code, 403)
        settings = await self.settings()
        self.assertEqual([s["kind"] for s in settings.values()], ["engine"] * 8 + ["llm"] * 4)
        self.assertFalse(any(s["configured"] for s in settings.values()))
        await self.post("unknown/save", 404)
        await self.post("google/save", 422, key=["fixture-secret"])
        await self.post("google/save", 422, key="fixture-secret", url="https://example.org")
        await self.post("baidu/save", 422, key="fixture-secret")
        await self.post("openai/save", 422, key="fixture-secret")
        for url in ("http://example.org", "https://a:b@example.org", "https://example.org?key=fixture-secret"):
            await self.post("libretranslate/save", 422, url=url)

    async def test_proxy_defaults_and_validation(self):
        settings = await self.settings()
        orca = settings.pop("orca")
        self.assertIsNone(orca.get("proxyMode"))
        for uid, entry in settings.items():
            expected = "direct" if uid in {"baidu", "tencent", "youdao", "volcengine"} else "system"
            self.assertEqual(entry["defaultProxyMode"], expected, uid)
            self.assertEqual(entry["proxyMode"], expected, uid)
        await self.post("google/save", 422, key="fixture-secret", proxyMode="http://example.org")
        await self.post("orca/save", 422, agent="codex", models=["default"], proxyMode="direct")

    async def test_cached_providers_never_probe_and_only_flag_orca(self):
        info = {"botId": "native-id", "agent": "claude", "model": "sonnet",
                "agentOptions": [{"id": "claude", "model": "sonnet"}]}
        path = "providers?cached=true"
        with patch("read.orca_translate._bridge", return_value=info) as bridge, patch(
            "read.orca_translate.monotonic", return_value=100,
        ) as clock:
            denied = await self.client.get(path, headers={"x-yy-read-token": "invalid"})
            self.assertEqual(denied.status_code, 403)
            cold = await self.client.get(path)
            self.assertEqual(cold.status_code, 200)
            self.assertEqual(cold.headers["cache-control"], "no-store")
            self.assertEqual([p["id"] for p in cold.json() if "needsProbe" in p], ["orca"])
            providers = {p["id"]: p for p in cold.json()}
            self.assertIs(providers["orca"]["needsProbe"], True)
            self.assertFalse(providers["orca"]["configured"])
            self.assertFalse(providers["deepl"]["configured"])
            bridge.assert_not_called()

            await self.post("deepl/save", key="fixture-secret")
            normal = (await self.client.get("providers")).json()
            self.assertTrue(all("needsProbe" not in p for p in normal))
            self.assertNotIn("needsProbe", (await self.settings())["orca"])
            bridge.assert_awaited_once_with("detect")
            for now, stale in [(129, False), (130, True)]:
                clock.return_value = now
                res = await self.client.get(path)
                self.assertNotIn("native-id", res.text)
                self.assertNotIn("fixture-secret", res.text)
                entries = res.json()
                current = {p["id"]: p for p in entries}
                self.assertTrue(current["deepl"]["configured"])
                self.assertEqual(current["orca"]["botMode"], "native")
                self.assertIs(current["orca"].pop("needsProbe"), stale)
                self.assertEqual(entries, normal)
            bridge.assert_awaited_once()
            self.assertEqual((await self.client.get("providers?cached=false")).json(), normal)
            self.assertEqual(bridge.await_count, 2)

    async def test_cached_providers_do_not_wait_for_an_inflight_probe(self):
        probing, release = asyncio.Event(), asyncio.Event()

        async def slow_probe(*args, **kwargs):
            probing.set()
            await release.wait()
            return {"botId": "", "agentOptions": [], "unavailable": "missing"}

        with patch("read.orca_translate._bridge", side_effect=slow_probe) as bridge:
            pending = asyncio.create_task(self.client.get("providers"))
            try:
                await asyncio.wait_for(probing.wait(), timeout=2)
                cached = await asyncio.wait_for(self.client.get("providers?cached=true"), timeout=2)
                local = await asyncio.wait_for(self.client.get("settings?cached=true"), timeout=2)
                self.assertEqual(local.status_code, 200)
                forms = {item["id"]: item for item in local.json()}
                self.assertEqual(set(forms), {item["id"] for item in cached.json()})
                self.assertEqual(forms["google"]["proxyMode"], "system")
                self.assertIs(forms["orca"]["needsProbe"], True)
                self.assertNotIn("key", forms["google"])
                self.assertFalse(pending.done())
                self.assertIs(next(p for p in cached.json() if p["id"] == "orca")["needsProbe"], True)
                bridge.assert_awaited_once_with("detect")
            finally:
                release.set()
                await pending
            fresh = (await self.client.get("providers?cached=true")).json()
            self.assertIs(next(p for p in fresh if p["id"] == "orca")["needsProbe"], False)
            bridge.assert_awaited_once()

    async def test_proxy_change_retains_legacy_credentials_and_is_per_provider(self):
        # An existing installation has a protected record without a routing preference.
        path = self.root / "translation-settings" / "baidu.dat"
        path.parent.mkdir(exist_ok=True)
        legacy = {"id": "baidu", "revision": "old", "fields": {"appId": "demo", "key": "fixture-secret", "agent": ""}}
        path.write_bytes(_protect(json.dumps(legacy).encode(), True))
        self.client = self.start()
        original = (await self.settings())["baidu"]
        self.assertTrue(original["configured"])
        self.assertEqual(original["proxyMode"], "direct")
        saved = await self.post("baidu/save", proxyMode="system", revision=original["revision"])
        self.assertNotEqual(saved["revision"], original["revision"])
        self.client = self.start()
        settings = await self.settings()
        self.assertEqual(settings["baidu"]["proxyMode"], "system")
        self.assertEqual(settings["baidu"]["defaultProxyMode"], "direct")
        self.assertEqual(settings["youdao"]["proxyMode"], "direct")
        with patch("read.translation.send", new=AsyncMock(return_value={"trans_result": [{"dst": "样例"}]})) as mock:
            result = await self.client.post("translate", json={
                "provider": "baidu", "revision": saved["revision"], "text": "Sample", "source": "en", "target": "zh",
            })
            self.assertEqual(result.json(), {"text": "样例"})
            provider = mock.await_args.args[0]
            self.assertEqual((provider.app_id, provider.key), ("demo", "fixture-secret"))
            self.assertEqual(provider.settings()["proxyMode"], "system")
        restored = await self.post("baidu/clear", revision=saved["revision"])
        self.assertEqual(restored["proxyMode"], "direct")

    async def test_persistence_revisions_clear_and_inherited_settings(self):
        self.client = self.start(YY_READ_DEEPL_KEY="fixture-secret-old")
        inherited = (await self.settings())["deepl"]
        self.assertEqual(inherited["origin"], "environment")
        saved = await self.post("deepl/save", key="fixture-secret", revision=inherited["revision"])
        self.assertTrue(saved["hasKey"])
        self.assertNotIn("key", saved)
        self.assertNotEqual(inherited["revision"], saved["revision"])
        path = self.root / "translation-settings" / "deepl.dat"
        if os.name == "nt":
            self.assertNotIn(b"fixture-secret", path.read_bytes())
        else:
            self.assertEqual(path.stat().st_mode & 0o077, 0)
        self.client = self.start(YY_READ_DEEPL_KEY="fixture-secret-old")
        self.assertEqual(saved, (await self.settings())["deepl"])
        res = await self.client.get("providers")
        self.assertNotIn("fixture-secret", res.text)
        self.assertNotIn("url", res.json()[1])
        await self.post("deepl/save", 409, revision=inherited["revision"])
        await self.post("deepl/clear", 409, revision=inherited["revision"])
        res = await self.client.post("translate", json={
            "provider": "deepl", "revision": inherited["revision"], "text": "Sample", "source": "en", "target": "zh",
        })
        self.assertEqual(res.status_code, 409)
        cleared = await self.post("deepl/clear", revision=saved["revision"])
        self.assertEqual(cleared["origin"], "environment")
        self.assertFalse(path.exists())

    async def test_credentials_are_bound_to_service(self):
        await self.post("openai/save", key="fixture-secret", models=["one"])
        updated = await self.post("openai/save", models=["two", "two"])
        self.assertEqual(updated["models"], ["two"])
        self.assertTrue(updated["hasKey"])
        for action in ("discover", "test", "save"):
            await self.post("openai/" + action, 422, url="https://example.org/v1")
        await self.post("tencent/save", key="fixture-secret")
        await self.post("tencent/test", 422, appId="test-id")
        await self.post("tencent/save", key="other", appId="test-id")
        await self.post("tencent/test", 422, appId="")

    async def test_discover_and_sample_do_not_save(self):
        results = [{"data": [{"id": "demo"}]}, {"content": [{"type": "text", "text": "研究论文"}]}]
        with patch("read.translation.send", new=AsyncMock(side_effect=results)) as mock:
            models = await self.post("claude/discover", key="fixture-secret", proxyMode="direct")
            result = await self.post("claude/test", key="fixture-secret", proxyMode="direct", **models)
            self.assertEqual([call.args[0].settings()["proxyMode"] for call in mock.await_args_list],
                             ["direct", "direct"])
            self.assertEqual(result, {"text": "研究论文"})
            self.assertEqual(mock.await_args_list[0].args[1:], ("GET", "https://api.anthropic.com/v1/models"))
            messages = mock.await_args.kwargs["json"]["messages"]
            self.assertEqual([m["role"] for m in messages], ["user"])
            prompt, passage = messages[0]["content"].split("\n")
            self.assertIn("from en into Simplified Chinese", prompt)
            self.assertEqual(json.loads(passage), {"passage": "Research paper"})
        claude = (await self.settings())["claude"]
        self.assertFalse(claude["configured"])
        self.assertEqual(claude["proxyMode"], "system")
        await self.post("orca/discover", 422)
        await self.post("orca/save", 422, agent="other", models=["default"])
        await self.post("orca/save", 422, botId="foreign")
        await self.post("orca/save", 422, agent="codex", models=["default"])
        await self.post("orca/clear", 422)

    async def test_reading_context_is_validated_and_closed_without_affecting_samples(self):
        data = io.BytesIO()
        writer = PdfWriter()
        writer.add_blank_page(width=120, height=120)
        writer.write(data)
        paper = await self.client.post("files", files={"file": ("private.pdf", data.getvalue())})
        self.assertEqual(paper.status_code, 201, paper.text)
        context = {"paperId": paper.json()["id"], "contextId": "c" * 32}
        provider = await self.post("ollama/save", models=["demo"])
        request = {**context, "provider": "ollama", "model": "demo", "text": "first",
                   "revision": provider["revision"], "source": "en", "target": "zh"}
        with patch("read.translation.send", return_value={"message": {"content": "译文"}}) as mock:
            missing = await self.client.post("translate", json={**request, "paperId": "0" * 32})
            self.assertEqual(missing.status_code, 404)
            mock.assert_not_called()
            first = await self.client.post("translate", json=request)
            self.assertEqual(first.json(), {"text": "译文"})
            await self.post("ollama/test", revision=provider["revision"])
            sample = mock.await_args.kwargs["json"]["messages"]
            self.assertEqual(len(sample), 2)
            self.assertIn("Research paper", sample[-1]["content"])
            self.assertNotIn("first", sample[-1]["content"])
            second = await self.client.post("translate", json={**request, "text": "second"})
            self.assertEqual(second.status_code, 200)
            turns = mock.await_args.kwargs["json"]["messages"]
            self.assertEqual(len(turns), 4)
            self.assertIn("first", turns[1]["content"])
            self.assertNotIn("private.pdf", json.dumps(turns))
            closed = await self.client.post("translation-context/close", json=context)
            self.assertEqual(closed.status_code, 200)
            await self.client.post("translate", json=request)
            self.assertEqual(len(mock.await_args.kwargs["json"]["messages"]), 2)

    async def test_same_paper_reuses_orca_chat_after_rename_close_language_change_and_restart(self):
        pdf = io.BytesIO()
        writer = PdfWriter()
        writer.add_blank_page(width=120, height=120)
        writer.write(pdf)
        item = await self.client.post("files", files={"file": ("sensitive-title.pdf", pdf.getvalue())})
        uid = item.json()["id"]
        context = {"paperId": uid, "contextId": "a" * 32}
        request = {**context, "provider": "orca", "model": "demo", "source": "auto",
                   "target": "zh", "text": "private-paper-text"}
        detected = {"botId": "native-id", "agent": "codex", "model": "demo",
                    "agentOptions": [{"id": "codex", "model": "demo"}]}
        chat = {"id": "only-chat", "lastTurn": "a" * 64}
        outstanding = {**chat, "requestId": "req", "promptHash": "b" * 64}

        async def simulate(op, **kwargs):
            if op == "detect":
                return detected
            self.assertEqual(op, "translate")
            self.assertNotIn("sensitive-title", kwargs["instruction"])
            calls.append(kwargs["paperChat"])
            if len(calls) == 2:
                kwargs["turn"].record({**outstanding, "ignored": "never-persist"})
                raise HTTPException(504, "test timeout")
            return {"text": "private-translation", "paperChat": chat}

        calls = []
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), patch(
                "read.orca_translate._bridge", side_effect=simulate):
            first = await self.client.post("translate?stream=true", json=request)
            self.assertEqual(first.json(), {"text": "private-translation"})
            await self.client.post("translation-context/close", json=context)
            renamed = await self.client.patch("items/" + uid, json={"name": "renamed"})
            self.assertEqual(renamed.status_code, 200)
            self.client = self.start()
            next_request = {**request, "source": "en", "target": "fr", "contextId": "c" * 32}
            self.assertEqual((await self.client.post("translate", json=next_request)).status_code, 504)
            self.client = self.start()
            recovered = await self.client.post("translate", json=next_request)
            self.assertEqual(recovered.json(), first.json())
            self.assertEqual(calls, [None, chat, outstanding])
            self.assertNotIn("only-chat", (await self.client.get("items")).text)
        db = (self.root / "library.sqlite3").read_bytes()
        for value in (b"private-paper-text", b"private-translation", b"never-persist"):
            self.assertNotIn(value, db)

    async def test_orca_is_automatic_and_test_only_sends_a_fixed_sample(self):
        info = {"botId": "", "agent": "claude", "model": "sonnet",
                "agentOptions": [{"id": "claude", "model": "sonnet"}]}
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), patch(
            "read.orca_translate._bridge",
            side_effect=[info, {**info, "botId": "native-id"}, {"text": "研究论文"}],
        ) as bridge:
            initial = (await self.settings())["orca"]
            self.assertEqual(initial["botMode"], "builtin")
            self.assertTrue(initial["configured"])
            bridge.assert_awaited_once_with("detect")
            config = await self.post("orca/save", revision=initial["revision"])
            self.assertEqual(config["botMode"], "native")
            self.assertNotIn("native-id", json.dumps(config))
            await self.post("orca/test", 409, revision=initial["revision"])
            result = await self.post("orca/test", revision=config["revision"])
            self.assertEqual(result, {"text": "研究论文"})
            self.assertEqual(bridge.await_count, 3)
            self.assertEqual(bridge.await_args.kwargs["botId"], "native-id")
            self.assertEqual(bridge.await_args.kwargs["agent"], "claude")
            self.assertEqual(bridge.await_args.kwargs["model"], "sonnet")
            self.assertEqual(bridge.await_args.kwargs["text"], "Research paper")
        self.assertFalse(config["local"])
        self.assertFalse(config["hasKey"])

    async def test_orca_ignores_legacy_override_and_follows_native_bot_after_restart(self):
        record = self.root / "translation-settings" / "orca.dat"
        record.parent.mkdir(exist_ok=True)
        legacy = _protect(json.dumps({"id": "orca", "agentOverride": "copilot"}).encode(), True)
        record.write_bytes(legacy)
        self.client = self.start()
        options = [{"id": "copilot", "model": "model-a"}, {"id": "claude", "model": "sonnet"}]
        native = {"botId": "native", "agentOptions": options, "agent": "claude", "model": "sonnet"}
        with patch.dict(os.environ, LOCALAPPDATA=str(self.root)), patch(
            "read.orca_translate._bridge", side_effect=[native, {"text": "译文"}, native],
        ) as bridge:
            first = (await self.settings())["orca"]
            self.assertEqual(first["agent"], "claude")
            self.assertEqual(first["models"], ["sonnet"])
            self.assertEqual(first["origin"], "default")
            bridge.assert_awaited_once_with("detect")
            for path in ["settings", "providers", "providers?cached=true"]:
                entry = next(p for p in (await self.client.get(path)).json() if p["id"] == "orca")
                self.assertNotIn("agentOptions", entry)
                self.assertNotIn("agentOverride", entry)
            for path in ["orca/save", "orca/test"]:
                for rejected in [None, "", "unknown", "../local", "copilot", "claude"]:
                    await self.post(path, 422, agent=rejected, revision=first["revision"])
                await self.post(path, 422, models=["model-a"], revision=first["revision"])
            await self.post("orca/clear", 422)
            wrong_model = await self.client.post("translate", json={
                "provider": "orca", "revision": first["revision"], "model": "model-a",
                "source": "en", "target": "zh", "text": "Sample",
            })
            self.assertEqual(wrong_model.status_code, 422)
            self.assertIn("Orca", wrong_model.json()["detail"])
            bridge.assert_awaited_once()
            await self.post("orca/test", revision=first["revision"])
            self.assertNotIn("agentOverride", bridge.await_args.kwargs)
            self.assertEqual(bridge.await_args.kwargs["agent"], "claude")
            self.assertEqual(bridge.await_args.kwargs["model"], "sonnet")
            self.client = self.start()
            loaded = (await self.settings())["orca"]
            self.assertEqual(loaded["agent"], "claude")
            bridge.assert_awaited_with("detect")
            self.assertEqual(record.read_bytes(), legacy)

    async def test_orca_recheck_follows_new_default_without_substitution_or_saving(self):
        choices = [{"id": "copilot", "model": "default"}]
        with patch("read.orca_translate._bridge", side_effect=[
            {"botId": "", "agentOptions": choices, "unavailable": "chat"},
            {"botId": "", "agentOptions": choices, "unavailable": "missing"},
            {"botId": "", "agentOptions": choices, "agent": "copilot", "model": "default"},
        ]) as bridge:
            first = (await self.settings())["orca"]
            await self.post("orca/save", 422, agent="copilot", revision=first["revision"])
            second = await self.post("orca/save", revision=first["revision"])
            for unavailable in (first, second):
                self.assertFalse(unavailable["configured"])
                self.assertIn("在 Orca 中", unavailable["botHint"])
                self.assertNotIn("在 Read 中选择", unavailable["botHint"])
            detected = await self.post("orca/save")
            self.assertEqual(detected["botMode"], "builtin")
            self.assertEqual(detected["agent"], "copilot")
            self.assertEqual(detected["models"], ["default"])
            await self.post("orca/save", 409, revision=second["revision"])
            self.assertEqual([c.args for c in bridge.await_args_list], [("detect",)] * 3)
            self.assertTrue(all(not c.kwargs for c in bridge.await_args_list))
            self.assertFalse((self.root / "translation-settings" / "orca.dat").exists())

    async def test_cloud_models_require_confirmation_even_on_local_ollama(self):
        for model in ["demo:cloud", "demo:4b-cloud", "demo-cloud:latest"]:
            config = await self.post("ollama/save", models=[model])
            self.assertFalse(config["local"])

    async def test_unreadable_record_disables_only_affected_service(self):
        self.client = self.start(YY_READ_DEEPL_KEY="fixture-secret")
        await self.post("deepl/save", key="fixture-secret-new")
        await self.post("ollama/save", models=["demo"])
        (self.root / "translation-settings" / "deepl.dat").write_bytes(b"invalid")
        settings = await self.settings()
        self.assertFalse(settings["deepl"]["configured"])
        self.assertFalse(settings["deepl"]["hasKey"])
        self.assertTrue(settings["ollama"]["configured"])
