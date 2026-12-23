"""Run a local TeX toolchain on a disposable source snapshot.

These safeguards reduce exposure to accidental damage. They are not an OS
sandbox. In particular, imported templates must be reviewed before building.
"""

import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from xml.etree import ElementTree

from yy.diagnostics import log_event

ENGINES = ("pdflatex", "xelatex", "lualatex", "tectonic")
MAX_PDF = 96 * 1024 * 1024
LOG_LIMIT = 96 * 1024
TIME_LIMIT = 65


class BuildError(Exception):
    pass


class ToolError(BuildError):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def tinytex_root() -> Path | None:
    """The Write-only toolchain lives outside projects, data deletion and the portable package."""
    local = Path(os.environ.get("LOCALAPPDATA", ""))
    if os.name == "nt" and local.is_absolute() and local.drive and len(local.drive) == 2:
        return local / "YY-Research" / "Tools" / "TinyTeX"
    return None


def executable(name: str) -> Path | None:
    """Do not resolve executables relative to the project or through PATHEXT."""
    if name not in (*ENGINES, "synctex", "bibtex", "biber"):
        return None
    paths = [Path(p.strip('"')) for p in os.get_exec_path() if p]
    if os.name == "nt":
        for key in ("PROGRAMFILES", "LOCALAPPDATA"):
            if os.getenv(key):
                root = Path(os.environ[key]) / ("Programs" if key == "LOCALAPPDATA" else "")
                paths.append(root / "MiKTeX" / "miktex" / "bin" / "x64")
        paths.extend(sorted(Path("C:/texlive").glob("*/bin/windows"), reverse=True))
        for key in ("APPDATA", "LOCALAPPDATA", "PROGRAMDATA"):
            if os.getenv(key):
                paths.append(Path(os.environ[key]) / "TinyTeX" / "bin" / "windows")
        managed = tinytex_root()
        if managed:
            paths.append(managed / "bin" / "windows")
    for base in paths:
        if base.is_absolute():
            candidate = base / (name + (".exe" if os.name == "nt" else ""))
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return candidate
    return None


def _environment(tool: Path) -> dict[str, str]:
    # Never pass YY's RPC token, provider keys or user-controlled TeX paths.
    keep = {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL",
            "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "USERPROFILE", "HOME",
            "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "USERNAME", "USER"}
    env = {key: val for key, val in os.environ.items() if key.upper() in keep}
    path = [d for d in os.get_exec_path() if os.path.isabs(d)]
    env.update(PATH=os.pathsep.join([str(tool.parent), *path]),
               openin_any="p", openout_any="p", shell_escape="f",
               MIKTEX_CORE_ALLOWUNSAFEINPUTFILES="false", MIKTEX_CORE_ALLOWUNSAFEOUTPUTFILES="false",
               MIKTEX_CORE_SHELLCOMMANDMODE="Forbidden", MIKTEX_MPM_AUTOINSTALL="0",
               TECTONIC_UNTRUSTED_MODE="1", NoDefaultCurrentDirectoryInExePath="1",
               max_print_line="1024")  # Preserve file:line diagnostics on long Windows paths.
    # Leave the native command-line encoding alone for ordinary installations.
    # For TeX Live under a Chinese profile, kpathsea needs UTF-8 to find formats.
    if os.name == "nt" and not str(tool).isascii() and "miktex" not in str(tool).lower():
        env["command_line_encoding"] = "UTF-8"
    return env


def _run(tool: Path, args: list[str], cwd: Path, deadline: float) -> str:
    start = time.monotonic()
    remaining = deadline - start
    if remaining <= 0:
        log_event("write", "tex.deadline", level="warn", tool=tool.stem)
        raise BuildError("编译超时。")
    with tempfile.TemporaryFile() as output:
        try:
            completed = subprocess.run(
                [str(tool), *args], cwd=cwd, env=_environment(tool), shell=False,
                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                timeout=remaining, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except subprocess.TimeoutExpired as exc:
            log_event("write", "tex.timeout", level="warn", tool=tool.stem, error=exc,
                      durationMs=round((time.monotonic() - start) * 1000, 2))
            raise BuildError("编译超时，请检查循环引用或过大的图片。") from None
        except OSError as exc:
            log_event("write", "tex.spawn.error", level="error", tool=tool.stem, error=exc)
            raise BuildError("无法执行本机 TeX 工具，请检查安装和权限。") from None
        log_event("write", "tex.exit", level="warn" if completed.returncode else "debug",
                  tool=tool.stem, exitCode=completed.returncode,
                  durationMs=round((time.monotonic() - start) * 1000, 2))
        output.seek(max(0, output.tell() - LOG_LIMIT))
        log = output.read(LOG_LIMIT).decode("utf-8", errors="replace")
        if completed.returncode:
            raise ToolError(completed.returncode, log.strip() or f"{tool.stem} 执行失败（{completed.returncode}）。")
        return log


def _bibliography(cwd: Path, stem: str) -> tuple[str, list[str]] | None:
    bcf = cwd / (stem + ".bcf")
    aux = cwd / (stem + ".aux")
    if bcf.is_file():
        if bcf.is_symlink() or bcf.stat().st_size > 8_000_000:
            raise BuildError("参考文献控制文件异常。")
        try:
            config = ElementTree.fromstring(bcf.read_bytes())
        except ElementTree.ParseError:
            raise BuildError("无法解析 Biber 控制文件。") from None
        # Reject remote and out-of-tree sources. Do not read a local biber.conf.
        for source in config.findall(".//{*}datasource"):
            name = (source.text or "").strip()
            if (source.get("type", "file") != "file" or not re.fullmatch(r"[\w .()/+-]+", name)
                    or name.startswith("/") or ".." in Path(name).parts):
                raise BuildError("Biber 仅支持项目内的本地参考文献。")
        return "biber", ["--noconf", stem]
    if aux.is_file() and not aux.is_symlink() and aux.stat().st_size < 8_000_000:
        if b"\\bibdata{" in aux.read_bytes():
            return "bibtex", [stem]
    return None


_FATAL = re.compile(
    r"fatal error|emergency stop|no pages of output|no output PDF|TeX capacity exceeded|"
    r"""I can't find file|File [`'"][^\r\n]+?['"] not found""", re.IGNORECASE)


def _check_pdf(pdf: Path):
    if pdf.is_symlink() or not pdf.is_file() or pdf.stat().st_nlink != 1 or not 0 < pdf.stat().st_size <= MAX_PDF:
        raise BuildError("编译未生成有效 PDF，或文件超过 96 MB。")
    with pdf.open("rb") as stream:
        if stream.read(5) != b"%PDF-":
            raise BuildError("编译生成的 PDF 文件无效。")
        stream.seek(max(0, pdf.stat().st_size - 1024))
        if not stream.read().rstrip().endswith(b"%%EOF"):
            raise BuildError("编译生成的 PDF 不完整。")


def build(work: Path, files: dict[str, bytes], main: str, engine: str,
          stop_on_error: bool = False) -> tuple[Path, str, bool]:
    tool = executable(engine)
    if engine not in ENGINES or not tool:
        log_event("write", "tex.unavailable", level="warn", engine=engine)
        raise BuildError("未检测到所选编译器，请安装 TeX 发行版后重新检测。")
    if (main not in files or not main.lower().endswith(".tex")
            or not re.fullmatch(r"[\w ().+/-]+", main) or Path(main).name.startswith("-")):
        raise BuildError("请选择有效的 .tex 主文件，文件名请使用中英文、数字及常规标点。")
    # Exclude old outputs and local tool configuration from the build. Files
    # arrive via Store.snapshot, which already rejects links and unsafe names.
    supported = {".tex", ".ltx", ".cls", ".sty", ".bst", ".bib", ".bbl", ".clo", ".def",
                 ".bbx", ".cbx", ".lbx", ".dbx", ".lco", ".fd", ".tikz", ".pgf", ".pgfplots",
                 ".eps", ".jpg", ".jpeg", ".pdf", ".png", ".svg", ".txt", ".csv", ".tsv",
                 ".dat", ".ttf", ".otf", ".dtx", ".tfm", ".afm", ".enc", ".pfb"}
    pdf = (work / main).with_suffix(".pdf")
    for name, content in files.items():
        file = work / name
        if file.suffix.lower() not in supported or file == pdf:
            continue
        if not file.resolve().is_relative_to(work.resolve()) or ".." in Path(name).parts:
            raise BuildError("项目包含无效路径。")
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(content)

    cwd = pdf.parent
    src = "./" + Path(main).name
    deadline = time.monotonic() + TIME_LIMIT
    if engine == "tectonic":
        log = _run(tool, ["-X", "compile", "--untrusted", "--only-cached", "--synctex", src], cwd, deadline)
        _check_pdf(pdf)
        return pdf, log, False

    args = ["-interaction=nonstopmode", "-synctex=1"]
    if stop_on_error:
        args.append("-halt-on-error")
    if "miktex" in str(tool).lower():
        args += ["--disable-installer", "--disable-write18", "--dont-parse-first-line", "--c-style-errors"]
    else:
        args += ["-no-shell-escape", "-file-line-error"]
        if engine != "lualatex":
            args.append("-no-parse-first-line")
    if engine == "lualatex":
        args += ["--safer", "--nosocket"]
    # On Windows XeTeX can fail to spawn its PDF driver when the TeX Live
    # installation path has non-ASCII characters. Launch the sibling directly.
    driver = None
    if engine == "xelatex" and os.name == "nt" and not str(tool).isascii() and "miktex" not in str(tool).lower():
        driver = tool.with_name("xdvipdfmx.exe")
        args.append("-no-pdf")
    args.append(src)
    log = ""
    preview_with_errors = False

    def typeset():
        nonlocal log, preview_with_errors
        # Leave auxiliary files for references, but never attribute a previous
        # pass's PDF or source map to a later, failed invocation.
        pdf.unlink(missing_ok=True)
        pdf.with_suffix(".synctex.gz").unlink(missing_ok=True)
        xdv = pdf.with_suffix(".xdv")
        if driver:
            xdv.unlink(missing_ok=True)
        try:
            log += _run(tool, args, cwd, deadline)
        except ToolError as exc:
            if stop_on_error or exc.code != 1 or _FATAL.search(str(exc)):
                raise
            preview_with_errors = True
            log += str(exc) + "\n"
        if driver:
            if xdv.is_symlink() or not xdv.is_file() or xdv.stat().st_nlink != 1:
                raise BuildError("XeLaTeX 未生成有效的 XDV 文件。")
            log += _run(driver, ["-q", "-E", "-o", "./" + pdf.name, "./" + xdv.name], cwd, deadline)
        _check_pdf(pdf)

    try:
        typeset()
        bib = _bibliography(cwd, pdf.stem)
        if bib:
            program = executable(bib[0])
            if not program:
                raise BuildError(f"编译该论文还需要 {bib[0]}，请补充安装。")
            log += _run(program, bib[1], cwd, deadline)
        # One more pass resolves cross-references; a bibliography needs two.
        for _ in range(2 if bib else 1):
            typeset()
    except BuildError as exc:
        raise BuildError((log + str(exc))[-LOG_LIMIT:]) from exc
    return pdf, log[-LOG_LIMIT:], preview_with_errors


def synctex(directory: Path, *, path="", line=0, column=0, page=0, x=0.0, y=0.0) -> dict:
    """Use the system SyncTeX client. Only the first matching box is returned."""
    tool = executable("synctex")
    if not tool or not (directory / "output.synctex.gz").is_file():
        return {}
    args = (["view", "-i", f"{line}:{column}:./{path}", "-o", "output.pdf"] if path
            else ["edit", "-o", f"{page}:{x:.4f}:{y:.4f}:output.pdf"])
    try:
        log = _run(tool, args, directory, time.monotonic() + 5)
    except BuildError:
        return {}
    parts: dict[str, str] = {}
    for row in log.splitlines():
        field, _, value = row.partition(":")
        parts.setdefault(field.strip(), value.strip())
    try:
        if path:
            return {"page": int(parts["Page"]), "x": float(parts.get("h", parts["x"])),
                    "y": float(parts.get("v", parts["y"])), "width": abs(float(parts.get("W", 0))),
                    "height": abs(float(parts.get("H", 0)))}
        return {"file": parts["Input"], "line": int(parts["Line"]),
                "column": max(1, int(parts.get("Column", "1")))}
    except (KeyError, ValueError):
        return {}
