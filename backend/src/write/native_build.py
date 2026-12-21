"""Observe completed TeX output in the manuscript, never execute project code."""

import json
import os
import re
import stat
import tempfile
from pathlib import Path

from fastapi import HTTPException

from yy.diagnostics import log_event

from . import build_feedback, compiler, manuscript as ms, tex


def _stat(path):
    try:
        info = path.lstat()
        ms.reject_link(info)
        if stat.S_ISREG(info.st_mode):
            return [info.st_mtime_ns, info.st_size, info.st_ino, info.st_dev]
    except FileNotFoundError:
        pass


def _scan(root, main, sources):
    source = ms.local(root, main)
    # Also support ordinary tool invocations which write next to the main .tex.
    result = {}
    for parent in dict.fromkeys([source.parent, root]):
        for folder in (parent / ".yy-build", parent):
            try:
                ms.directory(folder)
            except FileNotFoundError:
                continue
            pdf = folder / source.with_suffix(".pdf").name
            name = pdf.relative_to(root).as_posix()
            if name in sources:  # a user-supplied asset is never a build
                continue
            stamps = [_stat(pdf), _stat(pdf.with_suffix(".log"))]
            if any(stamps):
                result[name] = stamps
    return result


def _check_opened(stream, stamp):
    info = os.fstat(stream.fileno())
    ms.reject_link(info)
    if not stat.S_ISREG(info.st_mode) or [info.st_ino, info.st_dev] != stamp[2:]:
        raise tex.BuildError("编译文件已替换。")


def _log(file, stamp):
    if not stamp:
        return ""
    with file.open("rb") as stream:
        _check_opened(stream, stamp)
        stream.seek(max(0, stamp[1] - tex.LOG_LIMIT))
        return stream.read(tex.LOG_LIMIT).decode("utf-8", errors="replace")


def _copy(path, target, limit, stamp):
    if stamp[1] > limit:
        raise tex.BuildError("编译输出超过限制。")
    with path.open("rb") as stream, target.open("wb") as out:
        _check_opened(stream, stamp)
        remaining = stamp[1]
        while remaining:
            chunk = stream.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise tex.BuildError("编译输出尚未写完。")
            out.write(chunk)
            remaining -= len(chunk)


def _report(store, uid, project, files, base, path, stamps, previous, engine):
    pdf, log_stamp = stamps
    log = _log(path.with_suffix(".log"), log_stamp)
    # A failed second run can leave an earlier complete PDF next to a fresh log.
    fresh_pdf = pdf and pdf != previous[0]
    fresh_log = log_stamp and log_stamp != previous[1]
    if not fresh_pdf and not fresh_log:
        return False
    if not fresh_log and fresh_pdf and log_stamp and log_stamp[0] < pdf[0]:
        log = ""
    fatal = bool(tex._FATAL.search(log))
    if not fresh_pdf and not fatal:
        # The PDF may have been observed just before TeX closed the log.
        if not pdf or "Output written on " not in log:
            return False
    if log and re.search(r"\bThis is (?:pdf|Xe|Lua(?:HB)?)TeX\b", log) and not (
            fatal or "Output written on " in log or "PDF statistics:" in log):
        return False
    if not fatal and (not pdf or not pdf[1]):
        return False
    error = fatal or bool(re.search(r"(?m)^(?:! |.*?:\d+: (?!.*?Warning:)|(?:LaTeX|Package \S+) Error:)", log))
    for banner, name in (("XeTeX", "xelatex"), ("LuaHBTeX", "lualatex"),
                         ("LuaTeX", "lualatex"), ("pdfTeX", "pdflatex")):
        if banner in log[:1024]:
            engine = name
            break
    main = project["main"]
    cwd = (store.root(uid) / main).parent
    result = {"ok": not error, "hasPdf": not fatal, "previewWithErrors": error and not fatal,
              "revision": project["revision"], "engine": engine or "pdflatex", "log": log,
              "issues": compiler._issues(log, main, str(cwd), files), "native": True}
    if fatal:
        if _stat(path.with_suffix(".log")) != log_stamp:
            return False
        key = compiler.save_failure(base, result)
    else:
        with tempfile.TemporaryDirectory(prefix="yy-native-tex-") as tmp:
            output = Path(tmp) / "output.pdf"
            _copy(path, output, tex.MAX_PDF, pdf)
            tex._check_pdf(output)
            syn = path.with_suffix(".synctex.gz")
            sync = _stat(syn)
            if sync and sync[1] <= 32 * 1024 * 1024 and sync[0] >= pdf[0] - 2_000_000_000:
                _copy(syn, output.with_suffix(".synctex.gz"), 32 * 1024 * 1024, sync)
            if [_stat(path), _stat(path.with_suffix(".log"))] != stamps:
                return False
            key = compiler._publish(base, output, result, main, cwd=cwd)
            (base / "failure.json").unlink(missing_ok=True)
    build_feedback.remember(store, uid, result, files, key)
    return True


def observe(store, uid, project, *, baseline=False, engine=None):
    """Called under store.lock. Only consider artifacts that changed since first observation."""
    base = compiler._cache(store, uid)
    marker = base / "native.json"
    try:
        root = store.root(uid)
        files = {f["path"] for f in store.files(uid) if f["kind"] == "file"}
        if project["main"] not in files:
            return compiler.build_key(base)
        found = _scan(root, project["main"], files)
        old = json.loads(marker.read_text("utf-8")) if marker.exists() else {}
        if baseline or not old:
            previous = found
        else:
            previous = old["files"]
        config = {"files": found, "engine": engine or old.get("engine")}
        if config == old:
            return compiler.build_key(base)
        changed = [p for p in found if previous.get(p) != found[p]]
        if changed:
            name = max(changed, key=lambda p: max(s[0] for s in found[p] if s))
            stamp = max(s[0] for s in found[name] if s)
            # Never label an old PDF as a preview of newer source.
            if not any(ms.local(root, p).lstat().st_mtime_ns > stamp for p in files):
                _, contents = store.snapshot(uid)
                if not _report(store, uid, project, contents, base, root / name, found[name],
                               previous.get(name, (None, None)), config["engine"]):
                    return compiler.build_key(base)
        base.mkdir(exist_ok=True, parents=True)
        temp = marker.with_suffix(".tmp")
        temp.write_text(json.dumps(config), encoding="utf-8")
        temp.replace(marker)
    except (HTTPException, OSError, tex.BuildError) as exc:
        # A compiler may still be creating or replacing a file. Never block
        # editing or replace a valid preview with partial or redirected bytes.
        log_event("write", "compile.observe.deferred", level="debug", error=exc)
    return compiler.build_key(base)
