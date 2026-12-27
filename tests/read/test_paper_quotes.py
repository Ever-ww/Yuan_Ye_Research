"""Offline quotation checks using synthetic text layers, never the user's library."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pypdf import PageObject, PdfWriter
from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, NumberObject

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read.paper_quotes import verify_quotes  # noqa: E402


class PaperQuotes(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "paper.pdf"

    def pdf(self, *pages, encrypted=False):
        writer = PdfWriter()
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
            NameObject("/Encoding"): DictionaryObject({
                NameObject("/BaseEncoding"): NameObject("/WinAnsiEncoding"),
                NameObject("/Differences"): ArrayObject([NumberObject(64), NameObject("/fi")]),
            }),
        })
        for rows in pages:
            page = writer.add_blank_page(width=612, height=792)
            page["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F1"): font})
            if isinstance(rows, str):
                rows = [(20, 750 - 14*i, line) for i, line in enumerate(rows.splitlines())]
            commands = [f"BT /F1 10 Tf {x} {y} Td <{line.encode('cp1252').hex()}> Tj ET" for x, y, line in rows]
            stream = DecodedStreamObject()
            stream.set_data("\n".join(commands).encode())
            page[NameObject("/Contents")] = stream
        if encrypted:
            writer.encrypt("fixture")
        writer.write(self.path)

    def test_every_quote_must_match_the_specified_physical_page(self):
        self.pdf("We applied the new model to test data.", "Results were stable under noise.")
        before = self.path.read_bytes()
        good = [(2, "Results were stable"), (1, "applied the new model"), (2, "stable under noise.")]
        with patch.object(PageObject, "extract_text", autospec=True, side_effect=PageObject.extract_text) as extract:
            self.assertIsNone(verify_quotes(self.path, good))
            self.assertEqual(extract.call_count, 2)
        self.assertEqual(verify_quotes(self.path, good + [(1, "Results were stable")]), (1, "mismatch"))
        self.assertEqual(verify_quotes(self.path, [(1, "test data. Results were stable")]), (1, "mismatch"))
        self.assertEqual(before, self.path.read_bytes())

    def test_spaces_ligatures_and_wrapped_words_are_typographic_only(self):
        self.pdf("A    data-\ndriven classi-\n@er requires  less memory.\nThe data-driven score improved.")
        self.assertIsNone(verify_quotes(self.path, [
            (1, "A data-driven classifier requires less memory."),
            (1, "A data-\ndriven classi-\nfier requires less memory."),
            (1, "classiﬁer requires\tless\u00a0memory."),
            (1, "The data-driven score improved."),
        ]))
        self.assertEqual(verify_quotes(self.path, [(1, "The datadriven score improved.")]), (1, "mismatch"))

    def test_no_rewrites_subwords_changed_units_or_partial_numbers(self):
        self.pdf("The measured gain was -12.5% over baseline.\nThe area was 24 cm² per sample.\n"
                 "We observed a robust increase, but only in a small group.")
        self.assertIsNone(verify_quotes(self.path, [(1, "The measured gain was -12.5% over baseline."),
                                                   (1, "The area was 24 cm² per sample.")]))
        for changed in ("measured gain was 12.5%", "measured gain was -12", "measured gain was -12.5",
                        "12.5% over baseline.", "5% over baseline.", "2.5% over baseline.",
                        "The area was 24 cm2", "The area was 24", "The area was 24 mm²",
                        "observed a robust increase, but only in a small gro", "served a robust increase",
                        "we observed a robust increase", "We observed an increase", "We observed a robust increase.",
                        "We observed a robust increase in a small group.", "   "):
            with self.subTest(quote=changed):
                self.assertEqual(verify_quotes(self.path, [(1, changed)]), (1, "mismatch"))

    def test_two_columns_do_not_get_spliced_together(self):
        self.pdf([
            (25, 700, "We introduce a new method"), (315, 700, "Our results are consistent"),
            (25, 686, "for verifying quotations."), (315, 686, "with earlier findings."),
        ])
        self.assertIsNone(verify_quotes(self.path, [
            (1, "We introduce a new method for verifying quotations."),
            (1, "Our results are consistent with earlier findings."),
        ]))
        self.assertEqual(verify_quotes(self.path, [(1, "a new method Our results are consistent")]), (1, "mismatch"))

    def test_plain_fallback_preserves_literal_formula_and_checks_all_quotes(self):
        self.pdf("We fit f(x) = a + b. Results were stable.")
        original = PageObject.extract_text

        def extract(page, **kwargs):
            if kwargs.get("extraction_mode") == "layout":
                raise ValueError("layout unavailable")
            return original(page)

        with patch.object(PageObject, "extract_text", autospec=True, side_effect=extract) as calls:
            self.assertIsNone(verify_quotes(self.path, [(1, "We fit f(x) = a + b."), (1, "Results were stable.")]))
            self.assertEqual(calls.call_count, 2)
            self.assertEqual(verify_quotes(self.path, [(1, "We fit .* Results were stable.")]), (1, "mismatch"))

    def test_missing_blank_encrypted_and_invalid_pages_fail_closed(self):
        request = [(1, "This text was never in the PDF.")]
        self.assertEqual(verify_quotes(self.path, request), (1, "unreadable"))
        self.pdf("", "Readable page for testing.")
        for number in (0, 1, 3):
            self.assertEqual(verify_quotes(self.path, [(number, request[0][1])]), (number, "unreadable"))
        self.pdf("This text was never in the PDF.", encrypted=True)
        self.assertEqual(verify_quotes(self.path, request), (1, "unreadable"))
