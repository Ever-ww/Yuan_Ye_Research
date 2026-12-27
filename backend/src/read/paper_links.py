"""Local Note file presence, independent of model dispatch and PDF lifetime."""

import re
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from .library import Library

Id = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Name = Annotated[str, Field(min_length=1, max_length=160)]


class Presence(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    paperId: Id
    seq: int | None = Field(ge=1, le=2**53 - 1)
    noteName: Name | None
    summary: bool
    citation: bool


class Snapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    libraryId: Id
    changes: list[Presence] = Field(min_length=1, max_length=200)


def check_name(uid: str, name: str | None):
    if name is not None and (not name.endswith(f" · {uid[:12]}.md") or
                             re.search(r'[<>:"/\\|?*#\[\]\x00-\x1f]', name)):
        raise HTTPException(422, "笔记名称与论文不匹配。")


def missing(row):
    # Keep the verified state while a file is absent so restoring it needs
    # neither a second model call nor a destructive change to the old notes.
    if not row or row["note_state"] != "done":
        return None
    if row["has_summary"] == 0:
        return "summary" if row["has_citation"] and row["citation_count"] else "both"
    if row["has_citation"] == 0 and row["citation_count"]:
        return "citations"
    return None


def apply_notes(item: dict, row):
    summary = row is not None and row["has_summary"] != 0
    state = row["note_state"] if row else None
    item["noteState"] = None if state == "done" and not summary else state
    item["noteAbstract"] = row["note_abstract"] if summary else None
    item["citationCount"] = row["citation_count"] if row and row["has_citation"] != 0 else None
    if row and not summary and row["generated_abstract"]:
        item["abstract"] = None
    if absent := missing(row):
        item["noteMissing"] = absent
    return item


def link_routes(library: Library):
    router = APIRouter()

    @router.get("/_yy/papers/links")
    def links(after: str = Query("", pattern=r"^([a-f0-9]{32})?$")):
        # Include trashed PDFs. Their notes are retained and can be restored
        # independently. Never send PDF paths, titles or text to the scanner.
        with library.connect() as db:
            db.execute("BEGIN")
            book = db.execute("SELECT library_id FROM library_identity WHERE singleton=1").fetchone()[0]
            rows = db.execute("""SELECT p.paper_id AS paperId, o.seq, l.name AS noteName,
                                 l.has_summary AS summary, l.has_citation AS citation
                                 FROM paper_processing p
                                 LEFT JOIN paper_note_links l USING(paper_id)
                                 LEFT JOIN paper_outbox o USING(paper_id)
                                 WHERE p.note_state='done' AND p.paper_id>?
                                 ORDER BY p.paper_id LIMIT 200""", (after,)).fetchall()
            return {"libraryId": book, "papers": [dict(r) for r in rows],
                    "next": rows[-1]["paperId"] if len(rows) == 200 else None}

    @router.post("/_yy/papers/links")
    def sync(body: Snapshot):
        with library.connect(write=True) as db:
            if body.libraryId != db.execute("SELECT library_id FROM library_identity WHERE singleton=1").fetchone()[0]:
                raise HTTPException(409, "文献库已切换。")
            changed = 0
            for entry in body.changes:
                check_name(entry.paperId, entry.noteName)
                # Compare the import sequence to ignore a scan racing with a
                # newly approved task. The original outbox stays completed.
                changed += db.execute("""
                    INSERT INTO paper_note_links(paper_id, name, has_summary, has_citation)
                    SELECT p.paper_id, ?, ?, ? FROM paper_processing p
                    LEFT JOIN paper_outbox o USING(paper_id)
                    WHERE p.paper_id=? AND p.note_state='done' AND o.seq IS ?
                    ON CONFLICT(paper_id) DO UPDATE SET
                        name=COALESCE(excluded.name, paper_note_links.name),
                        has_summary=excluded.has_summary, has_citation=excluded.has_citation
                    WHERE has_summary!=excluded.has_summary OR has_citation!=excluded.has_citation
                       OR (name IS NULL AND excluded.name IS NOT NULL)
                """, (entry.noteName, entry.summary, entry.citation, entry.paperId, entry.seq)).rowcount
            return {"changed": changed}

    return router
