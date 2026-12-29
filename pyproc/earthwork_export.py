"""Draws an Earthwork (cut/fill) export onto a copy of a sheet PDF.

Usage: earthwork_export.py input.pdf data.json output.pdf

All coordinates in data.json are PDF points as the sheet is SEEN in the viewer
(after page rotation); they are de-rotated here. See buildExport() in
public/js/earthwork.js for the shape of the data.
"""
import base64, json, sys
import fitz

fitz.TOOLS.mupdf_display_errors(False)

WHITE = (1, 1, 1)
INK = (0.07, 0.07, 0.07)


def rgb(hex_value):
    h = (hex_value or '#111111').lstrip('#')
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


class Sheet:
    def __init__(self, page):
        self.page = page
        self.m = page.derotation_matrix

    def pt(self, x, y):
        return fitz.Point(x, y) * self.m

    def text(self, x, y, value, size, color=INK, font='hebo', halo=False):
        p = self.pt(x, y)
        if halo:
            self.page.insert_text(p, value, fontsize=size, fontname=font, color=WHITE, fill=WHITE,
                                  render_mode=2, border_width=0.22, rotate=self.page.rotation)
        self.page.insert_text(p, value, fontsize=size, fontname=font, color=color, rotate=self.page.rotation)

    def rect(self, x0, y0, x1, y1, **kw):
        r = fitz.Rect(self.pt(x0, y0), self.pt(x1, y1))
        r.normalize()
        self.page.draw_rect(r, **kw)


def draw_image(sheet, image):
    png = base64.b64decode(image['data'].split(',', 1)[1])
    r = fitz.Rect(sheet.pt(image['x'], image['y']), sheet.pt(image['x'] + image['w'], image['y'] + image['h']))
    r.normalize()
    sheet.page.insert_image(r, stream=png, keep_proportion=False, rotate=sheet.page.rotation)


def draw_item(sheet, item, width, size):
    color = rgb(item.get('color'))
    pts = [sheet.pt(p['x'], p['y']) for p in item['points']]
    if item['type'] == 'dot':
        sheet.page.draw_circle(pts[0], width * 2.5, color=WHITE, fill=color, width=width * 0.5)
    else:
        closed = item['type'] == 'area'
        shape = sheet.page.new_shape()
        shape.draw_polyline(pts + [pts[0]] if closed else pts)
        shape.finish(color=color, fill=color if closed else None, fill_opacity=item.get('fill_opacity', 0.1),
                     width=width * (1.4 if closed else 1), closePath=closed, lineJoin=1,
                     dashes='[%g %g] 0' % (width * 6, width * 4) if closed else None)
        shape.commit()


def draw_grid(sheet, points, size):
    for p in points:
        d = p['d']
        if abs(d) < 0.05:
            label, color = '0.0', INK
        else:
            label = '%s%.1f' % ('+' if d > 0 else '-', abs(d))
            color = rgb('#1d4ed8' if d > 0 else '#b91c1c')
        sheet.page.draw_circle(sheet.pt(p['x'], p['y']), size * 0.14, color=INK, fill=INK)
        sheet.text(p['x'] + size * 0.3, p['y'] - size * 0.2, label, size, color=color, halo=True)


def fit(value, font, size, max_width):
    if fitz.get_text_length(value, fontname=font, fontsize=size) <= max_width:
        return value
    while value and fitz.get_text_length(value + '...', fontname=font, fontsize=size) > max_width:
        value = value[:-1]
    return value + '...'


# Heights in "em" (box width / 24) - keep in step with ROW_EM in earthwork.js.
ROW_EM = {'title': 2.2, 'row': 1.5, 'sub': 1.8, 'note': 1.3, 'legend': 1.5}
PAD_EM = 0.7


def draw_box(sheet, box):
    x, y, w = box['x'], box['y'], box['w']
    em = w / 24.0
    height = (sum(ROW_EM[r['kind']] for r in box['rows']) + PAD_EM) * em
    sheet.rect(x, y, x + w, y + height, color=INK, fill=WHITE, fill_opacity=0.95, width=max(0.6, em * 0.08))
    top = y
    for row in box['rows']:
        kind = row['kind']
        h = ROW_EM[kind] * em
        base = top + h * 0.72
        left = str(row.get('l') or '')
        right = str(row.get('r') or '')
        if kind == 'title':
            sheet.rect(x, top, x + w, top + h, color=INK, fill=INK, width=0)
            sheet.text(x + em * 0.7, top + h * 0.68, fit(left, 'hebo', em * 1.15, w - em * 1.4), em * 1.15, color=WHITE)
        elif kind == 'legend':
            sheet.text(x + em * 0.7, base, left, em * 0.95)
            colors = row.get('colors') or []
            for i, c in enumerate(colors):
                sx = x + em * (4 + i * 2.1)
                sheet.rect(sx, top + h * 0.15, sx + em * 2, top + h * 0.85, color=INK, fill=rgb(c), width=0.3)
            sheet.text(x + em * (4.4 + len(colors) * 2.1), base, right, em * 0.8, font='helv')
        else:
            font = 'helv' if kind == 'note' or (kind == 'row' and not row.get('bold')) else 'hebo'
            size = em * (0.82 if kind == 'note' else 1.0)
            right_w = fitz.get_text_length(right, fontname=font, fontsize=size) if right else 0
            sheet.text(x + em * 0.7, base, fit(left, font, size, w - em * 2 - right_w), size, font=font)
            if right:
                sheet.text(x + w - em * 0.7 - right_w, base, right, size, font=font)
        top += h


def main():
    src, data_path, out = sys.argv[1:4]
    with open(data_path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    doc = fitz.open(src)
    page = doc[0]
    page.wrap_contents()
    sheet = Sheet(page)
    long_side = max(page.rect.width, page.rect.height)
    width = max(0.6, long_side / 2600)  # line weight
    size = max(5.0, long_side / 340)  # label height

    if data.get('image'):
        draw_image(sheet, data['image'])
    items = data.get('items') or []
    for item in items:
        draw_item(sheet, item, width, size)
    if data.get('grid'):
        draw_grid(sheet, data['grid'], float(data.get('grid_size') or size * 0.9))
    # Labels go on top of every line.
    for item in items:
        if item.get('label'):
            at = item['label_at']
            sheet.text(at['x'] + (size * 0.6 if item['type'] == 'dot' else 0), at['y'] - size * 0.25,
                       item['label'], size, color=rgb(item.get('color')), halo=True)
    if data.get('box'):
        draw_box(sheet, data['box'])

    doc.save(out, garbage=4, deflate=True)
    doc.close()
    print(json.dumps({'ok': True}))


if __name__ == '__main__':
    main()
