"""Read's client for easyScholar's publication rank API. No persistent state or URL logging."""

import hashlib
import json
import math
import re
import threading
import time
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from urllib.error import URLError
from urllib.parse import unquote_plus, urlencode
from urllib.request import Request, build_opener

from .http_publication import RawStatus


_ENDPOINT = "https://www.easyscholar.cc/open/getPublicationRank"
_MAX_BYTES = 256 * 1024
_INVALID = "easyScholar 返回的数据格式异常，请稍后重试。"
_LIMITED = "easyScholar 请求过于频繁或额度不足，请稍后重试。"
_TIMEOUT = "查询 easyScholar 超时，请稍后重试。"
_AUTH = "easyScholar 拒绝了请求，请检查 API Key、账号权限或稍后重试。"

# These names seed the picker before the first lookup. They are not a whitelist.
DEFAULT_METRICS = ("sciif", "sci", "sciUp", "ccf")
_PUBLICATIONS = {
    "sci": "JCR", "sciif": "IF", "ccf": "CCF", "sciUp": "中科院升级版",
    "ssci": "SSCI", "sciBase": "中科院基础版", "sciif5": "五年 IF", "jci": "JCI",
    "sciwarn": "中科院预警", "eii": "EI", "ahci": "AHCI", "pku": "北大核心",
    "cssci": "CSSCI", "cscd": "CSCD", "zhongguokejihexin": "中国科技核心",
    "ajg": "AJG", "fms": "FMS", "utd24": "UTD24", "ft50": "FT50",
}
_SCHOOLS = {
    "fdu": "复旦大学", "sjtu": "上海交通大学", "xmu": "厦门大学", "ruc": "中国人民大学",
    "swufe": "西南财经大学", "swjtu": "西南交通大学", "uibe": "对外经济贸易大学",
    "xdu": "西安电子科技大学", "sdufe": "山东财经大学", "nju": "南京大学",
    "cqu": "重庆大学", "hhu": "河海大学", "xju": "新疆大学", "cug": "中国地质大学",
    "scu": "四川大学", "cju": "长江大学", "zju": "浙江大学", "cufe": "中央财经大学",
}
KNOWN_METRICS = {**_PUBLICATIONS, **_SCHOOLS}
_LEVELS = ("one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten")


def metric_option(key: str, label: str) -> dict:
    if key.startswith("custom:"):
        category = "custom"
    elif key in _SCHOOLS or re.search(r"大学|学院|\b(?:university|college)\b", label, re.I):
        category = "school"
    else:
        category = "publication"
    return {"key": key, "label": label, "category": category}


class EasyScholarError(Exception):
    """Only fixed, user-facing messages are allowed through this boundary."""


class _Schedule:
    """Space request starts across all worker threads. Never sleep through a server backoff."""

    def __init__(self):
        self._lock = threading.Lock()
        self._next = self._blocked = 0.0

    def wait(self):
        while True:
            with self._lock:
                now = time.monotonic()
                if now < self._blocked:
                    raise EasyScholarError(_LIMITED)
                delay = self._next - now
                if delay <= 0:
                    self._next = now + 0.55
                    return
            time.sleep(delay)

    def backoff(self, header):
        delay = 2
        if header:
            try:
                if header.isascii() and header.isdigit():
                    delay = float(header)
                else:
                    delay = parsedate_to_datetime(header).timestamp() - time.time()
            except (ValueError, TypeError, OverflowError, OSError):
                pass
        with self._lock:
            self._blocked = max(self._blocked, time.monotonic() + (delay if math.isfinite(delay) else 2))


_schedule = _Schedule()


def _reject(code, retry_after=None, message=""):
    # HTTP errors and application errors inside HTTP 200 responses are both possible.
    hint = message.lower() if isinstance(message, str) else ""
    if code in ("429", "402") or retry_after or any(
        word in hint for word in ("频繁", "频率", "限流", "额度", "上限", "too many requests")
    ):
        _schedule.backoff(retry_after)
        raise EasyScholarError(_LIMITED)
    if code in ("401", "403") or any(word in hint for word in ("secret", "密钥", "权限", "api key")):
        raise EasyScholarError(_AUTH)
    if code in ("408", "504"):
        raise EasyScholarError(_TIMEOUT)
    raise EasyScholarError("easyScholar 查询失败，请检查 API Key、期刊或会议名称后重试。")


def _text(raw, secret):
    if type(raw) not in (str, int, float) or (isinstance(raw, float) and not math.isfinite(raw)):
        return ""
    value = str(raw).strip()
    if not value or len(value) > 80 or not value.isprintable() or "<" in value or ">" in value:
        return ""
    if secret in value or secret in unquote_plus(value) or "://" in value:
        return ""
    return value


def _official_key(raw, secret):
    if not isinstance(raw, str):
        return ""
    key = _text(raw, secret)
    if not key or key.casefold().startswith("custom:"):
        return ""
    # Do not persist opaque credentials or object metadata as new badges.
    normalized = re.sub(r"[\W_]", "", key.casefold())
    if normalized in ("", "constructor", "proto", "prototype", "private", "password",
                      "token", "accesstoken", "apikey", "secret", "secretkey", "authorization"):
        return ""
    return key


def _custom_ranks(custom, secret):
    # The rank array holds "dataset UUID&&&level", not the labels themselves.
    info, ranks = custom.get("rankInfo"), custom.get("rank")
    if not isinstance(info, list) or not isinstance(ranks, list):
        return
    definitions = {uid: row for row in info if isinstance(row, dict) and (uid := _text(row.get("uuid"), secret))}
    seen = set()
    for rank in ranks:
        if not isinstance(rank, str):
            continue
        uid, _, level = rank.partition("&&&")
        if uid in seen or uid not in definitions or not level.isascii() or not level.isdigit() or len(level) > 2:
            continue
        if not 1 <= int(level) <= len(_LEVELS):
            continue
        row = definitions[uid]
        name = _text(row.get("abbName") or row.get("name") or row.get("fullName"), secret)
        value = _text(row.get(_LEVELS[int(level) - 1] + "RankText"), secret)
        if name and value:
            seen.add(uid)
            # UUIDs identify datasets across venues, unlike array positions or
            # editable display names. Do not expose the upstream identifier.
            code = hashlib.sha256(uid.encode()).hexdigest()[:32]
            yield {"key": f"custom:{code}", "label": f"自定义 · {name}", "value": value}


def _parse(payload, secret, retry_after=None):
    if not isinstance(payload, dict) or "code" not in payload:
        raise EasyScholarError(_INVALID)
    if str(payload["code"]) != "200":
        _reject(str(payload["code"]), retry_after, payload.get("msg"))
    if "data" not in payload:
        raise EasyScholarError(_INVALID)
    data = payload["data"]
    if data is None or data == {}:
        return []
    if not isinstance(data, dict) or not ("officialRank" in data or "customRank" in data):
        raise EasyScholarError(_INVALID)
    official = data.get("officialRank") or {}
    if not isinstance(official, dict):
        raise EasyScholarError(_INVALID)
    fields = {}
    for source in ("all", "select"):
        values = official.get(source) or {}
        if not isinstance(values, dict):
            if fields:
                continue
            raise EasyScholarError(_INVALID)
        for raw, raw_value in values.items():
            if (key := _official_key(raw, secret)) and (value := _text(raw_value, secret)):
                fields.setdefault(key, value)
    # Retain the provider's case-sensitive key when no local translation exists.
    items = [{"key": key, "label": label, "value": fields.pop(key)}
             for key, label in KNOWN_METRICS.items() if key in fields]
    items.extend({"key": key, "label": key, "value": value} for key, value in fields.items())
    if isinstance(data.get("customRank"), dict):
        items.extend(_custom_ranks(data["customRank"], secret))
    return items


def lookup(secret: str, publication: str) -> list[dict]:
    """Return available badges for a venue. No matching ranks is a valid empty result."""
    if not isinstance(secret, str) or not secret.strip():
        raise EasyScholarError("请先在 Read 设置中配置 easyScholar API Key。")
    if not isinstance(publication, str) or not publication.strip():
        raise EasyScholarError("请填写期刊或会议名称。")
    secret = secret.strip()
    # The provider requires a query-string secret. Avoid HTTP clients logging full URLs at INFO.
    try:
        params = urlencode({"secretKey": secret, "publicationName": publication.strip()})
        request = Request(f"{_ENDPOINT}?{params}", headers={"Accept": "application/json"})
        opener = build_opener(RawStatus)
        _schedule.wait()
        with opener.open(request, timeout=10) as response:
            retry_after = response.headers.get("Retry-After")
            if response.status != 200:
                _reject(str(response.status), retry_after)
            body = response.read(_MAX_BYTES + 1)
            if len(body) > _MAX_BYTES:
                raise EasyScholarError("easyScholar 返回的数据过大，请稍后重试。")
        return _parse(json.loads(body), secret, retry_after)
    except (TimeoutError, URLError) as error:
        if isinstance(getattr(error, "reason", error), TimeoutError):
            raise EasyScholarError(_TIMEOUT) from None
        raise EasyScholarError("无法连接 easyScholar，请检查网络和系统代理。") from None
    except (OSError, HTTPException):
        raise EasyScholarError("无法连接 easyScholar，请检查网络和系统代理。") from None
    except (ValueError, RecursionError):
        raise EasyScholarError(_INVALID) from None
