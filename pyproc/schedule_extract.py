"""Read a ruled table (door schedule etc.) out of a box drawn on a single-sheet PDF.

Usage:
    python schedule_extract.py <source_pdf> <x0> <y0> <x1> <y1>

The box is given as fractions (0-1) of the page as displayed. The source PDF is
never written to.

Prints JSON: {"cols": n, "rows": [[[col, colspan, text], ...], ...], "cut_off": bool}
"""
import argparse
import json
import sys

import fitz  # PyMuPDF

fitz.TOOLS.mupdf_display_errors(False)


def white_masks(page):
    """Opaque white rectangles, with their place in the drawing order.

    CAD exports hide superseded text (e.g. an overridden door width) by painting
    one of these over it, and plain text extraction would still read it."""
    masks = []
    for d in page.get_drawings():
        fill = d.get("fill")
        if not fill or min(fill) < 0.98 or (d.get("fill_opacity") or 1) < 1:
            continue
        kinds = [item[0] for item in d["items"]]
        if all(k in ("re", "qu") for k in kinds) or (all(k == "l" for k in kinds) and len(kinds) <= 4):
            masks.append((d["seqno"], fitz.Rect(d["rect"])))
    return masks


def covered_chars(page, clip):
    masks = [(seq, r) for seq, r in white_masks(page) if r.intersects(clip)]
    hidden = set()
    if not masks:
        return hidden
    for span in page.get_texttrace():
        if not fitz.Rect(span["bbox"]).intersects(clip):
            continue
        later = [r for seq, r in masks if seq > span["seqno"]]
        if not later:
            continue
        for ucs, _glyph, origin, bbox in span["chars"]:
            middle = fitz.Point((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
            if any(r.contains(middle) for r in later):
                hidden.add((ucs, round(origin[0], 1), round(origin[1], 1)))
    return hidden


def visible_words(page, clip):
    """[(x_middle, y_middle, text)] for the text a reader can actually see."""
    hidden = covered_chars(page, clip)
    words = []
    for block in page.get_text("rawdict", clip=clip)["blocks"]:
        for line in block.get("lines", []):
            vertical = abs(line["dir"][1]) > abs(line["dir"][0])
            text, box = "", None

            def flush():
                nonlocal text, box
                if text:
                    words.append(((box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, text))
                text, box = "", None

            for span in line["spans"]:
                for ch in span["chars"]:
                    c = ch["c"]
                    origin = ch["origin"]
                    if c.isspace() or (ord(c), round(origin[0], 1), round(origin[1], 1)) in hidden:
                        flush()
                        continue
                    r = fitz.Rect(ch["bbox"])
                    if box is not None:
                        gap = max(r.y0 - box.y1, box.y0 - r.y1) if vertical else max(r.x0 - box.x1, box.x0 - r.x1)
                        if gap > span["size"] * 0.3:
                            flush()
                    text += c
                    box = fitz.Rect(r) if box is None else box | r
            flush()
    return words


def runs_past(page, table):
    """True when the rule lines carry on past the table that was found, i.e. the box
    was drawn short and rows or columns are missing."""
    xs = sorted({round(c[i]) for c in table.cells for i in (0, 2)})
    ys = sorted({round(c[i]) for c in table.cells for i in (1, 3)})
    segments = []
    for d in page.get_drawings():
        for item in d["items"]:
            if item[0] == "l":
                segments.append((item[1], item[2]))
            elif item[0] == "re":
                r = item[1]
                segments += [(r.tl, r.tr), (r.bl, r.br), (r.tl, r.bl), (r.tr, r.br)]

    def crosses(edge, across, vertical):
        # Share of the table's grid lines that continue beyond one of its edges.
        hit = set()
        for a, b in segments:
            (u0, v0), (u1, v1) = ((a.x, a.y), (b.x, b.y)) if vertical else ((a.y, a.x), (b.y, b.x))
            if abs(u0 - u1) > 0.5 or not (min(v0, v1) <= edge + 1.5 and max(v0, v1) >= edge + 4):
                continue
            hit.update(x for x in across if abs(x - u0) <= 1)
        return len(hit) >= max(3, len(across) * 0.6)

    return crosses(table.bbox[3], xs, True) or crosses(table.bbox[2], ys, False)


def cell_text(words):
    # Top to bottom, then left to right; words within a few points share a line.
    lines = []
    for x, y, text in sorted(words, key=lambda w: w[1]):
        if lines and y - lines[-1][0] < 3:
            lines[-1][1].append((x, text))
        else:
            lines.append((y, [(x, text)]))
    return " ".join(text for _, line in lines for _, text in sorted(line))


def merge_phantom_columns(rows, cols):
    """Stray rule lines split one real column in two. Two neighbours that never
    hold separate text on the same row are one column."""
    col = 0
    while col < cols - 1:
        clash = False
        for row in rows:
            left = any(c[2] and c[0] <= col < c[0] + c[1] and not c[0] + c[1] > col + 1 for c in row)
            right = any(c[2] and c[0] == col + 1 for c in row)
            if left and right:
                clash = True
                break
        if clash:
            col += 1
            continue
        for row in rows:
            merged = []
            for start, span, text in row:
                end = start + span  # exclusive
                new_start = start - 1 if start > col else start
                new_end = end - 1 if end > col + 1 else end
                new_span = max(1, new_end - new_start)
                if merged and merged[-1][0] == new_start:
                    merged[-1][1] = max(merged[-1][1], new_span)
                    merged[-1][2] = " ".join(t for t in (merged[-1][2], text) if t)
                else:
                    merged.append([new_start, new_span, text])
            row[:] = merged
        cols -= 1
    return cols


def extract(path, fx0, fy0, fx1, fy1):
    doc = fitz.open(path)
    page = doc[0]
    if page.rotation:
        page.remove_rotation()  # in memory only; makes coordinates match what's on screen
    r = page.rect
    clip = fitz.Rect(r.x0 + fx0 * r.width, r.y0 + fy0 * r.height, r.x0 + fx1 * r.width, r.y0 + fy1 * r.height)

    tables = page.find_tables(clip=clip).tables
    if not tables:
        tables = page.find_tables(clip=clip, strategy="text").tables
    if not tables:
        return {"cols": 0, "rows": [], "cut_off": False}
    table = max(tables, key=lambda t: t.row_count * t.col_count)

    edges = []
    for x in sorted(cell[0] for row in table.rows for cell in row.cells if cell):
        if not edges or x - edges[-1] > 1:
            edges.append(x)

    words = visible_words(page, clip)
    rows = []
    for row in table.rows:
        out = []
        for cell in row.cells:
            if not cell:
                continue
            x0, y0, x1, y1 = cell
            start = min(range(len(edges)), key=lambda i: abs(edges[i] - x0))
            span = max(1, sum(1 for e in edges if x0 - 1 <= e < x1 - 1))
            inside = [w for w in words if x0 <= w[0] < x1 and y0 <= w[1] < y1]
            out.append([start, span, cell_text(inside)])
        if any(c[2] for c in out):
            rows.append(sorted(out))
    cols = merge_phantom_columns(rows, len(edges)) if rows else 0
    cut_off = runs_past(page, table)
    doc.close()
    return {"cols": cols, "rows": rows, "cut_off": cut_off}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source_pdf")
    for name in ("x0", "y0", "x1", "y1"):
        parser.add_argument(name, type=float)
    args = parser.parse_args()
    # find_tables prints a suggestion to stdout on first use; keep stdout pure JSON.
    out, sys.stdout = sys.stdout, sys.stderr
    result = extract(args.source_pdf, args.x0, args.y0, args.x1, args.y1)
    sys.stdout = out
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
