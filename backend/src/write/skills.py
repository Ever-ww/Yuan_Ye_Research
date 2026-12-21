"""Global offline skill library with explicit project opt-in. Uploaded scripts never execute here."""
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, UploadFile
from pydantic import BaseModel, Field

from yy import shared_skills, skill_library
from yy.skill_sources import MAX_INSTRUCTIONS, MAX_SIZE, Source, fingerprint, license_evidence, require, safe_name
from yy.note_reader import NAME as NOTE_READER
from .manuscript import directory, reject_link


class Repo(BaseModel):
    url: str = Field(max_length=512)
    branch: str = Field(default="", max_length=120)


class Choice(BaseModel):
    token: str
    path: str


class PreviewFile(Choice):
    file: str = Field(max_length=300)


class Install(Choice):
    version: str
    replace: str | None = None


class Version(BaseModel):
    name: str = Field(max_length=64)
    version: str = Field(pattern=r"^[a-f0-9]{64}$")


class Reuse(Version):
    replace: str | None = None


class Manage(BaseModel):
    action: Literal["enable", "disable", "remove"]
    name: str
    version: str


def child(parent: Path, name: str):
    p = parent / name
    if os.path.lexists(p):
        require(not p.is_symlink() and not getattr(p.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    return p


def dirs(store, uid):
    root = store.root(uid)
    private = child(child(store.data, "private"), uid)
    active = child(child(root, ".agents"), "skills")
    inactive = child(private, "disabled-skills")
    meta = child(private, "skills")
    return active, inactive, meta


def manifest(path, name):
    try:
        info = path.lstat()
        reject_link(info)
        require(stat.S_ISREG(info.st_mode) and info.st_size <= MAX_SIZE)
        item = json.loads(path.read_text(encoding="utf8"))
        require(item["name"] == name and re.fullmatch(r"[a-f0-9]{64}", item["version"]))
        return item
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(409, f"无法读取「{name}」的技能记录，请先核对本地文件。") from None


def catalog(store, uid, *, internal=False):
    active, inactive, meta = dirs(store, uid)
    result = []
    for item in sorted(meta.glob("*.json")):
        name = safe_name(item.stem)
        entry = manifest(child(meta, item.name), name)
        entry["enabled"] = child(active, name).is_dir()
        if not internal:
            entry.pop("sha256", None)
            folder = child(active if entry["enabled"] else inactive, name)
            try:
                entry["instructionBytes"] = (folder / "SKILL.md").lstat().st_size
            except FileNotFoundError:
                # Keep a damaged installation visible for diagnosis.
                entry["instructionBytes"] = len(entry["text"].encode("utf8"))
        result.append(entry)
    return result


def _instruction_size(folder, entry):
    """Check the installed instruction only; settings never scan or run package assets."""
    path = folder / "SKILL.md"
    info = path.lstat()
    reject_link(info)
    require(stat.S_ISREG(info.st_mode) and info.st_size <= MAX_INSTRUCTIONS)
    with path.open("rb") as stream:
        data = stream.read(MAX_INSTRUCTIONS + 1)
    require(len(data) == info.st_size)
    if "sha256" in entry:
        require(hashlib.sha256(data).hexdigest() == entry["sha256"]["SKILL.md"])
    else:
        require(data.decode("utf-8-sig") == entry["text"])
    return len(data)


def project_status(store):
    """Report only explicitly enabled project copies, without importing legacy skills."""
    projects = []
    errors = (OSError, ValueError, KeyError, TypeError, HTTPException)
    with store.connect() as db:
        for row in db.execute("""SELECT id, name FROM items WHERE kind='project' AND trashId IS NULL
                                 ORDER BY modified DESC, id"""):
            project = dict(row, available=True, skills=[])
            projects.append(project)
            try:
                active, inactive, meta = dirs(store, row["id"])
                records = sorted(meta.glob("*.json"))
            except errors:
                project["available"] = False
                continue
            size = 0
            for record in records:
                try:
                    name = safe_name(record.stem)
                    entry = manifest(child(meta, record.name), name)
                    folder = child(active, name)
                    if not folder.is_dir():
                        if not child(inactive, name).is_dir():
                            project["available"] = False
                        continue
                except errors:
                    project["available"] = False
                    continue
                skill = dict(name=name, version=entry["version"], available=True)
                project["skills"].append(skill)
                try:
                    size += _instruction_size(folder, entry)
                except errors:
                    skill["available"] = False
            if len(project["skills"]) > 12 or size > MAX_INSTRUCTIONS:
                project["available"] = False
    return {"projects": projects}


def verify_install(root: Path, item: dict, *, collect=False):
    """Verify the exact installed tree, including extra hidden or empty directories."""
    conflict = HTTPException(409, "技能文件在本地发生变化，已保留原文件。请先备份并核对技能目录。")
    expected = set(item["files"])
    folders = {str(p).replace("\\", "/") for name in expected for p in Path(name).parents if p.parts}
    remaining = MAX_SIZE
    digests, legacy, files = {}, [], {}
    prefix = item["path"].removesuffix("SKILL.md")
    try:
        stack = [directory(root)]
        while stack:
            for path in stack.pop().iterdir():
                name = path.relative_to(root).as_posix()
                if name in folders:
                    stack.append(directory(path))
                    continue
                if name not in expected:
                    raise conflict
                info = path.lstat()
                reject_link(info)
                if not stat.S_ISREG(info.st_mode) or info.st_size > remaining:
                    raise conflict
                with path.open("rb") as stream:
                    data = stream.read(remaining + 1)
                if len(data) != info.st_size:
                    raise conflict
                remaining -= len(data)
                digests[name] = hashlib.sha256(data).hexdigest()
                if collect:
                    files[name] = data
                if "sha256" not in item:
                    # Older manifests contain the digest of the sorted source
                    # entries. Reconstruct it offline, never trust current bytes.
                    digest = fingerprint(data, bool(item["branch"]))
                    legacy.append((prefix + name, (digest, len(data))))
    except OSError:
        raise conflict from None
    if digests.keys() != expected:
        raise conflict
    if "sha256" in item:
        if digests != item["sha256"]:
            raise conflict
    elif hashlib.sha256(json.dumps(sorted(legacy)).encode()).hexdigest() != item["version"]:
        raise conflict
    return files


def keep_legacy(store, path, info):
    if skill_library.name_for(store, info["version"]) != info["name"]:
        files = verify_install(path, info, collect=True)
        if len(files["SKILL.md"]) <= MAX_INSTRUCTIONS:
            skill_library.save(store, Source.offline(info, files), files)


def collect_legacy(store, scanned):
    # Only import verified installs tracked by YY. Never discover arbitrary .agents
    # folders, copy local edits, or read skills from deleted projects.
    for project in store.items():
        uid = project["id"]
        if project["deleted"] or project["kind"] != "project" or uid in scanned:
            continue
        if not (store.private / uid / "skills").exists():
            scanned.add(uid)
            continue
        try:
            active, inactive, _ = dirs(store, uid)
            entries = catalog(store, uid, internal=True)
        except (OSError, ValueError, KeyError, TypeError, HTTPException):
            continue
        complete = True
        for info in entries:
            try:
                path = child(active if info["enabled"] else inactive, info["name"])
                keep_legacy(store, path, info)
            except (OSError, ValueError, KeyError, TypeError, HTTPException):
                # An unavailable or locally modified package cannot be shared.
                complete = False
        if complete:
            scanned.add(uid)


@contextmanager
def preserve(path: Path, item: dict | None, private: Path):
    if not item:
        yield
        return
    verify_install(path, item)
    # A failed rollback must not let TemporaryDirectory delete the only copy.
    old = private / ("skill-backup-" + secrets.token_hex(16))
    path.rename(old)
    try:
        verify_install(old, item)
        yield
    except Exception:
        if os.path.lexists(path):
            raise HTTPException(409, f"还原位置已被占用，原技能已保留在项目私有目录 {old.name}。")
        old.rename(path)
        raise
    shutil.rmtree(old)


def disabled_copies(store, name, version):
    """Check all references before moving anything. Never inspect untracked skill trees."""
    copies, using, trashed = [], [], []
    for project in store.items():
        if project["kind"] != "project":
            continue
        uid, title = project["id"], project["name"]
        try:
            private = child(directory(store.private), uid)
            record = child(child(private, "skills"), name + ".json")
            if not os.path.lexists(record):
                continue
            info = manifest(record, name)
            if info["version"] != version:
                continue
            if project["deleted"]:
                trashed.append(title)
                continue
            active, inactive, _ = dirs(store, uid)
            if os.path.lexists(child(active, name)):
                using.append(title)
                continue
            path = child(inactive, name)
            files = verify_install(path, info, collect=True)
            Source.offline(info, files)
            copies.append((path, record, info))
        except (OSError, ValueError, KeyError, TypeError, HTTPException):
            raise HTTPException(409, f"无法核对「{title}」的技能记录或副本，请先检查本地改动。") from None
    if using:
        projects = "、".join(f"「{title}」" for title in using)
        raise HTTPException(409, f"{projects}正在使用该版本，请先在这些项目中关闭技能。")
    if trashed:
        projects = "、".join(f"「{title}」" for title in trashed)
        raise HTTPException(409, f"回收站中的{projects}仍保留该版本，请先恢复这些项目并关闭技能。")
    return copies


def uninstall(store, name, version):
    """Stage and recheck disabled copies, rolling them all back if a later step fails."""
    def restore(saved, target):
        if os.path.lexists(target):
            raise HTTPException(409, f"还原位置已被占用，原副本已保留在项目私有目录 {saved.name}。")
        saved.rename(target)

    with store.lock, ExitStack() as rollback:
        with shared_skills.guard(store):
            if skill_library.name_for(store, version) != name:
                raise HTTPException(409, "本机技能库中没有该版本，请重新查看。")
            copies = disabled_copies(store, name, version)
            backups = []
            for folder, record, info in copies:
                saved = record.parent.parent / ("skill-backup-" + secrets.token_hex(16))
                metadata = saved.with_suffix(".json")
                folder.rename(saved)
                rollback.callback(restore, saved, folder)
                record.rename(metadata)
                rollback.callback(restore, metadata, record)
                if manifest(metadata, name) != info:
                    raise HTTPException(409, "技能记录已更新，请刷新重试。")
                verify_install(saved, info)
                backups.append((saved, metadata))
            skill_library.remove(store, name, version)
        # Keep staged backups until the shared transaction commits.
        rollback.pop_all()
        for saved, metadata in backups:
            shutil.rmtree(saved)
            metadata.unlink()


def router(store):
    shared_skills.attach(store)
    routes = APIRouter(prefix="/projects/{uid}/skills")
    library_routes = APIRouter(prefix="/skills")
    sources = {}
    scanned = set()

    def remember(uid, source):
        choices = source.choices()
        with store.lock:
            if uid is not None:
                store.root(uid)
            now = time.monotonic()
            for key, (_, expiry, _) in list(sources.items()):
                if expiry <= now:
                    sources.pop(key)
            if len(sources) >= 5:
                sources.pop(next(iter(sources)))
            key = secrets.token_hex(20)
            sources[key] = uid, now + 900, source
        return {"token": key, "items": choices}

    def get(uid, key):
        with store.lock:
            if uid is not None:
                store.root(uid)
            entry = sources.get(key)
            if not entry or entry[0] != uid or entry[1] <= time.monotonic():
                raise HTTPException(409, "技能预览已过期，请重新读取。")
            return entry[2]

    @routes.get("")
    def installed(uid: str):
        with store.lock:
            return catalog(store, uid)

    @routes.get("/library")
    def library(uid: str):
        with store.lock:
            store.root(uid)
            return global_library()

    @library_routes.get("")
    def global_library():
        with store.lock:
            collect_legacy(store, scanned)
            return skill_library.catalog(store)

    @library_routes.get("/projects")
    def project_bindings():
        return project_status(store)

    @library_routes.post("/github")
    def global_github(info: Repo):
        return remember(None, Source.github(info.url, info.branch))

    @library_routes.post("/upload")
    def global_upload(file: UploadFile):
        return remember(None, Source.upload(file.filename or "", file.file.read(MAX_SIZE + 1)))

    @routes.post("/github")
    def github(uid: str, info: Repo):
        store.root(uid)
        return remember(uid, Source.github(info.url, info.branch))

    @routes.post("/upload")
    def upload(uid: str, file: UploadFile):
        return remember(uid, Source.upload(file.filename or "", file.file.read(MAX_SIZE + 1)))

    def inspect(src, path):
        if src.repo:
            # The Git tree already pins every path, length and blob SHA. Matching a
            # local snapshot avoids re-fetching SKILL.md or the repository archive.
            _, version = src.selection(path)
            name = skill_library.name_for(store, version)
            if name:
                info, files = skill_library.load(store, name, version)
                # A matching content digest may also exist in another branch or
                # repository. Do not attach an unrelated API hint or revision.
                if not info["licensePath"]:
                    info.update(license="", licenseStatus="unknown")
                info.pop("commit", None)
                if src.commit:
                    info["commit"] = src.commit
                return dict(info, origin=src.origin, branch=src.branch), files
        return src.preview(path), None

    @routes.post("/preview")
    def preview(uid: str, choice: Choice):
        return inspect(get(uid, choice.token), choice.path)[0]

    @library_routes.post("/preview")
    def global_preview(choice: Choice):
        return inspect(get(None, choice.token), choice.path)[0]

    @library_routes.post("/file")
    def preview_file(choice: PreviewFile):
        """Only expose files owned by this skill in the current import session."""
        source = get(None, choice.token)
        files = source.package_map(choice.path)
        require(choice.file in files, "文件不属于当前技能。")
        path = files[choice.file]
        require(source.tree[path][1] <= 768 * 1024, "配套文件过大，请在原始来源中查看。")
        data = source.content(path)
        try:
            text = data.decode("utf-8-sig") if b"\0" not in data else None
        except UnicodeDecodeError:
            text = None
        return {"binary": text is None, "text": text or "", "size": len(data)}

    def selected(uid, choice):
        src = get(uid, choice.token)
        info, cached = inspect(src, choice.path)
        require(choice.version == info["version"], "预览发生变化，请重新确认。")
        require(src.tree[choice.path][1] <= MAX_INSTRUCTIONS,
                f"小编的技能说明上限为 {MAX_INSTRUCTIONS // 1024} KiB，请精简后再安装。")
        if cached is not None:
            return info, cached
        files = src.package_bytes(choice.path)
        info.update(license_evidence(info, files.get))
        return info, files

    @library_routes.post("/install")
    def global_install(choice: Install):
        info, files = selected(None, choice)
        skill_library.save(store, info, files)
        return {"name": info["name"]}

    @library_routes.post("/remove")
    def global_remove(choice: Version):
        uninstall(store, safe_name(choice.name), choice.version)
        return {"ok": True}

    @routes.post("/install")
    def install(uid: str, choice: Install):
        info, files = selected(uid, choice)
        return apply(uid, info, files, choice.replace)

    @routes.post("/reuse")
    def reuse(uid: str, choice: Reuse):
        with store.lock, shared_skills.guard(store):
            store.root(uid)
            info, files = skill_library.load(store, safe_name(choice.name), choice.version)
            return apply(uid, info, files, choice.replace)

    def apply(uid, info, files, replace):
        name = info["name"]
        if name == NOTE_READER:
            raise HTTPException(409, "小编已有内置 yy-note-read，不能安装同名项目技能。")
        with tempfile.TemporaryDirectory(dir=store.data) as tmp:
            stage = Path(tmp) / "stage"
            info["sha256"] = {}
            for path in info["files"]:
                dest = stage / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                content = files[path]
                dest.write_bytes(content)
                info["sha256"][path] = hashlib.sha256(content).hexdigest()
            new_info = Path(tmp) / "meta"
            new_info.write_text(json.dumps(info, ensure_ascii=False), encoding="utf8")
            with store.lock, shared_skills.guard(store):
                active, inactive, meta = dirs(store, uid)
                prior = next((i for i in catalog(store, uid, internal=True) if i["name"] == name), None)
                if (prior and prior["version"] != replace) or (not prior and replace):
                    raise HTTPException(409, "同名技能已变更，请重新查看并确认替换。")
                base = inactive if prior and not prior["enabled"] else active
                target = child(base, name)
                if bool(prior) != target.exists() or child(active if base == inactive else inactive, name).exists():
                    raise HTTPException(409, "技能目录与记录不一致，已保留原文件。")
                base.mkdir(parents=True, exist_ok=True)
                meta.mkdir(parents=True, exist_ok=True)
                if prior:
                    keep_legacy(store, target, prior)
                with preserve(target, prior, meta.parent):
                    skill_library.save(store, info, files)
                    stage.rename(target)
                    try:
                        new_info.replace(child(meta, name + ".json"))
                    except Exception:
                        target.rename(stage)
                        raise
        return {"name": name}

    @routes.post("/manage")
    def manage(uid: str, change: Manage):
        with store.lock, shared_skills.guard(store):
            active, inactive, meta = dirs(store, uid)
            name = safe_name(change.name)
            item = next((i for i in catalog(store, uid, internal=True) if i["name"] == name), None)
            if not item or item["version"] != change.version:
                raise HTTPException(409, "技能已更新，请刷新。")
            path = child(active if item["enabled"] else inactive, name)
            if change.action == "remove":
                keep_legacy(store, path, item)
                with preserve(path, item, meta.parent):
                    child(meta, name + ".json").unlink()
            elif (change.action == "enable") != item["enabled"]:
                if change.action == "enable":
                    verify_install(path, item)
                parent = active if change.action == "enable" else inactive
                parent.mkdir(parents=True, exist_ok=True)
                dest = child(parent, name)
                require(not dest.exists())
                path.rename(dest)
            return catalog(store, uid)

    api = APIRouter()
    api.include_router(library_routes)
    api.include_router(routes)
    return api
