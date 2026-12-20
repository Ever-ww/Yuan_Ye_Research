"""Per-Bot opt-in copies, outside the vault and native agent search paths."""
import hashlib
import json
import os
import re
import secrets
import shutil
import tempfile
from pathlib import Path

from fastapi import HTTPException

from yy import skill_library
from yy.note_reader import NAME as NOTE_READER
from yy.shared_skills import BOT_LABELS, _regular
from yy.skill_sources import MAX_FILES, MAX_SIZE, safe_name

RESERVED = {"notediscovery-markdown", "yy-agent-diary"}


def _verified(folder: Path, files: dict, *, hashes=False):
    """Never replace or recursively remove a copy that the user has modified."""
    try:
        if not _regular(folder, True) or len(files) > MAX_FILES:
            return False
        stack = [folder]
        found = set()
        remaining = MAX_SIZE
        dirs = {p.as_posix() for file in files for p in Path(file).parents}
        while stack:
            for child in stack.pop().iterdir():
                path = child.relative_to(folder).as_posix()
                if path in dirs and _regular(child, True):
                    stack.append(child)
                elif path in files and _regular(child):
                    size = child.stat().st_size
                    remaining -= size
                    if remaining < 0 or (not hashes and size != len(files[path])):
                        return False
                    with child.open("rb") as stream:
                        data = stream.read(size + 1)
                    if len(data) != size or (hashlib.sha256(data).hexdigest() if hashes else data) != files[path]:
                        return False
                    found.add(path)
                else:
                    return False
        return found == set(files)
    except (OSError, HTTPException):
        return False


def bindings(store, consumer):
    """Report opted-in copies only, without returning their instructions or paths."""
    if consumer not in BOT_LABELS:
        raise HTTPException(422, "请选择有效的 Bot。")
    with store.connect() as db:
        rows = db.execute("SELECT name,version,digests FROM skill_bindings WHERE consumer=? ORDER BY name",
                          (consumer,)).fetchall()
    items = []
    root = store.data / consumer
    for position, row in enumerate(rows):
        name, version = safe_name(row["name"]), row["version"]
        try:
            hashes = json.loads(row["digests"])
            available = bool(position < 12 and re.fullmatch("[a-f0-9]{64}", version)
                             and name != NOTE_READER and not (consumer == "note" and name in RESERVED)
                             and isinstance(hashes, dict) and "SKILL.md" in hashes
                             and _regular(root, True) and _verified(root / version, hashes, hashes=True))
        except (ValueError, TypeError, OSError, HTTPException):
            available = False
        items.append(dict(name=name, version=version, available=available))
    return {"items": items}


def change(store, name, version, enabled, consumer="note"):
    if consumer not in BOT_LABELS:
        raise HTTPException(422, "请选择有效的 Bot。")
    label = BOT_LABELS[consumer].split(" · ")[-1]
    if enabled and name == NOTE_READER:
        raise HTTPException(409, "yy-note-read 为 YY 内置技能，不能用下载的技能替换。")
    if consumer == "note" and name in RESERVED:
        raise HTTPException(409, "不能替换小记自带的同名技能。")
    root = store.data / consumer
    target = root / version
    with store.connect(True) as db:
        row = db.execute("SELECT version FROM skill_bindings WHERE consumer=? AND name=?", (consumer, name)).fetchone()
        if row and row[0] != version:
            raise HTTPException(409, f"{label}已使用同名技能的另一版本，请先关闭旧版。")
        if not enabled and not row:
            return
        if not enabled:
            # A damaged or moved skill must never prevent revocation.
            db.execute("DELETE FROM skill_bindings WHERE consumer=? AND name=?", (consumer, name))
        else:
            _, files = skill_library.load(store, name, version)
            if not row and db.execute("SELECT count(*) FROM skill_bindings WHERE consumer=?", (consumer,)).fetchone()[0] >= 12:
                raise HTTPException(409, f"{label}最多同时启用 12 项共享技能。")
            root.mkdir(exist_ok=True)
            _regular(root, True)
            if os.path.lexists(target):
                if not _verified(target, files):
                    raise HTTPException(409, f"{label}技能副本已有本地改动。已保留原文件，请核对后重试。")
            else:
                with tempfile.TemporaryDirectory(dir=root) as tmp:
                    stage = Path(tmp) / "content"
                    for path, content in files.items():
                        dest = stage / path
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        dest.write_bytes(content)
                    stage.rename(target)
            digests = json.dumps({key: hashlib.sha256(data).hexdigest() for key, data in files.items()})
            db.execute("INSERT OR IGNORE INTO skill_bindings VALUES(?,?,?,?)", (consumer, name, version, digests))
            return
    # Cleanup is deliberately best effort and happens only after revocation.
    with store.connect(True) as db:
        if db.execute("SELECT 1 FROM skill_bindings WHERE consumer=? AND version=?", (consumer, version)).fetchone():
            return
        try:
            _, files = skill_library.load(store, name, version)
            if not _regular(root, True) or not _verified(target, files):
                return
            saved = root / ("disabled-" + secrets.token_hex(16))
            target.rename(saved)
            if _verified(saved, files):
                shutil.rmtree(saved)
            elif not os.path.lexists(target):
                saved.rename(target)
        except (HTTPException, OSError):
            pass
