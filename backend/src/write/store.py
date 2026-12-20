"""Independent Write project catalog. All edits use the same revision check."""

import hashlib
import json
import os
import re
import shutil
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import NamedTuple
from uuid import uuid4

from fastapi import HTTPException

from . import manuscript as ms
from . import versions, working_tree

SCHEMA = """
CREATE TABLE IF NOT EXISTS items(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, nameKey TEXT NOT NULL,
    kind TEXT NOT NULL, parentId TEXT REFERENCES items(id) ON DELETE CASCADE,
    favorite INTEGER NOT NULL DEFAULT 0, trashId TEXT,
    modified TEXT NOT NULL, revision TEXT NOT NULL, main TEXT NOT NULL,
    manifest TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS live_names
    ON items(IFNULL(parentId, ''), nameKey) WHERE trashId IS NULL;
"""
TREE = """
WITH RECURSIVE tree(id) AS (
    SELECT ? UNION ALL SELECT items.id FROM items JOIN tree ON items.parentId=tree.id
)
"""
DEFAULT = b"""\\documentclass{article}
\\usepackage{amsmath}
\\usepackage{graphicx}
\\title{Untitled}
\\author{}
\\date{}

\\begin{document}
\\maketitle

\\begin{abstract}
Write your abstract here.
\\end{abstract}

\\section{Introduction}
Start writing here.

\\end{document}
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _public(row):
    if not row:
        raise HTTPException(404, "找不到项目或文件夹。")
    data = dict(row)
    del data["nameKey"], data["manifest"]
    data["deleted"] = data.pop("trashId") is not None
    data["favorite"] = bool(data["favorite"])
    return data


def _row(db, uid):
    if not re.fullmatch(r"[0-9a-f]{32}", uid):
        raise HTTPException(404, "找不到项目。")
    row = db.execute("SELECT * FROM items WHERE id=?", (uid,)).fetchone()
    if not row:
        raise HTTPException(404, "找不到项目或文件夹。")
    return row


def _parent(db, uid):
    if uid is not None:
        row = _row(db, uid)
        if row["kind"] != "folder" or row["trashId"]:
            raise HTTPException(409, "目标文件夹无效或已删除。")


def _task(db, uid):
    return db.execute("SELECT baseline,owner FROM writer_tasks WHERE project=?", (uid,)).fetchone()


def _allow_delete(db, uid):
    if db.execute(TREE + "SELECT 1 FROM writer_tasks WHERE project IN tree", (uid,)).fetchone():
        raise HTTPException(409, "项目中有未结束的小编任务，暂时无法删除。")


def _diff(db, root, row, start, end=None, *, summary=False, path=None, kind=None):
    tree = json.loads(row["manifest"])
    if path is not None:
        ms.check_path(path)
    before, a = versions.past(db, root, row["id"], tree, start, path)
    after, b = versions.past(db, root, row["id"], tree, end or row["revision"], path)
    result = versions.compare(root, before, after, summary=summary)
    if a != b and path in (None, "主文件"):
        result.append({"path": "主文件", "kind": "main", "diff": "" if summary else f"- {a}\n+ {b}",
                       "added": 0, "removed": 0})
    return [item for item in result if not kind or item["kind"] == kind]


class RecoveryIssue(NamedTuple):
    status: int = 409
    detail: str = "上次保存未完成，请在项目库中重试恢复。"
    compare: bool = False


class Store:
    def __init__(self, data: Path):
        self.data = data.resolve()
        self.work = self.data / "projects"
        self.private = self.data / "private"
        self.journal = self.data / "pending"
        self.lock = RLock()
        self.build_feedback = {}
        self._stamps = {}
        self._recovery_errors: dict[str, RecoveryIssue] = {}
        for folder in (self.work, self.private, self.journal):
            folder.mkdir(parents=True, exist_ok=True)
            ms.directory(folder)
        self.database = self.data / "write.sqlite3"
        with self.connect() as db:
            db.executescript(SCHEMA + versions.SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            if not any(col["name"] == "owner" for col in db.execute("PRAGMA table_info(writer_tasks)")):
                db.execute("ALTER TABLE writer_tasks ADD COLUMN owner TEXT")
            for uid in self._pending():
                self._recover(db, uid)

    @contextmanager
    def connect(self, write=False):
        with self.lock, closing(sqlite3.connect(self.database)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except sqlite3.IntegrityError:
                raise HTTPException(409, "该目录已有同名项目或文件夹。") from None

    def _pending(self):
        # A failed rollback can also leave a new journal while Write is running.
        return {p.name for p in ms.directory(self.journal).iterdir() if re.fullmatch(r"[0-9a-f]{32}", p.name)}

    def _recover(self, db, uid):
        # Only isolate failures of this project's files. Database and shared
        # directory errors must still surface to the service.
        root = ms.directory(self.work) / uid
        stage = ms.directory(self.journal) / uid
        try:
            versions.recover(db, root, stage)
        except HTTPException as error:
            self._recovery_errors[uid] = RecoveryIssue(409, error.detail, isinstance(error, versions.TextConflict))
        except OSError:
            self._recovery_errors[uid] = RecoveryIssue(503, "无法读写恢复文件，请检查文件占用、访问权限和磁盘空间。")
        else:
            self._recovery_errors.pop(uid, None)
            self._stamps.pop(uid, None)
            self.build_feedback.pop(uid, None)

    def _check_pending(self, uid):
        stage = ms.directory(self.journal) / uid
        try:
            stage.lstat()
        except FileNotFoundError:
            return
        issue = self._recovery_errors.get(uid, RecoveryIssue())
        raise HTTPException(issue.status, issue.detail)

    def _check_tree(self, db, uid):
        pending = self._pending()
        if pending and any(row[0] in pending for row in db.execute(TREE + "SELECT id FROM tree", (uid,))):
            raise HTTPException(409, "所选内容包含待恢复的项目，请先在项目库中处理。")

    def retry_recovery(self, uid, revision):
        with self.connect(True) as db:
            row = _row(db, uid)
            if row["kind"] != "project" or row["revision"] != revision:
                raise HTTPException(409, "项目状态已变化，请刷新项目库后再试。")
            if uid in self._pending():
                self._recover(db, uid)
                self._check_pending(uid)
            return _public(row)

    def review_recovery(self, uid, *, revision=None, token=None):
        """Compare a single external edit, or record the exact edit the user reviewed."""
        with self.connect(write=token is not None) as db:
            row = _row(db, uid)
            if (row["kind"] != "project" or row["trashId"] or _task(db, uid)
                    or uid not in self._pending() or not self._recovery_errors.get(uid, RecoveryIssue()).compare):
                raise HTTPException(409, "项目当前无法对比恢复，请刷新项目库后核对。")
            manifest = json.loads(row["manifest"])
            plan, path, before = versions.review_swap(db, self.journal / uid, manifest)
            root = self._root(uid)
            tree, main, _ = working_tree.scan(root, manifest, row["main"], {})
            current = tree.get(path)
            if (main != row["main"] or current is None or ms.size(current) > ms.MAX_TEXT
                    or {**tree, path: manifest[path]} != manifest or ms.signature(current) == plan["new"][path]):
                raise HTTPException(409, "工作目录已有其他变化，无法只保留这个文件。请核对后重试恢复。")
            # Bind confirmation to both the original transaction and the reviewed bytes.
            fingerprint = hashlib.sha256(json.dumps(
                [uid, row["revision"], plan, ms.signature(current)], sort_keys=True
            ).encode()).hexdigest()
            if token is None:
                changes = versions.compare(root, {path: before}, {path: current})
                return {"revision": row["revision"], "token": fingerprint, "changes": changes}
            if revision != row["revision"] or token != fingerprint:
                raise HTTPException(409, "文件或恢复记录已变化，请重新查看差异。")

            # The plan's revision is also the existing crash-safe commit marker.
            # Record the disk change without replacing the file. Both versions
            # must be visible in history before a backup can be cleaned up.
            project = _public(row)
            project.update(revision=plan["revision"], modified=now())
            if db.execute("SELECT 1 FROM drafts WHERE revision=?", (revision,)).fetchone():
                versions.publish(db, revision, "恢复前的草稿", row["modified"])
            versions.adopt(db, project, manifest, tree)
            versions.publish(db, project["revision"], "恢复时保留的磁盘文件", project["modified"])
            ms.load(root, path, ms.signature(current))
            db.commit()
            self._recover(db, uid)
            self._check_pending(uid)
            return project

    def _project(self, db, uid, revision=None):
        row = _row(db, uid)
        if row["trashId"] or row["kind"] != "project":
            raise HTTPException(404, "项目已删除或无法打开。")
        self._check_pending(uid)
        if revision is not None and revision != row["revision"]:
            raise HTTPException(409, "项目已有更新，未覆盖新内容。请保留当前编辑并重新打开项目。")
        return row

    def _root(self, uid):
        return ms.directory(ms.directory(self.work) / uid)

    def root(self, uid):
        with self.connect() as db:
            self._project(db, uid)
            return self._root(uid)

    def items(self):
        with self.connect() as db:
            pending = self._pending()
            items = [_public(r) for r in db.execute("SELECT * FROM items ORDER BY modified DESC")]
            for item in items:
                if item["kind"] == "project" and item["id"] in pending:
                    issue = self._recovery_errors.get(item["id"], RecoveryIssue())
                    item.update(recoveryPending=True, recoveryDetail=issue.detail)
                    if issue.compare and not item["deleted"] and not _task(db, item["id"]):
                        item["recoveryCanCompare"] = True
            return items

    def project(self, uid):
        with self.connect() as db:
            return _public(self._project(db, uid))

    def files(self, uid):
        with self.connect() as db:
            return ms.entries(json.loads(self._project(db, uid)["manifest"]))

    def read(self, uid, path):
        with self.connect() as db:
            entry = json.loads(self._project(db, uid)["manifest"]).get(ms.check_path(path))
            if entry is None:
                raise HTTPException(404, "项目中没有此文件。")
            return ms.load(self._root(uid), path, entry)

    def _all(self, row):
        root = self._root(row["id"])
        return {path: ms.load(root, path, info) if info is not None else None
                for path, info in json.loads(row["manifest"]).items()}

    def snapshot(self, uid):
        with self.connect() as db:
            row = self._project(db, uid)
            return _public(row), {p: b for p, b in self._all(row).items() if b is not None}

    def _sync(self, db, row, *, force=False):
        uid = row["id"]
        root, manifest = self._root(uid), json.loads(row["manifest"])
        if force or uid not in self._stamps:
            versions.bootstrap(db, root, uid, manifest)
        task = _task(db, uid)
        baseline = task["baseline"] if task else None
        main = row["main"]
        if baseline and baseline != row["revision"]:
            # The Agent may move the main file away temporarily during a rewrite.
            main = db.execute("SELECT main FROM versions WHERE revision=?", (baseline,)).fetchone()[0]
        cache = {} if force else self._stamps.get(uid, {})
        tree, main, stamps = working_tree.scan(root, manifest, main, cache)
        if tree != manifest or main != row["main"]:
            previous = row["revision"] if baseline and baseline != row["revision"] else None
            project = _public(row)
            project.update(revision=uuid4().hex, main=main, modified=now())
            versions.adopt(db, project, manifest, tree, previous)
            row = self._project(db, uid)
            self.build_feedback.pop(uid, None)
        if uid not in self._stamps and len(self._stamps) >= 16:
            self._stamps.pop(next(iter(self._stamps)))
        self._stamps[uid] = stamps
        return row

    def sync(self, uid):
        with self.connect(True) as db:
            return _public(self._sync(db, self._project(db, uid)))

    def task_revision(self, uid):
        with self.connect() as db:
            self._project(db, uid)
            task = _task(db, uid)
            return task["baseline"] if task else None

    def task_owner(self, uid):
        with self.connect() as db:
            self._project(db, uid)
            task = _task(db, uid)
            return task["owner"] if task else None

    def task_active(self, uid):
        return self.task_revision(uid) is not None

    def begin_task(self, uid, revision, owner=None):
        with self.connect(True) as db:
            row = self._project(db, uid)
            active = _task(db, uid)
            if active and active["baseline"] == revision and active["owner"] == owner:
                return _public(row)
            if active:
                raise HTTPException(409, "当前项目已有小编任务，暂时无法开始新的任务。")
            row = self._sync(db, row, force=True)
            if row["revision"] != revision:
                db.commit()  # Preserve any previously unobserved disk changes.
                raise HTTPException(409, "源码已更新，请核对文件后再发送给小编。")
            db.execute("INSERT INTO writer_tasks (project,baseline,owner) VALUES (?,?,?)", (uid, revision, owner))
            return _public(row)

    def finish_task(self, uid, revision, owner=None, *, summary=False):
        """Only a confirmed terminal event may close the task's undo boundary."""
        with self.connect(True) as db:
            row = self._project(db, uid)
            active = _task(db, uid)
            if not active or active["baseline"] != revision or active["owner"] != owner:
                raise HTTPException(409, "小编任务与项目起点不一致，未完成版本归档。")
            row = self._sync(db, row, force=True)
            diff = _diff(db, self._root(uid), row, revision, summary=summary)
            if diff:
                versions.publish(db, row["revision"], "小编修改", now())
            db.execute("DELETE FROM writer_tasks WHERE project=?", (uid,))
            return {"project": _public(row), "changed": bool(diff), "diff": diff, "before": revision}

    def checkpoint_compile(self, uid, revision):
        """Publish a changed draft in place so the PDF still matches the editor."""
        with self.connect(True) as db:
            row = self._project(db, uid, revision)
            if _task(db, uid):
                return _public(row)
            latest = db.execute("""SELECT revision FROM versions WHERE project=?
                                   AND revision NOT IN (SELECT revision FROM drafts)
                                   ORDER BY rowid DESC LIMIT 1""", (uid,)).fetchone()
            if latest and latest[0] != revision:
                current = json.loads(row["manifest"])
                old, main = versions.past(db, self._root(uid), uid, current, latest[0])
                if main != row["main"] or {p: ms.signature(v) for p, v in old.items()} != current:
                    versions.publish(db, revision, "编译论文", now())
            return _public(row)

    def create(self, name: str, parentId=None, kind="project", files=None, main=None):
        name = ms.name(name)
        uid, revision, stamp = uuid4().hex, uuid4().hex, now()
        with self.connect(True) as db:
            _parent(db, parentId)
            if files is None:
                files = {"main.tex": DEFAULT}
            main = (main or ms.infer_main(files)) if kind == "project" else ""
            db.execute("""INSERT INTO items (id,name,nameKey,kind,parentId,main,revision,modified)
                          VALUES(?,?,?,?,?,?,?,?)""",
                       (uid, name, name.casefold(), kind, parentId, main, revision, stamp))
            project = _public(_row(db, uid))
            if kind == "project":
                root = ms.directory(self.work) / uid
                root.mkdir()
                try:
                    versions.commit(db, root, ms.directory(self.journal) / uid, project,
                                    {}, files, "创建项目", initial=True)
                except Exception:
                    if not any(root.iterdir()):
                        root.rmdir()
                    raise
            return project

    def copy(self, uid, name):
        with self.lock:
            with self.connect() as db:
                row = self._project(db, uid)
                files = self._all(row)
            return self.create(name, row["parentId"], files=files, main=row["main"])

    def update(self, uid, changes):
        with self.connect(True) as db:
            row = _row(db, uid)
            if row["kind"] == "project":
                self._check_pending(uid)
            elif "deleted" in changes:
                self._check_tree(db, uid)
            if "deleted" in changes:
                if len(changes) != 1:
                    raise HTTPException(422, "请单独提交删除或恢复操作。")
                if changes["deleted"]:
                    _allow_delete(db, uid)
                    db.execute(TREE + "UPDATE items SET trashId=? WHERE id IN tree AND trashId IS NULL",
                               (uid, uid))
                elif row["trashId"]:
                    _parent(db, row["parentId"])
                    db.execute("UPDATE items SET trashId=NULL WHERE trashId=?", (uid,))
                return _public(_row(db, uid))
            if row["trashId"]:
                raise HTTPException(409, "请先恢复项目。")
            if "main" in changes:
                if set(changes) != {"main", "revision"} or not changes["revision"]:
                    raise HTTPException(422, "请单独提交主文件和版本号。")
                row = self._project(db, uid, changes["revision"])
                return self._record(db, row, json.loads(row["manifest"]), changes["main"], "更改主文件")
            parent = changes.get("parentId", row["parentId"])
            _parent(db, parent)
            if parent and db.execute(TREE + "SELECT 1 FROM tree WHERE id=?", (uid, parent)).fetchone():
                raise HTTPException(409, "不能移动到自身或子文件夹。")
            name = ms.name(changes.get("name", row["name"]))
            db.execute("UPDATE items SET parentId=?,favorite=?,name=?,nameKey=? WHERE id=?",
                       (parent, changes.get("favorite", row["favorite"]), name, name.casefold(), uid))
            return _public(_row(db, uid))

    def purge(self, uid):
        with self.connect(True) as db:
            row = _row(db, uid)
            if row["trashId"] != uid:
                raise HTTPException(409, "只能永久删除单独移入回收站的项目或文件夹。")
            self._check_tree(db, uid)
            _allow_delete(db, uid)
            children = db.execute(TREE + "SELECT id FROM items WHERE id IN tree AND kind='project'", (uid,)).fetchall()
            folders = [ms.directory(base) / child[0] for child in children
                       for base in (self.work, self.private)]
            for folder in folders:
                if os.path.lexists(folder):
                    ms.directory(folder)
            for folder in folders:
                if folder.exists():
                    shutil.rmtree(folder)
            db.execute("DELETE FROM items WHERE id=?", (uid,))
            for child in children:
                self.build_feedback.pop(child[0], None)
                self._stamps.pop(child[0], None)

    def _record(self, db, row, new, main, label, *, draft=False):
        project = _public(row)
        project.update(revision=uuid4().hex, modified=now(), main=main)
        uid = row["id"]
        if _task(db, uid):
            raise HTTPException(409, "小编正在操作项目，未覆盖文件。请保留草稿，在任务结束后核对并保存。")
        versions.commit(db, self._root(uid), self.journal / uid, project,
                        json.loads(row["manifest"]), new, label, draft=draft)
        self.build_feedback.pop(uid, None)
        return project

    def apply(self, uid, changes: dict[str, bytes | None], revision: str, label: str):
        with self.connect(True) as db:
            row = self._project(db, uid, revision)
            tree = json.loads(row["manifest"])
            for path, contents in changes.items():
                ms.check_path(path)
                if path in tree and tree[path] is None:
                    raise HTTPException(409, "不能用文件替换目录。")
                if contents is None:
                    tree.pop(path, None)
                elif isinstance(contents, bytes):
                    tree[path] = contents
                else:
                    raise HTTPException(422, "无效文件内容。")
            return self._record(db, row, tree, row["main"], label)

    def edit(self, uid, revision, action, path, *, to=None, content=None):
        ms.check_path(path)
        with self.connect(True) as db:
            row = self._project(db, uid, revision)
            tree, main = json.loads(row["manifest"]), row["main"]
            if action in {"mkdir", "create", "upload"}:
                if path in tree:
                    raise HTTPException(409, "项目中已有同名内容。")
                if action == "mkdir":
                    tree[path] = None
                else:
                    if tree.get(main) is None and ms.extension(path) == "tex":
                        # The native agent may have removed the last .tex file.
                        # A user can restore the document under a different name.
                        main = path
                    tree[path] = content or b""
            elif path not in tree:
                raise HTTPException(404, "找不到指定文件或目录。")
            elif action == "save":
                if tree[path] is None or content is None:
                    raise HTTPException(422, "请选择要保存的文本文件。")
                if not _task(db, uid) and tree[path] == ms.signature(content):
                    ms.load(self._root(uid), path, tree[path])
                    return _public(row)
                tree[path] = content
            else:
                paths = [p for p in tree if p == path or p.startswith(path + "/")]
                if action in {"move", "copy"}:
                    to = ms.check_path(to or "")
                    if to in tree or to.startswith(path + "/"):
                        raise HTTPException(409, "目标已存在或位于当前目录内。")
                    root = self._root(uid)
                    for p in paths:
                        dest = to + p[len(path):]
                        tree[dest] = ms.load(root, p, tree[p]) if tree[p] is not None else None
                        if action == "move" and main == p:
                            main = dest
                if action in {"delete", "move"}:
                    for p in paths:
                        del tree[p]
            label = {"mkdir": "新建目录", "create": "新建", "upload": "上传", "save": "编辑",
                     "delete": "删除", "copy": "复制", "move": "移动"}[action]
            return self._record(db, row, tree, main, label + " " + path, draft=action == "save")

    def history(self, uid, *, include_hidden=False):
        with self.connect() as db:
            self._project(db, uid)
            visible = "" if include_hidden else " AND revision NOT IN (SELECT revision FROM drafts)"
            return [dict(r) for r in db.execute(
                "SELECT revision,label,modified FROM versions WHERE project=?" + visible +
                " ORDER BY rowid DESC", (uid,))]

    def diff(self, uid, start, end=None, *, summary=False, path=None, kind=None):
        with self.connect() as db:
            row = self._project(db, uid)
            return _diff(db, self._root(uid), row, start, end, summary=summary, path=path, kind=kind)

    def archived_task_diff(self, uid, start, end):
        """Only reuse a published agent version and its exact predecessor, even if hidden."""
        with self.connect() as db:
            row = self._project(db, uid)
            prior = db.execute("""SELECT a.revision FROM versions b
                                  JOIN versions a ON a.project=b.project AND a.rowid<b.rowid
                                  WHERE b.project=? AND b.revision=? AND b.label='小编修改'
                                  AND b.revision NOT IN (SELECT revision FROM drafts)
                                  ORDER BY a.rowid DESC LIMIT 1""", (uid, end)).fetchone()
            if not prior or prior["revision"] != start:
                return []
            return _diff(db, self._root(uid), row, start, end, summary=True)

    def restore(self, uid, revision, target):
        with self.connect(True) as db:
            row = self._project(db, uid, revision)
            if _task(db, uid):
                raise HTTPException(409, "小编任务尚未结束，请稍后再恢复版本。")
            row = self._sync(db, row, force=True)
            if row["revision"] != revision:
                db.commit()
                raise HTTPException(409, "磁盘文件已有更新，请核对变更后再恢复版本。")
            view, main = versions.past(db, self._root(uid), uid, json.loads(row["manifest"]), target)
            return self._record(db, row, view, main, "恢复版本 " + target[:8])
