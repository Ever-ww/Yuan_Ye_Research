"""Observe the paper directory without following links or rewriting the agent's files."""

import os
import stat
from pathlib import Path, PurePosixPath

from fastapi import HTTPException

from . import manuscript as ms


def _stamp(info):
    return (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size)


def _read(root, path, stamp):
    target = ms.local(root, path)
    unstable = HTTPException(409, "项目文件正在写入，请稍后重新同步。")
    # A replace during the scan must not become part of the undo chain.
    info = target.lstat()
    ms.reject_link(info)
    if _stamp(info) != stamp or not stat.S_ISREG(info.st_mode):
        raise unstable
    with target.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        ms.reject_link(opened)
        if not os.path.samestat(info, opened):
            raise unstable
        data = stream.read(info.st_size + 1)
    latest = target.lstat()
    ms.reject_link(latest)
    if len(data) != info.st_size or _stamp(latest) != stamp:
        raise unstable
    return data


def scan(root: Path, manifest: ms.Tree, main: str, cache: dict):
    """Return changed file bytes and reuse unchanged signatures on ordinary polls."""
    tree, stamps, total = {}, {}, 0
    source = PurePosixPath(main)
    generated = {str(p.with_suffix(ext)).casefold() for p in (source, PurePosixPath(source.name))
                 for ext in (".pdf", ".bbl")}

    def visit(directory: Path, prefix=""):
        nonlocal total
        for child in ms.directory(directory).iterdir():
            key = prefix + child.name
            if child.name.startswith(".") or (key not in manifest and (
                    child.name.casefold() in {"__pycache__", "node_modules", "__macosx"}
                    or key.casefold() in generated)):
                continue
            info = child.lstat()
            ms.reject_link(info)
            if stat.S_ISDIR(info.st_mode):
                tree[ms.check_path(key)] = None
                if len(tree) > ms.MAX_FILES:
                    raise HTTPException(413, "项目文件和目录过多。")
                visit(child, key + "/")
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            try:
                ms.check_file(key)
            except HTTPException:
                continue  # TeX scratch files and unsupported formats are never imported.
            ms.check_path(key)
            total += info.st_size
            if total > ms.MAX_SIZE or len(tree) >= ms.MAX_FILES:
                raise HTTPException(413, "项目文件过多或超过 100 MiB，请检查生成的文件。")
            stamp = _stamp(info)
            old = manifest.get(key)
            if old and cache.get(key) == (stamp, old):
                tree[key] = old
            else:
                body = _read(root, key, stamp)
                digest = ms.signature(body)
                tree[key] = body if digest != old else old
                old = digest
            stamps[key] = (stamp, old)

    try:
        visit(root)
        ms.normalize(tree)
        if tree.get(main) is None:
            candidates = {p: ms.load(root, p, v) if isinstance(v, list) else v
                          for p, v in tree.items() if v is not None and ms.extension(p) == "tex"}
            if candidates:
                main = ms.infer_main(candidates)
        return tree, main, stamps
    except OSError:
        raise HTTPException(409, "项目文件正在写入或无法读取，请稍后重新同步。") from None
