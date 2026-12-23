"""Private Write API. Only the local workspace proxy knows the process token."""
import secrets
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from yy.diagnostics import log_event
from yy.service_lifecycle import ServiceLifecycle

from . import assistant, compiler, projects, skills, search
from .store import Store


def create_app(data: Path, token: str):
    store = Store(data)
    writer = assistant.Writer(store)
    installer = compiler.Installer()

    @asynccontextmanager
    async def lifespan(_app):
        try:
            yield
        finally:
            await installer.close()
            await writer.close()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_middleware(ServiceLifecycle, owners=(writer, installer))

    @app.middleware('http')
    async def check_token(request: Request, call_next):
        provided = request.headers.get('x-yy-write-token', '')
        if not token or not secrets.compare_digest(provided.encode(), token.encode()):
            return JSONResponse({'detail': '请从 YY 访问 Write。'}, 403)
        return await call_next(request)

    @app.exception_handler(RequestValidationError)
    async def invalid(_request, _error):
        return JSONResponse({'detail': '请检查项目、文件名和操作参数。'}, 422)

    @app.exception_handler(sqlite3.Error)
    @app.exception_handler(OSError)
    async def unavailable(_request, _error):
        log_event("write", "storage.error", level="error", status=503, error=_error)
        return JSONResponse({'detail': 'Write 无法读写本地项目，请检查文件权限和可用空间。'}, 503)

    app.include_router(assistant.router(store, writer), prefix='/api/write')
    app.include_router(projects.router(store, writer), prefix='/api/write')
    app.include_router(compiler.router(store, installer), prefix='/api/write')
    for module in (skills, search):
        app.include_router(module.router(store), prefix='/api/write')
    return app
