"""Check quotations against one physical PDF page at a time, locally."""

import re
from pathlib import Path

from pypdf import PdfReader


# Do not use NFKC or case folding: they also change units, exponents and symbols.
_LIGATURES = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st"})
_WRAP = re.compile(r"(?<=[A-Za-z])[-‐\u00ad][ \t]*\r?\n[ \t]*(?=[a-z])")
_COLUMN = re.compile(r"\S.*?(?= {6,}|$)")


def _normalize(text: str) -> str:
    # A line-ending hyphen may be discretionary or part of the spelling.
    text = _WRAP.sub("\u00ad", text.translate(_LIGATURES))
    return " ".join(text.split())


def _runs(layout: str):
    """Keep adjacent lines of each column together, never join across a gutter."""
    active: dict[int, list[str]] = {}
    for row in layout.splitlines():
        current: dict[int, list[str]] = {}
        for part in _COLUMN.finditer(row):
            x = part.start()
            # Allow a small first-line indent, but not a jump to another column.
            near = (k for k in range(x - 6, x + 7) if k in active)
            prev = min(near, key=lambda k: abs(k - x), default=x)
            lines = active.pop(prev, [])
            lines.append(part.group())
            current[x] = lines
        for lines in active.values():
            yield _normalize("\n".join(lines))
        active = current
    for lines in active.values():
        yield _normalize("\n".join(lines))


def _boundary(text: str, index: int) -> bool:
    if index == 0 or index == len(text):
        return True
    left, right = text[index - 1], text[index]
    if (left.isalnum() or left == "_") and (right.isalnum() or right == "_"):
        return False
    # Reject cuts inside compounds, decimal values, signed numbers and units.
    joiners = "-‐\u00ad/'’"
    if left in joiners and right.isalnum() and index >= 2 and text[index - 2].isalnum():
        return False
    if right in joiners and left.isalnum() and index + 1 < len(text) and text[index + 1].isalnum():
        return False
    if right.isdigit() and (left in "+-−±.," or
                            (left == " " and index >= 2 and text[index - 2] in "+-−±")):
        return False
    if left.isdigit():
        if right in "%‰°" or (right in ".," and index + 1 < len(text) and text[index + 1].isdigit()):
            return False
        if right == " " and index + 1 < len(text) and (text[index + 1].isalpha() or text[index + 1] in "%‰°"):
            return False
    return True


def _contains(text: str, quote: str) -> bool:
    pattern = re.escape(quote)
    if "\u00ad" in text:
        # Only a break in the PDF can account for a missing hyphen.
        pattern = re.sub(r"(?<=[A-Za-z])(?=[a-z])", "\u00ad?", pattern)
        pattern = pattern.replace(r"\-", "[-\u00ad]").replace("‐", "[‐\u00ad]")
    return any(_boundary(text, m.start()) and _boundary(text, m.end()) for m in re.finditer(pattern, text))


def verify_quotes(path: Path, quotes: list[tuple[int, str]]) -> tuple[int, str] | None:
    """Return the first failing page and a safe reason. Do not retain PDF text."""
    pages: dict[int, list[str]] = {}
    for number, quote in quotes:
        pages.setdefault(number, []).append(_normalize(quote).replace("\u00ad", "-"))
    if not pages:
        return None

    number = next(iter(pages))
    try:
        with path.open("rb") as stream:
            reader = PdfReader(stream, strict=False)
            for number, requests in pages.items():
                if number < 1:
                    return number, "unreadable"
                page = reader.pages[number - 1]
                try:
                    layout = page.extract_text(extraction_mode="layout", layout_mode_space_vertically=False)
                except Exception:
                    layout = ""
                runs = list(_runs(layout))
                if not runs:
                    plain = _normalize(page.extract_text())
                    if not plain:
                        return number, "unreadable"
                    runs = [plain]
                for quote in requests:
                    if not quote or not any(_contains(text, quote) for text in runs):
                        return number, "mismatch"
    except Exception:
        return number, "unreadable"
    return None
