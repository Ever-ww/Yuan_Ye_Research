"""Inspect pinned skills individually or in batches. Install only confirmed versions."""
import os
import re
import secrets
import time
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from starlette.concurrency import run_in_threadpool

from yy import skill_library
from yy.diagnostics import log_event, span
from yy.shared_skills import SharedSkills, bound_consumers
from yy.skill_licenses import canonical_license
from yy.skill_sources import MAX_INSTRUCTIONS, MAX_SIZE, Source, github_url, inherited_notice, require, safe_name
from . import github
from .catalog import github_token
from .index import Index


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Repo(Payload):
    url: str = Field(max_length=512)
    branch: str = Field(default="", max_length=120)
    commit: str | None = Field(default=None, pattern="^[a-f0-9]{40}$")
    catalogId: str | None = Field(default=None, pattern="^[a-f0-9]{32}$")


class Ticket(Payload):
    token: str = Field(max_length=80)


class Choice(Ticket):
    path: str = Field(max_length=300)


class Choices(Ticket):
    paths: list[Annotated[str, Field(max_length=300)]] = Field(min_length=1, max_length=20)


class Install(Choice):
    version: str = Field(pattern="^[a-f0-9]{64}$")


class Version(Payload):
    name: str = Field(max_length=64)
    version: str = Field(pattern="^[a-f0-9]{64}$")


class PreviewFile(Choice):
    file: str = Field(max_length=300)


class LocalFile(Version):
    file: str = Field(max_length=300)


class Note(Version):
    enabled: StrictBool


class Binding(Note):
    consumer: Literal["note", "translate", "explain", "finder"]


class OrcaBinding(Note):
    target: str = Field(pattern="^orca:[a-f0-9]{64}$")


@dataclass
class Session:
    source: Source
    meta: dict
    expiry: float = field(default_factory=lambda: time.monotonic() + 900)
    reviewed: set = field(default_factory=set)


def inspect_risks(info):
    """Heuristics, not a trust verdict. The complete untrusted source stays available."""
    warnings = []
    if not info["branch"]:
        warnings.append("本地上传，无法核实上游来源。")
    if info.get("licenseStatus") == "review":
        warnings.append("仅有仓库许可声明，尚未核实所选版本的授权。" if info.get("license")
                        else "技能许可含自定义条款、声明不一致或未能识别，请查看原文后再使用。")
    elif not canonical_license(info.get("license")):
        warnings.append("未识别开源许可证，请核对使用及分发条件。")
    if info.get("archived"):
        warnings.append("仓库已归档。")
    if info.get("pushed"):
        try:
            pushed = datetime.fromisoformat(info["pushed"].replace("Z", "+00:00"))
            if (datetime.now(timezone.utc) - pushed).days > 365:
                warnings.append("仓库超过一年没有推送。")
        except (ValueError, TypeError):
            pass
    if info.get("executables") or any(
        re.search(r"(^|/)scripts/|\.(py[wc]?|ipynb|m?js|cjs|ts|exe|dll|sh|bat|cmd|ps1|vbs|jar|so|r|rb|pl|lua|com|msi|scr|lnk)$",
                  path, re.I) for path in info["files"]
    ):
        warnings.append("含脚本或可执行资源，请检查代码和依赖。下载不会自动运行。")
    text = info["text"]
    if re.search(r"https?://|\b(curl|wget|requests|fetch|network)\b|联网|外部服务", text, re.I):
        warnings.append("提及网络地址或外部服务，请检查数据发送范围。")
    if re.search(r"\b(token|api[ _-]?key|secret|password|credential|sudo|admin|powershell|chmod)\b|密钥|凭据|权限", text, re.I):
        warnings.append("涉及凭据、命令或系统权限，请逐项确认。")
    if re.search(r"ignore (all )?(prior|previous)|system prompt|忽略(所有|之前)|绕过审批", text, re.I):
        warnings.append("说明中可能含改变指令或权限的要求，请核对全文。")
    return warnings


def _view(info, consumers=()):
    return dict(info, consumers=list(consumers), noteEnabled="Note · 小记" in consumers,
                warnings=inspect_risks(info))


def _catalog_paths(index: Index, uid, repo, commit):
    """Resolve a marketplace selection against one local catalog revision."""
    with index.db() as db:
        db.execute("BEGIN")
        row = db.execute("""SELECT json_extract(meta,'$.commit') revision, json_extract(meta,'$.scope') scope
            FROM entries JOIN repos USING(repo) WHERE id=? AND repo=?""", (uid, repo)).fetchone()
        if not row or not commit or row["revision"] != commit:
            raise HTTPException(409, "技能目录已更新，请返回广场重新打开技能包。")
        if row["scope"] == "research":
            return {r[0] for r in db.execute("SELECT path FROM entries WHERE repo=?", (repo,))}
    return None


def _source(data, url, branch, commit=None, *, index=None, catalog_id=None):
    repo, ref, prefix = github_url(url, branch.strip())
    allowed = _catalog_paths(index, catalog_id, repo, commit) if catalog_id else None
    token = github_token(data)
    # Token is used only on api.github.com. It is never retained by the session
    # or attached to raw downloads.
    meta = github.public_repo(repo, token)
    source = github.snapshot(repo, commit or ref, token)
    if commit and source.branch != commit:
        raise HTTPException(409, "技能提交与目录版本不符，请刷新后重新预览。")

    def blob(sha, size):
        require(github.SHA.fullmatch(sha))
        return github.get(f"repos/{repo}/git/blobs/{sha}", github_token(data), blob=True, limit=size)

    source.load_blob = blob
    source.origin = f"https://github.com/{repo}"
    source.commit, source.branch = source.branch, ref
    if prefix:
        source.tree = {k: v for k, v in source.tree.items() if k.startswith(prefix) or inherited_notice(k, prefix)}
    if allowed is not None:
        # Assign files before pruning: removing a nested SKILL.md alone would
        # incorrectly transfer its assets to the nearest retained parent.
        if not allowed <= source.packages.keys():
            raise HTTPException(409, "科研技能清单与仓库版本不符，请刷新目录后重试。")
        tree = {key: source.tree[key] for path in allowed for key in source.packages[path]}
        for notices in source.notices.values():
            for key in notices:
                if any(inherited_notice(key, p.removesuffix("SKILL.md")) for p in allowed):
                    tree[key] = source.tree[key]
        source = replace(source, tree=tree, archive_eligible=False)
    license_data = meta.get("license")
    hint = canonical_license(license_data.get("spdx_id")) if isinstance(license_data, dict) else ""
    return Session(source, dict(commit=source.commit, license=hint,
                                archived=bool(meta.get("archived")), pushed=meta.get("pushed_at")))


def _read(session, path, store, *, batch=False):
    source = session.source
    files, version = source.selection(path)
    require(source.tree[path][1] <= MAX_INSTRUCTIONS, "单个技能说明上限为 128 KiB。")
    match = skill_library.name_for(store, version)
    if match:
        info, cached = skill_library.load(store, match, version)
        info.update(origin=source.origin, branch=source.branch)
    else:
        # Reuse one immutable archive when available. Only read the requested
        # instructions, never materialize or execute the remaining packages.
        if batch and len(source.packages) > 1:
            try:
                source.prepare_archive()
            except HTTPException as exc:
                # A rejected ZIP is a repository-wide failure. Never retry it
                # for each entry as if the error were specific to a SKILL.md.
                if exc.status_code in (413, 422):
                    raise HTTPException(502, exc.detail) from exc
                raise
        info, cached = source.preview(path, cache=True), None
    info.update({key: value for key, value in session.meta.items() if key != "license"})
    if not info["licensePath"]:
        # GitHub reports the default branch. It cannot override a pinned file
        # or prove the terms of a different branch, tag or sub-skill.
        hint = session.meta.get("license", "")
        info.update(license=hint, licenseStatus="review" if hint else "unknown")
    info["instructionBytes"] = source.tree[path][1]
    require(info["files"] == files and info["version"] == version)
    return info, cached


def _selected(session, path, store):
    info, cached = _read(session, path, store)
    if cached is None:
        if len(info["files"]) > 1 and len(session.source.packages) > 1:
            session.source.prepare_archive()
        cached = session.source.package_bytes(path)
        Source.offline(info, cached)
    return info, cached


def router(data: Path, index: Index | None = None):
    routes = APIRouter(prefix="/library")
    index = index or Index(data)
    upstream = os.getenv("YY_WRITE_DATA")
    store = SharedSkills(Path(os.getenv("YY_SHARED_SKILLS_DATA") or data / "library"),
                         Path(upstream) if upstream else None)
    sessions = {}
    lock = RLock()

    def remember(session):
        choices = session.source.choices()
        with lock:
            for token, old in list(sessions.items()):
                if old.expiry <= time.monotonic():
                    sessions.pop(token).source.cancelled.set()
            if len(sessions) >= 5:
                sessions.pop(next(iter(sessions))).source.cancelled.set()
            token = secrets.token_hex(20)
            sessions[token] = session
        return {"token": token, "items": choices}

    def lookup(choice, reviewed=False):
        with lock:
            session = sessions.get(choice.token)
            if not session or session.expiry <= time.monotonic():
                raise HTTPException(409, "技能预览已过期或取消，请重新读取。")
            if reviewed and (choice.path, choice.version) not in session.reviewed:
                raise HTTPException(409, "请先预览并确认此版本。")
            return session

    @routes.get("/directory")
    def directory():
        return {"directory": str(store.data)}

    @routes.get("")
    def library():
        warning = "部分旧版技能未能安全导入，已保留原文件。请在 Write 中核对。" if store.migration_issue else ""
        try:
            uses = store.consumers()
        except HTTPException as exc:
            warning = exc.detail
            with store.connect() as db:
                uses = bound_consumers(db)
        bindings = {}
        with store.connect() as db:
            for row in db.execute("SELECT consumer,version FROM skill_bindings"):
                bindings.setdefault(row["version"], []).append(row["consumer"])
        return {"directory": str(store.data), "warning": warning,
                "items": [dict(_view(row, uses.get(row["version"], [])), bindings=bindings.get(row["version"], []))
                          for row in skill_library.catalog(store)]}

    @routes.get("/bot-bindings")
    def bot_bindings(bot: str):
        from .library_note import bindings
        return bindings(store, bot)

    @routes.get("/bot-skills")
    def bot_skills():
        from .library_orca import bot_skills as read_native
        return read_native()

    @routes.post("/binding")
    def binding(body: Binding):
        from .library_note import change
        change(store, safe_name(body.name), body.version, body.enabled, body.consumer)
        return {"ok": True}

    @routes.get("/orca")
    def orca_targets():
        from .library_orca import list_targets
        return list_targets(store)

    @routes.post("/orca")
    def orca_binding(body: OrcaBinding):
        from .library_orca import change
        change(store, safe_name(body.name), body.version, body.enabled, body.target)
        return {"ok": True}

    @routes.post("/github")
    def from_github(body: Repo):
        return remember(_source(data, body.url, body.branch, body.commit,
                                index=index, catalog_id=body.catalogId))

    @routes.post("/upload")
    def from_file(file: UploadFile):
        name = file.filename or ""
        require(name.lower().endswith((".md", ".zip")), "仅支持 Markdown 或 ZIP 文件。")
        return remember(Session(Source.upload(name, file.file.read(MAX_SIZE + 1)), {}))

    def inspect_paths(body, paths, *, batch):
        session = lookup(body)
        require(len(set(paths)) == len(paths), "预览列表包含重复技能。")
        items, errors = [], []
        consumers = None
        for path in paths:
            try:
                info, cached = _read(session, path, store, batch=batch)
            except HTTPException as exc:
                # Keep valid siblings selectable. Propagate service-wide errors
                # (especially rate limits) without issuing further GitHub calls.
                if not batch or exc.status_code not in (413, 422):
                    raise
                errors.append({"path": path, "detail": exc.detail})
                continue
            if cached is not None and consumers is None:
                consumers = store.consumers()
            view = _view(info, (consumers or {}).get(info["version"], []))
            view["installed"] = cached is not None
            items.append(view)
        with lock:
            lookup(body)
            session.reviewed.update((item["path"], item["version"]) for item in items)
        if batch:
            log_event("skills", "library.preview", level="warn" if errors else "info",
                      total=len(paths), done=len(items), errors=len(errors))
        return {"items": items, "errors": errors}

    @routes.post("/preview")
    def preview(body: Choice):
        return inspect_paths(body, [body.path], batch=False)["items"][0]

    @routes.post("/previews")
    def previews(body: Choices):
        return inspect_paths(body, body.paths, batch=True)

    @routes.post("/file")
    def read_file(body: PreviewFile | LocalFile):
        if isinstance(body, LocalFile):
            _, files = skill_library.load(store, safe_name(body.name), body.version)
            require(body.file in files)
            content = files[body.file]
        else:
            source = lookup(body).source
            mapping = source.package_map(body.path)
            require(body.file in mapping)
            key = mapping[body.file]
            require(source.tree[key][1] <= github.MAX_DOC, "预览文件过大，请到原仓库查看。")
            content = source.content(key)
        require(len(content) <= github.MAX_DOC, "预览文件过大，请到原仓库查看。")
        try:
            text = content.decode("utf-8-sig") if b"\0" not in content else None
        except UnicodeDecodeError:
            text = None
        return {"binary": text is None, "text": text or "", "size": len(content)}

    @routes.post("/cancel")
    def cancel(body: Ticket):
        with lock:
            session = sessions.pop(body.token, None)
            if session:
                session.source.cancelled.set()
        return {"ok": True}

    @routes.post("/install")
    async def install(body: Install, request: Request):
        with span("skills", "library.install") as metrics:
            session = lookup(body, reviewed=True)
            info, files = await run_in_threadpool(_selected, session, body.path, store)
            metrics["files"] = len(files)
            if await request.is_disconnected():
                metrics["cancelled"] = True
                raise HTTPException(409, "下载已取消。")

            def commit():
                with lock:
                    lookup(body, reviewed=True)
                    require(info["version"] == body.version)
                    skill_library.save(store, info, files)

            await run_in_threadpool(commit)
            return {"ok": True, "name": info["name"], "version": info["version"]}

    @routes.post("/check")
    def check(body: Version):
        info, _ = skill_library.load(store, safe_name(body.name), body.version)
        require(info["branch"], "本地技能请上传新版文件。")
        session = _source(data, info["origin"], info["branch"])
        path = info["path"]
        require(path in session.source.tree, "仓库不再包含此技能，请重新选择。")
        _, version = session.source.selection(path)
        return {"update": version != body.version, "path": path, "token": remember(session)["token"]}

    @routes.post("/remove")
    def remove(body: Version):
        with store.connect(True):
            consumers = store.consumers().get(body.version, [])
            if consumers:
                raise HTTPException(409, "、".join(consumers) + " 仍关联此版本，请先关闭对应技能或在 Write 中管理项目副本。")
            skill_library.remove(store, safe_name(body.name), body.version)
        return {"ok": True}

    @routes.post("/note")
    def note(body: Note):
        from .library_note import change
        change(store, safe_name(body.name), body.version, body.enabled)
        return {"ok": True}

    return routes
