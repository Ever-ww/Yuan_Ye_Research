"""SQLite stores logical paths. Only generated IDs are used for files on disk."""

import json
import os
import re
import shutil
import sqlite3
import stat
import unicodedata
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO
from uuid import uuid4

from fastapi import HTTPException, UploadFile
from pypdf import PdfReader
from pypdf.errors import DependencyError, FileNotDecryptedError

from yy.diagnostics import log_event, span

MAX_PDF = 100 * 1024 * 1024

CITATION_COLUMN = """citation_count INTEGER CHECK (
    citation_count IS NULL OR (typeof(citation_count)='integer' AND citation_count > 0)
)"""

SCHEMA = f"""
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    parentId TEXT REFERENCES items(id),
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    nameKey TEXT NOT NULL,
    modified TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    favorite INTEGER NOT NULL DEFAULT 0,
    recent TEXT,
    trashId TEXT,
    title TEXT,
    author TEXT,
    year TEXT,
    pages INTEGER,
    abstract TEXT,
    bookmarks TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS folders ON items(parentId);
CREATE UNIQUE INDEX IF NOT EXISTS active_names
    ON items(IFNULL(parentId, ''), nameKey) WHERE trashId IS NULL;
CREATE TABLE IF NOT EXISTS library_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    library_id TEXT NOT NULL
);
INSERT OR IGNORE INTO library_identity VALUES (1, lower(hex(randomblob(16))));
CREATE TABLE IF NOT EXISTS paper_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id TEXT NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
    created TEXT NOT NULL,
    citations_only INTEGER NOT NULL DEFAULT 0 CHECK (citations_only IN (0, 1))
);
CREATE TABLE IF NOT EXISTS paper_backfill (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    bot_id TEXT NOT NULL,
    include_citations INTEGER NOT NULL DEFAULT 0 CHECK (include_citations IN (0, 1))
);
CREATE TABLE IF NOT EXISTS paper_processing (
    paper_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    inspected INTEGER NOT NULL DEFAULT 0,
    note_state TEXT CHECK (note_state IN ('waiting','running','blocked','done')),
    note_abstract TEXT,
    manual_bot TEXT,
    {CITATION_COLUMN}
);
CREATE TABLE IF NOT EXISTS paper_note_links (
    paper_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    name TEXT,
    has_summary INTEGER NOT NULL DEFAULT 1 CHECK (has_summary IN (0,1)),
    has_citation INTEGER NOT NULL DEFAULT 1 CHECK (has_citation IN (0,1)),
    generated_abstract INTEGER NOT NULL DEFAULT 0 CHECK (generated_abstract IN (0,1)),
    summary_only INTEGER NOT NULL DEFAULT 0 CHECK (summary_only IN (0,1))
);
CREATE TABLE IF NOT EXISTS paper_chats (
    paper_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    destination TEXT NOT NULL,
    session_id TEXT NOT NULL,
    chat_session_id TEXT,
    last_turn TEXT,
    request_id TEXT,
    prompt_hash TEXT,
    PRIMARY KEY (paper_id, destination)
);
CREATE TABLE IF NOT EXISTS paper_annotations (
    paper_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    text TEXT NOT NULL,
    rects TEXT NOT NULL,
    highlighted INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT 'yellow',
    PRIMARY KEY (paper_id, id)
);
CREATE TABLE IF NOT EXISTS paper_answers (
    position INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    paper_id TEXT NOT NULL,
    anchor_id TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    created TEXT NOT NULL,
    FOREIGN KEY (paper_id, anchor_id) REFERENCES paper_annotations(paper_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS answers_by_anchor ON paper_answers(paper_id, anchor_id);
CREATE TABLE IF NOT EXISTS paper_publications (
    paper_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    doi TEXT NOT NULL,
    publication TEXT NOT NULL,
    venue_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_ratings (
    venue_key TEXT PRIMARY KEY,
    metrics TEXT NOT NULL,
    checked TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_metric_options (
    metric_key TEXT PRIMARY KEY,
    label TEXT NOT NULL
);
"""

# Independent deletions remain in the trash when their parent is restored.
SUBTREE = """
WITH RECURSIVE tree(id) AS (
    SELECT ? UNION ALL
    SELECT items.id FROM items JOIN tree ON items.parentId=tree.id
)
"""

# A deleted Note file still has a link row. Reimport must respect that choice.
RESTORABLE_PAPERS = """
SELECT i.id FROM items i
WHERE i.kind='pdf' AND i.trashId IS NOT NULL AND i.nameKey=?
  AND (EXISTS (SELECT 1 FROM paper_processing WHERE paper_id=i.id AND note_state='done')
       OR EXISTS (SELECT 1 FROM paper_note_links WHERE paper_id=i.id))
"""


def _file_identity(info: os.stat_result) -> tuple[int, ...] | None:
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        return None
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _stored_identity(path: Path) -> tuple[int, ...] | None:
    try:
        if path.resolve(strict=True) == path:
            return _file_identity(path.lstat())
    except (OSError, RuntimeError):
        pass
    return None


def _same_content(stored: BinaryIO, incoming: BinaryIO) -> bool:
    incoming.seek(0)
    while block := stored.read(256 * 1024):
        if block != incoming.read(len(block)):
            return False
    return not incoming.read(1)


def _migrate_citation_count(db: sqlite3.Connection):
    if not any(row["name"] == "citation_count" for row in db.execute("PRAGMA table_info(paper_processing)")):
        db.execute(f"ALTER TABLE paper_processing ADD COLUMN {CITATION_COLUMN}")
        return
    schema = db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='paper_processing'").fetchone()[0]
    if re.search(r"\bcitation_count\s+BETWEEN\s+1\s+AND\s+6\b", schema, re.I):
        # SQLite can't alter a CHECK in place. Replace just this column inside
        # the startup transaction, preserving the old count and all other fields.
        db.execute("ALTER TABLE paper_processing RENAME COLUMN citation_count TO previous_count")
        db.execute(f"ALTER TABLE paper_processing ADD COLUMN {CITATION_COLUMN}")
        db.execute("UPDATE paper_processing SET citation_count=previous_count WHERE previous_count IS NOT NULL")
        db.execute("ALTER TABLE paper_processing DROP COLUMN previous_count")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def clean_name(value: str, *, pdf: bool = False) -> str:
    value = unicodedata.normalize("NFC", value.strip())
    if not value or value.endswith(".") or re.search(r'[\x00-\x1f\\/:*?"<>|]', value):
        raise HTTPException(422, "请使用有效名称，不能含有路径或特殊字符。")
    if pdf and not value.lower().endswith(".pdf"):
        value += ".pdf"
    if len(value) > 255 or (pdf and not value[:-4].strip()):
        raise HTTPException(422, "请填写文件名，完整名称不能超过 255 个字符。")
    return value


def metadata(stream: BinaryIO) -> dict:
    stream.seek(0)
    if b"%PDF-" not in stream.read(1024):
        raise HTTPException(422, "文件内容不是 PDF，请检查后重试。")
    stream.seek(0)
    try:
        reader = PdfReader(stream, strict=False)
        pages = len(reader.pages)
        if not pages:
            raise ValueError("empty")
    except (DependencyError, FileNotDecryptedError) as exc:
        log_event("read", "paper.encrypted", level="warn", error=exc)
        raise HTTPException(422, "此 PDF 受密码或加密保护，请上传已解锁的文件。") from None
    except Exception as exc:
        log_event("read", "paper.corrupt", level="warn", error=exc)
        raise HTTPException(422, "无法读取此 PDF，文件可能损坏。") from None

    result = {"pages": pages}
    # Incomplete or unreadable metadata should never prevent reading the paper.
    try:
        info = reader.metadata or {}

        def field(key: str) -> str | None:
            value = info.get(key)
            return (value.strip()[:10000] or None) if isinstance(value, str) else None

        result["title"] = field("/Title")
        result["author"] = field("/Author")
        result["abstract"] = field("/Abstract")
        # CreationDate and Subject do not indicate publication year or abstract.
        year = info.get("/PublicationYear") or info.get("/Year")
        if re.fullmatch(r"\d{4}", str(year)):
            result["year"] = str(year)
    except Exception as exc:
        log_event("read", "paper.metadata.unavailable", level="warn", error=exc)
    return result


def item(row: sqlite3.Row | None) -> dict:
    if row is None:
        raise HTTPException(404, "找不到该文献或文件夹。")
    data = dict(row)
    data.pop("nameKey")
    data["deleted"] = data.pop("trashId") is not None
    data["favorite"] = bool(data["favorite"])
    data["bookmarks"] = json.loads(data["bookmarks"])
    return data


def get(db: sqlite3.Connection, uid: str) -> dict:
    return item(db.execute("SELECT * FROM items WHERE id=?", (uid,)).fetchone())


def check_parent(db: sqlite3.Connection, parent_id: str | None):
    if parent_id is not None:
        parent = get(db, parent_id)
        if parent["kind"] != "folder" or parent["deleted"]:
            raise HTTPException(409, "目标文件夹不可用，请选择其他目录或先恢复上级目录。")


class Library:
    def __init__(self, root: Path):
        self.files = root / "files"
        self.files.mkdir(parents=True, exist_ok=True)
        self.database = root / "library.sqlite3"
        with self.connect() as db:
            # Lock before checking the schema so concurrent starts cannot both
            # attempt to add a missing column.
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
            if not any(row["name"] == "color" for row in db.execute("PRAGMA table_info(paper_annotations)")):
                db.execute("ALTER TABLE paper_annotations ADD COLUMN color TEXT NOT NULL DEFAULT 'yellow'")
            if not any(row["name"] == "chat_session_id" for row in db.execute("PRAGMA table_info(paper_chats)")):
                db.execute("ALTER TABLE paper_chats ADD COLUMN chat_session_id TEXT")
            _migrate_citation_count(db)
            # Existing opt-ins covered unprocessed PDFs only. Keep that scope
            # until the user confirms another model pass for missing citations.
            if not any(row["name"] == "include_citations" for row in db.execute("PRAGMA table_info(paper_backfill)")):
                db.execute("ALTER TABLE paper_backfill ADD COLUMN include_citations INTEGER NOT NULL DEFAULT 0 "
                           "CHECK (include_citations IN (0, 1))")
            if not any(row["name"] == "citations_only" for row in db.execute("PRAGMA table_info(paper_outbox)")):
                db.execute("ALTER TABLE paper_outbox ADD COLUMN citations_only INTEGER NOT NULL DEFAULT 0 "
                           "CHECK (citations_only IN (0, 1))")

    @contextmanager
    def connect(self, write=False):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except sqlite3.IntegrityError:
                raise HTTPException(409, "目标目录已有同名项目，请先改名或移走同名项目。") from None

    def items(self) -> list:
        with self.connect() as db:
            return [item(row) for row in db.execute("SELECT * FROM items")]

    def paper_chat(self, paper_id: str, destination: str) -> dict | None:
        with self.connect() as db:
            row = db.execute(
                "SELECT session_id AS id, chat_session_id AS chatSessionId, last_turn AS lastTurn, request_id AS requestId, "
                "prompt_hash AS promptHash FROM paper_chats WHERE paper_id=? AND destination=?",
                (paper_id, destination),
            ).fetchone()
        return {k: v for k, v in dict(row).items() if v is not None} if row else None

    def reset_paper_chat(self, paper_id: str, destination: str):
        # Only forget this private routing checkpoint. No Orca session, PDF,
        # annotation, translation or other paper is deleted.
        with self.connect(write=True) as db:
            self.require_pdf(db, paper_id)
            db.execute("DELETE FROM paper_chats WHERE paper_id=? AND destination=?", (paper_id, destination))

    def save_paper_chat(self, paper_id: str, destination: str, chat: dict):
        # Store only private routing metadata. No prompt, reply, title or pairing credentials.
        with self.connect(write=True) as db:
            result = db.execute(
                "INSERT INTO paper_chats (paper_id, destination, session_id, chat_session_id, last_turn, request_id, prompt_hash) "
                "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(paper_id, destination) DO UPDATE SET "
                "chat_session_id=COALESCE(excluded.chat_session_id, paper_chats.chat_session_id), "
                "last_turn=excluded.last_turn, request_id=excluded.request_id, prompt_hash=excluded.prompt_hash "
                "WHERE paper_chats.session_id=excluded.session_id AND (paper_chats.chat_session_id IS NULL "
                "OR excluded.chat_session_id IS NULL OR paper_chats.chat_session_id=excluded.chat_session_id)",
                (paper_id, destination, chat["id"], chat.get("chatSessionId"), chat.get("lastTurn"),
                 chat.get("requestId"), chat.get("promptHash")),
            )
            if result.rowcount != 1:
                raise HTTPException(409, "论文已关联其他聊天，请检查 Orca 中的对应会话。")

    def _restore_import(self, root: Path, name: str, parent_id: str | None, upload: UploadFile) -> dict | None:
        key = name.casefold()
        with self.connect() as db:
            candidates = db.execute(
                RESTORABLE_PAPERS + " ORDER BY i.parentId IS ? DESC, i.modified DESC, i.rowid DESC",
                (key, parent_id),
            ).fetchall()

        # Compare complete files without holding a SQLite lock. The filename,
        # size and first-page metadata are insufficient to identify a revision.
        for (uid,) in candidates:
            if not re.fullmatch(r"[a-f0-9]{32}", uid):
                continue
            path = root / f"{uid}.pdf"
            identity = _stored_identity(path)
            if identity is None:
                continue
            with path.open("rb") as stored:
                info = os.fstat(stored.fileno())
                if _file_identity(info) != identity or (upload.size is not None and info.st_size != upload.size):
                    continue
                if not _same_content(stored, upload.file):
                    continue
            with self.connect(write=True) as db:
                check_parent(db, parent_id)
                # A parent folder may still be in the trash. Only move this PDF,
                # retaining its ID, annotations, processing state and event history.
                if _stored_identity(path) != identity or not db.execute(
                    f"""UPDATE items SET parentId=?, name=?, trashId=NULL
                        WHERE id=? AND id IN ({RESTORABLE_PAPERS})""",
                    (parent_id, name, uid, key),
                ).rowcount:
                    raise HTTPException(409, "回收站中的文献已变化，请重新导入。")
                return get(db, uid)
        return None

    def create(self, name: str, parent_id: str | None, upload: UploadFile | None = None) -> dict:
        return self.create_with_status(name, parent_id, upload)[0]

    def create_with_status(self, name: str, parent_id: str | None,
                           upload: UploadFile | None = None) -> tuple[dict, bool]:
        """Return the item and whether it was restored instead of newly created."""
        uid = uuid4().hex
        kind = "pdf" if upload else "folder"
        name = clean_name(name)
        fields = {}
        size = 0
        root = self.files
        if upload:
            if not name.lower().endswith(".pdf"):
                raise HTTPException(422, "目前只支持上传 .pdf 文件。")
            size = upload.size or 0
            if size > MAX_PDF:
                raise HTTPException(413, "单个 PDF 不能超过 100 MiB。")
            with span("read", "paper.parse", sizeBytes=size) as metrics:
                fields = metadata(upload.file)
                metrics["pages"] = fields["pages"]
            root = self.files.parent.resolve(strict=True) / self.files.name
            if root.resolve(strict=True) != root:
                raise HTTPException(409, "文献文件路径已变化，请检查文献库目录。")
            restored = self._restore_import(root, name, parent_id, upload)
            if restored:
                return restored, True

        target = root / f"{uid}.pdf"
        created = False
        try:
            with span("read", "library.create", hasPdf=bool(upload)), self.connect(write=True) as db:
                check_parent(db, parent_id)
                timestamp = now()
                db.execute(
                    """INSERT INTO items(id, parentId, kind, name, nameKey, modified, size,
                                         title, author, year, pages, abstract)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (uid, parent_id, kind, name, name.casefold(), timestamp, size,
                     fields.get("title"), fields.get("author"), fields.get("year"),
                     fields.get("pages"), fields.get("abstract")),
                )
                if upload:
                    upload.file.seek(0)
                    with target.open("xb") as output:
                        created = True
                        shutil.copyfileobj(upload.file, output)
                    # Only a new upload emits an import event. Older papers may
                    # be submitted separately by manual request or opt-in backfill.
                    db.execute("INSERT INTO paper_outbox(paper_id, created) VALUES (?, ?)", (uid, timestamp))
                return get(db, uid), False
        except Exception:
            if created:
                target.unlink(missing_ok=True)
            raise

    def require_pdf(self, db: sqlite3.Connection, uid: str) -> dict:
        entry = get(db, uid)
        path = self.files / f"{entry['id']}.pdf"
        if entry["kind"] != "pdf" or entry["deleted"] or not path.is_file():
            raise HTTPException(404, "找不到 PDF 原件，请检查文献是否已删除。")
        return entry

    def pdf(self, uid: str) -> Path:
        with self.connect() as db:
            entry = self.require_pdf(db, uid)
        return self.files / f"{entry['id']}.pdf"

    def paper_source(self, db: sqlite3.Connection, uid: str) -> tuple[dict, Path]:
        """Resolve only the library's copy, never a filename or path from the client."""
        if not re.fullmatch(r"[a-f0-9]{32}", uid):
            raise HTTPException(404, "找不到该文献。")
        entry = self.require_pdf(db, uid)
        try:
            # Resolve the configured data root first. A link replacing either
            # files/ or a PDF inside it must not redirect a Bot to another file.
            path = self.files.parent.resolve(strict=True) / self.files.name / f"{uid}.pdf"
            if path.resolve(strict=True) != path or path.stat().st_nlink != 1:
                raise HTTPException(409, "文献文件路径已变化，请重新导入 PDF。")
        except (OSError, RuntimeError):
            raise HTTPException(409, "无法确认文献文件路径。") from None
        return entry, path

    def question_source(self, uid: str) -> tuple[dict, Path]:
        with self.connect() as db:
            return self.paper_source(db, uid)

    def update(self, uid: str, changes: dict) -> dict:
        with self.connect(write=True) as db:
            current = get(db, uid)
            if "deleted" in changes:
                if len(changes) != 1:
                    raise HTTPException(422, "删除或恢复时请勿同时更改其他属性。")
                if changes["deleted"] == current["deleted"]:
                    return current
                if current["deleted"]:
                    check_parent(db, current["parentId"])
                    db.execute("UPDATE items SET trashId=NULL WHERE trashId=?", (uid,))
                else:
                    db.execute(SUBTREE + """
                        UPDATE items SET trashId=? WHERE id IN tree AND trashId IS NULL
                    """, (uid, uid))
                return get(db, uid)

            if current["deleted"]:
                raise HTTPException(409, "请先从回收站恢复该项目。")
            pdf = current["kind"] == "pdf"
            if "parentId" in changes:
                parent = changes["parentId"]
                check_parent(db, parent)
                if not pdf and parent is not None and db.execute(
                    SUBTREE + "SELECT 1 FROM tree WHERE id=?", (uid, parent)
                ).fetchone():
                    raise HTTPException(409, "不能将文件夹移入自身或其子目录。")
                current["parentId"] = parent
            if "name" in changes:
                current["name"] = clean_name(changes["name"], pdf=pdf)
            if "name" in changes or "parentId" in changes:
                current["modified"] = now()
            if "favorite" in changes:
                current["favorite"] = changes["favorite"]
            if "bookmarks" in changes:
                marks = changes["bookmarks"]
                if not pdf or any(page < 1 or page > current["pages"] for page in marks):
                    raise HTTPException(422, "请使用 PDF 中有效的页码添加书签。")
                current["bookmarks"] = sorted(set(marks))
            if "recent" in changes:
                if not pdf:
                    raise HTTPException(422, "只能记录 PDF 的阅读时间。")
                current["recent"] = now()
            db.execute(
                """UPDATE items SET parentId=?, name=?, nameKey=?, modified=?,
                   favorite=?, bookmarks=?, recent=? WHERE id=?""",
                (current["parentId"], current["name"], current["name"].casefold(),
                 current["modified"], current["favorite"], json.dumps(current["bookmarks"]),
                 current["recent"], uid),
            )
            return current
