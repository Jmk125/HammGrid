// "Find on this drawing": a small search box over the sheet viewer that
// highlights the text it finds in the open PDF and steps through the matches.
// Works from the already-loaded page, so it needs no network. Also draws the
// highlights for a term carried over from the drawing list's search.

const SVG_NS = 'http://www.w3.org/2000/svg';

const measureCtx = document.createElement('canvas').getContext('2d');
measureCtx.font = '100px sans-serif';

// How far along a text item (0-1) a character index falls. The PDF's own glyph
// widths aren't exposed, so proportions come from a stand-in font.
function fractionAt(str, index) {
  const total = measureCtx.measureText(str).width;
  return total ? measureCtx.measureText(str.slice(0, index)).width / total : index / str.length;
}

// CAD exports often split one note into several text items, so neighbouring
// items on the same baseline are joined before searching.
function buildLines(items) {
  const lines = [];
  let line = null;
  let prev = null;
  for (const item of items) {
    if (!item.str) {
      if (item.hasEOL) line = null;
      continue;
    }
    const [a, b, c, d, x, y] = item.transform;
    const len = Math.hypot(a, b) || 1;
    const dir = { x: a / len, y: b / len };
    const height = item.height || Math.hypot(c, d) || 1;
    let gap = null;
    if (line && prev) {
      const dx = x - prev.x;
      const dy = y - prev.y;
      const along = dx * dir.x + dy * dir.y - prev.width;
      const across = Math.abs(dy * dir.x - dx * dir.y);
      const sameWay = dir.x * prev.dir.x + dir.y * prev.dir.y > 0.99;
      if (sameWay && across < height * 0.5 && along > -height * 0.5 && along < height * 1.5) gap = along;
    }
    if (gap === null) {
      line = { text: '', chars: [] };
      lines.push(line);
    } else if (gap > height * 0.15 && !/\s$/.test(line.text) && !/^\s/.test(item.str)) {
      line.text += ' ';
      line.chars.push(null);
    }
    for (let i = 0; i < item.str.length; i++) line.chars.push({ item, index: i });
    line.text += item.str;
    prev = { x, y, dir, width: item.width };
    if (item.hasEOL) line = null;
  }
  return lines;
}

// Each match is a list of {item, start, end} pieces (more than one when it
// spans several text items).
// Commas separate independent searches ("D2, F3" finds both).
function findMatches(lines, term) {
  const needles = [...new Set(term.split(',').map((t) => t.toLowerCase().replace(/\s+/g, ' ').trim()))].filter(Boolean);
  if (needles.length === 0) return [];
  const matches = [];
  for (const line of lines) {
    // Collapse runs of whitespace, remembering where each kept char came from.
    let hay = '';
    const map = [];
    for (let i = 0; i < line.text.length; i++) {
      const ch = /\s/.test(line.text[i]) ? ' ' : line.text[i].toLowerCase()[0];
      if (ch === ' ' && hay.endsWith(' ')) continue;
      hay += ch;
      map.push(line.chars[i]);
    }
    for (const needle of needles) {
      for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
        const pieces = [];
        for (let i = at; i < at + needle.length; i++) {
          const c = map[i];
          if (!c) continue;
          const last = pieces[pieces.length - 1];
          if (last && last.item === c.item) last.end = c.index + 1;
          else pieces.push({ item: c.item, start: c.index, end: c.index + 1 });
        }
        if (pieces.length) matches.push(pieces);
      }
    }
  }
  return matches;
}

export function createSheetFind({ pdfjsLib, container, getPage, getViewport, getRenderScale, getZoomPan, getFallbackTerm, onUserMoved }) {
  const textCache = new WeakMap();
  let bar = null;
  let matches = []; // [{ polygons: [[{x,y}x4]], box: {x,y,h} }]
  let current = -1;
  let token = 0;

  const isOpen = () => !!bar && bar.style.display !== 'none';
  const term = () => (isOpen() ? bar.querySelector('input').value : getFallbackTerm()) || '';

  function layer() {
    const svg = document.getElementById('markup-svg');
    let g = svg.querySelector('#search-highlight-layer');
    if (!g) {
      g = document.createElementNS(SVG_NS, 'g');
      g.id = 'search-highlight-layer';
      svg.appendChild(g);
    }
    return g;
  }

  // Canvas-pixel corners of one piece of a text item, following the text's own
  // direction so vertical notes highlight correctly too.
  function polygonFor({ item, start, end }) {
    const tx = pdfjsLib.Util.transform(getViewport().transform, item.transform);
    const uLen = Math.hypot(tx[0], tx[1]) || 1;
    const vLen = Math.hypot(tx[2], tx[3]) || 1;
    const u = { x: tx[0] / uLen, y: tx[1] / uLen };
    const v = { x: tx[2] / vLen, y: tx[3] / vLen };
    const scale = getRenderScale();
    const width = item.width * scale;
    const height = (item.height || Math.hypot(item.transform[2], item.transform[3])) * scale;
    const from = width * fractionAt(item.str, start);
    const to = width * fractionAt(item.str, end);
    const at = (along, up) => ({ x: tx[4] + u.x * along + v.x * up, y: tx[5] + u.y * along + v.y * up });
    return [at(from, -height * 0.2), at(to, -height * 0.2), at(to, height * 1.05), at(from, height * 1.05)];
  }

  function paint() {
    const g = layer();
    g.innerHTML = '';
    matches.forEach((m, i) => {
      for (const points of m.polygons) {
        const el = document.createElementNS(SVG_NS, 'polygon');
        el.setAttribute('points', points.map((p) => `${p.x},${p.y}`).join(' '));
        el.classList.add('search-highlight-rect');
        if (i === current) el.classList.add('search-highlight-current');
        g.appendChild(el);
      }
    });
  }

  function status(text) {
    if (!bar) return;
    bar.querySelector('.sheet-find-count').textContent = text;
    bar.querySelectorAll('[data-step]').forEach((b) => (b.disabled = matches.length === 0));
  }

  function goTo(index) {
    if (matches.length === 0) return;
    current = (index + matches.length) % matches.length;
    paint();
    status(`${current + 1} of ${matches.length}`);
    const zoomPan = getZoomPan();
    const wrap = document.getElementById('zoom-wrap').getBoundingClientRect();
    const { x, y, h } = matches[current].box;
    // Zoom in far enough to read it, but never zoom the user back out.
    const scale = Math.max(zoomPan.state.scale, Math.min(2, 16 / h));
    zoomPan.state.scale = scale;
    zoomPan.state.x = wrap.width / 2 - x * scale;
    zoomPan.state.y = wrap.height / 2 - y * scale;
    onUserMoved();
    zoomPan.apply();
  }

  // Re-finds and repaints: on typing, and after every page render.
  async function redraw({ jump = false } = {}) {
    const mine = ++token;
    const page = getPage();
    const wanted = term();
    matches = [];
    current = -1;
    layer().innerHTML = '';
    if (!wanted.trim() || !page || !getViewport()) {
      status('');
      return;
    }
    let lines = textCache.get(page);
    if (!lines) {
      status('Searching…');
      try {
        lines = buildLines((await page.getTextContent()).items);
      } catch (err) {
        console.warn('Search text extraction failed', err);
        if (mine === token) status('Search failed');
        return;
      }
      textCache.set(page, lines);
    }
    if (mine !== token) return; // a newer search or render took over
    matches = findMatches(lines, wanted).map((pieces) => {
      const polygons = pieces.map(polygonFor);
      const all = polygons.flat();
      const xs = all.map((p) => p.x);
      const ys = all.map((p) => p.y);
      const first = polygons[0];
      return {
        polygons,
        box: {
          x: (Math.min(...xs) + Math.max(...xs)) / 2,
          y: (Math.min(...ys) + Math.max(...ys)) / 2,
          h: Math.hypot(first[3].x - first[0].x, first[3].y - first[0].y) || 1,
        },
      };
    });
    matches.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    paint();
    if (lines.length === 0) status('No searchable text');
    else if (matches.length === 0) status('No matches');
    else if (jump && isOpen()) goTo(0);
    else status(`${matches.length} found`);
  }

  function build() {
    bar = document.createElement('div');
    bar.className = 'sheet-find-bar';
    bar.innerHTML = `
      <input type="search" placeholder="Find on this drawing..." autocomplete="off" enterkeyhint="search">
      <span class="sheet-find-count"></span>
      <button type="button" class="icon-btn" data-step="-1" title="Previous match (Shift+Enter)">&#9650;</button>
      <button type="button" class="icon-btn" data-step="1" title="Next match (Enter)">&#9660;</button>
      <button type="button" class="icon-btn" data-close title="Close (Esc)">&times;</button>`;
    container.appendChild(bar);
    const input = bar.querySelector('input');
    let timer = null;
    let searched = null;
    const searchNow = () => {
      clearTimeout(timer);
      timer = null;
      searched = input.value;
      redraw({ jump: true });
    };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(searchNow, 200);
    });
    // Nothing typed here may reach the drawing's own shortcuts.
    bar.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        if (timer || searched !== input.value) searchNow();
        else goTo(current + (e.shiftKey ? -1 : 1));
      }
    });
    bar.querySelectorAll('[data-step]').forEach((b) =>
      b.addEventListener('click', () => goTo(current === -1 ? 0 : current + Number(b.dataset.step)))
    );
    bar.querySelector('[data-close]').addEventListener('click', close);
  }

  function open() {
    const wasOpen = isOpen();
    const carried = getFallbackTerm() || '';
    if (!bar) build();
    bar.style.display = '';
    const input = bar.querySelector('input');
    if (!wasOpen) {
      if (!input.value) input.value = carried;
      redraw({ jump: true });
    }
    input.focus();
    input.select();
  }

  function close() {
    if (!bar) return;
    bar.style.display = 'none';
    redraw();
  }

  return { open, close, toggle: () => (isOpen() ? close() : open()), redraw };
}
