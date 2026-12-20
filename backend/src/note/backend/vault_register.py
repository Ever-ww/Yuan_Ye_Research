"""Dated Markdown inventory for the local Note vault, based on NoteDiscovery's index."""

import hashlib
import re
import stat
from datetime import datetime
from pathlib import Path
from tempfile import NamedTemporaryFile

from . import note_index
from .utils import _scan_cache_invalidate, ensure_index_built


# Unmodified YY guide templates before and after Wiki support, excluding the
# per-vault created value. Never identify a generated guide just by its title.
OLD_GUIDES = {
    "4b9175796dadb3f855ab6be9276b4d6c9b559261ff0062e8ae613ccb31af9096",
    "1d73ee4c0eaee27e9c6f7f80d4c2b2904cc4973264f915e5bd838e150c40a194",
}
SECTION = "## 维护文件索引与更新日志"
REGISTER_GUIDES = {
    "ce890df06a14fca718f940154cd64cbe5761ebd496b74e11c65d4c18a0ef074d",
    "1b5c12280e0278c90295edfafdc3b82e48a6247a167ae138760b1a759ce61ed9",
}
AUTOMATION_SECTION = "## 小记的论文订阅与科研日记"
AUTOMATION_GUIDES = {
    "97e43657d3a4b20955138bbfda37a1e88b2648590912d45a5fb789e6190b7350",
    "29aafd23fb47cf8d02d63874c7282e8f9f2c068fb5f4b479ac9fcb1040fa4afa",
}
READ_SECTION = "## Read 选区个人笔记"
LOG_MARK = "<!-- YY:Note:logs -->"
TABLE = re.compile(r"<!-- YY:Note:index ([0-9a-f]{64}) -->\r?\n(.*?)\r?\n<!-- /YY:Note:index -->", re.S)
HEADER = "| 文件路径 | 最后修改时间（本地） | 大小（字节） |\n| --- | --- | ---: |"


def _digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _read(path: Path):
    """Return None for a missing file, an unmanaged empty value for unsafe targets."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        return ""
    try:
        return path.read_bytes().decode("utf-8")
    except UnicodeError:
        return ""


def _write(path, before, content, *, root=None):
    # Don't replace an unrelated note created or edited since the initial read.
    if before == content:
        return
    if before is None:
        with path.open("x", encoding="utf-8", newline="") as stream:
            stream.write(content)
    elif content.startswith(before):
        if _read(path) != before:
            raise OSError("维护文件已变化，下次刷新时重试。")
        with path.open("a", encoding="utf-8", newline="") as stream:
            stream.write(content[len(before):])
    else:
        # Finish the replacement before touching a table with user annotations.
        stream = NamedTemporaryFile(dir=path.parent, prefix=".yy-index-", delete=False)
        temporary = Path(stream.name)
        try:
            with stream:
                stream.write(content.encode("utf-8"))
            if _read(path) != before:
                raise OSError("文件索引已变化，下次刷新时重试。")
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    note_index.on_note_saved(str(root or path.parent), path, content)
    _scan_cache_invalidate()


def upgrade_guide(root, template):
    path = root / "AGENTS.md"
    original = _read(path)
    if not original or READ_SECTION in original:
        return False
    normalized = re.sub(r'(?m)^created: "[^"\n]+"$', 'created: "{{created}}"',
                        original.replace("\r\n", "\n"), count=1)
    digest = _digest(normalized)
    if digest not in OLD_GUIDES | REGISTER_GUIDES | AUTOMATION_GUIDES:
        return False
    heading = SECTION if digest in OLD_GUIDES else AUTOMATION_SECTION if digest in REGISTER_GUIDES else READ_SECTION
    section = template.read_text(encoding="utf-8").split(heading, 1)[1]
    _write(path, original, original + "\n" + heading + section)
    return True


def _page(kind, title, now):
    return f"""---
title: "{title}"
type: "{kind}"
domain: "科研管理"
tags: [科研笔记, {title}]
created: "{now}"
status: "使用中"
source: "YY-Research"
---

# {title}

"""


def _inventory(root):
    ensure_index_built(str(root))
    rows = {}
    for path, record in note_index.get_index().all_note_records():
        if path.casefold() in {"index.md", "logs.md"} or any(p.startswith(".") for p in path.split("/")):
            continue
        # Code spans keep filenames out of the knowledge graph. Protect table
        # separators and delimiters, including names imported from other OSes.
        name = path.replace("%", "%25").replace("`", "%60").replace("|", "%7C")
        name = name.replace("\r", "%0D").replace("\n", "%0A")
        modified = datetime.fromtimestamp(record.mtime).astimezone()
        rows[f"`{name}`"] = f"{modified:%Y-%m-%d %H:%M:%S}<!--{modified:%f}--> | {record.size}"
    return rows


def _changes(previous, rows):
    for path in sorted(previous.keys() - rows.keys()):
        yield f"移出索引 · {path}"
    for path in sorted(rows):
        if path not in previous:
            yield f"新增 · {path}"
        elif rows[path] != previous[path]:
            yield f"更新 · {path}"


def sync_register(root, now, logger, *, upgraded=False):
    index, logs = root / "index.md", root / "logs.md"
    old_index, old_logs = _read(index), _read(logs)
    rows = _inventory(root)
    lines = [HEADER, *(f"| {name} | {rows[name]} |" for name in sorted(rows))]
    table = "\n".join(lines)
    block = f"<!-- YY:Note:index {_digest(table)} -->\n{table}\n<!-- /YY:Note:index -->"
    events = []
    if upgraded:
        events.append("为 `AGENTS.md` 补充笔记库维护规则和 Read 选区个人笔记说明。")
    if old_index is None:
        content = _page("索引", "文件索引", now) + (
            "编写与维护规则见 [[AGENTS|科研笔记编写指南]]，历史变更见 [[logs|更新日志]]。\n\n"
            "## Markdown 文件清单\n\n"
            "路径从笔记库根目录开始。清单自动更新，排除隐藏文件及索引、日志自身。\n\n"
            + block + "\n\n## 用途补充\n\n可在这里说明文件用途、关联项目或阅读顺序。\n"
        )
        events.append(f"建立 `index.md`，收录 {len(rows)} 份文件。")
    else:
        matches = list(TABLE.finditer(old_index))
        match = matches[0] if len(matches) == 1 else None
        old_table = match[2].replace("\r\n", "\n") if match else ""
        if not match or _digest(old_table) != match[1]:
            logger.warning("保留已有 index.md，未找到完整的自动清单。")
            content = old_index
        elif old_table == table:
            content = old_index
        else:
            previous = dict(line[2:-2].split(" | ", 1) for line in old_table.split("\n")[2:])
            events.extend(_changes(previous, rows))
            content = old_index[:match.start()] + block + old_index[match.end():]
    _write(index, old_index, content)

    if old_logs is None:
        history = _page("日志", "更新日志", now) + (
            LOG_MARK + "\n\n按本机检测时间追加变更。文件清单见 `index.md`，记录规则见 `AGENTS.md`。\n\n"
        )
        events.insert(0, "启用 `logs.md`，开始记录笔记库变更。")
    elif LOG_MARK not in old_logs:
        logger.warning("保留已有 logs.md，未找到自动日志标记。")
        return
    else:
        history = old_logs
    if events:
        stamp = now.replace("T", " ")
        entries = "".join(f"- {stamp} · {event}\n" for event in events)
        _write(logs, old_logs, history + ("" if history.endswith("\n") else "\n") + entries)
