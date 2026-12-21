"""Read-only public GitHub access. Never follow a supplied URL, redirect or git link."""
import base64
import binascii
import json
import re
import ssl
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

import httpx
from fastapi import HTTPException

from yy.diagnostics import log_event
from yy.skill_sources import MAX_SIZE, Source, fingerprint, inherited_notice, source_path

MAX_DOC = 768 * 1024
SHA = re.compile(r"[a-f0-9]{40}")
TLS = ssl.create_default_context()


def repository(value: str) -> str:
    name = value.strip().removeprefix("https://github.com/").rstrip("/").removesuffix(".git")
    if not re.fullmatch(r"[a-zA-Z0-9-]{1,100}/[a-zA-Z0-9_.-]{1,120}", name) or name.endswith(("/.", "/..")):
        raise HTTPException(422, "请提供公开的 GitHub 作者/仓库名称。")
    return name


class Throttled(HTTPException):
    def __init__(self, headers, *, anonymous_api=True):
        self.anonymous_api = anonymous_api
        try:
            delay = int(headers.get("retry-after", 0))
            if delay <= 0 and headers.get("x-ratelimit-remaining", "0") == "0":
                delay = int(headers.get("x-ratelimit-reset", 0)) - int(time.time())
        except (TypeError, ValueError):
            delay = 0
        self.delay = min(86400, delay) if delay > 0 else 60
        super().__init__(429, f"GitHub 已限流，请在 {self.delay} 秒后重试。",
                         headers={"Retry-After": str(self.delay)})


def quota_hint(data: Path, exc: HTTPException) -> dict:
    """Only suggest a token for anonymous GitHub REST calls, never raw/ZIP requests."""
    retry = datetime.now(timezone.utc) + timedelta(seconds=getattr(exc, "delay", 60))
    return {"tokenRequired": isinstance(exc, Throttled) and exc.anonymous_api and not (data / "github.dat").is_file(),
            "retryAt": retry.isoformat()}


def _limited(res: httpx.Response) -> bool:
    if res.status_code == 429:
        return True
    if res.headers.get("x-ratelimit-remaining") == "0" or res.headers.get("retry-after"):
        return True
    # GitHub may signal secondary limits only in a 403 message. Inspect a
    # bounded prefix without ever returning the remote body to the UI.
    prefix = next(res.iter_bytes(4096), b"").lower()
    return any(term in prefix for term in (b"rate limit exceeded", b"secondary rate limit", b"abuse detection mechanism"))


class TransientError(HTTPException):
    """Only idempotent preview requests retry a transport failure."""


def get(path, token="", *, params=None, limit=2 * 1024 * 1024, raw=False, sha=False, blob=False):
    # Path components are validated separately. Credentials never go to the raw host.
    host = "raw.githubusercontent.com" if raw else "api.github.com"
    # Trees for applications often span several MiB of repetitive JSON.
    # Let HTTPX decompress while streaming, then bound the decoded bytes.
    tree = not (raw or sha or blob) and "/git/trees/" in path
    document = not (raw or sha or blob) and ("/contents/" in path or "/readme" in path)
    headers = {"User-Agent": "YY-Research-Skills", "Accept-Encoding": "gzip" if tree or document else "identity",
               "Accept": "application/vnd.github.sha" if sha else
                         "application/vnd.github.raw+json" if blob else "application/vnd.github+json"}
    if token and not raw:
        headers["Authorization"] = "Bearer " + token
    try:
        with httpx.Client(timeout=12, verify=TLS, trust_env=False, follow_redirects=False) as client:
            with client.stream("GET", f"https://{host}/{path}", headers=headers, params=params) as res:
                if res.status_code != 200:
                    log_event("skills", "github.response", level="debug" if res.status_code == 404 else "warn",
                              status=res.status_code, raw=raw, tree=tree, blob=blob)
                if res.status_code == 401:
                    raise HTTPException(401, "GitHub Token 无效或已过期，请在设置中检查。")
                if res.status_code in (403, 429):
                    if _limited(res):
                        raise Throttled(res.headers, anonymous_api=not raw and not token)
                    raise HTTPException(403, "GitHub 拒绝访问，请检查仓库的公开状态和访问权限。")
                if res.status_code == 404:
                    raise HTTPException(404, "未找到公开仓库或指定的文件。")
                if res.status_code in (500, 502, 503, 504) and not res.headers.get("retry-after"):
                    raise TransientError(502, f"GitHub 返回 HTTP {res.status_code}，请稍后重试。")
                if res.status_code != 200:
                    raise HTTPException(502, f"GitHub 返回 HTTP {res.status_code}，请稍后重试。")
                deadline = time.monotonic() + (60 if tree else 25)
                data = bytearray()
                for chunk in res.iter_bytes(65536):
                    if len(data) + len(chunk) > limit:
                        raise HTTPException(413, "GitHub 返回的数据过大，请缩小范围。")
                    if time.monotonic() > deadline:
                        raise TransientError(504, "读取 GitHub 数据超时。")
                    data.extend(chunk)
    except httpx.TimeoutException as exc:
        log_event("skills", "github.timeout", level="warn", error=exc, raw=raw, tree=tree, blob=blob)
        raise TransientError(504, "读取 GitHub 数据超时。") from None
    except (httpx.NetworkError, httpx.RemoteProtocolError) as exc:
        log_event("skills", "github.transport", level="warn", error=exc, raw=raw, tree=tree, blob=blob)
        raise TransientError(502, "无法连接 GitHub，请检查网络后重试。本地目录仍可浏览。") from None
    except httpx.HTTPError as exc:
        log_event("skills", "github.error", level="warn", error=exc, raw=raw, tree=tree, blob=blob)
        raise HTTPException(502, "无法连接 GitHub，请检查网络后重试。本地目录仍可浏览。") from None
    if raw or sha or blob:
        return bytes(data)
    try:
        result = json.loads(data)
        if isinstance(result, dict):
            return result
    except (ValueError, RecursionError):
        pass
    raise HTTPException(502, "GitHub 返回了无法识别的数据。")


def public_repo(repo: str, token: str = "") -> dict:
    name = repository(repo)
    meta = get(f"repos/{name}", token)
    if (meta.get("private") is not False or meta.get("visibility", "public") != "public"
            or str(meta.get("full_name", "")).lower() != name.lower()):
        raise HTTPException(404, "仅支持公开的 GitHub 仓库。")
    return meta


def preview_document(repo, commit, path, token):
    """A directory requests its README. A file must be an indexed SKILL.md."""
    repo = repository(repo)
    if not SHA.fullmatch(commit):
        raise HTTPException(409, "仓库版本无效，请更新目录。")
    readme = not path or path.endswith("/")
    if readme:
        source_path(path + "SKILL.md")
        endpoint = "readme" + ("/" + quote(path.rstrip("/")) if path else "")
    else:
        source_path(path)
        if path.split("/")[-1] != "SKILL.md":
            raise HTTPException(404, "此文件不在技能清单中。")
        endpoint = "contents/" + quote(path)
    # Anonymous calls can only see public content. Check visibility before
    # using a personal token with a repository named by a third-party feed.
    for attempt in range(2):
        try:
            if token:
                public_repo(repo, token)
            doc = get(f"repos/{repo}/{endpoint}", token, params={"ref": commit}, limit=2 * MAX_DOC)
            break
        except TransientError as exc:
            if attempt:
                raise
            log_event("skills", "github.preview.retry", level="warn", status=exc.status_code)
            time.sleep(0.25)

    actual, size, sha = doc.get("path"), doc.get("size"), doc.get("sha")
    if (doc.get("type") != "file" or not isinstance(actual, str)
            or (not readme and actual != path) or doc.get("target") or doc.get("submodule_git_url")
            or not isinstance(sha, str) or not SHA.fullmatch(sha) or type(size) is not int or size < 0):
        raise HTTPException(409, "文件与收录的 GitHub 版本不符，请重新同步。")
    if readme:
        folder, _, filename = actual.rpartition("/")
        allowed = (path.rstrip("/"),) if path else ("", "docs", ".github")
        if folder not in allowed or not re.fullmatch(r"readme(?:\.md|\.markdown)?", filename, re.I):
            raise HTTPException(404, "仓库未提供 Markdown 格式的 README。")
    if size > MAX_DOC:
        raise HTTPException(413, "文件过大，请到 GitHub 查看。")
    try:
        if doc.get("encoding") != "base64" or not isinstance(doc.get("content"), str):
            raise ValueError
        data = base64.b64decode("".join(doc["content"].split()), validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(502, "无法解析 GitHub 文件内容。") from None
    if len(data) != size or fingerprint(data, True) != sha:
        raise HTTPException(409, "文件与收录的 GitHub 版本不符，请重新同步。")
    try:
        if b"\x00" in data:
            raise ValueError
        return actual, sha, data.decode("utf-8-sig")
    except ValueError:
        raise HTTPException(422, "预览文件需使用 UTF-8 编码。") from None


def search(expression, page, token):
    response = get("search/repositories", token, params={
        "q": expression + " is:public", "per_page": 20, "page": page, "sort": "stars",
    })
    if not isinstance(response.get("items"), list):
        raise HTTPException(502, "GitHub 未返回仓库列表。")
    rows = []
    for item in response["items"]:
        if (not isinstance(item, dict) or item.get("private") is not False or
                item.get("visibility", "public") != "public"):
            continue
        name = item.get("full_name")
        try:
            if isinstance(name, str) and repository(name) == name:
                rows.append(item)
        except HTTPException:
            continue
    return rows, int(response.get("total_count", 0)), bool(response.get("incomplete_results"))


def snapshot(repo, branch, token):
    """Pin a public revision. Reject partial trees rather than deleting unseen skills."""
    repo = repository(repo)
    if not branch or branch in (".", "..") or len(branch) > 255:
        raise HTTPException(422, "仓库主分支无效。")
    commit = get(f"repos/{repo}/commits/{quote(branch, safe='')}", token, sha=True, limit=128)
    commit = commit.decode("ascii", "replace").strip()
    if not SHA.fullmatch(commit):
        raise HTTPException(502, "无法固定 GitHub 仓库版本。")
    return _tree(repo, commit, commit, "", token)


def skill_tree(repo, commit, path, token):
    """Follow directory objects, never symlinks, before listing the selected subtree."""
    repo = repository(repo)
    source_path(path)
    if not SHA.fullmatch(commit) or path.split("/")[-1] != "SKILL.md":
        raise HTTPException(409, "技能目录或版本无效，请刷新。")
    parts = path.split("/")[:-1]
    if not parts or len(parts) > 8:
        # A root skill owns files anywhere in the repository. Bound API calls
        # for exceptionally deep layouts by using the original tree reader.
        return snapshot(repo, commit, token)
    revision = commit
    notices = {}
    for level, name in enumerate(parts):
        listing = get(f"repos/{repo}/git/trees/{revision}", token, limit=9 * 1024 * 1024)
        if listing.get("truncated") or not isinstance(listing.get("tree"), list):
            raise HTTPException(422, "GitHub 文件清单不完整，请稍后重试。")
        for node in listing["tree"]:
            if not isinstance(node, dict) or node.get("mode") != "100644" or node.get("type") != "blob":
                continue
            leaf = node.get("path")
            if not isinstance(leaf, str) or "/" in leaf or not inherited_notice(leaf, path):
                continue
            key = "/".join([*parts[:level], leaf])
            blob, size = node.get("sha"), node.get("size")
            if key in notices or not isinstance(blob, str) or not SHA.fullmatch(blob) or type(size) is not int or size < 0:
                raise HTTPException(502, "GitHub 许可文件信息无效。")
            notices[key] = (blob, size)
        children = [node.get("sha") for node in listing["tree"] if isinstance(node, dict)
                    and node.get("mode") == "040000" and node.get("type") == "tree" and node.get("path") == name]
        if len(children) != 1 or not isinstance(children[0], str) or not SHA.fullmatch(children[0]):
            raise HTTPException(409, "未找到技能所在目录，请刷新。")
        revision = children[0]
    result = _tree(repo, commit, revision, path.removesuffix("SKILL.md"), token)
    result.tree.update(notices)
    return result


def _tree(repo, commit, revision, prefix, token):
    data = get(f"repos/{repo}/git/trees/{revision}", token, params={"recursive": "1"}, limit=9 * 1024 * 1024)
    if data.get("truncated") or not isinstance(data.get("tree"), list):
        raise HTTPException(422, "GitHub 文件清单不完整，已保留原目录。")
    if prefix and data.get("sha") != revision:
        raise HTTPException(409, "技能目录版本不符，请刷新。")
    source = Source(f"https://github.com/{repo}", commit, repo)
    # Estimate the whole repository *before* subdirectory selection. One
    # commit-pinned archive can replace hundreds of per-file REST calls.
    sizes = [row.get("size", 0) for row in data["tree"] if isinstance(row, dict)]
    if len(sizes) != len(data["tree"]) or any(type(n) is not int or n < 0 for n in sizes):
        raise HTTPException(502, "GitHub 文件清单格式错误。")
    source.archive_eligible = not prefix and len(sizes) <= 4096 and sum(sizes) <= 2 * MAX_SIZE
    for row in data["tree"]:
        if row.get("mode") not in ("100644", "100755") or row.get("type") != "blob":
            continue
        if not isinstance(row.get("path"), str) or not isinstance(row.get("sha"), str) or "size" not in row:
            raise HTTPException(502, "GitHub 返回了无效的文件信息。")
        path, size, blob = prefix + row["path"], row["size"], row["sha"]
        try:
            source_path(path)
        except HTTPException:
            continue
        if path in source.tree or not SHA.fullmatch(blob) or not isinstance(size, int) or size < 0:
            raise HTTPException(502, "GitHub 返回了无效的文件信息。")
        source.tree[path] = (blob, size)
        if row.get("mode") == "100755":
            source.executables.add(path)
    return source


def content(source, path, *, token="", via_api=False):
    repo = repository(source.repo)
    source_path(path)
    if not SHA.fullmatch(source.branch) or path not in source.tree:
        raise HTTPException(404, "文件不在当前版本中。")
    blob, size = source.tree[path]
    if size > MAX_DOC:
        raise HTTPException(413, "文件过大，请到 GitHub 查看。")
    if not SHA.fullmatch(blob):
        raise HTTPException(409, "文件版本记录无效，请重新同步。")
    if via_api:
        data = get(f"repos/{repo}/git/blobs/{blob}", token, blob=True, limit=size)
    else:
        data = get(f"{repo}/{source.branch}/{quote(path)}", raw=True, limit=size)
    if len(data) != size or fingerprint(data, True) != blob:
        raise HTTPException(409, "文件与收录的 GitHub 版本不符，请重新同步。")
    if b"\x00" not in data:
        try:
            return data.decode("utf-8-sig")
        except UnicodeDecodeError:
            pass
    return None
