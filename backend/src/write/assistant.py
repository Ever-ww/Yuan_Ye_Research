"""Orca owns the project session and its tools. YY observes each task as a single version."""

import asyncio
import hashlib
import json
import re
import sqlite3
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from yy.bot_models import BotCreationFields, ConfirmCreationAction, LiveConnection, ModelChoice
from yy.diagnostics import log_event, span
from yy.visible_text import visible_text

from .assistant_edits import Ask, PURPOSE, RULES, Steer, TurnTarget, prompt
from .assistant_prompts import Answers, Decision
from .assistant_history import (
    conversations, create_conversation, find_exchange, history as _history, init_openings, list_messages,
    record_exchange, require_conversation, require_message,
)
from . import assistant_recovery as recovery, native_build
from .assistant_transport import BridgeError, Creation, Live, WriterTurn, bridge


class PreviousTurn(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    botId: str = Field(min_length=1, max_length=512)
    conversationId: str = Field(default="default", pattern=r"^(?:default|[0-9a-f]{32})$")


class SessionCommands(PreviousTurn):
    agent: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    command: Literal["compact", "plan", "default"] | None = None
    instructions: str | None = Field(None, max_length=12000)


class Bot(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    id: str = Field(min_length=1, max_length=512)
    name: str = Field(min_length=1, max_length=512)
    agent: str = Field(min_length=1, max_length=512)
    model: str = Field(min_length=1, max_length=512)
    effort: str | None = Field(default=None, min_length=1, max_length=128)


class Agent(BaseModel):
    id: str
    models: list[ModelChoice]


class NewConversation(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    botId: str = Field(min_length=1, max_length=512)


class DerivedConversation(NewConversation):
    conversationId: str = Field(pattern=r"^(?:default|[0-9a-f]{32})$")
    messageId: str = Field(pattern=r"^[0-9a-f]{32}$")
    action: Literal["branch", "rewind"]


class FinishPrevious(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    confirm: bool
    revision: str = Field(pattern=r"^[0-9a-f]{32}$")


_TERMINAL_FAILURES = {"agent_failure", "agent_timeout", "empty_reply"}


def _summary(before, revision, diff):
    changes = [{key: value for key, value in item.items() if key != "diff"} for item in diff]
    counts = {key: sum(c.get(key) or 0 for c in changes) for key in ("added", "removed")}
    files = [c["path"] for c in changes if c.get("kind") == "file"]
    return {"files": files or [c["path"] for c in changes], "changes": changes, "revision": revision,
            "before": before, "counts": counts if changes else None}


def _finish(store, uid, revision, owner):
    with store.lock:
        task = store.finish_task(uid, revision, owner, summary=True)
        project = task["project"]
        native_build.observe(store, uid, project)
        return _summary(revision, project["revision"], task["diff"])


def _closed_changes(store, uid, pending):
    # Manual completion saved the exact immutable range in this receipt's
    # request record. Never infer missing bounds from today's working tree.
    details = pending["details"]
    before, revision = details.get("before"), details.get("revision")
    if pending["state"] != "closed" or not all(
            isinstance(v, str) and re.fullmatch(r"[0-9a-f]{32}", v) for v in (before, revision)):
        return {}
    try:
        diff = store.archived_task_diff(uid, before, revision)
    except (HTTPException, OSError, sqlite3.Error):
        return {}
    return _summary(before, revision, diff) if diff else {}


def _identity(bot, conversation):
    return "writer:" + bot.id if conversation == "default" else f"conversation:{conversation}:{bot.id}"


def _previous_project_request(store, uid, bot, conversation):
    """Lookup only the current project's last unresolved, matched receipt."""
    with store.lock:
        with _history(store, uid, readonly=True) as db:
            if db is None or db.execute("""SELECT count(*) FROM sqlite_master WHERE type='table'
                                           AND name IN ('chats','exchanges','writer_requests')""").fetchone()[0] != 3:
                return None
            identity = "project:" + _identity(bot, conversation)
            saved = db.execute("SELECT state FROM chats WHERE identity=?", (identity,)).fetchone()
            if not saved:
                return None
            chat = json.loads(saved["state"])
            if not chat.get("requestId"):
                return None
            rows = db.execute("""SELECT id,started,receipt,state,details FROM writer_requests
                                 WHERE receipt=? AND state IN ('pending', 'closed')
                                 AND NOT EXISTS (SELECT 1 FROM exchanges WHERE turn_id=writer_requests.id)""",
                              (recovery.digest(chat),)).fetchall()
        if len(rows) != 1:
            return None
        try:
            details = json.loads(rows[0]["details"] or "{}")
        except (ValueError, TypeError):
            details = {}
        if not isinstance(details, dict):
            details = {}
        if details.get("reason") in _TERMINAL_FAILURES:
            return None
        if store.task_active(uid) and store.task_owner(uid) != rows[0]["id"]:
            return None
        return dict(rows[0], chat=chat, details=details)


def _turn(store, uid, bot, conversation="default", *, legacy=False):
    # A model, harness, mode, or skill change is a setting of this conversation.
    # A newly created Bot with the same name must never inherit the old Bot's chat.
    identity = _identity(bot, conversation)
    # Pre-upgrade Bot chats run in their own home. They may only be read for
    # recovery. Project conversations use a separate namespace and verified cwd.
    if not legacy:
        identity = "project:" + identity
    with _history(store, uid) as db:
        require_conversation(db, bot.id, conversation)
        previous = db.execute("SELECT state FROM chats WHERE identity = ?", (identity,)).fetchone()
        if legacy and not previous and conversation == "default":
            old_key = hashlib.sha256(bot.model_dump_json(exclude={"effort"}).encode()).hexdigest()
            previous = db.execute("SELECT state FROM chats WHERE identity = ?", (old_key,)).fetchone()

    def save(chat):
        with _history(store, uid) as db:
            db.execute("INSERT OR REPLACE INTO chats VALUES (?,?)", (identity, json.dumps(chat)))
            recovery.checkpoint(db, turn, chat)
        # A second start can return the same empty branch, even within one project.
        with store.connect(write=True) as db:
            if chat.get("lastTurn"):
                db.execute("DELETE FROM writer_opening WHERE project=? AND session=?", (uid, chat["id"]))
            else:
                db.execute("INSERT INTO writer_opening VALUES (?,?) ON CONFLICT(session) DO NOTHING",
                           (uid, chat["id"]))

    turn = WriterTurn(save, json.loads(previous[0]) if previous else None, stoppable=True)
    return turn


def _stop(turn):
    turn.detached = True
    turn.finish()
    if turn.delivery:
        turn.delivery.attached.set()
        if turn.delivery.recovering and turn.delivery.worker:
            turn.delivery.worker.cancel()
    if turn.stop:
        try:
            turn.stop()
        except (OSError, RuntimeError):
            pass  # Receipt still guards the next dispatch if the pipe already closed.


class Writer:
    def __init__(self, store):
        self.store = store
        self.live = Live()
        self.creation = Creation(self.live.lock)
        self.bots = {}
        self.running = {}
        self.commanding = set()
        self.opening = asyncio.Lock()
        init_openings(store)

    @property
    def busy(self) -> bool:
        return (bool(self.running or self.commanding) or self.live.lock.locked() or
                any(task and not task.done() for task in (self.live.task, self.creation.task)))

    @property
    def has_devices(self) -> bool:
        return any(self.live.state().values()) or self.creation.pending is not None

    async def release_devices(self) -> None:
        # The two owners share one lock; a failed revoke retains the pending ID.
        await asyncio.gather(self.live.change(False), self.creation.revoke())

    async def close(self):
        for turn in self.running.values():
            _stop(turn)
        try:
            await asyncio.wait_for(asyncio.gather(self.live.close(), self.creation.revoke()), 3.5)
        except asyncio.TimeoutError:
            pass

    async def status(self):
        hint = ""
        agents = []
        reason = ""
        try:
            data = await bridge("list")
            bots = [Bot.model_validate(item) for item in data["bots"] if item["name"] == "小编"]
            if len(bots) != 1:
                reason = "ambiguous" if bots else data.get("reason", "missing")
                bots = []
                hint = {"ambiguous": "检测到多个同名小编，请在 Orca 中只保留一个名为「小编」的本机 Bot。",
                        "paused": "请在 Orca 中启用小编，再重新检测。",
                        "unavailable": "请在 Orca 中检查小编的智能体是否可用。"}.get(
                            reason, "请先创建小编，再开始写作。")
            else:
                agents = [Agent.model_validate(item) for item in data.get("agents", [])]
        except HTTPException as error:
            bots, hint = [], error.detail
        except (KeyError, TypeError, ValueError):
            bots, hint = [], "无法读取 Bot 列表，请检查本机 Orca。"
        self.bots = {b.id: b for b in bots}
        return {"bots": [b.model_dump(exclude_none=True) for b in bots], "agents": agents if bots else [],
                "turnRecovery": True, "nativeWorkspace": True, "previousReply": True,
                "hint": hint, "reason": reason, "purpose": PURPOSE,
                "turnControl": True, "turnPrompts": True, "conversations": True, "messageActions": True,
                "buildFeedback": True,
                "creationPending": bool(self.creation.pending), **self.live.state()}

    async def recover(self, uid, bot, turn):
        # A wait window expiring is not an agent failure. Re-read the original
        # receipt immediately, retrying interruptions but never sending a prompt.
        with span("write", "assistant.recovery", attempts=0) as metrics:
            return await self._recover(uid, bot, turn, metrics)

    async def _recover(self, uid, bot, turn, metrics):
        turn.finish()
        turn.delivery.recovering = True
        failures = 0
        while not turn.detached:
            turn.delivery.send({**turn.delivery.wait_frame(), "recovering": True})
            metrics["attempts"] += 1
            try:
                result = await bridge("recover", botId=bot.id, paperChat=turn.previous, cwd=str(self.store.root(uid)))
                if turn.previous["requestId"].startswith("steer:"):
                    additions = result.get("additions")
                    if (not isinstance(additions, list) or not additions
                            or any(not isinstance(s, str) or not 0 < len(s) <= 12000 for s in additions)
                            or (turn.additions and turn.additions != additions)):
                        raise BridgeError("steer")
                    turn.additions = additions
                return result
            except BridgeError as exc:
                if exc.reason == "pending":
                    failures = 0
                elif exc.reason in {"transport", "timeout"}:
                    failures += 1
                    log_event("write", "assistant.recovery.retry", level="warn",
                              reason=exc.reason, attempts=metrics["attempts"])
                    if failures >= 5:
                        raise BridgeError("transport") from None
                else:
                    raise
            await asyncio.sleep(min(0.5 * (2 ** failures), 5))
        raise HTTPException(409, "已停止接收，请核对项目文件。")

    async def write(self, uid, body, bot, turn, emit):
        # Serialize only until Orca has accepted the first message. Other projects
        # need not wait for the full reply, and cannot claim a reserved empty chat.
        opening = turn.previous is None
        if opening:
            await self.opening.acquire()
            save = turn.save

            def checkpoint(chat):
                nonlocal opening
                if chat["id"] in reserved:
                    raise HTTPException(409, "这条 Orca 支线已被其他对话使用，未发送本次要求。")
                save(chat)
                if opening and chat.get("requestId"):
                    self.opening.release()
                    opening = False

            turn.save = checkpoint
        try:
            if turn.detached:
                raise HTTPException(409, "已取消发送。")
            reserved = []
            if opening:
                with self.store.connect() as db:
                    reserved = [row[0] for row in db.execute("SELECT session FROM writer_opening")]
            with self.store.lock:
                if self.store.task_active(uid):
                    raise HTTPException(409, "上次任务尚未核实，请先在 Orca 确认任务状态。")
                command = body.command_text()
                data = prompt(self.store, uid, body, initial=turn.previous is None)
                project = self.store.begin_task(uid, body.revision, owner=body.turnId)
                turn.tracking = True
                native_build.observe(self.store, uid, project, baseline=True, engine=body.engine)
            # Refine keeps approvals and the final exchange on the task pipe.
            # Only a draft subscribes to previews, regardless of later UI switches.
            device = self.live.device if body.mode == "draft" else None
            if device:
                turn.live_device_active = lambda: self.live.device is device and self.running.get(uid) is turn
            sent = (command or RULES + "\n\n" + data.strip()) + "\n[image]" * len(body.images)
            turn.prompt_hash = hashlib.sha256(sent.encode()).hexdigest()
            try:
                result = await bridge(
                    "write", botId=bot.id, name=bot.name, agent=bot.agent, model=bot.model,
                    selection=body.selection.model_dump(exclude_none=True) if body.selection else None,
                    instruction=RULES, text=data, live=device, emit=emit, turn=turn, reserved=reserved,
                    **({"commandText": command} if command else {}),
                    **({"images": [image.model_dump() for image in body.images]} if body.images else {}),
                    cwd=str(self.store.root(uid)), projectName=project["name"],
                    title="小编 · " + " ".join(body.instruction.split())[:32],
                )
            except HTTPException as exc:
                if (turn.detached or turn.sending or not turn.accepted or not turn.previous.get("requestId")
                        or (exc.status_code not in {502, 503, 504} and
                            getattr(exc, "reason", "") not in {"pending", "timeout", "transport", "reply"})):
                    raise
                log_event("write", "assistant.interrupted", level="warn", error=exc,
                          status=exc.status_code, reason=getattr(exc, "reason", "unknown"))
                result = await self.recover(uid, bot, turn)
        finally:
            turn.finish()
            if opening:
                self.opening.release()
        if device and device is self.live.device and result.get("liveFailed"):
            log_event("write", "assistant.live.fallback", level="warn")
            await self.live._change(False)
        return await self.complete(uid, body, turn, result)

    async def complete(self, uid, body, turn, result):
        if turn.sending:
            raise HTTPException(409, "补充要求尚未确认。请先检查 Orca 对话。")
        if turn.detached:
            raise HTTPException(409, "已停止接收，请核对已保存的更改。")
        if result.get("emptyReply") is True and not result.get("text"):
            turn.record(result.get("paperChat"), final=True)
            raise BridgeError("empty_reply")
        try:
            text = visible_text(result.get("text", ""))
            if not text:
                raise ValueError
        except (TypeError, ValueError):
            raise HTTPException(502, "未收到小编的完整回答。") from None
        recovery.mark(self.store, uid, turn, "committing")
        turn.record(result.get("paperChat"), final=True)
        answer = {"text": text, **await asyncio.to_thread(_finish, self.store, uid, body.revision, body.turnId)}
        turn.tracking = False
        question = body.history_text(turn.additions)
        try:
            answer.update(record_exchange(self.store, uid, body, question, answer, turn.started_at, turn.client_id))
        except (OSError, sqlite3.Error, HTTPException) as exc:
            # The project version was committed already. Never invite a resend.
            log_event("write", "assistant.history.unavailable", level="warn", error=exc)
            answer["text"] += "\n未保存对话记录，请检查本机存储空间。"
        return {"done": True, **answer, "live": self.live.state()}

    async def frames(self, uid, body, bot, *, resume=False):
        if uid in self.commanding:
            log_event("write", "assistant.busy", level="warn")
            yield '{"error":"当前项目正在处理会话命令，请稍后再试。"}\n'
            return
        delivery = recovery.Delivery(body)
        current = self.running.get(uid)
        if current:
            if (body.turnId and current.client_id == body.turnId and current.delivery
                    and delivery.fingerprint == current.delivery.fingerprint):
                log_event("write", "assistant.rejoin")
                async for frame in current.delivery.listen(replay=current.stream_enabled(), rejoining=True):
                    yield frame
            else:
                log_event("write", "assistant.busy", level="warn")
                yield '{"error":"此项目已有写作任务，请等待或停止。"}\n'
            return
        try:
            turn = _turn(self.store, uid, bot, body.conversationId)
            turn.delivery = delivery
            turn.client_id = body.turnId
            prior = recovery.register(self.store, uid, body, turn, resume)
            if prior:
                cached = find_exchange(self.store, uid, body.botId, body.conversationId, body.turnId)
                stamp, state, details = prior
                if cached:
                    log_event("write", "assistant.replay", ok=not cached.get("error"))
                    yield json.dumps({"done": not cached.get("error"), **cached, **details, "live": self.live.state()},
                                     ensure_ascii=False) + "\n"
                    return
                if state == "closed" and details.get("error") and details.get("files"):
                    log_event("write", "assistant.replay", ok=False)
                    yield json.dumps(details, ensure_ascii=False) + "\n"
                    return
                if (state != "pending" or not stamp or not turn.previous
                        or stamp != recovery.digest(turn.previous) or not turn.previous.get("requestId")):
                    raise HTTPException(409, details.get("error") or "无法核实原任务的完成状态，未重发或再次写入。")
                if (self.store.task_revision(uid) != body.revision or
                        self.store.task_owner(uid) != body.turnId):
                    raise HTTPException(409, "当前项目与原任务不一致，未重发。")
                turn.tracking = True
                turn.accepted = True
        except HTTPException as exc:
            log_event("write", "assistant.rejected", level="warn", error=exc, status=exc.status_code)
            yield json.dumps({"error": exc.detail}, ensure_ascii=False) + "\n"
            return
        except (OSError, sqlite3.Error) as exc:
            log_event("write", "assistant.open.error", level="error", error=exc)
            yield '{"error":"无法打开项目对话，请检查项目状态。"}\n'
            return
        self.running[uid] = turn

        async def emit(chunk):
            if turn.stream_enabled():
                delivery.send({"delta": chunk})

        async def produce():
            try:
                with span("write", "assistant.turn", mode=body.mode, resumed=bool(prior),
                          live=body.mode == "draft" and bool(self.live.device)) as metrics:
                    if prior:
                        result = await self.recover(uid, bot, turn)
                        answer = await self.complete(uid, body, turn, result)
                    else:
                        answer = await self.write(uid, body, bot, turn, emit)
                    metrics.update(files=len(answer.get("files", [])), recovered=delivery.recovering)
            except asyncio.CancelledError:
                answer = {"error": "已取消发送。"}
            except HTTPException as exc:
                answer = {"error": exc.detail}
                if isinstance(exc, BridgeError):
                    answer["reason"] = exc.reason
            except Exception:
                answer = {"error": "写作任务中断，请先核对项目文件和 Orca 会话，未自动重发。"}
            turn.finish()
            turn.live_device_active = None
            # Even an interrupted native tool may have made changes. Archive only
            # confirmed terminal work. Unknown deliveries keep the baseline.
            unsent = not (turn.dispatching or turn.accepted or answer.get("reason") == "send")
            terminal = answer.get("reason") in _TERMINAL_FAILURES
            if (turn.tracking and turn.detached and turn.accepted and not terminal
                    and not delivery.recovering and turn.previous and turn.previous.get("requestId")):
                # Cancellation acknowledges the request, not necessarily its
                # effect. Recheck once before offering manual reconciliation.
                try:
                    stopped = await bridge("recover", botId=bot.id, paperChat=turn.previous,
                                           cwd=str(self.store.root(uid)))
                    turn.record(stopped.get("paperChat"), final=True)
                    terminal = True
                except HTTPException as exc:
                    terminal = getattr(exc, "reason", "") in _TERMINAL_FAILURES
                except (asyncio.CancelledError, OSError, sqlite3.Error):
                    pass
            if turn.tracking and (unsent or terminal):
                try:
                    answer.update(await asyncio.to_thread(_finish, self.store, uid, body.revision, body.turnId))
                    turn.tracking = False
                except (HTTPException, OSError, sqlite3.Error) as exc:
                    log_event("write", "assistant.sync.error", level="error", error=exc)
                    answer["error"] = "项目尚未完成同步，请核对项目文件后结束记录。"
            if turn.detached:
                answer["error"] = "已停止接收，请在 Orca 确认任务状态。"
                answer.pop("done", None)
            if answer.get("error") and answer.get("files") and not answer.get("assistantMessage"):
                # Native tools may have written before failing or stopping. Keep
                # the verified change boundary in the transcript and on replay.
                question = body.history_text(turn.additions)
                try:
                    answer.update(record_exchange(self.store, uid, body, question, dict(answer, text=answer["error"]),
                                                  turn.started_at, turn.client_id))
                except (OSError, sqlite3.Error, HTTPException) as exc:
                    log_event("write", "assistant.history.unavailable", level="warn", error=exc)
            try:
                if answer.get("done"):
                    recovery.mark(self.store, uid, turn, "done",
                                  {key: answer[key] for key in ("before", "counts") if key in answer})
                elif (turn.detached or terminal or turn.sending or not turn.accepted
                      or answer.get("reason") in {"context", "turn", "steer"}):
                    details = ({k: answer[k] for k in ("error", "reason") if k in answer}
                               if answer.get("assistantMessage") else answer)
                    recovery.mark(self.store, uid, turn, "closed", details)
            except (OSError, sqlite3.Error, HTTPException) as exc:
                # A failed bookkeeping update must not turn a committed edit into a retry.
                log_event("write", "assistant.receipt.error", level="error", error=exc)
            if answer.get("error"):
                # An HTTP 200 stream can carry a terminal error or leave an
                # accepted task pending. Preserve the distinction without the reply.
                log_event("write", "assistant.outcome", level="warn", pending=turn.tracking,
                          detached=turn.detached, accepted=turn.accepted, terminal=terminal,
                          files=len(answer.get("files", [])), reason=answer.get("reason", "unknown"))
            self.running.pop(uid, None)
            delivery.finish(answer)

        delivery.worker = asyncio.create_task(produce())
        try:
            async for frame in delivery.listen():
                yield frame
        finally:
            if not delivery.worker.done() and not turn.client_id:
                _stop(turn)


def router(store, writer=None):
    routes = APIRouter()
    writer = writer or Writer(store)
    routes.add_api_route("/assistant", writer.status, methods=["GET"])
    routes.add_api_route("/assistant/options", writer.creation.options, methods=["GET"])

    @routes.post("/assistant/create")
    async def create(body: BotCreationFields):
        return await writer.creation.submit(body.model_dump(exclude={"confirm"}, exclude_none=True))

    @routes.post("/assistant/create/disconnect")
    async def disconnect(body: ConfirmCreationAction):
        return await writer.creation.revoke()

    @routes.post("/assistant/live")
    async def live(body: LiveConnection):
        return await writer.live.change(body.connect)

    def selected_bot(bot_id: str):
        bot = writer.bots.get(bot_id)
        if not bot or bot.name != "小编":
            raise HTTPException(409, "只支持本机唯一的「小编」，请重新检测。")
        return bot

    @routes.get("/projects/{uid}/conversations")
    def list_conversations(uid: str, botId: str):
        return conversations(store, uid, selected_bot(botId).id)

    @routes.post("/projects/{uid}/conversations")
    def new_conversation(uid: str, body: NewConversation | DerivedConversation):
        bot = selected_bot(body.botId)
        source = body if isinstance(body, DerivedConversation) else None
        if source and uid in writer.running:
            raise HTTPException(409, "此项目已有写作任务，请等待结束后再创建分支或回溯。")
        return create_conversation(store, uid, bot.id, source)

    @routes.get("/projects/{uid}/messages")
    def messages(uid: str, botId: str, conversationId: str = "default"):
        return list_messages(store, uid, selected_bot(botId).id, conversationId)

    @routes.post("/projects/{uid}/assistant/commands")
    async def commands(uid: str, body: SessionCommands):
        bot = selected_bot(body.botId)
        if uid in writer.commanding or (body.command and uid in writer.running):
            raise HTTPException(409, "请先等待当前任务结束。")
        if body.instructions and body.command != "compact":
            raise HTTPException(400, "只有压缩命令接收附加说明。")
        target = _turn(store, uid, bot, body.conversationId)
        previous = target.previous
        if not previous or not previous.get("lastTurn") or previous.get("requestId"):
            if not body.command:
                return {"commands": []}
            raise HTTPException(409, "请在已有且已结束一轮对话的项目会话中使用。")
        if body.command:
            writer.commanding.add(uid)
        try:
            return await bridge("commands", botId=bot.id, turn=target,
                                cwd=str(store.root(uid)), agent=body.agent,
                                command=body.command, instructions=body.instructions)
        finally:
            if body.command:
                writer.commanding.discard(uid)

    @routes.post("/projects/{uid}/assistant")
    async def ask(uid: str, body: Ask):
        bot = selected_bot(body.botId)
        if body.conversationId != "default" or body.replyTo:
            with _history(store, uid) as db:
                require_conversation(db, bot.id, body.conversationId)
                if body.replyTo:
                    require_message(db, bot.id, body.conversationId, body.replyTo)
        return StreamingResponse(writer.frames(uid, body, bot), media_type="application/x-ndjson")

    @routes.get("/projects/{uid}/assistant/previous")
    def previous_available(uid: str, botId: str, conversationId: str = "default"):
        bot = selected_bot(botId)
        return {"available": uid not in writer.running and bool(
            _previous_project_request(store, uid, bot, conversationId))}

    async def restore_project_reply(uid, bot, conversation, pending):
        turn = _turn(store, uid, bot, conversation)
        if turn.previous != pending["chat"]:
            raise HTTPException(409, "项目对话已变化，请重新检查。")
        writer.running[uid] = turn
        try:
            result = await bridge("recover", botId=bot.id, paperChat=turn.previous, cwd=str(store.root(uid)))
            question, confirmed = result.get("userInstruction"), result.get("paperChat") or {}
            try:
                text = visible_text(result.get("text", ""))
            except (TypeError, ValueError):
                text = ""
            additions = result.get("additions", [])
            if (turn.detached or not isinstance(question, str) or not question.strip() or len(question) > 12000
                    or not text or not isinstance(confirmed, dict) or confirmed.get("id") != pending["chat"]["id"]
                    or not isinstance(confirmed.get("lastTurn"), str)
                    or not re.fullmatch(r"[a-f0-9]{64}", confirmed["lastTurn"])
                    or not isinstance(additions, list)
                    or any(not isinstance(s, str) or not s.strip() or len(s) > 12000 for s in additions)):
                raise HTTPException(409, "无法确认原任务的完整问答，未修改项目。")
            archived = await asyncio.to_thread(_closed_changes, store, uid, pending)
            with store.lock:
                if turn.detached or _previous_project_request(store, uid, bot, conversation) != pending:
                    raise HTTPException(409, "项目对话已变化，请重新检查。")
                project = store.project(uid)
                body = Ask(botId=bot.id, conversationId=conversation, path=project["main"],
                           mode="draft", instruction=question, revision=project["revision"])
                start = store.task_revision(uid)
                answer = {"text": text, "files": [], "revision": "", **archived}
                if start:
                    answer.update(_finish(store, uid, start, pending["id"]))
                question += "".join("\n\n补充要求：" + s for s in additions)
                finished = result.get("finishedAt")
                if isinstance(finished, int) and 10**12 <= finished < 10**13:
                    finished = datetime.fromtimestamp(finished / 1000, timezone.utc).isoformat()
                record_exchange(store, uid, body, question, answer, pending["started"], pending["id"],
                                answered_at=finished if isinstance(finished, str) else None)
                turn.record(confirmed, final=True)
                with _history(store, uid) as db:
                    db.execute("UPDATE writer_requests SET state='done',details=NULL WHERE id=?", (pending["id"],))
            return {"recovered": True, "applied": False, "patches": 0}
        finally:
            writer.running.pop(uid, None)

    @routes.post("/projects/{uid}/assistant/recover-previous")
    async def previous(uid: str, body: PreviousTurn):
        if uid in writer.running:
            raise HTTPException(409, "此项目还有进行中的任务。")
        bot = selected_bot(body.botId)
        pending = _previous_project_request(store, uid, bot, body.conversationId)
        if pending:
            with span("write", "assistant.restore"):
                return await restore_project_reply(uid, bot, body.conversationId, pending)
        if store.task_active(uid):
            raise HTTPException(409, "找不到与当前项目任务匹配的回执，请核对 Orca 会话。")
        # Legacy sessions saved the Orca receipt but no YY revision or selection.
        # Restore the verified answer as history only. Never infer write scope.
        turn = _turn(store, uid, bot, body.conversationId, legacy=True)
        chat = turn.previous
        if not chat or not chat.get("requestId"):
            raise HTTPException(409, "此对话没有待找回的原任务。")
        stamp = recovery.digest(chat)
        with _history(store, uid) as db:
            if (db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_requests'").fetchone()
                    and db.execute("SELECT 1 FROM writer_requests WHERE receipt=?", (stamp,)).fetchone()):
                raise HTTPException(409, "请通过原任务恢复当前版本的请求。")
        writer.running[uid] = turn
        try:
            result = await bridge("recover", botId=bot.id, paperChat=chat)
            text = visible_text(result.get("text", ""))
            question = result.get("userInstruction")
            confirmed = result.get("paperChat") or {}
            if (not isinstance(question, str) or not question.strip() or len(question) > 12000
                    or not text or turn.detached or confirmed.get("id") != chat["id"]
                    or not confirmed.get("lastTurn")):
                raise HTTPException(409, "原任务的问答未能完整核实，未改动项目。")
            project = store.project(uid)
            original = Ask(botId=bot.id, conversationId=body.conversationId, path=project["main"],
                           mode="draft", instruction=question, revision=project["revision"])
            summary = text.partition("<<<YY_")[0].strip()
            restored = "已从 Orca 找回原回复。原任务缺少可核实的文件版本，未应用修改。"
            answer = {"text": restored + ("\n\n" + summary if summary else ""),
                      "files": [], "revision": project["revision"]}
            key = "recovered:" + stamp
            if not find_exchange(store, uid, bot.id, body.conversationId, key):
                record_exchange(store, uid, original, question, answer, turn_id=key, recovered_text=text)
            turn.record(confirmed, final=True)
            return {"recovered": True, "applied": False, "patches": text.count("<<<YY_EDIT ")}
        finally:
            writer.running.pop(uid, None)

    @routes.post("/projects/{uid}/assistant/finish")
    async def finish(uid: str, body: FinishPrevious):
        # This is an explicit local decision only. Never assert that a remote
        # cancellation succeeded on the strength of a closed browser connection.
        with store.lock:
            if not body.confirm or uid in writer.running or store.sync(uid)["revision"] != body.revision:
                raise HTTPException(409, "任务或文件状态已变化，请重新核对后再结束记录。")
            start = store.task_revision(uid)
            if not start:
                raise HTTPException(409, "没有待结束的任务。")
            owner = store.task_owner(uid)
            result = _finish(store, uid, start, owner)
            if owner:
                with _history(store, uid) as db:
                    details = {"error": "已手动结束记录，请核对项目更改。", **result}
                    db.execute("UPDATE writer_requests SET state='closed',details=? WHERE id=?",
                               (json.dumps(details, ensure_ascii=False), owner))
            return result

    @routes.post("/projects/{uid}/assistant/recover")
    async def recover_turn(uid: str, body: Ask):
        if not body.turnId:
            raise HTTPException(422, "请提供原任务编号。")
        if not writer.bots:
            await writer.status()
        bot = selected_bot(body.botId)
        return StreamingResponse(writer.frames(uid, body, bot, resume=True), media_type="application/x-ndjson")

    @routes.post("/projects/{uid}/assistant/steer")
    async def steer(uid: str, body: Steer):
        turn = writer.running.get(uid)
        if not turn or turn.detached or turn.client_id != body.turnId:
            raise HTTPException(409, "当前任务已变更或结束，未发送补充要求。")
        return await turn.steer(body.instruction.strip())

    @routes.post("/projects/{uid}/assistant/respond")
    async def respond(uid: str, body: Decision | Answers):
        turn = writer.running.get(uid)
        if not turn or turn.client_id != body.turnId or turn.detached or store.task_owner(uid) != body.turnId:
            raise HTTPException(409, "当前写作任务已变更或结束，未提交回复。")
        return await turn.respond(body)

    @routes.post("/projects/{uid}/assistant/stop")
    async def stop(uid: str, body: TurnTarget | None = None):
        turn = writer.running.get(uid)
        if not turn or turn.client_id != (body.turnId if body else None):
            return {"stopped": False}
        _stop(turn)
        recovery.mark(store, uid, turn, "closed", {"error": "已停止接收，请核对已保存的更改。"})
        return {"stopped": True}

    return routes
