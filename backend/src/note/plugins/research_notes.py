"""YY research vault defaults, using NoteDiscovery's startup and new-note hooks."""

import json
import re
from datetime import datetime
from pathlib import Path, PurePosixPath
from threading import Lock

from fastapi import APIRouter, HTTPException, Path as PathParam
from pydantic import BaseModel, ConfigDict, Field

from backend.read_notes import FOLDER, ID_PATTERN, Draft, Entry, delete_note, read_notes
from backend.utils import _scan_cache_invalidate, resolve_vault_folder
from backend.vault_register import sync_register, upgrade_guide

# NoteDiscovery can load this plugin outside the YY worker.
try:
    from yy.diagnostics import span
except ModuleNotFoundError as exc:
    if exc.name not in {"yy", "yy.diagnostics"}:
        raise
    from contextlib import nullcontext

    def span(service, event, **fields):
        return nullcontext(fields)


FOLDERS = ("元数据", "论文", "方法", "引用", "思路", "个人笔记")
GUIDE = Path(__file__).with_name("research_guide.md")
INITIALIZED = ".yy-research-initialized"
PROJECT_MARK = ".yy-write-"


class WriteProject(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^[a-f0-9]{32}$")
    name: str = Field(min_length=1, max_length=150)


def _now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _project_id(folder: Path):
    # A marker moves with a renamed directory. Do not read any note contents.
    for marker in folder.glob(PROJECT_MARK + "*"):
        uid = marker.name[len(PROJECT_MARK):]
        if re.fullmatch(r"[a-f0-9]{32}", uid) and not marker.is_symlink() and marker.is_file():
            return uid
    return None


def _folder_name(name: str):
    # A Write title must remain one visible, linkable path component on Windows.
    name = re.sub(r'[<>:"/\\|?*#\[\]\x00-\x1f]', '-', name).strip(' ._')[:72].rstrip(' .')
    if not name or re.fullmatch(r'(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?', name):
        return "论文-" + (name or "未命名")
    return name


class Plugin:
    name = "YY 科研笔记"
    version = "1.1.0"
    enabled = True

    def setup(self, ctx):
        self.root = ctx.notes_dir
        self.logger = ctx.logger
        self.lock = Lock()

    def on_app_startup(self):
        marker = self.root / INITIALIZED
        first = not marker.exists() and not marker.is_symlink()
        with span("note", "vault.startup", firstRun=first) as metrics:
            if first:
                self._initialize(marker)
            personal = resolve_vault_folder(str(self.root), "个人笔记")
            if personal and personal.resolve() == self.root.resolve() / "个人笔记":
                for name in ("Agent日记", "日记", FOLDER):
                    try:
                        (personal / name).mkdir()
                    except FileExistsError:
                        pass  # Never replace an existing file or traverse a link.
            # Existing vaults also receive the register without recreating folders
            # the owner has renamed or removed since the first launch.
            upgraded = upgrade_guide(self.root, GUIDE)
            metrics["upgraded"] = upgraded
            sync_register(self.root, _now(), self.logger, upgraded=upgraded)

    def on_vault_change(self):
        with span("note", "vault.register"), self.lock:
            sync_register(self.root, _now(), self.logger)

    def _initialize(self, marker):
        for name in FOLDERS:
            try:
                (self.root / name).mkdir()
            except FileExistsError:
                if not (self.root / name).is_dir():
                    self.logger.warning("Note 目录名已被文件占用，已保留原文件：%s", name)

        guide = self.root / "AGENTS.md"
        if not guide.exists() and not guide.is_symlink():
            content = GUIDE.read_text(encoding="utf-8").replace("{{created}}", _now())
            with guide.open("x", encoding="utf-8", newline="\n") as stream:
                stream.write(content)
        marker.touch(exist_ok=False)

    def on_note_create(self, note_path: str, initial_content: str) -> str:
        # Imports, user templates and autosaves must be preserved verbatim.
        path = PurePosixPath(note_path.replace("\\", "/"))
        if initial_content or path.suffix.lower() != ".md" or not path.stem:
            return initial_content
        category = path.parts[0] if path.parts[0] in (*FOLDERS, "Wiki") else "笔记"
        fields = {
            "title": path.stem,
            "type": category,
            "domain": "待分类",
            "tags": [category],
            "created": _now(),
            "status": "待整理",
            "source": "本人" if category == "个人笔记" else "",
        }
        if category == "论文":
            fields.update(read_id="", doi="")
        elif category == "引用":
            fields.update(citekey="", doi="", locator="")
        elif category == "思路" and len(path.parts) >= 3:
            project = path.parts[1]
            folder = resolve_vault_folder(str(self.root), f"思路/{project}")
            fields.update(project=project, write_project_id=(_project_id(folder) if folder else None) or "")
        # JSON string literals and inline arrays are valid YAML, even for titles
        # with quotes, colons, or values like "true" and "2026-01-01".
        header = "\n".join(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
        return f"---\n{header}\n---\n\n"

    def get_routes(self):
        router = APIRouter()

        @router.post("/projects")
        def projects(items: list[WriteProject]):
            if not self.enabled:
                return {"created": 0}
            with span("note", "vault.projects", count=len(items)) as metrics, self.lock:
                created = self._ensure_projects(items)
                metrics["created"] = created
                return {"created": created}

        @router.get("/read-notes/{paper_id}")
        def selections(paper_id: str = PathParam(pattern=ID_PATTERN)):
            return self._selections(paper_id)

        @router.post("/read-notes/{paper_id}")
        def save_selection(draft: Draft, paper_id: str = PathParam(pattern=ID_PATTERN)):
            return self._selections(paper_id, draft)

        @router.delete("/read-notes/{paper_id}")
        def delete_selection(entry: Entry, paper_id: str = PathParam(pattern=ID_PATTERN)):
            return self._selections(paper_id, remove=entry)

        return router

    def _selections(self, paper_id, draft=None, *, remove=None):
        if not self.enabled:
            raise HTTPException(503, "请先启用 Note 的科研笔记插件。")
        try:
            operation = "selection.delete" if remove else "selection.save" if draft else "selection.load"
            with span("note", operation, editing=bool(draft and draft.previousText is not None)) as metrics, self.lock:
                now = _now()
                if remove:
                    result = delete_note(self.root, paper_id, remove)
                else:
                    result = read_notes(self.root, paper_id, draft, now, _folder_name(draft.title) if draft else "")
                if draft or remove:
                    sync_register(self.root, now, self.logger)
                else:
                    metrics["count"] = len(result["items"])
                return result
        except (OSError, RuntimeError) as exc:
            raise HTTPException(409, "请检查 Note 中的个人笔记目录、文件权限和并发更改。") from exc

    def _ensure_projects(self, items):
        root = resolve_vault_folder(str(self.root), "思路")
        if root is None or root.resolve() != self.root.resolve() / "思路":
            # Respect a user who removed or moved the original ideas directory.
            return 0
        known = set()
        for child in root.iterdir():
            if child.is_dir() and not child.is_symlink() and child.resolve() == root.resolve() / child.name:
                known.add(_project_id(child))
        created = 0
        for project in items:
            if project.id in known:
                continue
            name = _folder_name(project.name)
            # Never take over an existing unmarked directory, even if empty.
            for candidate in (name, f"{name} - {project.id[:8]}", f"{name} - {project.id}"):
                folder = root / candidate
                try:
                    folder.mkdir()
                except FileExistsError:
                    continue
                (folder / (PROJECT_MARK + project.id)).touch(exist_ok=False)
                known.add(project.id)
                created += 1
                break
            else:
                raise HTTPException(409, "思路中的项目目录名称已被占用，请检查同名目录。")
        if created:
            _scan_cache_invalidate()
        return created
