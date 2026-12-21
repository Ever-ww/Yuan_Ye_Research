"""Cancellable, bounded discovery batches. No network activity merely from listing the catalog."""
import ctypes
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import threading
from contextvars import copy_context
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from itertools import zip_longest
from time import monotonic
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator

from yy.diagnostics import log_event, span

from . import github, snapshot
from .index import Index, SEEDS
from .search import github_keywords

Sort = Literal["research", "stars", "updated", "relevance"]
CATALOG_INTERVAL = timedelta(hours=1)


def protect(data: bytes, encrypt: bool):
    # Same Windows per-user protection as YY's other service credentials.
    if os.name != "nt":
        return data  # POSIX uses the private 0600 file created by mkstemp.

    class Blob(ctypes.Structure):
        _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]

    buffer = ctypes.create_string_buffer(data)
    src, dst = Blob(len(data), ctypes.addressof(buffer)), Blob()
    api = ctypes.windll.crypt32
    crypt = api.CryptProtectData if encrypt else api.CryptUnprotectData
    if not crypt(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
        raise HTTPException(503, "无法使用当前 Windows 账户访问 GitHub 配置，请重新保存 Token。")
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dst.data))


def github_token(data: Path) -> str:
    try:
        value = protect((data / "github.dat").read_bytes(), False).decode("ascii")
    except FileNotFoundError:
        return ""
    except UnicodeError:
        raise HTTPException(503, "GitHub Token 配置损坏，请重新保存。") from None
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,512}", value):
        raise HTTPException(503, "GitHub Token 配置损坏，请重新保存。")
    return value


def save_token(root, token):
    dest = root / "github.dat"
    if not token:
        dest.unlink(missing_ok=True)
        return
    fd, name = tempfile.mkstemp(dir=root)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(protect(token.encode("ascii"), True))
        os.replace(name, dest)
    finally:
        Path(name).unlink(missing_ok=True)


class Credential(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    token: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{0,512}$", repr=False, exclude=True)


class Settings(Credential):
    topics: list[str] = Field(default=["research", "academic", "science"], max_length=24)
    keywords: list[str] = Field(default=["academic", "scientific"], max_length=24)
    sort: Sort = "research"
    autoSync: bool = False
    catalogAuto: bool = True
    catalogRepo: str = Field(default="", max_length=140)
    checkUpdates: bool = True
    syncTime: str = Field(default="09:00", pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")

    @field_validator("catalogRepo")
    @classmethod
    def validate_repo(cls, value):
        if value and (not snapshot.REPO.fullmatch(value) or value.endswith(("/.", "/..", ".git"))):
            raise ValueError("Invalid catalog repository")
        return value

    @field_validator("topics")
    @classmethod
    def validate_topics(cls, values):
        values = [s.lower() for s in values]
        if any(not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,49}", s) for s in values):
            raise ValueError("Invalid GitHub topic")
        return list(dict.fromkeys(values))

    @field_validator("keywords")
    @classmethod
    def validate_words(cls, values):
        if any(not re.fullmatch(r"[\w +.\-]{1,72}", s) or not s.strip() for s in values):
            raise ValueError("Invalid keyword")
        return list(dict.fromkeys(values))


class Sync(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    query: str = Field(default="", max_length=150)
    repos: list[str] = Field(default=[], max_length=32)
    shared: bool = False


def now():
    return datetime.now(timezone.utc)


def search_window(term, cursor, token):
    """One request from a persistent newest-first stack of inclusive UTC windows.

    GitHub exposes at most 1,000 results per search. Splitting above that cap
    bounds both pagination and memory. The stack grows only with interval depth.
    """
    start = int(datetime(2007, 1, 1, tzinfo=timezone.utc).timestamp())
    end = int(now().timestamp())
    # Accept old numeric page cursors while moving to time-based discovery.
    windows = list(cursor) if isinstance(cursor, list) and cursor else [(start, end, cursor or 1)]
    low, high, page = windows.pop()

    def utc(stamp):
        return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    expression = f"{term} created:{utc(low)}..{utc(high)}"
    rows, total, partial = github.search(expression, page, token)
    warning = ""
    if (partial or total > 1000) and low < high:
        midpoint = (low + high) // 2
        windows.extend([(low, midpoint, 1), (midpoint + 1, high, 1)])
        # Make the first page available immediately, but don't enqueue repeated
        # parent pages at every level of a deep split.
        if cursor:
            rows = []
    else:
        if partial or total > 1000:
            warning = "同一秒内的匹配仍超过 GitHub 搜索范围，部分仓库可能未收录。"
        if rows and page * 20 < min(total, 1000):
            windows.append((low, high, page + 1))
    return rows, windows, warning


@dataclass
class ManualSearch:
    """Session-only progress. Never store user queries or credentials in the index."""
    windows: dict = field(default_factory=dict)
    pending: dict = field(default_factory=dict)
    seen: set = field(default_factory=set)

    @staticmethod
    def key(query):
        return hashlib.sha256(query.casefold().encode()).digest()

    def enqueue(self, db, rows, source, fresh):
        for row in rows:
            name = github.repository(row["full_name"])
            if name.casefold() in self.seen:
                continue
            self.seen.add(name.casefold())
            # Avoid spending quota on entries already loaded from the shared
            # catalog. Re-reading a whole tree could also erase richer metadata.
            if row.get("default_branch") and row.get("pushed_at"):
                current = db.execute("""SELECT 1 FROM repos WHERE repo=?
                    AND json_extract(meta,'$.branch')=?
                    AND json_extract(meta,'$.updatedAt')>=?""",
                    (name, row["default_branch"], row["pushed_at"])).fetchone()
                if current:
                    continue
                # Only the current request can reuse verified public metadata.
                # A later retry must verify public access afresh.
                fresh[name] = row
            self.pending[name] = source

    def batch(self, limit):
        # Keep English matches visible even when the original query fills a page.
        groups = [[name for name, source in self.pending.items() if source == i] for i in (0, 1)]
        return [name for pair in zip_longest(*groups) for name in pair if name][:limit]


class Catalog:
    has_devices = False

    def __init__(self, data: Path, *, bundle: Path | None = None):
        self.root = data
        self.index = Index(data)
        snapshot.narrow_legacy(self.index)
        self.lock = threading.RLock()
        self.shutdown = threading.Event()
        self.cancel = threading.Event()
        self.worker = None
        self.scheduler = None
        self.searches = {}
        self.default_repo = ""
        # Check once per service startup, even if a previous release saved
        # a twelve-hour deadline. A GitHub retry deadline takes precedence.
        self._startup_check = True
        self._catalog_error = False
        self.state = dict(running=False, total=0, done=0, found=0, errors=[], message="", shared=False,
                          tokenRequired=False, lastSync=self.index.pref("lastSync", ""), nextRetry="")
        if bundle is not None:
            try:
                source = bundle / "source.txt"
                default = source.read_text(encoding="utf-8").strip() if source.is_file() else ""
                self.default_repo = Settings(catalogRepo=os.environ.get("YY_SKILLS_CATALOG_REPO", default)).catalogRepo
                # Seed fresh profiles as before. Offline upgrades can refresh
                # the same source, but must not replace a custom catalog or
                # override a pending switch. synchronize rejects older bundles.
                prior = self.index.pref("snapshot", {})
                active = self.settings()["catalogRepo"].lower()
                if not prior or (default and prior.get("repo", "").lower() == default.lower()
                                 and active in ("", default.lower())):
                    with span("skills", "catalog.seed") as metrics:
                        _, changed = snapshot.synchronize(self.index, default, "", self.cancel, bundle=bundle)
                        metrics["changed"] = changed
            except (HTTPException, OSError, ValueError) as exc:
                log_event("skills", "catalog.unavailable", level="warn", error=exc)
                self.state["errors"] = ["内置目录暂不可用，可手动同步。"]
                self._catalog_error = True
        self._restore_quota()

    def _quota(self, shared):
        # Public directory checks and local GitHub searches have independent
        # retry windows. Migrate older profiles that shared a single slot.
        saved = self.index.pref("catalogQuota", None) if shared else None
        if saved is None:
            saved = self.index.pref("quota", {})
        anonymous = not (self.root / "github.dat").is_file()
        if (saved.get("until", "") > now().isoformat() and saved.get("shared") == shared
                and anonymous == saved.get("anonymous")):
            return saved
        return {}

    def _restore_quota(self):
        saved = self._quota(True) or self._quota(False)
        if saved:
            self.state.update(nextRetry=saved["until"], tokenRequired=saved["anonymous"] and saved["api"],
                              shared=saved["shared"], message="GitHub 已限流，请在额度恢复后重试。")

    async def release_devices(self):
        pass

    @property
    def busy(self):
        with self.lock:
            return self.state["running"]

    def start(self):
        self.scheduler = threading.Thread(target=self.schedule, name="skills-clock", daemon=True)
        self.scheduler.start()

    def close(self):
        self.shutdown.set()
        self.cancel.set()
        for thread in (self.scheduler, self.worker):
            if thread:
                thread.join(1)

    def settings(self):
        return {**Settings().model_dump(), "catalogRepo": self.default_repo, **self.index.pref("settings", {})}

    def update(self, change):
        with self.lock:
            config = {**self.index.pref("settings", {}), **change.model_dump(exclude_unset=True)}
            if "catalogRepo" in change.model_fields_set and change.catalogRepo != self.settings()["catalogRepo"]:
                if self.busy:
                    raise HTTPException(409, "请等同步完成或先停止同步，再修改共享目录。")
                self.index.save("nextCatalogCheck", "")
                self._catalog_error = False
            if change.token is not None:
                was_anonymous = not (self.root / "github.dat").is_file()
                save_token(self.root, change.token)
                if was_anonymous != (not bool(change.token)):
                    self.index.save("nextCatalogCheck", "")
                    if self.state["nextRetry"]:
                        self.state.update(tokenRequired=False, nextRetry="", errors=[], message="")
                        self._restore_quota()
            self.index.save("settings", config)
            return self.public_config()

    def _next_check(self, cfg, quota=None):
        if not cfg["catalogAuto"] or not cfg["catalogRepo"]:
            return None
        scheduled = "" if self._startup_check else self.index.pref("nextCatalogCheck", "")
        if quota is None:
            quota = self._quota(True)
        return max(scheduled or now().isoformat(), quota.get("until", ""))

    def public_config(self):
        cfg = self.settings()
        active = self.index.pref("snapshot", {})
        visible = active.get("visible", active)
        same_source = not cfg["catalogRepo"] or active.get("repo", "").lower() == cfg["catalogRepo"].lower()
        checked = active.get("checkedAt") if same_source else None
        status = active.get("runStatus", "unknown") if same_source else "unknown"
        quota = self._quota(True)
        if self._catalog_error or quota:
            status = "error"
        elif checked and now() - snapshot.timestamp(checked) >= 3 * CATALOG_INTERVAL:
            status = "stale"
        return dict(cfg, hasToken=(self.root / "github.dat").is_file(),
                    catalogUpdatedAt=active.get("generatedAt", ""), catalogCount=visible.get("count", 0),
                    catalogPackages=visible.get("packages"), catalogDescribed=visible.get("described"),
                    catalogPending=active.get("pending") if same_source else None,
                    catalogCheckedAt=checked, catalogNextRunAt=active.get("nextRunAt") if same_source else None,
                    catalogStatus=status, catalogNextCheck=self._next_check(cfg, quota))

    def schedule(self):
        while not self.shutdown.is_set():
            try:
                self.tick(datetime.now())
            except (OSError, HTTPException, sqlite3.Error) as exc:
                log_event("skills", "catalog.scheduler.error", level="error", error=exc)
                self.report(message="定时同步暂时不可用，请检查技能目录或稍后重试。")
            self.shutdown.wait(15)

    def tick(self, local):
        with self.lock:
            cfg = self.settings()
            day = local.date().isoformat()
            if self.busy:
                return
            next_check = self._next_check(cfg)
            if next_check and next_check <= now().isoformat():
                self.run(Sync(shared=True))
                return
            if (cfg["autoSync"] and local.strftime("%H:%M") >= cfg["syncTime"] and not self.busy
                    and self.index.pref("scheduled") != day and not self._quota(False)):
                self.run(Sync())
                self.index.save("scheduled", day)

    def status(self):
        with self.lock:
            return dict(self.state)

    def report(self, **fields):
        with self.lock:
            self.state.update(fields)

    def error(self, message):
        self.report(errors=[*self.state["errors"], message][:12])

    def run(self, request):
        names = list(dict.fromkeys(github.repository(name) for name in request.repos))
        query = " ".join(re.findall(r"[\w+.\-]+", request.query))
        if request.query and not query:
            raise HTTPException(422, "请输入检索词。")
        if request.shared and (names or query):
            raise HTTPException(422, "请单独同步共享目录。")
        with self.lock:
            if self.busy or self.shutdown.is_set():
                raise HTTPException(409, "技能同步正在运行或服务正在关闭。")
            repo = self.settings()["catalogRepo"] if request.shared else ""
            if request.shared and not repo:
                raise HTTPException(422, "请先在设置中填写共享目录仓库。")
            quota = self._quota(request.shared)
            if quota:
                delay = int((datetime.fromisoformat(quota["until"]) - now()).total_seconds()) + 1
                log_event("skills", "catalog.paused", level="warn", shared=request.shared, retryAfterSec=max(1, delay))
                raise github.Throttled({"retry-after": str(max(1, delay))}, anonymous_api=quota["api"])
            if request.shared:
                # Reserve the slot before any credential, disk or network work
                # so failure cannot turn the 15-second scheduler into retries.
                self.index.save("nextCatalogCheck", (now() + CATALOG_INTERVAL).isoformat())
                self._startup_check = False
            self.cancel.clear()
            self.report(running=True, total=0, done=0, found=0, errors=[], shared=request.shared,
                        message="正在检查共享目录…" if repo else "正在查询 GitHub…", nextRetry="", tokenRequired=False)
            # Keep the request ID on the background job after this HTTP response closes.
            self.worker = threading.Thread(target=copy_context().run, args=(self.sync, names, query, repo),
                                           name="skills-discovery", daemon=True)
            self.worker.start()
            return self.status()

    def _manual_search(self, token, query, fresh):
        # Only this explicit action sends the terms to GitHub. Keep a small
        # in-memory cursor per recent query, independent of automatic discovery.
        key = ManualSearch.key(query)
        state = self.searches.pop(key, None) or ManualSearch()
        if len(self.searches) >= 8:
            self.searches.pop(next(iter(self.searches)))
        self.searches[key] = state
        terms = [query]
        translated = github_keywords(query)
        if translated and translated.casefold() != query.casefold():
            terms.append(translated)
        # Reserve headroom for the commit, tree and first SKILL.md. Unfinished
        # candidates from an older page also need a fresh public repo check.
        limit = 40 if token else (12 if state.pending else 16)
        # Continue past empty split windows and known repositories, while
        # bounding the number of search calls even if GitHub returns duplicates.
        need_page = len(state.pending) < limit
        for _ in range(2):
            for i, term in enumerate(terms):
                # None is an unvisited page (or failed request), [] is exhausted.
                cursor = state.windows.setdefault(i, None)
                if self.cancel.is_set() or cursor == [] or (cursor and not need_page):
                    continue
                expression = term if re.search(r"\bskills?\b", term, re.I) else term + " skill"
                # Keep the user's original query intact. The English expansion
                # also finds packages that only list their members in README.
                if i == 1:
                    expression += " in:name,description,readme"
                try:
                    rows, cursor, warning = search_window(expression, cursor, token)
                except github.Throttled:
                    raise
                except HTTPException as exc:
                    if exc.status_code == 401:
                        raise
                    self.error(exc.detail)
                    continue
                if warning:
                    self.error(warning)
                # A failed second query must not discard a successful first page.
                with self.index.db() as db:
                    state.enqueue(db, rows, i, fresh)
                state.windows[i] = cursor
            if state.pending or self.state["errors"] or not any(state.windows.values()):
                break
        if not token and any(name not in fresh for name in state.pending):
            limit = 12
        return state.batch(limit)

    def discover(self, token, query, fresh=None):
        if query:
            return self._manual_search(token, query, fresh if fresh is not None else {})
        cfg = self.settings()
        terms = ([f"topic:{t} skill in:name,description,readme" for t in cfg["topics"]] +
                 [f'"{k}" skill in:name,description' for k in cfg["keywords"]])
        if not terms:
            raise HTTPException(422, "请在设置中添加 GitHub 主题或检索词。")
        # Persist the candidate list and independent search cursors. Large
        # result sets continue in subsequent batches instead of restarting.
        limit = 40 if token else 12
        with self.index.db() as db:
            signature = json.dumps(terms)
            previous = db.execute("SELECT value FROM prefs WHERE key='queries'").fetchone()
            if not previous or previous["value"] != signature:
                db.execute("DELETE FROM pending")
                db.execute("INSERT OR REPLACE INTO prefs VALUES('queries',?)", (signature,))
                db.execute("DELETE FROM prefs WHERE key IN ('pages','start')")
                if not previous:
                    db.executemany("INSERT OR IGNORE INTO pending(repo) VALUES(?)", ((row[0],) for row in SEEDS))
            count = db.execute("SELECT COUNT(*) FROM pending").fetchone()[0]
        if count < limit:
            start = self.index.pref("start", 0) % len(terms)
            pages = self.index.pref("pages", {})
            finished = set()
            for offset in range(6):
                if self.cancel.is_set():
                    return []
                key = (start + offset) % len(terms)
                term = terms[key]
                if term in finished:
                    continue
                try:
                    rows, cursor, warning = search_window(term, pages.get(term), token)
                except github.Throttled:
                    raise
                except HTTPException as exc:
                    if exc.status_code == 401:
                        raise
                    self.error(exc.detail)
                    finished.add(term)
                    continue
                if warning:
                    self.error(warning)
                if rows or not cursor:
                    finished.add(term)
                pages[term] = cursor
                # Commit candidates and the next cursor together. An interrupted
                # worker should neither skip a page nor advance an unqueued range.
                with self.index.db() as db:
                    db.executemany("INSERT OR IGNORE INTO pending(repo) VALUES(?)",
                                   ((github.repository(row["full_name"]),) for row in rows))
                    db.executemany("INSERT OR REPLACE INTO prefs VALUES(?,?)",
                                   (("pages", json.dumps(pages)), ("start", json.dumps(key + 1))))
        with self.index.db() as db:
            return [row[0] for row in db.execute("SELECT repo FROM pending ORDER BY rowid LIMIT ?", (limit,))]

    def sync(self, names, query, shared_repo=""):
        explicit = bool(names or query)
        started = monotonic()
        log_event("skills", "catalog.sync.start", shared=bool(shared_repo), explicit=explicit)
        message = "同步未完成"
        token = ""
        checked = False
        try:
            token = github_token(self.root)
            if shared_repo:
                self.report(total=1)
                info, changed = snapshot.synchronize(self.index, shared_repo, token, self.cancel)
                log_event("skills", "catalog.snapshot", changed=changed)
                stamp = now()
                self.index.save("lastSync", stamp.isoformat())
                self.index.save("nextCatalogCheck", (stamp + CATALOG_INTERVAL).isoformat())
                checked = True
                count = info.get("visible", info)["count"]
                self.report(lastSync=stamp.isoformat(), done=1, found=count)
                message = ("共享目录已更新" if changed else "已保留本机最新目录") + f' · {count} 个技能'
                return
            fresh = {}
            with span("skills", "catalog.candidates", explicit=explicit) as metrics:
                repos = names or self.discover(token, query, fresh)
                metrics["count"] = len(repos)
            manual = self.searches[ManualSearch.key(query)] if query and not names else None
            self.report(total=len(repos))
            for i, repo in enumerate(repos):
                if self.cancel.is_set():
                    break
                self.report(message=f"正在检查 {repo}")
                retriable = False
                try:
                    item = fresh.get(repo) or github.public_repo(repo, token)
                    if self.cancel.is_set():
                        break
                    count = self.index.refresh(item, token, eager=4 if token else 1, cancel=self.cancel)
                    self.report(found=self.state["found"] + count)
                except github.Throttled:
                    raise
                except HTTPException as exc:
                    if exc.status_code == 401:
                        raise
                    retriable = exc.status_code >= 500
                    log_event("skills", "catalog.repository.error", level="debug",
                              error=exc, status=exc.status_code, retry=retriable)
                    self.error(f"{repo} · {exc.detail}")
                if self.cancel.is_set():
                    break
                if manual:
                    source = manual.pending.pop(repo)
                    if retriable:
                        manual.pending[repo] = source
                if not explicit and not retriable:
                    with self.index.db() as db:
                        db.execute("DELETE FROM pending WHERE repo=?", (repo,))
                self.report(done=i + 1)
            if not self.cancel.is_set():
                if not self.state["errors"]:
                    stamp = now().isoformat()
                    self.index.save("lastSync", stamp)
                    self.report(lastSync=stamp)
                more = 0
                if not explicit:
                    with self.index.db() as db:
                        more = db.execute("SELECT COUNT(*) FROM pending").fetchone()[0]
                message = "部分同步失败" if self.state["errors"] else "本批同步完成"
                if manual:
                    if not self.state["errors"]:
                        message = (f"已检查 {len(repos)} 个仓库，发现 {self.state['found']} 项技能"
                                   if repos else "本批未找到新增或更新的仓库")
                    if manual.pending or any(cursor != [] for cursor in manual.windows.values()):
                        message += "。再次搜索相同关键词可继续。"
                    else:
                        self.searches.pop(ManualSearch.key(query))
                elif more:
                    message += f"，还有 {more} 个候选仓库待继续同步"
                elif not explicit and any(self.index.pref("pages", {}).values()):
                    message += "，下次继续检索剩余时间范围"
        except github.Throttled as exc:
            log_event("skills", "catalog.throttled", level="warn", status=429, retryAfterSec=exc.delay,
                      shared=bool(shared_repo))
            hint = github.quota_hint(self.root, exc)
            retry = hint["retryAt"]
            self.report(nextRetry=retry, tokenRequired=hint["tokenRequired"])
            self.index.save("catalogQuota" if shared_repo else "quota",
                            dict(until=retry, api=exc.anonymous_api, anonymous=not token, shared=bool(shared_repo)))
            self.error(exc.detail)
            message = "已暂停，请在 GitHub 额度恢复后继续同步。"
        except HTTPException as exc:
            log_event("skills", "catalog.sync.error", level="warn", error=exc, status=exc.status_code)
            self.error(exc.detail)
        except Exception as exc:
            # Never echo request objects, credentials, arbitrary API errors, or response bodies.
            log_event("skills", "catalog.sync.error", level="error", error=exc)
            self.error("无法更新技能目录，请检查 GitHub 响应、网络或可用存储空间。")
        finally:
            if shared_repo and not self.cancel.is_set():
                self._catalog_error = not checked
            log_event("skills", "catalog.sync.finish", level="warn" if self.state["errors"] else "info",
                      shared=bool(shared_repo), done=self.state["done"], total=self.state["total"],
                      found=self.state["found"], errors=len(self.state["errors"]), cancelled=self.cancel.is_set(),
                      durationMs=round((monotonic() - started) * 1000, 2))
            self.report(running=False, message="同步已停止" if self.cancel.is_set() else message)


def router(catalog: Catalog):
    routes = APIRouter()
    index = catalog.index

    @routes.get("/catalog")
    def items(q: str = Query("", max_length=512), category: str = "", topic: str = "", repo: str = "",
              repos: str = Query("", max_length=8192), sort: Sort | None = None,
              page: int = Query(1, ge=1, le=10000000), size: int = Query(12, ge=1, le=100), grouped: bool = False):
        names = [github.repository(r) for r in (repos or repo).split(",") if r]
        if len(names) > 64:
            raise HTTPException(422, "请选择最多 64 个仓库。")
        return index.search(q, category, topic, names, sort or catalog.settings()["sort"], page, size, grouped=grouped)

    @routes.get("/catalog/{uid}")
    def detail(uid: str, grouped: bool = False, preview: Literal["readme", "skill"] | None = None):
        return index.detail(uid, github_token(catalog.root), grouped=grouped, preview=preview)

    @routes.get("/catalog/{uid}/members")
    def members(uid: str, q: str = Query("", max_length=512)):
        return index.members(uid, q)

    @routes.get("/catalog/{uid}/files")
    def files(uid: str, commit: str = Query(pattern="^[a-f0-9]{40}$")):
        return index.files(uid, github_token(catalog.root), commit)

    @routes.get("/catalog/{uid}/file")
    def file(uid: str, path: str, commit: str = Query("", pattern="^(?:[a-f0-9]{40})?$")):
        return index.file(uid, path, github_token(catalog.root), commit=commit)

    @routes.get("/settings")
    def settings():
        return catalog.public_config()

    @routes.patch("/settings")
    def update(change: Settings):
        return catalog.update(change)

    @routes.post("/test")
    def check(input_: Credential | None = None):
        token = input_.token if input_ and input_.token is not None else github_token(catalog.root)
        result = github.get("rate_limit", token)
        core = result.get("resources", {}).get("core", result.get("rate", {}))
        return {"ok": True, "message": "GitHub 已连接", "remaining": core.get("remaining")}

    @routes.get("/sync")
    def status():
        return catalog.status()

    @routes.post("/sync")
    def sync(payload: Sync | None = None):
        return catalog.run(payload or Sync())

    @routes.post("/sync/cancel")
    def cancel():
        catalog.cancel.set()
        return catalog.status()

    @routes.post("/cache/clear")
    def clear():
        with index.db() as db:
            cleared = db.execute("DELETE FROM documents").rowcount
            db.execute("DELETE FROM attachments")
        return {"cleared": cleared}

    return routes
