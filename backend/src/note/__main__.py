"""Run the YY Note application on a dedicated loopback origin."""

import os
import secrets
import sys
from pathlib import Path

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse, PlainTextResponse

HERE = Path(__file__).resolve().parent
WORKSPACES = ("http://127.0.0.1:5173", "http://localhost:5173")


class LocalNote:
    """Keep the original UI and API together. Only the parent can inspect the worker."""

    def __init__(self, app, token):
        self.app = app
        self.token = token
        self.writes = 0

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = Headers(scope=scope)
        host = f"127.0.0.1:{scope['server'][1]}"
        origin = "http://" + host
        method = scope["method"]
        write = method not in ("GET", "HEAD")
        path = scope["path"]
        denied = PlainTextResponse("Forbidden", status_code=403)
        if headers.get("host") != host:
            return await denied(scope, receive, send)
        if path == "/_yy/service":
            if (not self.token or headers.get("x-yy-control") != "1" or
                    not secrets.compare_digest(headers.get("x-yy-note-token", "").encode(), self.token.encode())):
                return await denied(scope, receive, send)
            status = JSONResponse({"live": False, "busy": bool(self.writes)},
                                  status_code=409 if write and self.writes else 200)
            return await status(scope, receive, send)

        # The workspace only frames the UI. Requests for notes come from the Note origin.
        if (headers.get("origin", origin) != origin or (write and not headers.get("origin")) or
                (headers.get("sec-fetch-site") in ("cross-site", "same-site") and
                 headers.get("sec-fetch-mode") != "navigate")):
            return await denied(scope, receive, send)

        async def local_send(message):
            if message["type"] == "http.response.start":
                response = MutableHeaders(scope=message)
                if "access-control-allow-origin" in response:
                    del response["access-control-allow-origin"]
                response.append("Content-Security-Policy", "frame-ancestors 'self' " + " ".join(WORKSPACES))
                response["X-Content-Type-Options"] = "nosniff"
            await send(message)

        if write:
            self.writes += 1
        try:
            await self.app(scope, receive, local_send)
        finally:
            if write:
                self.writes -= 1


def create_app(data: Path, token: str):
    os.environ["NOTES_DIR"] = str(data)
    os.environ["PLUGINS_DIR"] = str(HERE / "plugins")
    os.environ["AUTHENTICATION_SECRET_KEY"] = secrets.token_hex(32)
    os.environ["MCP_ENABLED"] = "false"
    sys.path.insert(0, str(HERE))
    from backend import main

    return LocalNote(main.app, token)


if __name__ == "__main__":
    if not __package__:
        # Isolated python -I -B note/__main__.py omits the YY package root.
        sys.path.insert(0, str(HERE.parent))
    if os.environ.get("YY_NOTE_TOKEN"):
        from worker_server import run_worker
        run_worker("note", create_app)
    else:
        # Optional standalone launch, no Node.js, YY or other plugins required.
        import uvicorn
        from yy.diagnostics import RequestDiagnostics, worker_logging

        base = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local/share")
        data = Path(os.getenv("YY_NOTE_DATA") or base / "YY-Research/Note").resolve()
        with worker_logging("note"):
            uvicorn.run(RequestDiagnostics("note", create_app(data, "")), host="127.0.0.1",
                        port=6772, proxy_headers=False, access_log=False, ws="none")
