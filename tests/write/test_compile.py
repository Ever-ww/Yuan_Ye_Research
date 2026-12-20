"""Local compiler tests use an isolated project tree and never invoke user TeX."""

import gzip
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import compiler, tex
from write.store import Store


PDF = b"%PDF-1.4\ntrailer\n%%EOF\n"


class BuildTools(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)

    def test_disposable_snapshot_and_no_shell_escape(self):
        files = {"draft/论文.tex": b"\\input{sections/intro}", "draft/sections/intro.tex": b"Hello",
                 "draft/references.bib": b"", "draft/figure.pgf": b"code", "draft/plot.py": b"no",
                 "draft/论文.pdf": b"%PDF-old", "draft/.latexmkrc": b"ignored"}
        commands = []

        def run(tool, args, cwd, deadline):
            self.assertEqual(cwd, self.work / "draft")
            self.assertTrue((cwd / "sections/intro.tex").exists())
            self.assertFalse((cwd / "plot.py").exists())
            self.assertFalse((cwd / ".latexmkrc").exists())
            if not commands:
                self.assertFalse((cwd / "论文.pdf").exists())
            commands.append((tool.stem, args))
            (cwd / "论文.pdf").write_bytes(PDF)
            (cwd / "论文.aux").write_bytes(b"\\bibdata{references}")
            return "OK\n"

        with patch.object(tex, "executable", side_effect=Path), patch.object(tex, "_run", side_effect=run):
            pdf, log, preview = tex.build(self.work, files, "draft/论文.tex", "xelatex")
        self.assertFalse(preview)
        self.assertEqual([c[0] for c in commands], ["xelatex", "bibtex", "xelatex", "xelatex"])
        self.assertIn("-no-shell-escape", commands[0][1])
        self.assertIn("-synctex=1", commands[0][1])
        self.assertEqual(pdf.name, "论文.pdf")
        self.assertEqual(log, 4 * "OK\n")

    def test_recoverable_pass_continues_bibliography_and_new_output(self):
        for engine in ("pdflatex", "xelatex", "lualatex"):
            with self.subTest(engine=engine):
                ran = []

                def run(args, cwd, stdout, **kwargs):
                    self.assertNotIn("-halt-on-error", args)
                    ran.append(args[0])
                    if args[0] == "bibtex":
                        stdout.write(b"BibTeX OK\n")
                        return subprocess.CompletedProcess(args, 0)
                    self.assertFalse((cwd / "main.pdf").exists())
                    self.assertFalse((cwd / "main.synctex.gz").exists())
                    (cwd / "main.pdf").write_bytes(PDF)
                    (cwd / "main.synctex.gz").write_bytes(bytes([len(ran)]))
                    (cwd / "main.aux").write_bytes(b"\\bibdata{references}")
                    stdout.write(b"./main.tex:3: Undefined control sequence.\n")
                    return subprocess.CompletedProcess(args, 1 if len(ran) == 1 else 0)

                with patch.object(tex, "executable", side_effect=Path), patch.object(subprocess, "run", side_effect=run):
                    path, log, preview = tex.build(self.work / engine, {"main.tex": b""}, "main.tex", engine)
                self.assertTrue(preview)
                self.assertEqual(ran, [engine, "bibtex", engine, engine])
                self.assertEqual(path.read_bytes(), PDF)
                self.assertEqual(path.with_suffix(".synctex.gz").read_bytes(), b"\x04")
                self.assertIn("BibTeX OK", log)

    def test_invalid_or_fatal_pass_never_becomes_a_preview(self):
        for index, (engine, strict, code, content, log) in enumerate([
            ("pdflatex", True, 1, PDF, "Undefined control sequence."),
            ("pdflatex", False, 2, PDF, "Aborted"),
            ("pdflatex", False, 1, PDF, "Fatal error occurred"),
            ("pdflatex", False, 1, PDF, "! Emergency stop."),
            ("xelatex", False, 1, PDF, "! LaTeX Error: File `foo.sty' not found."),
            ("xelatex", False, 1, None, "No pdf"),
            ("lualatex", False, 1, b"%PDF-truncated", "No trailer"),
            ("lualatex", False, 1, b"not a PDF\n%%EOF", "No header"),
            ("tectonic", False, 1, PDF, "Tectonic error"),
        ]):
            with self.subTest(engine=engine, log=log):
                def run(args, cwd, stdout, **kwargs):
                    self.assertEqual("-halt-on-error" in args, strict)
                    if content:
                        (cwd / "main.pdf").write_bytes(content)
                    stdout.write(log.encode())
                    return subprocess.CompletedProcess(args, code)

                with patch.object(tex, "executable", side_effect=Path), patch.object(subprocess, "run", side_effect=run):
                    with self.assertRaises(tex.BuildError) as error:
                        tex.build(self.work / str(index), {"main.tex": b""}, "main.tex", engine, strict)
                self.assertIn(log, str(error.exception))

    def test_previous_pdf_never_masks_missing_output_or_downstream_failure(self):
        for failure in ("no-output", "bibtex", "biber", "timeout"):
            with self.subTest(failure=failure):
                def run(tool, args, cwd, deadline):
                    if tool.stem in ("bibtex", "biber"):
                        raise tex.ToolError(1, tool.stem)
                    if (cwd / "main.aux").exists():
                        if failure == "timeout":
                            raise tex.BuildError("timeout")
                        raise tex.ToolError(1, "no-output")
                    (cwd / "main.aux").write_bytes(b"\\bibdata{refs}" if failure == "bibtex" else b"")
                    if failure == "biber":
                        (cwd / "main.bcf").write_bytes(b"<root><datasource>refs.bib</datasource></root>")
                    (cwd / "main.pdf").write_bytes(PDF)
                    raise tex.ToolError(1, "Undefined control sequence.")

                with patch.object(tex, "executable", side_effect=Path), patch.object(tex, "_run", side_effect=run):
                    with self.assertRaisesRegex(tex.BuildError, failure):
                        tex.build(self.work / failure, {"main.tex": b""}, "main.tex", "pdflatex")

    def test_tight_environment_and_flag_allowlist(self):
        with patch.dict(os.environ, YY_WRITE_TOKEN="secret", TEXINPUTS="bad", OPENAI_API_KEY="secret"):
            env = tex._environment(Path("pdflatex"))
        self.assertNotIn("YY_WRITE_TOKEN", env)
        self.assertNotIn("TEXINPUTS", env)
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertEqual(env["openout_any"], "p")
        self.assertEqual(env["openin_any"], "p")
        self.assertIsNone(tex.executable("latexmk"))
        with patch.object(tex, "executable", return_value=Path("tectonic")), patch.object(tex, "_run") as run:
            with self.assertRaises(tex.BuildError):
                tex.build(self.work, {"main.tex": b""}, "main.tex", "tectonic")
            self.assertIn("--only-cached", run.call_args.args[1])
            self.assertIn("--untrusted", run.call_args.args[1])
            self.assertIn("--synctex", run.call_args.args[1])

    def test_timeout_without_real_compiler(self):
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("pdflatex", 30)) as run:
            with self.assertRaisesRegex(tex.BuildError, "超时"):
                tex._run(Path("pdflatex"), ["main.tex"], self.work, time.monotonic() + 30)
            self.assertFalse(run.call_args.kwargs["shell"])
            self.assertLessEqual(run.call_args.kwargs["timeout"], 30)

    def test_biber_local_only(self):
        file = self.work / "paper.bcf"
        file.write_bytes(b'<root><datasource type="file">refs/latex.bib</datasource></root>')
        self.assertEqual(tex._bibliography(self.work, "paper"), ("biber", ["--noconf", "paper"]))
        for source in ("../private.bib", "https://example.org/a.bib", "C:/keys.bib"):
            file.write_text(f"<root><datasource>{source}</datasource></root>")
            with self.assertRaisesRegex(tex.BuildError, "项目内"):
                tex._bibliography(self.work, "paper")

    def test_mapping_and_untrusted_path(self):
        files = {"paper/main.tex": b"\\input{intro}", "paper/intro.tex": b"\n\nA  test\nsentence.\n"}
        hit = compiler._unique("test sentence", files)
        self.assertEqual((hit["path"], hit["line"], hit["column"], hit["endLine"]), ("paper/intro.tex", 3, 4, 4))
        files["paper/next.tex"] = b"A test sentence."
        self.assertFalse(compiler._unique("test sentence", files))
        self.assertIsNone(compiler._source("C:/secret.tex", "C:/build", "paper/main.tex", files))

    def test_missing_style_keeps_only_an_explicit_project_location(self):
        files = {"paper/main.tex": b"", "paper/sections/setup.tex": b""}
        message = "LaTeX Error: File `mytheme.sty' not found."
        for prefix, path, line in [
            ("./sections/setup.tex:7: ", "paper/sections/setup.tex", 7),
            ("C:/system/outside.cls:11: ", "", 0),
            ("! ", "", 0),
        ]:
            with self.subTest(prefix=prefix):
                issue, = compiler._issues(prefix + message + "\nl.8 \\begin{document}", "paper/main.tex", "C:/work", files)
                self.assertEqual((issue["path"], issue["line"]), (path, line))
                self.assertIn("mytheme.sty", issue["message"])
                self.assertIn("宏包", issue["dependencyHint"])
                self.assertNotIn("ieeetran", issue["dependencyHint"])

    def test_ieee_template_package_hints_for_styles_and_bibtex(self):
        for name, package in [
            ("algorithmic.sty", "algorithms"), ("algorithm.sty", "algorithms"),
            ("subfig.sty", "subfig"), ("stfloats.sty", "sttools"), ("cite.sty", "cite"),
            ("orcidlink.sty", "orcidlink"), ("subcaption.sty", "caption"), ("changes.sty", "changes"),
            ("IEEEtran.bst", "ieeetran"),
            ("truncate.sty", "truncate"), ("grfext.sty", "grfext"),
        ]:
            with self.subTest(name=name):
                log = (f"I couldn't open style file {name}\n---line 2 of file main.aux" if name.endswith(".bst")
                       else f"! LaTeX Error: File '{name}' not found.")
                issue, = compiler._issues(log, "main.tex", "C:/work", {"main.tex": b""})
                self.assertIn(name, issue["message"])
                self.assertIn("npm.cmd run setup:write:ieee", issue["dependencyHint"])
                self.assertIn(f" {package} ", issue["dependencyHint"])
                self.assertEqual(issue["line"], 0)

    def test_diagnostics_deduplicate_external_changes_source_and_generated_bibliography(self):
        log = (r"""C:/tex/changes/changes.sty:783: Package changes Error: Command comment is already defined..
C:/tex/changes/changes.sty:794: LaTeX Error: Command \comment already defined.
./main.tex:17: Undefined control sequence.
./main.bbl:139: LaTeX Error: Invalid UTF-8 byte sequence (?.).
./main.bbl:171: Misplaced alignment tab character &.
""" * 3)
        issues = compiler._issues(log, "main.tex", "C:/work", {"main.tex": b""})
        self.assertEqual(len(issues), 4)
        self.assertIn("commandnameprefix=ifneeded", issues[0]["message"])
        self.assertEqual(issues[1]["line"], 17)
        for issue, number in zip(issues[2:], [139, 171]):
            self.assertIn(f"main.bbl 第 {number} 行", issue["message"])
            self.assertEqual(issue["path"], "")

    def test_show_only_final_pass_warnings_and_all_errors(self):
        for name in ("pdfTeX", "XeTeX", "LuaHBTeX", "MiKTeX-pdfTeX"):
            banner = f"This is {name}, Version 3.14159\n"
            transient = "LaTeX Warning: Citation `abc' on page 1 undefined on input line 8.\n"
            persistent = "LaTeX Warning: Reference `xyz' on page 1 undefined on input line 9.\n"
            error = "./main.tex:17: Undefined control sequence.\n"
            log = banner + transient + persistent + error + banner + persistent
            issues = compiler._issues(log, "main.tex", "C:/work", {"main.tex": b""})
            self.assertEqual([issue["line"] for issue in issues], [17, 9])

    def test_bidirectional_synctex_client(self):
        (self.work / "output.synctex.gz").touch()
        with patch.object(tex, "executable", return_value=Path("/tools/synctex")), patch.object(tex, "_run") as run:
            run.return_value = "Page:2\nx:66.3\ny:8.7\nh:17.8\nv:12.0\nW:30.2\nH:1.5\nPage:3"
            hit = tex.synctex(self.work, path="sec/intro.tex", line=5, column=8)
            self.assertEqual((hit["page"], hit["x"], hit["y"]), (2, 17.8, 12.0))
            self.assertIn("5:8:./sec/intro.tex", run.call_args.args[1])
            run.return_value = "Input:C:\\build\\sec\\intro.tex\nLine:5\nColumn:-1\n"
            hit = tex.synctex(self.work, page=2, x=17.8, y=12)
            self.assertEqual(hit, {"file": "C:\\build\\sec\\intro.tex", "line": 5, "column": 1})
            self.assertEqual(run.call_args.args[1], ["edit", "-o", "2:17.8000:12.0000:output.pdf"])

    def test_without_synctex_cli_maps_nested_sources(self):
        sync_file = self.work / "output.synctex.gz"
        files = {"chapter/main.tex": b"", "chapter/sec/test.tex": b"\n\nSecond paragraph"}
        meta = {"main": "chapter/main.tex", "cwd": "C:/temp/doc"}
        with gzip.open(sync_file, "wb") as out:
            out.write(b"SyncTeX Version:1\nInput:1:C:/temp/doc/./sec/test.tex\nInput:2:C:/system/book.cls\n"
                      b"Magnification:1000\nUnit:1\n{3\n(1,3:8799518,10300473:22609920,455111,127431\n"
                      b"x1,3:10998616,=\ng2,1:11562954,=\n)\n}3\n")
        with patch.object(tex, "executable", return_value=None):
            view = compiler.SyncRequest(revision="r", path="chapter/sec/test.tex", line=3)
            hit = compiler._sync(view, meta, files, self.work)
            self.assertEqual(hit["page"], 3)
            self.assertAlmostEqual(hit["y"], 158.58, places=1)
            edit = compiler.SyncRequest(revision="r", page=3, x=hit["x"] + 4, y=hit["y"] - 5)
            mapped = compiler._sync(edit, meta, files, self.work)
            self.assertEqual((mapped["path"], mapped["line"], mapped["exact"]), (view.path, 3, False))
            sync_file.write_bytes(b"invalid")
            self.assertEqual(compiler._sync(edit, meta, files, self.work), {})


class CompileAPI(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.store = Store(Path(data.name))
        self.project = self.store.create("Draft")
        self.uid = self.project["id"]
        self.req = {"revision": self.project["revision"], "engine": "pdflatex"}
        app = FastAPI()
        app.include_router(compiler.router(self.store), prefix="/api/write")
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                      base_url=f"http://local/api/write/projects/{self.uid}/")
        self.addAsyncCleanup(self.http.aclose)

    @staticmethod
    def fake_build(work, files, main, engine, stop_on_error=False):
        pdf = work / "main.pdf"
        pdf.write_bytes(PDF)
        return pdf, "Paper compiled", False

    async def test_success_then_error_preserves_last_good_pdf(self):
        self.assertFalse((await self.http.get("build")).json()["hasPdf"])
        with patch.object(tex, "build", side_effect=self.fake_build):
            self.assertTrue((await self.http.post("compile", json=self.req)).json()["ok"])
        with patch.object(tex, "build", side_effect=tex.BuildError("./main.tex:3: Unknown command.")):
            failed = (await self.http.post("compile", json=self.req)).json()
        self.assertTrue(failed["hasPdf"])
        self.assertFalse(failed["ok"])
        self.assertEqual(failed["issues"], [{"line": 3, "path": "main.tex", "message": "Unknown command."}])
        self.assertEqual((await self.http.get("pdf")).content, PDF)
        self.assertEqual({f.name for f in self.store.root(self.uid).iterdir()}, {"main.tex"})

    async def test_error_preview_previous_good_download_and_bounded_cache(self):
        output = b""

        def with_errors(work, files, main, engine, stop_on_error):
            if stop_on_error:
                raise tex.BuildError("Strict stop")
            pdf = work / "main.pdf"
            pdf.write_bytes(output)
            pdf.with_suffix(".synctex.gz").write_bytes(b"sync")
            return pdf, "./main.tex:5: Unknown command.", True

        base = compiler._cache(self.store, self.uid)
        good = "pdf?lastGood=true"
        with patch.object(tex, "build", side_effect=with_errors):
            output = PDF.replace(b"1.4", b"1.5")
            first = (await self.http.post("compile", json=self.req)).json()
            self.assertTrue(first["previewWithErrors"] and first["hasPdf"])
            self.assertFalse(first["ok"])
            self.assertFalse(first["hasLastGood"])
            self.assertEqual((await self.http.get(good)).status_code, 404)
        with patch.object(tex, "build", side_effect=self.fake_build):
            clean = (await self.http.post("compile", json=self.req)).json()
            self.assertTrue(clean["ok"] and clean["hasLastGood"])
            self.assertFalse(clean["previewWithErrors"])
        initial = self.req["revision"]
        self.req["revision"] = self.store.apply(self.uid, {"main.tex": b"test paper"}, initial, "edit")["revision"]
        with patch.object(tex, "build", side_effect=with_errors):
            for version in (b"1.6", b"1.7"):
                output = PDF.replace(b"1.4", version)
                preview = (await self.http.post("compile", json=self.req)).json()
                self.assertTrue(preview["previewWithErrors"] and preview["hasPdf"] and preview["hasLastGood"])
                self.assertFalse(preview["ok"])
                self.assertEqual(preview, (await self.http.get("build")).json())
                self.assertEqual((await self.http.get("pdf")).content, output)
                self.assertEqual((await self.http.get(good)).content, PDF)
                self.assertEqual((await self.http.get(good + "&revision=" + initial)).content, PDF)
                self.assertEqual(len(list(base.glob("*/output.pdf"))), 2)
                _, latest = compiler._existing(base)
                self.assertEqual((latest / "output.synctex.gz").read_bytes(), b"sync")
            strict = (await self.http.post("compile", json={**self.req, "stopOnError": True})).json()
            self.assertFalse(strict["ok"] or strict["previewWithErrors"])
            self.assertTrue(strict["hasPdf"] and strict["hasLastGood"])
            self.assertEqual((await self.http.get("pdf")).content, output)
            self.assertEqual((await self.http.get(good)).content, PDF)
        with patch.object(tex, "build", side_effect=self.fake_build):
            await self.http.post("compile", json=self.req)
            self.assertEqual(len(list(base.glob("*/output.pdf"))), 1)
            self.assertEqual((await self.http.get(good + "&revision=" + initial)).status_code, 409)

    async def test_missing_document_class_is_primary_and_preserves_raw_log(self):
        log = ("! LaTeX Error: File `IEEEtran.cls' not found.\n\nEnter file name:\n"
               "./main.tex:2: Emergency stop.\n<read *>\n"
               "./main.tex:2:  ==> Fatal error occurred, no output PDF file produced!")
        with patch.object(tex, "build", side_effect=tex.BuildError(log)):
            failed = (await self.http.post("compile", json=self.req)).json()
        self.assertFalse(failed["ok"])
        self.assertEqual(failed["log"], log)
        issue, = failed["issues"]
        self.assertIn("IEEEtran.cls", issue["message"])
        self.assertIn("ieeetran", issue["dependencyHint"])
        self.assertIn("npm.cmd run setup:write:ieee", issue["dependencyHint"])
        self.assertEqual((issue["path"], issue["line"]), ("", 0))

    async def test_rejects_unknown_engine_and_stale_revision(self):
        with patch.object(tex, "build") as build:
            for req in ({"engine": "python"}, {"args": ["custom"]}, {"revision": "old"}, {"stopOnError": "no"}):
                response = await self.http.post("compile", json={**self.req, **req})
                self.assertIn(response.status_code, [422, 409])
            build.assert_not_called()

    async def test_edit_during_compile_or_after_preview(self):
        with patch.object(tex, "build", side_effect=self.fake_build):
            await self.http.post("compile", json=self.req)
        ref = {"revision": self.project["revision"], "text": "Write your abstract here.", "page": 1}
        self.assertTrue((await self.http.post("synctex", json=ref)).json()["exact"])

        def raced(*args):
            self.store.apply(self.uid, {"main.tex": b"new"}, self.project["revision"], "edit")
            return self.fake_build(*args)

        with patch.object(tex, "build", side_effect=raced):
            self.assertEqual((await self.http.post("compile", json=self.req)).status_code, 409)
        self.assertEqual((await self.http.post("synctex", json=ref)).status_code, 409)
