"""Private project-local conversations and reservations for empty Orca branches."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import json
import sqlite3
from uuid import uuid4

from fastapi import HTTPException

from .manuscript import directory, reject_link


def init_openings(store):
    # Before multiple conversations, only one branch could be pending per project.
    # Keep all existing reservations, including those interrupted before a receipt.
    with store.connect(write=True) as db:
        legacy = any(col["name"] == "project" and col["pk"]
                     for col in db.execute("PRAGMA table_info(writer_opening)"))
        if legacy:
            db.execute("ALTER TABLE writer_opening RENAME TO writer_opening_old")
        db.execute("""CREATE TABLE IF NOT EXISTS writer_opening (
            project TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, session TEXT PRIMARY KEY)""")
        if legacy:
            db.execute("INSERT INTO writer_opening SELECT project,session FROM writer_opening_old")
            db.execute("DROP TABLE writer_opening_old")


@contextmanager
def history(store, uid, *, readonly=False):
    # Outside the manuscript tree, therefore absent from snapshots, exports and
    # source context. Permanent deletion removes this project's private data.
    with store.lock:
        store.root(uid)
        base = store.data
        for name in ("private", uid):
            base = base / name
            if readonly and not base.exists():
                yield None
                return
            if not readonly:
                base.mkdir(exist_ok=True)
            directory(base)
        path = base / "writer.sqlite3"
        if path.exists() or path.is_symlink():
            reject_link(path.lstat())
        elif readonly:
            yield None
            return
        source = path.as_uri() + "?mode=ro" if readonly else path
        with closing(sqlite3.connect(source, uri=readonly)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            if readonly:
                yield db
                return
            db.execute("CREATE TABLE IF NOT EXISTS chats (identity TEXT PRIMARY KEY, state TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS exchanges (
                bot TEXT, question TEXT, answer TEXT, files TEXT, revision TEXT,
                conversation TEXT NOT NULL DEFAULT 'default')""")
            columns = {col["name"] for col in db.execute("PRAGMA table_info(exchanges)")}
            if "conversation" not in columns:
                db.execute("ALTER TABLE exchanges ADD COLUMN conversation TEXT NOT NULL DEFAULT 'default'")
            if "user_id" not in columns:
                # Give pre-upgrade messages stable IDs without inventing their times.
                for column in ("user_id", "assistant_id", "started_at", "answered_at", "reply_to",
                               "inherited_from", "turn_id", "recovered_text"):
                    db.execute(f"ALTER TABLE exchanges ADD COLUMN {column} TEXT")
                db.execute("UPDATE exchanges SET user_id=lower(hex(randomblob(16))), "
                           "assistant_id=lower(hex(randomblob(16)))")
                db.execute("CREATE UNIQUE INDEX by_user_message ON exchanges(user_id)")
                db.execute("CREATE UNIQUE INDEX by_assistant_message ON exchanges(assistant_id)")
                db.execute("CREATE UNIQUE INDEX by_turn ON exchanges(turn_id) WHERE turn_id IS NOT NULL")
            if "task_before" not in columns:
                db.execute("ALTER TABLE exchanges ADD COLUMN task_before TEXT")
                db.execute("ALTER TABLE exchanges ADD COLUMN counts TEXT")
            if "changes" not in columns:
                db.execute("ALTER TABLE exchanges ADD COLUMN changes TEXT")
                db.execute("ALTER TABLE exchanges ADD COLUMN failed INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE INDEX IF NOT EXISTS by_conversation ON exchanges(bot,conversation)")
            db.execute("""CREATE TABLE IF NOT EXISTS conversations (
                bot TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, recent INTEGER NOT NULL,
                PRIMARY KEY(bot,id))""")
            yield db


def _title(instruction):
    text = " ".join(instruction.split())
    return text[:32] + ("…" if len(text) > 32 else "")


def _default(db, bot):
    if db.execute("SELECT 1 FROM conversations WHERE bot=? AND id='default'", (bot,)).fetchone():
        return
    first = db.execute("""SELECT question FROM exchanges WHERE bot=? AND conversation='default'
                          ORDER BY rowid LIMIT 1""", (bot,)).fetchone()
    title = _title(first[0].partition("\n\n补充要求：")[0]) if first else ""
    db.execute("INSERT INTO conversations VALUES (?,'default',?,0)", (bot, title))


def require_conversation(db, bot, conversation):
    if conversation == "default":
        _default(db, bot)
    elif not db.execute("SELECT 1 FROM conversations WHERE bot=? AND id=?", (bot, conversation)).fetchone():
        raise HTTPException(404, "找不到此项目的小编对话，请重新选择。")


def conversations(store, uid, bot):
    with history(store, uid) as db:
        _default(db, bot)
        return [{"id": cid, "title": title or "新对话"} for cid, title in db.execute(
            "SELECT id,title FROM conversations WHERE bot=? ORDER BY recent DESC", (bot,))]


def create_conversation(store, uid, bot, source=None):
    with history(store, uid) as db:
        _default(db, bot)
        cid = uuid4().hex
        title = _inherit(db, bot, cid, source) if source else ""
        db.execute("""INSERT INTO conversations (bot,id,title,recent)
                      SELECT ?,?,?,MAX(recent)+1 FROM conversations WHERE bot=?""", (bot, cid, title, bot))
        return {"id": cid, "title": title or "新对话"}


# Each inherited exchange has new local message IDs, but points directly at
# immutable content. Nested branches never follow a chain or copy a manuscript.
_CONTENT = """FROM exchanges e JOIN exchanges s
              ON s.user_id=COALESCE(e.inherited_from,e.user_id) AND s.bot=e.bot"""
_FIELDS = """SELECT e.user_id,e.assistant_id,e.reply_to,s.question,s.answer,s.files,s.revision,
                    s.started_at,s.answered_at,s.recovered_text,s.task_before,s.counts,s.changes,s.failed """


def require_message(db, bot, conversation, message_id):
    row = db.execute("""SELECT e.rowid AS position,e.user_id,e.assistant_id,
                        substr(s.question,1,4097) AS question,substr(s.answer,1,4097) AS answer """
                     + _CONTENT + """ WHERE e.bot=? AND e.conversation=?
                       AND (e.user_id=? OR e.assistant_id=?)""",
                     (bot, conversation, message_id, message_id)).fetchone()
    if not row:
        raise HTTPException(404, "找不到此对话中的消息，请重新选择。")
    return row


def _inherit(db, bot, cid, source):
    require_conversation(db, bot, source.conversationId)
    target = require_message(db, bot, source.conversationId, source.messageId)
    branch = source.action == "branch"
    if source.messageId != target["assistant_id" if branch else "user_id"]:
        raise HTTPException(422, "请从小编回复创建分支，或从自己的提问回溯。")
    # A rewind stops before the selected question. The original exchange and
    # project files stay intact. Match the 100-exchange transcript window.
    cutoff = target["position"] if branch else target["position"] - 1
    rows = db.execute("""SELECT user_id,assistant_id,reply_to,COALESCE(inherited_from,user_id) AS original
                         FROM exchanges WHERE bot=? AND conversation=? AND rowid<=?
                         ORDER BY rowid DESC LIMIT 100""", (bot, source.conversationId, cutoff)).fetchall()
    ids = {}
    for row in reversed(rows):
        for key in ("user_id", "assistant_id"):
            ids[row[key]] = uuid4().hex
        db.execute("""INSERT INTO exchanges (bot,conversation,user_id,assistant_id,reply_to,inherited_from)
                      VALUES (?,?,?,?,?,?)""",
                   (bot, cid, ids[row["user_id"]], ids[row["assistant_id"]],
                    ids.get(row["reply_to"]), row["original"]))
    return ("分支 · " if branch else "回溯 · ") + _title(target["question"])


def _clip(text, limit):
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _reply(db, bot, conversation, message_id):
    target = require_message(db, bot, conversation, message_id)
    user = message_id == target["user_id"]
    return {"id": message_id, "role": "user" if user else "assistant",
            "text": _clip(target["question" if user else "answer"], 4096)}


def conversation_context(store, uid, body, *, initial=False):
    """Resolve only server-owned text. Never forward IDs or recovered raw patches."""
    context = {}
    with history(store, uid) as db:
        bot, cid = body.botId, body.conversationId
        require_conversation(db, bot, cid)
        if initial or cid != "default":
            rows = db.execute("""SELECT e.inherited_from,substr(s.question,1,2049) AS question,
                                 substr(s.answer,1,4097) AS answer """ + _CONTENT +
                              " WHERE e.bot=? AND e.conversation=? ORDER BY e.rowid DESC LIMIT 12",
                              (bot, cid))
            remaining, past = 16000, []
            for row in rows:
                # Once this conversation has a verified local answer, its Orca
                # branch already contains the background from the first send.
                if not initial and not row["inherited_from"]:
                    break
                question, answer = _clip(row["question"], 2048), _clip(row["answer"], 4096)
                remaining -= len(question) + len(answer)
                if remaining < 0:
                    break
                past.append({"用户": question, "小编": answer})
            if past:
                context["分支对话历史"] = past[::-1]
        if body.replyTo:
            target = _reply(db, bot, cid, body.replyTo)
            context["引用消息"] = {"角色": "用户" if target["role"] == "user" else "小编",
                               "原文": target["text"]}
    return context


def _pair(db, bot, conversation, row, before):
    user = {"id": row["user_id"], "role": "user", "text": row["question"], "files": [],
            "createdAt": row["started_at"], "revision": row["revision"]}
    if row["reply_to"]:
        user["replyTo"] = _reply(db, bot, conversation, row["reply_to"])
    files = json.loads(row["files"])
    assistant = {"id": row["assistant_id"], "role": "assistant", "text": row["answer"],
                 "files": files, "createdAt": row["answered_at"], "revision": row["revision"],
                 "before": row["task_before"] or (before.get(row["revision"]) if files else None)}
    if row["counts"]:
        assistant["counts"] = json.loads(row["counts"])
    if row["changes"]:
        assistant["changes"] = json.loads(row["changes"])
    if row["failed"]:
        assistant["error"] = row["answer"]
    if row["recovered_text"] is not None:
        assistant["recoveredText"] = row["recovered_text"]
    return {"userMessage": user, "assistantMessage": assistant}


def _before(store, uid):
    revisions = [item["revision"] for item in store.history(uid, include_hidden=True)]
    return dict(zip(revisions, revisions[1:]))


def list_messages(store, uid, bot, conversation):
    with history(store, uid) as db:
        require_conversation(db, bot, conversation)
        rows = db.execute(_FIELDS + _CONTENT +
                          " WHERE e.bot=? AND e.conversation=? ORDER BY e.rowid DESC LIMIT 100",
                          (bot, conversation)).fetchall()
        before = _before(store, uid) if rows else {}
        result = []
        for row in reversed(rows):
            pair = _pair(db, bot, conversation, row, before)
            result.extend((pair["userMessage"], pair["assistantMessage"]))
        return result


def find_exchange(store, uid, bot, conversation, turn_id):
    if not turn_id:
        return None
    with history(store, uid) as db:
        row = db.execute(_FIELDS + ",e.bot,e.conversation " + _CONTENT + " WHERE e.turn_id=?", (turn_id,)).fetchone()
        if not row:
            return None
        if row["bot"] != bot or row["conversation"] != conversation:
            raise HTTPException(409, "此任务属于另一条对话，请重新选择。")
        pair = _pair(db, bot, conversation, row, _before(store, uid))
        message = pair["assistantMessage"]
        return {**pair, **{k: message[k] for k in (
            "text", "files", "revision", "before", "counts", "changes", "error", "recoveredText"
        ) if k in message}}


def record_exchange(store, uid, body, question, answer, started_at=None, turn_id=None, recovered_text=None,
                    *, answered_at=None):
    with history(store, uid) as db:
        require_conversation(db, body.botId, body.conversationId)
        user_id, assistant_id = uuid4().hex, uuid4().hex
        if answered_at is None and recovered_text is None:
            answered_at = datetime.now(timezone.utc).isoformat()
        db.execute("""INSERT INTO exchanges (bot,conversation,question,answer,files,revision,user_id,
                      assistant_id,reply_to,started_at,answered_at,turn_id,recovered_text,task_before,counts,
                      changes,failed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                   (body.botId, body.conversationId, question, answer["text"],
                    json.dumps(answer["files"]), answer["revision"], user_id, assistant_id,
                    body.replyTo, started_at, answered_at, turn_id, recovered_text, answer.get("before"),
                    json.dumps(answer["counts"]) if answer.get("counts") else None,
                    json.dumps(answer["changes"], ensure_ascii=False) if answer.get("changes") else None,
                    bool(answer.get("error"))))
        db.execute("""UPDATE conversations SET title=CASE WHEN title='' THEN ? ELSE title END,
                      recent=(SELECT MAX(recent)+1 FROM conversations WHERE bot=?) WHERE bot=? AND id=?""",
                   (_title(body.instruction), body.botId, body.botId, body.conversationId))
        row = db.execute(_FIELDS + _CONTENT + " WHERE e.user_id=?", (user_id,)).fetchone()
        return _pair(db, body.botId, body.conversationId, row, _before(store, uid))
