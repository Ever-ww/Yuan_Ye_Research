"""No network or imported repository code is required for license recognition."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from yy.skill_licenses import canonical_license, identify_license, is_notice_name


class LicenseRecognitionTest(unittest.TestCase):
    def test_passive_names_only(self):
        for name in ["LICENSE", "Licence.rst", "COPYING.LESSER", "AUTHORS", "copyright.txt",
                     "Notice.third_party.md", "LICENSE-MIT", "LICENSE-APACHE-2.0", "LICENSE.zh-CN.md",
                     "LICENSE-CC-BY-NC-4.0", "licence-cc-by-nc-sa-4.0.txt", "LICENSE.GPLv3"]:
            self.assertTrue(is_notice_name(name), name)
        for name in ["LICENSE.js", "LICENSE.py", "LICENSE.sh", "license.bat", "LICENSE.cmd", "LICENSE.ps1",
                     "LICENSE.exe.txt", "LICENSE.pl", "LICENSE.md.exe", "LICENSE.zh-CN.js", "LICENSE.py.md",
                     "LICENSE.txt:evil", "../LICENSE", "foo\\COPYING", "LICENSE.md ", "LİCENSE", "LICENSE\n", None]:
            self.assertFalse(is_notice_name(name), name)

    def test_canonical(self):
        for value, expected in [(" mit ", "MIT"), ("apache-2.0", "Apache-2.0"), ("BSD 3 Clause", "BSD-3-Clause"),
                                ("cc-by-nc-nd-4.0", "CC-BY-NC-ND-4.0"), ("GPLv3+", "GPL-3.0-or-later"),
                                ("AGPL-3.0-only", "AGPL-3.0-only"), ("LGPL-2.1", "LGPL-2.1")]:
            self.assertEqual(canonical_license(value), expected)
        for value in ["NOASSERTION", " none ", "Other", "NO LICENSE", "MIT AND Apache-2.0",
                      "GPL-3.0 WITH Classpath-exception-2.0", "Non-commercial MIT", "CC-BY-NC", "custom", {}, None]:
            self.assertEqual(canonical_license(value), "", value)

    def test_academic_research_skills(self):
        header = ("Copyright (c) 2026 Example\r\n\r\nThis work is licensed under the Creative Commons\r\n"
                  "Attribution-NonCommercial 4.0 International License.\r\n\r\nFull license text follows below.\r\n"
                  "==============\r\nAttribution-NonCommercial 4.0 International\r\n==============\n"
                  "Creative Commons Attribution-NonCommercial 4.0 International Public\nLicense\n"
                  "Conditions for the materials already\nlicensed under this Public License, nor are ...")
        self.assertEqual(identify_license(header), "CC-BY-NC-4.0")

    def test_creative_commons(self):
        for variant, suffix in [("", ""), ("-ShareAlike", "-SA"), ("-NoDerivatives", "-ND"),
                                ("-NonCommercial", "-NC"), ("-NonCommercial-ShareAlike", "-NC-SA"),
                                ("-NonCommercial-NoDerivatives", "-NC-ND")]:
            label = f"Creative Commons Attribution{variant} 4.0 International License."
            self.assertEqual(identify_license(label), f"CC-BY{suffix}-4.0")
        self.assertEqual(identify_license("CC0 1.0 Universal"), "CC0-1.0")
        self.assertEqual(identify_license("License: https://creativecommons.org/licenses/by-nc/4.0/", "README.md"),
                         "CC-BY-NC-4.0")

    def test_metadata(self):
        self.assertEqual(identify_license('---\nname: a\nlicense: "CC BY-NC 4.0"\n---\nExample', "dir/SKILL.md"),
                         "CC-BY-NC-4.0")
        self.assertEqual(identify_license('{"license":"MIT"}', "package.json"), "MIT")
        self.assertEqual(identify_license("---\nmetadata:\n  license: Apache-2.0\n---", "SKILL.md"), "Apache-2.0")
        self.assertEqual(identify_license('{"license":{"type":"ISC"}}', "package.json"), "ISC")
        for data in ['{"license":"MIT", "license":"GPL-3.0"}', '{"licenses":["MIT","ISC"]}',
                     '{"license":"SEE LICENSE IN LICENSE"}', '{"description":"MIT"}', 'not JSON']:
            self.assertEqual(identify_license(data, "package.json"), "")

    def test_explicit_license_declarations(self):
        for data, expected in [
            ("# License\n\nThis project is licensed under the MIT License. See LICENSE for details.", "MIT"),
            ("## License\n\n[Apache 2.0](LICENSE)", "Apache-2.0"),
            ("**License:** CC BY-NC 4.0", "CC-BY-NC-4.0"),
            ("## 许可证\n本项目采用 MIT 许可证。", "MIT"),
            ("<!-- SPDX-License-Identifier: GPL-3.0-only -->", "GPL-3.0-only"),
        ]:
            self.assertEqual(identify_license(data, "README.md"), expected, data)

    def test_license_text(self):
        self.assertEqual(identify_license("Permission is hereby granted, free of charge, to any person.\n"
                                         "The above copyright notice and this permission notice shall be included.\n"
                                         "THE SOFTWARE IS PROVIDED AS IS."), "MIT")
        self.assertEqual(identify_license("Apache License\nVersion 2.0, January 2004"), "Apache-2.0")
        self.assertEqual(identify_license("GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007", "COPYING"), "GPL-3.0")
        self.assertEqual(identify_license("SPDX-License-Identifier: GPL-3.0-only\nGNU GENERAL PUBLIC LICENSE\n"
                                         "Version 3, 29 June 2007"), "GPL-3.0-only")
        bsd = ("Redistribution and use in source and binary forms, with or without modification.\n"
               "1. Redistributions of source code must retain notices.\n2. Redistributions in binary form must reproduce.")
        self.assertEqual(identify_license(bsd), "BSD-2-Clause")
        self.assertEqual(identify_license(bsd + "\n3. Neither name may be used to endorse or promote."), "BSD-3-Clause")

    def test_ambiguous_or_restricted(self):
        for data in ["MIT\nApache-2.0", "SPDX-License-Identifier: GPL-3.0-only OR MIT",
                     "SPDX-License-Identifier: MIT\nSPDX-License-Identifier: Apache-2.0",
                     "MIT License\nNon-commercial use only", "MIT\nCommercial use requires permission.",
                     "MIT License\nYou may not use this for commercial purposes.",
                     "MIT License\n禁止用于商业用途。", "MIT\n仅供科研使用。", "MIT\nNo resale.",
                     "http://creativecommons.org/licenses/by/4.0/", "See https://opensource.org/license/mit"]:
            self.assertEqual(identify_license(data), "", data)
        for data in ["Dependencies include an Apache License, Version 2.0 project.", "[MIT](LICENSE)",
                     "Example: MIT License", "```text\nLicense: MIT\n```", "This project is not licensed under MIT"]:
            self.assertEqual(identify_license(data, "README.md"), "", data)
        self.assertEqual(identify_license("---\nlicense: MIT\nlicense: ISC\n---", "SKILL.md"), "")
        self.assertEqual(identify_license("---\ndescription: |\n  license: MIT\n---", "SKILL.md"), "")


if __name__ == "__main__":
    unittest.main()
