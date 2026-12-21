"""Verified, immutable skill snapshots. Storage is provided by a local SQLite adapter."""
import json

from fastapi import HTTPException

from .skill_sources import MAX_FILES, MAX_INSTRUCTIONS, MAX_SIZE, Source, license_evidence, require
from .note_reader import NAME as NOTE_READER


def _connect(store, write=False):
    return getattr(store, "skill_store", store).connect(write)


def initialize(store):
    with _connect(store, True) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS skill_library(
            name TEXT, version TEXT, manifest TEXT NOT NULL, PRIMARY KEY (version, name)
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS skill_files(
            name TEXT, version TEXT, path TEXT, data BLOB NOT NULL,
            PRIMARY KEY (name, version, path),
            FOREIGN KEY (name, version) REFERENCES skill_library(name, version) ON DELETE CASCADE
        ) WITHOUT ROWID""")
        db.execute("""CREATE TABLE IF NOT EXISTS skill_bindings(
            consumer TEXT, name TEXT, version TEXT NOT NULL, digests TEXT NOT NULL, PRIMARY KEY(consumer, name),
            FOREIGN KEY (name, version) REFERENCES skill_library(name, version) ON DELETE RESTRICT
        ) WITHOUT ROWID""")
        db.execute("""CREATE TABLE IF NOT EXISTS skill_targets(
            target TEXT PRIMARY KEY, folder TEXT NOT NULL, title TEXT NOT NULL, provider TEXT NOT NULL
        ) WITHOUT ROWID""")


def name_for(store, version):
    with _connect(store) as db:
        row = db.execute("SELECT name FROM skill_library WHERE version=?", (version,)).fetchone()
        return row["name"] if row else None


def save(store, info, files):
    """Persist only the selected package, never the downloaded repository or its preview token."""
    if info["name"] == NOTE_READER and info["origin"] != "YY 内置":
        raise HTTPException(409, "yy-note-read 是 YY 内置技能，请勿导入同名技能。")
    manifest = {key: info[key] for key in ("name", "version", "origin", "branch", "path", "files", "text")}
    for key in ("commit", "pushed", "archived", "executables"):
        if key in info:
            manifest[key] = info[key]
    # A preview's optional read may have failed. Inspect the exact saved bytes.
    manifest.update(license_evidence(info, files.get))
    manifest["instructionBytes"] = len(files["SKILL.md"])
    require(manifest["instructionBytes"] <= MAX_INSTRUCTIONS)
    key = (info["name"], info["version"])
    with _connect(store, True) as db:
        if db.execute("INSERT OR IGNORE INTO skill_library VALUES(?,?,?)",
                      (*key, json.dumps(manifest, ensure_ascii=False))).rowcount:
            db.executemany("INSERT INTO skill_files VALUES(?,?,?,?)",
                           ((*key, path, blob) for path, blob in files.items()))


def catalog(store):
    with _connect(store) as db:
        rows = db.execute("SELECT name,version,manifest FROM skill_library WHERE name<>? ORDER BY name, rowid DESC",
                          (NOTE_READER,)).fetchall()
    result = []
    for row in rows:
        item = json.loads(row["manifest"])
        result.append(item)
        if "licenseStatus" in item:
            continue
        # Upgrade old snapshots once, offline. Never let an old API hint override
        # the files, or rewrite a row that changed while we were checking it.
        try:
            checked, _ = load(store, row["name"], row["version"])
        except (HTTPException, KeyError, ValueError, TypeError):
            item.update(license="", licensePath="", licenseStatus="review")
            continue
        item.update({k: checked[k] for k in ("license", "licensePath", "licenseStatus")})
        with _connect(store, True) as db:
            db.execute("UPDATE skill_library SET manifest=? WHERE name=? AND version=? AND manifest=?",
                       (json.dumps(item, ensure_ascii=False), row["name"], row["version"], row["manifest"]))
    return result


def remove(store, name, version):
    """Delete just the confirmed snapshot; SQLite cascades its package files."""
    with _connect(store, True) as db:
        if db.execute("SELECT 1 FROM skill_bindings WHERE name=? AND version=?", (name, version)).fetchone():
            raise HTTPException(409, "Agent 或 Bot 正在使用该版本，请先在 Skills 中关闭。")
        cursor = db.execute("DELETE FROM skill_library WHERE name=? AND version=?", (name, version))
        if cursor.rowcount != 1:
            raise HTTPException(409, "本机技能库中没有该版本，请重新查看。")


def load(store, name, version):
    with _connect(store) as db:
        row = db.execute("SELECT manifest FROM skill_library WHERE name=? AND version=?",
                         (name, version)).fetchone()
        if row is None:
            raise HTTPException(409, "本机技能库中没有该版本，请重新查看。")
        info = json.loads(row["manifest"])
        files = {}
        remaining = MAX_SIZE
        for file in db.execute("SELECT path, data FROM skill_files WHERE name=? AND version=?",
                               (name, version)):
            remaining -= len(file["data"])
            require(remaining >= 0 and len(files) < MAX_FILES)
            files[file["path"]] = file["data"]
    # Recompute Git/local digests and validate every path before writing even a temporary copy.
    if (info["name"], info["version"]) != (name, version):
        raise HTTPException(409, "本机技能库版本不一致，未写入项目。")
    checked = Source.offline(info, files)
    for key in ("commit", "pushed", "archived", "executables"):
        if key in info:
            checked[key] = info[key]
    return checked, files
