"""Read model output without forwarding private reasoning or protocol metadata."""

import json
from collections.abc import Awaitable, Callable

import httpx
from fastapi import HTTPException

from yy.visible_text import VisibleText, visible_text

from . import vendors
from .provider_config import Provider

Emit = Callable[[str], Awaitable[None]]
MAX_RESPONSE_BYTES = 1024 * 1024


def _check_stop(reason):
    if reason not in (None, "stop", "end_turn", "stop_sequence"):
        raise HTTPException(422, "模型未完成翻译，请缩短或更换选段。")


def model_text(provider: Provider, result: dict) -> str:
    """Whole JSON replies from non-streaming calls or servers ignoring stream=true."""
    if result.get("error"):
        raise ValueError("model request failed")
    if provider.id == "openai":
        choice = result["choices"][0]
        _check_stop(choice.get("finish_reason"))
        text = choice["message"]["content"]
    elif provider.id == "ollama":
        _check_stop(result.get("done_reason"))
        if result.get("done") is False:
            raise HTTPException(422, "模型未完成翻译，请缩短选段。")
        text = result["message"]["content"]
    else:
        _check_stop(result.get("stop_reason"))
        text = vendors.parse_response(provider, result)
    answer = visible_text(text)
    if not answer:
        raise ValueError("missing translation")
    return answer


async def _lines(response: httpx.Response):
    """Bound decoded bytes, even for an unterminated line or compressed response."""
    pending = bytearray()
    size = 0
    async for chunk in response.aiter_bytes():
        size += len(chunk)
        if size > MAX_RESPONSE_BYTES:
            raise HTTPException(502, "翻译服务返回内容过大。")
        parts = chunk.split(b"\n")
        for part in parts[:-1]:
            pending.extend(part)
            yield pending.decode("utf-8-sig").strip()
            pending.clear()
        pending.extend(parts[-1])
    if pending:
        yield pending.decode("utf-8-sig").strip()


async def _frames(response: httpx.Response, uid: str):
    """Some gateways ignore stream=true or label an SSE response as JSON. Inspect the wire."""
    mode = None
    fields = []
    async for line in _lines(response):
        if not mode:
            if not line:
                continue
            if line.startswith("{"):
                mode = "json"
                if uid == "ollama" and line.endswith("}"):
                    record = json.loads(line)
                    if "done" in record or "error" in record:
                        mode = "ndjson"
            else:
                mode = "sse"
        if mode == "json":
            fields.append(line)
        elif mode == "ndjson":
            if line:
                yield False, line
        elif line.startswith("data:"):
            fields.append(line[5:].lstrip())
        elif not line and fields:
            yield False, "\n".join(fields)
            fields.clear()
    if fields:
        yield mode == "json", "\n".join(fields)


def _chunk(uid: str, event: dict) -> tuple[str, bool]:
    """Read only displayable fields. Never interpolate provider errors into a response."""
    if event.get("error") or event.get("type") == "error":
        raise HTTPException(502, "模型中断了翻译，请检查服务状态。")
    if uid == "openai":
        # Usage-only events have no choices. Never merge multiple alternatives.
        for choice in event["choices"]:
            if choice.get("index", 0) == 0:
                reason = choice.get("finish_reason")
                _check_stop(reason)
                return choice.get("delta", {}).get("content") or "", reason == "stop"
    elif uid == "ollama":
        _check_stop(event.get("done_reason"))
        return event.get("message", {}).get("content", ""), event.get("done") is True
    elif event["type"] == "content_block_start":
        block = event["content_block"]
        if block["type"] == "text":
            return block["text"], False
    elif event["type"] == "content_block_delta":
        delta = event["delta"]
        if delta["type"] == "text_delta":
            return delta["text"], False
    elif event["type"] == "message_delta":
        _check_stop(event["delta"].get("stop_reason"))
    elif event["type"] == "message_stop":
        return "", True
    return "", False


async def read_stream(provider: Provider, response: httpx.Response, emit: Emit) -> str:
    visible = VisibleText()
    parts = []
    async for whole, data in _frames(response, provider.id):
        if whole:
            answer = model_text(provider, json.loads(data))
            await emit(answer)
            return answer
        if provider.id == "openai" and data == "[DONE]":
            break
        delta, done = _chunk(provider.id, json.loads(data))
        text = visible.feed(delta)
        if text:
            await emit(text)
            parts.append(text)
        if done:
            break
    else:
        # A clean socket EOF without a completion signal can still be a truncated turn.
        raise HTTPException(502, "翻译流提前结束，未获得完整译文。")
    tail = visible.finish()
    if tail:
        await emit(tail)
        parts.append(tail)
    answer = "".join(parts).strip()
    if not answer:
        raise ValueError("missing translation")
    return answer
