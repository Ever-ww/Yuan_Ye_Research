"""Reverse deltas with a single current working baseline for out-of-process edits."""

import difflib
import json
import os
import re
import shutil
import sqlite3
import stat
import zlib
from pathlib import Path

from fastapi import HTTPException

from .manuscript import MAX_TEXT, TEXT, Tree, check_path, directory, extension, load, local, normalize, reject_link, signature


SCHEMA = """
CREATE TABLE IF NOT EXISTS versions(
    revision TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    main TEXT NOT NULL, label TEXT NOT NULL, modified TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS version_project ON versions(project);
CREATE TABLE IF NOT EXISTS undo(
    revision TEXT NOT NULL REFERENCES versions(revision) ON DELETE CASCADE,
    path TEXT NOT NULL, kind TEXT NOT NULL,
    prefix INTEGER, suffix INTEGER, payload BLOB,
    PRIMARY KEY(revision, path)
);
CREATE TABLE IF NOT EXISTS drafts(
    revision TEXT PRIMARY KEY REFERENCES versions(revision) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS writer_tasks(
    project TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    baseline TEXT NOT NULL REFERENCES versions(revision),
    owner TEXT
);
CREATE TABLE IF NOT EXISTS working_files(
    project TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    path TEXT NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY(project, path)
);
"""


def reverse_delta(before: bytes, after: bytes) -> tuple[int, int, bytes]:
    """Splice the removed bytes back between two runs retained by the newer file."""
    shared = min(len(before), len(after))
    head = tail = 0
    for stride in (8192, 128, 1):
        while head + stride <= shared and before[head:head + stride] == after[head:head + stride]:
            head += stride
    for stride in (8192, 128, 1):
        while tail + stride <= shared - head and (
            before[len(before) - tail - stride:len(before) - tail]
            == after[len(after) - tail - stride:len(after) - tail]
        ):
            tail += stride
    return head, tail, zlib.compress(before[head:len(before) - tail])


def _inverse(row, newer):
    return (newer[:row["prefix"]] + zlib.decompress(row["payload"])
            + newer[len(newer) - row["suffix"]:])


def past(db, root: Path, uid: str, current: Tree, target: str, only=None) -> tuple[Tree, str]:
    """Rewind a transient view. Copy only changed paths, including removed folders."""
    tree = current.copy() if only is None else ({only: current[only]} if only in current else {})
    versions = db.execute("SELECT revision, main FROM versions WHERE project=? ORDER BY rowid DESC", (uid,))
    for version, main in versions:
        if version == target:
            return tree, main
        rows = (db.execute("SELECT * FROM undo WHERE revision=?", (version,)) if only is None else
                db.execute("SELECT * FROM undo WHERE revision=? AND path=?", (version, only)))
        for row in rows:
            path = row["path"]
            if row["kind"] == "absent":
                tree.pop(path)
            elif row["kind"] == "folder":
                tree[path] = None
            else:
                newer = tree.get(path)
                if isinstance(newer, list):
                    newer = load(root, path, newer)
                tree[path] = _inverse(row, newer or b"")
    raise HTTPException(404, "找不到该历史版本。")


def _changes(a, b, path, summary):
    if summary and (not a or not b):
        # Avoid splitting an entire new/deleted manuscript just to count lines.
        def count(data):
            return (data.count(b"\n") + data.count(b"\r") - data.count(b"\r\n")
                    + int(bool(data) and not data.endswith((b"\r", b"\n"))))
        return count(b), count(a), ""
    left, right = a.splitlines(keepends=True), b.splitlines(keepends=True)
    # Keep a repeated but unchanged tail (e.g. a long data table) out of the
    # matcher's popularity heuristic. Retain the standard three context lines.
    tail = 0
    while tail < min(len(left), len(right)) and left[-tail - 1] == right[-tail - 1]:
        tail += 1
    if tail > 3:
        del left[3 - tail:]
        del right[3 - tail:]
    added = removed = 0
    shown = []
    lines = difflib.diff_bytes(difflib.unified_diff, left, right,
                               ("a/" + path).encode(), ("b/" + path).encode(), lineterm=b"")
    for index, line in enumerate(lines):
        if index >= 2:
            added += line.startswith(b"+")
            removed += line.startswith(b"-")
        if not summary:
            shown.append(line.decode(errors="replace").rstrip("\r\n"))
            if index >= 2 and line[:1] in (b"+", b"-", b" ") and not line.endswith((b"\r", b"\n")):
                shown.append(r"\ No newline at end of file")
    return added, removed, "\n".join(shown)


def compare(root: Path, old: Tree, new: Tree, *, summary=False) -> list:
    result = []
    for path in sorted(old.keys() | new.keys()):
        if (path in old) == (path in new) and signature(old.get(path)) == signature(new.get(path)):
            continue
        action = "新增" if path not in old else "删除" if path not in new else "修改"
        change = action + " " + path
        added = removed = 0
        kind = "folder" if old.get(path) is None and new.get(path) is None else "file"
        binary = kind == "file" and extension(path) not in TEXT and path.split("/")[-1].lower() not in {"license", "readme"}
        if kind == "file" and not binary:
            values = [old.get(path), new.get(path)]
            a, b = [load(root, path, v) if isinstance(v, list) else v or b"" for v in values]
            added, removed, patch = _changes(a, b, path, summary)
            change = patch or change
        result.append({"path": path, "kind": kind, "diff": "" if summary else change,
                       "added": added, "removed": removed, **({"binary": True} if binary else {})})
    return result


def _cache(db, uid, path, value):
    # One replaceable before-image per live file. No full copies per version.
    if value is None:
        db.execute("DELETE FROM working_files WHERE project=? AND path=?", (uid, path))
    else:
        db.execute("INSERT OR REPLACE INTO working_files VALUES (?,?,?)",
                   (uid, path, zlib.compress(value, 1)))


def bootstrap(db, root, uid, manifest):
    """Lazily upgrade old projects, refusing to invent an unknown before-image."""
    known = {r[0] for r in db.execute("SELECT path FROM working_files WHERE project=?", (uid,))}
    for path, entry in manifest.items():
        if entry is not None and path not in known:
            _cache(db, uid, path, load(root, path, entry))


def _working_bytes(db, uid, path, expected):
    row = db.execute("SELECT body FROM working_files WHERE project=? AND path=?", (uid, path)).fetchone()
    if row:
        value = zlib.decompress(row[0])
        if signature(value) == expected:
            return value
    raise HTTPException(409, "无法校验项目变更前的内容，已保留文件，未改写历史。")


def _head(db, project, manifest, label, draft):
    uid, revision, main = project["id"], project["revision"], project["main"]
    db.execute("INSERT INTO versions VALUES (?, ?, ?, ?, ?)",
               (revision, uid, main, label, project["modified"]))
    if draft:
        db.execute("INSERT INTO drafts VALUES (?)", (revision,))
    db.execute("UPDATE items SET main=?,revision=?,modified=?,manifest=? WHERE id=?",
               (main, revision, project["modified"], json.dumps(manifest), uid))


def publish(db, revision, label, modified):
    db.execute("DELETE FROM drafts WHERE revision=?", (revision,))
    db.execute("UPDATE versions SET label=?, modified=? WHERE revision=?", (label, modified, revision))


def adopt(db, project, old, new, previous=None):
    """Record an external change without touching disk. Fold an ongoing task's
    previous reverse patch into its successor, including create/delete cycles.
    """
    uid, revision = project["id"], project["revision"]
    manifest = {p: signature(v) for p, v in new.items()}
    _head(db, project, manifest, "工作草稿", True)
    if previous:
        db.execute("UPDATE undo SET revision=? WHERE revision=?", (revision, previous))
        db.execute("DELETE FROM versions WHERE revision=?", (previous,))
    for path in old.keys() | manifest.keys():
        if (path in old) == (path in manifest) and old.get(path) == manifest.get(path):
            continue
        before = _working_bytes(db, uid, path, old[path]) if old.get(path) is not None else None
        kind = "absent" if path not in old else "folder" if before is None else "file"
        if previous:
            patch = db.execute("SELECT * FROM undo WHERE revision=? AND path=?", (revision, path)).fetchone()
            if patch:
                kind = patch["kind"]
                before = _inverse(patch, before or b"") if kind == "file" else None
                db.execute("DELETE FROM undo WHERE revision=? AND path=?", (revision, path))
        after = new.get(path)
        _cache(db, uid, path, after)
        if (kind != "absent") == (path in new) and before == after:
            continue
        patch = reverse_delta(before, after or b"") if kind == "file" else (None, None, None)
        db.execute("INSERT INTO undo VALUES (?, ?, ?, ?, ?, ?)", (revision, path, kind, *patch))


def _ordered(tree, *, deepest_first=False):
    return sorted(tree, key=lambda p: p.count("/"), reverse=deepest_first)


class TextConflict(HTTPException):
    """A single swapped source file can be reviewed without replaying the transaction."""


def _text_swap(old, new):
    if len(old) == 1 and old.keys() == new.keys():
        path = next(iter(old))
        if old[path] and new[path] and extension(path) in TEXT and old[path][0] <= MAX_TEXT:
            return path
    return None


def _check_rollback(db, root: Path, staging: Path, old: Tree, new: Tree):
    """On restart the original must still be in place or in its numbered backup."""
    row = db.execute("SELECT manifest FROM items WHERE id=?", (staging.name,)).fetchone()
    manifest = json.loads(row[0]) if row else {}
    if {p: manifest[p] for p in old.keys() | new.keys() if p in manifest} != old:
        raise HTTPException(409, "恢复记录与保存前的文件清单不一致，请保留原件和备份。")
    for i, (path, entry) in enumerate(old.items()):
        if entry is None:
            continue
        backup = f"old{i}"
        try:
            if os.path.lexists(staging / backup):
                load(staging, backup, entry)
            else:
                load(root, path, entry)
        except HTTPException:
            raise HTTPException(409, f"无法核对「{path}」的原件或备份，已暂停恢复。") from None


def _revert(root: Path, staging: Path, old: Tree, new: Tree):
    # An incoming file disappears from staging only once moved to its destination.
    for i, path in sorted(enumerate(new), key=lambda it: it[1].count("/"), reverse=True):
        staged = staging / f"new{i}"
        if not staged.exists():
            target = local(root, path)
            if new[path] is None:
                if any(directory(target).iterdir()):
                    raise HTTPException(409, "恢复中的项目出现新文件，已保留备份。")
            else:
                try:
                    load(root, path, new[path])
                except HTTPException:
                    if _text_swap(old, new):
                        raise TextConflict(409, f"「{path}」与中断保存时的内容不一致，已暂停恢复。") from None
                    raise
            target.rename(staged)
        # The destination might have changed between validation and rename,
        # or during an earlier interrupted rollback. Never discard that copy.
        if new[path] is not None:
            load(staging, staged.name, new[path])
    for path in _ordered(old):
        if old[path] is None:
            folder = local(root, path)
            folder.mkdir(exist_ok=True)
            directory(folder)
    for i, path in enumerate(old):
        backup = staging / f"old{i}"
        if os.path.lexists(backup):
            target = local(root, path)
            if os.path.lexists(target):
                raise HTTPException(409, "恢复目标已存在，已保留备份。")
            backup.rename(target)


def _read_plan(journal: Path, info):
    """Check the entire plan before moving anything. Order determines the backup names."""
    invalid = HTTPException(409, "恢复记录不完整或已损坏，请保留项目文件和恢复目录。")
    reject_link(info)
    if not stat.S_ISREG(info.st_mode):
        raise invalid
    try:
        plan = json.loads(journal.read_bytes())
    except (ValueError, RecursionError):
        raise invalid from None
    if (not isinstance(plan, dict) or not isinstance(plan.get("revision"), str)
            or not re.fullmatch(r"[0-9a-f]{32}", plan["revision"])):
        raise invalid
    for side in ("old", "new"):
        tree = plan.get(side)
        if not isinstance(tree, dict):
            raise invalid
        for path, entry in tree.items():
            check_path(path)
            if entry is not None and not (
                isinstance(entry, list) and len(entry) == 2 and type(entry[0]) is int and entry[0] >= 0
                and isinstance(entry[1], str) and re.fullmatch(r"[0-9a-f]{64}", entry[1])
            ):
                raise invalid
    old, new = plan["old"], plan["new"]
    if not (old or new) or any(old[path] == new[path] for path in old.keys() & new.keys()):
        raise invalid
    return plan


def review_swap(db, staging: Path, manifest: Tree):
    """Authenticate the original against the catalog, even on a second confirmation."""
    journal = directory(staging) / "plan.json"
    plan = _read_plan(journal, journal.lstat())
    path = _text_swap(plan["old"], plan["new"])
    if (not path or manifest.get(path) != plan["old"][path]
            or {p.name for p in staging.iterdir()} != {"plan.json", "old0"}
            or db.execute("SELECT 1 FROM versions WHERE revision=?", (plan["revision"],)).fetchone()):
        raise HTTPException(409, "无法确认单个文件的备份，请保留恢复目录并核对文件。")
    try:
        original = load(staging, "old0", manifest[path])
    except HTTPException:
        raise HTTPException(409, "备份与保存前的版本不一致，已停止恢复。") from None
    return plan, path, original


def recover(db, root: Path, staging: Path, *, in_process=False):
    """Replay only an interrupted working-tree transaction, never older history."""
    try:
        directory(staging)
    except FileNotFoundError:
        return
    journal = staging / "plan.json"
    try:
        info = journal.lstat()
    except FileNotFoundError:
        # Before plan publication no original can have been moved out of the project.
        if any(p.name.startswith("old") for p in staging.iterdir()):
            raise HTTPException(409, "找不到与备份匹配的恢复记录，请保留项目文件和恢复目录。")
    else:
        plan = _read_plan(journal, info)
        saved = db.execute("SELECT project FROM versions WHERE revision=?", (plan["revision"],)).fetchone()
        if saved and (saved[0] != staging.name or not db.execute(
                "SELECT 1 FROM items WHERE id=? AND revision=?", (staging.name, plan["revision"])).fetchone()):
            raise HTTPException(409, "恢复记录与项目不匹配，请保留项目文件和恢复目录。")
        if not saved:
            if not in_process:
                _check_rollback(db, root, staging, plan["old"], plan["new"])
            _revert(root, staging, plan["old"], plan["new"])
        else:
            # Keep the commit marker if Windows still has a backup open.
            for i in range(len(plan["old"])):
                (staging / f"old{i}").unlink(missing_ok=True)
        journal.unlink()
    shutil.rmtree(staging)


def commit(db: sqlite3.Connection, root: Path, staging: Path, project: dict, old: Tree, new: Tree,
           label: str, initial=False, draft=False):
    """Swap only touched files. Keep backups until SQLite confirms the new head."""
    normalize(new)
    main = project["main"]
    if new.get(main) is None or extension(main) != "tex":
        raise HTTPException(409, "主文件须为 .tex 文件，请先指定可用的主文件。")
    manifest = {p: signature(v) for p, v in new.items()}
    changed = (old.keys() ^ new.keys()) | {p for p in old.keys() & new.keys() if old[p] != manifest[p]}
    before = {p: old[p] for p in changed if p in old}
    after = {p: manifest[p] for p in changed if p in new}
    uid, revision = project["id"], project["revision"]
    _head(db, project, manifest, label, draft)
    # A named snapshot adds only a version row.
    if not changed:
        db.commit()
        return
    staging.mkdir()
    try:
        for path in changed:
            _cache(db, uid, path, new.get(path))
        if not initial:
            for path in changed:
                kind = "absent" if path not in old else "folder" if old[path] is None else "file"
                patch = (None, None, None)
                if kind == "file":
                    patch = reverse_delta(load(root, path, old[path]), new.get(path) or b"")
                db.execute("INSERT INTO undo VALUES (?, ?, ?, ?, ?, ?)", (revision, path, kind, *patch))
        for i, path in enumerate(after):
            if after[path] is None:
                (staging / f"new{i}").mkdir()
            else:
                (staging / f"new{i}").write_bytes(new[path])
        plan = {"revision": revision, "old": before, "new": after}
        pending = staging / "pending"
        pending.write_text(json.dumps(plan), encoding="utf-8")
        pending.rename(staging / "plan.json")
        for i, path in enumerate(before):
            if before[path] is not None:
                local(root, path).rename(staging / f"old{i}")
        for path in _ordered(before, deepest_first=True):
            if before[path] is None:
                directory(local(root, path)).rmdir()
        for i, path in sorted(enumerate(after), key=lambda it: it[1].count("/")):
            dest = local(root, path)
            if os.path.lexists(dest):
                raise HTTPException(409, "目标已存在，未覆盖项目外的更改。")
            (staging / f"new{i}").rename(dest)
        # A writer may have changed an original while we staged the incoming files.
        # Verify the exact bytes we displaced before accepting the inverse patches.
        for i, path in enumerate(before):
            if before[path] is not None:
                load(staging, f"old{i}", before[path])
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        # Immediately return the exact bytes displaced by this attempt, even
        # if a concurrent external writer changed them during the file swap.
        recover(db, root, staging, in_process=True)
