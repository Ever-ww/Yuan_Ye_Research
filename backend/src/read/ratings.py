"""Per-paper publication identity, shared local venue cache and opt-in rating requests."""

import json
import re
import secrets
import threading
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import easyscholar, publication
from .library import Library, now
from .provider_config import read_settings, write_settings


class Revision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    revision: str = Field(max_length=64)


class Credentials(Revision):
    key: str | None = Field(None, min_length=1, max_length=512, pattern=r"^[!-~]+$")


class Preferences(Credentials):
    automatic: bool
    hiddenMetrics: list[Literal["sci", "sciif", "ccf", "sciUp", "other"]] = Field(default_factory=list, max_length=5)


class Query(Revision):
    automatic: bool = False
    refresh: bool = False
    publication: str = Field("", max_length=256)
    doi: str = Field("", max_length=512)


def _venue(value: str) -> str:
    if len(value) > 256 or re.search(r"[\x00-\x1f\x7f]", value):
        raise HTTPException(422, "请检查期刊或会议名称。")
    return " ".join(value.split())


def _cache(row) -> dict:
    if not row or not isinstance(row["checked"], str) or not row["checked"]:
        return {}
    try:
        metrics = json.loads(row["metrics"])
        if not isinstance(metrics, list) or any(not isinstance(m, dict) or
                not all(isinstance(m.get(k), str) for k in ("key", "label", "value")) for m in metrics):
            return {}
        expiry = datetime.fromisoformat(row["checked"].replace("Z", "+00:00")) + timedelta(days=30 if metrics else 1)
        return {"metrics": metrics, "checked": row["checked"], "stale": expiry <= datetime.now(timezone.utc)}
    except (ValueError, TypeError, OverflowError, RecursionError):
        # A damaged optional cache record must never block the PDF library.
        return {}


def _lookup(key: str, venue: str) -> list:
    try:
        return easyscholar.lookup(key, venue)
    except easyscholar.EasyScholarError as exc:
        raise HTTPException(502, str(exc)) from None


class Ratings:
    def __init__(self, library: Library):
        self.library = library
        self.path = library.database.parent / "easyscholar.dat"
        self.lock = threading.RLock()
        # Bound lock storage independently of library size. Never hold the settings
        # lock or a SQLite transaction over PDF parsing or network operations.
        self.papers = [threading.Lock() for _ in range(32)]
        self.venues = [threading.Lock() for _ in range(32)]
        self.revision = secrets.token_hex(16)
        self.secret = ""
        self.automatic = False
        self.hidden: list[str] = []
        try:
            record = read_settings(self.path)
            fields = Preferences(**record, revision=self.revision)
            self.secret = fields.key or ""
            self.automatic = bool(self.secret) and fields.automatic
            self.hidden = fields.hiddenMetrics
        except (OSError, TypeError, ValueError):
            # No inherited account on missing or unreadable credentials.
            pass

    def state(self):
        return {"revision": self.revision, "configured": bool(self.secret), "automatic": self.automatic,
                "hiddenMetrics": self.hidden}

    def check(self, body: Revision):
        if body.revision != self.revision:
            raise HTTPException(409, "期刊评级设置已更新，请重新打开设置或刷新文献库。")

    def credentials(self, body: Query | Credentials) -> str:
        with self.lock:
            self.check(body)
            if isinstance(body, Query) and body.automatic and not self.automatic:
                raise HTTPException(409, "自动查询已关闭。")
            key = (body.key if isinstance(body, Credentials) else None) or self.secret
            if not key:
                raise HTTPException(409, "请先在 Read 设置中填写 easyScholar API Key。")
            return key

    def settings(self):
        with self.lock, self.library.connect() as db:
            count = db.execute("SELECT count(*) FROM publication_ratings").fetchone()[0]
            return {**self.state(), "cacheCount": count}

    def configure(self, body: Revision, action: str):
        with self.lock:
            self.check(body)
            key, automatic = self.secret, self.automatic
            if isinstance(body, Preferences):
                key, automatic = self.credentials(body), body.automatic
            elif action == "clear":
                key, automatic = "", False
            if key != self.secret or action in ("clear-cache", "clear"):
                with self.library.connect(write=True) as db:
                    db.execute("DELETE FROM publication_ratings")
            if isinstance(body, Preferences):
                write_settings(self.path, {"key": key, "automatic": automatic, "hiddenMetrics": body.hiddenMetrics})
                self.hidden = body.hiddenMetrics
            elif action == "clear":
                self.path.unlink(missing_ok=True)
                self.hidden = []
            self.secret, self.automatic = key, automatic
            self.revision = secrets.token_hex(16)
            return self.settings()

    def items(self):
        entries = self.library.items()
        # One join for the library, no outbound requests, including on startup.
        with self.lock, self.library.connect() as db:
            rows = {r["paper_id"]: r for r in db.execute("""
                SELECT p.*, r.checked, r.metrics FROM paper_publications p
                LEFT JOIN publication_ratings r USING (venue_key)
            """)}
            parsed = {}
            for item in entries:
                if item["kind"] != "pdf" or item["deleted"]:
                    continue
                row = rows.get(item["id"])
                if not row and not self.secret:
                    continue
                info = self.state()
                if row:
                    info.update(doi=row["doi"], publication=row["publication"])
                    if self.secret:
                        key = row["venue_key"]
                        if key not in parsed:
                            parsed[key] = _cache(row)
                        info.update(parsed[key])
                item["rating"] = info
        return entries

    def query(self, uid: str, body: Query):
        if body.automatic and (body.refresh or body.publication or body.doi):
            raise HTTPException(422, "自动查询只使用已保存的文献来源。")
        with self.papers[hash(uid) % len(self.papers)]:
            self.credentials(body)
            with self.library.connect() as db:
                _, path = self.library.paper_source(db, uid)
                saved = db.execute("SELECT * FROM paper_publications WHERE paper_id=?", (uid,)).fetchone()
            venue, doi = _venue(body.publication), publication.normalize_doi(body.doi)
            if body.doi and not doi:
                raise HTTPException(422, "DOI 格式有误，请核对后重试。")
            # Omitting both fields reuses the saved source. Clearing the correction
            # field explicitly asks Read to identify the DOI from the PDF again.
            if saved and not body.model_fields_set.intersection({"publication", "doi"}):
                venue, doi = saved["publication"], saved["doi"]
            if not venue:
                doi = doi or publication.extract_doi(path)
                if not doi:
                    raise HTTPException(422, "未识别到 DOI，请填写期刊、会议名称或 DOI。")
                self.credentials(body)
                try:
                    venue = _venue(publication.resolve_publication(doi))
                except publication.PublicationError as exc:
                    raise HTTPException(422, str(exc)) from None
                if not venue:
                    raise HTTPException(422, "未找到发表来源，请手动填写期刊或会议名称。")
            venue_key = unicodedata.normalize("NFKC", venue).casefold()
            # Coalesce queries for different papers in the same journal.
            with self.venues[hash(venue_key) % len(self.venues)]:
                key = self.credentials(body)
                with self.library.connect() as db:
                    self.library.require_pdf(db, uid)
                    cached = _cache(db.execute(
                        "SELECT * FROM publication_ratings WHERE venue_key=?", (venue_key,)
                    ).fetchone())
                fetch = body.refresh or not cached or cached["stale"]
                if fetch:
                    metrics = _lookup(key, venue)
                    if not metrics and cached.get("metrics"):
                        raise HTTPException(502, "easyScholar 本次未返回评级，已保留上次结果。")
                    cached = {"metrics": metrics, "checked": now(), "stale": False}
                with self.lock, self.library.connect(write=True) as db:
                    self.check(body)
                    self.library.require_pdf(db, uid)
                    if fetch:
                        db.execute("INSERT OR REPLACE INTO publication_ratings VALUES (?, ?, ?)",
                                   (venue_key, json.dumps(cached["metrics"], ensure_ascii=False), cached["checked"]))
                    db.execute("INSERT OR REPLACE INTO paper_publications VALUES (?, ?, ?, ?)",
                               (uid, doi, venue, venue_key))
                    return {**self.state(), "publication": venue, "doi": doi, **cached, "fromCache": not fetch}


def rating_routes(library: Library) -> APIRouter:
    service = Ratings(library)
    router = APIRouter(prefix="/api/read")
    router.add_api_route("/items", service.items, methods=["GET"])
    router.add_api_route("/easyscholar/settings", service.settings, methods=["GET"])
    router.add_api_route("/items/{uid}/rating", service.query, methods=["POST"])

    @router.post("/easyscholar/save")
    def save(body: Preferences):
        return service.configure(body, "save")

    @router.post("/easyscholar/clear")
    def clear(body: Revision):
        return service.configure(body, "clear")

    @router.post("/easyscholar/clear-cache")
    def clear_cache(body: Revision):
        return service.configure(body, "clear-cache")

    @router.post("/easyscholar/test")
    def test(body: Credentials):
        metrics = _lookup(service.credentials(body), "Nature")
        if not metrics:
            raise HTTPException(502, "未获得 Nature 的评级，请检查密钥和账号的数据权限。")
        return {"message": "连接成功，已获取 Nature 的期刊评级。"}

    return router
