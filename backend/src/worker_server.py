"""Local Python workers share the same private startup and shutdown protocol."""

import asyncio
import json
import os
import socket
import sys
import threading
from pathlib import Path

import uvicorn

from yy.diagnostics import RequestDiagnostics, log_event, worker_logging

HOST = "127.0.0.1"
PORTS = {"read": 6770, "write": 6771, "note": 6772, "skills": 6773}


def watch_parent(server: uvicorn.Server):
    try:
        while os.read(sys.stdin.fileno(), 1):
            pass
    finally:
        server.should_exit = True


async def serve(name: str, create_app):
    prefix = f"YY_{name.upper()}_"
    # Parallel test workspaces explicitly request port 0. A failed bind never
    # changes the requested port or connects to the program already using it.
    port = int(os.environ.get(prefix + "PORT", PORTS[name]))
    try:
        listener = socket.create_server((HOST, port))
    except OSError as exc:
        log_event(name, "worker.bind.error", level="error", error=exc, port=port)
        print(json.dumps({"error": "bind", "port": port}), flush=True)
        raise SystemExit(1) from None
    with listener:
        app = create_app(Path(os.environ[prefix + "DATA"]), os.environ.pop(prefix + "TOKEN"))
        config = uvicorn.Config(
            RequestDiagnostics(name, app), host=HOST, port=port, access_log=False, log_level="error",
            proxy_headers=False, ws="none", timeout_graceful_shutdown=3,
        )
        server = uvicorn.Server(config)
        task = asyncio.create_task(server.serve(sockets=[listener]))
        while not server.started and not task.done():
            await asyncio.sleep(0.01)
        if server.started:
            threading.Thread(target=watch_parent, args=(server,), daemon=True).start()
            print(json.dumps({"port": listener.getsockname()[1]}), flush=True)
            log_event(name, "worker.ready", port=listener.getsockname()[1])
        await task
        if not server.started:
            log_event(name, "worker.startup.error", level="error")


def run_worker(name: str, create_app):
    with worker_logging(name):
        asyncio.run(serve(name, create_app))
