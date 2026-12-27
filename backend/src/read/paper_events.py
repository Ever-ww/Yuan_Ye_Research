"""Committed PDF imports and guarded metadata updates for the local YY host."""

import sqlite3
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field

from .library import Library, now
from .paper_links import Id, Name, apply_notes, check_name, link_routes, missing
from .paper_quotes import verify_quotes

FIELDS = ("abstract", "title", "author", "year")
MAX_SEQUENCE = 2**53 - 1
Sequence = Annotated[int, Path(ge=1, le=MAX_SEQUENCE)]
Text = Annotated[str, Field(min_length=1, max_length=10000, pattern=r"^[^\x00]+$")]


class Enrichment(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    paperId: Id
    noteName: Name | None = None
    abstract: Text | None = None
    title: Text | None = None
    author: Text | None = None
    year: str | None = Field(None, pattern=r"^[0-9]{4}$")
    # SQLite INTEGER is signed 64-bit. Reject overflow before binding the value.
    citationCount: int | None = Field(None, ge=1, le=2**63 - 1)


class Subscriber(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    since: int | None = Field(ge=0, le=MAX_SEQUENCE)
    botId: str = Field(min_length=1, max_length=256)


class SummaryRequest(Subscriber):
    includeCitations: bool = False
    summaryOnly: bool = False


class BackfillSetting(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    enabled: bool
    botId: str | None = Field(None, min_length=1, max_length=256)


class Progress(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    paperId: Id
    state: Literal["waiting", "running", "blocked", "done"]


class PageQuote(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    page: int = Field(ge=1)
    text: Text


class QuoteCheck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    paperId: Id
    quotes: list[PageQuote] = Field(min_length=1)


def _progress(db, uid, state, citation_count=None):
    db.execute("""INSERT INTO paper_processing(paper_id, note_state, citation_count) VALUES (?,?,?)
                  ON CONFLICT(paper_id) DO UPDATE SET note_state=excluded.note_state,
                  citation_count=COALESCE(paper_processing.citation_count, excluded.citation_count)
                  WHERE paper_processing.note_state IS NOT 'done'""", (uid, state, citation_count))


def _backfill_setting(db: sqlite3.Connection) -> sqlite3.Row | None:
    return db.execute("SELECT bot_id, include_citations FROM paper_backfill WHERE singleton=1").fetchone()


def _historical(created: str | None, since: int | None) -> bool:
    if created is None:
        return True
    if since is None:
        return False
    return round(datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp() * 1000) < since


def _submit_historical(db: sqlite3.Connection, uid: str, bot_id: str, *, citations_only=False):
    # The consumer may already have passed the old event. Issue a fresh sequence
    # and bind it to the selected Bot exactly as for an explicit single-paper request.
    db.execute("DELETE FROM paper_outbox WHERE paper_id=?", (uid,))
    db.execute("INSERT INTO paper_outbox(paper_id, created, citations_only) VALUES (?, ?, ?)",
               (uid, now(), citations_only))
    db.execute("""INSERT INTO paper_processing(paper_id, manual_bot, note_state) VALUES (?, ?, 'waiting')
                  ON CONFLICT(paper_id) DO UPDATE SET manual_bot=excluded.manual_bot,
                  note_state=excluded.note_state""", (uid, bot_id))


def _library_id(db: sqlite3.Connection) -> str:
    return db.execute("SELECT library_id FROM library_identity WHERE singleton=1").fetchone()[0]


def _event(db: sqlite3.Connection, library_id: str, seq: int) -> sqlite3.Row:
    # A sequence on its own is not an identity after swapping libraries.
    if library_id != _library_id(db):
        raise HTTPException(409, "文献库已切换，请重新获取导入事件。")
    event = db.execute("""SELECT paper_id, citations_only, note_state, citation_count, name AS note_name,
                                 summary_only, has_summary, has_citation, generated_abstract
                          FROM paper_outbox LEFT JOIN paper_processing USING (paper_id)
                          LEFT JOIN paper_note_links USING (paper_id)
                          WHERE seq=?""", (seq,)).fetchone()
    if not event:
        raise HTTPException(404, "找不到该导入事件。")
    return event


def paper_routes(library: Library) -> APIRouter:
    router = APIRouter()
    router.include_router(link_routes(library))

    @router.get("/_yy/papers")
    def imports(after: int = Query(0, ge=0, le=MAX_SEQUENCE), limit: int = Query(20, ge=1, le=100)):
        with library.connect() as db:
            db.execute("BEGIN")
            latest = db.execute("SELECT IFNULL(MAX(seq), 0) FROM paper_outbox").fetchone()[0]
            events = db.execute(
                """SELECT seq, o.paper_id AS paperId, created, manual_bot FROM paper_outbox o
                   LEFT JOIN paper_processing USING (paper_id) WHERE seq>? ORDER BY seq LIMIT ?""",
                (after, limit),
            )
            result = []
            for row in events:
                event = dict(row)
                bot = event.pop("manual_bot")
                if bot:
                    event.update(manual=True, botId=bot)
                result.append(event)
            return {"libraryId": _library_id(db), "latest": latest, "events": result}

    @router.get("/_yy/papers/backfill")
    def backfill_status():
        with library.connect() as db:
            setting = _backfill_setting(db)
            return {"enabled": setting is not None, "botId": setting["bot_id"] if setting else None,
                    **({"needsCitationConsent": True} if setting and not setting["include_citations"] else {})}

    @router.post("/_yy/papers/backfill")
    def set_backfill(body: BackfillSetting):
        with library.connect(write=True) as db:
            if body.enabled:
                if not body.botId:
                    raise HTTPException(422, "请先创建并连接小记。")
                db.execute("""INSERT INTO paper_backfill(singleton, bot_id, include_citations) VALUES (1, ?, 1)
                              ON CONFLICT(singleton) DO UPDATE SET bot_id=excluded.bot_id, include_citations=1""",
                           (body.botId,))
            else:
                db.execute("DELETE FROM paper_backfill WHERE singleton=1")
            return {"enabled": body.enabled, "botId": body.botId if body.enabled else None}

    @router.post("/_yy/papers/backfill/next")
    def backfill_next(body: Subscriber):
        # Check consent under the same lock as selection and dispatch. Turning
        # off this setting stops subsequent submissions without cancelling work.
        with library.connect(write=True) as db:
            setting = _backfill_setting(db)
            if not setting or setting["bot_id"] != body.botId:
                return {"queued": False}
            candidates = db.execute("""
                SELECT i.id, o.created, p.note_state FROM items i
                LEFT JOIN paper_processing p ON p.paper_id=i.id
                LEFT JOIN paper_outbox o ON o.paper_id=i.id
                LEFT JOIN paper_note_links l ON l.paper_id=i.id
                WHERE i.kind='pdf' AND i.trashId IS NULL AND p.citation_count IS NULL
                  AND (l.has_summary IS NULL OR l.has_summary=1)
                  AND ((p.note_state IS NULL AND p.manual_bot IS NULL)
                       OR (? AND p.note_state='done'))
                ORDER BY i.rowid""", (setting["include_citations"],))
            for row in candidates:
                # A completed task no longer belongs to the live import queue,
                # even if it was submitted manually or after the subscription began.
                citations_only = row["note_state"] == "done"
                if not citations_only and not _historical(row["created"], body.since):
                    continue
                try:
                    library.paper_source(db, row["id"])
                except (HTTPException, OSError, RuntimeError):
                    # A missing or replaced file must not starve valid papers.
                    continue
                _submit_historical(db, row["id"], body.botId, citations_only=citations_only)
                return {"queued": True}
            return {"queued": False}

    @router.post("/_yy/papers/request/{uid}")
    def enqueue(uid: Id, body: SummaryRequest):
        if body.summaryOnly and body.includeCitations:
            raise HTTPException(422, "请选择一项补全任务。")
        with library.connect(write=True) as db:
            library.paper_source(db, uid)
            row = db.execute("""SELECT o.created,p.note_state,p.manual_bot,p.citation_count,
                                       l.has_summary,l.has_citation FROM items i
                                LEFT JOIN paper_processing p ON p.paper_id=i.id
                                LEFT JOIN paper_note_links l ON l.paper_id=i.id
                                LEFT JOIN paper_outbox o ON o.paper_id=i.id WHERE i.id=?""", (uid,)).fetchone()
            absent = missing(row)
            if absent:
                # Never widen the scope if a second note disappeared after
                # the user confirmed a particular single-file repair.
                if (body.summaryOnly != (absent == "summary") or
                        body.includeCitations != (absent == "citations")):
                    raise HTTPException(409, "笔记文件已变化，请重新确认补全范围。")
                _submit_historical(db, uid, body.botId, citations_only=body.includeCitations)
                db.execute("UPDATE paper_note_links SET summary_only=? WHERE paper_id=?", (body.summaryOnly, uid))
                return {"noteState": "waiting"}
            # A completed summary can only be reopened for an explicit evidence
            # request. Replace its sequence atomically to retire any late reply.
            state = row["note_state"]
            if state == "done":
                if row["citation_count"] is not None:
                    return {"noteState": state, "citationCount": row["citation_count"]}
                if not body.includeCitations:
                    return {"noteState": state}
                # The previous Bot's work is complete. This new consent belongs
                # to the current subscriber, even if the original Bot was removed.
                _submit_historical(db, uid, body.botId, citations_only=True)
                return {"noteState": "waiting"}
            if state in ("running", "blocked"):
                return {"noteState": state}
            if row["manual_bot"] and row["manual_bot"] != body.botId:
                raise HTTPException(409, "论文已交给其他小记，请先核对原任务。")
            if state == "waiting":
                return {"noteState": state}
            if body.summaryOnly or body.includeCitations:
                raise HTTPException(409, "尚未确认可单独补全的笔记。")
            # An eligible import already belongs to the normal queue, including while offline.
            if _historical(row["created"], body.since):
                _submit_historical(db, uid, body.botId)
            else:
                _progress(db, uid, "waiting")
            return {"noteState": "waiting"}

    @router.post("/_yy/papers/{library_id}/{seq}/progress")
    def progress(library_id: Id, seq: Sequence, body: Progress):
        with library.connect(write=True) as db:
            event = _event(db, library_id, seq)
            uid = event["paper_id"]
            if uid != body.paperId:
                raise HTTPException(409, "论文与任务不匹配。")
            if event["citations_only"] and body.state == "done" and event["citation_count"] is None:
                raise HTTPException(409, "尚未收到经核对的引用。")
            if (body.state == "done" and event["note_state"] != "done" and
                    (event["has_summary"] == 0 or event["has_citation"] == 0)):
                raise HTTPException(409, "尚未核对补全结果。")
            _progress(db, uid, body.state)
            return {"ok": True}

    @router.get("/_yy/papers/{library_id}/{seq}")
    def source(library_id: Id, seq: Sequence):
        with library.connect() as db:
            db.execute("BEGIN")
            event = _event(db, library_id, seq)
            uid = event["paper_id"]
            entry, path = library.paper_source(db, uid)
            return {"paperId": uid, "seq": seq, "path": str(path),
                    **({"citationsOnly": True} if event["citations_only"] else {}),
                    **({"summaryOnly": True, "citationCount": event["citation_count"]} if event["summary_only"] else {}),
                    **({"noteName": event["note_name"]} if event["note_name"] else {}),
                    **({"completed": True} if event["note_state"] == "done" else {}),
                    **{key: entry[key] for key in ("name", "pages", *FIELDS)}}

    @router.post("/_yy/papers/{library_id}/{seq}/verify-quotes")
    def check_quotes(library_id: Id, seq: Sequence, body: QuoteCheck):
        # Only the event identifies the PDF. Do not accept a path, hold a DB
        # transaction during extraction, or return page contents to the client.
        with library.connect() as db:
            db.execute("BEGIN")
            event = _event(db, library_id, seq)
            if event["paper_id"] != body.paperId:
                raise HTTPException(409, "论文与导入事件不匹配。")
            entry, path = library.paper_source(db, body.paperId)
        for quote in body.quotes:
            if entry["pages"] and quote.page > entry["pages"]:
                raise HTTPException(422, "引用页序超出论文范围。")
        failure = verify_quotes(path, [(q.page, q.text) for q in body.quotes])
        if failure:
            page, reason = failure
            return {"verified": False, "page": page, "reason": reason}
        return {"verified": True}

    @router.post("/_yy/papers/{library_id}/{seq}")
    def enrich(library_id: Id, seq: Sequence, body: Enrichment):
        if body.citationCount is None and not any(getattr(body, key) for key in FIELDS):
            raise HTTPException(422, "没有可以补充的文献信息。")
        with library.connect(write=True) as db:
            event = _event(db, library_id, seq)
            uid = event["paper_id"]
            if body.paperId != uid:
                raise HTTPException(409, "论文与导入事件不匹配。")
            # Check again under the write lock. A paper may have been edited
            # or trashed during analysis. Replaying a successful update is safe.
            entry, _ = library.paper_source(db, uid)
            if event["note_state"] == "done":
                return {"paperId": uid, "updated": []}
            check_name(uid, body.noteName)
            if event["note_name"] and event["note_name"] != body.noteName:
                raise HTTPException(409, "笔记名称与原记录不符。")
            if event["summary_only"] and (not body.abstract or body.citationCount != event["citation_count"]):
                raise HTTPException(409, "请保留已有引用并核对新摘要。")
            if event["has_citation"] == 0:
                if body.citationCount is None:
                    raise HTTPException(422, "请核对补充的引用。")
                db.execute("UPDATE paper_processing SET citation_count=NULL WHERE paper_id=?", (uid,))
            if event["has_summary"] == 0:
                if not body.abstract:
                    raise HTTPException(422, "请核对补充的摘要。")
                db.execute("UPDATE paper_processing SET note_abstract=NULL WHERE paper_id=?", (uid,))
                if event["generated_abstract"]:
                    entry["abstract"] = None
            if body.noteName:
                db.execute("""INSERT INTO paper_note_links(paper_id,name,has_citation,generated_abstract)
                              VALUES (?,?,?,?)
                              ON CONFLICT(paper_id) DO UPDATE SET name=excluded.name, has_summary=1,
                              generated_abstract=CASE WHEN has_summary=0 THEN excluded.generated_abstract
                                                      ELSE generated_abstract END,
                              has_citation=excluded.has_citation, summary_only=0""",
                           (uid, body.noteName, body.citationCount is not None,
                            bool(body.abstract and not entry["abstract"] and not event["citations_only"])))
            if event["citations_only"]:
                if body.citationCount is None:
                    raise HTTPException(422, "请核对引用数量。")
                _progress(db, uid, "done", body.citationCount)
                return {"paperId": uid, "updated": ["citationCount"]}
            changes = {key: getattr(body, key) for key in FIELDS
                       if getattr(body, key) and not (entry[key] or "").strip()}
            if changes:
                assignments = ", ".join(f"{key}=?" for key in changes)
                db.execute(f"UPDATE items SET {assignments}, modified=? WHERE id=?", (*changes.values(), now(), uid))
            # Keep the original abstract and a separate summary when both exist.
            # Store once, even if the host later replays a completed event.
            if body.abstract and (entry["abstract"] or "").strip() and entry["abstract"] != body.abstract:
                db.execute("""INSERT INTO paper_processing(paper_id,note_abstract) VALUES(?,?)
                              ON CONFLICT(paper_id) DO UPDATE SET note_abstract=excluded.note_abstract
                              WHERE note_state IS NOT 'done' AND note_abstract IS NULL""", (uid, body.abstract))
            _progress(db, uid, "done", body.citationCount)
            updated = list(changes)
            if body.citationCount is not None:
                updated.append("citationCount")
            return {"paperId": uid, "updated": updated}

    @router.get("/api/read/items/{uid}/metadata")
    def metadata(uid: Id):
        with library.connect() as db:
            # A poll must not see a pre-commit summary and a post-commit "done".
            db.execute("BEGIN")
            entry = library.require_pdf(db, uid)
            status = db.execute("""SELECT note_state,note_abstract,citation_count,has_summary,
                                          has_citation,generated_abstract FROM paper_processing
                                   LEFT JOIN paper_note_links USING(paper_id) WHERE paper_id=?""", (uid,)).fetchone()
            return apply_notes({key: entry[key] for key in ("id", "modified", *FIELDS)}, status)

    return router
