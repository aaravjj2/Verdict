"""Rebuild the small lettering files the 3D introduction extrudes (frontend/intro3d/fonts).

    python tools/make_intro_letters.py GENTILIS_REGULAR.typeface.json GENTILIS_BOLD.typeface.json

The two Gentilis files come from the three.js examples and are trimmed to printable ASCII, the only characters the
story uses. The figures come from the IBM Plex Mono already served in frontend/fonts. Needs fonttools and brotli.
"""
import json
import sys
from pathlib import Path

from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont

FRONTEND = Path(__file__).resolve().parents[1] / "frontend"
OUT = FRONTEND / "intro3d" / "fonts"
ASCII = [chr(code) for code in range(32, 127)]
SCALE = 1000 / 720  # units per em -> three.js typeface units, as in the Gentilis files


class Outline(BasePen):
    """three.js outline text: the end point first, then the control points."""
    def __init__(self, glyphs):
        super().__init__(glyphs)
        self.parts = []

    def add(self, command, *points):
        self.parts += [command, *(str(round(v * SCALE)) for point in points for v in point)]

    def _moveTo(self, p): self.add("m", p)
    def _lineTo(self, p): self.add("l", p)
    def _qCurveToOne(self, control, end): self.add("q", end, control)
    def _curveToOne(self, a, b, end): self.add("b", end, a, b)


def write(name, font):
    path = OUT / f"{name}.typeface.json"
    path.write_text(json.dumps(font, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(path.name, path.stat().st_size)


for source, name in zip(sys.argv[1:3], ("gentilis_regular", "gentilis_bold"), strict=True):
    font = json.loads(Path(source).read_text(encoding="utf-8"))
    font["glyphs"] = {char: font["glyphs"][char] for char in ASCII}
    write(name, font)

plex = TTFont(FRONTEND / "fonts" / "ibm-plex-mono-normal-400.woff2")
names, glyphs, table = plex.getBestCmap(), plex.getGlyphSet(), {}
for char in ASCII:
    pen = Outline(glyphs)
    glyphs[names[ord(char)]].draw(pen)
    table[char] = {"ha": round(glyphs[names[ord(char)]].width * SCALE), "o": " ".join(pen.parts)}
head, line = plex["head"], plex["hhea"]
write("figures_mono", {
    "glyphs": table, "familyName": "Verdict Figures Mono", "resolution": 1000,
    "ascender": round(line.ascent * SCALE), "descender": round(line.descent * SCALE),
    "underlinePosition": round(plex["post"].underlinePosition * SCALE),
    "underlineThickness": round(plex["post"].underlineThickness * SCALE),
    "boundingBox": {"xMin": round(head.xMin * SCALE), "yMin": round(head.yMin * SCALE),
                    "xMax": round(head.xMax * SCALE), "yMax": round(head.yMax * SCALE)},
    "original_font_information": {
        "copyright": plex["name"].getDebugName(0),
        "license_url": "http://scripts.sil.org/OFL",
        "license_description": "SIL Open Font License 1.1. Outlines converted from a font by IBM; full licence text in "
                               "frontend/fonts/OFL-ibmplexmono.txt."}})
