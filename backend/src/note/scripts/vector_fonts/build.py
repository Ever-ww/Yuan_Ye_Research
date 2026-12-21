"""Generate YY Vector from original geometry. No upstream glyph is an input.

Maintainers only: run with FontTools 4.61.1. The application uses the two
checked-in WOFF files and never needs to install FontTools. Rebuild both
weights together, then update the asset and distribution hash manifests.
"""

from hashlib import sha256
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

COPYRIGHT = "Copyright 2026 The YY-Research Project Authors"
LICENSE = "This Font Software is licensed under the SIL Open Font License, Version 1.1."


def arrow(left, right, bottom, top, shaft, head):
    """A circular-ended shaft and a solid kite-shaped arrow tip."""
    y = (bottom + top) // 2
    join = right - head
    pen = TTGlyphPen(None)
    pen.moveTo((left + shaft, y + shaft))
    pen.lineTo((join + shaft, y + shaft))
    pen.lineTo((join, top))
    pen.lineTo((right, y))
    pen.lineTo((join, bottom))
    pen.lineTo((join + shaft, y - shaft))
    pen.lineTo((left + shaft, y - shaft))
    pen.qCurveTo((left, y - shaft), (left, y))
    pen.qCurveTo((left, y + shaft), (left + shaft, y + shaft))
    pen.closePath()
    return pen.glyph()


def build(style, advance, ascent, descent, bottom, margin, shaft, head):
    # Keep the metrics expected by MathJax CHTML for U+2192 as a vector accent.
    bold = style == "Bold"
    font = FontBuilder(1000, isTTF=True)
    font.setupGlyphOrder([".notdef", "arrowright"])
    font.setupCharacterMap({0x2192: "arrowright"})
    font.setupGlyf({
        ".notdef": TTGlyphPen(None).glyph(),
        "arrowright": arrow(margin, advance - margin, bottom, ascent, shaft, head),
    })
    font.setupHorizontalMetrics({".notdef": (advance, 0), "arrowright": (advance, margin)})
    font.setupHorizontalHeader(ascent=ascent, descent=-descent)
    font.setupNameTable({
        "copyright": COPYRIGHT, "familyName": "YY Vector", "styleName": style,
        "uniqueFontIdentifier": "YY Vector " + style + " 1.0",
        "fullName": "YY Vector " + style, "psName": "YYVector-" + style,
        "version": "Version 1.0", "licenseDescription": LICENSE,
        "licenseInfoURL": "https://openfontlicense.org/open-font-license-official-text/",
    })
    font.setupOS2(version=4, sTypoAscender=ascent, sTypoDescender=-descent, usWinAscent=ascent,
                  usWinDescent=descent, usWeightClass=700 if bold else 400,
                  fsType=0, fsSelection=0x80 | (0x20 if bold else 0x40))
    font.setupPost()
    # A fixed timestamp (2026-01-01 UTC, seconds since 1904) makes regeneration deterministic.
    font.setupHead(created=3850070400, modified=3850070400, macStyle=int(bold))
    font.font.recalcTimestamp = False
    font.font.flavor = "woff"
    path = Path(__file__).with_name("YYVector-" + style + ".woff")
    font.save(path)
    print(path.name, sha256(path.read_bytes()).hexdigest())


if __name__ == "__main__":
    build("Regular", 500, 714, 200, 516, 29, 19, 142)
    build("Bold", 575, 723, 210, 513, 33, 32, 159)
