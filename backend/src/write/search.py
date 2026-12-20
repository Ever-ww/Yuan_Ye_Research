"""Literal, version-checked search/replace across author-owned text files."""
import re

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .manuscript import extension, MAX_TEXT


class Query(BaseModel):
    query: str = Field(min_length=1, max_length=2000)


class Replace(Query):
    revision: str
    replacement: str = Field(max_length=2000)


def router(store):
    routes = APIRouter(prefix="/projects/{uid}")

    def documents(uid):
        for item in store.files(uid):
            path = item["path"]
            if item["kind"] == "file" and extension(path) in {"tex", "bib", "cls", "sty", "tikz", "ltx", "pgf"}:
                try:
                    yield path, store.read(uid, path).decode("utf-8")
                except UnicodeError:
                    continue

    @routes.get("/citations")
    def citations(uid: str):
        keys = set()
        with store.lock:
            for path, text in documents(uid):
                if path.lower().endswith(".bib"):
                    keys.update(re.findall(r"@\w+\s*[{(]\s*([^\s,]{1,200})\s*,", text))
        return sorted(keys)[:8000]

    @routes.post("/find")
    def find(uid: str, info: Query):
        count = 0
        rows = []
        with store.lock:
            for path, text in documents(uid):
                count += text.count(info.query)
                if len(rows) < 100 and info.query in text:
                    for line, fragment in enumerate(text.splitlines(), 1):
                        pos = fragment.find(info.query)
                        if pos >= 0:
                            rows.append(dict(path=path, line=line, sample=fragment[max(0,pos-32):pos+74]))
                        if len(rows) == 100:
                            break
        return dict(count=count, rows=rows)

    @routes.post("/replace")
    def replace(uid: str, info: Replace):
        changes = {}
        total = 0
        with store.lock:
            for path, text in documents(uid):
                n = text.count(info.query)
                if not n:
                    continue
                if len(text) + n * (len(info.replacement)-len(info.query)) > MAX_TEXT:
                    raise HTTPException(413, "替换结果过大。")
                data = text.replace(info.query, info.replacement).encode()
                total += len(data)
                if len(data) > MAX_TEXT or total > 64*1024*1024:
                    raise HTTPException(413, "替换结果过大。")
                changes[path] = data
            if not changes:
                raise HTTPException(409, "当前已无匹配项。")
            return store.apply(uid, changes, info.revision, "项目内批量替换")

    return routes
