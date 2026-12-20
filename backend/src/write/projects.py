"""Project and version endpoints. Only the current manuscript is exposed as files."""

import io
import zipfile
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Form, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field

from . import manuscript as ms, native_build
from .store import Store


class Payload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class Named(Payload):
    name: str = Field(min_length=1, max_length=150)


class NewProject(Named):
    kind: Literal["project", "folder"] = "project"
    parentId: str | None = None


class Changes(Payload):
    name: str | None = None
    main: str | None = None
    revision: str | None = None
    parentId: str | None = None
    favorite: bool | None = None
    deleted: bool | None = None


class Confirm(Payload):
    confirm: bool


class Version(Payload):
    revision: str = Field(pattern=r"^[0-9a-f]{32}$")


class ReviewedRecovery(Version):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


class Snapshot(Version):
    label: str = Field(min_length=1, max_length=160, pattern=r"\S")


class Restore(Version):
    target: str = Field(pattern=r"^[0-9a-f]{32}$")


class Edit(Version):
    path: str
    action: Literal["save", "create", "mkdir", "move", "copy", "delete"]
    text: str | None = Field(None, max_length=ms.MAX_TEXT)
    to: str | None = None


def template(file: UploadFile):
    if not (file.filename or "").lower().endswith(".zip") or (file.size or 0) > ms.MAX_SIZE:
        raise HTTPException(422, "请选择不超过 100 MiB 的 ZIP 模板。")
    # Python 3.10 SpooledTemporaryFile does not expose ZipFile's seekable().
    stream = file.file
    if not hasattr(stream, "seekable"):
        stream = io.BytesIO(stream.read(ms.MAX_SIZE + 1))
    return ms.archive(stream)


def router(store: Store, writer=None):
    routes = APIRouter()

    @routes.get("/projects")
    def projects():
        return store.items()

    @routes.post("/projects", status_code=201)
    def create(body: NewProject):
        return store.create(**body.model_dump())

    @routes.post("/import/preview")
    def preview(file: UploadFile):
        files = template(file)
        return {"files": ms.entries(files), "main": ms.infer_main(files)}

    @routes.post("/import", status_code=201)
    def upload_project(file: UploadFile, name: str = Form(), main: str = Form(""), parentId: str = Form("")):
        return store.create(name, parentId or None, files=template(file), main=main)

    @routes.patch("/projects/{uid}")
    def update(uid: str, body: Changes):
        changes = body.model_dump(exclude_unset=True)
        if not changes or any(v is None and k != "parentId" for k, v in changes.items()):
            raise HTTPException(422, "请检查项目属性。")
        return store.update(uid, changes)

    @routes.post("/projects/{uid}/copy", status_code=201)
    def copy(uid: str, body: Named):
        return store.copy(uid, body.name)

    @routes.post("/projects/{uid}/recovery/retry")
    def retry_recovery(uid: str, body: Version):
        return store.retry_recovery(uid, body.revision)

    @routes.get("/projects/{uid}/recovery/preview")
    def preview_recovery(uid: str):
        return store.review_recovery(uid)

    @routes.post("/projects/{uid}/recovery/keep")
    def keep_recovery(uid: str, body: ReviewedRecovery):
        return store.review_recovery(uid, revision=body.revision, token=body.token)

    @routes.post("/projects/{uid}/purge")
    def purge(uid: str, body: Confirm):
        if not body.confirm:
            raise HTTPException(422, "请确认永久删除项目。")
        store.purge(uid)
        return {"ok": True}

    @routes.get("/projects/{uid}/export")
    def export(uid: str):
        stream = io.BytesIO()
        with store.lock, zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as zipped:
            project = store.project(uid)
            for entry in store.files(uid):
                path = entry["path"]
                if entry["kind"] == "folder":
                    zipped.writestr(path + "/", b"")
                else:
                    zipped.writestr(path, store.read(uid, path))
        filename = quote(project["name"] + ".zip")
        return Response(stream.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}"})

    @routes.get("/projects/{uid}/sync")
    @routes.get("/projects/{uid}/files")
    def files(uid: str, revision: str = ""):
        with store.lock:
            project = store.sync(uid)
            active = store.task_active(uid)
            state = {"project": project, "taskActive": active,
                     "taskUncertain": active and writer is not None and uid not in writer.running,
                     "buildKey": native_build.observe(store, uid, project)}
            if revision != project["revision"]:
                state["files"] = store.files(uid)
            return state

    @routes.get("/projects/{uid}/file")
    def file(uid: str, path: str):
        content = store.read(uid, path)
        kind = ms.extension(path)
        # SVG is text here. Never serve active content on the workspace origin.
        media = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
                 "webp": "image/webp", "bmp": "image/bmp"}.get(kind)
        return Response(content, media_type=media or ("text/plain" if kind in ms.TEXT else "application/octet-stream"),
                        headers={"X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'"})

    @routes.post("/projects/{uid}/file")
    def edit(uid: str, body: Edit):
        content = body.text.encode() if body.text is not None else None
        if content is not None and ms.extension(body.path) in ms.ASSETS:
            raise HTTPException(422, "请通过上传添加图片或二进制文件。")
        if content is not None and len(content) > ms.MAX_TEXT:
            raise HTTPException(413, "请编辑不超过 4 MiB 的文本文件。")
        return store.edit(uid, body.revision, body.action, body.path, to=body.to, content=content)

    @routes.post("/projects/{uid}/upload")
    def upload(uid: str, file: UploadFile, revision: str = Form(), path: str = Form()):
        content = file.file.read(ms.MAX_SIZE + 1)
        if len(content) > ms.MAX_SIZE:
            raise HTTPException(413, "文件超过 100 MiB。")
        return store.edit(uid, revision, "upload", path, content=content)

    @routes.get("/projects/{uid}/history")
    def history(uid: str):
        return store.history(uid)

    @routes.post("/projects/{uid}/history")
    def snapshot(uid: str, body: Snapshot):
        return store.apply(uid, {}, body.revision, body.label.strip())

    @routes.get("/projects/{uid}/diff")
    def diff(uid: str, fromRevision: str, toRevision: str | None = None, summary: bool = False,
             path: str | None = None, kind: Literal["file", "folder", "main"] | None = None):
        return store.diff(uid, fromRevision, toRevision, summary=summary, path=path, kind=kind)

    @routes.post("/projects/{uid}/restore")
    def restore(uid: str, body: Restore):
        return store.restore(uid, body.revision, body.target)

    return routes
