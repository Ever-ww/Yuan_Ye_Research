"""Normalized PDF locations, highlights and completed Xiaoshi turns."""

import json
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .library import Library, now


Identifier = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Rect(Body):
    page: int = Field(ge=1)
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def bounds(self):
        # Rectangle coordinates are normalized independently to the PDF page.
        if self.x + self.w > 1.00001 or self.y + self.h > 1.00001:
            raise ValueError("selection outside page")
        return self


class Anchor(Body):
    id: Identifier
    text: str = Field(min_length=1, max_length=20000, pattern=r"\S")
    rects: list[Rect] = Field(min_length=1, max_length=2000)


class Highlight(Body):
    anchor: Anchor
    highlighted: bool
    color: Literal["yellow", "green", "blue", "pink", "purple", "orange"] = "yellow"


class Ask(Body):
    anchor: Anchor
    question: str = Field(min_length=1, max_length=5000, pattern=r"\S")
    revision: str = Field(min_length=1, max_length=100, pattern=r"\S")
    recover: bool = False


class ResetChat(Body):
    revision: str = Field(min_length=1, max_length=100, pattern=r"\S")
    confirm: bool

    @field_validator("confirm")
    @classmethod
    def confirmed(cls, value):
        if not value:
            raise ValueError("confirmation required")
        return value


class DeleteAnswers(Body):
    id: Identifier
    answerId: Identifier | None = None

    @field_validator("answerId")
    @classmethod
    def explicit_id(cls, value):
        # Only omission requests group deletion. A broken single-turn request
        # supplying null must not accidentally remove the entire discussion.
        if value is None:
            raise ValueError("missing answer")
        return value


def _groups(db, paper_id, anchor_id=None):
    # Fetch each (potentially large) location only once, even for long threads.
    args = (paper_id,) if anchor_id is None else (paper_id, anchor_id)
    rows = db.execute(
        "SELECT id, text, rects, highlighted, color FROM paper_annotations WHERE paper_id=?"
        + ("" if anchor_id is None else " AND id=?"), args,
    )
    groups = {
        uid: {"id": uid, "text": text, "rects": json.loads(rects), "highlighted": bool(marked),
              "color": color, "answers": []}
        for uid, text, rects, marked, color in rows
    }
    answers = db.execute(
        "SELECT anchor_id, id, question, answer, created FROM paper_answers WHERE paper_id=?"
        + ("" if anchor_id is None else " AND anchor_id=?") + " ORDER BY position", args,
    )
    for uid, key, question, answer, created in answers:
        groups[uid]["answers"].append({"id": key, "question": question, "answer": answer, "created": created})
    return groups


def _prune_and_get(db, paper_id, anchor_id):
    # Unhighlighting does not discard answers, nor does deleting a discussion
    # remove an independent highlight on the same passage.
    db.execute(
        "DELETE FROM paper_annotations WHERE paper_id=? AND id=? AND highlighted=0 "
        "AND NOT EXISTS (SELECT 1 FROM paper_answers WHERE paper_id=? AND anchor_id=?)",
        (paper_id, anchor_id, paper_id, anchor_id),
    )
    return _groups(db, paper_id, anchor_id).get(anchor_id)


def _extents(rects):
    """Re-selecting at another zoom may split a line into different fragments."""
    result = {}
    for r in rects:
        x, y = r["x"], r["y"]
        left, top, right, bottom = result.get(r["page"], (1, 1, 0, 0))
        result[r["page"]] = min(left, x), min(top, y), max(right, x + r["w"]), max(bottom, y + r["h"])
    return result


class AnnotationStore:
    def __init__(self, library: Library):
        self.library = library

    def list(self, paper_id):
        with self.library.connect() as db:
            db.execute("BEGIN")
            self.library.require_pdf(db, paper_id)
            return list(_groups(db, paper_id).values())

    def _check(self, db, paper_id, anchor, *, create=False):
        entry = self.library.require_pdf(db, paper_id)
        if any(rect.page > entry["pages"] for rect in anchor.rects):
            raise HTTPException(422, "请在当前论文的有效页码内选择文字。")
        saved = db.execute(
            "SELECT text, rects FROM paper_annotations WHERE paper_id=? AND id=?", (paper_id, anchor.id),
        ).fetchone()
        rects = [rect.model_dump() for rect in anchor.rects]
        if saved:
            old, new = _extents(json.loads(saved["rects"])), _extents(rects)
            if saved["text"] != anchor.text or old.keys() != new.keys() or any(
                abs(a - b) > 0.005 for page in old for a, b in zip(old[page], new[page])
            ):
                raise HTTPException(409, "选段内容或位置已变化，请重新选择原文。")
        elif create:
            db.execute(
                "INSERT INTO paper_annotations (paper_id, id, text, rects) VALUES (?, ?, ?, ?)",
                (paper_id, anchor.id, anchor.text, json.dumps(rects, separators=(",", ":"))),
            )

    def validate(self, paper_id, anchor):
        # Reject stale or mismatched anchors before sending anything to Orca.
        with self.library.connect() as db:
            self._check(db, paper_id, anchor)

    def highlight(self, paper_id, body: Highlight):
        uid = body.anchor.id
        # Older readers toggle the highlight without sending a color. Keep any
        # existing choice on that passage, including when only its answers remain.
        color = body.color if body.highlighted and "color" in body.model_fields_set else None
        with self.library.connect(write=True) as db:
            self._check(db, paper_id, body.anchor, create=body.highlighted)
            db.execute(
                "UPDATE paper_annotations SET highlighted=?, color=COALESCE(?, color) WHERE paper_id=? AND id=?",
                (body.highlighted, color, paper_id, uid),
            )
            return _prune_and_get(db, paper_id, uid)

    def append(self, paper_id, body: Ask, answer: str):
        # Never keep a database lock while the model is working. Re-check the
        # anchor and document inside the same transaction as the final answer.
        uid = body.anchor.id
        with self.library.connect(write=True) as db:
            self._check(db, paper_id, body.anchor, create=True)
            db.execute(
                "INSERT INTO paper_answers (id, paper_id, anchor_id, question, answer, created) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (uuid4().hex, paper_id, uid, body.question, answer, now()),
            )
            return _groups(db, paper_id, uid)[uid]

    def delete(self, paper_id, body: DeleteAnswers):
        with self.library.connect(write=True) as db:
            self.library.require_pdf(db, paper_id)
            args = (paper_id, body.id)
            if body.answerId:
                args += (body.answerId,)
            count = db.execute(
                "DELETE FROM paper_answers WHERE paper_id=? AND anchor_id=?"
                + (" AND id=?" if body.answerId else ""), args,
            ).rowcount
            if not count:
                raise HTTPException(404, "未找到对应问答，请重新打开论文。")
            return _prune_and_get(db, paper_id, body.id)
