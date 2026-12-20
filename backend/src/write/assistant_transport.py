"""Local Orca bridge for Write. No service-to-service call or shared credentials."""

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import re

from fastapi import HTTPException

from yy.bot_models import CreationOptions
from yy.orca_bridge import OrcaTurn, RuntimeUnavailable, invoke, pending_device, valid_live
from yy.visible_text import visible_text

from .assistant_prompts import public_prompt, response_command

_OFFLINE = "请在 Agent 启动本机 Orca 后台，再重新检测小编。"
_UNAVAILABLE = "无法确认 Orca 响应，请检查小编及智能体配置。"
_ERRORS = {
    "workspace": "无法在 Orca 确认当前论文目录，请检查项目工作区或新建对话。",
    "chat": "此 Bot 无法启动聊天，请在 Orca 中检查设置。",
    "changed": "Bot 或模型已变化，请重新检测并确认。未发送本次内容。",
    "selection": "所选 Harness、模型或思考强度不可用，请重新检测小编并选择。未发送本次内容。",
    "unsupported": "当前 Orca 不支持本次图片或 Harness 切换，请升级后再试。",
    "images": "图片无效。请选择 PNG、JPEG、GIF 或 WebP，最多 4 张，合计不超过 4 MiB。",
    "upload": "图片未上传到 Orca，本轮尚未发送。请检查连接或更换图片。",
    "image_model": "当前模型不接受图片，请切换到支持图片的模型。",
    "command_unavailable": "当前会话不支持此命令或参数，请核对正在使用的智能体。",
    "command_unknown": "未能确认命令执行结果，请检查 Orca 的会话状态，避免重复操作。",
    "reserved": "这条 Orca 空白支线已被其他对话占用，请先在 Orca 检查上一条对话。",
    "context": "无法核对项目对话，请先检查 Orca 中的支线聊天。未重发。",
    "pending": "上次任务尚未确认结束，请在 Orca 检查。未重发。",
    "send": "无法确认本次发送结果，请在 Orca 检查。未重发。",
    "reply": "无法核对本轮完整答复，请检查项目文件和 Orca 对话。",
    "empty_reply": "Orca 已确认任务结束，但小编没有返回正文。请核对本次文件变更。",
    "turn": "未确认本轮独立完成，请检查项目文件和 Orca 对话。",
    "steer": "无法确认补充要求是否加入原任务，请核对项目文件和 Orca 对话。",
    "timeout": "YY 等待窗口已结束，尚未确认原任务结果。未重发。",
    "transport": "YY 与 Orca 的连接暂时不可用，未确认任务结果。未重发。",
    "agent_timeout": "Agent 已明确返回执行超时，请核对已保存的项目更改。",
    "agent_failure": "Orca 报告 Agent 执行失败或已取消，请核对已保存的项目更改。",
}

class BridgeError(HTTPException):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(503 if reason in {"timeout", "transport"} else 409,
                         _ERRORS.get(reason, _UNAVAILABLE))

_STEER_ERRORS = {
    "unsupported": "本轮不支持 Steer，保留在队列中即可单独发送。",
    "inactive": "小编当前没有可追加的任务，未发送补充要求。",
    "refused": "Orca 拒绝了补充要求，未发送。",
    "unknown": "无法确认补充要求是否送达，请先核对 Orca 对话，避免重复发送。",
}

_RESPONSE_ERRORS = {
    "refused": (422, "回复未提交，请检查当前选项和输入内容。"),
    "inactive": (409, "请求已变化或在其他位置处理，请查看小编的最新状态。"),
    "unsupported": (409, "Orca 未接受这次操作，请在 Orca 中检查当前请求。"),
    "unknown": (503, "无法确认 Orca 是否已收到回复。请在 Orca 中核对，勿重复提交。"),
}
_RESPONSE_TIMEOUT = 25


@dataclass
class WriterTurn(OrcaTurn):
    """One browser turn and its private Node pipe. Never accept a chat ID from the browser."""

    client_id: str | None = None
    started_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    delivery: object | None = None
    prompt_hash: str | None = None
    accepted: bool = False
    tracking: bool = False
    dispatching: bool = False
    additions: list[str] = field(default_factory=list)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    sender: Callable[[bytes], None] | None = None
    pending: asyncio.Future | None = None
    sending: str | None = None
    sequence: int = 0
    unavailable: str = "inactive"
    live_device_active: Callable[[], bool] | None = None
    prompt_sender: Callable[[bytes], None] | None = None
    responding: tuple[str, asyncio.Future] | None = None
    expired_prompts: set[str] = field(default_factory=set)
    late_acks: set[int] = field(default_factory=set)

    def stream_enabled(self):
        return (self.accepted and not self.detached and self.tracking and self.delivery is not None
                and self.live_device_active is not None and self.live_device_active())

    def on_tool(self, frame):
        # An event never supplies its own session/turn authority. Forward only
        # display fields from this receipt's pipe while its live device is active.
        if not self.stream_enabled() or not isinstance(frame, dict):
            return
        ident, name, state = frame.get("id"), frame.get("name"), frame.get("state")
        if (not isinstance(ident, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", ident)
                or not isinstance(name, str) or not name.strip() or len(name) > 128 or not name.isprintable()
                or state not in ("running", "done", "error")):
            return
        tool = {"id": ident, "name": name, "state": state}
        for key, limit in (("input", 2048), ("output", 4096)):
            text = frame.get(key)
            if isinstance(text, str) and len(text) <= limit:
                try:
                    tool[key] = visible_text(text)
                except ValueError:
                    continue
        self.delivery.tool(tool)

    def on_control(self, frame, send):
        if frame.get("dispatching") is True:
            self.dispatching = True
        elif frame.get("blockedOn") in ("permission", "question", "") and self.delivery:
            if (self.accepted and self.tracking and not self.detached and not self.delivery.recovering
                    and self.previous and self.previous.get("requestId")):
                self._show_prompt(frame, send)
        elif "ready" in frame:
            if not self.detached and frame["ready"] is True:
                self.sender = send
            else:
                self.unavailable = "unsupported"
            self.ready.set()
        elif type(frame.get("id")) is not int:
            raise ValueError("Invalid writer acknowledgement")
        elif frame["id"] in self.late_acks:
            self.late_acks.remove(frame["id"])
        elif self.responding and frame["id"] == self.sequence:
            self._ack_response(frame.get("status"))
        elif self.sending and frame["id"] == self.sequence:
            # stdout can contain the acknowledgement and terminal result in
            # the same read. Record it before the writer can commit.
            status = frame.get("status")
            if status == "accepted":
                self.additions.append(self.sending)
            if status in ("accepted", "refused", "inactive", "unsupported"):
                self.sending = None
            if self.pending and not self.pending.done():
                self.pending.set_result(status)
        else:
            raise ValueError("Unmatched writer acknowledgement")

    def _show_prompt(self, frame, send):
        reason = frame["blockedOn"]
        prompt = public_prompt(reason, frame.get("prompt")) if self.client_id and callable(send) else None
        if prompt and prompt["id"] in self.expired_prompts:
            return
        prior = self.delivery.prompt
        if prior and prior != prompt:
            self.expired_prompts.add(prior["id"])
            if prompt and prompt["id"] == prior["id"]:
                prompt = None  # The same alias cannot describe a different operation.
        self.prompt_sender = send if prompt else None
        self.delivery.blocked(reason, prompt)

    def _ack_response(self, status):
        prompt_id, future = self.responding
        self.responding = None
        if status not in ("accepted", "refused", "inactive", "unsupported"):
            status = "unknown"
        # A newer prompt or an external resolution may have arrived before
        # this acknowledgement. Never clear or approve the newer request.
        if status != "refused":
            self.expired_prompts.add(prompt_id)
            if self.delivery.prompt and self.delivery.prompt["id"] == prompt_id:
                self.prompt_sender = None
                self.delivery.blocked("" if status in ("accepted", "inactive") else self.delivery.blocked_on)
        future.set_result(status)

    async def respond(self, body):
        if (not self.client_id or self.client_id != body.turnId or not self.accepted or not self.tracking
                or self.detached or not self.delivery or self.delivery.recovering or not self.prompt_sender
                or not self.previous or not self.previous.get("requestId")):
            raise HTTPException(409, "当前任务没有可在此处处理的请求。")
        if self.responding and self.responding[0] == body.promptId:
            raise HTTPException(409, "这项请求已在提交中。")
        if self.pending or self.sending or self.responding:
            raise HTTPException(423, "正在确认上一项操作，请稍后再提交。")
        # Only the pipe that produced this public card owns the corresponding
        # native identifiers. No new bridge, fallback command or retry.
        data = response_command(self.delivery.prompt, body, self.sequence + 1)
        self.sequence += 1
        future = asyncio.get_running_loop().create_future()
        self.responding = (body.promptId, future)
        try:
            self.prompt_sender(data)
            status = await asyncio.wait_for(asyncio.shield(future), _RESPONSE_TIMEOUT)
        except (OSError, RuntimeError, asyncio.TimeoutError):
            status = "unknown"
        finally:
            if not future.done():
                # The browser can go away after the write. Keep this alias
                # spent and ignore its late ack without losing the agent reply.
                self.late_acks.add(self.sequence)
                self._ack_response("unknown")
        if status != "accepted":
            raise HTTPException(*_RESPONSE_ERRORS[status])
        return {"accepted": True}

    def finish(self):
        self.sender = None
        self.prompt_sender = None
        if self.responding:
            self.late_acks.add(self.sequence)
            self._ack_response("unknown")
        if self.delivery and self.delivery.prompt:
            self.delivery.blocked(self.delivery.blocked_on)
        self.ready.set()
        if self.pending and not self.pending.done():
            self.pending.set_result("unknown")

    async def steer(self, instruction):
        if self.pending or self.sending or self.responding:
            raise HTTPException(409, "正在确认上一条补充要求，请稍候。")
        # A click during launcher verification waits for this exact operation.
        self.pending = asyncio.get_running_loop().create_future()
        try:
            try:
                await asyncio.wait_for(self.ready.wait(), 20)
            except asyncio.TimeoutError:
                raise HTTPException(409, "小编尚未开始回答，未发送补充要求。") from None
            if not self.sender or self.detached:
                raise HTTPException(409, _STEER_ERRORS[self.unavailable])
            self.sequence += 1
            command = {"id": self.sequence, "instruction": instruction}
            self.sending = instruction
            try:
                self.sender((json.dumps(command, ensure_ascii=False) + "\n").encode())
                status = await asyncio.wait_for(asyncio.shield(self.pending), 25)
            except (OSError, RuntimeError, asyncio.TimeoutError):
                status = "unknown"
            if status != "accepted":
                raise HTTPException(409, _STEER_ERRORS.get(status, _STEER_ERRORS["unknown"]))
            return {"accepted": True}
        finally:
            self.pending = None


async def bridge(op, *, emit=None, turn=None, **fields):
    if os.environ.get("YY_WRITE_ORCA_DISABLED") == "1":
        raise HTTPException(409, _OFFLINE)
    if turn is not None:
        fields["paperChat"] = turn.previous
        fields["steerable"] = bool(turn.client_id)
        fields["prompts"] = bool(turn.client_id)
    try:
        code, result = await invoke(
            "write/orca-writer.cjs", op, fields,
            timeout={"write": None, "recover": 40, "create": 55, "commands": 210}.get(op, 30),
            emit=emit, turn=turn,
        )
    except RuntimeUnavailable:
        raise HTTPException(409, _OFFLINE) from None
    except HTTPException as exc:
        if op in {"write", "recover"}:
            raise BridgeError("timeout" if exc.status_code == 504 else "transport") from None
        raise HTTPException(exc.status_code, _UNAVAILABLE) from None
    if code or "error" in result:
        raise BridgeError(result.get("error", "transport"))
    return result


class Creation:
    """One user-confirmed, short-lived device. Never uses the live viewer."""

    def __init__(self, lock):
        self.lock = lock
        self.task = None
        self.pending = None

    async def options(self):
        try:
            data = CreationOptions.model_validate(await bridge("options")).model_dump()
        except (HTTPException, ValueError):
            if not self.pending:
                raise HTTPException(409, "未能读取智能体选项，请先启动本机 Orca。") from None
            data = {"agents": [], "defaultAgent": ""}
        return {**data, "pendingDisconnect": bool(self.pending)}

    async def submit(self, fields):
        if self.lock.locked() or self.task and not self.task.done():
            raise HTTPException(409, "正在连接 Orca 或创建小编，请稍后重新检测。")
        if self.pending:
            return {"state": "unavailable", "pendingDisconnect": True}
        self.task = asyncio.create_task(self._once(fields))
        return await asyncio.shield(self.task)

    async def _once(self, fields):
        async with self.lock:
            try:
                result = await bridge("create", confirm=True, fields=fields)
            except HTTPException:
                result = {}
            self.pending = pending_device(result)
            state = result.get("state")
            if state not in ("created", "existing", "unavailable", "rejected"):
                state = "unknown"
            return {"state": state, "pendingDisconnect": bool(self.pending)}

    async def revoke(self):
        async with self.lock:
            if self.pending:
                try:
                    result = await bridge("disconnect", live=self.pending)
                    if result.get("disconnected") is True:
                        self.pending = None
                except HTTPException:
                    pass
            return {"pendingDisconnect": bool(self.pending)}


class Live:
    """The user may choose snapshots or explicitly authorize a dedicated device."""

    def __init__(self):
        self.device = None
        self.pending = None
        self.lock = asyncio.Lock()
        self.task = None

    def state(self):
        return {"connected": self.device is not None, "pendingDisconnect": self.pending is not None}

    async def change(self, connect: bool):
        if self.task and not self.task.done():
            raise HTTPException(409, "正在切换实时连接，请稍后重新检测。")
        # A tab closing in the middle of pairing must not lose a pending device.
        self.task = asyncio.create_task(self._change(connect))
        self.task.add_done_callback(lambda task: None if task.cancelled() else task.exception())
        return await asyncio.shield(self.task)

    async def _change(self, connect: bool):
        async with self.lock:
            if not connect:
                self.pending, self.device = self.pending or self.device, None
                if self.pending:
                    try:
                        result = await bridge("disconnect", live=self.pending)
                    except HTTPException:
                        result = {}
                    if result.get("disconnected") is True:
                        self.pending = None
            elif not self.device and not self.pending:
                result = await bridge("connect")
                if valid_live(result.get("live")):
                    self.device = result["live"]
                else:
                    self.pending = pending_device(result)
                    if not self.pending:
                        raise HTTPException(409, "无法连接实时写作，仍可使用普通模式。")
            return self.state()

    async def close(self):
        if self.task and not self.task.done():
            await asyncio.gather(asyncio.shield(self.task), return_exceptions=True)
        if self.device or self.pending:
            await self._change(False)
