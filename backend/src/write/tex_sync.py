"""Bounded SyncTeX v1 fallback for a TeX distribution without the CLI.

Only source-line navigation is needed. Read points from the freshly generated
gzip file, ignore system inputs and never use the file to open named paths.
Approximate reverse matches always require confirmation in the UI.
"""

import gzip
import re
import time
import zlib
from pathlib import Path

# The v1 point may reuse the previous vertical coordinate with an '='.
POINT = re.compile(rb"([(\[hxkg$fv])(\d{1,8})(?:,(\d{1,8})(?:,-?\d{1,8})?)?:(-?\d{1,12}),(=|-?\d{1,12})")
SP_TO_BP = 72 / (72.27 * 65536)


def _points(stream, resolve, only_page):
    tags = {}
    ratio = SP_TO_BP
    magnification, unit, dx, dy = 1000, 1, 0, 0
    page, y, consumed = 0, 0, 0
    deadline = time.monotonic() + 4
    while row := stream.readline(16384):
        consumed += len(row)
        if len(row) >= 16384 or consumed > 48 * 1024 * 1024 or time.monotonic() >= deadline:
            return
        if row.startswith(b"Input:"):
            _, tag, name = row.rstrip().split(b":", 2)
            path = resolve(name.decode("utf-8", "replace"))
            if path:
                tags[tag] = path
        elif row.startswith(b"Magnification:"):
            magnification = int(row.partition(b":")[2])
        elif row.startswith(b"Unit:"):
            unit = int(row.partition(b":")[2])
        elif row.startswith(b"X Offset:"):
            dx = int(row.partition(b":")[2])
        elif row.startswith(b"Y Offset:"):
            dy = int(row.partition(b":")[2])
        elif row.startswith(b"{"):
            page = int(row[1:])
            ratio = unit * magnification * SP_TO_BP / 1000
            if only_page and page > only_page:
                return
        elif row.startswith(b"}"):
            page = 0
        elif page and (not only_page or only_page == page):
            point = POINT.match(row)
            if not point:
                continue
            kind, tag, number, left, top = point.groups()
            if top != b"=":
                y = int(top)
            if tag in tags and number and kind in (b"x", b"g", b"$", b"("):
                yield (tags[tag], int(number), page, int(left) * ratio + dx * SP_TO_BP,
                       y * ratio + dy * SP_TO_BP, kind == b"(")


def lookup(folder: Path, target, resolve) -> dict:
    source = folder / "output.synctex.gz"
    if not source.is_file() or source.is_symlink():
        return {}
    best, score = {}, float("inf")
    try:
        with gzip.open(source, "rb") as stream:
            for name, line, page, x, y, box in _points(stream, resolve, None if target.path else target.page):
                if line < 1:
                    continue
                if target.path:
                    if name != target.path or line != target.line:
                        continue
                    if not best:
                        best = {"page": page, "x": x, "y": y + 2, "width": 50, "height": 12}
                    elif page == best["page"] and abs(best["y"] - 2 - y) < 3:
                        best["width"] = max(best["width"], x - best["x"])
                    elif page != best["page"]:
                        break
                else:
                    # Word and glue points are generally closer to the true source
                    # line than the enclosing horizontal box of a paragraph.
                    gap = abs(y - target.y - 4) * 5 + abs(x - target.x) + (16 if box else 0)
                    if gap < min(score, 80):
                        score = gap
                        best = {"path": name, "line": line, "column": 1, "exact": False}
    except (OSError, EOFError, ValueError, OverflowError, zlib.error):
        return {}
    return best
