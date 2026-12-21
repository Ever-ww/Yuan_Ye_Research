"""Repository license fallback should never turn a partial signal into permission."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend' / 'src'))
from skills.license_check import check_repository, summaries_allowed


class RepositoryLicenseTests(unittest.TestCase):
    def test_independent_scope_and_readme(self):
        files = {"child/LICENSE": "MIT", "README.md": "## License\nCC BY-NC 4.0"}
        proof = check_repository(files, files.get)
        self.assertEqual(proof, dict(license="CC-BY-NC-4.0", licensePath="README.md", licenseStatus="identified"))
        self.assertFalse(summaries_allowed(proof))
        self.assertEqual(check_repository(["child/LICENSE"], files.get)["licenseStatus"], "unknown")

    def test_conflicts_and_nonstandard_evidence(self):
        for files in ({"LICENSE": "MIT", "COPYING": "Apache-2.0"},
                      {"LICENSE": "MIT\nAdditional terms\nSpecial terms"},
                      {"LICENCE.md": "See our contract", "README.md": "License: MIT"},
                      {"LICENSE": "MIT", "LICENSE-commercial": "Private"},
                      {"README.md": "License: Custom", "package.json": '{"license":"MIT"}'},
                      {"LICENSE": None}):
            result = check_repository(files, files.get, "MIT")
            self.assertEqual((result["license"], result["licenseStatus"]), ("", "review"))
            self.assertFalse(summaries_allowed(result))

    def test_restricted_titles(self):
        for text, code in (("Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)",
                            "CC-BY-NC-SA-4.0"),
                           ("# PolyForm Noncommercial License 1.0.0", "PolyForm-Noncommercial-1.0.0")):
            result = check_repository(["LICENSE"], lambda path: text)
            self.assertEqual(result["license"], code)
            self.assertFalse(summaries_allowed(result))
