"""Per-paper publication identity, shared local venue cache and opt-in rating requests."""

import json
import re
import secrets
import threading
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Annotated

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import easyscholar, publication, paper_extract
from .library import Library, now
from .paper_links import apply_notes
from .provider_config import read_settings, write_settings


class Revision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    revision: str = Field(max_length=64)


class Credentials(Revision):
    key: str | None = Field(None, min_length=1, max_length=512, pattern=r"^[!-~]+$")


class Preferences(Credentials):
    automatic: bool
    selectedMetrics: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(
        default_factory=lambda: list(easyscholar.DEFAULT_METRICS))


class Query(Revision):
    automatic: bool = False
    refresh: bool = False
    publication: str = Field("", max_length=256)
    doi: str = Field("", max_length=512)


def _venue(value: str) -> str:
    if len(value) > 256 or re.search(r"[\x00-\x1f\x7f]", value):
        raise HTTPException(422, "请检查期刊或会议名称。")
    return " ".join(value.split())


def venue_key_for(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


def _selected(keys: list[str]) -> list[str]:
    return list(dict.fromkeys(map(easyscholar.canonical_key, keys)))


def _cache(row) -> dict:
    if not row or not isinstance(row["checked"], str) or not row["checked"]:
        return {}
    try:
        metrics = json.loads(row["metrics"])
        if not isinstance(metrics, list) or any(not isinstance(m, dict) or
                not all(isinstance(m.get(k), str) for k in ("key", "label", "value")) for m in metrics):
            return {}
        # A newly identified key should use its current name immediately, even
        # when this venue's values are still fresh and need no network request.
        distinct = {}
        for metric in metrics:
            key = easyscholar.canonical_key(metric["key"])
            metric["key"] = key
            metric["label"] = easyscholar.KNOWN_METRICS.get(key, metric["label"])
            distinct.setdefault(key, metric)
        expiry = datetime.fromisoformat(row["checked"].replace("Z", "+00:00")) + timedelta(days=30 if metrics else 1)
        return {"metrics": list(distinct.values()), "checked": row["checked"],
                "stale": expiry <= datetime.now(timezone.utc)}
    except (ValueError, TypeError, OverflowError, RecursionError):
        # A damaged optional cache record must never block the PDF library.
        return {}


def _lookup(key: str, venue: str) -> easyscholar.Ranks:
    try:
        return easyscholar.lookup(key, venue)
    except easyscholar.EasyScholarError as exc:
        raise HTTPException(502, str(exc)) from None


def _catalog(db, *, selected: list[str] | None = None):
    # Only sync and validation need the entire directory. Keep selected
    # extensions visible in normal settings so users can disable them.
    options = easyscholar.KNOWN_METRICS.copy()
    extensions = None if selected is None else set(selected).difference(options)
    if extensions is not None and not extensions:
        return options
    for key, label in db.execute("SELECT metric_key, label FROM publication_metric_options ORDER BY label, metric_key"):
        key = easyscholar.canonical_key(key)
        if extensions is None or key in extensions:
            options.setdefault(key, label)
    return options


def _remember_options(db, result: easyscholar.Ranks):
    # The directory outlives cached values. A miss can still tell us about
    # an available dataset, but only for this account.
    db.executemany("""
        INSERT INTO publication_metric_options VALUES (?, ?)
        ON CONFLICT(metric_key) DO UPDATE SET label=excluded.label
    """, ((key, label) for key, label in result.catalog.items() if key not in easyscholar.KNOWN_METRICS))


def _preview(db):
    # Show an example from the current library without returning any document
    # identity or sending another request to the provider.
    row = db.execute("""
        SELECT p.publication, i.year, r.checked, r.metrics FROM paper_publications p
        JOIN items i ON p.paper_id=i.id
        JOIN publication_ratings r ON r.venue_key=p.venue_key
        WHERE i.kind='pdf' AND i.trashId IS NULL AND r.metrics <> '[]'
        ORDER BY r.checked DESC, i.modified DESC LIMIT 1
    """).fetchone()
    metrics = _cache(row).get("metrics")
    if not metrics:
        return None
    result = {"publication": row["publication"], "metrics": metrics}
    if row["year"]:
        result["year"] = row["year"]
    return result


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
        self.selected = list(easyscholar.DEFAULT_METRICS)
        try:
            record = read_settings(self.path)
            fields = Preferences(revision=self.revision, key=record.get("key"), automatic=record.get("automatic"),
                                 selectedMetrics=record.get("selectedMetrics", self.selected))
            self.secret = fields.key or ""
            self.automatic = bool(self.secret) and fields.automatic
            self.selected = _selected(fields.selectedMetrics)
        except (OSError, TypeError, ValueError):
            # No inherited account on missing or unreadable credentials.
            pass

    def state(self):
        return {"revision": self.revision, "configured": bool(self.secret), "automatic": self.automatic,
                "selectedMetrics": self.selected}

    def check(self, body: Revision):
        if body.revision != self.revision:
            raise HTTPException(409, "期刊评级设置已更新，请重新打开设置或刷新文献库。")

    def credentials(self, body: Revision) -> str:
        with self.lock:
            self.check(body)
            if isinstance(body, Query) and body.automatic and not self.automatic:
                raise HTTPException(409, "自动查询已关闭。")
            key = (body.key if isinstance(body, Credentials) else None) or self.secret
            if not key:
                raise HTTPException(409, "请先在 Read 设置中填写 easyScholar API Key。")
            return key

    def settings(self):
        return self._settings(include_discovered=False)

    def _settings(self, *, include_discovered: bool):
        with self.lock, self.library.connect() as db:
            selected = None if include_discovered else self.selected
            options = _catalog(db, selected=selected) if self.secret else easyscholar.KNOWN_METRICS
            result = {**self.state(), "cacheCount": 0,
                      "metricOptions": [easyscholar.metric_option(k, v) for k, v in options.items()]}
            if self.secret:
                result["cacheCount"] = db.execute("SELECT count(*) FROM publication_ratings").fetchone()[0]
                if preview := _preview(db):
                    result["ratingPreview"] = preview
            return result

    def sync(self, body: Revision):
        result = _lookup(self.credentials(body), "Nature")
        with self.lock:
            self.check(body)
            with self.library.connect(write=True) as db:
                _remember_options(db, result)
            return self._settings(include_discovered=True)

    def configure(self, body: Revision, action: str):
        with self.lock:
            self.check(body)
            key, automatic = self.secret, self.automatic
            if isinstance(body, Preferences):
                key, automatic = self.credentials(body), body.automatic
                selected = _selected(body.selectedMetrics)
                with self.library.connect() as db:
                    allowed = _catalog(db) if self.secret else easyscholar.KNOWN_METRICS
                if any(metric not in allowed for metric in selected):
                    raise HTTPException(422, "评级选项已变化，请重新打开设置。")
                if key != self.secret:
                    selected = [metric for metric in selected if metric in easyscholar.KNOWN_METRICS]
            elif action == "clear":
                key, automatic = "", False
            if key != self.secret or action in ("clear-cache", "clear"):
                with self.library.connect(write=True) as db:
                    db.execute("DELETE FROM publication_ratings")
                    if key != self.secret or action == "clear":
                        db.execute("DELETE FROM publication_metric_options")
            if isinstance(body, Preferences):
                write_settings(self.path, {"key": key, "automatic": automatic, "selectedMetrics": selected})
                self.selected = selected
            elif action == "clear":
                self.path.unlink(missing_ok=True)
                self.selected = list(easyscholar.DEFAULT_METRICS)
            self.secret, self.automatic = key, automatic
            self.revision = secrets.token_hex(16)
            return self.settings()

    def items(self):
        return self._annotate(self.library.items())

    def describe(self, entry: dict):
        return self._annotate([entry], entry["id"])[0] if entry["kind"] == "pdf" else entry

    def _annotate(self, entries, uid=None):
        # One join for the library, no outbound requests, including on startup.
        with self.lock, self.library.connect() as db:
            rows = {r["id"]: r for r in db.execute("""
                SELECT i.id, s.inspected, s.note_state, s.note_abstract, s.citation_count,
                       l.has_summary, l.has_citation, l.generated_abstract,
                       p.*, r.checked, r.metrics FROM items i
                LEFT JOIN paper_processing s ON i.id=s.paper_id
                LEFT JOIN paper_note_links l ON i.id=l.paper_id
                LEFT JOIN paper_publications p ON i.id=p.paper_id
                LEFT JOIN publication_ratings r ON r.venue_key=p.venue_key
                WHERE i.kind='pdf' AND i.trashId IS NULL
            """ + (" AND i.id=?" if uid else ""), (uid,) if uid else ())}
            parsed = {}
            for item in entries:
                if item["kind"] != "pdf" or item["deleted"]:
                    continue
                row = rows.get(item["id"])
                if not row:
                    continue
                item["inspected"] = bool(row["inspected"])
                apply_notes(item, row)
                if not row["publication"] and not self.secret:
                    continue
                info = self.state()
                if row["publication"]:
                    info.update(doi=row["doi"], publication=row["publication"])
                    if self.secret:
                        key = row["venue_key"]
                        if key not in parsed:
                            parsed[key] = _cache(row)
                        info.update(parsed[key])
                item["rating"] = info
        return entries

    def complete(self, uid: str):
        """Read the library copy locally. No publication request or Bot dispatch here."""
        with self.papers[hash(uid) % len(self.papers)]:
            with self.library.connect() as db:
                _, path = self.library.paper_source(db, uid)
            fields = paper_extract.extract_front_page(path)
            venue = _venue(fields.get("publication", ""))
            with self.library.connect(write=True) as db:
                entry = self.library.require_pdf(db, uid)
                changes = {k: fields[k] for k in ("abstract", "year", "title", "author")
                           if fields.get(k) and not (entry[k] or "").strip()}
                if changes:
                    columns = ", ".join(f"{k}=?" for k in changes)
                    db.execute(f"UPDATE items SET {columns} WHERE id=?", (*changes.values(), uid))
                    entry.update(changes)
                if venue:
                    db.execute("INSERT OR IGNORE INTO paper_publications VALUES (?, '', ?, ?)",
                               (uid, venue, venue_key_for(venue)))
                db.execute("""INSERT INTO paper_processing(paper_id,inspected) VALUES (?,1)
                              ON CONFLICT(paper_id) DO UPDATE SET inspected=1""", (uid,))
            return self.describe(entry)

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
                    venue = _venue(paper_extract.extract_front_page(path).get("publication", ""))
                if not doi and not venue:
                    raise HTTPException(422, "未识别到发表来源，请填写期刊、会议名称或 DOI。")
            if not venue:
                self.credentials(body)
                try:
                    venue = _venue(publication.resolve_publication(doi))
                except publication.PublicationError as exc:
                    raise HTTPException(422, str(exc)) from None
                if not venue:
                    raise HTTPException(422, "未找到发表来源，请手动填写期刊或会议名称。")
            venue_key = venue_key_for(venue)
            # Coalesce queries for different papers in the same journal.
            with self.venues[hash(venue_key) % len(self.venues)]:
                key = self.credentials(body)
                with self.library.connect() as db:
                    self.library.require_pdf(db, uid)
                    cached = _cache(db.execute(
                        "SELECT * FROM publication_ratings WHERE venue_key=?", (venue_key,)
                    ).fetchone())
                result = _lookup(key, venue) if body.refresh or not cached or cached["stale"] else None
                preserve = result is not None and not result.metrics and bool(cached.get("metrics"))
                with self.lock, self.library.connect(write=True) as db:
                    self.check(body)
                    self.library.require_pdf(db, uid)
                    if result is not None:
                        _remember_options(db, result)
                        if not preserve:
                            cached = {"metrics": result.metrics, "checked": now(), "stale": False}
                            db.execute("INSERT OR REPLACE INTO publication_ratings VALUES (?, ?, ?)",
                                       (venue_key, json.dumps(result.metrics, ensure_ascii=False), cached["checked"]))
                    if not preserve:
                        db.execute("INSERT OR REPLACE INTO paper_publications VALUES (?, ?, ?, ?)",
                                   (uid, doi, venue, venue_key))
                        return {**self.state(), "publication": venue, "doi": doi, **cached, "fromCache": result is None}
                # Commit just the available options, leaving the existing
                # venue, values and freshness timestamp intact.
                raise HTTPException(502, "easyScholar 本次未返回评级，已保留上次结果。")


def rating_routes(service: Ratings) -> APIRouter:
    router = APIRouter(prefix="/api/read")
    router.add_api_route("/items", service.items, methods=["GET"])
    router.add_api_route("/easyscholar/settings", service.settings, methods=["GET"])
    router.add_api_route("/easyscholar/sync", service.sync, methods=["POST"])
    router.add_api_route("/items/{uid}/rating", service.query, methods=["POST"])
    router.add_api_route("/items/{uid}/complete", service.complete, methods=["POST"])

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
        result = _lookup(service.credentials(body), "Nature")
        if not result.metrics:
            raise HTTPException(502, "未获得 Nature 的评级，请检查密钥和账号的数据权限。")
        return {"message": "连接成功，已获取 Nature 的期刊评级。"}

    return router
