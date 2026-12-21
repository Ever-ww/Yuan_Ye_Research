"""Conservative, offline recognition of single-license declarations. No YAML or HTML execution."""
import json
import re


# Only leaf names with known passive suffixes may be inherited by a sub-skill.
_NOTICE = re.compile(
    r"(?:(?:licen[cs]es?|copying|notices?|copyright|authors)"
    r"(?:[-_.](?:(?:mit|apache|bsd|gpl|lgpl|agpl|mpl|ofl|lesser|third[-_]party|isc|unlicense|"
    r"cc(?:0|[-_]by(?:[-_]nc)?(?:[-_](?:nd|sa))?))(?:[-_.]?v?\d+(?:\.\d+)?)?"
    r"(?:-only|-or-later|-clause)?))?|third[-_]party[-_](?:notices?|licen[cs]es?))"
    r"(?:[._-](?:zh(?:[-_](?:cn|tw|hk|hans|hant))?|en(?:[-_](?:us|gb))?|ja|ko|fr|de|es|it|pt(?:-br)?|ru)(?=\.))?"
    r"(?:\.md|\.txt|\.rst)?", re.I | re.ASCII)


def is_notice_name(name: str) -> bool:
    return isinstance(name, str) and len(name) <= 100 and bool(_NOTICE.fullmatch(name))


# Accept only whole values. In particular, never turn "MIT AND ..." into MIT.
_IDS = """MIT MIT-0 ISC 0BSD BSD-2-Clause BSD-3-Clause BSD-4-Clause Unlicense WTFPL Zlib
Apache-1.1 Apache-2.0 MPL-1.1 MPL-2.0 EPL-1.0 EPL-2.0 EUPL-1.2 CDDL-1.0
OFL-1.1 BSL-1.0 BUSL-1.1 Artistic-2.0 BlueOak-1.0.0 MulanPSL-2.0 ODC-By-1.0
ODbL-1.0 NCSA PSF-2.0 CC0-1.0 PolyForm-Noncommercial-1.0.0""".split()
_IDS += ["CC-BY" + kind + "-" + ver for kind in ("", "-NC", "-SA", "-ND", "-NC-SA", "-NC-ND")
         for ver in ("2.0", "2.5", "3.0", "4.0")]
_IDS += [base + suffix for base in ("GPL-1.0", "GPL-2.0", "GPL-3.0", "LGPL-2.0", "LGPL-2.1",
                                    "LGPL-3.0", "AGPL-1.0", "AGPL-3.0")
         for suffix in ("", "-only", "-or-later")]
_BY_NAME = {item.casefold(): item for item in _IDS}


def canonical_license(value) -> str:
    """Normalize IDs and unambiguous display names, leaving unknown/custom terms blank."""
    if not isinstance(value, str) or len(value) > 200:
        return ""
    key = re.sub(r"\s+", " ", value.strip().casefold()).rstrip(".。")
    key = re.sub(r"^(?:the |a |an )", "", key)
    key = re.sub(r"(?: public)? licen[sc]e$|(?:许可证|许可协议)$", "", key).strip()
    key = re.sub(r"[\s_-]+", "-", key)
    if key in _BY_NAME:
        return _BY_NAME[key]
    if key == "polyform-noncommercial-license-1.0.0":
        return "PolyForm-Noncommercial-1.0.0"
    key = re.sub(r"^creative-commons-", "cc-", key)
    if key.startswith(("cc-", "attribution", "cc0")):
        key = re.sub(r"^(?:cc-)?attribution", "cc-by", key)
        key = key.replace("non-commercial", "nc").replace("noncommercial", "nc")
        key = re.sub(r"no-?deriv(?:ative)?s?", "nd", key)
        key = re.sub("share-?alike", "sa", key)
        key = re.sub(r"-(international|unported|universal)$", "", key)
        key = re.sub("^cc-(?:zero|0)-", "cc0-", key)
    key = re.sub(r"^(apache|mozilla|sil-open-font)-licen[cs]e,?-", r"\1-", key)
    key = key.replace("mozilla-public-license-", "mpl-").replace("sil-open-font-", "ofl-")
    key = re.sub(r"^(agpl|lgpl|gpl|apache|mpl|ofl)-?(?:version-?|v)?(\d)(?=$|[-+])", r"\1-\2.0", key)
    key = re.sub(r"^(agpl|lgpl|gpl|apache|mpl|ofl)-?(?:version-|v)(\d\.)", r"\1-\2", key)
    if key.endswith("+"):
        key = key[:-1] + "-or-later"
    return _BY_NAME.get(key, "")


_RESTRICTIONS = re.compile(
    r"non[- ]?commercial|not for (?:commercial|profit)|(?:academic|educational|research|personal) (?:use )?only|"
    r"(?:no|without|prohibit(?:s|ed)?|forbid(?:s|den)?) (?:commercial|redistribution|resale)|"
    r"commercial (?:usage|use|distribution|purposes?) (?:is |are )?(?:not|prohibited|forbidden|requires|restricted)|"
    r"(?:must not|not allowed to|may not|cannot|can not|not to be) [^.\n]{0,42}\bcommercial|"
    r"only for (?:non[- ]?profit|academic|research|educational)|commercial (?:license|permission) required|"
    r"(?:禁止|不得|不可|不允许|仅限|非)(?:用于|进行)?(?:商业|商用|学术|科研|个人|盈利|营利)|"
    r"仅供(?:学习|研究|科研|学术)|禁止(?:分发|转售|修改)", re.I)
_SPDX = re.compile(r"^(?:(?:<!--|//|/\*|#|\*)\s*)?SPDX-License-Identifier\s*:\s*(.+?)\s*(?:-->|\*/)?$", re.I)
_LABEL = re.compile(r"^(?:(?:project|repository) )?(?:licen[cs]e|许可证|授权协议|许可协议)\s*[:：]\s*(.+)$", re.I)
_DECLARATION = re.compile(
    r"^(?:(?:this|the) (?:work|project|repository|repo|software|package|library|skill|code|content) "
    r"(?:is |has been )?)?(?:released|distributed|licen[cs]ed|published|made available) under\s+"
    r"|^(?:本项目|本仓库|本作品|本软件)(?:采用|使用|遵循|基于)\s*", re.I)
_CC_URL = re.compile(r"https?://(?:www\.)?creativecommons\.org/(?:licenses/(by(?:-nc)?(?:-sa|-nd)?)|publicdomain/zero)/"
                     r"(\d\.\d)(?:/(?:deed(?:\.[\w-]+)?|legalcode(?:\.[\w-]+)?)?)?", re.I)


def _value(text):
    # Interpret Markdown links by their displayed name, never by an arbitrary URL.
    if len(text) > 1024:
        return ""
    text = re.sub(r"\[([^\]\n]+)\]\([^)\n]*\)", r"\1", text)
    text = re.split(r"(?:[.。]\s+|[,;]?\s+(?:[-–—]\s+)?(?:see|refer to|详情|详见)\b)", text, 1, re.I)[0]
    text = re.sub(r'\s+\(the "License"\);?$', '', text, flags=re.I)
    text = text.strip().strip("`*_'\".。 ")
    match = _CC_URL.fullmatch(text)
    if match:
        return canonical_license(("CC-" + match[1] if match[1] else "CC0") + "-" + match[2])
    return canonical_license(text)


def _license_text(text):
    # License bodies often include references to other licenses in their examples.
    # Require distinctive grants or an actual title, not a keyword match.
    flat = " ".join(text.lower().split())
    if ("permission is hereby granted, free of charge" in flat
            and "the above copyright notice and this permission notice" in flat
            and "the software is provided" in flat):
        yield "MIT"
    if ("redistribution and use in source and binary forms" in flat
            and "redistributions of source code" in flat and "redistributions in binary form" in flat):
        if "advertising materials" in flat:
            yield "BSD-4-Clause"
        elif "endorse or promote" in flat:
            yield "BSD-3-Clause"
        else:
            yield "BSD-2-Clause"
    if "permission to use, copy, modify, and/or distribute" in flat and "with or without fee" in flat:
        yield "ISC"
    if "this is free and unencumbered software released into the public domain" in flat:
        yield "Unlicense"
    for gnu in re.finditer(r"^[ #*\t]*gnu (?:(affero|lesser|library) )?general public license\s+"
                           r"version ([1-3](?:\.\d)?)\b", text, re.I | re.M):
        prefix = {None: "", "affero": "A", "lesser": "L", "library": "L"}[gnu[1] and gnu[1].lower()]
        yield canonical_license(prefix + "GPL-" + gnu[2])
    if re.search(r"\bapache license version 2\.0, january 2004\b", flat):
        yield "Apache-2.0"


def _package_license(text):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate key")
        return result
    try:
        data = json.loads(text, object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return ""
    if not isinstance(data, dict) or "licenses" in data:
        return ""
    field = data.get("license")
    return canonical_license(field.get("type") if isinstance(field, dict) else field)


def identify_license(text: str, filename: str = "LICENSE") -> str:
    """Return a single recognized SPDX ID or an empty string when evidence is ambiguous."""
    if not isinstance(text, str) or not isinstance(filename, str) or len(text) > 262144 or "\0" in text:
        return ""
    text = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
    name = filename.replace("\\", "/").rsplit("/", 1)[-1].lower()
    if name == "package.json":
        return _package_license(text)
    body = is_notice_name(name) and name.startswith(("licen", "copying"))
    ids = set(_license_text(text)) if body else set()
    if name == "skill.md" and text.startswith("---\n"):
        parts = re.split(r"^---[ \t]*$", text[4:], maxsplit=1, flags=re.M)
        if len(parts) != 2:
            return ""
        front, text = parts
        fields = re.findall(r"^licen[cs]e:[ \t]*(.*)$", front, re.M | re.I)
        for block in re.findall(r"^metadata:[ \t]*\n((?:[ \t]+[^\n]*\n?)+)", front, re.M | re.I):
            fields += re.findall(r"^[ \t]+licen[cs]e:[ \t]*(.*)$", block, re.M | re.I)
        if len(fields) > 1:
            return ""
        ids.update(_value(field) for field in fields)
    section = fenced = False
    lines = text.splitlines()
    for i, raw in enumerate(lines):
        line = raw.strip()
        if line.startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced or not line:
            continue
        spdx = _SPDX.fullmatch(line) if len(line) <= 1024 else None
        if spdx:
            ids.add(canonical_license(spdx[1]))
            continue
        line = re.sub(r"^(?:#+|[*+-])\s+", "", line).replace("**", "").strip()
        if not body and line.casefold() in {"license", "licence", "许可证", "许可协议", "授权协议"}:
            section = True
            continue
        label = _LABEL.match(line)
        declaration = _DECLARATION.match(line)
        # The CC legal code itself contains wrapped phrases such as
        # "licensed under this Public License" in its downstream terms.
        if body and declaration and re.match(r"this (?:public )?licen[cs]e\b", line[declaration.end():], re.I):
            continue
        if declaration or label or section:
            value = label[1] if label else line[declaration.end():] if declaration else line
            if value.lower().endswith("creative commons") and i + 1 < len(lines):
                value += " " + lines[i + 1].strip()
            ids.add(_value(value))
        elif body and len(line) <= 180:
            # CC titles sometimes repeat the same license as an abbreviation.
            title = canonical_license(line)
            pair = re.fullmatch(r"(Creative Commons .+) \((CC [^()]+)\)", line, re.I)
            if pair:
                ids.update(canonical_license(part) for part in pair.groups())
            if title:
                ids.add(title)
        section = False
    # A GNU license header specifies the version, while an explicit SPDX
    # declaration can additionally specify whether later versions are allowed.
    for item in tuple(ids):
        if item.endswith(("-only", "-or-later")):
            ids.discard(item.removesuffix("-only").removesuffix("-or-later"))
    if len(ids) != 1:
        return ""
    result = ids.pop()
    if body and re.search(r"(?im)^\s*(?:additional (?:terms|restrictions)|third.party .+ notice)\s*:?\s*$", text):
        return ""
    if result and "-NC-" not in result and result != "PolyForm-Noncommercial-1.0.0" and _RESTRICTIONS.search(text):
        return ""
    return result
