#!/usr/bin/env python3
"""Cuts the prompt icons out of JetBrains Mono Nerd Font Mono, whose icons are fitted to one cell of JetBrains Mono, the terminals' type.

Run by hand when the icons should change; what it writes is in the repo (client/public/fonts/icons-*.woff2, and the @font-face lines to put
into client/src/styles/tokens.css). Needs fonttools and brotli:

  curl -LO https://github.com/ryanoasis/nerd-fonts/releases/download/v3.4.0/JetBrainsMono.tar.xz   (6.2 MB; unpack it into a folder of its own)
  python3 scripts/icon-font.py <folder>/JetBrainsMonoNerdFontMono-Regular.ttf client/public/fonts

Every file has its own unicode-range, so a browser only loads the ones a prompt uses. What the deck's other fonts have is left to them.
"""
import io
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

# name, what is in it, the ranges
PARTS = [
    ('icons-1', 'Powerline and its extras, Pomicons, power symbols: what prompts are built from', [(0xE000, 0xE00A), (0xE0A0, 0xE0D7), (0x23FB, 0x23FE), (0x2B58, 0x2B58)]),
    ('icons-2', 'Font Awesome, Font Logos, Octicons', [(0xED00, 0xEFCE), (0xF000, 0xF2FF), (0xF300, 0xF381), (0xF400, 0xF533)]),
    ('icons-3', 'Seti, Devicons, Codicons, Weather', [(0xE200, 0xE2A9), (0xE300, 0xE3E3), (0xE5FA, 0xE6B7), (0xE700, 0xE8EF), (0xEA60, 0xEC1E)]),
    ('icons-4', 'Material Design, first half', [(0xF0001, 0xF0D7F)]),
    ('icons-5', 'Material Design, second half', [(0xF0D80, 0xF1AF0)]),
]


def spans(points):
    out = []
    for p in sorted(points):
        if out and p == out[-1][1] + 1:
            out[-1][1] = p
        else:
            out.append([p, p])
    return ', '.join(f'U+{a:X}' if a == b else f'U+{a:X}-{b:X}' for a, b in out)


def main(src, out):
    have = set(TTFont(src, lazy=True).getBestCmap())
    for name, what, ranges in PARTS:
        want = {c for a, b in ranges for c in range(a, b + 1) if c in have}
        font = TTFont(src)
        o = subset.Options()
        o.flavor, o.hinting, o.notdef_outline, o.glyph_names, o.layout_features, o.name_IDs = 'woff2', False, False, False, [], [0, 1, 2, 13, 14]
        s = subset.Subsetter(o)
        s.populate(unicodes=want)
        s.subset(font)
        buf = io.BytesIO()
        font.flavor = 'woff2'
        font.save(buf)
        path = os.path.join(out, f'{name}.woff2')
        with open(path, 'wb') as f:
            f.write(buf.getvalue())
        wide = sorted({a for a, _ in font['hmtx'].metrics.values()})
        print(f'{name}: {what}: {len(want)} icons, {len(buf.getvalue()) // 1024} KB, widths {wide}, ascent {font["hhea"].ascent}, descent {font["hhea"].descent}, em {font["head"].unitsPerEm}', file=sys.stderr)
        print(f"@font-face {{ font-family: 'Deck Icons'; font-style: normal; font-weight: 400 700; font-display: swap; src: url('/fonts/{name}.woff2') format('woff2'); unicode-range: {spans(want)}; }}")


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
