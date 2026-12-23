"""Download exactly the reviewed Windows bundle. No URLs or paths come from the browser."""

import asyncio
import hashlib
import os
import ssl
import time
from pathlib import Path
from typing import Callable
from urllib.request import getproxies, getproxies_environment
from urllib.parse import urlsplit

import httpx

from yy.diagnostics import log_event
from .tex_archive import InstallError

# Update the GitHub release tag, asset id, digest and exact length together.
VERSION = "v2026.12.04"
SIZE = 172877816
SHA256 = "4637f6112755e605ff26c2144e64b3e2642148d9d294838e493ab812c047811b"
SOURCES = (
    f"https://github.com/rstudio/tinytex-releases/releases/download/{VERSION}/TinyTeX-windows-{VERSION}.exe",
    "https://api.github.com/repos/rstudio/tinytex-releases/releases/assets/831759359",
)
HOSTS = {"github.com", "api.github.com", "release-assets.githubusercontent.com",
         "objects.githubusercontent.com", "github-releases.githubusercontent.com"}


def _proxy():
    # Windows can report the registry's single local HTTP proxy as https://
    # for HTTPS targets. The connection to GitHub is still TLS through CONNECT.
    if os.name == "nt" and not getproxies_environment().get("https"):
        proxy = getproxies().get("https", "")
        url = urlsplit(proxy)
        if url.scheme == "https" and url.hostname in {"localhost", "127.0.0.1", "::1"} and not url.username:
            return url._replace(scheme="http").geturl()
    return None


async def _transfer(client: httpx.AsyncClient, url: str, target: Path, progress: Callable[[int, int], None]):
    offset = target.stat().st_size if target.exists() else 0
    headers = {"Range": f"bytes={offset}-"} if offset else {}
    for _ in range(5):
        address = httpx.URL(url)
        if (address.scheme != "https" or address.host not in HOSTS or
                address.port not in (None, 443) or address.userinfo):
            raise InstallError("下载地址不属于受信任的 GitHub 发布服务，已停止安装。")
        async with client.stream("GET", address, headers=headers) as response:
            if response.has_redirect_location:
                url = str(address.join(response.headers["location"]))
                continue
            response.raise_for_status()
            if response.status_code == 200:
                offset = 0  # CDN ignored Range. Restart instead of appending a second copy.
            elif (response.status_code != 206 or not offset or
                  response.headers.get("content-range") != f"bytes {offset}-{SIZE - 1}/{SIZE}"):
                raise InstallError("下载范围不匹配，请重试。")
            length = response.headers.get("content-length")
            if length is not None and length != str(SIZE - offset):
                raise InstallError("TinyTeX 安装包大小不匹配，请检查网络或更新 YY。")
            received, start, previous, speed = offset, time.monotonic(), offset, 0
            with target.open("ab" if offset else "wb") as output:
                async for chunk in response.aiter_bytes(64 * 1024):
                    received += len(chunk)
                    if received > SIZE:
                        raise InstallError("安装包超出预期大小，已停止下载。")
                    output.write(chunk)
                    now = time.monotonic()
                    if now - start >= 0.5:
                        speed = int((received - previous) / (now - start))
                        start, previous = now, received
                    progress(received, speed)
            if received == SIZE:
                return
            raise httpx.ReadError("incomplete")
    raise InstallError("GitHub 下载重定向次数过多，请稍后重试。")


async def download(target: Path, progress: Callable[[int, int], None]):
    headers = {"User-Agent": "YY-Research-Write", "Accept": "application/octet-stream",
               "Accept-Encoding": "identity"}
    try:
        async with httpx.AsyncClient(verify=ssl.create_default_context(), proxy=_proxy(),
                                     timeout=httpx.Timeout(25, connect=12), headers=headers) as client:
            for attempt in range(3):
                try:
                    await _transfer(client, SOURCES[attempt % len(SOURCES)], target, progress)
                    return
                except httpx.HTTPError:
                    if attempt == 2:
                        raise
                    log_event("write", "tinytex.download.retry", attempts=attempt + 1)
                    if target.exists() and target.stat().st_size >= SIZE:
                        return
                    await asyncio.sleep(1)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, ImportError):
        raise InstallError("无法从 GitHub 下载 TinyTeX。请检查网络和系统代理后重试。") from None


def verify_digest(target: Path):
    digest = hashlib.sha256()
    with target.open("rb") as package:
        for chunk in iter(lambda: package.read(1024 * 1024), b""):
            digest.update(chunk)
    if target.stat().st_size != SIZE or digest.hexdigest() != SHA256:
        raise InstallError("TinyTeX 安装包校验失败，未安装。请重新下载。")
