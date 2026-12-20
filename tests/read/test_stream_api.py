"""Read translation over raw ASGI. No HTTP server, Orca process, account or network."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.api import create_app  # noqa: E402


class Upstream(httpx.AsyncByteStream):
    """Keep the upstream open until the test observes the first downstream body."""

    def __init__(self, *, fail=False):
        self.fail = fail
        self.release = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.closed = asyncio.Event()

    async def __aiter__(self):
        yield b'data: {"choices":[{"delta":{"reasoning_content":"private","content":"<thi"}}]}\n\n'
        yield b'data: {"choices":[{"delta":{"content":"nk>private</think>first"}}]}\n\n'
        try:
            await self.release.wait()
        except asyncio.CancelledError:
            self.cancelled.set()
            raise
        if self.fail:
            raise httpx.ReadError("private upstream failure")
        yield b'data: {"choices":[{"delta":{"content":" second"}}]}\n\ndata: [DONE]\n\n'

    async def aclose(self):
        self.closed.set()


class TranslationStreamAPI(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        with patch.dict(os.environ, {
            "YY_READ_ORCA_DISABLED": "1",
            "YY_READ_OPENAI_URL": "https://example.invalid/v1",
            "YY_READ_OPENAI_MODELS": "demo",
            "YY_READ_OPENAI_KEY": "fixture",
            "YY_READ_LIBRE_URL": "http://127.0.0.1:5000",
        }, clear=True):
            self.app = create_app(Path(folder.name), "test")
        self.requests = []
        client = httpx.AsyncClient

        def upstream(request):
            self.requests.append(json.loads(request.content))
            return self.response

        transport = httpx.MockTransport(upstream)
        fixture = patch("read.translation.httpx.AsyncClient", lambda **kw: client(transport=transport, **kw))
        fixture.start()
        self.addCleanup(fixture.stop)

    async def start(self, provider="openai", query=b"stream=true", token=b"test"):
        # Use the same HTTP ASGI version as the local Uvicorn worker. ASGITransport
        # buffers the entire body, which would conceal a regression in early delivery.
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
            "method": "POST", "scheme": "http", "http_version": "1.1",
            "path": "/api/read/translate", "query_string": query,
            "headers": [(b"x-yy-read-token", token), (b"content-type", b"application/json")],
        }
        selection = {"provider": provider, "source": "en", "target": "zh", "text": "source"}
        if provider == "openai":
            selection["model"] = "demo"
        self.incoming, self.outgoing = asyncio.Queue(), asyncio.Queue()
        await self.incoming.put({"type": "http.request", "body": json.dumps(selection).encode()})
        self.serving = asyncio.create_task(self.app(scope, self.incoming.get, self.outgoing.put))
        self.addAsyncCleanup(self.stop, self.serving)
        start = await asyncio.wait_for(self.outgoing.get(), 3)
        self.assertEqual(start["type"], "http.response.start")
        headers = dict(start["headers"])
        return start["status"], headers[b"content-type"].split(b";")[0]

    async def stop(self, task):
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def chunk(self):
        event = await asyncio.wait_for(self.outgoing.get(), 3)
        self.assertEqual(event["type"], "http.response.body")
        self.assertNotIn(b"private", event["body"])
        return event

    async def remaining(self):
        data = bytearray()
        while True:
            event = await self.chunk()
            data.extend(event["body"])
            if not event.get("more_body", False):
                break
        await asyncio.wait_for(self.serving, 3)
        return [json.loads(line) for line in data.splitlines()]

    async def test_visible_delta_arrives_before_upstream_finishes_then_final_text(self):
        body = Upstream()
        self.response = httpx.Response(200, stream=body)
        self.assertEqual(await self.start(), (200, b"application/x-ndjson"))
        first = await self.chunk()
        self.assertTrue(first["more_body"])
        self.assertEqual(json.loads(first["body"]), {"delta": "first"})
        self.assertFalse(body.closed.is_set())
        self.assertFalse(self.serving.done())
        body.release.set()
        self.assertEqual(await self.remaining(), [{"delta": " second"}, {"text": "first second"}])
        self.assertTrue(body.closed.is_set())
        self.assertTrue(self.requests[0]["stream"])

    async def test_failure_after_partial_output_is_a_sanitized_terminal_frame(self):
        body = Upstream(fail=True)
        self.response = httpx.Response(200, stream=body)
        self.assertEqual(await self.start(), (200, b"application/x-ndjson"))
        self.assertEqual(json.loads((await self.chunk())["body"]), {"delta": "first"})
        body.release.set()
        [failure] = await self.remaining()
        self.assertEqual(set(failure), {"detail", "status"})
        self.assertEqual(failure["status"], 502)
        self.assertTrue(failure["detail"])
        self.assertEqual(len(self.requests), 1)

    async def test_disconnect_during_stream_cancels_the_upstream_read(self):
        body = Upstream()
        self.response = httpx.Response(200, stream=body)
        await self.start()
        self.assertEqual(json.loads((await self.chunk())["body"]), {"delta": "first"})
        await self.incoming.put({"type": "http.disconnect"})
        await asyncio.wait_for(self.serving, 3)
        await asyncio.wait_for(body.cancelled.wait(), 3)
        await asyncio.wait_for(body.closed.wait(), 3)
        self.assertEqual(len(self.requests), 1)

    async def test_engine_and_legacy_model_requests_still_return_single_json(self):
        self.response = httpx.Response(200, json={"translatedText": "译文"})
        self.assertEqual(await self.start("libretranslate"), (200, b"application/json"))
        self.assertEqual(await self.remaining(), [{"text": "译文"}])
        self.assertNotIn("stream", self.requests[-1])
        self.response = httpx.Response(200, json={"choices": [{"message": {
            "reasoning": "private", "content": "<think>private</think>译文",
        }}]})
        self.assertEqual(await self.start(query=b""), (200, b"application/json"))
        self.assertEqual(await self.remaining(), [{"text": "译文"}])
        self.assertFalse(self.requests[-1]["stream"])

    async def test_invalid_token_never_reaches_upstream(self):
        self.assertEqual(await self.start(token=b"invalid"), (403, b"application/json"))
        [error] = await self.remaining()
        self.assertIn("detail", error)
        self.assertEqual(self.requests, [])
