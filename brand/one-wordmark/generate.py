"""PLAYNEXA One wordmark: typography only, outlined glyphs (Inter, SIL Open Font Licence 1.1).

Matches the flagship wordmark: PLAYNEXA in Inter SemiBold, uppercase, tracked 0.34em. "ONE" is
the same face one weight lighter, at reduced emphasis, so it reads as a product of PLAYNEXA and
not as a separate identity.  Run: python3 -I generate.py <out-dir>
"""
import sys
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

FONTS = "/usr/share/fonts/opentype/inter/"
SIZE = 100.0          # cap-scaled em size in SVG units
TRACK = 0.34          # flagship letter-spacing
COLOURS = {"dark": ("#F2F4F7", "rgba(242,244,247,0.62)", "#000000"),   # for dark backgrounds
           "light": ("#0A0B0E", "rgba(10,11,14,0.58)", "#FFFFFF")}

def run(font_file, text, x0, y0):
    f = TTFont(FONTS + font_file)
    gs, cmap, hmtx = f.getGlyphSet(), f.getBestCmap(), f["hmtx"]
    scale = SIZE / f["head"].unitsPerEm
    pen = SVGPathPen(gs)
    x = x0
    for i, ch in enumerate(text):
        g = cmap[ord(ch)]
        gs[g].draw(TransformPen(pen, (scale, 0, 0, -scale, x, y0)))
        x += hmtx[g][0] * scale + (TRACK * SIZE if i < len(text) - 1 else 0)
    cap = f["OS/2"].sCapHeight * scale
    return pen.getCommands(), x, cap

def lockup(kind, scheme):
    fg, sub, _ = COLOURS[scheme]
    pad = 24
    if kind == "horizontal":
        a, xa, cap = run("Inter-SemiBold.otf", "PLAYNEXA", pad, pad + 73)
        gap = 0.62 * SIZE
        b, xb, _ = run("Inter-Regular.otf", "ONE", xa + gap, pad + 73)
        w, h = xb + pad, cap + 2 * pad
        # cap height of Inter ≈ 72.7 units at size 100; baseline placed so caps sit inside padding
        body = f'<path fill="{fg}" d="{a}"/><path fill="{sub}" d="{b}"/>'
    else:
        a, xa, cap = run("Inter-SemiBold.otf", "PLAYNEXA", pad, pad + 73)
        b, xb, _ = run("Inter-Regular.otf", "ONE", 0, 0)
        # centre ONE under PLAYNEXA at 62% size
        s = 0.62
        width_b = xb
        ox = pad + ((xa - pad) - width_b * s) / 2
        oy = pad + 73 + 42
        body = (f'<path fill="{fg}" d="{a}"/>'
                f'<g transform="translate({ox:.2f} {oy:.2f}) scale({s})"><path fill="{sub}" d="{b}" transform="translate(0 73)"/></g>')
        w, h = xa + pad, pad + 73 + 42 + 73 * s + pad
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.0f} {h:.0f}" width="{w:.0f}" height="{h:.0f}" '
            f'role="img" aria-label="PLAYNEXA One"><title>PLAYNEXA One</title>{body}</svg>\n'), w, h

if __name__ == "__main__":
    out = sys.argv[1]
    for kind in ("horizontal", "stacked"):
        for scheme in ("dark", "light"):
            svg, w, h = lockup(kind, scheme)
            open(f"{out}/playnexa-one-{kind}-{scheme}.svg", "w").write(svg)
            print(kind, scheme, round(w), round(h))
