"""The marketplace index never contains installed skills or user credentials."""
import hashlib
import json
import re
import sqlite3
import time
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import HTTPException

from yy.skill_licenses import canonical_license
from yy.skill_sources import Source

from . import github
from .license_check import check_repository
from .research_scope import select_skills
from .search import Search, research_rank


# Explicit starting points, not fabricated ratings or a synthetic GitHub snapshot.
SEEDS = (
    ("Imbad0202/academic-research-skills", "academic-pipeline/SKILL.md", "Academic Research",
     "文献检索", "从文献调研到论文撰写与同行评审。"),
    ("PM-Shawn/tikz-scientific-figures", "SKILL.md", "TikZ Scientific Figures",
     "科研绘图", "用 TikZ 和 PGFPlots 绘制可编辑的论文图表。"),
    ("K-Dense-AI/scientific-agent-skills", "skills/scientific-writing/SKILL.md", "Scientific Writing",
     "论文写作", "优化论文结构、学术表达与引文格式。"),
    ("Listen-Sun/ieee-latex-writer", "SKILL.md", "IEEE LaTeX 论文写作",
     "LaTeX 排版", "按 IEEE 模板排版，检查引用与格式。"),
    ("Orchestra-Research/AI-Research-SKILLs", "20-ml-paper-writing/ml-paper-writing/SKILL.md", "ML Paper Writing",
     "论文写作", "撰写机器学习论文，整理实验与结果。"),
    ("K-Dense-AI/scientific-agent-skills", "skills/scientific-visualization/SKILL.md", "Scientific Visualization",
     "科研绘图", "用 Python 绘制科研图表。"),
    ("xu0106/latex-paper-writer-skill", "latex-paper-writer/SKILL.md", "LaTeX 模板写作",
     "LaTeX 排版", "沿用论文模板撰写章节，将 Markdown 草稿转为 LaTeX。"),
)

# Transparent, local topic hints; these never send descriptions to an LLM.
HINTS = {
    "科研绘图": "tikz|pgfplots|plotting|matplotlib|seaborn|scientific.figures?|visualiz|图表|绘图",
    "同行评审": "peer.review|reviewer",
    "论文修订": "rebuttal|revis|proofread|polish",
    "文献检索": "literature|arxiv|pubmed|paper.search|paper.lookup|scholar|research.search",
    "引用管理": "citation|bibliogra|bibtex|zotero",
    "论文阅读": "paper.read|pdf|paper.analy|summariz",
    "论文写作": "writing|paper.writer|manuscript|draft",
    "LaTeX 排版": "latex|typeset|overleaf",
    "统计分析": "statistic|regression|p.value|bayes",
    "数据分析": "data.analy|pandas|data.process|dataset|numpy|spreadsheet",
    "数学推导": "math|theorem|equation|sympy",
    "实验设计": "experimental.design|ablation|design.of.experiments",
    "深度学习": "deep.learning|neural|pytorch|transformer|tensorflow",
    "机器学习": "machine.learning|model.training|scikit|sklearn",
    "知识管理": "obsidian|knowledge|wiki|notebook",
    "科研自动化": "workflow|pipeline|automation",
    "代码实现": "python|coding|implementation|javascript",
}


def category(*fields):
    for field in fields:
        for name, patterns in HINTS.items():
            if name in field or re.search(patterns, field, re.I):
                return name
    return "其他"


def identifier(repo, path):
    return hashlib.sha256(f"{repo.lower()}/{path}".encode()).hexdigest()[:32]


def entry(source, path, version, text=""):
    path_name = path.split("/")[-2] if "/" in path else source.repo.split("/")[-1]
    header = text.split("\n---", 1)[0][:8192] if text.startswith("---") else ""
    name = re.search(r"^name:[ \t]*['\"]?([A-Za-z0-9_.-]+)", header, re.M)
    desc = re.search(r"^description:[ \t]*(.*(?:\n[ \t]+.*)*)", header, re.M)
    title = name[1][:120] if name else path_name
    description = " ".join(desc[1].strip(" |>-'\n\"").split())[:400] if desc else ""
    kind = category(title, description)
    for repo, file, _, tag, summary in SEEDS:
        if repo.lower() == source.repo.lower() and path == file:
            description, kind = summary, tag
    return title, description, kind, version


def _license_info(meta):
    """Normalize old cache rows without turning conflicting evidence into a grant."""
    review = meta.get("licenseStatus") == "review"
    code = "" if review else canonical_license(meta.get("license"))
    status = "review" if review else "identified" if code else "unknown"
    return dict(license=code, licenseStatus=status, licensePath=meta.get("licensePath") or "")


def _merge_license(previous, new):
    """Only compare observations from the same immutable commit."""
    old, current = _license_info(previous), _license_info(new)
    if old["licenseStatus"] == "review" or current["licenseStatus"] == "unknown":
        return old
    if current["licenseStatus"] == "review" or not old["license"]:
        return current
    if current["license"] != old["license"]:
        return dict(license="", licenseStatus="review", licensePath=old["licensePath"] or current["licensePath"])
    return old if old["licensePath"] else current


def meta_from(item, commit):
    repo = github.repository(item["full_name"])
    api = item.get("license")
    code = canonical_license(api.get("spdx_id") if isinstance(api, dict) else api)
    return dict(repo=repo, url=f"https://github.com/{repo}", branch=item["default_branch"], commit=commit,
                stars=item.get("stargazers_count"), forks=item.get("forks_count"), seed=False,
                updatedAt=item.get("pushed_at") or "", archived=bool(item.get("archived")),
                license=code, licenseStatus="identified" if code else "unknown", licensePath="",
                topics=item.get("topics") or [], repoDescription=(item.get("description") or "")[:400])


def card(row):
    meta = json.loads(row["meta"])
    meta.update(_license_info(meta))
    meta["stale"] = bool(meta["updatedAt"] and meta["updatedAt"] <
                         (datetime.now(timezone.utc) - timedelta(days=365)).isoformat())
    return dict(meta, id=row["id"], name=row["name"], description=row["description"] or meta["repoDescription"],
                path=row["path"], category=row["category"], version=row["version"])


class Index:
    def __init__(self, root):
        root.mkdir(exist_ok=True, parents=True)
        self.path = root / "catalog.sqlite3"
        self.raw_retry = 0
        with self.db() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS repos(repo TEXT PRIMARY KEY COLLATE NOCASE, meta TEXT, tree TEXT);
                CREATE TABLE IF NOT EXISTS entries(
                    id TEXT PRIMARY KEY, repo TEXT COLLATE NOCASE REFERENCES repos(repo) ON DELETE CASCADE,
                    path TEXT, name TEXT, description TEXT, category TEXT, version TEXT);
                CREATE INDEX IF NOT EXISTS by_repo ON entries(repo);
                CREATE TABLE IF NOT EXISTS documents(sha TEXT PRIMARY KEY, body TEXT);
                CREATE TABLE IF NOT EXISTS previews(
                    repo TEXT COLLATE NOCASE REFERENCES repos(repo) ON DELETE CASCADE,
                    revision TEXT, requested TEXT, path TEXT,
                    sha TEXT REFERENCES documents(sha) ON DELETE CASCADE,
                    PRIMARY KEY(repo, revision, requested));
                CREATE TABLE IF NOT EXISTS attachments(
                    id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
                    revision TEXT, tree TEXT);
                CREATE TABLE IF NOT EXISTS pending(repo TEXT PRIMARY KEY COLLATE NOCASE);
            """)
            if not db.execute("SELECT 1 FROM prefs WHERE key='seeded'").fetchone():
                for repo, path, name, group, desc in SEEDS:
                    seed = dict(repo=repo, url=f"https://github.com/{repo}", seed=True, stars=None, forks=None,
                                updatedAt="", archived=False, license="", topics=[], branch="HEAD", commit="",
                                repoDescription="")
                    db.execute("INSERT OR IGNORE INTO repos VALUES(?,?,?)", (repo, json.dumps(seed), "{}"))
                    db.execute("INSERT OR IGNORE INTO entries VALUES(?,?,?,?,?,?,?)",
                               (identifier(repo, path), repo, path, name, desc, group, ""))
                db.execute("INSERT INTO prefs VALUES('seeded','1')")

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.path, timeout=8)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            yield db

    def pref(self, key, default=None):
        with self.db() as db:
            row = db.execute("SELECT value FROM prefs WHERE key=?", (key,)).fetchone()
            return json.loads(row[0]) if row else default

    def save(self, key, value):
        with self.db() as db:
            db.execute("INSERT OR REPLACE INTO prefs VALUES(?,?)", (key, json.dumps(value)))

    def search(self, q, category, topic, repos, sort, page, size, *, grouped=False):
        filters, args = [], []
        if category and category != "全部":
            filters.append("category=?")
            args.append(category)
        if repos:
            filters.append(f"entries.repo IN ({','.join('?' for _ in repos)})")
            args.extend(repos)
        if topic:
            filters.append("EXISTS(SELECT 1 FROM json_each(meta,'$.topics') WHERE value=?)")
            args.append(topic.lower())
        search = Search(q) if q.strip() else None
        where = " WHERE " + " AND ".join(filters) if filters else ""
        rank = """skill_score(name,path,category,description,entries.repo,
                              json_extract(meta,'$.repoDescription'),json_extract(meta,'$.topics'))""" if search else "1"
        # LIMIT -1 returns all rows while preventing SQLite from flattening
        # this CTE and recomputing each score for the count and ranking.
        query = f"""WITH ranked AS (
            SELECT entries.rowid row_id, entries.repo, path='SKILL.md' is_root,
                {rank} score
            FROM entries JOIN repos USING(repo){where} LIMIT -1
        )"""
        # Match each skill first. A repository's place in the results is set
        # by its strongest match, independent of how many skills it contains.
        matches = "SELECT row_id, score FROM ranked WHERE score>0"
        if grouped:
            matches = """SELECT row_id, score FROM (
                SELECT row_id, score, row_number() OVER (
                    PARTITION BY repo ORDER BY score DESC, is_root DESC, row_id) position
                FROM ranked WHERE score>0
            ) WHERE position=1"""
        order = "json_extract(meta,'$.stars') DESC"
        if sort == "updated":
            order = "json_extract(meta,'$.updatedAt') DESC"
        elif sort in ("research", "relevance"):
            order = ("score DESC, research_rank(meta) DESC, " if sort == "relevance"
                     else "research_rank(meta) DESC, score DESC, ") + order
            if repos and sort == "relevance":
                order = "instr(?,','||lower(repo)||','), " + order
        with self.db() as db:
            db.execute("BEGIN")
            if sort in ("research", "relevance"):
                db.create_function("research_rank", 1, research_rank, deterministic=True)
            if search:
                db.create_function("skill_score", 7, search.score, deterministic=True)
            if repos and sort == "relevance":
                args.append("," + ",".join(repos).lower() + ",")
            # Share the scored matches between the count and the page. Keep
            # large repository payloads out of the ranking windows.
            rows = db.execute(query + f""", matched AS ({matches}), ordered AS (
                SELECT row_id, ROW_NUMBER() OVER (ORDER BY {order},row_id) position
                FROM matched JOIN entries ON entries.rowid=row_id JOIN repos USING(repo)
            )
            SELECT total,id,meta,name,path,category,description,version
            FROM (SELECT COUNT(*) total FROM matched)
            LEFT JOIN ordered ON position>? AND position<=?
            LEFT JOIN entries ON entries.rowid=row_id LEFT JOIN repos USING(repo)
            ORDER BY position""", (*args, (page-1)*size, page*size)).fetchall()
            count = rows[0]["total"]
            items = [card(row) for row in rows if row["id"] is not None]
            if search:
                for item, row in zip(items, rows):
                    _, item["matchedTerms"] = search.match(row["name"], row["path"], row["category"],
                                                          row["description"], item["repo"],
                                                          item["repoDescription"], json.dumps(item["topics"]))
            if grouped and items:
                # The package inventory includes nonmatching siblings. Restrict
                # this second read to the page, in the same SQLite snapshot.
                page_items = {item["repo"].lower(): item for item in items}
                marks = ",".join("?" for _ in page_items)
                for row in db.execute(f"""SELECT repo,json_group_array(path) paths,
                        json_group_array(DISTINCT category) categories FROM entries
                        WHERE repo IN ({marks}) GROUP BY repo""", tuple(page_items)):
                    paths = json.loads(row["paths"])
                    page_items[row["repo"].lower()].update(
                        paths=paths, skillCount=len(paths), categories=json.loads(row["categories"]))
            return dict(items=items, total=count, page=page, size=size)

    def document(self, source, path, token):
        sha, size = source.tree[path]
        if size > github.MAX_DOC:
            raise HTTPException(413, "文件过大，请到 GitHub 查看。")
        with self.db() as db:
            cached = db.execute("SELECT body FROM documents WHERE sha=?", (sha,)).fetchone()
        if cached:
            return cached[0]
        if self.raw_retry <= time.monotonic():
            try:
                body = github.content(source, path)
            except HTTPException as exc:
                if exc.status_code not in (403, 404, 502, 504):
                    raise
                if exc.status_code != 404:
                    self.raw_retry = time.monotonic() + 300
                body = github.content(source, path, via_api=True, token=token)
        else:
            body = github.content(source, path, via_api=True, token=token)
        if body is not None:
            with self.db() as db:
                db.execute("INSERT OR IGNORE INTO documents VALUES(?,?)", (sha, body))
        return body

    def _preview_document(self, item, path, token):
        """Map an immutable repository path to the ordinary verified blob cache."""
        repo, commit = item["repo"], item["commit"]
        alternate = path or item["path"].removesuffix("SKILL.md")
        with self.db() as db:
            cached = db.execute("""SELECT path,body FROM previews JOIN documents USING(sha)
                WHERE repo=? AND revision=? AND requested IN (?,?) ORDER BY requested LIMIT 1""",
                (repo, commit, path, alternate)).fetchone()
        if cached:
            return cached["path"], cached["body"]
        try:
            actual, sha, body = github.preview_document(repo, commit, path, token)
        except HTTPException as exc:
            # A package may have only a README beside the selected SKILL.md.
            if exc.status_code != 404 or path == alternate:
                raise
            path = alternate
            actual, sha, body = github.preview_document(repo, commit, path, token)
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            # A sync may have removed this member or replaced its commit during the GET.
            if not db.execute("""SELECT 1 FROM entries JOIN repos USING(repo)
                    WHERE id=? AND json_extract(meta,'$.commit')=?""", (item["id"], item["commit"])).fetchone():
                raise HTTPException(409, "仓库目录已变更，请刷新。")
            db.execute("INSERT OR IGNORE INTO documents VALUES(?,?)", (sha, body))
            db.execute("INSERT OR REPLACE INTO previews VALUES(?,?,?,?,?)", (repo, commit, path, actual, sha))
        return actual, body

    def _check_license(self, meta, src, token, loaded):
        """Use root evidence only. README/SKILL previews never require another tree request."""
        evidence = _license_info(meta)
        if evidence["licenseStatus"] == "review":
            return evidence
        if not evidence["license"] and src.tree:
            # Prefer root license files. Never fetch a README or SKILL just to fill the badge.
            paths = (p for p in src.tree if "/" not in p and
                     (p.lower().startswith(("licen", "copying")) or p.lower() == "package.json"))
            def read(path):
                # An oversized document is present but cannot be verified automatically.
                return None if src.tree[path][1] > github.MAX_DOC else self.document(src, path, token)

            try:
                evidence = check_repository(paths, read)
            except github.Throttled:
                raise
            except HTTPException:
                # A failed fetch is not evidence for a less restrictive declaration.
                # Keep this revision eligible for a later retry.
                return evidence
        if loaded:
            evidence = _merge_license(evidence, check_repository(loaded, loaded.get))
        return evidence

    def _detail_license(self, item, src, token, loaded):
        try:
            evidence = self._check_license(item, src, token, loaded)
        except github.Throttled as exc:
            item.update(github.quota_hint(self.path.parent, exc))
            return
        if evidence == _license_info(item):
            return
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT meta FROM repos WHERE repo=? AND json_extract(meta,'$.commit')=?",
                             (item["repo"], item["commit"])).fetchone()
            if not row:
                return
            current = json.loads(row["meta"])
            evidence = _merge_license(current, evidence)
            current.update(evidence)
            db.execute("UPDATE repos SET meta=? WHERE repo=?", (json.dumps(current), item["repo"]))
            item.update(evidence)

    def refresh(self, item, token, *, eager=0, cancel=None):
        """Refresh the marketplace selection without changing the pinned source tree."""
        repo = github.repository(item["full_name"])

        def reuse(previous, source=None):
            # A shared feed can advertise only selected skills from a larger
            # repository. Keep those paths even before its tree has been loaded.
            meta = {**previous, **meta_from(item, previous["commit"])}
            meta.update(_merge_license(previous, meta))
            if meta["licenseStatus"] == "unknown":
                if source is None:
                    with self.db() as db:
                        cached = db.execute("SELECT tree FROM repos WHERE repo=? AND json_extract(meta,'$.commit')=?",
                                            (repo, meta["commit"])).fetchone()
                    if not cached:
                        return 0
                    source = Source(meta["url"], meta["commit"], repo, tree=json.loads(cached["tree"]))
                meta.update(self._check_license(meta, source, token, {}))
            with self.db() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT meta FROM repos WHERE repo=? AND json_extract(meta,'$.commit')=?",
                                 (repo, previous["commit"])).fetchone()
                if not row or (cancel and cancel.is_set()):
                    return 0
                meta.update(_merge_license(json.loads(row["meta"]), meta))
                db.execute("UPDATE repos SET meta=? WHERE repo=?", (json.dumps(meta), repo))
                return db.execute("SELECT COUNT(*) FROM entries WHERE repo=?", (repo,)).fetchone()[0]

        if cancel and cancel.is_set():
            return 0
        with self.db() as db:
            row = db.execute("SELECT meta FROM repos WHERE repo=?", (repo,)).fetchone()
        previous = json.loads(row["meta"]) if row else None
        scoped = previous and previous.get("scope") in ("full", "research") and previous.get("commit")
        if (scoped and item.get("pushed_at") and
                previous["updatedAt"] == item["pushed_at"] and previous["branch"] == item["default_branch"]):
            return reuse(previous)
        src = github.snapshot(repo, item["default_branch"], token)
        if scoped and previous["commit"] == src.branch:
            # Pushing another branch can change pushed_at without changing the
            # default revision. Do not expand the curated set in that case.
            return reuse(previous, src)
        meta = meta_from(item, src.branch)
        if previous and previous.get("commit") == src.branch:
            meta.update(_merge_license(previous, meta))
        paths = [p for p in src.tree if p.rsplit("/", 1)[-1] == "SKILL.md"]
        if len(paths) > 1024:
            raise HTTPException(413, "技能数量超过单仓库限制，保留原目录。")
        candidates = []
        loaded = {}
        for path in paths:
            if cancel and cancel.is_set():
                return 0
            text = ""
            if eager > 0:
                eager -= 1
                try:
                    text = self.document(src, path, token) or ""
                    if path == "SKILL.md" and text:
                        loaded[path] = text
                except github.Throttled:
                    raise
                except HTTPException:
                    # Raw content can be unavailable while the API is reachable.
                    pass
            name, description, kind, _ = entry(src, path, "", text)
            candidates.append(dict(path=path, name=name, description=description, category=kind))
        meta["scope"], selected = select_skills(meta, candidates)
        if selected and not (cancel and cancel.is_set()):
            meta.update(self._check_license(meta, src, token, loaded))
        entries = []
        for skill in selected:
            if cancel and cancel.is_set():
                return 0
            path = skill["path"]
            try:
                _, version = src.selection(path)
            except HTTPException:
                # Keep a pointer to oversized packages for inspection. Download
                # still requires the stricter package checks in yy.skill_sources.
                version = ""
            entries.append((identifier(repo, path), repo, path, skill["name"], skill["description"],
                            skill["category"], version))
        with self.db() as db:
            if cancel and cancel.is_set():
                return 0
            db.execute("DELETE FROM repos WHERE repo=?", (repo,))
            db.execute("INSERT INTO repos VALUES(?,?,?)", (repo, json.dumps(meta), json.dumps(src.tree if entries else {})))
            db.executemany("INSERT INTO entries VALUES(?,?,?,?,?,?,?)", entries)
        return len(entries)

    def resolve(self, uid, token, *, defer_tree=False, expected=""):
        for _ in range(2):
            with self.db() as db:
                row = db.execute("SELECT entries.*, meta, tree FROM entries JOIN repos USING(repo) WHERE id=?",
                                 (uid,)).fetchone()
            if not row:
                raise HTTPException(404, "当前目录中没有这项技能，请刷新或搜索仓库名。")
            item = card(row)
            if expected and expected != item["commit"]:
                raise HTTPException(409, "目录版本已更新，请重新打开技能包。")
            if not item["seed"]:
                if item.get("shared") and row["tree"] == "{}":
                    if defer_tree:
                        # A single preview must never masquerade as the full tree.
                        return item, Source(item["url"], item["commit"], item["repo"])
                    # Public catalogs contain metadata only. Resolve the advertised
                    # public commit on demand, never trust a feed-supplied file tree.
                    github.public_repo(item["repo"], token)
                    src = github.snapshot(item["repo"], item["commit"], token)
                    if src.branch != item["commit"] or item["path"] not in src.tree:
                        raise HTTPException(409, "共享目录与仓库版本不一致，请更新目录。")
                    with self.db() as db:
                        if not db.execute("""UPDATE repos SET tree=? WHERE repo=?
                            AND json_extract(meta,'$.commit')=?""",
                            (json.dumps(src.tree), item["repo"], item["commit"])).rowcount:
                            continue
                        for entry in db.execute("SELECT path,id FROM entries WHERE repo=?", (item["repo"],)):
                            try:
                                _, version = src.selection(entry["path"])
                            except HTTPException:
                                continue
                            db.execute("UPDATE entries SET version=? WHERE id=?", (version, entry["id"]))
                            if entry["id"] == uid:
                                item["version"] = version
                    return item, src
                src = Source(item["url"], item["commit"], item["repo"], tree=json.loads(row["tree"]))
                if item["path"] not in src.tree:
                    raise HTTPException(409, "此技能路径未出现在仓库版本中，请更新目录。")
                return item, src
            self.refresh(github.public_repo(item["repo"], token), token)
        raise HTTPException(409, "仓库目录已变更，请刷新。")

    def _load_skill(self, item, src, token):
        path = item["path"]
        text = self.document(src, path, token) if src.tree else self._preview_document(item, path, token)[1]
        if text is None:
            raise HTTPException(422, "SKILL.md 需使用 UTF-8 编码。")
        title, description, group, _ = entry(src, path, item["version"], text)
        with self.db() as db:
            db.execute("""UPDATE entries SET name=?,description=?,category=? WHERE id=? AND version=?
                       AND repo IN (SELECT repo FROM repos WHERE repo=? AND json_extract(meta,'$.commit')=?)""",
                       (title, description, group, item["id"], item["version"], item["repo"], item["commit"]))
        item.update(name=title, category=group, description=description or item["description"])
        if not src.tree:
            item["filesDeferred"] = True
            return text, ["SKILL.md"]
        try:
            files, _ = src.selection(path)
        except HTTPException as exc:
            files = ["SKILL.md"]
            item["packageError"] = exc.detail
        return text, files

    def members(self, uid, q=""):
        """The indexed file list stays available while GitHub loads or is offline."""
        with self.db() as db:
            db.execute("BEGIN")
            row = db.execute("""SELECT repo,json_extract(meta,'$.commit') revision
                FROM entries JOIN repos USING(repo) WHERE id=?""", (uid,)).fetchone()
            if not row:
                raise HTTPException(404, "当前目录中没有这项技能，请刷新或搜索仓库名。")
            skills = [dict(skill) for skill in db.execute("""
                SELECT id,name,path,description,category,version FROM entries
                WHERE repo=? ORDER BY id=? DESC, path COLLATE NOCASE, path""", (row["repo"], uid))]
            if q.strip():
                # The client already has the complete manifest. Match just the
                # member fields: a repository topic must not match every file.
                search = Search(q)
                matches = [s["id"] for s in skills if search.score(
                    s["name"], s["path"], s["category"], s["description"], "", "", "")]
                return dict(commit=row["revision"], matches=matches)
            return dict(commit=row["revision"], skills=skills)

    def detail(self, uid, token, *, grouped=False, preview=None):
        if preview:
            grouped = preview == "readme"
        item, src = self.resolve(uid, token, defer_tree=bool(preview))
        skills = []
        if grouped:
            manifest = self.members(uid)
            if manifest["commit"] != item["commit"]:
                raise HTTPException(409, "仓库目录已变更，请刷新。")
            skills = manifest["skills"]
        # For collections the user chooses a file after opening the repository.
        # A broken or oversized member must not prevent browsing the others.
        text, files = "", []
        if preview == "readme":
            item["skillDeferred"] = len(skills) <= 1
        elif len(skills) <= 1:
            text, files = self._load_skill(item, src, token)
            if skills:
                skills[0].update(name=item["name"], category=item["category"], description=item["description"])
        if skills:
            item.update(skills=skills, skillCount=len(skills),
                        categories=list(dict.fromkeys(skill["category"] for skill in skills)))

        loaded = {"SKILL.md": text} if text and item["path"] == "SKILL.md" else {}
        if preview == "skill":
            self._detail_license(item, src, token, loaded)
            return dict(item, text=text, files=files, readme="", readmePath="")

        filenames = {p.lower(): p for p in src.tree}
        prefix = item["path"].removesuffix("SKILL.md")
        folders = prefix.rstrip("/").split("/") if prefix else []
        depths = range(len(folders), -1, -1)
        readme = next((filenames[key] for i in (reversed(depths) if grouped else depths)
                       for filename in ("readme.md", "readme.markdown", "readme")
                       if (key := "/".join([*folders[:i], filename]).lower()) in filenames), "")
        body = ""
        try:
            if not src.tree:
                readme, body = self._preview_document(item, "", token)
            elif readme:
                body = self.document(src, readme, token) or ""
        except HTTPException as exc:
            if exc.status_code != 404 or src.tree:
                item["readmeError"] = exc.detail
                if isinstance(exc, github.Throttled):
                    item.update(github.quota_hint(self.path.parent, exc))
        if body and "/" not in readme:
            loaded[readme] = body
        self._detail_license(item, src, token, loaded)
        return dict(item, text=text, files=files, readme=body, readmePath=readme)

    def _attachment_source(self, uid, token, commit):
        item, src = self.resolve(uid, token, expected=commit, defer_tree=True)
        if src.tree:
            return item, src
        revision, path = item["commit"], item["path"]
        with self.db() as db:
            row = db.execute("SELECT tree FROM attachments WHERE id=? AND revision=?", (uid, revision)).fetchone()
        if row:
            src.tree = json.loads(row["tree"])
            return item, src
        if token:
            github.public_repo(item["repo"], token)
        src = github.skill_tree(item["repo"], revision, path, token)
        if src.branch != revision or path not in src.tree:
            raise HTTPException(409, "技能文件与收录版本不符，请刷新。")
        # Assign files before caching to keep nested skills and their assets
        # out of the selected package. Never set repos.tree to a partial tree.
        _, version = src.selection(path)
        selected = {p: src.tree[p] for p in src.package_map(path).values()}
        with self.db() as db:
            if not db.execute("""UPDATE entries SET version=? WHERE id=? AND repo IN (
                    SELECT repo FROM repos WHERE repo=? AND json_extract(meta,'$.commit')=?)""",
                    (version, uid, item["repo"], revision)).rowcount:
                raise HTTPException(409, "目录版本已更新，请重新打开技能包。")
            db.execute("INSERT OR REPLACE INTO attachments VALUES(?,?,?)", (uid, revision, json.dumps(selected)))
        return item, src

    def files(self, uid, token, commit):
        item, src = self._attachment_source(uid, token, commit)
        files, _ = src.selection(item["path"])
        return dict(commit=item["commit"], files=files)

    def file(self, uid, path, token, *, commit=""):
        item, src = self._attachment_source(uid, token, commit)
        files = src.package_map(item["path"])
        if path not in files:
            raise HTTPException(404, "文件不属于此技能。")
        full = files[path]
        size = src.tree[full][1]
        text = self.document(src, full, token) if size <= github.MAX_DOC else None
        return dict(path=path, size=size, text=text or "", binary=text is None,
                    url=f"{item['url']}/blob/{src.branch}/{quote(full)}")
