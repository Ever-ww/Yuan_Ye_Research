"""Reattach to a Write request without ever resubmitting an Orca prompt."""

import asyncio
import hashlib
import json

from fastapi import HTTPException

from .assistant_history import history


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def register(store, uid, body, turn, resume):
    """Persist only fingerprints and the original time, never prompts or skills."""
    if not body.turnId:
        if resume:
            raise HTTPException(422, "缺少原任务编号。")
        return
    with history(store, uid) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS writer_requests (
            id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, started TEXT NOT NULL,
            receipt TEXT, state TEXT NOT NULL, details TEXT)""")
        row = db.execute("SELECT fingerprint,started,receipt,state,details FROM writer_requests WHERE id=?",
                         (body.turnId,)).fetchone()
        if row:
            if row[0] != turn.delivery.fingerprint:
                raise HTTPException(409, "任务与原来的对话或写作要求不一致，未重发。")
            turn.started_at = row[1]
            return row[2], row[3], json.loads(row[4]) if row[4] else {}
        if resume:
            raise HTTPException(404, "没有找到已接收的原任务，未重新发送。")
        db.execute("INSERT INTO writer_requests VALUES (?,?,?,NULL,'started',NULL)",
                   (body.turnId, turn.delivery.fingerprint, turn.started_at))


def checkpoint(db, turn, chat):
    if (turn.delivery and chat.get("requestId")
            and (turn.prompt_hash == chat.get("promptHash") or
                 (turn.accepted and chat["requestId"].startswith("steer:")))):
        if turn.client_id:
            db.execute("UPDATE writer_requests SET receipt=?,state='pending' WHERE id=? AND state IN ('started','pending')",
                       (digest(chat), turn.client_id))
        turn.accepted = True


def mark(store, uid, turn, state, details=None):
    if turn.client_id and turn.delivery:
        with history(store, uid) as db:
            db.execute("UPDATE writer_requests SET state=?,details=? WHERE id=?",
                       (state, json.dumps(details) if details else None, turn.client_id))


class Delivery:
    """One producer. Reopening the HTTP stream only adds a receiver."""

    def __init__(self, body):
        # Preserve receipt compatibility with text turns recorded before attachments.
        request = body.model_dump(mode="json")
        if not request.get("images"):
            request.pop("images", None)
        self.fingerprint = digest(request)
        self.listeners = set()
        self.attached = asyncio.Event()
        self.result = None
        self.worker = None
        self.recovering = False
        self.blocked_on = ""
        self.prompt = None
        self.tools = {}
        self.preview = []

    def wait_frame(self):
        frame = {"delta": "", "blockedOn": self.blocked_on}
        if self.prompt:
            frame["prompt"] = self.prompt
        return frame

    def blocked(self, reason, prompt=None):
        if (reason, prompt) != (self.blocked_on, self.prompt):
            self.blocked_on, self.prompt = reason, prompt
            self.send(self.wait_frame())

    def tool(self, item):
        key = item["id"]
        prior = self.tools.get(key, {})
        if prior and (prior["name"] != item["name"] or
                      prior["state"] != "running" and item["state"] == "running"):
            return
        latest = {**prior, **item}
        if latest != prior:
            if not prior and len(self.tools) >= 256:
                self.tools.pop(next(iter(self.tools)))
            self.tools[key] = latest
            self.send({"tool": latest})

    def send(self, frame):
        # Previews are provisional. A stalled tab must not block the receipt,
        # the final result or other tabs. Always reserve a terminal frame.
        if frame.get("delta"):
            self.preview.append(frame["delta"])
        for queue in self.listeners:
            if queue.qsize() < 64 or self.result is not None or ("blockedOn" in frame and not frame.get("recovering")):
                queue.put_nowait(frame)

    def finish(self, result):
        self.result = result
        self.send(result)

    async def listen(self, *, replay=False, rejoining=False):
        queue = asyncio.Queue()
        self.listeners.add(queue)
        self.attached.set()
        if replay and not self.result:
            for item in self.tools.values():
                queue.put_nowait({"tool": item})
            if self.preview:
                queue.put_nowait({"delta": "".join(self.preview), "snapshot": True})
        # A disconnected browser may still have a stale card even when the
        # user already acted in another tab. Always replay the empty state too.
        if not self.result and (self.blocked_on or rejoining):
            queue.put_nowait(self.wait_frame())
        try:
            while True:
                try:
                    if self.result and queue.empty():
                        frame = self.result
                    else:
                        frame = await asyncio.wait_for(queue.get(), 12)
                except asyncio.TimeoutError:
                    frame = {"delta": ""}
                yield json.dumps(frame, ensure_ascii=False) + "\n"
                if "delta" not in frame and "tool" not in frame:
                    break
        finally:
            self.listeners.discard(queue)
            if not self.listeners:
                self.attached.clear()
