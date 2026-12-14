// Take-offs "Door schedule" tool: drag a box around a schedule on the sheet and
// get it back as a table you can sort, filter, fix, count and export. The table
// is kept in this browser (per project), so it follows you from sheet to sheet.

import { makeDraggable } from '/js/draggable.js';
import { showToast, confirmModal } from '/js/shell.js';
import * as model from '/js/scheduleModel.js';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

const button = (label, onClick, props = {}) => el('button', { type: 'button', textContent: label, onclick: onClick, ...props });

export function createScheduleTool({ projectId, getVersionId, getSheetNumber, isBlocked, onArm }) {
  const storageKey = `hammgrid:schedule:${projectId}`;
  let table = load();
  let view = { filters: {}, search: '', sort: null };
  let win = null;
  let overlay = null;

  function load() {
    try {
      return JSON.parse(localStorage.getItem(storageKey));
    } catch (e) {
      return null;
    }
  }

  function save() {
    try {
      if (table) localStorage.setItem(storageKey, JSON.stringify(table));
      else localStorage.removeItem(storageKey);
    } catch (e) {
      showToast('Could not save the schedule on this device.', 'error');
    }
  }

  // ---------- Drawing the box ----------

  function disarm() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.removeEventListener('keydown', onEscape, true);
  }

  function onEscape(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    disarm();
    if (table) open();
  }

  function arm(append) {
    const blocked = isBlocked();
    if (blocked) {
      showToast(blocked, 'error');
      return;
    }
    if (!navigator.onLine) {
      showToast('Reading a new area needs a connection to the server.', 'error');
      return;
    }
    disarm();
    onArm();
    if (win) win.style.display = 'none';

    const box = el('div', { className: 'schedule-box' });
    const hint = el(
      'div',
      { className: 'schedule-hint' },
      el('span', { textContent: 'Drag a box around the schedule, including its headers' }),
      button('Cancel', () => {
        disarm();
        if (table) open();
      })
    );
    overlay = el('div', { className: 'schedule-capture' }, box, hint);
    document.getElementById('zoom-wrap').appendChild(overlay);
    document.addEventListener('keydown', onEscape, true);

    let start = null;
    const point = (e) => ({ x: e.clientX, y: e.clientY });
    const drawBox = (a, b) => {
      const o = overlay.getBoundingClientRect();
      Object.assign(box.style, {
        display: 'block',
        left: `${Math.min(a.x, b.x) - o.left}px`,
        top: `${Math.min(a.y, b.y) - o.top}px`,
        width: `${Math.abs(a.x - b.x)}px`,
        height: `${Math.abs(a.y - b.y)}px`,
      });
    };
    overlay.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.schedule-hint') || e.button !== 0) return;
      // A second finger means a pinch-zoom, not a box.
      if (!e.isPrimary) {
        start = null;
        box.style.display = 'none';
        return;
      }
      start = point(e);
      overlay.setPointerCapture(e.pointerId);
    });
    overlay.addEventListener('pointermove', (e) => {
      if (start && e.isPrimary) drawBox(start, point(e));
    });
    overlay.addEventListener('pointerup', (e) => {
      if (!start || !e.isPrimary) return;
      const end = point(e);
      const from = start;
      start = null;
      if (Math.abs(end.x - from.x) < 20 || Math.abs(end.y - from.y) < 20) {
        box.style.display = 'none';
        return;
      }
      const page = document.getElementById('pdf-canvas').getBoundingClientRect();
      const fx = (x) => Math.min(1, Math.max(0, (x - page.left) / page.width));
      const fy = (y) => Math.min(1, Math.max(0, (y - page.top) / page.height));
      extract(
        { x0: fx(Math.min(from.x, end.x)), y0: fy(Math.min(from.y, end.y)), x1: fx(Math.max(from.x, end.x)), y1: fy(Math.max(from.y, end.y)) },
        append
      );
    });
    // Keep a left-drag or one-finger drag from also panning the drawing; wheel,
    // right-drag and pinch still reach it.
    overlay.addEventListener('mousedown', (e) => e.button === 0 && e.stopPropagation());
    for (const type of ['touchstart', 'touchmove']) {
      overlay.addEventListener(type, (e) => e.touches.length === 1 && e.stopPropagation());
    }
  }

  async function extract(box, append) {
    const versionId = getVersionId();
    const source = getSheetNumber();
    disarm();
    showToast('Reading the schedule…');
    try {
      const grid = await api('POST', `/api/sheet-versions/${versionId}/schedule-extract`, box);
      if (!grid.rows.length) {
        showToast('No table found there. Try a box that includes all of its lines.', 'error');
      } else {
        if (append && table) table = model.appendGrid(table, grid);
        else {
          table = { ...model.buildTable(grid), grid, source };
          view = { filters: {}, search: '', sort: null };
        }
        save();
        if (grid.cut_off) showToast('The box looks like it stopped short of the table - check the row count, or use New box.', 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    if (table) open();
  }

  // ---------- Table window ----------

  function close() {
    disarm();
    if (win) win.remove();
    win = null;
  }

  function open() {
    if (!win) {
      win = el('div', { className: 'schedule-window' });
      // Typing in here must not trigger the sheet's keyboard shortcuts.
      win.addEventListener('keydown', (e) => e.stopPropagation());
      document.body.appendChild(win);
      makeDraggable(win);
    }
    win.style.display = '';
    render();
  }

  function render() {
    const search = el('input', { type: 'search', placeholder: 'Search rows…', value: view.search, className: 'schedule-search' });
    search.oninput = () => {
      view.search = search.value;
      renderBody();
    };
    const tagSelect = el('select', { title: 'Which column holds the door number' });
    table.headers.forEach((name, i) => tagSelect.add(new Option(name, i, false, i === table.tagCol)));
    tagSelect.onchange = () => {
      table.tagCol = Number(tagSelect.value);
      save();
      render();
    };
    const headerInput = el('input', { type: 'number', min: 0, max: 12, value: table.headerRows ?? model.countHeaderRows(table.grid), className: 'schedule-header-rows' });
    headerInput.onchange = async () => {
      const n = Math.max(0, Math.min(12, Number(headerInput.value) || 0));
      if (!(await confirmModal({ title: 'Re-split the headers?', message: 'Your edits and any added areas are discarded.' }))) return render();
      table = { ...model.buildTable(table.grid, n), grid: table.grid, source: table.source, headerRows: n };
      view = { filters: {}, search: '', sort: null };
      save();
      render();
    };

    win.replaceChildren(
      el(
        'div',
        { className: 'schedule-titlebar' },
        el('h2', { textContent: `Door schedule${table.source ? ` · ${table.source}` : ''}` }),
        button('✕', close, { className: 'icon-btn', title: 'Close (the table is kept)' })
      ),
      el(
        'div',
        { className: 'schedule-toolbar' },
        search,
        el('label', {}, 'Door # column ', tagSelect),
        el('label', {}, 'Header rows ', headerInput),
        button('Clear filters', () => {
          view = { filters: {}, search: '', sort: null };
          render();
        }),
        button('Add area', () => arm(true), { title: 'Box the rest of a schedule that continues elsewhere (any sheet)' }),
        button('New box', () => arm(false), { title: 'Replace this table with a new one' }),
        button('Export CSV', exportCsv, { title: 'Exports the rows shown below' })
      ),
      el('div', { className: 'schedule-scroll' }),
      el('div', { className: 'schedule-footer' })
    );
    renderTable();
  }

  function renderTable() {
    const names = el('tr', {}, el('th'));
    const filters = el('tr', {}, el('th'));
    table.headers.forEach((name, i) => {
      const input = el('input', { value: name, title: 'Rename this column', size: Math.min(Math.max(name.length, 6), 24) });
      input.style.minWidth = `${Math.min(Math.ceil(name.length * 1.25) + 1, 28)}ch`; // headers stay readable
      input.onchange = () => {
        table.headers[i] = input.value.trim() || `Column ${i + 1}`;
        save();
        render();
      };
      const sorted = view.sort && view.sort.col === i ? view.sort.dir : 0;
      const sortBtn = button(sorted === 1 ? '▲' : sorted === -1 ? '▼' : '↕', () => {
        // ascending, descending, back to schedule order
        view.sort = sorted === 0 ? { col: i, dir: 1 } : sorted === 1 ? { col: i, dir: -1 } : null;
        renderTable();
      }, { title: 'Sort', className: sorted ? 'active' : '' });
      const mergeBtn = button('⇤', () => {
        model.mergeColumnLeft(table, i);
        columnsChanged();
      }, { title: 'Merge into the column on the left', disabled: i === 0 });
      const removeBtn = button('✕', async () => {
        if (!(await confirmModal({ title: `Delete the column "${name}"?`, confirmLabel: 'Delete', danger: true }))) return;
        model.removeColumn(table, i);
        columnsChanged();
      }, { title: 'Delete this column', disabled: table.headers.length === 1 });
      names.append(
        el('th', { className: i === table.tagCol ? 'schedule-tag-col' : '' }, input, el('div', { className: 'schedule-col-tools' }, sortBtn, mergeBtn, removeBtn))
      );

      const select = el('select', { className: i in view.filters ? 'active' : '' });
      select.add(new Option('All', ''));
      for (const value of model.columnValues(table, i)) {
        select.add(new Option(value || '(blank)', `=${value}`, false, view.filters[i] === value));
      }
      select.onchange = () => {
        if (select.value) view.filters[i] = select.value.slice(1);
        else delete view.filters[i];
        select.className = select.value ? 'active' : '';
        renderBody();
      };
      filters.append(el('th', {}, select));
    });

    const scroll = win.querySelector('.schedule-scroll');
    const { scrollLeft, scrollTop } = scroll;
    scroll.replaceChildren(el('table', {}, el('thead', {}, names, filters), el('tbody')));
    renderBody();
    Object.assign(scroll, { scrollLeft, scrollTop });
  }

  // Column numbers moved, so filters and sort no longer point where they did.
  function columnsChanged() {
    view.filters = {};
    view.sort = null;
    save();
    render();
  }

  function renderBody() {
    const rows = model.visibleRows(table, view);
    win.querySelector('tbody').replaceChildren(
      ...rows.map((row) => {
        const include = el('input', { type: 'checkbox', checked: !row.skip, title: 'Count this row' });
        include.onchange = () => {
          row.skip = !include.checked;
          save();
          renderTable();
        };
        const cells = row.cells.map((value, i) => {
          const td = el('td', { textContent: value, contentEditable: 'true', className: i === table.tagCol ? 'schedule-tag-col' : '' });
          td.oninput = () => {
            row.cells[i] = td.textContent;
            save();
            renderFooter();
          };
          return td;
        });
        return el('tr', { className: row.skip ? 'schedule-skipped' : '' }, el('td', {}, include), ...cells);
      })
    );
    renderFooter();
  }

  function renderFooter() {
    const shown = model.visibleRows(table, view).filter((r) => !r.skip).length;
    const total = table.rows.filter((r) => !r.skip).length;
    const dupes = model.duplicateTags(table);
    const footer = win.querySelector('.schedule-footer');
    footer.replaceChildren(el('strong', { textContent: shown === total ? `${total} rows` : `${shown} of ${total} rows` }));
    if (dupes.length) {
      footer.append(el('span', { className: 'schedule-warning', textContent: `Repeated door #: ${dupes.slice(0, 8).join(', ')}${dupes.length > 8 ? '…' : ''}` }));
    }
    footer.append(el('span', { className: 'muted', textContent: 'Unchecked rows (titles, totals) aren’t counted.' }));
  }

  function exportCsv() {
    const rows = model.visibleRows(table, view).filter((r) => !r.skip);
    // The BOM makes Excel read it as UTF-8.
    const url = URL.createObjectURL(new Blob(['﻿' + model.toCsv(table.headers, rows)], { type: 'text/csv' }));
    const link = el('a', { href: url, download: `door-schedule${table.source ? `-${table.source}` : ''}.csv` });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // The toolbar button: reopen the saved table, or start by drawing a box.
  return {
    toggle() {
      if (overlay) return disarm();
      if (win && win.style.display !== 'none') return close();
      if (table) return open();
      arm(false);
    },
  };
}
