"""
Renders the pinned region of a sheet to a WebP, for the hover pop-up on a
sheet link ("pinned details"). Rendered once at pin time (and again when the
target sheet gets a new version), never while the pop-up is being shown.

Usage:
    python pin_crop.py <source_pdf> <region_json> <output_webp>

`region_json` is {"x", "y", "w", "h"} as 0-1 fractions of the page as
displayed. Prints {"ok": true, "width": n, "height": n}.
"""
import argparse
import json
import sys

import fitz  # PyMuPDF
from PIL import Image

# See ocr_region.py: MuPDF diagnostics print to stdout and corrupt the JSON.
fitz.TOOLS.mupdf_display_errors(False)

TARGET_LONGEST_PX = 1800  # sharp in a ~600px pop-up on a retina screen, with room to enlarge
MAX_ZOOM = 8.0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source_pdf")
    parser.add_argument("region_json")
    parser.add_argument("output_webp")
    args = parser.parse_args()

    region = json.loads(args.region_json)
    doc = fitz.open(args.source_pdf)
    page = doc[0]
    rect = page.rect
    clip = fitz.Rect(
        rect.x0 + region["x"] * rect.width,
        rect.y0 + region["y"] * rect.height,
        rect.x0 + (region["x"] + region["w"]) * rect.width,
        rect.y0 + (region["y"] + region["h"]) * rect.height,
    ) & rect
    if clip.is_empty:
        raise SystemExit("Pinned region is outside the page")

    zoom = min(MAX_ZOOM, TARGET_LONGEST_PX / max(clip.width, clip.height))
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    img.save(args.output_webp, "WEBP", quality=82)
    doc.close()

    json.dump({"ok": True, "width": img.width, "height": img.height}, sys.stdout)


if __name__ == "__main__":
    main()
