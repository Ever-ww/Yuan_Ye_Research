"""Check vendor wire formats locally, without credentials or outbound requests."""

import asyncio
import json
import sys
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qsl

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.provider_config import Provider, Settings, configure  # noqa: E402
from read.translation import Selection, discover, payload, translate  # noqa: E402
from read.vendors import parse_response  # noqa: E402


class TranslationNetwork(unittest.IsolatedAsyncioTestCase):
    async def test_transport_follows_service_choice_without_retry_or_redirect(self):
        real_client = httpx.AsyncClient
        routes = []

        def respond(request):
            if request.method == "GET":
                return httpx.Response(200, json={"models": [{"name": "demo"}]})
            raise httpx.ConnectError("private proxy details")

        def client(**options):
            routes.append(options["trust_env"])
            self.assertFalse(options["follow_redirects"])
            return real_client(transport=httpx.MockTransport(respond), **options)

        with patch("read.translation.httpx.AsyncClient", client):
            for uid, override, expected in [
                ("baidu", None, False), ("baidu", "system", True),
                ("google", None, True), ("google", "direct", False),
            ]:
                provider = configure(Provider(uid), Settings(
                    appId="demo" if uid == "baidu" else None, key="dummy", proxyMode=override,
                ))
                selection = Selection(provider=uid, source="auto", target="zh", text="Sample")
                with self.assertRaises(HTTPException) as error:
                    await translate(selection, {uid: provider})
                self.assertEqual(error.exception.status_code, 502)
                self.assertNotIn("private", error.exception.detail)
                self.assertIn("跟随系统代理" if expected else "直连", error.exception.detail)
                self.assertEqual(routes, [expected])
                routes.clear()

            for root in ("http://127.0.0.1:11434", "http://[::1]", "http://localhost", "https://example.org"):
                provider = configure(Provider("ollama"), Settings(url=root, proxyMode="system"), discovery=True)
                await discover(provider)
            self.assertEqual(routes, [False, False, False, True])


class VendorProtocols(unittest.TestCase):
    def setUp(self):
        self.selection = Selection(provider="", source="auto", target="zh", text="A & B", model="test-model")

    def prepare(self, uid, *, tmt=False, region=""):
        self.selection.provider = uid
        app_id = "test-id" if tmt or uid in ("youdao", "baidu", "volcengine") else ""
        settings = Settings(key="dummy", appId=app_id, region=region, models=["test-model"])
        self.provider = configure(Provider(uid), settings)
        # Fixed signatures below were computed independently with Node's crypto API.
        with patch("read.vendors.time.time", return_value=1735689600), \
                patch("read.vendors.uuid.uuid4", return_value=uuid.UUID(int=123)):
            options = payload(self.provider, self.selection)
        req = httpx.Request("POST", self.provider.url, **options)
        self.assertNotIn("dummy", str(req.url))
        self.assertNotIn(b"dummy", req.content)
        return req

    def test_google(self):
        req = self.prepare("google")
        self.assertEqual(req.headers["x-goog-api-key"], "dummy")
        self.assertEqual(json.loads(req.content), {"q": "A & B", "target": "zh-CN", "format": "text"})
        self.selection.source = "en"
        self.assertEqual(json.loads(self.prepare("google").content)["source"], "en")
        result = {"data": {"translations": [{"translatedText": "  甲和乙  "}]}}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")

    def test_microsoft(self):
        req = self.prepare("microsoft")
        self.assertEqual(req.headers["Ocp-Apim-Subscription-Key"], "dummy")
        self.assertNotIn("Ocp-Apim-Subscription-Region", req.headers)
        self.assertEqual(dict(req.url.params), {"api-version": "3.0", "to": "zh-Hans"})
        self.assertEqual(json.loads(req.content), [{"Text": "A & B"}])
        self.selection.source = "en"
        req = self.prepare("microsoft", region="eastasia")
        self.assertEqual(req.headers["Ocp-Apim-Subscription-Region"], "eastasia")
        self.assertEqual(req.url.params["from"], "en")
        self.assertEqual(parse_response(self.provider, [{"translations": [{"text": "甲和乙"}]}]), "甲和乙")

    def test_baidu_signature_uses_text_before_form_encoding(self):
        self.selection.source, self.selection.target = "ja", "fr"
        req = self.prepare("baidu")
        self.assertEqual(dict(parse_qsl(req.content.decode())), {
            "q": "A & B", "appid": "test-id", "from": "jp", "to": "fra", "salt": "123",
            "sign": "9878f5e0dcffe118b5faae2b8b6366d6",
        })
        result = {"trans_result": [{"dst": "甲"}, {"dst": "乙"}]}
        self.assertEqual(parse_response(self.provider, result), "甲\n乙")

    def test_youdao_v3_signs_excerpt_and_sends_whole_selection(self):
        self.selection.text = "0123456789x1234567890"
        req = self.prepare("youdao")
        self.assertEqual(dict(parse_qsl(req.content.decode())), {
            "q": self.selection.text, "appKey": "test-id", "from": "auto", "to": "zh-CHS",
            "salt": "00000000-0000-0000-0000-00000000007b", "signType": "v3", "curtime": "1735689600",
            "sign": "f3d608f33d7f752803b73b5932b4878f860e4e7a911553e7fbc4c8e6b1b73d14",
        })
        result = {"errorCode": "0", "translation": ["甲和乙"]}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")

    def test_tencent_signed_tmt(self):
        req = self.prepare("tencent", tmt=True)
        self.assertEqual(str(req.url), "https://tmt.tencentcloudapi.com/")
        self.assertEqual(req.content, b'{"SourceText":"A & B","Source":"auto","Target":"zh","ProjectId":0}')
        self.assertEqual(req.headers["X-TC-Timestamp"], "1735689600")
        self.assertEqual(req.headers["X-TC-Region"], "ap-guangzhou")
        self.assertEqual(req.headers["X-TC-Action"], "TextTranslate")
        self.assertEqual(req.headers["X-TC-Version"], "2018-03-21")
        self.assertEqual(req.headers["Authorization"], (
            "TC3-HMAC-SHA256 Credential=test-id/2025-01-01/tmt/tc3_request, "
            "SignedHeaders=content-type;host;x-tc-action, "
            "Signature=27aede3649cac63c8d54964674b8bb04692cc0022d580a4e487f6d9c17e9aace"
        ))
        result = {"Response": {"TargetText": "甲和乙"}}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")

    def test_tencent_tokenhub(self):
        req = self.prepare("tencent")
        self.assertEqual(str(req.url), "https://tokenhub.tencentmaas.com/v1/chat/completions")
        self.assertEqual(req.headers["Authorization"], "Bearer dummy")
        data = json.loads(req.content)
        self.assertEqual(data["model"], "hy-mt2-plus")
        self.assertEqual([m["role"] for m in data["messages"]], ["user"])
        self.assertIn("简体中文", data["messages"][0]["content"])
        self.assertTrue(data["messages"][0]["content"].endswith(self.selection.text))
        result = {"choices": [{"message": {"content": "甲和乙"}}]}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")
        for reason in ("length", "content_filter"):
            result["choices"][0]["finish_reason"] = reason
            with self.assertRaises(HTTPException) as raised:
                parse_response(self.provider, result)
            self.assertEqual(raised.exception.status_code, 422)

    def test_volcengine_signed_query_body_and_headers(self):
        req = self.prepare("volcengine")
        self.assertEqual(req.url.raw_path, b"/?Action=TranslateText&Version=2020-06-01")
        self.assertEqual(req.content, b'{"TargetLanguage":"zh","TextList":["A & B"]}')
        self.assertEqual(req.headers["X-Date"], "20250101T000000Z")
        self.assertEqual(req.headers["X-Content-Sha256"],
                         "4912176aeb2d30bf8a38f3b4927abaa719f92cab0e91f495962bc28d38ebb9f5")
        self.assertEqual(req.headers["Authorization"], (
            "HMAC-SHA256 Credential=test-id/20250101/cn-north-1/translate/request, "
            "SignedHeaders=content-type;host;x-content-sha256;x-date, "
            "Signature=7e6211e868dbef80a32a9fe57e283984d57b7989b3f913f82239ed727aab61c1"
        ))
        result = {"TranslationList": [{"Translation": "甲和乙"}]}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")

    def test_claude_messages(self):
        req = self.prepare("claude")
        self.assertEqual(req.headers["x-api-key"], "dummy")
        self.assertEqual(req.headers["anthropic-version"], "2023-06-01")
        data = json.loads(req.content)
        self.assertEqual(data["model"], "test-model")
        self.assertIn("Simplified Chinese", data["system"])
        self.assertGreater(data["max_tokens"], 0)
        self.assertEqual([m["role"] for m in data["messages"]], ["user"])
        prompt, passage = data["messages"][0]["content"].split("\n")
        self.assertIn("Simplified Chinese", prompt)
        self.assertIn(prompt, data["system"])
        self.assertEqual(json.loads(passage), {"passage": "A & B"})
        result = {"content": [{"type": "thinking"}, {"type": "text", "text": "甲和乙"}]}
        self.assertEqual(parse_response(self.provider, result), "甲和乙")
        self.selection.model = "not-allowed"
        with patch("read.translation.send") as send, self.assertRaises(HTTPException) as raised:
            asyncio.run(translate(self.selection, {"claude": self.provider}))
        self.assertEqual(raised.exception.status_code, 422)
        send.assert_not_called()

    def test_limits(self):
        self.selection.text = "译" * 2001
        for uid in ("baidu", "tencent"):
            with self.subTest(uid=uid):
                with self.assertRaises(HTTPException) as raised:
                    self.prepare(uid, tmt=uid == "tencent")
                self.assertEqual(raised.exception.status_code, 422)

    def test_http_200_errors_hide_untrusted_details(self):
        for uid, result, status in (
            ("baidu", {"error_code": "54003", "error_msg": "dummy"}, 429),
            ("youdao", {"errorCode": 102}, 422),
            ("tencent", {"Response": {"Error": {"Code": "AuthFailure", "Message": "dummy"}}}, 502),
            ("volcengine", {"ResponseMetadata": {"Error": {"Code": "dummy"}}}, 502),
            ("claude", {"content": [{"type": "text", "text": "dummy"}], "stop_reason": "max_tokens"}, 422),
            ("claude", {"content": [{"type": "text", "text": "dummy"}], "stop_reason": "refusal"}, 422),
        ):
            with self.subTest(uid=uid):
                self.prepare(uid, tmt=uid == "tencent")
                with self.assertRaises(HTTPException) as raised:
                    parse_response(self.provider, result)
                self.assertEqual(raised.exception.status_code, status)
                self.assertNotIn("dummy", raised.exception.detail)

    def test_bad_translation(self):
        for uid, result in (
            ("microsoft", []),
            ("claude", {"content": [{"type": "text", "text": "  "}]}),
            ("youdao", {"errorCode": "0", "translation": "dummy"}),
            ("volcengine", {"ResponseMetadata": None}),
        ):
            with self.subTest(uid=uid), patch("read.translation.send", return_value=result):
                self.prepare(uid)
                with self.assertRaises(HTTPException) as raised:
                    asyncio.run(translate(self.selection, {uid: self.provider}))
                self.assertEqual(raised.exception.status_code, 502)
                self.assertNotIn("dummy", raised.exception.detail)
