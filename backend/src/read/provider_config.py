"""Read translation configuration. Credentials never travel back to the web UI."""

import ctypes
import json
import os
import re
import secrets
import tempfile
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

ProxyMode = Literal["direct", "system"]


@dataclass(frozen=True)
class Spec:
    name: str
    endpoint: str
    prefix: str = ""
    root: str = ""
    region: str = ""
    llm: bool = False
    needs_id: bool = False
    default_proxy: ProxyMode | None = "system"


SPECS = {
    "libretranslate": Spec("LibreTranslate", "/translate", "LIBRE", "http://127.0.0.1:5000"),
    "deepl": Spec("DeepL", "https://api.deepl.com/v2/translate", "DEEPL"),
    "google": Spec("Google 翻译", "https://translation.googleapis.com/language/translate/v2"),
    "microsoft": Spec("微软翻译", "https://api.cognitive.microsofttranslator.com/translate"),
    "baidu": Spec("百度翻译", "https://fanyi-api.baidu.com/api/trans/vip/translate",
                  needs_id=True, default_proxy="direct"),
    "tencent": Spec("腾讯翻译", "https://tokenhub.tencentmaas.com/v1/chat/completions",
                    region="ap-guangzhou", default_proxy="direct"),
    "youdao": Spec("有道翻译", "https://openapi.youdao.com/api", needs_id=True, default_proxy="direct"),
    "volcengine": Spec("火山翻译", "https://translate.volcengineapi.com/",
                       region="cn-north-1", needs_id=True, default_proxy="direct"),
    "ollama": Spec("Ollama", "/api/chat", "OLLAMA", "http://127.0.0.1:11434", llm=True),
    "openai": Spec("OpenAI 兼容", "/chat/completions", "OPENAI", "https://api.openai.com/v1", llm=True),
    "claude": Spec("Claude", "https://api.anthropic.com/v1/messages", llm=True),
    "orca": Spec("Orca · 小译", "", llm=True, default_proxy=None),
}


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    url: str | None = Field(None, max_length=1024)
    appId: str | None = Field(None, max_length=256)
    region: str | None = Field(None, max_length=80)
    key: str | None = Field(None, max_length=4096, repr=False)
    models: list[str] | None = Field(None, max_length=256)
    revision: str | None = Field(None, max_length=100)
    proxyMode: ProxyMode | None = None


@dataclass(frozen=True)
class Provider:
    id: str
    url: str = ""
    local: bool = False
    key: str = field(default="", repr=False)
    models: list[str] = field(default_factory=list)
    app_id: str = ""
    region: str = ""
    agent: str = ""
    root: str = ""
    origin: str = "default"
    revision: str = field(default_factory=lambda: secrets.token_hex(12))
    proxy_override: ProxyMode | None = None
    bot_id: str = field(default="", repr=False)
    bot_hint: str = ""

    @property
    def proxy_mode(self) -> ProxyMode | None:
        return self.proxy_override or SPECS[self.id].default_proxy

    @property
    def use_system_proxy(self) -> bool:
        # Never send a loopback request through a proxy, even with a saved override.
        return not self.local and self.proxy_mode == "system"

    @property
    def kind(self):
        return "llm" if SPECS[self.id].llm else "engine"

    @property
    def name(self):
        return SPECS[self.id].name

    def public(self):
        # Local Ollama can proxy tagged models to its hosted service.
        cloud = self.id == "ollama" and any(re.search(r"[:-]cloud(?:$|:)", m, re.I) for m in self.models)
        return {
            "id": self.id, "name": self.name, "kind": self.kind, "local": self.local and not cloud,
            "models": self.models, "agent": self.agent, "configured": bool(self.url),
            "revision": self.revision,
            **({
                "botMode": ("native" if self.bot_id else "builtin") if self.url else "unavailable",
                "botHint": self.bot_hint,
            } if self.id == "orca" else {}),
        }

    def settings(self):
        return {
            **self.public(), "url": self.root, "appId": self.app_id, "region": self.region,
            "hasKey": bool(self.key), "origin": self.origin,
            "proxyMode": self.proxy_mode, "defaultProxyMode": SPECS[self.id].default_proxy,
        }


def invalid(message):
    raise HTTPException(422, message)


def check_root(root: str) -> bool:
    try:
        parts = urlsplit(root)
        local = parts.hostname in ("localhost", "127.0.0.1", "::1")
        if (parts.hostname and parts.port != 0 and parts.username is None and parts.password is None
                and not re.search(r"[\s\\?#\x00-\x1f]", root)
                and (parts.scheme == "https" or (local and parts.scheme == "http"))):
            return local
    except ValueError:
        pass
    invalid("请填写有效的 HTTPS 服务地址。本机可用 HTTP，地址中不能包含密钥、查询参数或账号。")


def configure(current: Provider, patch: Settings, *, discovery=False) -> Provider:
    uid = current.id
    spec = SPECS[uid]
    if patch.revision and patch.revision != current.revision:
        raise HTTPException(409, "配置已更新，请重新打开设置。")
    if uid == "orca":
        if discovery or patch.model_fields_set - {"revision"}:
            invalid("请在 Orca 中调整小译的智能体和模型，再回到 Read 重新检测。")
        return current
    key = current.key if patch.key is None else patch.key
    root = (current.root if patch.url is None else patch.url).rstrip("/")
    app_id = current.app_id if patch.appId is None else patch.appId
    region = (current.region if patch.region is None else patch.region) or spec.region
    models = list(dict.fromkeys(m for m in (current.models if patch.models is None else patch.models) if m))
    if root and not spec.root:
        invalid("该服务使用固定地址，不能指定其他地址。")
    if app_id and not (spec.needs_id or uid == "tencent"):
        invalid("该服务不需要应用 ID。")
    if spec.needs_id and not app_id:
        invalid("请填写应用 ID 或访问密钥 ID。")
    if not all(re.fullmatch(r"[!-~]+", value) for value in (key, app_id) if value):
        invalid("凭据中存在空格或无效字符，请检查后重试。")
    if region and not re.fullmatch(r"[A-Za-z0-9-]+", region):
        invalid("请填写正确的区域代码。")
    if any(len(m) > 256 or re.search(r"[\x00-\x1f]", m) for m in models):
        invalid("模型名称过长或包含无效字符。")
    if key and patch.key is None and (current.root != root or
                                      (uid == "tencent" and bool(app_id) != bool(current.app_id))):
        invalid("服务地址或接入方式已改变，请重新填写密钥。")
    local = check_root(root) if spec.root else False
    if uid not in ("libretranslate", "ollama") and not local and not key:
        invalid("请填写服务密钥。")
    if spec.llm and not models and not discovery:
        invalid("请填写或检测模型。")
    url = root + spec.endpoint
    if uid == "deepl" and key.endswith(":fx"):
        url = "https://api-free.deepl.com/v2/translate"
    if uid == "tencent" and app_id:
        url = "https://tmt.tencentcloudapi.com/"
    return Provider(uid, url, local, key, models if spec.llm else [], app_id, region,
                    root=root, origin="saved", proxy_override=patch.proxyMode or current.proxy_override)


def providers() -> dict[str, Provider]:
    result = {}
    for uid, spec in SPECS.items():
        entry = Provider(uid, root=spec.root, region=spec.region, local=uid in ("libretranslate", "ollama"))
        if spec.prefix:
            def option(suffix):
                return os.getenv(f"YY_READ_{spec.prefix}_{suffix}", "").strip()

            root, key, models = option("URL"), option("KEY"), option("MODELS")
            if root or key or models:
                try:
                    # Previous versions required an explicit URL except for DeepL.
                    fields = Settings(url=root if spec.root else "", key=key, models=models.split(","))
                    entry = replace(configure(entry, fields), origin="environment")
                except (HTTPException, ValueError):
                    # Invalid inherited configuration should not disable the other providers.
                    entry = replace(entry, origin="environment")
        result[uid] = entry
    return result


def _protect(data: bytes, encrypt: bool) -> bytes:
    # Windows user-scope DPAPI, no machine-wide flag or interactive prompt.
    if os.name != "nt":
        return data

    class Blob(ctypes.Structure):
        _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]

    buffer = ctypes.create_string_buffer(data)
    src = Blob(len(data), ctypes.addressof(buffer))
    dst = Blob()
    api = ctypes.windll.crypt32
    crypt = api.CryptProtectData if encrypt else api.CryptUnprotectData
    if not crypt(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
        raise OSError("Windows data protection failed")
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dst.data))


def read_settings(path: Path) -> dict:
    data = json.loads(_protect(path.read_bytes(), False))
    if not isinstance(data, dict):
        raise ValueError("Invalid settings")
    return data


def write_settings(path: Path, record: dict):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    encoded = _protect(json.dumps(record).encode(), True)
    # Owner-only on POSIX. No plaintext temporary file on Windows.
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(encoded)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


class ProviderStore:
    """One atomic file per service. Clearing an override restores the launch environment."""

    def __init__(self, root: Path, defaults: dict[str, Provider]):
        self.directory = root / "translation-settings"
        self.defaults = defaults

    def path(self, uid: str) -> Path:
        if uid not in self.defaults:
            raise HTTPException(404, "未知翻译服务。")
        return self.directory / (uid + ".dat")

    def get(self, uid: str) -> Provider:
        path = self.path(uid)
        if uid == "orca":
            # Orca owns the destination. Leave older Read overrides untouched on disk.
            return self.defaults[uid]
        try:
            data = read_settings(path)
            if data["id"] != uid:
                raise ValueError()
            # Previous releases wrote an unused agent field for every service.
            saved = data["fields"]
            if not isinstance(saved, dict):
                raise ValueError()
            saved.pop("agent", None)
            fields = Settings(**saved, proxyMode=data.get("proxyMode"))
            current = configure(self.defaults[uid], fields)
            return replace(current, revision=data["revision"])
        except FileNotFoundError:
            return self.defaults[uid]
        except (OSError, ValueError, TypeError, KeyError, HTTPException):
            # Never silently route traffic to another account when a record is unreadable.
            return replace(self.defaults[uid], url="", key="", origin="saved")

    def save(self, provider: Provider):
        path = self.path(provider.id)
        if provider.id == "orca":
            invalid("小译配置由 Orca 管理。")
        fields = dict(url=provider.root, appId=provider.app_id, region=provider.region,
                      key=provider.key, models=provider.models)
        record = dict(id=provider.id, revision=provider.revision, fields=fields, proxyMode=provider.proxy_override)
        write_settings(path, record)

    def clear(self, uid, revision):
        if uid == "orca":
            invalid("小译配置由 Orca 管理，无需清除。")
        if revision and self.get(uid).revision != revision:
            raise HTTPException(409, "配置已更新，请重新打开设置。")
        self.path(uid).unlink(missing_ok=True)
        return self.defaults[uid]
