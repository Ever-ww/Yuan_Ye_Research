"""YY's verified local Orca transport. Each plugin owns its entrypoint and payload."""

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
import json
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess
import sys
import tempfile

from fastapi import HTTPException

from .diagnostics import log_event, span
from .visible_text import VisibleText

INVALID_RESPONSE = "无法使用 Orca 聊天接口，请检查本机 Orca 版本和 Agent 登录状态。"

# pair-target only verifies the signed local launcher and loopback server.
# With an older running YY host, locate its actual Node parent, never a PATH lookup.
_VERIFY = r"""
$ErrorActionPreference = 'Stop'
$target = & $env:YY_ORCA_HELPER -Action pair-target
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$node = $env:YY_NODE
if (!$node) {
    $parent = $PID
    foreach ($step in 1..4) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$parent"
        if ($proc.Name -eq 'node.exe') { $node = $proc.ExecutablePath; break }
        $parent = $proc.ParentProcessId
    }
}
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[pscustomobject]@{ launcher = ($target | ConvertFrom-Json).launcher; node = $node } | ConvertTo-Json -Compress
"""


def _source_root() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parents[2] / "backend" / "src"
    return Path(__file__).resolve().parents[1]


def _environment() -> dict[str, str]:
    # Preserve the normal Windows account for CLI login, but no YY secrets,
    # provider overrides, custom executable search path, or startup hooks.
    allowed = {
        "APPDATA", "LOCALAPPDATA", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
        "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA", "WINDIR",
        "SYSTEMDRIVE", "SYSTEMROOT", "PROCESSOR_ARCHITECTURE", "TEMP", "TMP", "COMSPEC",
    }
    env = {k.upper(): v for k, v in os.environ.items() if k.upper() in allowed}
    env["PATH"] = str(PureWindowsPath(env["SYSTEMROOT"]) / "System32")
    return env


async def _stream_bridge(process, data: bytes, emit, turn=None):
    if turn and turn.stoppable:
        # Only this private pipe can stop the operation that it started.
        if turn.detached:
            raise asyncio.CancelledError
        turn.stop = lambda: process.stdin.write(b"stop\n")
        process.stdin.write(data + b"\n")
    else:
        process.stdin.write(data)
    await process.stdin.drain()
    if not (turn and turn.stoppable):
        process.stdin.close()
    visible = VisibleText()
    final = None
    total = 0
    try:
        async for line in process.stdout:
            if final is not None:
                raise HTTPException(502, INVALID_RESPONSE)
            frame = _object(line.decode("utf-8"))
            if frame.keys() == {"tool"} and getattr(turn, "on_tool", None):
                # The consumer handles the optional tool channel and its limits.
                turn.on_tool(frame["tool"])
                continue
            total += len(line)
            if total > 2 * 1024 * 1024:
                raise HTTPException(502, INVALID_RESPONSE)
            if "checkpoint" in frame and turn is not None:
                turn.record(frame["checkpoint"])
                continue
            if "control" in frame and getattr(turn, "on_control", None):
                turn.on_control(frame["control"], process.stdin.write)
                continue
            if "delta" not in frame:
                final = line
                continue
            if getattr(turn, "stream_enabled", None) and not turn.stream_enabled():
                continue
            if not isinstance(frame["delta"], str):
                raise HTTPException(502, INVALID_RESPONSE)
            preview = visible.feed(frame["delta"])
            if preview and emit is not None and not (turn and turn.detached):
                await emit(preview)
    except ValueError:
        raise HTTPException(502, INVALID_RESPONSE) from None
    finally:
        if turn and turn.stoppable:
            turn.stop = None
            process.stdin.close()
    await process.wait()
    # The final frame is validated separately, including any text held back by the filter.
    return final or b"", b""


async def _run(args: list[str], *, timeout: int | None, data: bytes = b"", verify: bool = False, emit=None, turn=None):
    env = _environment()
    if verify:
        env["YY_ORCA_HELPER"] = str(_source_root() / "orca" / "windows.ps1")
        if os.getenv("YY_NODE"):
            env["YY_NODE"] = os.environ["YY_NODE"]
    elif os.getenv("YY_SHARED_SKILLS_DATA"):
        # Use the host's resolved library, even in a portable or isolated workspace.
        # Never take this path from the browser or the Orca message payload.
        env["YY_SHARED_SKILLS_DATA"] = os.environ["YY_SHARED_SKILLS_DATA"]
    try:
        with tempfile.TemporaryDirectory(prefix="yy-orca-", ignore_cleanup_errors=True) as cwd:
            framed = emit is not None or turn is not None
            process = await asyncio.create_subprocess_exec(
                *args, cwd=cwd, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=1024 * 1024,
                stderr=asyncio.subprocess.DEVNULL if framed else asyncio.subprocess.PIPE,
            )
            try:
                exchange = _stream_bridge(process, data, emit, turn) if framed else process.communicate(data)
                out, err = await asyncio.wait_for(exchange, timeout)
            finally:
                if process.returncode is None:
                    try:
                        process.kill()
                    except ProcessLookupError:
                        pass
                    await process.wait()
            return process.returncode, out.decode("utf-8-sig", "replace"), err.decode("utf-8", "replace")
    except asyncio.TimeoutError:
        raise HTTPException(504, "Orca 响应超时，请先检查对应对话。未自动重发。") from None
    except OSError:
        raise HTTPException(502, "无法运行本机 Orca 或 Agent，请检查安装与访问权限。") from None


def _object(value: str) -> dict:
    try:
        result = json.loads(value)
        if isinstance(result, dict):
            return result
    except ValueError:
        pass
    raise HTTPException(502, INVALID_RESPONSE)


def _executable(value, name: str) -> bool:
    if not isinstance(value, str) or not re.match(r"^[a-zA-Z]:\\", value):
        return False
    path = PureWindowsPath(value)
    return path.name.lower() == f"{name}.exe" and ".." not in path.parts


def valid_live(live) -> bool:
    if not isinstance(live, dict) or live.get("endpoint") != "ws://127.0.0.1:6768":
        return False
    credential = live.get("credential")
    if not isinstance(credential, dict) or credential.get("kind") != "token":
        return False
    return all(isinstance(value, str) and value.strip() and value.isprintable() for value in (
        live.get("hostPublicKeyB64"), live.get("pairedDeviceId"), live.get("runtimeId"), credential.get("deviceToken")
    ))


@dataclass
class OrcaTurn:
    """Checkpoints stay on the private Node/Python pipe, separate from browser deltas."""

    save: Callable[[dict], None]
    previous: dict | None
    detached: bool = False
    stoppable: bool = False
    stop: Callable[[], None] | None = None

    def record(self, chat, *, final=False):
        if not isinstance(chat, dict):
            raise HTTPException(502, INVALID_RESPONSE)
        uid = chat.get("id")
        if (not isinstance(uid, str) or not 0 < len(uid) <= 256 or not uid.isprintable()
                or (self.previous and self.previous["id"] != uid)):
            raise HTTPException(502, INVALID_RESPONSE)
        clean = {"id": uid}
        previous_session = (self.previous or {}).get("chatSessionId")
        session = chat.get("chatSessionId", previous_session)
        if session is not None or "chatSessionId" in chat:
            if (not isinstance(session, str) or not 0 < len(session) <= 256 or not session.isprintable()
                    or any(char.isspace() for char in session)
                    or (previous_session and session != previous_session)):
                raise HTTPException(502, INVALID_RESPONSE)
            if session != uid:
                clean["chatSessionId"] = session
        if "lastTurn" in chat or final:
            digest = chat.get("lastTurn")
            if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
                raise HTTPException(502, INVALID_RESPONSE)
            clean["lastTurn"] = digest
        if not final and ("requestId" in chat or "promptHash" in chat):
            request_id, digest = chat.get("requestId"), chat.get("promptHash")
            if (not isinstance(request_id, str) or not 0 < len(request_id) <= 256 or not request_id.isprintable()
                    or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)):
                raise HTTPException(502, INVALID_RESPONSE)
            clean.update(requestId=request_id, promptHash=digest)
        self.save(clean)
        self.previous = clean


def pending_device(result: dict) -> dict[str, str] | None:
    pending = result.get("pendingDisconnect")
    if (isinstance(pending, dict) and pending.get("endpoint") == "ws://127.0.0.1:6768"
            and isinstance(pending.get("pairedDeviceId"), str)
            and re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", pending["pairedDeviceId"])):
        return {key: pending[key] for key in ("endpoint", "pairedDeviceId")}
    return None


class RuntimeUnavailable(HTTPException):
    """The signed local runtime could not be verified. No request was dispatched."""


async def invoke(script: str, op: str, fields: dict, *, timeout: int | None, emit=None,
                 turn: OrcaTurn | None = None) -> tuple[int, dict]:
    """Verify the launcher on every operation. Send the payload only through private stdin."""
    service = script.partition("/")[0]
    with span(service, "orca.verify", operation=op, timeoutSec=12) as check:
        paths = await _verified_paths(check)
    if turn is not None and turn.detached:
        raise asyncio.CancelledError
    payload = {**fields, "launcher": paths["launcher"], "op": op}
    with span(service, "orca.command", operation=op, timeoutSec=timeout, streaming=emit is not None) as metrics:
        code, output, _ = await _run(
            [paths["node"], str(_source_root() / script)], timeout=timeout,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), emit=emit, turn=turn,
        )
        metrics["exitCode"] = code
        result = _object(output)
        metrics["ok"] = not code and "error" not in result
        if not metrics["ok"]:
            log_event(service, "orca.command.rejected", level="warn", operation=op,
                      exitCode=code, reason=result.get("error", "unknown"))
        return code, result


async def _verified_paths(metrics):
    if sys.platform != "win32":
        raise RuntimeUnavailable(409, "Orca 目前仅支持 Windows 本机后台。")
    powershell = PureWindowsPath(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    code, output, _ = await _run(
        [str(powershell), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", _VERIFY],
        verify=True, timeout=12,
    )
    metrics["exitCode"] = code
    if code == 12:
        raise RuntimeUnavailable(409, "Orca 签名验证失败，请检查官方安装包。")
    paths = _object(output) if not code and output.strip() else {}
    if not _executable(paths.get("launcher"), "orca"):
        raise RuntimeUnavailable(409, "请在 Agent 中启动本机 Orca 后台，再重新检测。")
    if not _executable(paths.get("node"), "node"):
        raise RuntimeUnavailable(409, "请重新启动 YY 以加载 Orca。")
    return paths
