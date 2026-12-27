"""Local API. Only the YY proxy holds the per-process token."""

import asyncio
import json
import secrets
import sqlite3
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from yy.bot_models import BotCreationFields, ConfirmCreationAction, LiveConnection
from yy.diagnostics import log_event
from yy.service_lifecycle import ServiceLifecycle

from .annotations import AnnotationStore, Ask, DeleteAnswers, Highlight, ResetChat
from .library import Library
from .paper_events import paper_routes
from .ratings import Ratings, rating_routes
from .orca_translate import Xiaoshi, Xiaoyi
from .provider_config import ProviderStore, Settings, configure, providers
from .translation import Selection, discover, guarded, translate
from .translation_context import TranslationContexts


class XiaoyiCreationFields(BotCreationFields):
    agent: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    model: str = Field(min_length=1, max_length=512)
    effort: Literal["low"] = "low"
    permissionMode: Literal["ask"] = "ask"


class Folder(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str
    parentId: str | None = None


class PaperContext(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    paperId: str = Field(pattern=r"^[a-f0-9]{32}$")
    contextId: str = Field(pattern=r"^[a-f0-9]{32}$")


class Changes(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str | None = None
    parentId: str | None = None
    favorite: bool | None = None
    deleted: bool | None = None
    recent: bool | None = None
    bookmarks: list[int] | None = Field(None, max_length=10000)


async def _stream_frames(run, failure, *, heartbeat=False):
    """The last frame is authoritative. Partial output must never count as a completed turn."""
    frames = asyncio.Queue(maxsize=32)
    listening = True

    async def emit(delta: str):
        if listening and delta:
            await frames.put({"delta": delta})

    async def produce():
        try:
            final = await run(emit)
        except HTTPException as error:
            log_event("read", "stream.error", level="error" if error.status_code >= 500 else "warn",
                      status=error.status_code, error=error)
            final = {"detail": error.detail, "status": error.status_code}
        except sqlite3.Error as error:
            log_event("read", "stream.error", level="error", status=503, error=error)
            final = {"detail": "无法保存记录，请检查本机文献库。", "status": 503}
        except Exception as error:
            log_event("read", "stream.error", level="error", status=502, error=error)
            final = {"detail": failure, "status": 502}
        await frames.put(final)

    work = asyncio.create_task(produce())
    try:
        while True:
            try:
                frame = await asyncio.wait_for(frames.get(), 15) if heartbeat else await frames.get()
            except asyncio.TimeoutError:
                # Long reasoning turns may exceed the proxy's idle timeout.
                frame = {"delta": ""}
            yield json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n"
            if "delta" not in frame:
                break
    finally:
        listening = False
        work.cancel()
        # A submitted Orca turn can finish privately after the reader leaves.
        # Release a blocked producer even when its last preview filled the queue.
        while not frames.empty():
            frames.get_nowait()
        await asyncio.gather(work, return_exceptions=True)


def _stream_translation(selection, provider, xiaoyi, contexts):
    async def run(emit):
        answer = await translate(selection, {provider.id: provider}, xiaoyi, contexts, emit=emit)
        return {"text": answer}

    return _stream_frames(run, "翻译服务连接中断，未取得完整译文。")


def create_app(root: Path, token: str, *, paper_created: Callable[[], None] | None = None,
               paper_restored: Callable[[], None] | None = None) -> FastAPI:
    if not token or not root.is_absolute():
        raise RuntimeError("Read requires a private token and absolute data directory")
    library = Library(root)
    services = ProviderStore(root, providers())
    xiaoyi = Xiaoyi(services.get("orca"), library=library)
    xiaoshi = Xiaoshi(library=library, xiaoyi=xiaoyi)
    annotations = AnnotationStore(library)
    answering: set[tuple[str, str]] = set()
    contexts = TranslationContexts()

    @asynccontextmanager
    async def lifespan(_app):
        try:
            yield
        finally:
            await asyncio.gather(xiaoyi.close_live(), xiaoshi.close_live())

    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, lifespan=lifespan)
    app.add_middleware(ServiceLifecycle, owners=(xiaoyi, xiaoshi))
    app.include_router(paper_routes(library))
    ratings = Ratings(library)
    app.include_router(rating_routes(ratings))

    @app.middleware("http")
    async def authenticate(request: Request, call_next):
        supplied = request.headers.get("x-yy-read-token", "").encode()
        if (not secrets.compare_digest(supplied, token.encode())
                or (request.scope["path"].startswith("/_yy/") and request.headers.get("x-yy-control") != "1")):
            return JSONResponse({"detail": "Read 连接未授权。"}, status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def bad_request(request, exc):
        return JSONResponse({"detail": "请求格式有误，请检查参数和文件。"}, status_code=422)

    @app.exception_handler(sqlite3.Error)
    @app.exception_handler(OSError)
    async def unavailable(request, exc):
        log_event("read", "storage.error", level="error", status=503, error=exc)
        return JSONResponse({"detail": "无法读写本机文献库，请检查磁盘与目录权限。"}, status_code=503)

    @app.post("/api/read/folders", status_code=201)
    def new_folder(body: Folder):
        return library.create(body.name, body.parentId)

    @app.post("/api/read/files", status_code=201)
    def new_file(file: UploadFile, parentId: str | None = None):
        paper, restored = library.create_with_status(file.filename or "", parentId, file)
        if restored:
            if paper_restored:
                paper_restored()
            return ratings.describe(paper)
        try:
            paper = ratings.complete(paper["id"])
        except Exception as exc:
            # The upload already committed. Optional extraction can be retried in the library.
            log_event("read", "paper.metadata.unavailable", level="warn", error=exc)
        if paper_created:
            paper_created()
        return paper

    @app.patch("/api/read/items/{uid}")
    def patch(uid: str, body: Changes):
        updates = body.model_dump(exclude_unset=True)
        if (not updates or any(v is None and k != "parentId" for k, v in updates.items())
                or body.recent is False):
            raise HTTPException(422, "请检查文献修改项。")
        updated = ratings.describe(library.update(uid, updates))
        if updates.get("deleted") is False and paper_restored:
            # Wake the subscriber after restoring a PDF or a whole folder.
            # The restore itself never creates an import event.
            paper_restored()
        return updated

    @app.get("/api/read/items/{uid}/pdf")
    def pdf(uid: str):
        return FileResponse(library.pdf(uid), media_type="application/pdf", headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": "inline",
        })

    @app.get("/api/read/xiaoyi/options")
    async def xiaoyi_options():
        return await xiaoyi.creation_options()

    @app.post("/api/read/xiaoyi/create")
    async def create_xiaoyi(body: XiaoyiCreationFields):
        return await xiaoyi.create(body.model_dump(exclude={"confirm"}))

    @app.post("/api/read/xiaoyi/create/disconnect")
    async def disconnect_xiaoyi_creation(_body: ConfirmCreationAction):
        return await xiaoyi.disconnect_creation()

    @app.get("/api/read/xiaoshi")
    async def xiaoshi_status(refresh: bool = False):
        return await xiaoshi.detect(refresh=refresh)

    @app.get("/api/read/xiaoshi/options")
    async def xiaoshi_options():
        return await xiaoshi.creation_options()

    @app.post("/api/read/xiaoshi/create")
    async def create_xiaoshi(body: BotCreationFields):
        return await xiaoshi.create(body.model_dump(exclude={"confirm"}, exclude_none=True))

    @app.post("/api/read/xiaoshi/create/disconnect")
    async def disconnect_creation(body: ConfirmCreationAction):
        return await xiaoshi.disconnect_creation()

    @app.get("/api/read/xiaoshi/live")
    async def xiaoshi_live_status():
        return xiaoshi.live_status()

    @app.post("/api/read/xiaoshi/live")
    async def xiaoshi_live_connection(body: LiveConnection):
        return await xiaoshi.set_live(body.connect)

    @app.get("/api/read/items/{uid}/annotations")
    def list_annotations(uid: str):
        return annotations.list(uid)

    @app.post("/api/read/items/{uid}/annotations/highlight")
    def highlight(uid: str, body: Highlight):
        return annotations.highlight(uid, body)

    @app.post("/api/read/items/{uid}/annotations/delete")
    async def delete_answers(uid: str, body: DeleteAnswers):
        if (uid, body.id) in answering:
            raise HTTPException(409, "此选段正在回答，请先停止或等待完成。")
        return annotations.delete(uid, body)

    @app.post("/api/read/items/{uid}/annotations/reset-chat")
    async def reset_chat(uid: str, body: ResetChat):
        if any(paper == uid for paper, _ in answering):
            raise HTTPException(409, "小释正在处理这篇论文的问题，请稍后再重置。")
        await xiaoshi.reset_chat(uid, body.revision)
        return {"reset": True}

    @app.post("/api/read/items/{uid}/annotations/ask")
    async def ask(uid: str, body: Ask):
        annotations.validate(uid, body.anchor)

        async def run(emit):
            key = (uid, body.anchor.id)
            if key in answering:
                raise HTTPException(409, "此选段正在回答，请勿重复发送。")
            answering.add(key)
            try:
                answer = await xiaoshi.ask(
                    paper_id=uid, revision=body.revision, passage=body.anchor.text,
                    pages=sorted({rect.page for rect in body.anchor.rects}),
                    question=body.question, emit=emit, **({"recover": True} if body.recover else {}),
                )
                if not answer or not answer.strip():
                    raise HTTPException(502, "小释未返回有效回答。")
                return {"group": annotations.append(uid, body, answer)}
            finally:
                answering.discard(key)

        return StreamingResponse(
            _stream_frames(run, "小释连接中断，未取得完整回答。", heartbeat=True),
            media_type="application/x-ndjson",
        )

    async def service(uid: str):
        return await xiaoyi.detect() if uid == "orca" else services.get(uid)

    @app.get("/api/read/orca/live")
    async def live_status():
        return xiaoyi.live_status()

    @app.post("/api/read/orca/live")
    async def live_connection(body: LiveConnection):
        return await xiaoyi.set_live(body.connect)

    @app.get("/api/read/providers")
    async def available_services(cached: bool = False):
        if cached:
            # Opening the reader must not wait on a concurrent local Orca probe.
            return [
                {**xiaoyi.current.public(), "needsProbe": xiaoyi.needs_probe}
                if uid == "orca" else services.get(uid).public()
                for uid in services.defaults
            ]
        return [(await service(uid)).public() for uid in services.defaults]

    @app.get("/api/read/settings")
    async def service_settings(cached: bool = False):
        if cached:
            # All form values are local. A fresh Bot probe can finish separately.
            return [
                {**xiaoyi.current.settings(), "needsProbe": xiaoyi.needs_probe}
                if uid == "orca" else services.get(uid).settings()
                for uid in services.defaults
            ]
        return [(await service(uid)).settings() for uid in services.defaults]

    @app.post("/api/read/providers/{uid}/save")
    async def save_service(uid: str, fields: Settings):
        if uid == "orca":
            if fields.model_fields_set - {"revision"}:
                raise HTTPException(422, "请在 Orca 中调整小译的智能体和模型，再回到 Read 重新检测。")
            return (await xiaoyi.detect(refresh=True, revision=fields.revision)).settings()
        provider = configure(services.get(uid), fields)
        services.save(provider)
        return provider.settings()

    @app.post("/api/read/providers/{uid}/clear")
    async def clear_service(uid: str, fields: Settings):
        return services.clear(uid, fields.revision).settings()

    @app.post("/api/read/providers/{uid}/discover")
    async def detect_models(uid: str, fields: Settings):
        provider = configure(services.get(uid), fields, discovery=True)
        return await guarded(discover(provider), provider, timeout=25)

    @app.post("/api/read/providers/{uid}/test")
    async def test_service(uid: str, fields: Settings):
        provider = configure(await service(uid), fields)
        sample = Selection(provider=uid, source="en", target="zh", text="Research paper",
                           model=provider.models[0] if provider.models else None)
        return {"text": await translate(sample, {uid: provider}, xiaoyi)}

    @app.post("/api/read/translation-context/close")
    async def close_context(context: PaperContext):
        # HTTP models keep tab-scoped history. Orca's chat belongs to the paper.
        contexts.clear(context.paperId, context.contextId)
        return {"ok": True}

    @app.post("/api/read/translate")
    async def translate_selection(request: Request, selection: Selection, stream: bool = False):
        # FastAPI has consumed the entire JSON body, so receive now waits for
        # the proxy to disconnect (selection changed, tab closed, etc.).
        if selection.paperId:
            library.pdf(selection.paperId)
        # For a known revision the bridge already verifies the recipient again
        # immediately before sending. Avoid probing the entire host twice.
        if selection.provider == "orca" and selection.revision and xiaoyi.current.url:
            provider = xiaoyi.current
        else:
            provider = await service(selection.provider)
        if stream and provider.kind == "llm":
            # StreamingResponse already watches for disconnects. Never compete for request.receive().
            return StreamingResponse(
                _stream_translation(selection, provider, xiaoyi, contexts),
                media_type="application/x-ndjson",
            )
        disconnected = asyncio.create_task(request.receive())
        work = asyncio.create_task(translate(selection, {provider.id: provider}, xiaoyi, contexts))
        try:
            done, _ = await asyncio.wait((disconnected, work), return_when=asyncio.FIRST_COMPLETED)
            if disconnected in done and disconnected.result()["type"] == "http.disconnect":
                return Response(status_code=204)
            return {"text": await work}
        finally:
            disconnected.cancel()
            work.cancel()
            await asyncio.gather(disconnected, work, return_exceptions=True)

    return app
