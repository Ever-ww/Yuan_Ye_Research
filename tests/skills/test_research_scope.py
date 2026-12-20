"""Selection and migration for public and user-maintained indexes."""
import gzip
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import snapshot
from skills.catalog import Catalog
from skills.research_scope import select_skills


def entry(path, desc=""):
    return dict(path=path + "/SKILL.md", name=path.split("/")[-1], description=desc)


def feed(records, scope=None, day=1):
    date = f"2026-01-{day:02d}T00:00:00Z"
    row = dict(repo="example/app", stars=6, forks=0, branch="main", updatedAt="2026-01-01T00:00:00Z",
               commit="c"*40, license="", description="General assistant", topics=["ai"], archived=False,
               skills=records)
    if scope:
        row["scope"] = scope
    data = gzip.compress(json.dumps(dict(schema=1, generatedAt=date, repos=[row])).encode())
    return dict(sha256=hashlib.sha256(data).hexdigest(), bytes=len(data), count=len(records),
                generatedAt=date, repo=snapshot.PUBLIC_REPO), data


class Curation(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.catalog = Catalog(Path(root.name))
        self.addCleanup(self.catalog.close)
        self.index = self.catalog.index
        self.rows = [entry("skills/research/arxiv"), entry("skills/research/rss-feeds"),
                     entry("skills/finance/company-value"), entry("examples/arxiv")]
        self.cancel = threading.Event()

    def members(self):
        with self.index.db() as db:
            return [dict(r) for r in db.execute("SELECT * FROM entries WHERE repo='example/app' ORDER BY path")]

    def test_no_blanket_grants_from_owner_tag_or_research_folder(self):
        meta = dict(repo="AcademicResearch/app", topics=["latex","agent-skills"], description="Agent toolkit")
        self.assertEqual(select_skills(meta, self.rows), ("research", self.rows[:1]))
        desc = entry("skills/reader", "Summarize academic literature for review.")
        self.assertEqual(select_skills(meta, [desc]), ("research", [desc]))
        self.assertEqual(select_skills(dict(repo="other/scientific-skills"), self.rows[:3]), ("full", self.rows[:3]))
        self.assertEqual(select_skills(dict(repo="other/marketing-skills"), self.rows[1:]), ("research", []))

    def test_scope_cannot_expand_with_unchanged_commit_and_cached_entries(self):
        info, data = feed(self.rows, "full")
        snapshot.apply(self.index, info, data, self.cancel)
        with self.index.db() as db:
            db.execute("UPDATE entries SET version='verified',description='Cached' WHERE repo='example/app'")
        info, data = feed([self.rows[0], entry("skills/saelens")], "research", 2)
        snapshot.apply(self.index, info, data, self.cancel)
        shared, new = self.members()
        self.assertEqual((shared["name"], shared["version"], shared["description"]), ("arxiv","verified","Cached"))
        self.assertEqual(new["name"], "saelens")
        self.assertEqual(self.index.members(shared["id"])["skills"][0]["path"], shared["path"])
        with self.index.db() as db:
            self.assertEqual(json.loads(db.execute("SELECT meta FROM repos WHERE repo='example/app'").fetchone()[0])["scope"], "research")

    def test_legacy_public_and_private_feed_are_distinct(self):
        info, data = feed(self.rows)
        original = dict(info)
        snapshot.apply(self.index, info, data, self.cancel)
        self.assertEqual([row["name"] for row in self.members()], ["arxiv"])
        self.assertEqual(info["count"], 4)
        self.assertEqual(self.catalog.public_config()["catalogCount"], 1)
        original["schema"] = 1
        with patch.object(snapshot, "fetch", return_value=json.dumps(original).encode()) as get:
            _, changed = snapshot.synchronize(self.index, snapshot.PUBLIC_REPO, "", self.cancel)
            self.assertFalse(changed)
            get.assert_called_once()
        self.assertEqual(self.catalog.public_config()["catalogCount"], 1)
        custom, data = feed(self.rows)
        custom["repo"] = "other/custom"
        snapshot.apply(self.index, custom, data, self.cancel)
        self.assertEqual(len(self.members()), 4)

    def test_migrates_unannotated_legacy_cache_only_once(self):
        info, data = feed(self.rows, "full")
        snapshot.apply(self.index, info, data, self.cancel)
        with self.index.db() as db:
            db.execute("UPDATE repos SET meta=json_remove(meta,'$.scope') WHERE repo='example/app'")
        for _ in range(2):
            snapshot.narrow_legacy(self.index)
            self.assertEqual([row["name"] for row in self.members()], ["arxiv"])
            self.assertEqual(self.catalog.public_config()["catalogCount"], 1)

    def test_unrecognized_scope_preserves_prior_data(self):
        snapshot.apply(self.index, *feed(self.rows), self.cancel)
        with self.assertRaises(snapshot.HTTPException):
            snapshot.apply(self.index, *feed(self.rows, "all", 2), self.cancel)
        self.assertEqual(len(self.members()), 1)
