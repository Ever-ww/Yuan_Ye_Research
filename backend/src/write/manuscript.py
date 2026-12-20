"""Project paths, passive archive import, and manifest-backed local file access."""

import hashlib
import os
import re
import stat
import unicodedata
import zipfile
import zlib
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException


MAX_FILES = 2400
MAX_SIZE = 100 * 1024 * 1024
MAX_TEXT = 4 * 1024 * 1024
TEXT = set("""
tex bib bbl cls sty bst clo cfg def dtx ins ltx lco bbx cbx lbx dbx ist xdy fd map
tikz pgf pgfplots tsv csv dat txt md rst json yaml yml xml py r m gnuplot eps svg
""".split())
ASSETS = set("pdf png jpg jpeg webp gif bmp tif tiff ttf otf pfb afm enc tfm icc".split())
RESERVED = re.compile(r"^(?:aux|nul|con|prn|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$", re.I)

# A manifest entry is [byte count, sha256] or None for a directory. While editing
# a tree, only new or changed files become bytes. Autosave never reads every PDF.
Tree = dict[str, bytes | list | None]


def name(value: str) -> str:
    value = unicodedata.normalize("NFC", value.strip())
    if (not value or value.startswith(".") or value.endswith(".") or len(value) > 150
            or not value.isprintable() or re.search(r'[\\/:*?"<>|]', value)
            or RESERVED.fullmatch(value.split(".")[0].rstrip())):
        raise HTTPException(422, "名称无效，请检查隐藏路径、特殊字符或保留名称。")
    return value


def check_path(path: str) -> str:
    parts = path.split("/")
    if (len(path) > 230 or len(parts) > 18 or any(name(p) != p for p in parts)
            or path.startswith("-")):
        raise HTTPException(422, "请使用项目内的相对路径。")
    return path


def extension(path: str) -> str:
    return path.rsplit(".", 1)[-1].lower() if "." in path.rsplit("/", 1)[-1] else ""


def check_file(path: str):
    if extension(path) not in TEXT | ASSETS and path.rsplit("/", 1)[-1].lower() not in {"license", "readme"}:
        raise HTTPException(422, "不支持此文件类型，请仅导入论文所需的源文件和资源。")


def size(value) -> int:
    if value is None:
        return 0
    return len(value) if isinstance(value, bytes) else value[0]


def signature(value):
    if isinstance(value, bytes):
        return [len(value), hashlib.sha256(value).hexdigest()]
    return value


def normalize(tree: Tree):
    """Add implicit directories and reject cross-platform aliasing."""
    total = 0
    for path, value in list(tree.items()):
        check_path(path)
        if value is not None:
            check_file(path)
        total += size(value)
        parent = path.rpartition("/")[0]
        while parent:
            if tree.setdefault(parent, None) is not None:
                raise HTTPException(409, "路径中的文件与文件夹重名。")
            parent = parent.rpartition("/")[0]
        if len(tree) > MAX_FILES or total > MAX_SIZE:
            raise HTTPException(413, "单个项目最多 2400 个文件和目录，合计不超过 100 MiB。")
    if len({p.casefold() for p in tree}) != len(tree):
        raise HTTPException(409, "文件或文件夹仅大小写不同，请重命名。")


def entries(tree: Tree) -> list:
    return [{"path": p, "kind": "folder" if v is None else "file", "size": size(v),
             **({"hash": signature(v)[1]} if v is not None else {})}
            for p, v in sorted(tree.items(), key=lambda item: item[0].casefold())]


def infer_main(tree: Tree) -> str:
    candidates = sorted((p for p, v in tree.items() if v is not None and extension(p) == "tex"),
                        key=lambda p: (p.count("/"), p.lower()))
    if not candidates:
        raise HTTPException(422, "未找到 .tex 主文件，请检查模板压缩包。")
    document = [p for p in candidates if re.search(rb"(?m)^\s*\\documentclass\b", tree[p][:65536])]
    files = document or candidates
    return next((p for p in files if p.split("/")[-1].lower() == "main.tex"), files[0])


def archive(stream: BinaryIO) -> Tree:
    """Never extract paths from an untrusted zip directly to disk."""
    files = {}
    total = 0
    try:
        with zipfile.ZipFile(stream) as zipped:
            if len(zipped.infolist()) > MAX_FILES:
                raise HTTPException(413, "压缩包中的文件或目录过多。")
            for info in zipped.infolist():
                raw = info.orig_filename
                if raw.startswith("__MACOSX/") or raw.split("/")[-1] == ".DS_Store":
                    continue
                kind = stat.S_IFMT(info.external_attr >> 16)
                if (raw != info.filename or info.flag_bits & 1
                        or kind not in {0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG}
                        or info.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    raise HTTPException(422, "压缩包中含有链接、加密或非法文件。")
                path = check_path(raw.removesuffix("/"))
                if path in files:
                    raise HTTPException(409, "压缩包中含有重复路径。")
                if info.is_dir():
                    files[path] = None
                    continue
                check_file(path)
                total += info.file_size
                if total > MAX_SIZE:
                    raise HTTPException(413, "解压后的项目不能超过 100 MiB。")
                data = zipped.read(info)
                if len(data) != info.file_size:
                    raise HTTPException(422, "压缩包中的文件不完整。")
                files[path] = data
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError, EOFError, ValueError, zlib.error):
        raise HTTPException(422, "无法读取 ZIP，请检查压缩包是否损坏或加密。") from None
    # Common downloads wrap the entire project inside one extra folder.
    top = {p.partition("/")[0] for p in files}
    if len(top) == 1 and files.get(next(iter(top))) is None:
        files = {k.partition("/")[2]: v for k, v in files.items() if "/" in k}
    normalize(files)
    return files


def reject_link(info: os.stat_result):
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
        raise HTTPException(409, "项目内不允许链接、联接或重定向路径。")


def directory(path: Path):
    info = path.lstat()
    reject_link(info)
    if not stat.S_ISDIR(info.st_mode):
        raise HTTPException(409, "项目目录无效。")
    return path


def local(root: Path, path: str) -> Path:
    check_path(path)
    current = directory(root)
    for part in path.split("/")[:-1]:
        current = directory(current / part)
    return current / path.split("/")[-1]


def load(root: Path, path: str, entry: list) -> bytes:
    stale = HTTPException(409, "磁盘文件已在项目外被修改，请先备份并核对原件。")
    try:
        target = local(root, path)
        info = target.lstat()
        reject_link(info)
        if not stat.S_ISREG(info.st_mode) or info.st_size != size(entry):
            raise stale
        data = target.read_bytes()
    except FileNotFoundError:
        raise stale from None
    if signature(data) != entry:
        raise stale
    return data
