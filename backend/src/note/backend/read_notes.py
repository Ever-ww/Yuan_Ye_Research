"""Personal PDF annotations kept in one human-readable Markdown file per Read ID."""

import html
import json
import re
import stat
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .vault_register import _read, _write


FOLDER = "Read个人笔记"
ID_PATTERN = r"^[a-f0-9]{32}$"
MAX_FILE = 4 * 1024 * 1024
START = "<!-- YY:Read:selection "
END = "<!-- /YY:Read:selection -->"
ENTRY = re.compile(
    r"^<!-- YY:Read:selection (?P<meta>[^\r\n]+) -->\r?\n"
    r"(?P<quote>(?:> [^\r\n]*\r?\n)+)\r?\n"
    r"(?P<text>[\s\S]*?)\r?\n<!-- /YY:Read:selection -->\r?$", re.M)


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class Rect(Body):
    page: int = Field(ge=1)
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def bounds(self):
        if self.x + self.w > 1.00001 or self.y + self.h > 1.00001:
            raise ValueError("选区超出页面")
        return self


class Selection(Body):
    id: str = Field(pattern=ID_PATTERN)
    page: int = Field(ge=1)
    rects: list[Rect] = Field(min_length=1, max_length=512)
    quote: str = Field(min_length=1, max_length=16000, pattern=r"\S")
    text: str = Field(min_length=1, max_length=8000, pattern=r"\S")

    @model_validator(mode="after")
    def page_matches(self):
        if self.page != self.rects[0].page:
            raise ValueError("页码与选区不一致")
        return self

    @field_validator("quote", "text")
    @classmethod
    def plain_lines(cls, value):
        if "\0" in value or "YY:Read:" in value:
            raise ValueError("请勿使用 Read 笔记的保留标记")
        return value.replace("\r\n", "\n").replace("\r", "\n")


class Draft(Selection):
    title: str = Field(min_length=1, max_length=1000, pattern=r"^[^\x00-\x1f]+$")
    filename: str = Field(min_length=1, max_length=255, pattern=r"^[^\x00-\x1f]+$")
    previousText: str | None = Field(default=None, max_length=8000)

    @field_validator("title", "filename")
    @classmethod
    def valid_label(cls, value):
        if not value.strip() or "YY:Read:" in value:
            raise ValueError("论文名称或文件名无效")
        return value


class Entry(Selection):
    createdAt: str = Field(pattern=r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$")


def _plain(info, directory=False):
    return (not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def _find(root, paper):
    folder = root
    for part in ("个人笔记", FOLDER):
        folder = folder / part
        if not _plain(folder.lstat(), True) or folder.resolve() != folder:
            raise HTTPException(409, "请检查 Note 中的个人笔记目录，不能使用链接。")
    # The suffix keeps renaming a paper in Read independent of its original title.
    matches = list(folder.glob(f"* · {paper[:12]}.md"))
    if not matches:
        return folder, None, {}
    if len(matches) != 1:
        raise HTTPException(409, "同一论文有多份个人笔记，请在 Note 中核对文件。")
    path = matches[0]
    info = path.lstat()
    if not _plain(info) or info.st_size > MAX_FILE:
        raise HTTPException(409, "笔记必须为 4 MiB 以内的普通 Markdown 文件。")
    content = _read(path)
    if (not content or content.count("<!-- YY:Read:paper ") != 1
            or f"<!-- YY:Read:paper {paper} -->" not in content):
        raise HTTPException(409, "已有文件缺少匹配的 Read 标记，已保留原文。")
    entries = {}
    try:
        for match in ENTRY.finditer(content):
            source = match["quote"].replace("\r\n", "\n").removesuffix("\n")
            quote = "\n".join(html.unescape(line[2:]) for line in source.split("\n"))
            item = Entry(**json.loads(match["meta"]), quote=quote, text=match["text"])
            entries[item.id] = item, match
        if len(entries) != content.count(START) or len(entries) != content.count(END):
            raise ValueError
    except (ValueError, TypeError, RecursionError):
        raise HTTPException(409, "选区笔记标记不完整或有重复，请在 Note 中核对原文。") from None
    return path, content, entries


def _literal(value):
    # A PDF excerpt may contain HTML, image links or Wiki syntax. Render it as text.
    return re.sub(r"[\\\[\]*_~\x60$]", lambda m: f"&#{ord(m[0])};", html.escape(value, quote=False))


def _header(paper, draft, now):
    fields = dict(title=draft.title, type="个人笔记", domain="待分类", tags=["个人笔记", "Read"],
                  created=now, status="待整理", source=draft.filename, read_id=paper)
    header = "\n".join(f"{k}: {json.dumps(v, ensure_ascii=False)}" for k, v in fields.items())
    return f"---\n{header}\n---\n\n<!-- YY:Read:paper {paper} -->\n\n# {_literal(draft.title)}\n"


def _heading(item):
    stamp = item.createdAt[:19].replace("T", " ")
    return f"## 第 {item.page} 页 · {stamp}"


def _block(item):
    meta = item.model_dump_json(exclude={"text", "quote"})
    quote = "\n".join("> " + _literal(line) for line in item.quote.split("\n"))
    return f"\n{_heading(item)}\n\n{START}{meta} -->\n{quote}\n\n{item.text}\n{END}\n"


def delete_note(root: Path, paper: str, expected: Entry):
    """Compare the full selection under the plugin lock, then splice the original Markdown."""
    path, before, entries = _find(root, paper)
    saved = entries.get(expected.id)
    if not saved or saved[0] != expected:
        raise HTTPException(409, "这段笔记已修改或删除，请刷新后核对。")
    start, end = saved[1].span()
    # Match only the exact generated heading immediately above this block,
    # including at most one separator line. Preserve hand-written headings.
    heading = _heading(expected)
    pattern = re.compile(rf"^(?:\r?\n)?{re.escape(heading)}\r?\n\r?\n\Z", re.M)
    generated = pattern.search(before, max(0, start - len(heading) - 6), start)
    if generated:
        start = generated.start()
    if before.startswith("\n", end):  # ENTRY consumes the optional CR but not LF.
        end += 1
    _write(path, before, before[:start] + before[end:], root=root)
    return {"deleted": True, "id": expected.id}


def read_notes(root: Path, paper: str, draft: Draft | None, now: str, stem: str):
    """The plugin serializes these operations with vault register changes."""
    path, before, entries = _find(root, paper)
    if draft is None:
        return {"items": [item for item, _ in entries.values()],
                "path": path.relative_to(root).as_posix() if before else None}
    newline = "\r\n" if before and "\r\n" in before else "\n"
    if draft.id in entries:
        item, match = entries[draft.id]
        start, end = match.span("text")
        if (item.page, item.quote) != (draft.page, draft.quote):
            raise HTTPException(409, "原文与已有选区不一致，请刷新后再试。")
        if item.text == draft.text:
            return item
        if item.text != draft.previousText:
            raise HTTPException(409, "这段笔记已有更新，请保留输入，刷新后再补充。")
        item.text = draft.text
        content = before[:start] + item.text.replace("\n", newline) + before[end:]
    else:
        if draft.previousText is not None:
            raise HTTPException(409, "原笔记已移除，请确认后重新保存。")
        if before is None:
            if not stem or stem != Path(stem).name:
                raise HTTPException(422, "论文名称无效。")
            path = path / f"{stem} · {paper[:12]}.md"
        item = Entry(**draft.model_dump(include=set(Selection.model_fields)), createdAt=now)
        content = (before or _header(paper, draft, now)) + _block(item).replace("\n", newline)
    if len(content.encode("utf-8")) > MAX_FILE:
        raise HTTPException(413, "这篇论文的个人笔记已达 4 MiB，请先在 Note 中整理。")
    _write(path, before, content, root=root)
    return item
