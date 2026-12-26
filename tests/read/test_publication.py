"""Test DOI recognition on generated PDFs and Crossref against synthetic responses."""

import json
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError
from urllib.request import HTTPSHandler, ProxyHandler, build_opener

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read import publication  # noqa: E402
from read.publication import PublicationError, extract_doi, normalize_doi, resolve_publication  # noqa: E402


class LocalDoi(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.file = Path(temp.name) / "paper.pdf"

    def pdf(self, *pages, metadata=None, xmp=None):
        writer = PdfWriter()
        if metadata:
            writer.add_metadata(metadata)
        if xmp:
            writer.xmp_metadata = xmp
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        for text in pages:
            page = writer.add_blank_page(width=612, height=792)
            page["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F1"): font})
            content = DecodedStreamObject()
            lines = " ".join(f"<{line.encode().hex()}> Tj T*" for line in text.splitlines())
            content.set_data(f"BT /F1 10 Tf 14 TL 20 750 Td {lines} ET".encode())
            page[NameObject("/Contents")] = content
        writer.write(self.file)
        return extract_doi(self.file)

    def test_info_and_xmp_take_priority_over_text(self):
        self.assertEqual(self.pdf("doi: 10.5678/cited", metadata={"/doi": "10.1234/Real"}), "10.1234/Real")
        xmp = b"""<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description rdf:about="" xmlns:prism="http://prismstandard.org/namespaces/basic/2.0/">
            <prism:doi>10.1234/PRISM</prism:doi>
          </rdf:Description></rdf:RDF>"""
        self.assertEqual(self.pdf("", xmp=xmp), "10.1234/PRISM")

    def test_labels_links_and_repeated_identifier(self):
        self.assertEqual(self.pdf("Digital Object Identifier 10.1109/ABC.1"), "10.1109/ABC.1")
        # Published journals can share a DOI prefix with preprint repositories.
        self.assertEqual(self.pdf("DOI:10.1101/gr.012345.1"), "10.1101/gr.012345.1")
        self.assertEqual(self.pdf("DOI: 10.1234/xyz(2025).\nhttps://doi.org/10.1234/xyz(2025)"), "10.1234/xyz(2025)")
        self.assertEqual(self.pdf("10.1234/article\n1. Introduction\nReferences\nDOI: 10.1234/cited"), "10.1234/article")

    def test_ambiguous_or_unrelated_identifiers_are_ignored(self):
        for text in ("References\ndoi:10.1234/citation", "doi:10.1234/a\nhttps://doi.org/10.1234/b",
                     "arXiv:2104.11221\ndoi:10.1234/published", "doi:10.1101/2021.01.31.123456",
                     "https://doi.org/10.48550/arXiv.2312.12345", "No known DOI"):
            with self.subTest(text=text):
                self.assertEqual(self.pdf(text, "https://doi.org/10.1234/cited"), "")
        self.assertEqual(self.pdf("", metadata={"/DOI": "10.1234/a", "/Identifier": "10.1234/b"}), "")
        self.file.unlink()
        self.assertEqual(extract_doi(self.file), "")

    def test_manual_input_is_data_not_a_url(self):
        self.assertEqual(normalize_doi(" https://dx.doi.org/10.12345%2Fabc.2 "), "10.12345/abc.2")
        self.assertEqual(normalize_doi("DOI：10.1234/XYZ"), "10.1234/XYZ")
        for bad in ("10.1000/../works", "10.1000/X?token=secret", "https://example.com/10.1234/x",
                    "10.1234/%2E%2E", "10.123/a", "10.1234/)", "abc", "10.1234/a\r\nb", "10.1234/" + "x"*300, None):
            self.assertEqual(normalize_doi(bad), "")


class CrossrefLookup(unittest.TestCase):
    def setUp(self):
        direct = patch.object(publication, "build_opener", lambda cls: build_opener(ProxyHandler({}), cls))
        direct.start()
        self.addCleanup(direct.stop)
        network = patch.object(HTTPSHandler, "https_open")
        self.stream = network.start()
        self.addCleanup(network.stop)
        self.doi = "10.1234/Example.1"

    def transport(self, status, body=b"", **headers):
        stream = BytesIO(body)
        stream.status = stream.code = status
        stream.headers = headers
        self.stream.return_value = stream

    def respond(self, **work):
        body = {"status": "ok", "message": {"DOI": self.doi.lower(), "type": "journal-article", **work}}
        self.transport(200, json.dumps(body).encode())

    def test_only_valid_doi_goes_to_fixed_endpoint(self):
        with self.assertRaises(PublicationError):
            resolve_publication("https://private.example")
        with self.assertRaisesRegex(PublicationError, "预印本"):
            resolve_publication("10.48550/arXiv.2312.12345")
        self.stream.assert_not_called()
        self.respond(**{"container-title": ["  Example   Journal  "]})
        with self.assertNoLogs(level="INFO"):
            self.assertEqual(resolve_publication(f"https://doi.org/{self.doi}"), "Example Journal")
        self.stream.assert_called_once()
        request, = self.stream.call_args.args
        self.assertEqual(request.get_method(), "GET")
        self.assertEqual(request.full_url, "https://api.crossref.org/works/" + self.doi)
        self.assertGreater(request.timeout, 0)
        self.assertTrue(self.stream.return_value.closed)

    def test_conference_name_preferred_to_proceedings_title(self):
        self.respond(type="proceedings-article", event={"name": "DemoConf"}, **{"container-title": ["Proceedings"]})
        self.assertEqual(resolve_publication(self.doi), "DemoConf")
        self.respond(type="proceedings-article", **{"container-title": ["Proceedings"]})
        self.assertEqual(resolve_publication(self.doi), "Proceedings")

    def test_reject_mismatched_unpublished_or_unusable_results(self):
        for fields in ({"DOI": "10.1234/wrong"}, {"type": "posted-content"}, {"type": "book-chapter"},
                       {"container-title": "not an array"}, {"container-title": [None, "\x00", "  "]}):
            self.respond(**{"container-title": ["Private"], **fields})
            with self.assertRaises(PublicationError) as exc:
                resolve_publication(self.doi)
            self.assertNotIn("Private", str(exc.exception))

    def test_failures_are_bounded_and_do_not_echo_provider_content(self):
        self.transport(301, Location="https://private.example")
        with self.assertRaises(PublicationError):
            resolve_publication(self.doi)
        self.stream.assert_called_once()
        for status, data in ((404, b""), (429, b""), (200, b"private error"),
                             (200, b"0" * (publication._CROSSREF_LIMIT + 1))):
            self.transport(status, data)
            with self.assertRaises(PublicationError) as exc:
                resolve_publication(self.doi)
            self.assertNotIn("private", str(exc.exception))
        self.stream.side_effect = URLError(TimeoutError("private timeout"))
        with self.assertRaisesRegex(PublicationError, "超时") as exc:
            resolve_publication(self.doi)
        self.assertNotIn("private", str(exc.exception))
