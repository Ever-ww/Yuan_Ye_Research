"""Import a bounded public metadata snapshot. Never trust it as an installation source."""
import gzip
import hashlib
import io
import json
import re
import zlib
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException

from yy.skill_licenses import canonical_license
from yy.skill_sources import source_path
from .license_check import evidence_name, summaries_allowed
from . import github
from .index import category, identifier, SEEDS
from .research_scope import select_skills

BUNDLE = Path(__file__).with_name("bundled")
MAX_SIZE = 24 * 1024 * 1024
MAX_EXPANDED = 96 * 1024 * 1024
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}")
DEFAULTS = {(r.lower(), p): (n, c, s) for r, p, n, c, s in SEEDS}
PUBLIC_REPO = "ever-ww/yuan_ye_research_skills"


def check(condition):
    if not condition:
        raise HTTPException(422, "共享目录格式或校验值不正确，已保留本机目录。")


def string(value, limit, *, empty=False):
    check(isinstance(value, str) and len(value) <= limit and (empty or value.strip()))
    check(not re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", value))
    return value


def timestamp(value):
    value = string(value, 40)
    # A date with no time can otherwise be interpreted as a naive datetime
    # with "+00:00" as the time, breaking the UTC age checks.
    check(re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?Z", value))
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        check(False)


def integer(value, max_value):
    check(type(value) is int and 0 <= value <= max_value)
    return value


def decode(raw):
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        check(False)
    check(isinstance(value, dict) and type(value.get("schema")) is int and value["schema"] == 1)
    return value


def manifest(raw):
    check(0 < len(raw) <= 4096)
    doc = decode(raw)
    check(re.fullmatch("[0-9a-f]{64}", string(doc.get("sha256"), 64)))
    check(integer(doc.get("bytes"), MAX_SIZE) and integer(doc.get("count"), 100000))
    stamp = timestamp(doc.get("generatedAt"))
    check(stamp.timestamp() <= datetime.now(timezone.utc).timestamp() + 86400)
    info = {key: doc[key] for key in ("sha256", "count", "bytes", "generatedAt")}
    # Older schema 1 feeds describe only the compressed catalog. Newer ones
    # also report collector progress even when the catalog itself is unchanged.
    for key, limit in (("packages", min(25000, info["count"])), ("described", info["count"]),
                       ("pending", 2**53 - 1)):
        if key in doc:
            info[key] = integer(doc[key], limit)
    if "packages" in info:
        check(info["packages"] > 0)
    if "checkedAt" in doc:
        check(timestamp(doc["checkedAt"]).timestamp() <= datetime.now(timezone.utc).timestamp() + 86400)
        info["checkedAt"] = doc["checkedAt"]
    if "nextRunAt" in doc:
        check(timestamp(doc["nextRunAt"]) > timestamp(info.get("checkedAt", info["generatedAt"])))
        info["nextRunAt"] = doc["nextRunAt"]
    if "runStatus" in doc:
        check(doc["runStatus"] in ("ok", "partial"))
        info["runStatus"] = doc["runStatus"]
    return info


def unpack(info, data):
    check(len(data) == info["bytes"] and hashlib.sha256(data).hexdigest() == info["sha256"])
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            raw = stream.read(MAX_EXPANDED + 1)
    except (OSError, EOFError, zlib.error):
        check(False)
    check(len(raw) <= MAX_EXPANDED)
    doc = decode(raw)
    check(doc.get("generatedAt") == info["generatedAt"])
    rows = doc.get("repos")
    check(isinstance(rows, list) and 0 < len(rows) <= 25000)
    seen, count, described, records = set(), 0, 0, []
    visible_count = visible_described = 0
    for row in rows:
        check(isinstance(row, dict))
        repo = string(row.get("repo"), 140)
        check(REPO.fullmatch(repo) and github.repository(repo) == repo and repo.lower() not in seen)
        seen.add(repo.lower())
        commit = string(row.get("commit"), 40)
        check(github.SHA.fullmatch(commit))
        updated = row.get("updatedAt")
        timestamp(updated)
        topics = row.get("topics")
        check(isinstance(topics, list) and len(topics) <= 32 and type(row.get("archived")) is bool)
        meta = dict(repo=repo, url="https://github.com/" + repo, branch=string(row.get("branch"), 255),
                    commit=commit, updatedAt=updated, archived=row["archived"], seed=False, shared=True,
                    stars=integer(row.get("stars"), 2**31-1), forks=integer(row.get("forks"), 2**31-1),
                    license=string(row.get("license"), 100, empty=True),
                    topics=[string(t, 64).lower() for t in topics],
                    repoDescription=string(row.get("description"), 600, empty=True))
        code = canonical_license(meta["license"])
        path = string(row.get("licensePath", ""), 100, empty=True)
        status = row.get("licenseStatus", "identified" if code else "unknown")
        check(status in ("identified", "review", "unknown") and (not path or evidence_name(path)))
        check(status != "identified" or code)
        meta.update(license=code if status == "identified" else "", licenseStatus=status, licensePath=path)
        restricted = not summaries_allowed(meta)
        if restricted:
            meta["repoDescription"] = ""
        items = row.get("skills")
        check(isinstance(items, list) and 0 < len(items) <= 1024)
        count += len(items)
        check(count <= info["count"])
        entries, paths = [], set()
        for item in items:
            check(isinstance(item, dict))
            path = string(item.get("path"), 300)
            source_path(path)
            check(path.split("/")[-1] == "SKILL.md" and path not in paths)
            paths.add(path)
            name = string(item.get("name"), 160)
            desc = string(item.get("description"), 600, empty=True)
            described += bool(desc.strip())
            if restricted:
                desc = ""
            default = DEFAULTS.get((repo.lower(), path))
            if default:
                name, kind, desc = default
            else:
                kind = category(name, desc, path)
            entries.append((identifier(repo, path), repo, path, name, desc, kind, ""))
        scope = row.get("scope")
        check(scope in (None, "research", "full"))
        # Legacy public snapshots predate per-skill curation. Verify *all*
        # their original records before applying the local selection. A user
        # supplied catalog without this annotation keeps its own membership.
        if scope is None and info.get("repo", "").lower() == PUBLIC_REPO:
            scope, selected = select_skills(meta, items)
            allowed = {s["path"] for s in selected}
            entries = [entry for entry in entries if entry[2] in allowed]
        else:
            selected = items
        if entries:
            meta["scope"] = scope or "full"
            visible_count += len(entries)
            if not restricted:
                visible_described += sum(bool(s["description"].strip()) for s in selected)
            records.append((meta, entries))
    check(count == info["count"])
    check(len(rows) == info.get("packages", len(rows)) and described == info.get("described", described))
    # Count the published entries before local seed descriptions or personal
    # imports are merged. Do not infer the remote queue from local searches.
    info.update(packages=len(rows), described=described)
    if visible_count != count or visible_described != described:
        info["visible"] = dict(packages=len(records), count=visible_count, described=visible_described)
    return records


def narrow_legacy(index):
    """Migrate old cached results without fetching GitHub or touching installed files."""
    with index.db() as db:
        db.execute("BEGIN IMMEDIATE")
        pref = db.execute("SELECT value FROM prefs WHERE key='snapshot'").fetchone()
        info = json.loads(pref[0]) if pref else {}
        public = info.get("repo", "").lower() == PUBLIC_REPO
        migrated = False
        for row in db.execute("""SELECT repo,meta FROM repos
                WHERE json_extract(meta,'$.scope') IS NULL AND NOT json_extract(meta,'$.seed')""").fetchall():
            meta = json.loads(row["meta"])
            repo = row["repo"]
            if meta.get("shared") and not public:
                continue
            skills = [dict(item) for item in db.execute(
                "SELECT path,name,description FROM entries WHERE repo=?", (repo,))]
            meta["scope"], selected = select_skills(meta, skills)
            allowed = {entry["path"] for entry in selected}
            migrated |= bool(meta.get("shared"))
            if not allowed:
                db.execute("DELETE FROM repos WHERE repo=?", (repo,))
                continue
            db.executemany("DELETE FROM entries WHERE repo=? AND path=?",
                           ((repo, s["path"]) for s in skills if s["path"] not in allowed))
            db.execute("UPDATE repos SET meta=? WHERE repo=?", (json.dumps(meta), repo))
        if migrated:
            stats = db.execute("""SELECT count(DISTINCT repo) packages, count(*) count,
                        count(NULLIF(description,'')) described FROM entries JOIN repos USING(repo)
                        WHERE json_extract(meta,'$.shared')""").fetchone()
            info["visible"] = dict(stats)
            db.execute("UPDATE prefs SET value=? WHERE key='snapshot'", (json.dumps(info),))


def apply(index, info, data, cancel):
    records = unpack(info, data)
    with index.db() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = {r["repo"].lower(): json.loads(r["meta"]) for r in db.execute("SELECT repo,meta FROM repos")}
        for meta, entries in records:
            if cancel.is_set():
                raise HTTPException(409, "已停止同步，保留上次目录。")
            repo = meta["repo"]
            old = previous.pop(repo.lower(), None)
            if old and not old["seed"]:
                # Local discovery owns its records, even if a feed later drops them.
                if not old.get("shared") or old.get("local"):
                    meta["local"] = True
                if old["updatedAt"] > meta["updatedAt"] and old["commit"] != meta["commit"]:
                    continue
                if old["commit"] == meta["commit"]:
                    # A legacy feed must not erase locally verified evidence for the same revision.
                    if evidence_name(old.get("licensePath")) and old.get("licenseStatus") in ("identified", "review"):
                        if meta["licenseStatus"] == "unknown":
                            for key in ("license", "licensePath", "licenseStatus"):
                                meta[key] = old[key]
                        elif meta["licenseStatus"] == "identified" and old.get("license") != meta["license"]:
                            meta.update(license="", licenseStatus="review", licensePath=old["licensePath"],
                                        repoDescription="")
                            entries = [(uid, r, p, n, "", k, v) for uid, r, p, n, _, k, v in entries]
                    # Curation can change without a source commit. Retain cached
                    # versions/headers for the intersection, not obsolete siblings.
                    existing = {r[0] for r in db.execute("SELECT id FROM entries WHERE repo=?", (repo,))}
                    incoming = {entry[0] for entry in entries}
                    db.executemany("DELETE FROM entries WHERE id=?", ((uid,) for uid in existing-incoming))
                    if incoming - existing:
                        db.executemany("INSERT INTO entries VALUES (?,?,?,?,?,?,?)",
                                       (entry for entry in entries if entry[0] not in existing))
                        # Re-resolve new paths against the pinned GitHub tree on demand.
                        db.execute("UPDATE repos SET tree='{}' WHERE repo=?", (repo,))
                    db.execute("UPDATE repos SET meta=? WHERE repo=?", (json.dumps(meta), repo))
                    if not summaries_allowed(meta) and not meta.get("local"):
                        # Only clear public summaries. Keep locally verified headers.
                        db.execute("UPDATE entries SET description='' WHERE repo=? AND version=''", (repo,))
                    db.executemany("""UPDATE entries SET name=?, description=?, category=?
                        WHERE id=? AND description=''""",
                        ((name, desc, kind, uid) for uid, _, path, name, desc, kind, _ in entries
                         if desc or name != (path.split("/")[-2] if "/" in path else repo.split("/")[-1])))
                    continue
            db.execute("DELETE FROM repos WHERE repo=?", (repo,))
            db.execute("INSERT INTO repos VALUES (?,?,?)", (repo, json.dumps(meta), "{}"))
            db.executemany("INSERT INTO entries VALUES (?,?,?,?,?,?,?)", entries)
        for old in previous.values():
            if old.get("shared") and not old.get("local"):
                db.execute("DELETE FROM repos WHERE repo=?", (old["repo"],))
        if cancel.is_set():
            raise HTTPException(409, "已停止同步，保留上次目录。")
        db.execute("INSERT OR REPLACE INTO prefs VALUES ('snapshot',?)", (json.dumps(info),))


def fetch(repo, name, limit, token):
    # No user-supplied domain, arbitrary paths, query parameters or redirects.
    # Only an unreachable raw host falls back to the authenticated API.
    check(REPO.fullmatch(repo) and github.repository(repo) == repo)
    try:
        return github.get(f"{repo}/main/data/{name}", raw=True, limit=limit)
    except HTTPException as exc:
        if exc.status_code not in (403, 404, 502, 504):
            raise
    if token:
        github.public_repo(repo, token)
    return github.get(f"repos/{repo}/contents/data/{name}", token, params={"ref": "main"}, blob=True, limit=limit)


def synchronize(index, repo, token, cancel, *, bundle=None):
    def read(name, limit):
        if bundle is None:
            return fetch(repo, name, limit, token)
        with (bundle / name).open("rb") as stream:
            return stream.read(limit + 1)

    prior = index.pref("snapshot", {})
    info = manifest(read("manifest.json", 4096))
    info["repo"] = repo
    if cancel.is_set():
        raise HTTPException(409, "已停止同步。")
    if prior:
        same_source = prior["repo"].lower() == repo.lower()
        if prior["sha256"] == info["sha256"]:
            # Pre-hourly YY stored only the content hash and total. Bootstrap
            # the missing counts once from a matching local archive. Counting
            # the live SQLite entries would also count user imports.
            if bundle is not None and any(k not in prior for k in ("packages", "described")):
                unpack(info, read("catalog.json.gz", info["bytes"]))
            # Progress is separate from the immutable contents of the archive.
            # An older embedded manifest must not regress a newer check.
            for key in ("bytes", "count", "generatedAt", "packages", "described"):
                if key in prior:
                    check(info.setdefault(key, prior[key]) == prior[key])
            if "visible" in prior:
                info.setdefault("visible", prior["visible"])
            if same_source and prior.get("checkedAt") and (
                    not info.get("checkedAt") or timestamp(info["checkedAt"]) < timestamp(prior["checkedAt"])):
                return prior, False
            if info != prior:
                index.save("snapshot", info)
            return info, False
        if (bundle is not None or same_source) and timestamp(info["generatedAt"]) <= timestamp(prior["generatedAt"]):
            return prior, False
    apply(index, info, read("catalog.json.gz", info["bytes"]), cancel)
    return info, True
