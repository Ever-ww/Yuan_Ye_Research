"""Committed PDF imports and guarded metadata updates for the local YY host."""

import sqlite3
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field

from .library import Library, now

FIELDS = ("abstract", "title", "author", "year")
MAX_SEQUENCE = 2**53 - 1
Id = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Sequence = Annotated[int, Path(ge=1, le=MAX_SEQUENCE)]
Text = Annotated[str, Field(min_length=1, max_length=10000, pattern=r"^[^\x00]+$")]


class Enrichment(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    paperId: Id
    abstract: Text | None = None
    title: Text | None = None
    author: Text | None = None
    year: str | None = Field(None, pattern=r"^[0-9]{4}$")


def _library_id(db: sqlite3.Connection) -> str:
    return db.execute("SELECT library_id FROM library_identity WHERE singleton=1").fetchone()[0]


def _paper_id(db: sqlite3.Connection, library_id: str, seq: int) -> str:
    # A sequence on its own is not an identity after swapping libraries.
    if library_id != _library_id(db):
        raise HTTPException(409, "文献库已切换，请重新获取导入事件。")
    event = db.execute("SELECT paper_id FROM paper_outbox WHERE seq=?", (seq,)).fetchone()
    if not event:
        raise HTTPException(404, "找不到该导入事件。")
    return event["paper_id"]


def paper_routes(library: Library) -> APIRouter:
    router = APIRouter()

    @router.get("/_yy/papers")
    def imports(after: int = Query(0, ge=0, le=MAX_SEQUENCE), limit: int = Query(20, ge=1, le=100)):
        with library.connect() as db:
            db.execute("BEGIN")
            latest = db.execute("SELECT IFNULL(MAX(seq), 0) FROM paper_outbox").fetchone()[0]
            events = db.execute(
                "SELECT seq, paper_id AS paperId, created FROM paper_outbox WHERE seq>? ORDER BY seq LIMIT ?",
                (after, limit),
            )
            return {"libraryId": _library_id(db), "latest": latest, "events": [dict(row) for row in events]}

    @router.get("/_yy/papers/{library_id}/{seq}")
    def source(library_id: Id, seq: Sequence):
        with library.connect() as db:
            db.execute("BEGIN")
            uid = _paper_id(db, library_id, seq)
            entry, path = library.paper_source(db, uid)
            return {"paperId": uid, "seq": seq, "path": str(path),
                    **{key: entry[key] for key in ("name", "pages", *FIELDS)}}

    @router.post("/_yy/papers/{library_id}/{seq}")
    def enrich(library_id: Id, seq: Sequence, body: Enrichment):
        if not any(getattr(body, key) for key in FIELDS):
            raise HTTPException(422, "没有可以补充的文献信息。")
        with library.connect(write=True) as db:
            uid = _paper_id(db, library_id, seq)
            if body.paperId != uid:
                raise HTTPException(409, "论文与导入事件不匹配。")
            # Check again under the write lock. A paper may have been edited
            # or trashed during analysis. Replaying a successful update is safe.
            entry, _ = library.paper_source(db, uid)
            changes = {key: getattr(body, key) for key in FIELDS
                       if getattr(body, key) and not (entry[key] or "").strip()}
            if changes:
                assignments = ", ".join(f"{key}=?" for key in changes)
                db.execute(f"UPDATE items SET {assignments}, modified=? WHERE id=?", (*changes.values(), now(), uid))
            return {"paperId": uid, "updated": list(changes)}

    @router.get("/api/read/items/{uid}/metadata")
    def metadata(uid: Id):
        with library.connect() as db:
            entry = library.require_pdf(db, uid)
            return {key: entry[key] for key in ("id", "modified", *FIELDS)}

    return router
