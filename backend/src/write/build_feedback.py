"""Short-lived, revision-bound compiler feedback for the project's writer."""

import re
from dataclasses import dataclass
from uuid import uuid4

from fastapi import HTTPException

from yy.diagnostics import log_event


_ENVIRONMENT = re.compile(
    r"编译超时|无法执行本机|未检测到所选编译器|请补充安装|请选择有效的 \.tex|"
    r"找不到指定的文件|permission denied|no space left on device|cannot find (?:the )?format file",
    re.I,
)
_DIAGNOSTIC = re.compile(
    r"^!|^l\.\d+|:\d+:\s|^error:|^I (?:couldn't|found)|^---line |"
    r"^LaTeX Error|^Package .+ Error|^Undefined control sequence|^Emergency stop", re.I,
)


@dataclass
class BuildFeedback:
    revision: str
    engine: str
    passed: bool
    artifact: str | None
    repair_id: str | None = None
    diagnostics: dict | None = None


def remember(store, uid, status, files, artifact=None):
    """Called with the store lock. Never accept paths or diagnostic text from a client."""
    # Both a manual build and an observed Orca build can produce a PDF despite
    # errors. The TeX transcript and repair excerpts stay out of diagnostics.
    log_event("write", "compile.result", level="info" if status["ok"] else "warn",
              engine=status["engine"], ok=status["ok"], native=bool(status.get("native")),
              hasPdf=bool(status.get("hasPdf")), issues=len(status.get("issues", [])),
              missingDependency=any(issue.get("dependencyHint") for issue in status.get("issues", [])))
    reports = store.build_feedback
    reports.pop(uid, None)
    report = BuildFeedback(status["revision"], status["engine"], status["ok"], artifact)
    reports[uid] = report
    if len(reports) > 24:
        del reports[next(iter(reports))]
    if status["ok"] or not status["log"]:
        return
    issues = status["issues"]
    if any(issue.get("dependencyHint") for issue in issues) or _ENVIRONMENT.search(status["log"]):
        return
    problems, excerpts = [], {}
    for issue in issues[:12]:
        path, line = issue["path"], issue["line"]
        problems.append({"文件": path, "行": line, "信息": issue["message"][:300]})
        if not line or path not in files or len(excerpts) >= 4 or path in excerpts:
            continue
        if not path.lower().endswith((".tex", ".bib", ".sty", ".cls", ".tikz", ".ltx")):
            continue
        lines = files[path].decode("utf-8-sig", errors="replace").splitlines()
        start = max(0, line - 4)
        excerpts[path] = {"起始行": start + 1, "内容": "\n".join(lines[start:line + 3])[:1400]}
    # Keep diagnostic lines, not the full TeX transcript or environment dump.
    messages = list(dict.fromkeys(line[:400] for line in status["log"].splitlines()
                                  if _DIAGNOSTIC.search(line)))
    if not problems and not messages:
        return
    report.repair_id = uuid4().hex
    report.diagnostics = {
        "编译器": status["engine"], "错误": problems,
        "日志摘录": "\n".join(messages)[:2200], "错误附近源码": excerpts,
    }
    status["repairId"] = report.repair_id


def attach(store, uid, meta, status):
    """Never attach a later failed build's diagnostics to a previous preview."""
    report = store.build_feedback.get(uid)
    if (report and report.repair_id and report.artifact and report.artifact == meta.get("key")
            and report.revision == status["revision"]):
        status["repairId"] = report.repair_id


def lookup(store, uid, revision, key):
    report = store.build_feedback.get(uid)
    if not report or report.revision != revision or report.repair_id != key or not report.diagnostics:
        raise HTTPException(409, "编译结果已变更，请重新编译后再修复。")
    return report.diagnostics
