"""Real inventory, graph and backlink checks in a disposable Note vault."""

import hashlib
import logging
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src/note"))
from backend import note_index
from backend.utils import get_backlinks, scan_notes_fast_walk
from backend.vault_register import OLD_INTRO, OLD_RULE, TABLE
from plugins.research_notes import GUIDE, Plugin


class RegisterTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.index = self.root / "index.md"
        self.logs = self.root / "logs.md"
        note_index.get_index().reset()
        self.addCleanup(note_index.get_index().reset)
        self.plugin = Plugin()
        self.plugin.setup(SimpleNamespace(notes_dir=self.root, logger=logging.getLogger("test-register")))

    def refresh(self):
        scan_notes_fast_walk(str(self.root), use_cache=False, include_media=True)
        self.plugin.on_vault_change()

    def sources(self, target):
        return {item["path"] for item in get_backlinks(str(self.root), target)}

    def test_complete_graph_without_rewriting_notes_or_creating_self_edges(self):
        self.plugin.on_app_startup()
        name = "A (B) [1] #100% · 123.md"
        files = {
            "论文/" + name: '---\ntitle: "表格 | 检索 [[假链接]]"\nyear: 2026\n---\n仅正文可见',
            "引用/" + name: '---\ntitle: "同名证据"\n---\n> Evidence',
            "个人笔记/日记/手稿.md": "手写内容",
            "个人笔记/Agent日记/index.md": "子索引",
            "个人笔记/Agent日记/日记.md": "[[index|总目录]]",
            "方法/假链接.md": "",
            "方法/实验.MD": "示例",
            "没有分类.md": "",
        }
        for path, content in files.items():
            (self.root / path).write_bytes(content.encode())
        for path in [".hidden.md", "论文/.draft.md", "图片.png"]:
            (self.root / path).write_text("不可收录", encoding="utf-8")
        self.refresh()
        text = self.index.read_text("utf-8")
        self.assertIn("表格 &#124; 检索 &#91;&#91;假链接&#93;&#93; · 2026", text)
        self.assertNotRegex(text, r"仅正文可见|手写内容|\.hidden|\.draft|图片\.png")
        targets = [(src, dest) for src, dest, _ in note_index.get_graph_data()[1]]
        self.assertCountEqual([dest for src, dest in targets if src == "index.md"],
                              [*files, "AGENTS.md", "logs.md"])
        self.assertIn(("个人笔记/Agent日记/日记.md", "index.md"), targets)
        self.assertEqual(self.sources("个人笔记/Agent日记/index.md"), {"index.md"})
        for path, content in files.items():
            self.assertIn("index.md", self.sources(path), path)
            self.assertEqual((self.root / path).read_bytes(), content.encode())
        before = self.index.read_bytes(), self.logs.read_bytes()
        self.refresh()
        self.assertEqual(before, (self.index.read_bytes(), self.logs.read_bytes()))
        (self.root / "论文" / name).unlink()
        self.refresh()
        self.assertNotIn("表格", self.index.read_text("utf-8"))
        self.assertIn("index.md", self.sources("引用/" + name))

    def test_preserve_existing_guide_history_and_manual_sections_on_upgrade(self):
        guide = self.root / "AGENTS.md"
        current = GUIDE.read_text("utf-8")
        rule = next(line for line in current.splitlines() if line.startswith("2. 根 `index.md`"))
        stamp = "2026-12-19T09:00:00+08:00"
        guide.write_text(current.replace(rule, OLD_RULE).replace("{{created}}", stamp), encoding="utf-8")
        self.plugin.on_app_startup()
        self.assertIn(stamp, guide.read_text("utf-8"))
        self.assertIn(rule, guide.read_text("utf-8"))
        path = self.root / "论文" / "相同.md"
        path.write_text('---\ntitle: "题名"\n---\n', encoding="utf-8")
        self.refresh()
        table = TABLE.search(self.index.read_text("utf-8"))[2]
        rows = ["| 文件路径 | 最后修改时间（本地） | 大小（字节） |", "| --- | --- | ---: |"]
        for line in table.splitlines()[2:]:
            if " | — | — |" not in line:
                rows.append("| " + line.split(" | ", 1)[1])
        old = "\n".join(rows)
        digest = hashlib.sha256(old.encode()).hexdigest()
        body = f"# 说明\n\n{OLD_INTRO}\n\n<!-- YY:Note:index {digest} -->\n{old}\n<!-- /YY:Note:index -->\n\n手写用途\n"
        self.index.write_bytes(body.replace("\n", "\r\n").encode())
        original = self.logs.read_bytes()
        self.refresh()
        self.assertIn("[题名](", self.index.read_text("utf-8"))
        self.assertTrue(self.index.read_text("utf-8").endswith("手写用途\n"))
        self.assertTrue(self.logs.read_bytes().startswith(original))
        change = self.logs.read_bytes()[len(original):].decode()
        self.assertIn("全库笔记链接", change)
        self.assertNotIn("相同.md", change)
        self.assertNotIn("移出索引", change)
