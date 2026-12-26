"""Local DOI detection and a separate, explicit Crossref lookup for Read."""

import json
import re
import threading
import time
from contextlib import suppress
from http.client import HTTPException
from pathlib import Path
from urllib.error import URLError
from urllib.parse import quote, unquote
from urllib.request import Request, build_opener

from pypdf import PdfReader

from .http_publication import RawStatus


class PublicationError(Exception):
    """Displayable message without upstream content, file paths or request URLs."""


_DOI = re.compile(r"10\.[0-9]{4,9}/[-._;()/:A-Za-z0-9]+")
_RESOLVER = re.compile(r"^https?://(?:dx\.)?doi\.org/", re.I)
_PREPRINT = re.compile(
    r"10\.(?:48550/arxiv\.|1101/(?:\d{4}\.\d{2}\.\d{2}\.|\d{6}$)|2139/ssrn\.|21203/rs\.|20944/preprints)", re.I,
)
_DOI_IN_TEXT = re.compile(
    r"(?:(?<![\w/])(?:doi\b|digital object identifier)\s*[:：]?\s*|"
    r"(?<![\w/])https?://(?:dx\.)?doi\.org/\s*|^[ \t]*)"
    r"(10\.[0-9]{4,9}/[-._;()/:a-z0-9]+)(?=$|[\s,，。>\]}])", re.I | re.M | re.ASCII,
)


def normalize_doi(value: str) -> str:
    """Accept a DOI or a DOI resolver link, never a user-supplied network target."""
    if not isinstance(value, str) or len(value) > 1024:
        return ""
    raw = re.sub(r"^doi\s*[:：]\s*", "", value.strip(), flags=re.I)
    if _RESOLVER.match(raw):
        raw = unquote(_RESOLVER.sub("", raw))
    raw = raw.rstrip(".;，。,")
    while raw.endswith(")") and raw.count(")") > raw.count("("):
        raw = raw[:-1]
    if len(raw) > 256 or not _DOI.fullmatch(raw):
        return ""
    suffix = raw.split("/", 1)[1]
    if not re.search(r"[A-Za-z0-9]", suffix) or any(part in ("", ".", "..") for part in suffix.split("/")):
        return ""
    return raw


def _metadata_dois(reader: PdfReader):
    # A broken Info dictionary should not prevent trying the XMP or first page.
    with suppress(Exception):
        for key, value in (reader.metadata or {}).items():
            if key.lower() in ("/doi", "/identifier", "/subject", "/prism:doi"):
                yield normalize_doi(value)
    with suppress(Exception):
        xmp = reader.xmp_metadata
        if xmp is not None:
            yield normalize_doi(xmp.dc_identifier)
            for key, value in xmp.custom_properties.items():
                if key.lower() == "doi":
                    yield normalize_doi(value)
            for version in ("2.0", "2.1", "3.0"):
                for node in xmp.get_element("", f"http://prismstandard.org/namespaces/basic/{version}/", "doi"):
                    yield normalize_doi(node.nodeValue or getattr(node.firstChild, "nodeValue", None))


def extract_doi(path: Path) -> str:
    """Conservatively suggest one identifier. Never scan the reference list."""
    try:
        with path.open("rb") as stream:
            reader = PdfReader(stream, strict=False)
            candidates = {doi.lower(): doi for doi in _metadata_dois(reader) if doi}
            if not candidates:
                text = reader.pages[0].extract_text()[:12000]
                if re.search(r"arxiv:\s*\d|(?:bio|med)rxiv preprint|preprint submitted to", text, re.I):
                    return ""
                header = re.split(
                    r"(?im)^[ \t]*(?:\d+\.?\s+)?(?:references\b|bibliography\b|参考文献)", text, maxsplit=1,
                )[0]
                for match in _DOI_IN_TEXT.finditer(header):
                    doi = normalize_doi(match[1])
                    if doi:
                        candidates[doi.lower()] = doi
            if len(candidates) == 1:
                doi = next(iter(candidates.values()))
                if not _PREPRINT.match(doi):
                    return doi
    except Exception:
        # Optional enrichment must not make a damaged or encrypted PDF unreadable.
        return ""
    return ""


_CROSSREF_LIMIT = 2 * 1024 * 1024
_pool = threading.Lock()
_next_request = 0.0


def _fetch(doi: str) -> dict:
    # Crossref public pool for single DOI lookups permits 5/s, one at a time.
    global _next_request
    if not _pool.acquire(timeout=5):
        raise PublicationError("Crossref 查询繁忙，请稍后重试。")
    try:
        delay = _next_request - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        started = time.monotonic()
        _next_request = started + 0.21
        url = "https://api.crossref.org/works/" + quote(doi, safe="/")
        headers = {"User-Agent": "YY-Research/Read", "Accept": "application/json", "Accept-Encoding": "identity"}
        # Avoid HTTP clients that log URLs at INFO. The DOI is part of this path.
        with build_opener(RawStatus).open(Request(url, headers=headers), timeout=5) as response:
            if response.status == 404:
                raise PublicationError("Crossref 未找到该 DOI，请确认 DOI 或手动填写刊名或会议名。")
            if response.status == 429:
                raise PublicationError("Crossref 查询过于频繁，请稍后重试。")
            if response.status != 200:
                raise PublicationError("Crossref 查询失败，请稍后重试或手动填写刊名或会议名。")
            data = bytearray()
            while chunk := response.read1(65536):
                if time.monotonic() - started > 10:
                    raise PublicationError("Crossref 查询超时，请稍后重试。")
                if len(data) + len(chunk) > _CROSSREF_LIMIT:
                    raise PublicationError("Crossref 返回内容过大，请手动填写刊名或会议名。")
                data.extend(chunk)
            return json.loads(data)
    except (TimeoutError, URLError) as exc:
        if isinstance(getattr(exc, "reason", exc), TimeoutError):
            raise PublicationError("Crossref 查询超时，请稍后重试。") from None
        raise PublicationError("无法连接 Crossref，请检查网络和系统代理。") from None
    except (HTTPException, OSError, ValueError, RecursionError):
        raise PublicationError("无法读取 Crossref 数据，请稍后重试或手动填写刊名或会议名。") from None
    finally:
        _pool.release()


def resolve_publication(doi: str) -> str:
    """Only the DOI is sent, and only a published work with that exact DOI can match."""
    doi = normalize_doi(doi)
    if not doi:
        raise PublicationError("请填写有效的 DOI。")
    if _PREPRINT.match(doi):
        raise PublicationError("该 DOI 指向预印本，请填写正式发表的 DOI 或刊名。")
    result = _fetch(doi)
    work = result.get("message") if isinstance(result, dict) and result.get("status") == "ok" else None
    if not isinstance(work, dict) or normalize_doi(work.get("DOI")).lower() != doi.lower():
        raise PublicationError("无法核实 Crossref 返回的 DOI，请手动填写刊名或会议名。")
    if work.get("type") not in ("journal-article", "proceedings-article"):
        raise PublicationError("该 DOI 未确认为正式期刊或会议论文，请核对发表信息。")
    names = []
    if work["type"] == "proceedings-article" and isinstance(work.get("event"), dict):
        names.append(work["event"].get("name"))
    if isinstance(work.get("container-title"), list):
        names.extend(work["container-title"])
    for name in names:
        if isinstance(name, str):
            title = " ".join(name.split())
            if title and len(title) <= 256 and title.isprintable() and not re.search(r"[<>]", title):
                return title
    raise PublicationError("Crossref 没有可用的刊名或会议名，请手动填写。")
