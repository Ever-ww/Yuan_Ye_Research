"""Inventory this verified TinyTeX staging tree for the Windows cleanup wizard."""

import ctypes
import hashlib
import os
import stat
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from typing import Callable

from . import tex_download
from .tex_archive import InstallError

RECEIPT = ".yy-tinytex-install.dat"
_LIMIT = 32 * 1024 * 1024
_ERROR = "无法安全记录 TinyTeX 安装清单，已停止安装。"


def _protect(data: bytes) -> bytes:
    """Current-user DPAPI with CRYPTPROTECT_UI_FORBIDDEN, no optional entropy."""
    if os.name != "nt":
        raise InstallError(_ERROR)

    class Blob(ctypes.Structure):
        _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]

    buffer = ctypes.create_string_buffer(data)
    src, dst = Blob(len(data), ctypes.addressof(buffer)), Blob()
    if not ctypes.windll.crypt32.CryptProtectData(
            ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
        raise InstallError(_ERROR)
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dst.data))


def _check(cancelled: Event):
    if cancelled.is_set():
        raise InstallError("已取消安装。")


def _identity(path: Path) -> os.stat_result:
    # DirEntry.stat may return a zero file ID on Windows.
    info = path.lstat()
    if (not info.st_ino or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
        raise InstallError(_ERROR)
    return info


def _entry(item: Path, cancelled: Event) -> tuple[os.stat_result, str]:
    _check(cancelled)
    info = _identity(item)
    if stat.S_ISDIR(info.st_mode):
        return info, "-"
    digest = hashlib.sha256()
    with item.open("rb") as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise InstallError(_ERROR)
        while chunk := stream.read(1024 * 1024):
            _check(cancelled)
            digest.update(chunk)
    return info, digest.hexdigest()


def _inventory(root: Path, base: os.stat_result, cancelled: Event, progress: Callable[[int], None] | None) -> bytes:
    data = bytearray(f"YY-TinyTeX/1\t{tex_download.VERSION}\t{tex_download.SHA256}\t{base.st_ino}\n", "utf-8")
    pending = [(root, base)]
    children = iter(())
    jobs = deque()
    count = files = 0
    # Limit queued handles/work even in a directory containing thousands of files.
    # Keep traversal, progress and serialization on the calling thread.
    with ThreadPoolExecutor(max_workers=4) as pool:
        while True:
            _check(cancelled)
            while len(jobs) < 16:
                item = next(children, None)
                if item is None:
                    if not pending:
                        break
                    directory, expected = pending.pop()
                    if not os.path.samestat(_identity(directory), expected):
                        raise InstallError(_ERROR)
                    children = directory.iterdir()
                    continue
                count += 1
                name = item.relative_to(root).as_posix()
                if count > 100_000 or any(c in name for c in "\r\n\t:\\") or name.casefold() == RECEIPT:
                    raise InstallError(_ERROR)
                jobs.append((item, name, pool.submit(_entry, item, cancelled)))
            if not jobs:
                break
            item, name, future = jobs.popleft()
            info, digest = future.result()
            if stat.S_ISDIR(info.st_mode):
                pending.append((item, info))
                row = f"d\t{info.st_ino}\t-\t{name}\n"
            else:
                row = f"f\t{info.st_ino}\t{digest}\t{name}\n"
                files += 1
                if progress and files % 100 == 0:
                    progress(files)
            data.extend(row.encode("utf-8"))
            if len(data) > _LIMIT:
                raise InstallError(_ERROR)
    if progress and (files == 0 or files % 100):
        progress(files)
    _check(cancelled)
    return bytes(data)


def write_receipt(root: Path, cancelled: Event, progress: Callable[[int], None] | None = None) -> None:
    """Write inside the private stage so one rename publishes tools and receipt together."""
    _check(cancelled)
    try:
        base = _identity(root)
        encrypted = _protect(_inventory(root, base, cancelled, progress))
        _check(cancelled)
        if not encrypted or len(encrypted) > _LIMIT or not os.path.samestat(base, _identity(root)):
            raise InstallError(_ERROR)
        with (root / RECEIPT).open("xb") as output:
            output.write(encrypted)
    except (OSError, UnicodeError):
        raise InstallError(_ERROR) from None
