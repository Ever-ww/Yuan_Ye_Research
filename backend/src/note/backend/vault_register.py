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
# Stock guides with Read notes, including vaults created before Wiki or
# before the paragraph on deleting a selection was added.
READ_GUIDES = {
    "3f904dd4a6840f6e92a9077d0b00a01de652376704ccea32e2d3c32d2445544f",
    "8aa22844094adf3668a6ad278f30c6f725b29b44809d458ca03d2235c64f4db9",
    "5c413fc09e41dda974bd339dc4d76fd7058c77a53403db9f7609cdd75bd81f7e",
    "9fbaa94433e922eea2444848acac345d59c2397b9adb51c7247733d6bfec29b1",
    "d344152c44bdf2c41a00ec0bb7a0822b2ab782b43fb2d8b4cc4e4e5df81db7f2",
}
CITATION_SECTION = "## 小记的论文引用"
# Stock citation sections, with and without Wiki. Replace only this section.
CITATION_GUIDES = {
    "5d6ecccb0ee9fcffbeded7fd2a5180da408b94b9749d887075f236c1805a37b7",
    "e5802c66bf67b3738dfa7d293cbe2cb5bfdd4f670069dadde9498ec2dfb08393",
    "71892ca445dfabb65f13d19d1beed13fe081314839c0a3e9e9526d2e4e3b83c7",
    "d07afa23d7cd729411dd06c026e3df26814650d5eac3527d65e416f8abe8b557",
    "9061c716bac543f0085e3507fd17690b6daf25d51e5664587eafbefc23456ae7",
    "e9b828424ccf313ab1840b15152354b8ca7cd4d47c21edd26992524bf62b6ae0",
    # Initial automatic backfill, also appended to stock vaults predating deletion.
    "5dd665cd60986b37978b45a37d2259b885b6ce5195b12cd0cf67569b0b59fbf6",
    "ecfe6f635253567e5cbc13a2d32ee25dc7ac71ac3e99232b80c3486dec15c675",
    "6ea07d57020253cb5b3c8270a882d53e891e7e16a9363d6b64a912f9edbe5d4b",
    "9e32b6b7e14d12e6725ce00cac844a3bad1b6a42f3605ea43e6d820c64da7bf8",
    # v0.1.14 allowed paraphrased evidence. Only replace unedited templates.
    "8fdbddf41820486708a7bdea5ed1c930f4c6d57d38a7b89b15cfddc7b60e3f4e",
    "b78ed25ed53d0244a28af3704f918d949a4f3fd866df5e5fcb7b556a883f7fa2",
    "38f60a32464764d49f3a9eeec2ba55cdd8767017f3b927587d6020af8301ab41",
    "2cb7ee5cd72cf4e54dc2f62da38a5830c54f416d146b2ccd412931e545223156",
}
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
    if not original:
        return False
    normalized = re.sub(r'(?m)^created: "\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d"$', 'created: "{{created}}"',
                        original.replace("\r\n", "\n"), count=1)
    digest = _digest(normalized)
    if digest in CITATION_GUIDES:
        prefix, _, old = original.partition(CITATION_SECTION)
        section = template.read_text(encoding="utf-8").split(CITATION_SECTION, 1)[1]
        if old.startswith("\r\n"):
            section = section.replace("\n", "\r\n")
        _write(path, original, prefix + CITATION_SECTION + section)
        return True
    for guides, heading in ((OLD_GUIDES, SECTION), (REGISTER_GUIDES, AUTOMATION_SECTION),
                            (AUTOMATION_GUIDES, READ_SECTION), (READ_GUIDES, CITATION_SECTION)):
        if digest in guides:
            section = template.read_text(encoding="utf-8").split(heading, 1)[1]
            gap = "\n" if original.endswith("\n") else "\n\n"
            suffix = gap + heading + section
            if "\r\n" in original:
                suffix = suffix.replace("\n", "\r\n")
            _write(path, original, original + suffix)
            return True
    return False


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
        events.append("更新 `AGENTS.md` 中小记的论文引用规则。")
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
