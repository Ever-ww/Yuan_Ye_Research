"""One TinyTeX installation per Write worker, independent of open projects and tabs."""

import asyncio
import os
import shutil
import stat
import tempfile
import threading
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from yy.diagnostics import log_event
from . import tex, tex_archive, tex_download, tex_receipt
from .tex_archive import InstallError


class InstallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CancelRequest(InstallRequest):
    id: str = Field(pattern=r"^[a-f0-9]{32}$")


def _tools(root: Path):
    # Never install through a junction, into a project or over a partial tree.
    for directory in (root.parents[2], root.parents[1], root.parent):
        if directory != root.parents[2]:
            directory.mkdir(exist_ok=True)
        info = directory.lstat()
        if (not stat.S_ISDIR(info.st_mode) or
                getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise InstallError("TinyTeX 安装目录不可用，已保留原有文件。")
    if os.path.lexists(root):
        raise InstallError("安装目录中已有 TinyTeX 文件，未覆盖。请检查原安装或重新检测。")
    if shutil.disk_usage(root.parent).free < 2 * 1024**3:
        raise InstallError("磁盘空间不足，请至少预留 2 GB 后重试。")


def _engines():
    return [name for name in tex.ENGINES if tex.executable(name)]


class Installer:
    has_devices = False

    def __init__(self):
        self.root = tex.tinytex_root()
        self.state = "idle"
        self.id = self.error = ""
        self.downloaded = self.speed = self.recorded = 0
        self.start_lock = asyncio.Lock()
        self.task = None
        self.transfer = None
        self.cancelled = threading.Event()

    @property
    def busy(self):
        return self.task is not None and not self.task.done()

    async def release_devices(self):
        pass  # No Orca access or device pairing.

    async def close(self):
        if self.busy:
            self.cancelled.set()
            if self.transfer:
                self.transfer.cancel()
            await asyncio.shield(self.task)

    def _progress(self, downloaded, speed):
        self.downloaded, self.speed = downloaded, speed

    def _recorded(self, count: int):
        self.recorded = count

    def _prepare(self, archive: Path):
        self.state = "extracting"
        stage = archive.parent / "stage"
        stage.mkdir()
        unpacked = tex_archive.unpack(archive, stage, self.cancelled)
        self.state = "checking"
        tex_archive.verify(unpacked, self.cancelled)
        tex_receipt.write_receipt(unpacked, self.cancelled, progress=self._recorded)
        if self.cancelled.is_set():
            return
        if os.path.lexists(self.root) or _engines():
            raise InstallError("检测到其他编译环境，未覆盖。请重新检测。")
        # Same volume, and Windows rename never replaces an existing directory.
        for attempt in range(5):
            if self.cancelled.is_set():
                return False
            try:
                unpacked.rename(self.root)
                return True
            except PermissionError:
                # Antivirus may briefly hold the newly checked executables.
                if attempt == 4 or os.path.lexists(self.root):
                    raise
                if self.cancelled.wait(0.25):
                    return False

    async def _run(self):
        start = time.monotonic()
        work = None
        outcome = "error"
        log_event("write", "tinytex.install.start", total=tex_download.SIZE)
        try:
            _tools(self.root)
            work = tempfile.TemporaryDirectory(dir=self.root.parent, prefix=".yy-")
            archive = Path(work.name) / "package.download"
            if self.cancelled.is_set():
                return
            self.transfer = asyncio.create_task(tex_download.download(archive, self._progress))
            try:
                await self.transfer
            finally:
                self.transfer = None
            self.state, self.speed = "verifying", 0
            await asyncio.to_thread(tex_download.verify_digest, archive)
            if not self.cancelled.is_set():
                if await asyncio.to_thread(self._prepare, archive):
                    outcome = "ready"
        except asyncio.CancelledError:
            self.cancelled.set()
        except InstallError as exc:
            self.error = str(exc)
        except OSError:
            self.error = "无法写入 TinyTeX 安装目录，请检查磁盘空间和文件权限。"
        except Exception:
            self.error = "TinyTeX 安装未完成，请重新检测后重试。"
        finally:
            if work:
                try:
                    await asyncio.to_thread(work.cleanup)
                except OSError:
                    log_event("write", "tinytex.cleanup.error", level="warn")
            if self.cancelled.is_set() and outcome != "ready":
                outcome, self.error = "cancelled", ""
            self.state, self.speed = outcome, 0
            log_event("write", "tinytex.install." + outcome, level="warn" if outcome == "error" else "info",
                      sizeBytes=self.downloaded, durationMs=round((time.monotonic() - start) * 1000))

    def info(self):
        active = self.busy
        engines = [] if active else _engines()
        status = {
            "supported": self.root is not None, "id": self.id,
            "state": "idle" if self.state == "ready" and not engines else self.state,
            "downloaded": self.downloaded, "total": tex_download.SIZE,
            "speed": self.speed, "error": self.error, "recorded": self.recorded,
        }
        return {"engines": engines, "install": "https://miktex.org/download",
                "synctex": not active and bool(tex.executable("synctex")), "tinytex": status}

    async def start(self, body: InstallRequest):
        if not self.root:
            raise HTTPException(409, "一键安装仅支持 Windows 本机环境。")
        # Several tabs can initiate the same installation concurrently.
        async with self.start_lock:
            if not self.busy and not await asyncio.to_thread(_engines):
                self.cancelled = threading.Event()
                self.id = uuid.uuid4().hex
                self.state, self.error = "downloading", ""
                self.downloaded = self.speed = self.recorded = 0
                self.task = asyncio.create_task(self._run())
            return await asyncio.to_thread(self.info)

    async def cancel(self, body: CancelRequest):
        if body.id != self.id:
            raise HTTPException(409, "安装任务已变化，请重新检测。")
        if self.busy:
            if self.state != "downloading":
                raise HTTPException(409, "下载已完成，请等待安装结束。")
            await self.close()
        return await asyncio.to_thread(self.info)

    def routes(self, routes: APIRouter):
        routes.add_api_route("/compilers", self.info, methods=["GET"])
        routes.add_api_route("/tinytex/install", self.start, methods=["POST"])
        routes.add_api_route("/tinytex/cancel", self.cancel, methods=["POST"])
