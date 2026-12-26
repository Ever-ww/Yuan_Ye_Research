"""Local paper recognition on synthetic PDF pages. No network or user library."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.paper_extract import extract_front_page  # noqa: E402


CONFERENCE = "Published as a conference paper at ICLR 2024"
SUMMARY = "We compare several approaches and report the results."


class FrontPage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.file = Path(temp.name) / "paper.pdf"

    def pdf(self, *pages, metadata=None):
        writer = PdfWriter()
        if metadata:
            writer.add_metadata(metadata)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        for rows in pages:
            page = writer.add_blank_page(width=612, height=792)
            page["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F1"): font})
            if isinstance(rows, str):
                rows = [(20, 750 - 14*i, line) for i, line in enumerate(rows.splitlines())]
            content = DecodedStreamObject()
            commands = [f"BT /F1 10 Tf {x} {y} Td <{line.encode().hex()}> Tj ET" for x, y, line in rows]
            content.set_data("\n".join(commands).encode())
            page[NameObject("/Contents")] = content
        writer.write(self.file)
        return extract_front_page(self.file)

    def test_conference_banner_abstract_and_chart_before_introduction(self):
        fields = self.pdf([
            (20, 760, CONFERENCE), (60, 710, "A title"), (100, 675, "ABSTRACT"),
            (30, 647, "We compare several approa-"), (30, 634, "ches and report the results."),
            (30, 550, "First series  2.3  7.4"), (30, 535, "Second series  2.8  7.9"),
            (20, 520, "Figure 1. A caption."), (20, 480, "1 I NTRODUCTION"), (20, 460, "Other material."),
        ])
        self.assertEqual(fields, {"publication": "ICLR", "year": "2024", "abstract": SUMMARY})

    def test_journal_without_guessing_from_title_or_copyright(self):
        self.assertEqual(self.pdf("Journal: Example Journal\nCopyright 2021"), {"publication": "Example Journal"})
        self.assertEqual(self.pdf("Example Journal 23 (2023) 42-49"), {"publication": "Example Journal", "year": "2023"})
        self.assertEqual(self.pdf("ICLR 2024\nCopyright 2024\nDOI:10.1234/2024.1",
                                  metadata={"/CreationDate": "D:20240101", "/Subject": SUMMARY}), {})
        self.assertEqual(self.pdf(f"{CONFERENCE}\nJournal: Something Else"), {})
        self.assertEqual(self.pdf("Journal: https://example.com/my-paper"), {})

    def test_abstract_beside_other_column_in_same_rows(self):
        self.assertEqual(self.pdf([
            (30, 715, "Abstract"), (310, 715, "1 Introduction"),
            (20, 700, "We compare several approaches"), (310, 700, "Text from the other column"),
            (20, 685, "and report the results."), (310, 685, "includes additional details."),
            (20, 670, "Index Terms: metrics, benchmarks"),
        ]), {"abstract": SUMMARY})

    def test_letter_spaced_headings(self):
        self.assertEqual(self.pdf(f"A B S T R A C T\n{SUMMARY}\nK E Y W O R D S\nA phrase."),
                         {"abstract": SUMMARY})

    def test_chinese_layout_and_keywords(self):
        # Simulate the decoded text layer independently of the machine's installed fonts.
        summary = "本文介绍了一种新的分析方法，并在多个公开数据集上验证其有效性。"
        self.file.touch()
        with patch("read.paper_extract.PdfReader") as reader:
            page = reader.return_value.pages[0]
            page.extract_text.return_value = (
                f"期刊：计算机学报\n【摘 要】{summary[:16]}\n{summary[16:]}\n【关键词】模型\n一、引言\n正文。"
            )
            self.assertEqual(extract_front_page(self.file), {"publication": "计算机学报", "abstract": summary})

    def test_preprints_keep_summary_but_do_not_supply_publication(self):
        for label in ("arXiv:2312.12345v2", "Preprint submitted to Example Journal", "Under Review",
                      "DOI: 10.48550/arXiv.2312.12345", "https://doi.org/10.1101/2023.01.01.123456"):
            with self.subTest(label=label):
                self.assertEqual(self.pdf(f"{CONFERENCE}\n{label}\nAbstract: {SUMMARY}\n1. Introduction"),
                                 {"abstract": SUMMARY})
        self.assertEqual(self.pdf(f"{CONFERENCE}\nAbstract\n{SUMMARY}", metadata={"/DOI": "10.2139/ssrn.12345"}),
                         {"abstract": SUMMARY})

    def test_ignore_references_later_pages_and_incomplete_abstracts(self):
        for text in ("References", "4. Bibliography", "1 Introduction", "I. INTRODUCTION"):
            with self.subTest(text=text):
                self.assertEqual(self.pdf(f"{text}\n{CONFERENCE}\nAbstract\n{SUMMARY}"), {})
        self.assertEqual(self.pdf("First page", f"{CONFERENCE}\nAbstract\n{SUMMARY}"), {})
        self.assertEqual(self.pdf("Abstract algebra in practice\nAn article title."), {})
        self.assertEqual(self.pdf("Abstract\nThis unfinished paragraph continues on"), {})
        self.assertEqual(self.pdf(f"Abstract\n{SUMMARY}\nReferences\n{CONFERENCE}"), {"abstract": SUMMARY})

    def test_missing_blank_and_protected_pdf_are_optional(self):
        self.assertEqual(extract_front_page(self.file), {})
        self.assertEqual(self.pdf(""), {})
        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        writer.encrypt("example")
        writer.write(self.file)
        self.assertEqual(extract_front_page(self.file), {})
