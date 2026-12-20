"""Local marketplace discovery against a synthetic application repository."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import github
from skills.catalog import Catalog, Sync
from skills.index import identifier, meta_from
from yy.skill_sources import Source


class LocalScopeTest(unittest.TestCase):
    repo = "NousResearch/hermes-agent"
    paper = "optional-skills/research/research-paper-writing/SKILL.md"
    arxiv = "skills/research/arxiv/SKILL.md"
    unrelated = ("optional-skills/finance/comps-analysis/SKILL.md",
                 "skills/research/competitor-news-monitor/SKILL.md")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.catalog = Catalog(Path(tmp.name))
        self.addCleanup(self.catalog.close)
        self.index = self.catalog.index
        self.item = dict(full_name=self.repo, default_branch="main", private=False, visibility="public",
                         topics=["ai-agent", "llm"], description="The agent that grows with you",
                         pushed_at="2026-12-01T01:00:00Z")
        self.src = Source(f"https://github.com/{self.repo}", "a" * 40, self.repo,
                          tree={p: ("1" * 40, 10) for p in (*self.unrelated, self.paper, self.arxiv)})

    def cards(self):
        return self.index.search("", "", "", [self.repo], "research", 1, 10, grouped=True)["items"]

    def test_keyword_search_indexes_only_research_entries_but_retains_source_tree(self):
        with patch.object(github, "search", return_value=([self.item], 1, False)), \
                patch.object(github, "snapshot", return_value=self.src), \
                patch.object(self.index, "document", return_value=""):
            self.catalog.run(Sync(query="hermes"))
            self.catalog.worker.join(3)
        self.assertFalse(self.catalog.busy)
        self.assertFalse(self.catalog.status()["errors"])
        self.assertEqual(self.catalog.status()["found"], 2)
        card, = self.cards()
        self.assertEqual(card["scope"], "research")
        self.assertCountEqual(card["paths"], [self.paper, self.arxiv])
        members = self.index.members(card["id"])["skills"]
        self.assertCountEqual([s["path"] for s in members], card["paths"])
        _, source = self.index.resolve(card["id"], "")
        self.assertEqual(set(source.tree), set(self.src.tree))
        self.assertTrue(all(s["version"] == source.selection(s["path"])[1] for s in members))
        with patch.object(github, "snapshot") as request:
            self.assertEqual(self.index.refresh(self.item, ""), 2)
            request.assert_not_called()
        self.assertEqual(self.cards()[0]["scope"], "research")

    def test_local_refresh_does_not_expand_an_unchanged_shared_selection(self):
        meta = dict(meta_from(self.item, self.src.branch), shared=True, scope="research")
        with self.index.db() as db:
            db.execute("INSERT INTO repos VALUES(?,?,?)", (self.repo, json.dumps(meta), "{}"))
            db.execute("INSERT INTO entries VALUES(?,?,?,?,?,?,?)",
                       (identifier(self.repo, self.arxiv), self.repo, self.arxiv, "arxiv", "", "文献检索", ""))
        with patch.object(github, "snapshot", return_value=self.src) as request:
            self.assertEqual(self.index.refresh(self.item, ""), 1)
            request.assert_not_called()
            changed_time = dict(self.item, pushed_at="2026-12-02T01:00:00Z", stargazers_count=99)
            self.assertEqual(self.index.refresh(changed_time, ""), 1)
            request.assert_called_once()
        card, = self.cards()
        self.assertEqual((card["scope"], card["shared"], card["stars"]), ("research", True, 99))
        self.assertEqual(card["paths"], [self.arxiv])

    def test_academic_skill_suite_preserves_supporting_skills(self):
        repo = "Imbad0202/academic-research-skills"
        source = Source(f"https://github.com/{repo}", "b" * 40, repo,
                        tree={"academic-pipeline/SKILL.md": ("1" * 40, 10), "setup/SKILL.md": ("2" * 40, 10)})
        with patch.object(github, "snapshot", return_value=source):
            count = self.index.refresh(dict(self.item, full_name=repo, description="Academic Research Skills"), "")
        self.assertEqual(count, 2)
        card, = self.index.search("", "", "", [repo], "research", 1, 10, grouped=True)["items"]
        self.assertEqual(card["scope"], "full")
        self.assertCountEqual(card["paths"], source.tree)
