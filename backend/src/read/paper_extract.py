"""Conservative, local-only suggestions from the first PDF page."""

import re
import unicodedata
from pathlib import Path

from pypdf import PdfReader

from .publication import _DOI, _PREPRINT, _metadata_dois


# Small capitals and letter-spaced headings often decode as separate words.
_ENGLISH = r"\s*".join("ABSTRACT")
_KEYWORDS = r"\s*".join("KEYWORD")
_ABSTRACT = re.compile(
    rf"^(?:{_ENGLISH}(?=$|\s*[:：.‐–—-]|\s+(?-i:[A-Z]))|[【\[]?\s*摘\s*要\s*[】\]]?)\s*[:：.‐–—-]*\s*", re.I,
)
_SECTION = re.compile(
    r"^(?:(?:[0-9]{1,2}|I)[.、]?\s*)?"
    r"(?:I\s*NTRODUCTION\b|Background\b|Related work\b|References\b|Bibliography\b|"
    rf"{_KEYWORDS}(?:\s*S)?\b|Index terms\b|CCS concepts\b|(?:Fig(?:ure)?\.?|Table)\s*\d|"
    r"(?:一、)?(?:引言|绪论|前言)|参考文献|[【\[]?关\s*键\s*[词字]|[图表]\s*\d)",
    re.I,
)
_DRAFT = re.compile(
    r"arxiv\s*:\s*\d|(?:bio|med)rxiv|preprint\b|under review\b|submitted to\b|预印本", re.I,
)
_YEAR = r"(?:19|20)[0-9]{2}"
_VENUE = r"([^\W\d_][\w .,'’&–-]{1,119}?)"
_LABEL = re.compile(
    r"(?:Published as a (?:conference|journal) paper (?:at|in) |Published in:\s*|(?:Journal|期刊|刊名):\s*)"
    rf"{_VENUE}(?:,? +\(?({_YEAR})\)?)?\.?", re.I,
)
_VOLUME = re.compile(rf"{_VENUE} [0-9]{{1,4}} *\(({_YEAR})\) [0-9]+(?:[-–][0-9]+)?")


def _publication(header: list[str], text: str) -> dict[str, str]:
    # A year in a DOI, copyright notice or an arXiv stamp is not a publication year.
    if _DRAFT.search(text) or any(_PREPRINT.match(m[0]) for m in _DOI.finditer(text)):
        return {}
    matches = set()
    for index, line in enumerate(header[:10]):
        match = _LABEL.fullmatch(line)
        if not index and not match:
            match = _VOLUME.fullmatch(line)
        if match:
            venue, year = match.groups()
            if not re.search(r"(?i)\b(?:doi|arxiv|ssrn)\b|[0-9]{4}", venue):
                matches.add((venue, year))
    if len(matches) != 1:
        return {}
    venue, year = matches.pop()
    return {"publication": venue, "year": year} if year else {"publication": venue}


def _abstract(lines: list[str]) -> str:
    # Layout mode keeps the gutter between columns and blank space around figures.
    # Read only the column containing the heading. Never concatenate adjacent columns.
    parts = []
    gutter = None
    blanks = 0
    for raw in lines:
        if not raw.strip():
            blanks += 1
            continue
        if parts and blanks >= 2:
            break
        blanks = 0
        if _SECTION.match(raw.strip()):
            break
        gap = re.search(r"(?<=\S) {4,}(?=\S)", raw)
        if gap:
            if gutter is not None and abs(gap.end() - gutter) > 3:
                return ""
            gutter = gap.end()
            raw = raw[:gap.start()]
        elif gutter is not None:
            if raw[:gutter].isspace():
                continue
            if len(raw.rstrip()) >= gutter:
                return ""
        line = " ".join(raw.split())
        if not parts:
            line = _ABSTRACT.sub("", line)
            if not line:
                continue
        parts.append(line)
    value = re.sub(r"(?<=[a-z])[-\u00ad]\n(?=[a-z])", "", "\n".join(parts))
    value = re.sub(r"(?<=[\u4e00-\u9fff。！？，、；：])\s+(?=[\u4e00-\u9fff])", "", value)
    value = value.replace("\n", " ")
    if (20 <= len(value) <= 10000 and value.isprintable() and "\ufffd" not in value
            and re.search(r"""[.!?。！？]["'”’）)]?$""", value)):
        return value
    return ""


def extract_front_page(path: Path) -> dict[str, str]:
    """Return only reliable, nonempty fields. The caller decides which gaps to fill."""
    try:
        with path.open("rb") as stream:
            reader = PdfReader(stream, strict=False)
            text = reader.pages[0].extract_text(extraction_mode="layout")[:24000]
            preprint = any(_PREPRINT.match(doi) for doi in _metadata_dois(reader))
    except Exception:
        # Missing text layers, encryption or damaged pages must not prevent reading.
        return {}
    lines = text.splitlines()
    header = []
    result = {}
    for i, raw in enumerate(lines):
        line = unicodedata.normalize("NFKC", " ".join(raw.split()))
        if _SECTION.match(line):
            break
        if _ABSTRACT.match(re.split(r" {4,}", raw.strip(), maxsplit=1)[0]):
            abstract = _abstract(lines[i:])
            if abstract:
                result["abstract"] = abstract
            break
        if line:
            header.append(line)
    if not preprint:
        result.update(_publication(header, text))
    return result
