"""License evidence must stay with the exact repository revision that supplied it."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from skills import github
from skills.index import Index, identifier
from yy.skill_sources import Source, fingerprint


class IndexLicenseTest(unittest.TestCase):
    repo = "example/academic-skills"
    skill = "research/SKILL.md"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.index = Index(Path(tmp.name))
        self.meta = dict(full_name=self.repo, default_branch="main", pushed_at="2026-12-01T01:00:00Z",
                         description="academic skills", license={"spdx_id": "NOASSERTION"})
        self.files = {self.skill: "---\nlicense: MIT\n---", "README.md": "License: MIT"}
        self.uid = identifier(self.repo, self.skill)
        self.loaded = []
        mock = patch.object(github, "content", side_effect=self.content)
        mock.start()
        self.addCleanup(mock.stop)

    def content(self, src, path, **options):
        self.loaded.append((src.branch, path))
        return self.files[path]

    def refresh(self, rev="a", **options):
        src = Source("https://github.com/" + self.repo, rev * 40, self.repo,
                     tree={p: (fingerprint(t.encode(), True), len(t.encode())) for p, t in self.files.items()})
        with patch.object(github, "snapshot", return_value=src):
            self.index.refresh(self.meta, "", **options)
        return self.card()

    def card(self):
        return self.index.search("", "", "", [self.repo], "research", 1, 10, grouped=True)["items"][0]

    def test_existing_evidence_survives_same_commit_only(self):
        self.files["LICENSE"] = "Creative Commons Attribution-NonCommercial 4.0 International License."
        card = self.refresh()
        self.assertEqual((card["license"], card["licenseStatus"], card["licensePath"]),
                         ("CC-BY-NC-4.0", "identified", "LICENSE"))
        self.meta["license"] = None
        self.assertEqual(self.refresh()["license"], "CC-BY-NC-4.0")
        self.meta["pushed_at"] = "2026-12-02T01:00:00Z"
        self.assertEqual(self.refresh()["licensePath"], "LICENSE")
        self.assertEqual(self.loaded, [("a" * 40, "LICENSE")])
        self.meta["pushed_at"] = "2026-12-03T01:00:00Z"
        del self.files["LICENSE"]
        card = self.refresh("b")
        self.assertEqual((card["license"], card["licenseStatus"], card["licensePath"]), ("", "unknown", ""))

    def test_no_unnecessary_document_reads(self):
        self.files.update({"LICENSE": "MIT", "research/LICENSE": "ISC"})
        self.meta["license"] = {"spdx_id": "MIT"}
        self.assertEqual(self.refresh()["license"], "MIT")
        self.assertFalse(self.loaded)

    def test_unverifiable_primary_is_review_not_an_inferred_grant(self):
        self.files["LICENSE"] = "x" * (github.MAX_DOC + 1)
        self.assertEqual(self.refresh()["licenseStatus"], "review")
        self.assertFalse(self.loaded)

    def test_package_and_already_loaded_root_skill(self):
        self.files.update({"package.json": '{"license":"ISC"}', "SKILL.md": "---\nname: academic\nlicense: MIT\n---"})
        card = self.refresh(eager=2)
        self.assertEqual((card["license"], card["licenseStatus"]), ("", "review"))
        self.assertCountEqual([p for _, p in self.loaded], [self.skill, "SKILL.md", "package.json"])

    def test_review_survives_readme_and_api_claim(self):
        self.files.update({"LICENSE": "MIT", "COPYING": "Apache-2.0"})
        self.assertEqual(self.refresh()["licenseStatus"], "review")
        detail = self.index.detail(self.uid, "", preview="readme")
        self.assertEqual((detail["licenseStatus"], detail["license"]), ("review", ""))
        self.meta["license"] = {"spdx_id": "MIT"}
        self.assertEqual(self.refresh()["licenseStatus"], "review")

    def test_root_readme_fills_the_card_only_when_requested(self):
        self.files["research/LICENSE"] = "Apache-2.0"
        self.assertEqual(self.refresh()["licenseStatus"], "unknown")
        self.assertFalse(self.loaded)
        self.index.detail(self.uid, "", preview="skill")
        self.assertEqual(self.card()["licenseStatus"], "unknown")
        result = self.index.detail(self.uid, "", preview="readme")
        self.assertEqual((result["license"], self.card()["licensePath"]), ("MIT", "README.md"))
        self.assertEqual([p for _, p in self.loaded], [self.skill, "README.md"])

    def test_conflicting_readme_never_overrides_license(self):
        self.files["LICENSE"] = "Apache-2.0"
        self.assertEqual(self.refresh()["license"], "Apache-2.0")
        result = self.index.detail(self.uid, "", preview="readme")
        self.assertEqual((result["license"], self.card()["licenseStatus"]), ("", "review"))

    def test_failed_primary_read_does_not_fall_back_to_a_claim(self):
        self.files["LICENSE"] = "custom license"
        with patch.object(self.index, "document", side_effect=HTTPException(502)):
            self.assertEqual(self.refresh()["licenseStatus"], "unknown")
        self.assertEqual(self.refresh()["licenseStatus"], "review")

    def test_stale_readme_does_not_change_a_newer_revision(self):
        self.refresh()
        def racing_read(*args):
            with self.index.db() as db:
                db.execute("UPDATE repos SET meta=json_set(meta,'$.commit',?) WHERE repo=?", ("b"*40, self.repo))
            return "License: MIT"
        with patch.object(self.index, "document", side_effect=racing_read):
            self.index.detail(self.uid, "", preview="readme")
        self.assertEqual((self.card()["commit"], self.card()["license"]), ("b"*40, ""))
