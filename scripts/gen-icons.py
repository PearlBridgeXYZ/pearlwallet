#!/usr/bin/env python3
"""Generate PearlWallet favicons / touch icons from the PearlBridge "Span" mark.

Geometry is taken verbatim from src/ui/assets/brand/pearlbridge-icon.svg
(256-unit viewBox):
  tile : rect x=4 y=4 w=248 h=248 rx=52, fill #F3EEE6, stroke #1C1A17 width 8
  mark : path M24 116H232V208H192V152H64V208H24Z (#1C1A17)
         circle cx=128 cy=78 r=38 (#8E2A1E)
         placed with translate(128 132) scale(0.68) translate(-128 -143)

Shapes are redrawn (Pillow has no SVG rasteriser) at 16x supersampling and
box-filtered down. Straight edges of the bridge are snapped to whole output
pixels so the deck and piers stay crisp at 32 px (and at 16 px when a browser
halves the 32 px file); the pearl is left anti-aliased and rests on the deck.

  favicon-32/64 : the bordered rounded tile on transparent corners (tab icon)
  logo-192/512  : full-bleed cream square, no border, no alpha. These files
                  are the apple-touch-icon and the manifest's "any" AND
                  "maskable" icons: iOS paints alpha black and applies its own
                  corner mask, Android masks crop the edges, so the mark sits
                  on an opaque field inside the 80% maskable safe zone.

Usage: gen_icons.py <out_dir>
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw

CREAM = (0xF3, 0xEE, 0xE6, 255)
INK = (0x1C, 0x1A, 0x17, 255)
OXBLOOD = (0x8E, 0x2A, 0x1E, 255)
SS = 16  # supersampling factor


def tx(x):  # mark-space x -> 256-unit icon space
    return 128 + (x - 128) * 0.68


def ty(y):
    return 132 + (y - 143) * 0.68


def draw_mark(d, size):
    u = size / 256.0  # output px per icon unit

    def snap(v):  # icon units -> whole output px -> supersampled px
        return round(v * u) * SS

    left, right = snap(tx(24)), snap(tx(232))
    deck_top, deck_bot = snap(ty(116)), snap(ty(152))
    pier_bot = snap(ty(208))
    pier_w = max(1, round(40 * 0.68 * u)) * SS
    # keep the bridge symmetric about the vertical centre line
    half = max(left and (size * SS // 2 - left), right - size * SS // 2)
    left, right = size * SS // 2 - half, size * SS // 2 + half
    d.rectangle([left, deck_top, right - 1, deck_bot - 1], fill=INK)
    d.rectangle([left, deck_top, left + pier_w - 1, pier_bot - 1], fill=INK)
    d.rectangle([right - pier_w, deck_top, right - 1, pier_bot - 1], fill=INK)
    r = 38 * 0.68 * u * SS
    cx = size * SS / 2
    cy = deck_top - r  # pearl rests on the deck
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=OXBLOOD)


def tile(size):
    """Bordered rounded tile, transparent corners (browser tab icon)."""
    n = size * SS
    u = size / 256.0
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    border = max(1, round(8 * u)) * SS
    d.rounded_rectangle([0, 0, n - 1, n - 1], radius=56 * u * SS, fill=INK)
    d.rounded_rectangle([border, border, n - 1 - border, n - 1 - border],
                        radius=max(0, 56 * u * SS - border), fill=CREAM)
    draw_mark(d, size)
    return im.resize((size, size), Image.BOX)


def full_bleed(size):
    """Opaque cream square with the mark (touch / maskable icon)."""
    n = size * SS
    im = Image.new("RGB", (n, n), CREAM[:3])
    draw_mark(ImageDraw.Draw(im), size)
    return im.resize((size, size), Image.BOX)


def main(out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    for name, im in [("favicon-32.png", tile(32)), ("favicon-64.png", tile(64)),
                     ("logo-192.png", full_bleed(192)), ("logo-512.png", full_bleed(512))]:
        im.save(out / name, format="PNG", optimize=True)
        print(name, im.size, im.mode, (out / name).stat().st_size, "bytes")


if __name__ == "__main__":
    main(sys.argv[1])
