"""Search an isolated miniature index. Never contact GitHub or modify a user's catalog."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills.index import Index, identifier
from skills.search import github_keywords


class SearchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.index = Index(Path(tmp.name))
        with self.index.db() as db:
            db.execute("DELETE FROM repos")
        self.add("demo/bundle", 4, ["competitor", "literature-review", "science/peer_review",
                                   "citation-manager", "latex-figures", "statistical-analysis",
                                   "experiment-design", "hypothesis-generation"], topics=["science"])
        self.add("demo/report", 200, ["intro"], topics=["literature-review", "science"])
        self.add("demo/academic-research-skills", 10000, ["main", "setup"])
        self.add("demo/other", 400, ["文献综述", "论文写作", "画图", "机器学习"])
        self.add("demo/plots", 10, ["figures/plotting", "bibtex", "matplotlib"])
        self.add("demo/notes", 50, ["machine-learning", "latex"])
        self.add("demo/other-research", 40, ["literature_review", "latex"], summary="Machine learning")

    def add(self, repo, stars, skills, *, topics=(), summary=""):
        meta = dict(repo=repo, branch="main", stars=stars, topics=topics, repoDescription=summary, updatedAt="")
        with self.index.db() as db:
            db.execute("INSERT INTO repos VALUES(?,?,?)", (repo, json.dumps(meta), "{}"))
            for stem in skills:
                path = stem + "/SKILL.md"
                db.execute("INSERT INTO entries VALUES(?,?,?,?,?,?,?)",
                           (identifier(repo, path), repo, path, stem.split("/")[-1], "", "其他", ""))

    def find(self, q, grouped=True, **options):
        params = dict(category="", topic="", repos=[], sort="relevance", page=1, size=50)
        return self.index.search(q, grouped=grouped, **{**params, **options})

    def test_chinese_concepts_exact_english_terms_and_normalization(self):
        for q, name in (("科研绘图", "matplotlib"), ("画图", "plotting"), ("参考文献", "citation-manager"),
                        ("参考文献", "bibtex"), ("审稿", "peer_review"), ("实验设计", "experiment-design"),
                        ("统计分析", "statistical-analysis"), ("ＬＡＴＥＸ", "latex"), ("机器学习", "machine-learning"),
                        ("MACHINE_LEARNING", "机器学习"), ("academic-writing", "论文写作")):
            with self.subTest(query=q, name=name):
                rows = self.find(q, grouped=False)["items"]
                self.assertIn(name, {r["name"] for r in rows})
        # A related tool is a one-way expansion, not an alias for all other tools.
        self.assertEqual([i["name"] for i in self.find("matplotlib", grouped=False)["items"]], ["matplotlib"])
        self.assertNotIn("hypothesis-generation", [i["name"] for i in self.find("论文写作", grouped=False)["items"]])

    def test_member_beats_generic_metadata_group_count_and_filters(self):
        for q in ("文献综述", "literature review", "LitERAtuRe-Review", "literature_review"):
            data = self.find(q, topic="science")
            self.assertEqual(data["total"], 2)
            item, body = data["items"]
            self.assertEqual(item["name"], "literature-review")
            self.assertEqual(item["matchedTerms"], ["literature review"])
            self.assertEqual(item["skillCount"], 8)
            self.assertEqual(body["repo"], "demo/report")
            self.assertEqual(self.find(q, topic="science", page=2, size=1)["items"], [body])
            self.assertEqual(self.find(q, topic="science", page=4, size=1)["total"], 2)
            self.assertEqual(self.find(q, sort="stars", topic="science")["items"][0]["repo"], "demo/report")
        self.assertEqual(self.find("参考文献", repos=["DEMO/plots"])["items"][0]["matchedTerms"], ["bibtex"])
        self.assertEqual(self.find("文献综述", category="科研绘图")["total"], 0)

    def test_scientific_figures_expand_tool_names_and_mixed_language_queries(self):
        names = ["科研绘图", "画图", "scientific-visualization", "scientific_figures", "plotting",
                 "matplotlib", "tikz", "pgfplots", "ggplot2", "plotly", "scientific-figure"]
        self.add("new/drawing", 2, names + ["unrelated"])
        self.add("new/latex", 4, ["latex-pgfplots", "latex-math"])
        for term in ("科研绘图", "画图", "scientific visualization", "scientific-figures"):
            data = self.find(term, grouped=False, repos=["new/drawing"])
            self.assertCountEqual([row["name"] for row in data["items"]], names)
            self.assertEqual(self.find(term, repos=["new/drawing"])["total"], 1)
        for term in ("LaTeX科研绘图", "LaTeX-科研绘图", "LaTeX scientific visualization"):
            rows = self.find(term, grouped=False, repos=["new/latex"])["items"]
            self.assertEqual([r["name"] for r in rows], ["latex-pgfplots"])
        for tool in ("tikz", "pgfplots", "matplotlib", "ggplot2"):
            data = self.find(tool, grouped=False, repos=["new/drawing"])
            self.assertEqual([r["name"] for r in data["items"]], [tool])

    def test_domain_terms_do_not_conflate_other_domains(self):
        pairs = {"数据清洗":"data-preprocessing", "科研示意图":"scientific-diagram",
                 "因果推断":"causal-inference", "学术海报":"latex-posters", "消融实验":"ablation",
                 "知识图谱":"knowledge-graph", "文献核验":"citation-verification",
                 "时间序列":"timeseries", "自然语言处理":"nlp", "生信分析":"bioinformatics"}
        self.add("new/tools", 3, list(pairs.values()))
        for term, name in pairs.items():
            with self.subTest(q=term):
                rows = self.find(term, grouped=False, repos=["new/tools"])["items"]
                self.assertEqual([r["name"] for r in rows], [name])
        self.add("new/data", 1, ["clean-data", "clinical-data-cleaner", "clean-code"])
        results = self.find("数据清洗", grouped=False, repos=["new/data"])
        self.assertCountEqual([row["name"] for row in results["items"]], ["clean-data", "clinical-data-cleaner"])

    def test_precise_compound_names_and_specific_constraints(self):
        def repos(q):
            return {i["repo"] for i in self.find(q)["items"]}
        self.assertEqual(repos("https://github.com/demo/academic-research-skills.git"), {"demo/academic-research-skills"})
        self.assertEqual(repos("academic-research-skills"), {"demo/academic-research-skills"})
        self.assertEqual(repos("research skills for literature reviews"), repos("文献综述"))
        self.assertEqual(repos("latex 画图"), {"demo/bundle"})
        self.assertEqual(repos("LaTeX画图"), {"demo/bundle"})
        self.assertEqual(repos("research skills for latex"), repos("latex"))
        self.assertNotIn("demo/academic-research-skills", repos("research skills for latex"))
        self.assertEqual(self.find("zzzzzz")["total"], 0)
        self.assertEqual(self.find("", page=500)["items"], [])
        self.assertEqual(self.find("' OR 1=1; --")["total"], 0)

    def test_github_queries_share_translations_but_keep_custom_terms(self):
        self.assertEqual(github_keywords("画图"), "scientific figures")
        self.assertEqual(github_keywords("文献综述"), "literature review")
        self.assertEqual(github_keywords("LaTeX 参考文献"), "latex citation")
        self.assertEqual(github_keywords("自定义术语"), "自定义术语")
        self.assertEqual(github_keywords("ML-library"), "ML-library")

    def test_specific_figure_tools_beat_generic_figure_mentions(self):
        self.add("other/LaTeX", 9000, ["paper-explain-figures"])
        self.add("other/draw", 5, ["tikz-scientific-figures"], topics=["latex"])
        order = [i["repo"] for i in self.find("LaTeX画图")["items"]]
        self.assertLess(order.index("other/draw"), order.index("other/LaTeX"))

    def test_research_first_preserves_general_tools_and_explicit_star_sort(self):
        self.add("demo/marketing", 500000, ["launch"], summary="Market research")
        data = self.find("", sort="research")
        self.assertEqual(data["items"][0]["repo"], "demo/academic-research-skills")
        by_stars = self.find("", sort="stars")
        self.assertEqual(by_stars["items"][0]["repo"], "demo/marketing")
        self.assertCountEqual([r["repo"] for r in data["items"]], [r["repo"] for r in by_stars["items"]])
        self.assertEqual(self.find("launch")["items"][0]["repo"], "demo/marketing")

    def test_incidental_latex_tag_does_not_outrank_research_purpose(self):
        self.add("demo/job-search", 80000, ["resume"], topics=["latex", "career"])
        self.add("demo/reviewer", 5, ["assess"], summary="论文同行评议")
        order = [i["repo"] for i in self.find("", sort="research")["items"]]
        for repo in ("demo/academic-research-skills", "demo/reviewer"):
            self.assertLess(order.index(repo), order.index("demo/job-search"))
        self.assertEqual(self.find("resume")["items"][0]["repo"], "demo/job-search")
        self.assertEqual(self.find("", sort="stars")["items"][0]["repo"], "demo/job-search")


if __name__ == "__main__":
    unittest.main()
