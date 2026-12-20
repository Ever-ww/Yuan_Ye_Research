"""Project-scoped, explicitly selected copies for Orca native skill discovery."""
from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile

from fastapi import HTTPException

from yy import skill_library
from yy.note_reader import NAME as NOTE_READER, SKILL as READER_FILE
from yy.orca_bridge import _environment, _source_root
from yy.shared_skills import _regular
from yy.skill_sources import Source, require, safe_name
from .library_note import _verified

PROVIDERS = {"agents": ".agents", "claude": ".claude"}


def _key(folder, provider):
    return "orca:" + hashlib.sha256(os.path.normcase(str(folder / PROVIDERS[provider])).encode()).hexdigest()


def _query(*, bots=False):
    """Only the local Orca adapter supplies paths; never accept one from HTTP."""
    node = os.getenv("YY_NODE", "")
    if os.name != "nt" or not Path(node).is_absolute() or Path(node).name.lower() != "node.exe":
        raise HTTPException(503, "请通过 YY 启动本机 Orca。")
    try:
        args = [node, str(_source_root() / "orca" / "skill-projects.mjs")]
        if bots:
            args.append("--bot-skills")
        result = subprocess.run(args,
                                env=_environment(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=20, check=True,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        data = json.loads(result.stdout)
        if not isinstance(data, dict if bots else list):
            raise ValueError
        return data
    except (ValueError, OSError, subprocess.SubprocessError):
        if bots:
            raise HTTPException(503, "暂时无法核对 Orca 自有技能。") from None
        raise HTTPException(503, "暂时无法读取 Orca 工作区，请检查本机 Orca 服务。") from None


def bot_skills():
    return _query(bots=True)


def targets(store):
    return local_targets(store, _query())


def local_targets(store, projects):
    choices = {}
    blocked = [store.data]
    if store.legacy:
        blocked.append(store.legacy.root)
    for row in projects:
        if not isinstance(row, dict) or not isinstance(row.get("path"), str):
            continue
        folder = Path(row["path"])
        try:
            if (not folder.is_absolute() or not folder.name or str(folder).startswith(("\\\\", "//"))
                    or folder == Path.home() or not _regular(folder, True) or folder.resolve(strict=True) != folder
                    or any(folder.is_relative_to(root) or root.is_relative_to(folder) for root in blocked)):
                continue
        except (OSError, HTTPException, RuntimeError):
            continue
        title = str(row.get("name") or folder.name)[:160]
        for provider in PROVIDERS:
            key = _key(folder, provider)
            choices[key] = dict(id=key, name=title, folder=str(folder), provider=provider, available=True)
    return choices


def _reader():
    source = Source.upload("SKILL.md", READER_FILE.read_bytes())
    source.origin = "YY 内置"
    info = source.preview("SKILL.md")
    require(info["name"] == NOTE_READER)
    return info, source.raw


def list_targets(store):
    warning = ""
    try:
        choices = targets(store)
    except HTTPException as exc:
        warning, choices = exc.detail, {}
    # Revocation is available even when Orca is offline or a project was closed.
    # Ship only the instructions. Never copy a local vault path or note contents
    # to a project (which may itself be a public Git repository).
    current = _reader()[0]["version"] if READER_FILE.is_file() else None
    readers = {current: []} if current else {}
    with store.connect() as db:
        for row in db.execute("SELECT version,consumer FROM skill_bindings WHERE name=? AND consumer LIKE 'orca:%'",
                              (NOTE_READER,)):
            readers.setdefault(row["version"], []).append(row["consumer"])
        for row in db.execute("SELECT * FROM skill_targets"):
            key = row["target"]
            choices.setdefault(key, dict(id=key, name=row["title"], folder=row["folder"],
                                         provider=row["provider"], available=False))
    return dict(items=list(choices.values()), warning=warning, readerFile=str(READER_FILE) if current else None,
                readers=[dict(name=NOTE_READER, origin="YY 内置 · 只读 Note", version=version,
                              bindings=bindings, retired=version != current)
                         for version, bindings in readers.items()])


def _container(folder, provider, create):
    require(folder.is_absolute() and folder.name and provider in PROVIDERS)
    if not os.path.lexists(folder):
        raise HTTPException(409, "工作区已移动或不可访问，请先恢复原目录。")
    require(_regular(folder, True) and folder.resolve(strict=True) == folder)
    for name in (PROVIDERS[provider], "skills"):
        folder = folder / name
        if os.path.lexists(folder):
            require(_regular(folder, True))
        elif create:
            folder.mkdir()
    return folder


def change(store, name, version, enabled, target):
    try:
        _change(store, name, version, enabled, target)
    except OSError:
        raise HTTPException(409, "无法更新工作区技能，请检查目录权限、文件占用和同名文件。") from None


@contextmanager
def _transaction(store):
    # Keep the temporary staging directory alive until the database commits.
    # If the commit fails, reverse only the exact file move we performed.
    with ExitStack() as cleanup, ExitStack() as rollback:
        with store.connect(True) as db:
            yield db, cleanup, rollback
        rollback.pop_all()


def _restore(current, original, files):
    if os.path.lexists(original) or not _verified(current, files):
        raise HTTPException(409, "工作区技能有本机改动，已保留文件。请核对工作区和技能库记录。")
    current.rename(original)


def _change(store, name, version, enabled, target):
    name = safe_name(name)
    choice = targets(store).get(target) if enabled else None
    if enabled and not choice:
        raise HTTPException(409, "请重新选择已验证的本机 Orca 工作区。")
    retired = None
    with _transaction(store) as (db, cleanup, rollback):
        bound = db.execute("SELECT version FROM skill_bindings WHERE consumer=? AND name=?", (target, name)).fetchone()
        if bound and bound["version"] != version:
            raise HTTPException(409, "工作区已启用同名技能的其他版本，请先关闭旧版。")
        if not enabled and not bound:
            return
        if name == NOTE_READER and enabled:
            info, content = _reader()
            if info["version"] != version:
                raise HTTPException(409, "内置技能已更新，请重新检测。")
            # Keep the exact installed version for safe revocation after upgrades.
            skill_library.save(store, info, content)
        snapshot, files = skill_library.load(store, name, version)
        if enabled:
            folder = Path(choice["folder"])
            root = _container(folder, choice["provider"], True)
            dest = root / name
            if bound and _verified(dest, files):
                return
            if os.path.lexists(dest):
                raise HTTPException(409, "该目录已存在同名技能或本地修改。已保留原文件。")
            tmp = cleanup.enter_context(tempfile.TemporaryDirectory(dir=folder))
            stage = Path(tmp) / "content"
            for path, data in files.items():
                file = stage / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
            require(_verified(stage, files))
            db.execute("INSERT OR IGNORE INTO skill_targets VALUES(?,?,?,?)",
                       (target, str(folder), choice["name"], choice["provider"]))
            digests = json.dumps({p: hashlib.sha256(data).hexdigest() for p, data in files.items()})
            db.execute("INSERT OR IGNORE INTO skill_bindings VALUES(?,?,?,?)", (target, name, version, digests))
            stage.rename(dest)
            rollback.callback(_restore, dest, stage, files)
        else:
            record = db.execute("SELECT * FROM skill_targets WHERE target=?", (target,)).fetchone()
            require(record is not None)
            folder = Path(record["folder"])
            require(record["provider"] in PROVIDERS and _key(folder, record["provider"]) == target)
            dest = _container(folder, record["provider"], False) / name
            if os.path.lexists(dest):
                if not _verified(dest, files):
                    raise HTTPException(409, "文件已被修改，未移除。请先备份并移走该技能目录，再关闭关联。")
                retired = folder / (".yy-disabled-" + secrets.token_hex(16))
                dest.rename(retired)
                rollback.callback(_restore, retired, dest, files)
            db.execute("DELETE FROM skill_bindings WHERE consumer=? AND name=?", (target, name))
            if name == NOTE_READER and snapshot["origin"] == "YY 内置":
                db.execute("""DELETE FROM skill_library WHERE name=? AND version=? AND NOT EXISTS
                              (SELECT 1 FROM skill_bindings WHERE name=? AND version=?)""",
                           (name, version, name, version))
            db.execute("""DELETE FROM skill_targets WHERE target=? AND NOT EXISTS
                          (SELECT 1 FROM skill_bindings WHERE consumer=?)""", (target, target))
    if retired and _verified(retired, files):
        shutil.rmtree(retired, ignore_errors=True)
