"""Compilation and source mapping for the independent Write service."""

import json
import math
import re
import shutil
import tempfile
import threading
import unicodedata
import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from yy.diagnostics import span

from . import build_feedback, tex, tex_sync, walkthrough


class SampleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    engine: str = Field(max_length=16)


class BuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: str = Field(min_length=1, max_length=128)
    engine: str = Field(min_length=1, max_length=16)
    stopOnError: bool = False
    manual: bool = True


class SyncRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    revision: str = Field(min_length=1, max_length=128)
    path: str = Field(default="", max_length=512)
    line: int = Field(default=1, gt=0, le=20_000_000)
    column: int = Field(default=1, gt=0, le=20_000_000)
    text: str = Field(default="", max_length=50000)
    page: int = Field(default=1, ge=1, le=1_000_000)
    x: float = Field(default=0, ge=0, le=1_000_000)
    y: float = Field(default=0, ge=0, le=1_000_000)


def _source(name: str, cwd: str, main: str, sources: dict[str, bytes]) -> str | None:
    # SyncTeX may return an absolute name, including a path to the TeX distribution.
    # Never open it. Only accept a known key of the original project snapshot.
    path = name.strip().strip('"').replace("\\", "/")
    base = cwd.replace("\\", "/").rstrip("/") + "/"
    if path.casefold().startswith(base.casefold()):
        path = path[len(base):]
    path = (Path(main).parent / path).as_posix()
    return path if path in sources else None


_MISSING_DEPENDENCY = re.compile(
    r"""^(?:!\s*|error: )?LaTeX Error: File [`'"]([^`'"]{1,512}\.(?:cls|sty|bst|clo|def|fd|bbx|cbx|lbx|dbx))['"] not found\.""",
    re.IGNORECASE,
)
_MISSING_BIB_STYLE = re.compile(r"^I couldn't open style file (.{1,512}\.bst)\s*$", re.IGNORECASE)
# Only suggest the project setup command for files it actually provides.
_IEEE_PACKAGES = {
    "ieeetran.cls": "ieeetran", "ieeetran.bst": "ieeetran",
    "algorithmic.sty": "algorithms", "algorithm.sty": "algorithms",
    "subfig.sty": "subfig", "stfloats.sty": "sttools", "cite.sty": "cite",
    "orcidlink.sty": "orcidlink", "subcaption.sty": "caption", "changes.sty": "changes",
    "truncate.sty": "truncate", "grfext.sty": "grfext",
}


def _dependency_hint(name: str) -> str:
    package = _IEEE_PACKAGES.get(name.casefold())
    if package:
        return ("使用项目缓存的 TinyTeX 时，请在 YY 根目录运行 npm.cmd run setup:write:ieee。"
                f"也可在当前 TeX 环境安装 {package} 宏包，或将模板配套的 {name} 放到主文件所在目录。")
    return "请核对模板文件是否齐全、路径及大小写是否正确。若该文件由宏包提供，请在当前 TeX 环境安装对应宏包。"


def _issues(log: str, main: str, cwd: str, files: dict[str, bytes]) -> list[dict]:
    errors, warnings = {}, {}

    def add(path, line, message, *, warning=False):
        target = warnings if warning else errors
        key = (path, line, message)
        if len(target) < 80:
            target[key] = {"path": path, "line": line, "message": message[:500]}

    for row in log.splitlines():
        if re.match(r"^This is (?:MiKTeX[- ])?(?:pdf|Xe|Lua(?:HB)?)TeX\b", row, re.IGNORECASE):
            # Citations and labels often resolve after BibTeX and a second pass.
            # Retain errors across passes, but only show outstanding warnings.
            warnings.clear()
            continue
        match = re.match(r"^(?:error: |warning: )?(.{1,512}?):(\d{1,8}):\s*(.+)", row)
        message = match[3] if match else row
        missing = _MISSING_DEPENDENCY.match(message) or _MISSING_BIB_STYLE.match(message)
        if missing:
            # TeX may only print a file and line for the subsequent emergency
            # stop, often one line after the actual import. Do not jump there.
            source = _source(match[1], cwd, main, files) if match else None
            name = missing[1]
            return [{"path": source or "", "line": int(match[2]) if source else 0,
                     "message": f"编译器找不到 {name}", "dependencyHint": _dependency_hint(name)}]
        if (("changes.sty" in row or "Package changes Error" in row)
                and re.search(r"Command \\?comment (?:is )?already defined", message)):
            add("", 0, r"changes.sty 的 \comment 与已有命令冲突。可尝试在加载 changes 时添加 commandnameprefix=ifneeded 选项。")
            continue
        if match:
            source = _source(match[1], cwd, main, files)
            line = max(1, int(match[2]))
            if match[1].endswith(".bbl"):
                # Generated bibliography files may exist only inside the build
                # snapshot. Do not offer an editor link for an absent file.
                where = "" if source else f"{Path(match[1]).name} 第 {line} 行，"
                add(source or "", line if source else 0, f"{where}参考文献出错，请检查对应文献条目。{message}")
            elif source:
                add(source, line, message, warning="Warning:" in message or row.startswith("warning: "))
        elif re.match(r"l\.\d{1,8}\s", row) and not errors:
            add(main, int(row.split()[0][2:]), row)
        elif row.startswith(("LaTeX Warning:", "Package ")) and " on input line " in row:
            line = re.search(r" on input line (\d{1,8})", row)
            if line:
                add(main, int(line[1]), row, warning=True)
    return [*errors.values(), *warnings.values()][:80]


def _unique(text: str, files: dict[str, bytes]) -> dict:
    """Only claim an exact source match if the fragment occurs once."""
    key = re.sub(r"[\s~]+", " ", unicodedata.normalize("NFKC", text)).strip()
    if not key:
        return {}
    match = {}
    for path, raw in files.items():
        if not path.lower().endswith((".tex", ".ltx")):
            continue
        source = unicodedata.normalize("NFKC", raw.decode("utf-8", "replace"))
        flat = re.sub(r"[\s~]+", " ", source)
        i = flat.find(key)
        if i < 0:
            continue
        if match or flat.find(key, i + 1) != -1:
            return {}
        start, end = i, i + len(key)
        for gap in re.finditer(r"[\s~]+", source):
            if gap.start() >= end:
                break
            extra = gap.end() - gap.start() - 1
            if gap.start() < start:
                start += extra
            end += extra
        match = {"path": path, "line": 1 + source.count("\n", 0, start),
                 "column": start - source.rfind("\n", 0, start),
                 "endLine": 1 + source.count("\n", 0, end), "exact": True}
    return match


def _sync(body: SyncRequest, meta: dict, files: dict[str, bytes], folder: Path) -> dict:
    main = meta["main"]

    def resolve(value: str) -> str | None:
        path = _source(value, meta["cwd"], main, files)
        return path if path and path.lower().endswith((".tex", ".ltx")) else None

    if body.path:
        if body.path not in files or not body.path.lower().endswith((".tex", ".ltx")):
            raise HTTPException(422, "请先选择项目内的 LaTeX 源码。")
        rel = Path(body.path).relative_to(Path(main).parent) if Path(body.path).is_relative_to(Path(main).parent) else None
        if rel:
            hit = tex.synctex(folder, path=rel.as_posix(), line=body.line, column=body.column)
            if hit and all(math.isfinite(v) for v in hit.values()) and hit["page"] > 0:
                return hit
        fallback = tex_sync.lookup(folder, body, resolve)
        if fallback:
            return fallback
        # Tectonic may be installed without the separate synctex executable.
        lines = files[body.path].decode("utf-8", "replace").splitlines()
        if body.line <= len(lines):
            text = re.sub(r"\\[a-zA-Z]+\*?|[{}~]", " ", lines[body.line - 1])
            return {"text": text.strip()}
        return {}
    exact = _unique(body.text, files)
    if exact:
        return exact
    hit = tex.synctex(folder, page=body.page, x=body.x, y=body.y)
    if hit and hit["line"] > 0:
        name = resolve(hit["file"])
        if name:
            return {"path": name, "line": hit["line"], "column": hit["column"], "exact": False}
    return tex_sync.lookup(folder, body, resolve)


def _cache(store, uid: str) -> Path:
    store.root(uid)  # validates the ID and project state
    base = store.data / "private" / uid / "build"
    if base.resolve() != store.data.resolve() / "private" / uid / "build":
        raise HTTPException(409, "编译缓存路径异常。")
    return base


def _artifact(base: Path, key: str) -> Path | None:
    if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{32}", key):
        return None
    folder = base / key
    pdf = folder / "output.pdf"
    if pdf.is_file() and pdf.resolve() == base.resolve() / key / "output.pdf":
        return folder
    return None


def _existing(base: Path) -> tuple[dict, Path]:
    try:
        meta = json.loads((base / "current.json").read_text("utf-8"))
        folder = _artifact(base, meta["key"])
        if folder:
            return meta, folder
    except (ValueError, KeyError, TypeError, OSError):
        pass
    return {}, base


def _last_good(base: Path, meta: dict) -> Path | None:
    if not meta:
        return None
    # Older caches only stored fully successful builds.
    return _artifact(base, meta["key"] if meta["status"]["ok"] else meta.get("lastGood", ""))


def _publish(base: Path, pdf: Path, status: dict, main: str, *, cwd=None) -> str:
    # Publish only after the build, revision check and artifact copies all
    # succeeded. No generated files enter the user's source or history chain.
    old, previous = _existing(base)
    good = _last_good(base, old)
    key = uuid.uuid4().hex
    status["buildKey"] = key
    target = base / key
    target.mkdir(parents=True)
    try:
        shutil.copyfile(pdf, target / "output.pdf")
        syn = pdf.with_suffix(".synctex.gz")
        if syn.is_file() and not syn.is_symlink() and syn.stat().st_size <= 32 * 1024 * 1024:
            shutil.copyfile(syn, target / "output.synctex.gz")
        status["hasLastGood"] = status["ok"] or good is not None
        info = {"key": key, "main": main, "cwd": str(cwd or pdf.parent), "status": status}
        if good and not status["ok"]:
            info["lastGood"] = good.name
            info["lastGoodRevision"] = old.get("lastGoodRevision", old["status"]["revision"])
        pointer = base / "latest.tmp"
        pointer.write_text(json.dumps(info, ensure_ascii=False), encoding="utf-8")
        pointer.replace(base / "current.json")
    except OSError:
        shutil.rmtree(target, ignore_errors=True)
        raise
    if old and previous != good:
        shutil.rmtree(previous, ignore_errors=True)
    if good and status["ok"]:
        shutil.rmtree(good, ignore_errors=True)
    return key


def build_key(base: Path) -> str:
    # Failed builds have their own report but must never replace a valid PDF.
    failed = base / "failure.json"
    if failed.is_file():
        return json.loads(failed.read_text("utf-8"))["buildKey"]
    return _existing(base)[0].get("key", "")


def save_failure(base: Path, status: dict) -> str:
    meta, _ = _existing(base)
    key = uuid.uuid4().hex
    status.update(hasPdf=bool(meta), hasLastGood=_last_good(base, meta) is not None, buildKey=key)
    if meta:
        status["pdfRevision"] = meta["status"]["revision"]
    base.mkdir(parents=True, exist_ok=True)
    temp = base / "failure.tmp"
    temp.write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    temp.replace(base / "failure.json")
    return key


def router(store) -> APIRouter:
    routes = APIRouter()
    running: set[str] = set()

    @routes.get("/compilers")
    def compilers():
        return {"engines": [name for name in tex.ENGINES if tex.executable(name)],
                "install": "https://miktex.org/download", "synctex": bool(tex.executable("synctex"))}

    @routes.get("/sample")
    def sample_sources():
        return {"main": walkthrough.MAIN, "files": walkthrough.SOURCES}

    @routes.get("/sample.zip")
    def sample_archive():
        return Response(walkthrough.archive(), media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="Sparse-Attention.zip"'})

    @routes.post("/sample/compile")
    def sample_compile(body: SampleRequest):
        # Only an explicit click can run the fixed example. Accept no source,
        # project id, filename or command options from the browser.
        if body.engine not in tex.ENGINES:
            raise HTTPException(422, "请选择支持的编译器。")
        with store.lock:
            if "sample" in running or len(running) >= 2:
                raise HTTPException(409, "已有编译正在进行，请稍候。")
            running.add("sample")
        try:
            files = {name: source.encode() for name, source in walkthrough.SOURCES.items()}
            with tempfile.TemporaryDirectory(prefix="yy-write-sample-") as tmp:
                try:
                    pdf, _, _ = tex.build(Path(tmp), files, walkthrough.MAIN, body.engine, stop_on_error=True)
                except tex.BuildError as exc:
                    issues = _issues(str(exc), walkthrough.MAIN, tmp, files)
                    reason = issues[0]["message"] if issues else "请检查所选编译器和基础宏包，或切换编译器。"
                    raise HTTPException(422, f"示例编译失败。{reason}") from None
                return Response(pdf.read_bytes(), media_type="application/pdf",
                                headers={"Content-Disposition": 'inline; filename="Sparse-Attention.pdf"'})
        finally:
            with store.lock:
                running.discard("sample")

    @routes.get("/projects/{uid}/build")
    def state(uid: str):
        with store.lock:
            base = _cache(store, uid)
            if (base / "failure.json").exists():
                status = json.loads((base / "failure.json").read_text("utf-8"))
                build_feedback.attach(store, uid, {"key": status["buildKey"]}, status)
                return status
            meta, _ = _existing(base)
            status = meta.get("status", {"ok": False, "hasPdf": False, "revision": "",
                                         "engine": "", "log": "", "issues": []})
            status.setdefault("previewWithErrors", False)
            status["hasLastGood"] = _last_good(base, meta) is not None
            build_feedback.attach(store, uid, meta, status)
            return status

    @routes.get("/projects/{uid}/pdf")
    def pdf(uid: str, revision: str = "", lastGood: bool = False):
        with store.lock:
            base = _cache(store, uid)
            meta, directory = _existing(base)
            if not meta:
                raise HTTPException(404, "尚未编译 PDF。")
            expected = meta["status"]["revision"]
            if lastGood:
                directory = _last_good(base, meta)
                if not directory:
                    raise HTTPException(404, "还没有无报错的 PDF。")
                expected = meta.get("lastGoodRevision", expected)
            if revision and revision != expected:
                raise HTTPException(409, "项目已重新编译，请刷新 PDF。")
            return Response((directory / "output.pdf").read_bytes(), media_type="application/pdf",
                            headers={"Content-Disposition": 'inline; filename="paper.pdf"'})

    @routes.post("/projects/{uid}/compile")
    def compile_project(uid: str, body: BuildRequest):
        if body.engine not in tex.ENGINES:
            raise HTTPException(422, "请选择支持的编译器。")
        with store.lock:
            if uid in running or len(running) >= 2:
                raise HTTPException(409, "已有编译正在进行，请稍候。")
            store.sync(uid)
            if store.task_active(uid):
                raise HTTPException(409, "小编正在操作项目，请等任务结束后再手动编译。")
            project, files = store.snapshot(uid)
            if project["revision"] != body.revision:
                raise HTTPException(409, "项目已更新，请保存最新版本后再编译。")
            if project["main"] not in files:
                raise HTTPException(409, "项目缺少主文件，请创建或指定 .tex 主文件。")
            if body.manual:
                store.checkpoint_compile(uid, body.revision)
            running.add(uid)
        try:
            main = project["main"]
            with span("write", "compile", engine=body.engine, manual=body.manual, files=len(files),
                      stopOnError=body.stopOnError) as metrics, tempfile.TemporaryDirectory(prefix="yy-tex-") as tmp:
                work = Path(tmp)
                try:
                    result, log, preview = tex.build(work, files, main, body.engine, body.stopOnError)
                except tex.BuildError as exc:
                    result, log, preview = None, str(exc), False
                metrics.update(ok=result is not None and not preview, hasPdf=result is not None)
                status = {"ok": result is not None and not preview, "previewWithErrors": preview,
                          "revision": body.revision, "engine": body.engine,
                          "hasPdf": result is not None, "log": log,
                          "issues": _issues(log, main, str((work / main).parent), files)}
                with store.lock:
                    base = _cache(store, uid)
                    if store.sync(uid)["revision"] != body.revision or store.task_active(uid):
                        raise HTTPException(409, "编译期间项目已更新，已保留上次成功的 PDF。")
                    artifact = None
                    if result:
                        artifact = _publish(base, result, status, main)
                        (base / "failure.json").unlink(missing_ok=True)
                    else:
                        artifact = save_failure(base, status)
                    build_feedback.remember(store, uid, status, files, artifact)
                return status
        finally:
            with store.lock:
                running.discard(uid)

    @routes.post("/projects/{uid}/synctex")
    def sync(uid: str, body: SyncRequest):
        with store.lock:
            meta, directory = _existing(_cache(store, uid))
            project, files = store.snapshot(uid)
            if (not meta or body.revision != meta["status"]["revision"]
                    or body.revision != project["revision"]):
                raise HTTPException(409, "源码和 PDF 版本不同，请先重新编译。")
        return _sync(body, meta, files, directory)

    return routes
