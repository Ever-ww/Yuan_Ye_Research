"""Exercise the actual httpx streaming path with in-memory transports only."""

import asyncio
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from yy.visible_text import VisibleText, visible_text  # noqa: E402
from read.http_stream import MAX_RESPONSE_BYTES  # noqa: E402
from read.provider_config import Provider  # noqa: E402
from read.translation import Selection, TranslationContexts, payload, translate  # noqa: E402


def sse(data):
    return ("data: " + json.dumps(data, ensure_ascii=False) + "\r\n\r\n").encode()


def openai(text="", **extra):
    return sse({"choices": [{"index": 0, "delta": {"content": text, **extra}}]})


class Body(httpx.AsyncByteStream):
    def __init__(self, *chunks):
        self.chunks = chunks
        self.closed = False

    async def __aiter__(self):
        for chunk in self.chunks:
            if isinstance(chunk, asyncio.Event):
                await chunk.wait()
            else:
                yield chunk

    async def aclose(self):
        self.closed = True


class ModelStream(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.requests = []
        self.parts = []
        self.received = asyncio.Event()
        self.contexts = TranslationContexts()
        self.services = {uid: Provider(uid, url="https://example.invalid", models=["demo"], revision="test")
                         for uid in ("openai", "claude", "ollama", "libretranslate", "orca")}
        real_client = httpx.AsyncClient

        def serve(request):
            self.requests.append(json.loads(request.content))
            return self.response

        def client(**kwargs):
            self.assertFalse(kwargs["follow_redirects"])
            return real_client(transport=httpx.MockTransport(serve), **kwargs)

        transport = patch("read.translation.httpx.AsyncClient", client)
        transport.start()
        self.addCleanup(transport.stop)

    async def emit(self, delta):
        self.parts.append(delta)
        self.received.set()

    async def submit(self, uid="openai", text="passage", *, stream=True, xiaoyi=None):
        request = Selection(provider=uid, model="demo", source="en", target="zh", text=text,
                            paperId="a" * 32, contextId="b" * 32)
        return await translate(request, self.services, xiaoyi, self.contexts, emit=self.emit if stream else None)

    async def test_openai_stream_emits_before_eof_and_keeps_only_safe_history(self):
        finish = asyncio.Event()
        data = (b": ping\r\n\r\n" + openai(None, reasoning_content="private") + openai("<thi")
                + openai("nk>private</th") + openai("ink>论") + openai("文", reasoning="private"))
        # Split even the UTF-8 characters and the SSE line endings over separate reads.
        body = Body(*(bytes([c]) for c in data), finish, openai("。"), b"data: [DONE]\n\n")
        self.response = httpx.Response(200, stream=body)
        task = asyncio.create_task(self.submit())
        try:
            await asyncio.wait_for(self.received.wait(), timeout=2)
            self.assertFalse(task.done())
            self.assertEqual(self.parts, ["论", "文"])
        finally:
            finish.set()
        self.assertEqual(await task, "论文。")
        self.assertTrue(body.closed)
        self.assertEqual(self.parts, ["论", "文", "。"])
        self.assertTrue(self.requests[0]["stream"])
        self.response = httpx.Response(200, json={"choices": [{"message": {"content": "后续"}}]})
        await self.submit(text="next")
        messages = self.requests[-1]["messages"]
        self.assertNotIn("private", json.dumps(messages))
        self.assertEqual(messages[-2], {"role": "assistant", "content": "论文。"})
        self.assertIn("without reasoning", messages[-1]["content"])

    async def test_claude_sse_and_ollama_ndjson(self):
        self.response = httpx.Response(200, stream=Body(
            b"event: message_start\n", sse({"type": "message_start"}),
            sse({"type": "content_block_start", "content_block": {"type": "thinking", "thinking": "private"}}),
            sse({"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "private"}}),
            sse({"type": "content_block_start", "content_block": {"type": "text", "text": ""}}),
            sse({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "论文"}}),
            sse({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "。"}}),
            sse({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
            sse({"type": "message_stop"}),
        ))
        self.assertEqual(await self.submit("claude"), "论文。")
        self.assertEqual(self.parts, ["论文", "。"])
        self.parts.clear()
        self.response = httpx.Response(200, stream=Body(
            b'{"message":{"thinking":"private","content":""},"done":false}\n',
            b'{"message":{"content":"first "},"done":false}\n{"message":',
            b'{"content":"second"},"done":true,"done_reason":"stop"}',
        ))
        self.assertEqual(await self.submit("ollama"), "first second")
        self.assertEqual(self.parts, ["first ", "second"])
        self.assertTrue(all(request["stream"] for request in self.requests))

    async def test_plain_json_with_or_without_streaming_drops_reasoning(self):
        content = "<think>private</think>译文"
        for uid, data in [
            ("openai", {"choices": [{"message": {"reasoning": "private", "content": content}}]}),
            ("claude", {"content": [{"type": "thinking", "thinking": "private"},
                                    {"type": "text", "text": content}]}),
            ("ollama", {"message": {"thinking": "private", "content": content}, "done": True}),
        ]:
            for stream in (True, False):
                with self.subTest(uid=uid, stream=stream):
                    self.parts.clear()
                    self.response = httpx.Response(200, content=json.dumps(data, indent=2))
                    self.assertEqual(await self.submit(uid, stream=stream), "译文")
                    self.assertEqual(self.parts, ["译文"] if stream else [])
                    self.assertEqual(bool(self.requests[-1].get("stream")), stream)
                    self.assertNotIn("private", json.dumps(self.requests[-1]))

    async def test_bad_streams_never_retry_or_commit_partial_replies(self):
        for uid, data in [
            ("openai", openai("partial")),
            ("openai", openai("<think>private") + b"data: [DONE]\n\n"),
            ("openai", openai("partial") + sse({"choices": [{"finish_reason": "content_filter"}]})),
            ("openai", b"data: " + b"*" * MAX_RESPONSE_BYTES),
            ("openai", sse({"error": {"message": "private"}})),
            ("ollama", b'{"message":{"content":"partial"},"done":false}\n{"error":"private"}\n'),
            ("ollama", b'{"message":{"content":"partial"},"done":true,"done_reason":"length"}\n'),
            ("claude", sse({"type": "message_delta", "delta": {"stop_reason": "max_tokens"}})),
            ("claude", sse({"type": "error", "error": {"message": "private"}})),
        ]:
            with self.subTest(uid=uid, size=len(data)):
                before = len(self.requests)
                self.response = httpx.Response(200, stream=Body(data))
                with self.assertRaises(HTTPException) as err:
                    await self.submit(uid, text="invalid")
                self.assertNotIn("private", err.exception.detail)
                self.assertNotIn("private", "".join(self.parts))
                self.assertEqual(len(self.requests), before + 1)
                messages = self.requests[-1]["messages"]
                self.assertEqual([m["role"] for m in messages if m["role"] != "system"], ["user"])

    async def test_cancel_while_waiting_for_more_bytes_closes_stream_and_releases_context(self):
        body = Body(openai("partial"), asyncio.Event())
        self.response = httpx.Response(200, stream=body)
        task = asyncio.create_task(self.submit(text="cancelled"))
        await asyncio.wait_for(self.received.wait(), timeout=2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(body.closed)
        self.response = httpx.Response(200, stream=Body(openai("译文"), b"data: [DONE]\n\n"))
        self.assertEqual(await self.submit(), "译文")
        self.assertEqual(len(self.requests[-1]["messages"]), 2)

    async def test_engine_and_orca_keep_separate_transports(self):
        self.response = httpx.Response(200, json={"translatedText": "译文"})
        self.assertEqual(await self.submit("libretranslate"), "译文")
        self.assertNotIn("stream", self.requests[-1])
        self.assertEqual(self.parts, [])
        xiaoyi = AsyncMock()
        xiaoyi.send.return_value = "译文"
        await self.submit("orca", xiaoyi=xiaoyi)
        self.assertEqual(xiaoyi.send.await_args.kwargs["emit"], self.emit)
        await self.submit("orca", xiaoyi=xiaoyi, stream=False)
        self.assertNotIn("emit", xiaoyi.send.await_args.kwargs)
        self.assertEqual(len(self.requests), 1)

    def test_low_effort_only_on_recognized_models_and_routes(self):
        for uid, model, expected in [
            ("openai", "gpt-5-mini", {"reasoning_effort": "low"}),
            ("openai", "gpt-5.4", {"reasoning_effort": "low"}),
            ("openai", "o3-mini", {"reasoning_effort": "low"}),
            ("openai", "gpt-4o", {}), ("openai", "gpt-5-pro", {}), ("openai", "o1-preview", {}),
            ("claude", "claude-sonnet-4-6", {"output_config": {"effort": "low"}}),
            ("claude", "claude-haiku-4-5", {}), ("ollama", "gpt-oss:20b", {"think": "low"}),
            ("ollama", "qwen3:8b", {"think": False}), ("ollama", "custom", {}),
        ]:
            with self.subTest(uid=uid, model=model):
                selection = Selection(provider=uid, model=model, source="en", target="zh", text="source")
                official = Provider(uid, url="https://api.openai.com/v1/chat/completions")
                body = payload(official, selection)["json"]
                effort = {k: body[k] for k in ("think", "output_config", "reasoning_effort") if k in body}
                self.assertEqual(effort, expected)
                if uid == "openai":
                    proxy = payload(self.services[uid], selection)["json"]
                    self.assertNotIn("reasoning_effort", proxy)

    def test_visible_text_filter_preserves_formulas_and_hides_nested_split_tags(self):
        text = "p < 0.05 <ThiNk>private<thinking>nested</thinking></THINK>∑x < y<analysis>hidden</analysis>."
        expected = "p < 0.05 ∑x < y."
        self.assertEqual(visible_text(text), expected)
        for split in range(len(text)):
            visible = VisibleText()
            self.assertEqual(visible.feed(text[:split]) + visible.feed(text[split:]) + visible.finish(), expected)
        with self.assertRaises(ValueError):
            visible_text("first<think>unfinished")
