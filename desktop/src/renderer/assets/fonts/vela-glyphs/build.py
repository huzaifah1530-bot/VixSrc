"""Builds Vela Glyphs: the few characters Vela's interface uses that Selawik 1.01 doesn't have, or has differently.

    python build.py <folder with selawk.ttf, selawksb.ttf, selawkb.ttf from Selawik_Release.zip>

Without them the Android build would draw these characters in Roboto, the WebView's fallback, next to Selawik:
    U+2212  −  minus ("−0.5s" in Party, caption offsets, the steppers in Show Settings)
    U+2192  →  rightwards arrow ("Japanese → English")
    U+2264  ≤  less-than or equal to (the segment checks' explanations)
and one it has in another form:
    U+0031  1  Segoe UI Variable's figures are proportional unless tabular-nums is asked for, and its 1 is 30% narrower
               than its other figures; all of Selawik's are tabular. Every year, date and rating would come out wider
               ("17 April 2011" by 7 px). Here 1 is Selawik's own, centred in Segoe UI's narrower width, with the
               tabular one behind the tnum feature, so tabular-nums still lines figures up.
Each glyph is drawn from Selawik's own strokes, so it matches the text around it. Positions and widths follow
Segoe UI's metrics for the same character, read from the font on Windows (outlines are not copied from Segoe UI):
the minus is the plus without its upright and the arrow sits on the same axis. The non-breaking hyphen and the
special spaces need nothing here: HarfBuzz draws them from the hyphen and the space when a font lacks them.

Selawik is under the SIL Open Font License with Reserved Font Name "Selawik", so a font made from it has to carry
another name; this one is "Vela Glyphs", under the same licence (../selawik/OFL.txt).
"""
import math
import os
import sys
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

# File, weight, style, and Segoe UI Variable's proportional 1 as a share of its tabular figure width at that weight.
WEIGHTS = [('selawk.ttf', 400, 'Regular', 776 / 1104), ('selawksb.ttf', 600, 'Semibold', 40.4 / 55.5), ('selawkb.ttf', 700, 'Bold', 43.5 / 57.5)]
# Segoe UI's arrow: 1767 wide, tip at 1618, the head 334 either side of the axis.
ARROW_ADVANCE, ARROW_LEFT, ARROW_TIP, ARROW_HALF = 1767, 231, 1618, 334


def area(points):
    return sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(points, points[1:] + points[:1])) / 2


def polygon(pen, points):
    # TrueType fills clockwise contours; overlapping ones of the same direction merge.
    if area(points) > 0:
        points = points[::-1]
    pen.moveTo(points[0])
    for p in points[1:]:
        pen.lineTo(p)
    pen.closePath()


def bounds(glyphset, name):
    bp = BoundsPen(glyphset)
    glyphset[name].draw(bp)
    return bp.bounds


def build(source, weight, style, one_share, out):
    src = TTFont(source)
    cmap, gs = src.getBestCmap(), src.getGlyphSet()
    plus, less = cmap[ord('+')], cmap[ord('<')]
    # The plus is one 12-point outline; its four distinct x and y values are the edges of its two bars.
    xs = sorted({x for x, _ in src['glyf'][plus].getCoordinates(src['glyf'])[0]})
    ys = sorted({y for _, y in src['glyf'][plus].getCoordinates(src['glyf'])[0]})
    left, right, bar0, bar1 = xs[0], xs[-1], ys[1], ys[2]
    t = bar1 - bar0
    axis = (bar0 + bar1) / 2
    plus_advance = src['hmtx'][plus][0]
    glyphs, advances = {}, {}

    pen = TTGlyphPen(None)
    glyphs['.notdef'] = pen.glyph()
    advances['.notdef'] = 1024

    pen = TTGlyphPen(None)
    polygon(pen, [(left, bar0), (left, bar1), (right, bar1), (right, bar0)])
    glyphs['minus'] = pen.glyph()
    advances['minus'] = plus_advance

    # The arrow: a shaft on the plus's axis and a head of two strokes as thick as the shaft.
    pen = TTGlyphPen(None)
    d = t * math.sqrt(2)
    tip, h = ARROW_TIP, ARROW_HALF
    polygon(pen, [(ARROW_LEFT, axis - t / 2), (ARROW_LEFT, axis + t / 2), (tip - d / 2, axis + t / 2), (tip - d / 2, axis - t / 2)])
    polygon(pen, [(tip, axis), (tip - h, axis + h), (tip - h - d, axis + h), (tip - d, axis), (tip - h - d, axis - h), (tip - h, axis - h)])
    glyphs['arrowright'] = pen.glyph()
    advances['arrowright'] = ARROW_ADVANCE

    # Less-than or equal: Selawik's own "<", raised by its own depth and widened to the plus, over a bar on the
    # baseline (where Segoe UI puts both).
    lx0, ly0, lx1, ly1 = bounds(gs, less)
    # Selawik draws "<" as a mirrored ">", a component; it's flattened to an outline here.
    rec = DecomposingRecordingPen(gs)
    sx = (right - left) / (lx1 - lx0)
    gs[less].draw(TransformPen(rec, (sx, 0, 0, 1, left - lx0 * sx, ly0)))
    pen = TTGlyphPen(None)
    rec.replay(pen)
    polygon(pen, [(left, 0), (left, t), (right, t), (right, 0)])
    glyphs['lessequal'] = pen.glyph()
    advances['lessequal'] = plus_advance + 2

    # The figure one: proportional by default, tabular (Selawik's own spacing) under tnum.
    one = cmap[ord('1')]
    tab = src['hmtx'][one][0]
    narrow = round(tab * one_share)
    for name, advance, dx in (('one', narrow, -(tab - narrow) / 2), ('one.tnum', tab, 0)):
        rec = DecomposingRecordingPen(gs)
        gs[one].draw(TransformPen(rec, (1, 0, 0, 1, dx, 0)))
        pen = TTGlyphPen(None)
        rec.replay(pen)
        glyphs[name] = pen.glyph()
        advances[name] = advance

    order = ['.notdef', 'one', 'one.tnum', 'minus', 'arrowright', 'lessequal']
    fb = FontBuilder(src['head'].unitsPerEm, isTTF=True)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap({0x31: 'one', 0x2212: 'minus', 0x2192: 'arrowright', 0x2264: 'lessequal'})
    fb.setupGlyf(glyphs)
    metrics = {}
    for name in order:
        g = glyphs[name]
        g.recalcBounds(fb.font['glyf'])
        metrics[name] = (advances[name], getattr(g, 'xMin', 0))
    fb.setupHorizontalMetrics(metrics)
    hh, os2 = src['hhea'], src['OS/2']
    fb.setupHorizontalHeader(ascent=hh.ascent, descent=hh.descent)
    copyright = src['name'].getDebugName(0)
    fb.setupNameTable({
        'copyright': f'{copyright} Vela Glyphs is a modified version of Selawik.',
        'familyName': 'Vela Glyphs', 'styleName': style, 'uniqueFontIdentifier': f'Vela Glyphs {style}',
        'fullName': f'Vela Glyphs {style}', 'psName': f'VelaGlyphs-{style}', 'version': 'Version 1.0',
        'licenseDescription': 'This Font Software is licensed under the SIL Open Font License, Version 1.1.',
        'licenseInfoURL': 'https://openfontlicense.org',
    })
    fb.setupOS2(usWeightClass=weight, sTypoAscender=os2.sTypoAscender, sTypoDescender=os2.sTypoDescender,
                sTypoLineGap=os2.sTypoLineGap, usWinAscent=os2.usWinAscent, usWinDescent=os2.usWinDescent,
                sxHeight=os2.sxHeight, sCapHeight=os2.sCapHeight, fsType=0,
                fsSelection=0x20 if weight >= 700 else 0x40)
    fb.font['head'].macStyle = 1 if weight >= 700 else 0
    fb.setupPost()
    addOpenTypeFeaturesFromString(fb.font, 'languagesystem DFLT dflt; languagesystem latn dflt; feature tnum { sub one by one.tnum; } tnum;')
    fb.font.flavor = 'woff2'
    fb.save(out)


if __name__ == '__main__':
    folder = sys.argv[1]
    here = os.path.dirname(os.path.abspath(__file__))
    for file, weight, style, one_share in WEIGHTS:
        out = os.path.join(here, f'VelaGlyphs-{style}.woff2')
        build(os.path.join(folder, file), weight, style, one_share, out)
        print(out, os.path.getsize(out))
