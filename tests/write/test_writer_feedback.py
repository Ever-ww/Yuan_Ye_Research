"""Local writer feedback protocol. No TeX executable, Orca session or user data."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import build_feedback, compiler, tex
from write.assistant_edits import Ask, prompt
from write.store import Store


SOURCE = "Heading\r\n🧪 sample sample end\r\nUnrelated\r\n"
ERROR = "./main.tex:2: Undefined control sequence."


class WriterFeedbackTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store(Path(tmp.name))
        project = self.store.create("论文", files={"main.tex": SOURCE.encode("utf-8-sig")})
        self.uid = project["id"]
        self.request = {"revision": project["revision"], "engine": "pdflatex"}
        self.body = {"turnId": str(uuid4()), "revision": project["revision"], "mode": "draft", "botId": "editor",
                     "instruction": "检查并修复编译错误", "path": "main.tex"}
        app = FastAPI()
        app.include_router(compiler.router(self.store))
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                      base_url=f"http://test/projects/{self.uid}/")
        self.addAsyncCleanup(self.http.aclose)

    async def build(self, log=ERROR, *, pdf=False, preview=False, revision=None):
        def fake_build(work, files, main, engine, stop_on_error):
            if not pdf:
                raise tex.BuildError(log)
            path = work / "main.pdf"
            path.write_bytes(b"%PDF-1.4\n%%EOF")
            return path, log, preview

        body = {**self.request, "revision": revision or self.request["revision"]}
        with patch.object(tex, "build", side_effect=fake_build):
            response = await self.http.post("compile", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def context(self, key, *, uid=None, store=None, **fields):
        body = Ask(**{**self.body, "repairId": key, **fields})
        return json.loads(prompt(store or self.store, uid or self.uid, body))

    def rejects(self, key, **fields):
        with self.assertRaises(HTTPException) as exc:
            self.context(key, **fields)
        self.assertEqual(exc.exception.status_code, 409)

    async def test_only_server_generated_diagnostics_enter_the_prompt(self):
        status = await self.build(f"unrelated process output\n{ERROR}\n{ERROR}\nl.2 bad command")
        self.assertFalse(status["ok"] or status["hasPdf"])
        key = status["repairId"]
        self.assertRegex(key, r"^[0-9a-f]{32}$")
        self.assertNotIn("编译反馈", self.context(None))
        info = self.context(key)
        self.assertEqual(list(info)[-2:], ["编译反馈", "用户需求"])
        self.assertEqual(info["编译反馈"], {
            "编译器": "pdflatex",
            "错误": [{"文件": "main.tex", "行": 2, "信息": "Undefined control sequence."}],
            "日志摘录": f"{ERROR}\nl.2 bad command",
            "错误附近源码": {"main.tex": {"起始行": 1, "内容": SOURCE.replace("\r\n", "\n").rstrip()}},
        })
        self.assertNotIn(key, json.dumps(info))
        self.assertNotIn("unrelated process output", json.dumps(info))
        for field in ({"repairId": "fake"}, {"feedback": ERROR}, {"issues": []}, {"log": ERROR}):
            with self.subTest(field=field), self.assertRaises(ValidationError):
                Ask(**self.body, **field)
        with patch.object(tex, "build") as build:
            forged = await self.http.post("compile", json={**self.request, "log": ERROR})
            self.assertEqual(forged.status_code, 422)
            build.assert_not_called()

    async def test_latest_failure_only_and_success_invalidates_the_report(self):
        first = (await self.build())["repairId"]
        preview = await self.build("./main.tex:3: Missing number.", pdf=True, preview=True)
        self.assertFalse(preview["ok"])
        self.assertTrue(preview["hasPdf"] and preview["previewWithErrors"])
        second = preview["repairId"]
        self.assertNotEqual(first, second)
        self.rejects(first)
        self.assertEqual(self.context(second)["编译反馈"]["错误"][0]["行"], 3)
        clean = await self.build("Paper compiled", pdf=True)
        self.assertTrue(clean["ok"] and clean["hasPdf"])
        self.assertNotIn("repairId", clean)
        self.assertEqual(self.context(None)["当前版本最近一次编译"], {"编译器": "pdflatex", "通过": True})
        self.assertNotIn("编译反馈", self.context(None))
        self.rejects(second)
        self.assertNotIn("repairId", (await self.http.get("build")).json())

    async def test_only_the_matching_live_report_is_attached_to_a_cached_preview(self):
        preview = await self.build(pdf=True, preview=True)
        self.assertEqual((await self.http.get("build")).json(), preview)
        key = preview["repairId"]
        metadata = self.store.private / self.uid / "build" / "current.json"
        self.assertNotIn(key, metadata.read_text("utf-8"))

        # The preview survives a service restart, the repair handle does not.
        restarted = FastAPI()
        restarted.include_router(compiler.router(Store(self.store.data)))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=restarted),
                                     base_url=self.http.base_url) as client:
            restored = (await client.get("build")).json()
        self.assertTrue(restored["hasPdf"])
        self.assertNotIn("repairId", restored)

        # Same source revision, different diagnostics and no new preview.
        failure = await self.build("./main.tex:1: Emergency stop.")
        self.assertTrue(failure["hasPdf"])
        self.assertEqual(self.context(failure["repairId"])["编译反馈"]["错误"][0]["行"], 1)
        self.rejects(key)
        latest = (await self.http.get("build")).json()
        self.assertEqual(latest, failure)
        self.assertNotEqual(latest["buildKey"], restored["buildKey"])
        self.assertEqual(latest["pdfRevision"], restored["revision"])
        self.assertTrue(latest["hasPdf"])

    async def test_project_edit_during_build_discards_obsolete_diagnostics(self):
        def concurrent_edit(*args):
            self.store.apply(self.uid, {"main.tex": b"new"}, self.body["revision"], "edit")
            raise tex.BuildError(ERROR)

        with patch.object(tex, "build", side_effect=concurrent_edit):
            response = await self.http.post("compile", json=self.request)
        self.assertEqual(response.status_code, 409)
        self.assertNotIn(self.uid, self.store.build_feedback)
        self.assertEqual(self.store.read(self.uid, "main.tex"), b"new")

    async def test_foreign_stale_and_expired_feedback_is_rejected(self):
        key = (await self.build())["repairId"]
        other = self.store.create("另一篇论文")
        self.rejects(key, uid=other["id"], revision=other["revision"])
        self.rejects("a" * 32)
        self.rejects(key, store=Store(self.store.data))
        changed = self.store.apply(self.uid, {"main.tex": b"new"}, self.body["revision"], "edit")
        self.rejects(key)
        self.rejects(key, revision=changed["revision"])

    async def test_missing_packages_tools_and_environment_errors_do_not_trigger_repair(self):
        key = (await self.build())["repairId"]
        for log in ("! LaTeX Error: File 'IEEEtran.cls' not found.\n! Emergency stop.",
                    "I couldn't open style file absent.bst", "未检测到所选编译器，请安装 TeX 发行版。",
                    f"{ERROR}\n编译该论文还需要 biber，请补充安装。", f"{ERROR}\n编译超时",
                    "error: Permission denied", "no diagnostic lines"):
            with self.subTest(log=log):
                status = await self.build(log)
                self.assertFalse(status["ok"])
                self.assertNotIn("repairId", status)
                self.rejects(key)

    async def test_cache_capacity_and_report_size_are_bounded(self):
        files = {f"{i}.tex": b"x" * 3000 for i in range(20)}
        issues = [{"path": name, "line": 1, "message": "!" * 500} for name in files]
        log = "\n".join(f"! {i} " + "x" * 800 for i in range(20))
        keys = []
        with self.store.lock:
            for i in range(25):
                status = {**self.request, "ok": False, "log": log, "issues": issues}
                build_feedback.remember(self.store, str(i), status, files)
                keys.append(status["repairId"])
            with self.assertRaises(HTTPException):
                build_feedback.lookup(self.store, "0", self.body["revision"], keys[0])
            report = build_feedback.lookup(self.store, "24", self.body["revision"], keys[-1])
        self.assertEqual(len(report["错误"]), 12)
        self.assertTrue(all(len(issue["信息"]) <= 300 for issue in report["错误"]))
        self.assertLessEqual(len(report["日志摘录"]), 2200)
        self.assertEqual(len(report["错误附近源码"]), 4)
        self.assertTrue(all(len(item["内容"]) <= 1400 for item in report["错误附近源码"].values()))

    def test_uses_current_engine_and_rejects_shell_input(self):
        parameters = self.context(None, engine="xelatex")["编译配置"]
        self.assertEqual(parameters["编译器"], "xelatex")
        self.assertIn("-no-shell-escape", parameters["参数"])
        self.assertIn("-output-directory=.yy-build", parameters["参数"])
        self.assertEqual(parameters["参数"][-1], "./main.tex")
        with self.assertRaises(ValidationError):
            self.context(None, engine="pdflatex && echo")

    def test_refine_rejects_relocated_quote_before_start(self):
        ref = {"path": "main.tex", "start": 2, "end": 2, "column": 11, "text": "sample"}
        self.assertEqual(self.context(None, mode="refine", reference=ref)["引用"]["列"], 11)
        with self.assertRaises(HTTPException):
            self.context(None, mode="refine", reference={**ref, "column": 6})

    def test_pdf_reference_keeps_exact_source_region(self):
        pdf = {"page": 8, "path": "main.tex", "text": "sample end", "line": 2, "endLine": 2}
        context = self.context(None, mode="refine", reference=pdf)
        self.assertEqual(context["引用"]["起始行"], 2)
        self.assertEqual(context["引用"]["PDF页码"], 8)
        self.assertEqual(context["引用"]["原文"], "sample end")
