"""Shared passive Skill source reader. Pin GitHub content to the tree's Git blob IDs."""
import hashlib
import io
import json
import re
import ssl
import stat
import time
import unicodedata
import zipfile
import zlib
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import PureWindowsPath
from threading import Event, Lock
from urllib.parse import quote, unquote, urlsplit

import httpx
from fastapi import HTTPException

from .skill_licenses import canonical_license, identify_license, is_notice_name

MAX_SIZE = 24 * 1024 * 1024
MAX_INSTRUCTIONS = 128 * 1024
MAX_FILES = 180
MAX_LICENSE_BYTES = 256 * 1024


def inherited_notice(key, prefix):
    folder, _, name = key.rpartition("/")
    return bool(is_notice_name(name) and prefix and (not folder or prefix.startswith(folder + "/")))


def license_evidence(info, read):
    """Resolve only the current skill and its nearest licensed ancestor, never a sibling or asset."""
    path = info["path"]
    parts = path.split("/")[:-1]
    levels = {}
    for file in info["files"]:
        directory, _, leaf = file.rpartition("/")
        if not is_notice_name(leaf) or not leaf.lower().startswith(("licen", "copying")):
            continue
        depth = len(parts)
        if directory:
            # v0.1.3 snapshots preserved ancestor notices under their original depth.
            match = re.fullmatch(r"YY-LICENSES/(?:root|level-([1-9]\d{0,2}))", directory)
            if not match or (depth := int(match[1] or 0)) >= len(parts):
                continue
        levels.setdefault(depth, []).append((file, "/".join(parts[:depth] + [leaf])))

    text = info["text"]
    declared = identify_license(text, "SKILL.md")
    # An explicit but unrecognized skill-specific condition must not be
    # replaced by the project's common license.
    custom = not declared and re.search(r"^(?:licen[cs]e\s*:|SPDX-License-Identifier\s*:)", text, re.I | re.M)
    if declared or custom:
        levels.setdefault(len(parts), []).append(("SKILL.md", path))
    if not levels:
        hint = canonical_license(info.get("license"))
        return dict(license=hint, licensePath="", licenseStatus="review" if hint else "unknown")

    nearest = sorted(levels[max(levels)])
    result = dict(license="", licensePath=nearest[0][1], licenseStatus="review")
    # A collection of licenses may describe alternatives or several components.
    # Bound optional network reads and never select one arbitrarily.
    if len(nearest) > 4:
        return result
    ids = set()
    for file, upstream in nearest:
        if file == "SKILL.md":
            ids.add(declared)
            continue
        if file in info.get("executables", ()):
            return result
        data = read(file)
        if not data or len(data) > MAX_LICENSE_BYTES:
            return result
        try:
            body = data.decode("utf-8-sig")
        except UnicodeError:
            return result
        ids.add(identify_license(body, upstream))
    if len(ids) == 1 and "" not in ids:
        result.update(license=ids.pop(), licenseStatus="identified")
    return result


def require(ok, message="技能文件无效或包含不安全路径。"):
    if not ok:
        raise HTTPException(422, message)


def safe_name(name):
    require(re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", name) and not name.endswith(".")
            and not PureWindowsPath(name).is_reserved(), "请在 SKILL.md 中提供有效的英文技能名。")
    return name


def safe_file(path):
    require(path and len(path) <= 300 and not re.search(r'[\\:*?"<>|\x00-\x1f]', path))
    for part in path.split("/"):
        stem = part.split(".", 1)[0].rstrip().casefold()
        require(part and part.isprintable() and not part.startswith(".") and not part.endswith((" ", "."))
                and stem not in ("conin$", "conout$") and not PureWindowsPath(stem).is_reserved())
    return path


def fingerprint(data, github):
    if github:
        return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    return hashlib.sha256(data).hexdigest()


def source_path(path):
    """Allow known repository containers. Installed file names stay strict."""
    parts = path.split("/")
    for i, part in enumerate(parts):
        if part in (".agents", ".claude", ".codex", ".github") and parts[i+1:i+2] == ["skills"]:
            parts[i] = "skills-container"
    return safe_file("/".join(parts))


def github_url(value, branch=""):
    try:
        url = urlsplit(value.strip())
    except ValueError:
        raise HTTPException(422, "请填写有效的 GitHub 仓库地址。") from None
    require(url.scheme == "https" and url.netloc == "github.com" and not url.query and not url.fragment,
            "请输入公开的 https://github.com/作者/仓库 地址。")
    parts = unquote(url.path.strip("/")).split("/")
    require(len(parts) >= 2)
    repo = parts[0] + "/" + parts[1].removesuffix(".git")
    require(re.fullmatch(r"[\w-]+/[\w.-]+", repo) and not repo.endswith(("/.", "/..")))
    prefix = ""
    if len(parts) > 2:
        require(len(parts) >= 4 and parts[2] in ("tree", "blob"), "请填写仓库、分支目录或 SKILL.md 的 GitHub 地址。")
        branch = branch or parts[3]
        prefix = "/".join(parts[4:]).removesuffix("SKILL.md").rstrip("/")
        if prefix:
            source_path(prefix)
            prefix += "/"
    branch = branch or "HEAD"
    require(re.fullmatch(r"[\w./-]{1,120}", branch) and ".." not in branch
            and all(part not in ("", ".") for part in branch.split("/")))
    return repo, branch, prefix


def github_client():
    return httpx.Client(timeout=18, follow_redirects=False, trust_env=False, verify=ssl.create_default_context(),
                        headers={"User-Agent": "YY-Research", "Accept": "application/vnd.github.raw+json"})


def check_zip_entry(item):
    mode = stat.S_IFMT(item.external_attr >> 16)
    require(mode in (0, stat.S_IFREG, stat.S_IFDIR) and not item.flag_bits & 1
            and not item.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and item.orig_filename == item.filename and (mode != stat.S_IFDIR or item.is_dir()),
            "压缩包包含链接、特殊文件或不安全的文件名。")
    require(item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
            and item.file_size <= max(1024 * 1024, 250 * item.compress_size),
            "压缩比异常，请使用普通 ZIP 格式重新打包。")


def check_layout(files):
    # A/B and a/b, a directory used as a file, or names equivalent after Unicode
    # normalization all collide on supported filesystems. Never extract over them.
    entries = {}
    for path in files:
        name = path
        while name:
            key = unicodedata.normalize("NFC", name).casefold()
            entry = (name, name == path)
            require(entries.setdefault(key, entry) == entry, "技能存在重名文件或目录。")
            name = name.rpartition("/")[0]


def download(url, limit, client=None):
    try:
        connection = nullcontext(client) if client is not None else github_client()
        with connection as session, session.stream("GET", url) as res:
            if res.status_code in (403, 429):
                raise HTTPException(429, "GitHub 暂时限制访问，请稍后再试或上传本地 ZIP。")
            res.raise_for_status()
            data = bytearray()
            deadline = time.monotonic() + 60
            for chunk in res.iter_bytes(65536):
                if time.monotonic() > deadline:
                    raise HTTPException(504, "下载技能超时，请稍后重试。")
                require(len(data) + len(chunk) <= limit, "技能文件超过大小限制。")
                data.extend(chunk)
            return bytes(data)
    except httpx.HTTPError as exc:
        raise HTTPException(502, "无法读取 GitHub，请检查网络、公开仓库地址和分支，或改用本地上传。") from exc


_ZIP_ERRORS = (zipfile.BadZipFile, RuntimeError, ValueError, NotImplementedError, zlib.error, EOFError)


class _GitHubArchive:
    """Keep the bounded ZIP in memory. Only open members from the pinned Git tree."""
    def __init__(self, data):
        try:
            self.archive = zipfile.ZipFile(io.BytesIO(data))
        except _ZIP_ERRORS as exc:
            raise HTTPException(502, "无法读取 GitHub 技能压缩包，请重试或上传本地 ZIP。") from exc
        require(len(self.archive.infolist()) <= 4097)
        self.entries = {}
        for entry in self.archive.infolist():
            # GitHub prepends one revision directory. Never extract archive paths.
            path = entry.filename.partition("/")[2]
            if path and not entry.is_dir():
                require(path not in self.entries, "技能压缩包包含重名文件。")
                self.entries[path] = entry

    def read(self, path, size):
        entry = self.entries.get(path)
        require(entry, "压缩包缺少预览中的文件，请重新读取。")
        check_zip_entry(entry)
        require(entry.file_size == size, "下载内容与预览版本不符，请重新读取。")
        try:
            return self.archive.read(entry)
        except _ZIP_ERRORS as exc:
            raise HTTPException(502, "无法读取 GitHub 技能压缩包，请重试或上传本地 ZIP。") from exc


@dataclass
class Source:
    origin: str
    branch: str = ""
    repo: str = ""
    tree: dict = field(default_factory=dict)
    raw: dict = field(default_factory=dict)
    archive_eligible: bool = False
    commit: str = ""
    executables: set[str] = field(default_factory=set)
    load_blob: Callable[[str, int], bytes] | None = field(default=None, repr=False)
    cancelled: Event = field(default_factory=Event, repr=False)
    _api_only: bool = False
    _archive: _GitHubArchive | None = field(default=None, init=False, repr=False)
    _archive_lock: Lock = field(default_factory=Lock, init=False, repr=False)
    _notice_lock: Lock = field(default_factory=Lock, init=False, repr=False)
    _unavailable: set[str] = field(default_factory=set, init=False, repr=False)

    @classmethod
    def github(cls, url, branch):
        repo, ref, prefix = github_url(url, branch.strip())
        src = cls(url, ref, repo)
        # A Git tree SHA is not a commit. Only expose an actual requested SHA.
        if re.fullmatch(r"[0-9a-f]{40}", ref):
            src.commit = ref
        api = f"https://api.github.com/repos/{repo}/git/trees/{quote(ref, safe='')}?recursive=1"
        try:
            data = json.loads(download(api, 9 * 1024 * 1024))
        except (ValueError, UnicodeError) as exc:
            raise HTTPException(502, "GitHub 未返回可用的文件清单。") from exc
        require(isinstance(data, dict) and isinstance(data.get("tree"), list) and not data.get("truncated"),
                "仓库文件清单不完整，请改用技能 ZIP。")
        # Estimate before filtering by subdirectory. The actual transfer has a
        # separate 24 MiB cap and we never extract the repository to disk.
        require(all(isinstance(row, dict) and isinstance(row.get("path"), str)
                    and type(row.get("size", 0)) is int and row.get("size", 0) >= 0
                    for row in data["tree"]), "仓库清单格式错误。")
        src.archive_eligible = (len(data["tree"]) <= 4096
                                and sum(row.get("size", 0) for row in data["tree"]) <= 2 * MAX_SIZE)
        for row in data["tree"]:
            path = row["path"]
            if (path.startswith(prefix) or inherited_notice(path, prefix)) and row.get("mode") in ("100644", "100755") and row.get("type") == "blob":
                try:
                    source_path(path)
                except HTTPException:
                    continue
                require(re.fullmatch(r"[0-9a-f]{40}", str(row.get("sha"))) and "size" in row and path not in src.tree)
                src.tree[path] = (row["sha"], row["size"])
                if row["mode"] == "100755":
                    src.executables.add(path)
        return src

    @classmethod
    def upload(cls, name, data):
        src = cls("本地上传")
        require(len(data) <= MAX_SIZE, "请上传 24 MB 以内的技能 ZIP 或 Markdown 文件。")
        if name.lower().endswith(".md"):
            src.raw["SKILL.md"] = data
        else:
            try:
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    require(len(archive.infolist()) <= 1200)
                    total = 0
                    seen = set()
                    for item in archive.infolist():
                        check_zip_entry(item)
                        if item.is_dir():
                            # Validate directory-only entries as well as actual data.
                            source_path(item.filename + "skills")
                            continue
                        if item.filename.startswith("__MACOSX/"):
                            continue
                        if item.filename.split("/")[-1] in (".gitignore", ".DS_Store", ".gitattributes"):
                            continue
                        key = item.filename
                        source_path(key)
                        total += item.file_size
                        require(total <= MAX_SIZE and key.casefold() not in seen)
                        seen.add(key.casefold())
                        src.raw[key] = archive.read(item)
                        if item.external_attr >> 16 & 0o111 or src.raw[key].startswith(b"#!"):
                            src.executables.add(key)
                    check_layout(src.raw)
            except (zipfile.BadZipFile, RuntimeError, ValueError, NotImplementedError, zlib.error, EOFError) as exc:
                raise HTTPException(422, "请上传有效的技能 ZIP 或 SKILL.md。") from exc
        src.tree = {k: (fingerprint(v, False), len(v)) for k, v in src.raw.items()}
        return src

    @classmethod
    def offline(cls, item, files):
        """Rebuild the reviewed source tree from project-relative bytes, never a network fallback."""
        path = item["path"]
        source_path(path)
        prefix = path.removesuffix("SKILL.md")
        src = cls(item["origin"], item["branch"])
        for name, data in files.items():
            key = prefix + safe_file(name)
            src.raw[key] = data
            src.tree[key] = (fingerprint(data, bool(src.branch)), len(data))
        # Optional license metadata is not part of the snapshot digest. Validate
        # the original manifest and all file hashes before deriving it afresh.
        info = src.preview(path, restored=True)
        if any(value != item.get(key) for key, value in info.items()) or len(files) != len(info["files"]):
            raise HTTPException(409, "本机技能内容与预览版本不符，未写入项目。")
        info.update(license_evidence(item, files.get))
        return info

    def choices(self):
        choices = []
        for path in sorted(self.tree):
            if path.split("/")[-1] == "SKILL.md":
                choices.append({"path": path, "name": path.split("/")[-2] if "/" in path else "SKILL.md"})
        require(choices, "未找到 SKILL.md，请选择包含技能的目录或 ZIP。")
        return choices

    def checked(self, path, data):
        sha, size = self.tree[path]
        require(len(data) == size and fingerprint(data, True) == sha,
                "下载内容与预览版本不符，请重新读取。")
        return data

    def content(self, path, client=None):
        if self.cancelled.is_set():
            raise HTTPException(409, "下载已取消。")
        if path in self.raw:
            return self.raw[path]
        sha, size = self.tree[path]
        if self._archive is not None:
            return self.checked(path, self._archive.read(path, size))
        if path.endswith("SKILL.md") and not self.commit:
            data = download(f"https://api.github.com/repos/{self.repo}/git/blobs/{sha}", size)
        else:
            # Resources need not consume individual REST requests. A branch
            # change still fails the pinned blob hash check below.
            raw = f"https://raw.githubusercontent.com/{self.repo}/{quote(self.commit or self.branch)}/{quote(path)}"
            if not self._api_only:
                try:
                    data = download(raw, size, client)
                except HTTPException as error:
                    if error.status_code not in (502, 504) or not self.load_blob:
                        raise
                    self._api_only = True
                else:
                    return self.checked(path, data)
            # If the raw host is unavailable, fall back only to the exact blob
            # from the validated public tree. Never retry a content mismatch.
            data = self.load_blob(sha, size)
        return self.checked(path, data)

    def _fetch_archive(self):
        url = f"https://codeload.github.com/{self.repo}/zip/{quote(self.commit or self.branch)}"
        return download(url, MAX_SIZE)

    def prepare_archive(self):
        """Share one commit-pinned download across a multi-package preview session."""
        if not self.repo or not self.commit or not self.archive_eligible:
            return
        with self._archive_lock:
            if self.cancelled.is_set():
                raise HTTPException(409, "下载已取消。")
            if self._archive is None and self.archive_eligible:
                try:
                    data = self._fetch_archive()
                except HTTPException as exc:
                    # An unreachable ZIP host can still use verified raw files.
                    # Do not retry a corrupt, rejected or throttled download.
                    if exc.status_code not in (502, 504) or not self.load_blob:
                        raise
                    self.archive_eligible = False
                else:
                    self._archive = _GitHubArchive(data)

    def selected(self, paths):
        """Fetch a previously validated selection, never neighboring skills."""
        if not self.repo or len(paths) == 1 or self._archive is not None or all(p in self.raw for p in paths):
            return {path: self.content(path) for path in paths}
        if self.archive_eligible:
            try:
                data = self._fetch_archive()
            except HTTPException as error:
                # A small selection can still use individual verified blobs.
                # Never retry a throttled request or a rejected archive.
                if error.status_code not in (502, 504) or not self.load_blob or len(paths) > 8:
                    raise
            else:
                archive = _GitHubArchive(data)
                return {path: self.checked(path, archive.read(path, self.tree[path][1])) for path in paths}

        # Oversized monorepos: reuse a bounded connection pool for selected files only.
        deadline = time.monotonic() + 160
        with github_client() as client:
            def fetch(path):
                if time.monotonic() > deadline:
                    raise HTTPException(504, "下载技能超时，请重试或上传本地 ZIP。")
                return path, self.content(path, client)

            pool = ThreadPoolExecutor(max_workers=4)
            try:
                return dict(pool.map(fetch, paths))
            finally:
                pool.shutdown(wait=True, cancel_futures=True)

    @cached_property
    def packages(self):
        # Trees are pinned before preview. Assign each file once to its nearest
        # SKILL.md, rather than re-sorting the whole monorepo for every skill.
        grouped = {}
        for key in sorted(self.tree):
            head = key.rpartition("/")[0]
            while True:
                marker = (head + "/" if head else "") + "SKILL.md"
                if marker in self.tree:
                    grouped.setdefault(marker, []).append(key)
                    break
                if not head:
                    break
                head = head.rpartition("/")[0]
        return grouped

    @cached_property
    def notices(self):
        folders = {}
        for key in self.tree:
            directory, _, name = key.rpartition("/")
            if is_notice_name(name) and key not in self.executables:
                folders.setdefault(directory, []).append(key)
        return folders

    def package_map(self, path, *, restored=False):
        """Map installed names to pinned source paths, including ancestor notices."""
        require(path in self.tree and path.split("/")[-1] == "SKILL.md" and self.tree[path][1] <= 384 * 1024)
        folder = path.removesuffix("SKILL.md")
        files = {safe_file(k[len(folder):]): k for k in self.packages[path]}
        if not restored:
            # A real source must not impersonate a saved ancestor's notice,
            # including on a cache hit that bypasses fetching the markdown.
            require(not any(name.startswith("YY-LICENSES/") for name in files),
                    "YY-LICENSES 是上级许可保留目录，请核对来源。")
        parent = folder.rstrip("/")
        while parent:
            parent = parent.rpartition("/")[0]
            level = f"level-{parent.count('/') + 1}" if parent else "root"
            for key in self.notices.get(parent, ()):
                if not inherited_notice(key, folder):
                    continue
                target = safe_file(f"YY-LICENSES/{level}/" + key.rsplit("/", 1)[-1])
                require(target not in files, "技能自带的声明与上级目录许可重名，请核对来源。")
                files[target] = key
        require(len(files) <= MAX_FILES and sum(self.tree[k][1] for k in files.values()) <= MAX_SIZE,
                "单项技能文件过多或过大，请上传精简后的 ZIP。")
        check_layout(files)
        return dict(sorted(files.items()))

    def selection(self, path):
        return self._version(path, self.package_map(path))

    def _version(self, path, mapped):
        prefix = path.removesuffix("SKILL.md")
        # Hash the installed layout so a locally re-opened snapshot verifies
        # identically and a changed upstream notice invalidates the preview.
        payload = [(prefix + name, self.tree[key]) for name, key in mapped.items()]
        return list(mapped), hashlib.sha256(json.dumps(payload).encode()).hexdigest()

    def package_bytes(self, path):
        mapped = self.package_map(path)
        data = self.selected(list(mapped.values()))
        return {name: data[key] for name, key in mapped.items()}

    def _notice_bytes(self, key):
        # Share ancestor reads across a batch. Failed optional lookups are not
        # retried for each sibling. Installation still requires all pinned bytes.
        if self.tree[key][1] > MAX_LICENSE_BYTES or key in self.executables:
            return None
        with self._notice_lock:
            if key in self._unavailable and self._archive is None:
                return None
            try:
                data = self.content(key)
            except HTTPException as exc:
                if exc.status_code in (409, 422):
                    raise
                self._unavailable.add(key)
                return None
            if self.repo and self._archive is None and key not in self.raw:
                with self._archive_lock:
                    if sum(map(len, self.raw.values())) + len(data) <= MAX_SIZE:
                        self.raw[key] = data
            return data

    def preview(self, path, *, cache=False, restored=False):
        mapped = self.package_map(path, restored=restored)
        files, version = self._version(path, mapped)
        data = self.content(path)
        # Reuse the pinned markdown on install. A ZIP-backed session already
        # holds those bytes and does not need a second, uncompressed cache.
        if cache and self.repo and path not in self.raw and self._archive is None:
            with self._archive_lock:
                if self._archive is None and sum(map(len, self.raw.values())) + len(data) <= MAX_SIZE:
                    self.raw[path] = data
        try:
            text = data.decode("utf-8-sig")
        except UnicodeError as exc:
            raise HTTPException(422, "SKILL.md 需使用 UTF-8 编码。") from exc
        match = re.search(r"^name:\s*['\"]?([a-zA-Z0-9_.-]+)", text, re.M)
        name = safe_name((match[1] if match else path.removesuffix("SKILL.md").rstrip("/").split("/")[-1]).lower())
        require("\0" not in text, "SKILL.md 需是文本文件。")
        info = dict(name=name, path=path, version=version, text=text, files=files, origin=self.origin, branch=self.branch)
        executables = [file for file in files if path.removesuffix("SKILL.md") + file in self.executables]
        if executables:
            info["executables"] = executables
        if not restored:
            info.update(license_evidence(info, lambda name: self._notice_bytes(mapped[name])))
            if self.commit:
                info["commit"] = self.commit
        return info
