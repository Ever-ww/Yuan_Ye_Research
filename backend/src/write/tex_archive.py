"""Extract only the 7z payload of a digest-pinned TinyTeX Windows release."""

import os
import re
import stat
import struct
import subprocess
import tempfile
import time
import zlib
from pathlib import Path
from threading import Event

from . import tex


class InstallError(Exception):
    """A message safe to show to a user without paths or raw tool output."""


_MAGIC = b"7z\xbc\xaf\x27\x1c"
_INVALID = "TinyTeX 安装包内容无效，请重新下载。"
_UNPACK = "无法解压 TinyTeX，请确认 Windows 自带的 tar.exe 支持 7z，并检查磁盘空间。"
_VERIFY = "TinyTeX 编译检查未通过，请重新安装。"


def _check(cancelled: Event) -> None:
    if cancelled.is_set():
        raise InstallError("已取消安装。")


def _payload(archive: Path, target: Path, cancelled: Event) -> None:
    # A self-extractor stub may itself contain the 7z signature. Match the
    # start header and its end offset, then copy only the embedded archive.
    with archive.open("rb") as source:
        size = os.fstat(source.fileno()).st_size
        prefix = source.read(1024 * 1024)
        for match in re.finditer(_MAGIC, prefix):
            start = match.start()
            header = prefix[start:start + 32]
            if len(header) != 32:
                continue
            crc, offset, length = struct.unpack_from("<IQQ", header, 8)
            if crc == zlib.crc32(header[12:]) and start + 32 + offset + length == size:
                source.seek(start)
                break
        else:
            raise InstallError(_INVALID)
        with target.open("xb") as dest:
            while chunk := source.read(1024 * 1024):
                _check(cancelled)
                dest.write(chunk)


def _listing(rows, cancelled: Event) -> None:
    # bsdtar --numeric-owner -tvf uses a fixed mode/owner/size prefix. Do
    # not interpret the localized month or allow links, devices or streams.
    total = 0
    seen = set()
    for row in rows:
        _check(cancelled)
        fields = row.split(None, 8)
        if (len(fields) != 9 or fields[0][:1] not in (b"-", b"d")
                or not fields[4].isdigit() or len(fields[4]) > 10):
            raise InstallError(_INVALID)
        path = fields[8].rstrip(b"\r\n")
        if not path.startswith(b"TinyTeX/") or re.search(rb'[\\:*?"<>|\x00-\x1f]', path):
            raise InstallError(_INVALID)
        name = path.removesuffix(b"/").lower()
        if name in seen or any(not part or part.endswith((b" ", b".")) or
                               re.fullmatch(rb"(aux|prn|con|nul|com\d|lpt\d)", part.split(b".", 1)[0].rstrip())
                               for part in name.split(b"/")):
            raise InstallError(_INVALID)
        seen.add(name)
        total += int(fields[4])
        if len(seen) > 100_000 or total > 2 * 1024**3:
            raise InstallError(_INVALID)
    if b"tinytex/.tinytex" not in seen:
        raise InstallError(_INVALID)


def _run(tool: Path, args: list[str], cwd: Path, cancelled: Event, timeout: int, failure: str,
         output=subprocess.DEVNULL) -> None:
    _check(cancelled)
    system = os.environ["SystemRoot"]
    # No inherited credentials, custom TeX trees or user-level startup files.
    env = {name: str(cwd) for name in ("TEMP", "TMP", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA")}
    env.update(SystemRoot=system, WINDIR=system, PATH=os.pathsep.join((str(tool.parent), system + r"\System32")),
               command_line_encoding="UTF-8", openin_any="p", openout_any="p", shell_escape="f",
               NoDefaultCurrentDirectoryInExePath="1")
    deadline = time.monotonic() + timeout
    with subprocess.Popen([str(tool), *args], cwd=cwd, env=env, stderr=subprocess.DEVNULL,
                          stdin=subprocess.DEVNULL, stdout=output, shell=False,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as proc:
        while proc.poll() is None:
            if cancelled.wait(0.15) or time.monotonic() >= deadline:
                proc.kill()
                _check(cancelled)
                raise InstallError("TinyTeX 安装检查超时，请重试。")
        _check(cancelled)
        if proc.returncode:
            raise InstallError(failure)


def _plain(path: Path, directory: bool = False) -> bool:
    info = path.lstat()
    if getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return False
    return stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1


def unpack(archive: Path, stage: Path, cancelled: Event) -> Path:
    """The caller verifies the release digest and owns the empty private stage."""
    _check(cancelled)
    system = os.environ.get("SystemRoot", "")
    tar = Path(system) / "System32" / "tar.exe"
    if not tar.is_absolute() or not tar.is_file():
        raise InstallError(_UNPACK)
    try:
        if not _plain(archive) or not _plain(stage, True) or any(stage.iterdir()):
            raise InstallError(_INVALID)
        payload = stage / "payload.7z"
        _payload(archive, payload, cancelled)
        with tempfile.TemporaryFile(dir=stage) as rows:
            _run(tar, ["--numeric-owner", "-tvf", payload.name], stage, cancelled, 60, _UNPACK, rows)
            rows.seek(0)
            _listing(rows, cancelled)
        _run(tar, ["-k", "--no-same-owner", "--no-same-permissions", "-xf", payload.name],
             stage, cancelled, 300, _UNPACK)
        payload.unlink()
        root = stage / "TinyTeX"
        if not _plain(root, True) or not _plain(root / ".tinytex"):
            raise InstallError(_INVALID)
        return root
    except OSError:
        raise InstallError(_UNPACK) from None


def verify(root: Path, cancelled: Event) -> None:
    """Probe the staged tools directly, never falling back to the system TeX."""
    _check(cancelled)
    tools = root / "bin" / "windows"
    try:
        if not all(_plain(p, True) for p in (root, root / "bin", tools)):
            raise InstallError(_INVALID)
        with tempfile.TemporaryDirectory(dir=root.parent) as folder:
            work = Path(folder)
            (work / "check.tex").write_text(
                r"\documentclass{article}\begin{document}TinyTeX\end{document}", encoding="ascii")
            for engine in ("xelatex", "lualatex", "pdflatex"):
                tool = tools / (engine + ".exe")
                if not _plain(tool):
                    raise InstallError(_VERIFY)
                args = ["--version"]
                if engine in ("xelatex", "pdflatex"):
                    args = ["-halt-on-error", "-interaction=nonstopmode", "-no-shell-escape"]
                    if engine == "xelatex":
                        # Build the machine's font cache before recording file identities.
                        args.append("-no-pdf")
                    args.append("./check.tex")
                _run(tool, args, work, cancelled, 45, _VERIFY)
                if engine == "xelatex" and not _plain(work / "check.xdv"):
                    raise InstallError(_VERIFY)
            tex._check_pdf(work / "check.pdf")
    except (OSError, tex.BuildError):
        raise InstallError(_VERIFY) from None
