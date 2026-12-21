"""Resolve a repository-level license at one revision. Never inherit from child skills."""
import re

from yy.skill_licenses import canonical_license, identify_license, is_notice_name


_HINTS = {"readme", "readme.md", "readme.markdown", "readme.rst", "skill.md", "package.json"}
_PRIMARY = re.compile(r"(?:licen[cs]es?|copying)(?:[-_.][a-z0-9_.-]{1,80})?", re.I | re.ASCII)


_DECLARED = re.compile(
    r"(?im)^\s*(?:#+\s*)?(?:spdx-license-identifier|licen[cs]e|许可证|许可协议|授权协议)\s*[:：]\s*\S"
    r"|^\s*(?:this (?:project|work|repository) is )?licensed under\s+\S"
    r'|^\s*\{?\s*"licenses?"\s*:\s*(?!null)\S')


def evidence_name(path):
    return isinstance(path, str) and (path.lower() in _HINTS or bool(_PRIMARY.fullmatch(path)))


def check_repository(paths, read, api_id=""):
    """read must return verified text. Propagate temporary failures for retry."""
    api = canonical_license(api_id)
    files = sorted({p for p in paths if evidence_name(p)}, key=lambda p: (p.casefold(), p))
    primary = [p for p in files if _PRIMARY.fullmatch(p)]
    candidates = primary or files
    ids = {api} if api else set()
    source = ""
    unresolved = len(candidates) > 3
    for path in candidates[:3]:
        if primary and not is_notice_name(path):
            # A custom suffix could describe a second license or special terms.
            unresolved = True
            continue
        text = read(path)
        value = identify_license(text, path) if isinstance(text, str) else ""
        if value:
            ids.add(value)
            source = source or path
        elif primary or text is None or (isinstance(text, str) and _DECLARED.search(text)):
            # Do not accept another manifest's permissive fallback over an
            # explicit custom or compound declaration in the same directory.
            unresolved = True
    if unresolved or len(ids) > 1:
        return dict(license="", licenseStatus="review", licensePath=candidates[0])
    if ids:
        return dict(license=ids.pop(), licenseStatus="identified", licensePath=source)
    return dict(license="", licenseStatus="unknown", licensePath="")


def summaries_allowed(record):
    code = canonical_license(record.get("license"))
    return bool(code and record.get("licenseStatus", "identified") == "identified"
                and not any(flag in code for flag in ("-NC-", "-ND-", "BUSL-", "PolyForm-Noncommercial")))
