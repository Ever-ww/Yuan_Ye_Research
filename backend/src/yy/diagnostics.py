"""Per-worker diagnostics. Never serialize application data or exception messages."""

import asyncio
import json
import logging
import math
import os
import re
import secrets
import stat
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path

_LEVELS = {"debug": 10, "info": 20, "warn": 30, "error": 40, "off": 100}
_FILE_BYTES = 5 * 1024 * 1024
_BUDGET = 50 * 1024 * 1024
_RETENTION = 14 * 86400
_REQUEST_ID = ContextVar("yy_request_id", default=None)
_WRITERS = {}
# All business fields are opt-in. Text values must be one of these fixed labels.
_LABELS = {
    "operation": set(("detect detect-xiaoshi xiaoshi-options create-xiaoshi xiaoyi-options create-xiaoyi "
                      "connect disconnect translate ask recover-ask "
                      "write list commands recover options create").split()),
    "provider": set("libretranslate deepl google microsoft baidu tencent youdao volcengine ollama openai claude orca".split()),
    "engine": {"pdflatex", "xelatex", "lualatex", "tectonic"},
    "tool": {"pdflatex", "xelatex", "lualatex", "tectonic", "bibtex", "biber", "synctex"},
    "mode": {"draft", "refine"},
    "reason": set((
        "timeout transport pending agent_timeout agent_failure empty_reply reply turn context steer send "
        "changed workspace chat missing permissions effort paused ambiguous live-connect live-disconnect "
        "unsupported selection upload images image_model command_unavailable command_unknown reserved unknown"
    ).split()),
}
_METRICS = set((
    "status durationMs port exitCode files pages sizeBytes timeoutSec streaming live resumed hasContext systemProxy "
    "ok hasPdf manual native stopOnError issues missingDependency retry detached accepted pending recovered "
    "draft terminal shared explicit done total found errors changed cancelled retryAfterSec raw tree blob "
    "created upgraded count editing firstRun available fallback attempts bundled"
).split())


def _check_dir(folder):
    meta = folder.lstat()
    if (not stat.S_ISDIR(meta.st_mode) or
            getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise OSError("Unsafe log directory")


def _regular(meta):
    if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or
            getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise OSError("Unsafe log file")
    return meta


def _existing(path):
    try:
        return _regular(path.lstat())
    except FileNotFoundError:
        return None


class _WorkerLog(RotatingFileHandler):
    """One writer per worker PID. Keep host logs, other services and unrelated files untouched."""

    def __init__(self, service, folder, level):
        self.service = service
        self.folder = folder
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        _check_dir(folder)
        super().__init__(folder / f"{service}-{os.getpid()}.jsonl", encoding="utf-8",
                         maxBytes=_FILE_BYTES, backupCount=3, delay=True)
        self.setLevel(level)
        self.prune()

    def _open(self):
        def opener(name, flags):
            return os.open(name, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), 0o600)
        path = Path(self.baseFilename)
        _check_dir(self.folder)
        _existing(path)
        stream = open(path, "a", encoding="utf-8", opener=opener)
        try:
            _regular(os.fstat(stream.fileno()))
        except OSError:
            stream.close()
            raise
        return stream

    def shouldRollover(self, record):
        _check_dir(self.folder)
        current = _existing(Path(self.baseFilename))
        if self.stream:
            _regular(os.fstat(self.stream.fileno()))
        if current and current.st_mtime < time.time() - _RETENTION:
            return True
        return super().shouldRollover(record)

    def prune(self):
        try:
            pattern = re.compile(rf"{self.service}-[0-9]+\.jsonl(?:\.[1-3])?")
            files = []
            for path in self.folder.iterdir():
                if not pattern.fullmatch(path.name) or path == Path(self.baseFilename):
                    continue
                try:
                    meta = _regular(path.lstat())
                except OSError:
                    continue
                files.append((meta.st_mtime, path, meta.st_size))
            cutoff, remaining = time.time() - _RETENTION, _BUDGET - _FILE_BYTES
            for modified, path, size in sorted(files, reverse=True):
                if modified >= cutoff and size <= remaining:
                    remaining -= size
                    continue
                try:
                    # Windows blocks unlink of an open log. On Unix, leave a
                    # running worker's stream alone even if it is idle.
                    if os.name == "posix" and path.suffix == ".jsonl":
                        try:
                            os.kill(int(path.stem.split("-")[-1]), 0)
                            continue
                        except ProcessLookupError:
                            pass
                        except (OSError, OverflowError, ValueError):
                            continue
                    if _existing(path):
                        path.unlink()
                except OSError:
                    pass
        except OSError:
            pass

    def doRollover(self):
        _check_dir(self.folder)
        _existing(Path(self.baseFilename))
        for number in range(1, self.backupCount + 1):
            _existing(Path(f"{self.baseFilename}.{number}"))
        super().doRollover()
        self.prune()

    def handleError(self, record):
        # No stderr fallback: the default handler prints paths, records and tracebacks.
        pass


def _error_fields(error):
    def name(value):
        return value if type(value) is str and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_.]{0,96}", value) else "unknown"

    result = {"errorType": name(type(error).__name__)}
    # Uvicorn/AnyIO may wrap the actual exception. Never use str(exc), source
    # lines, locals, filenames or traceback.format_exc() here.
    for _ in range(4):
        nested = getattr(error, "exceptions", None)
        cause = error.__cause__ or (nested[0] if type(nested) is tuple and nested else None)
        if not isinstance(cause, BaseException):
            break
        error = cause
        result["causeType"] = name(type(error).__name__)
    for key in ("errno", "winerror", "sqlite_errorcode"):
        value = getattr(error, key, None)
        if type(value) is int:
            result[key] = value
    trace, frames = error.__traceback__, []
    while trace:
        frame = trace.tb_frame
        frames.append({"module": name(frame.f_globals.get("__name__")),
                       "function": name(frame.f_code.co_name), "line": trace.tb_lineno})
        trace = trace.tb_next
    if frames:
        result["frames"] = frames[-12:]
    return result


def _write(service, event, level, error, attributes):
    try:
        writer = _WRITERS.get(service)
        if not writer or level not in _LEVELS or level == "off" or _LEVELS[level] < writer.level:
            return
        if not re.fullmatch(r"[a-z][a-z0-9_.-]{0,95}", event):
            return
        record = dict(ts=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                      level=level, service=service, event=event, pid=os.getpid())
        if request_id := _REQUEST_ID.get():
            record["requestId"] = request_id
        if error is not None:
            record.update(_error_fields(error))
        record.update(attributes)
        line = json.dumps(record, allow_nan=False, separators=(",", ":"))
        writer.handle(logging.LogRecord("yy", _LEVELS[level], "", 0, line, (), None))
    except Exception:
        # Bad configuration, a locked file or a full disk cannot affect the worker.
        pass


def log_event(service, event, *, level="info", error=None, **fields):
    """Supply a static event name and only numeric counters, flags or fixed labels."""
    if service not in _WRITERS:
        return
    safe = {}
    for key, value in fields.items():
        if key in _METRICS and (type(value) in (bool, int) or type(value) is float and math.isfinite(value)):
            safe[key] = value
        elif key in _LABELS and type(value) is str and value in _LABELS[key]:
            safe[key] = value
    _write(service, event, level, error, safe)


def _ms(start):
    return round((time.monotonic() - start) * 1000, 2)


@contextmanager
def span(service, event, **fields):
    """Measure a logical operation without changing its result or cancellation."""
    start = time.monotonic()
    log_event(service, event + ".start", level="debug", **fields)
    try:
        yield fields
    except BaseException as exc:
        fields["durationMs"] = _ms(start)
        status = getattr(exc, "status_code", None)
        if type(status) is int:
            fields["status"] = status
        if isinstance(exc, (asyncio.CancelledError, GeneratorExit)):
            log_event(service, event + ".cancelled", level="warn", **fields)
        else:
            level = "warn" if type(status) is int and 400 <= status < 500 else "error"
            log_event(service, event + ".error", level=level, error=exc, **fields)
        raise
    else:
        fields["durationMs"] = _ms(start)
        log_event(service, event + ".done", **fields)


@contextmanager
def worker_logging(service):
    """Enable disk logging only in service entry points, never on library import."""
    writer = None
    try:
        level = _LEVELS.get(os.getenv("YY_LOG_LEVEL", "").strip().lower(), _LEVELS["info"])
        if level < _LEVELS["off"] and service in ("read", "write", "skills", "note"):
            folder = os.getenv("YY_LOG_DIR")
            if not folder:
                base = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local/state")
                folder = base / "YY-Research" / "Logs"
            writer = _WorkerLog(service, Path(folder).absolute(), level)
            _WRITERS[service] = writer
    except (OSError, RuntimeError, ValueError):
        pass
    start = time.monotonic()
    log_event(service, "worker.start")
    try:
        yield
    except Exception as exc:
        log_event(service, "worker.error", level="error", error=exc)
        raise
    finally:
        log_event(service, "worker.stop", durationMs=_ms(start))
        if writer:
            _WRITERS.pop(service, None)
            try:
                writer.close()
            except OSError:
                pass


def _route(scope):
    # The matched FastAPI template contains placeholders. Never fall back to a
    # raw URL, which may include a private note path, share token or filename.
    if scope.get("path") == "/_yy/service":
        return "/_yy/service"
    # Recent FastAPI versions retain the local APIRouter template on "route"
    # and expose the template including its prefix in the effective context.
    extra = scope.get("fastapi")
    route = extra.get("effective_route_context") if isinstance(extra, dict) else None
    template = getattr(route or scope.get("route"), "path_format", None)
    if type(template) is str and re.fullmatch(r"/[a-zA-Z0-9_{}./:-]{0,180}", template):
        return template
    return "<unmatched>"


class RequestDiagnostics:
    """Pure ASGI wrapper around auth, routing, streaming and background tasks."""

    def __init__(self, service, app):
        self.service = service
        self.app = app

    async def __call__(self, scope, receive, send):
        service = self.service
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        incoming = next((v for k, v in scope.get("headers", ()) if k == b"x-yy-request-id"), b"")
        request_id = incoming.decode("ascii") if re.fullmatch(rb"[0-9a-f]{32}", incoming) else secrets.token_hex(16)
        token = _REQUEST_ID.set(request_id)
        method = scope["method"]
        if method not in ("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"):
            method = "OTHER"
        start = time.monotonic()
        fields = dict(method=method, bytesIn=0, bytesOut=0, chunks=0, complete=False)
        disconnected = False

        async def measured_receive():
            nonlocal disconnected
            try:
                message = await receive()
            except OSError:
                disconnected = True
                raise
            if message["type"] == "http.request":
                fields["bytesIn"] += len(message.get("body", b""))
            elif message["type"] == "http.disconnect" and not fields["complete"]:
                disconnected = True
            return message

        async def measured_send(message):
            nonlocal disconnected
            kind = message["type"]
            if kind == "http.response.start":
                fields["status"] = message["status"]
                fields["headersMs"] = _ms(start)
                headers = [(k, v) for k, v in message.get("headers", ()) if k.lower() != b"x-yy-request-id"]
                headers.append((b"x-yy-request-id", request_id.encode("ascii")))
                message = {**message, "headers": headers}
            try:
                await send(message)
            except OSError:
                disconnected = True
                raise
            if kind == "http.response.body":
                size = len(message.get("body", b""))
                if size:
                    if not fields["chunks"]:
                        fields["firstByteMs"] = _ms(start)
                    fields["bytesOut"] += size
                    fields["chunks"] += 1
                fields["complete"] = not message.get("more_body", False)
            elif kind == "http.response.pathsend":
                fields["complete"] = True

        error = None
        try:
            _write(service, "http.start", "debug", None, {"method": method})
            await self.app(scope, measured_receive, measured_send)
        except BaseException as exc:
            error = exc
            raise
        finally:
            try:
                fields.update(route=_route(scope), durationMs=_ms(start))
                status = fields.get("status", 0)
                if disconnected or isinstance(error, (asyncio.CancelledError, GeneratorExit)):
                    event, level = "http.disconnected", "warn"
                elif error is not None or not fields["complete"] or status >= 500:
                    event, level = "http.error", "error"
                elif status >= 400:
                    event, level = "http.done", "warn"
                elif (method == "GET" and fields["durationMs"] < 1500 and
                      fields["route"].endswith(("/_yy/service", "/status", "/health", "/activity", "/sync"))):
                    event, level = "http.done", "debug"
                else:
                    event, level = "http.done", "info"
                _write(service, event, level, error, fields)
            finally:
                _REQUEST_ID.reset(token)
