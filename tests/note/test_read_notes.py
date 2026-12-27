"""Local ASGI tests for the Note plugin, without an Orca process or real vault."""

import asyncio
import json
import logging
import os
import re
import sys
import tempfile
import unittest
from html import unescape
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src/note"))
from backend import note_index
from backend.read_notes import END, FOLDER, START
from backend.vault_register import CITATION_SECTION, READ_SECTION, _write
from plugins.research_notes import Plugin, GUIDE

PAPER = "a" * 32
URL = "/api/plugins/research_notes/read-notes/"


class ReadNotes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name).resolve()
        self.folder = self.root / "个人笔记" / FOLDER
        self.plugin = Plugin()
        self.plugin.setup(SimpleNamespace(notes_dir=self.root, logger=logging.getLogger("note-test")))
        note_index.get_index().reset()
        self.addCleanup(note_index.get_index().reset)
        self.plugin.on_app_startup()
        self.app = FastAPI()
        self.app.include_router(self.plugin.get_routes(), prefix="/api/plugins/research_notes")
        self.draft = dict(id="b" * 32, title="论文 / 第 1 版", filename="demo.pdf", page=2,
                          rects=[dict(x=.2, y=.75, w=.3, h=.02, page=2),
                                 dict(x=.1, y=.05, w=.2, h=.01, page=3)],
                          quote="A & B <img> [[literal]]\n\n![chart](https://example.org)",
                          text="第一条\n\n我的想法。")

    async def request(self, data=None, *, paper=PAPER, status=200, method=None):
        messages = []

        async def receive():
            return {"type": "http.request", "body": json.dumps(data).encode() if data else b""}

        async def send(message):
            messages.append(message)

        scope = {"type": "http", "path": URL + paper, "method": method or ("POST" if data is not None else "GET"),
                 "query_string": b"", "headers": [(b"content-type", b"application/json")]}
        await self.app(scope, receive, send)
        result = json.loads(b"".join(msg.get("body", b"") for msg in messages))
        if isinstance(status, tuple):
            self.assertIn(messages[0]["status"], status, result)
        else:
            self.assertEqual(messages[0]["status"], status, result)
        return result

    async def delete(self, entry, **options):
        return await self.request(entry, method="DELETE", **options)

    def read(self, path):
        return (self.root / path).read_text(encoding="utf-8")

    async def test_empty_read_then_add_retry_and_append_one_file_per_paper(self):
        self.assertTrue(self.folder.is_dir())
        self.assertIn(READ_SECTION, self.read("AGENTS.md"))
        original = self.read("logs.md")
        self.assertEqual(await self.request(), {"items": [], "path": None})
        self.assertEqual(self.read("logs.md"), original)
        first = await self.request(self.draft)
        self.assertEqual(first["quote"], self.draft["quote"])
        self.assertEqual(first["rects"], self.draft["rects"])
        self.assertRegex(first["createdAt"], r"^\d{4}-\d\d-\d\dT")
        result = await self.request()
        self.assertEqual(result["items"], [first])
        path = result["path"]
        self.assertEqual((self.root / path).parent, self.folder)
        self.assertIn(path, self.read("index.md"))
        history = self.read("logs.md")
        self.assertIn(f"新增 · `{path}`", history)
        self.assertNotIn("我的想法", history)
        self.assertIn('type: "个人笔记"', self.read(path))
        self.assertIn(f'read_id: "{PAPER}"', self.read(path))
        self.assertNotIn("<img>", self.read(path))
        self.assertNotIn("[[literal]]", self.read(path))
        self.assertEqual(await self.request(self.draft), first)
        self.assertEqual(self.read("logs.md"), history)
        with (self.root / path).open("a", encoding="utf-8") as stream:
            stream.write("\n手写说明\n")
        second = await self.request({**self.draft, "id": "e" * 32, "title": "已改名", "text": "另一条"})
        self.assertEqual(await self.request(), {"items": [first, second], "path": path})
        self.assertIn("手写说明", self.read(path))
        self.assertIn(f"更新 · `{path}`", self.read("logs.md"))
        self.assertEqual(len(list(self.folder.glob("*.md"))), 1)
        await self.request(self.draft, paper="d" * 32)
        self.assertEqual(len(list(self.folder.glob("*.md"))), 2)
        self.assertEqual((await self.request())["items"], [first, second])

    async def test_edit_keeps_other_text_and_refuses_stale_or_mismatched_updates(self):
        saved = await self.request(self.draft)
        path = self.root / (await self.request())["path"]
        manual = self.read(path).replace("我的想法。", "手写的改动。") + "\n手写尾注\n"
        path.write_bytes(manual.replace("\n", "\r\n").encode())
        current = (await self.request())["items"][0]
        self.assertIn("手写的改动。", current["text"])
        change = {**self.draft, "text": "我的补充"}
        await self.request(change, status=409)
        await self.request({**change, "previousText": saved["text"]}, status=409)
        await self.request({**change, "previousText": current["text"], "quote": "不同的原文"}, status=409)
        self.assertEqual(self.read(path), manual)
        update = {**change, "previousText": current["text"], "text": current["text"] + "\n补充"}
        revised = await self.request(update)
        self.assertEqual(revised["createdAt"], saved["createdAt"])
        self.assertEqual(await self.request(update), revised)
        self.assertEqual(self.read(path), manual.replace(current["text"], update["text"]))
        self.assertNotIn(b"\n", path.read_bytes().replace(b"\r\n", b""))
        self.assertEqual((await self.request())["items"], [revised])
        path.unlink()
        await self.request(update, status=409)
        self.assertFalse(path.exists())

    async def test_delete_middle_and_last_keeps_register_and_manual_text_byte_for_byte(self):
        first = await self.request(self.draft)
        relative = (await self.request())["path"]
        path = self.root / relative
        manual = "\r\n手写内容，保持原换行。\n".encode()
        prefix = path.read_bytes().replace(b"\n", b"\r\n") + manual
        path.write_bytes(prefix)
        second = await self.request({**self.draft, "id": "c" * 32, "text": "只删除这一条"})
        mid = path.read_bytes()
        path.write_bytes(mid + manual)
        third = await self.request({**self.draft, "id": "d" * 32, "text": "最后一条"})
        suffix = path.read_bytes()[len(mid):]
        history = self.read("logs.md")
        self.assertEqual(await self.delete(second), {"deleted": True, "id": second["id"]})
        self.assertEqual(path.read_bytes(), prefix + suffix)
        self.assertEqual((await self.request())["items"], [first, third])
        self.assertIn(f"更新 · `{relative}`", self.read("logs.md")[len(history):])
        self.assertNotIn("只删除这一条", self.read("logs.md"))
        await self.delete(third)
        await self.delete(first)
        header = prefix.split(b"\r\n## ", 1)[0]
        self.assertEqual(path.read_bytes(), header + manual + manual)
        self.assertEqual(await self.request(), {"items": [], "path": relative})
        self.assertIn(relative, self.read("index.md"))
        await self.request({**self.draft, "id": "f" * 32})
        self.assertEqual((await self.request())["path"], relative)

    async def test_delete_preserves_edited_heading_and_trailing_text(self):
        first = await self.request(self.draft)
        path = self.root / (await self.request())["path"]
        before = self.read(path).replace("## 第 2 页", "## 另起标题")
        after = "\n## 自己的其他记录\n未结束的尾注"
        path.write_bytes((before + after).encode())
        await self.delete(first)
        self.assertEqual(self.read(path), before.split(START)[0] + after)

    async def test_delete_checks_complete_current_selection_and_never_recreates(self):
        first = await self.request(self.draft)
        path = self.root / (await self.request())["path"]
        before = path.read_bytes()
        await self.delete(first, paper="d" * 32, status=409)
        await self.delete(first, paper="wrong", status=422)
        await self.delete(self.draft, status=422)
        await self.delete({**first, "path": "other.md"}, status=422)
        await self.delete({"id": first["id"]}, status=422)
        for change in ({"id": "f" * 32}, {"text": "旧内容"}, {"quote": "另一段"},
                       {"createdAt": "2019-12-31T10:11:12+08:00"},
                       {"rects": [{**first["rects"][0], "x": 0.25}, first["rects"][1]]},
                       {"page": 3, "rects": [first["rects"][1]]}):
            await self.delete({**first, **change}, status=409)
        self.assertEqual(path.read_bytes(), before)
        history = self.read("logs.md")
        path.unlink()
        await self.delete(first, status=409)
        self.assertFalse(path.exists())
        self.assertEqual(self.read("logs.md"), history)

    async def test_delete_checks_vault_on_commit_and_serializes_concurrent_deletes(self):
        first = await self.request(self.draft)
        path = self.root / (await self.request())["path"]
        manual = self.read(path) + "\n新增的手写部分\n"

        def race(target, before, content, **kwargs):
            target.write_bytes(manual.encode())
            _write(target, before, content, **kwargs)

        with patch("backend.read_notes._write", side_effect=race):
            await self.delete(first, status=409)
        self.assertEqual(self.read(path), manual)
        replies = await asyncio.gather(*(self.delete(first, status=(200, 409)) for _ in range(2)))
        self.assertEqual(sum(reply.get("deleted", False) for reply in replies), 1)
        self.assertIn("新增的手写部分", self.read(path))
        await self.delete(first, status=409)

    async def test_validation_rejects_invalid_coordinates_ids_extra_paths_and_markers(self):
        await self.request(self.draft, paper="wrong-id", status=422)
        for fields in [{"id": "../x"}, {"page": 3}, {"path": "AGENTS.md"}, {"text": "  "},
                       {"quote": ""}, {"text": END}, {"filename": END}, {"rects": []},
                       {"rects": [{**self.draft["rects"][0], "x": .99}]}]:
            await self.request({**self.draft, **fields}, status=422)
        self.assertEqual(list(self.folder.iterdir()), [])
        self.plugin.enabled = False
        await self.request(status=503)
        await self.request(self.draft, status=503)

    async def test_foreign_files_and_links_are_preserved(self):
        target = self.folder / f"同名 · {PAPER[:12]}.md"
        target.write_text("保留原文", encoding="utf-8")
        await self.request(self.draft, status=409)
        self.assertEqual(self.read(target), "保留原文")
        target.unlink()
        entry = await self.request(self.draft)
        result = await self.request()
        path = self.root / result["path"]
        additional = {**self.draft, "id": "d" * 32}
        alias = self.root / "alias.md"
        os.link(path, alias)
        await self.request(additional, status=409)
        await self.delete(entry, status=409)
        alias.unlink()
        original = self.read(path)
        extra = original + f"\n<!-- YY:Read:paper {'c' * 32} -->\n"
        path.write_text(extra, encoding="utf-8")
        await self.delete(entry, status=409)
        self.assertEqual(self.read(path), extra)
        broken = original.replace(END, "")
        path.write_text(broken, encoding="utf-8")
        await self.request(additional, status=409)
        await self.delete(entry, status=409)
        self.assertEqual(self.read(path), broken)

    async def test_renamed_files_reuse_paper_marker_and_never_select_duplicate(self):
        entry = await self.request({**self.draft, "title": "../bad\\name", "filename": "../outside.md"})
        first = self.root / (await self.request())["path"]
        self.assertEqual(first.parent, self.folder)
        moved = self.folder / f"手写标题 · {PAPER[:12]}.md"
        first.rename(moved)
        await self.request({**self.draft, "id": "d" * 32})
        self.assertEqual(len((await self.request())["items"]), 2)
        first.write_bytes(moved.read_bytes())
        await self.request(status=409)
        await self.delete(entry, status=409)
        await self.request({**self.draft, "id": "f" * 32}, status=409)
        self.assertEqual(first.read_bytes(), moved.read_bytes())

    async def test_existing_vault_upgrades_only_unmodified_guide(self):
        previous = GUIDE.read_text(encoding="utf-8").split("\n" + READ_SECTION)[0]
        previous = previous.replace("{{created}}", "2026-12-19T09:00:00+08:00")
        guide = self.root / "AGENTS.md"
        guide.write_text(previous, encoding="utf-8")
        self.folder.rmdir()
        self.plugin.on_app_startup()
        self.plugin.on_app_startup()
        self.assertTrue(self.folder.is_dir())
        self.assertTrue(self.read(guide).startswith(previous))
        self.assertEqual(self.read(guide).count(READ_SECTION), 1)
        self.assertEqual(self.read(guide).count(CITATION_SECTION), 1)
        manual = previous + "\n自定义指南\n"
        guide.write_text(manual, encoding="utf-8")
        self.plugin.on_app_startup()
        self.assertEqual(self.read(guide), manual)

    async def test_append_citation_rules_once_to_stock_guide_only(self):
        template = GUIDE.read_text(encoding="utf-8").replace("{{created}}", "2026-12-19T09:00:00+08:00")
        previous, section = template.split("\n" + CITATION_SECTION)
        wiki = previous[previous.index("## 小记整理的 Wiki"):previous.index("## 每篇 Markdown")]
        before_delete = previous[:previous.index("- 需要删除选段时")]
        guide = self.root / "AGENTS.md"
        for before in (previous, previous.rstrip("\n"), previous.replace(wiki, ""),
                       before_delete, before_delete.replace(wiki, "")):
            expected = before.rstrip("\n") + "\n\n" + CITATION_SECTION + section
            guide.write_bytes(before.replace("\n", "\r\n").encode())
            self.plugin.on_app_startup()
            self.plugin.on_app_startup()
            self.assertEqual(guide.read_bytes(), expected.replace("\n", "\r\n").encode())
            self.assertIn("小记的论文引用规则", self.read("logs.md"))
        custom = previous + "\n自定义整理规则\n"
        guide.write_text(custom, encoding="utf-8")
        self.plugin.on_app_startup()
        self.assertEqual(self.read(guide), custom)

    async def test_read_guide_and_skill_describe_one_summary_and_one_citation_file(self):
        guide = self.read("AGENTS.md").split(CITATION_SECTION, 1)[1]
        self.assertIn("确认开启「小记自动补全」", guide)
        self.assertIn("「批量补全」默认勾选「请小记整理论文」，单篇默认不勾选", guide)
        self.assertIn("点击「开始补全」时，只有该项处于勾选状态才授权小记", guide)
        self.assertIn("取消勾选后，本次不向小记提交任务", guide)
        self.assertIn("已有摘要但缺少引用的论文只补引用", guide)
        self.assertIn("摘要和引用均已齐全时跳过", guide)
        skill = GUIDE.parents[1] / "skills" / "notediscovery-markdown" / "SKILL.md"
        # Avoid creating phantom backlinks to the placeholder in the live guide.
        self.assertNotIn("[[", guide)
        for text in (unescape(guide), skill.read_text(encoding="utf-8")):
            for part in ("不设目标条数或上限", "只建一份汇总引用文件", "不按论点拆文件",
                         "## 01 · 论点短标题", "定位：PDF 第 1 页，表 2", "转引待核", "## 可引用证据",
                         "每行以 `> ` 开头", "该页逐字摘录连续的英文原句或原文短句",
                         "保留拼写、大小写、标点、数值、单位和符号", "严禁改写、翻译、回译、拼接或编造",
                         "不得用图表转述代替原文", "解读不得混入英文引文块",
                         "找不到可核对的英文原文时跳过该条", "整篇均无可用英文原文时停止并报告原因"):
                self.assertIn(part, text)
            self.assertEqual(re.findall(r"`### ([^`]+)`", text), ["英文原文", "中文解读", "适用范围"])
            self.assertRegex(text, "99(?:、| 后接 )100")
            for part in ("<!-- YY:Read引用 -->", "[[论文/同名|返回论文摘要]]", "[[引用/同名|查看全部引用]]"):
                self.assertEqual(text.count(part), 1)

    async def test_upgrade_stock_citation_rules_only_if_unedited(self):
        created = "2026-12-19T09:00:00+08:00"
        template = GUIDE.read_text(encoding="utf-8").replace("{{created}}", created)
        # Stock guides before file synchronization did not include the
        # instruction about retaining the other file during a repair.
        prefix = re.sub(r"(?m)^- Read 论文移入回收站时.*\n", "", template[:template.index("- 从研究动机")])
        self.assertIn("只有明确确认补全才补缺失部分", template)
        v014 = prefix + (
            "- 从研究动机、方法、实验结果、对照和局限中完整提炼有原文依据的独立论点，不设目标条数或上限。"
            "合并同一论点的多处依据，不重复、不凑数，不照抄参考文献列表。没有可靠证据时停止并报告，留待核对。\n"
        ) + template[template.index("- 每篇 Read 论文"):template.index("- 每条依次写")] + (
            "- 每条依次写三个三级标题，在标题下另起一行写正文。`### 可引用表述` 用中文转述具体论点。"
            "`### 原文依据` 给出简短原文或标明转述的图表证据，注明实验条件、指标、单位和比较对象。"
            "二手结论标“转引待核”，定稿前查证原始出处。`### 适用范围` 说明证据支持的判断和局限。\n"
        ) + template[template.index("- 新建论文笔记时"):]
        base = v014[:v014.index("- 用户在 Read 确认开启")]
        automatic = base + (
            "- 用户在 Read 确认开启「小记自动补全」或手动勾选「请小记整理论文」后，已有摘要但缺少引用的论文只补引用。"
            "小记仅把原论文笔记作为链接目标，不读取或改写该笔记。Note 自动建立反向链接，Read 只更新引用条数和任务状态。"
            "摘要和引用均已齐全时跳过。\n"
        )
        manual = base + (
            "- 已整理的旧论文由用户在 Read 手动补引用。小记仅把原论文笔记作为链接目标，不读取或改写该笔记。"
            "Note 自动建立反向链接，Read 只更新引用条数和任务状态。\n"
        )
        previous = prefix + (
            "- 从研究动机、方法、实验结果、对照和局限中完整提炼有原文依据的独立论点，不设目标条数或上限。"
            "合并同一论点的多处依据，不重复、不凑数，不照抄参考文献列表。没有可靠证据时停止并报告，留待核对。"
            "在 `引用/` 下每条写一个文件，使用指定的文件名前缀，从 01 连续编号，按 09、10 和 99、100 的顺序自然扩展。\n"
            "- 引用与论文使用同一字符串 `read_id`。引用的 `title` 为论点短标题，`source` 为原论文题名，`status` 为“待核实”。"
            "`locator` 以“PDF 第 N 页”开头，用实际 PDF 页序，再补章节、图表或印刷页码。在“可引用表述”转述论点，"
            "在“原文依据”给出简短引文或明确标注的图表转述，在“适用范围”写清实验条件和局限。"
            "二手结论标“转引待核”，定稿前查证原始出处。\n"
            "- 每条引用都链接到指定的论文笔记。新建论文笔记时，在“可引用证据”逐条链接实际生成的引用。"
            "YY 核对后向 Read 回填引用条数，保留原文摘要。\n"
        ) + manual[manual.index("- 已整理的旧论文"):]
        capped = previous[:previous.index("- 从研究动机")] + (
            "- 先从研究动机、方法、实验结果、对照和局限中提炼 3–6 条独立论点，在 `引用/` 下按指定编号从 01 连续写入，"
            "每条一个文件。证据不足可少于 3 条。没有可靠证据时停止并报告，留待核对，不凑数或照抄参考文献列表。\n"
        ) + previous[previous.index("- 引用与论文使用"):]
        guide = self.root / "AGENTS.md"
        wiki = template[template.index("## 小记整理的 Wiki"):template.index("## 每篇 Markdown")]
        existing = self.root / "引用" / "旧笔记 · 引用01.md"
        existing.write_bytes("人工核对过的原文".encode())
        deletion = template[template.index("- 需要删除选段时"):template.index("\n" + CITATION_SECTION)]
        for stock, omit in ((capped, ""), (previous, ""), (manual, ""), (automatic, ""), (automatic, deletion),
                            (v014, ""), (v014, deletion)):
            for remove, newline in (("", "\n"), (wiki, "\r\n")):
                before = stock.replace(omit, "").replace(remove, "").replace("\n", newline).encode()
                expected = template.replace(omit, "").replace(remove, "").replace("\n", newline).encode()
                guide.write_bytes(before)
                self.plugin.on_app_startup()
                self.assertEqual(guide.read_bytes(), expected)
                logs = self.read("logs.md")
                self.plugin.on_app_startup()
                self.assertEqual(guide.read_bytes(), expected)
                self.assertEqual(self.read("logs.md"), logs)
        for custom in (v014.replace("简短原文", "作者原话"), v014.replace(wiki, "") + "\n手写备注\n",
                       automatic + "\n手写备注\n", manual.replace("手动补引用", "手动核实后补引用"),
                       previous + "\n手写备注\n", capped.replace("3–6", "3–9"),
                       previous.replace("每条写一个文件", "按我的习惯分组"),
                       previous.replace("机器学习", "我的领域"), previous.replace(created, "手写时间")):
            guide.write_bytes(custom.encode())
            self.plugin.on_app_startup()
            self.assertEqual(guide.read_bytes(), custom.encode())
        self.assertEqual(list(existing.parent.iterdir()), [existing])
        self.assertEqual(self.read(existing), "人工核对过的原文")


if __name__ == "__main__":
    unittest.main()
