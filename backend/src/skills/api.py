"""Private catalog. Worker tokens only exist between the host and this process."""
import secrets
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from yy.diagnostics import log_event
from yy.service_lifecycle import ServiceLifecycle
from . import catalog, github, library


def create_app(data: Path, token: str):
    data.mkdir(parents=True, exist_ok=True)
    index = catalog.Catalog(data, bundle=catalog.snapshot.BUNDLE)

    @asynccontextmanager
    async def lifespan(_app):
        index.start()
        try:
            yield
        finally:
            index.close()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_middleware(ServiceLifecycle, owners=(index,))

    @app.middleware("http")
    async def check_token(request: Request, call_next):
        provided = request.headers.get("x-yy-skills-token", "")
        if not token or not secrets.compare_digest(provided.encode(), token.encode()):
            return JSONResponse({"detail": "请从 YY 访问 Skills。"}, 403)
        return await call_next(request)

    @app.exception_handler(RequestValidationError)
    async def invalid(_request, _error):
        return JSONResponse({"detail": "请检查技能、文件名称或设置格式。"}, 422)

    @app.exception_handler(429)
    async def throttled(_request, error):
        return JSONResponse({"detail": error.detail, **github.quota_hint(data, error)}, 429,
                            headers={"Retry-After": str(getattr(error, "delay", 60))})

    @app.exception_handler(sqlite3.Error)
    @app.exception_handler(OSError)
    async def unavailable(_request, _error):
        log_event("skills", "storage.error", level="error", status=503, error=_error)
        return JSONResponse({"detail": "无法访问技能库，请检查目录和可用空间。"}, 503)

    app.include_router(catalog.router(index), prefix="/api/skills")
    app.include_router(library.router(data, index.index), prefix="/api/skills")
    return app
