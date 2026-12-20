"""Cross-process, opt-in storage for YY plugins. No dependency on plugin code."""
import json
import os
import re
import sqlite3
import stat
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path
from threading import local

from fastapi import HTTPException

from . import skill_library
from .skill_sources import MAX_SIZE, require, safe_name

BOT_LABELS = {"note": "Note · 小记", "translate": "Read · 小译", "explain": "Read · 小释", "finder": "Skills · 小技"}


def bound_consumers(db):
    refs = {}
    for row in db.execute("""SELECT version, consumer, title, provider FROM skill_bindings
                             LEFT JOIN skill_targets ON consumer=target"""):
        provider = "Claude" if row["provider"] == "claude" else "Codex 等"
        label = BOT_LABELS.get(row["consumer"], "Agent · " + (row["title"] or "Orca") + " · " + provider)
        refs.setdefault(row["version"], []).append(label)
    return refs


def _regular(path: Path, folder=False):
    """Never inspect a linked database, skill manifest or project folder."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    require(not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and (stat.S_ISDIR(info.st_mode) if folder else stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
            "技能库包含链接或异常路径，请检查本机文件。")
    return True


class _Legacy:
    """Read-only adapter for the two legacy snapshot tables. No project startup or writes."""
    def __init__(self, root):
        self.root = root
        self.database = root / "write.sqlite3"

    def exists(self):
        return _regular(self.root, True) and _regular(self.database)

    @contextmanager
    def connect(self, write=False):
        assert not write
        with closing(sqlite3.connect(self.database.absolute().as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA trusted_schema=OFF")
            yield db

    def references(self):
        """Honor projects even before Write starts. Read YY's private manifests only."""
        with self.connect() as db:
            rows = db.execute("SELECT id,name,trashId FROM items WHERE kind='project'").fetchall()
        if not _regular(self.root / "private", True):
            return
        for project in rows:
            uid = project["id"]
            require(re.fullmatch("[a-f0-9]{32}", uid))
            folder = self.root / "private" / uid
            records = folder / "skills"
            if not _regular(folder, True) or not _regular(records, True):
                continue
            for entry in records.glob("*.json"):
                require(_regular(entry) and entry.stat().st_size <= MAX_SIZE)
                with entry.open("rb") as stream:
                    info = json.loads(stream.read(MAX_SIZE + 1))
                name = safe_name(entry.stem)
                require(info["name"] == name and re.fullmatch("[a-f0-9]{64}", info["version"]))
                title = "Write · " + project["name"]
                if project["trashId"]:
                    title += "（回收站）"
                elif _regular(folder / "disabled-skills", True) and _regular(folder / "disabled-skills" / name, True):
                    title += "（已关闭，仍有副本）"
                yield info["version"], title


class SharedSkills:
    def __init__(self, data: Path, legacy: Path | None = None):
        self.data = data.absolute()
        self.data.mkdir(parents=True, exist_ok=True)
        _regular(self.data, True)
        self.database = self.data / "library.sqlite3"
        self.local = local()
        self.legacy = _Legacy(legacy) if legacy else None
        self.migration_issue = False
        skill_library.initialize(self)
        if self.legacy:
            self._migrate()

    @contextmanager
    def connect(self, write=False):
        # Update Write's on-disk selection and guard against simultaneous library
        # removal in Skills using the same cross-process SQLite write lock.
        current = getattr(self.local, "transaction", None)
        if current is not None:
            yield current
            return
        _regular(self.database)
        with closing(sqlite3.connect(self.database, timeout=10)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA foreign_keys=ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
                self.local.transaction = db
            try:
                yield db
            finally:
                if write:
                    del self.local.transaction

    def _migrate(self):
        # Preserve old data in place. Import only verified snapshots once per
        # source so that removing a skill from the new library stays effective.
        try:
            if not self.legacy.exists():
                return
            with self.legacy.connect() as old:
                if not old.execute("SELECT 1 FROM sqlite_master WHERE name='skill_library' AND type='table'").fetchone():
                    return
                rows = old.execute("SELECT name, version FROM skill_library ORDER BY rowid").fetchall()
            with self.connect(True) as db:
                db.execute("""CREATE TABLE IF NOT EXISTS migrated(
                    source TEXT, version TEXT, PRIMARY KEY(source, version)) WITHOUT ROWID""")
                source = str(self.legacy.database)
                done = {row[0] for row in db.execute("SELECT version FROM migrated WHERE source=?", (source,))}
                for name, version in rows:
                    if version in done:
                        continue
                    try:
                        info, files = skill_library.load(self.legacy, safe_name(name), version)
                        skill_library.save(self, info, files)
                    except (KeyError, ValueError, TypeError, HTTPException):
                        self.migration_issue = True
                        continue
                    db.execute("INSERT INTO migrated VALUES(?,?)", (source, version))
        except (sqlite3.Error, OSError, HTTPException):
            self.migration_issue = True

    def consumers(self):
        with self.connect() as db:
            refs = bound_consumers(db)
        try:
            if self.legacy and self.legacy.exists():
                for version, label in self.legacy.references():
                    refs.setdefault(version, []).append(label)
        except (sqlite3.Error, OSError, KeyError, TypeError, ValueError, HTTPException):
            raise HTTPException(409, "无法核对 Write 的项目技能记录。为保护已有副本，暂不允许删除。") from None
        return refs


class _Unavailable:
    """Keep the rest of the calling plugin available without creating a second library."""
    @staticmethod
    def connect(write=False):
        raise HTTPException(503, "共享技能库无法打开，请检查目录与访问权限，修复后重启插件。")


def attach(store):
    """YY injects the shared location. Standalone Write keeps its own local library."""
    data = os.environ.get("YY_SHARED_SKILLS_DATA")
    if data:
        try:
            store.skill_store = SharedSkills(Path(data), store.data)
        except (sqlite3.Error, OSError, HTTPException):
            store.skill_store = _Unavailable()
    else:
        skill_library.initialize(store)


def guard(store):
    return store.skill_store.connect(True) if hasattr(store, "skill_store") else nullcontext()
