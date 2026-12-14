// Take-offs schedule scanner: drag a box around a schedule on the sheet and get
// it back as a table you can sort, filter, fix, count and total. Saved schedules
// are shared through the server and stay boxed on their sheet; click the box to
// reopen one. Unsaved work is held in this browser so it survives changing
// sheets (needed for "Add area").

import { makeDraggable } from '/js/draggable.js';
import { showToast, confirmModal } from '/js/shell.js';
import * as model from '/js/scheduleModel.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

const button = (label, onClick, props = {}) => el('button', { type: 'button', textContent: label, onclick: onClick, ...props });

// The last list fetched is kept so saved schedules still open with no network.
export async function fetchSchedules(projectId) {
  const cacheKey = `hammgrid:schedules:${projectId}`;
  try {
    const { schedules } = await api('GET', `/api/projects/${projectId}/schedules`);
    try {
      localStorage.setItem(cacheKey, JSON.stringify(schedules));
    } catch (e) { /* storage full - offline reopening just isn't available */ }
    return schedules;
  } catch (err) {
    const cached = localStorage.getItem(cacheKey);
    if (cached) return JSON.parse(cached);
    throw err;
  }
}

export function downloadCsv(name, headers, rows) {
  // The BOM makes Excel read it as UTF-8.
  const url = URL.createObjectURL(new Blob(['﻿' + model.toCsv(headers, rows)], { type: 'text/csv' }));
  const link = el('a', { href: url, download: `${name.replace(/[^\w.-]+/g, '-').toLowerCase()}.csv` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const freshView = () => ({ filters: {}, search: '', sort: null });

export function createScheduleTool({ projectId, getSheetId, getVersionId, getSheetNumber, isBlocked, isBusy, onArm, toggleButton }) {
  const draftKey = `hammgrid:schedule:${projectId}`;
  // {id (null until first saved), name, areas, table, dirty} or null
  let draft = loadDraft();
  let saved = []; // as the server has them
  let view = freshView();
  let win = null;
  let size = null; // window size chosen with the corner handle
  let overlay = null;
  let saving = false;

  function loadDraft() {
    try {
      const stored = JSON.parse(localStorage.getItem(draftKey));
      if (!stored) return null;
      // The first version of this tool stored a bare table.
      if (stored.headers) return { id: null, name: stored.title || 'Schedule', areas: [], table: stored, dirty: true };
      return stored.dirty ? stored : null;
    } catch (e) {
      return null;
    }
  }

  function persist() {
    try {
      if (draft && draft.dirty) localStorage.setItem(draftKey, JSON.stringify(draft));
      else localStorage.removeItem(draftKey);
    } catch (e) {
      showToast('Could not hold the unsaved schedule on this device.', 'error');
    }
  }

  function changed() {
    draft.dirty = true;
    persist();
    syncSaveButton();
  }

  const isWindowShown = () => !!win && win.style.display !== 'none';
  const syncButton = () => toggleButton.classList.toggle('active', !!overlay || isWindowShown());

  // ---------- Saved schedules and their boxes on the sheet ----------

  async function reload() {
    try {
      saved = await fetchSchedules(projectId);
    } catch (err) {
      showToast(`Could not load saved schedules: ${err.message}`, 'error');
    }
    drawBoxes();
  }

  // Positioned in percentages, so the boxes need no redraw when the drawing
  // re-renders at another resolution.
  function drawBoxes() {
    const svg = document.getElementById('markup-svg');
    let layer = svg.querySelector('#schedule-box-layer');
    if (!layer) {
      layer = document.createElementNS(SVG_NS, 'g');
      layer.id = 'schedule-box-layer';
    }
    // Underneath, so markups and take-offs drawn over a schedule keep their clicks.
    svg.prepend(layer);
    layer.replaceChildren();
    const sheetId = Number(getSheetId());
    for (const schedule of saved) {
      for (const area of schedule.areas) {
        if (area.sheet_id !== sheetId) continue;
        const { x0, y0, x1, y1 } = area.box;
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', `${x0 * 100}%`);
        rect.setAttribute('y', `${y0 * 100}%`);
        rect.setAttribute('width', `${(x1 - x0) * 100}%`);
        rect.setAttribute('height', `${(y1 - y0) * 100}%`);
        rect.classList.add('schedule-saved-box');
        const title = document.createElementNS(SVG_NS, 'title');
        title.textContent = `${schedule.name} - click to open`;
        rect.appendChild(title);
        // A drag that starts on the box pans the drawing; only a click opens.
        let down = null;
        rect.addEventListener('pointerdown', (e) => {
          down = { x: e.clientX, y: e.clientY };
        });
        rect.addEventListener('click', (e) => {
          const moved = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8;
          down = null;
          if (moved || overlay || isBusy()) return;
          e.stopPropagation();
          openSaved(schedule.id);
        });
        layer.appendChild(rect);
      }
    }
  }

  async function confirmDiscard() {
    if (!draft || !draft.dirty) return true;
    return confirmModal({
      title: 'Discard unsaved changes?',
      message: `"${draft.name}" has changes that haven’t been saved.`,
      confirmLabel: 'Discard',
      danger: true,
    });
  }

  async function openSaved(id) {
    const schedule = saved.find((s) => s.id === id);
    if (!schedule) return showToast('That schedule has been deleted.', 'error');
    if (draft && draft.id === id && draft.dirty) return open(); // carry on with the unsaved edits
    if (!(await confirmDiscard())) return;
    if (!draft || draft.id !== id) view = freshView();
    draft = { id, name: schedule.name, areas: schedule.areas, table: structuredClone(schedule.data), dirty: false };
    persist();
    open();
  }

  async function save() {
    if (saving) return;
    if (!draft.areas.length) return showToast('Use Redo box first, so it can be reopened from the sheet.', 'error');
    saving = true;
    syncSaveButton();
    const body = { name: draft.name, areas: draft.areas, data: draft.table };
    const base = `/api/projects/${projectId}/schedules`;
    try {
      if (draft.id) await api('PUT', `${base}/${draft.id}`, body);
      else await api('POST', base, body);
      draft = null;
      persist();
      close();
      await reload();
      showToast('Saved. Click the box on the sheet to reopen it.', 'success');
    } catch (err) {
      showToast(`Not saved: ${err.message}`, 'error');
    } finally {
      saving = false;
      syncSaveButton();
    }
  }

  async function remove() {
    if (!(await confirmModal({ title: `Delete "${draft.name}"?`, confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('DELETE', `/api/projects/${projectId}/schedules/${draft.id}`);
    } catch (err) {
      return showToast(err.message, 'error');
    }
    draft = null;
    persist();
    close();
    await reload();
  }

  // ---------- Drawing the box ----------

  function disarm() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.removeEventListener('keydown', onEscape, true);
    syncButton();
  }

  function cancelArm() {
    disarm();
    if (draft) open();
  }

  function onEscape(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    cancelArm();
  }

  // mode: 'new' | 'add' (more of the same schedule) | 'redo' (rescan it)
  function arm(mode) {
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
      button('Cancel', cancelArm)
    );
    overlay = el('div', { className: 'schedule-capture' }, box, hint);
    document.getElementById('zoom-wrap').appendChild(overlay);
    document.addEventListener('keydown', onEscape, true);
    syncButton();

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
        mode
      );
    });
    // Keep a left-drag or one-finger drag from also panning the drawing; wheel,
    // right-drag and pinch still reach it.
    overlay.addEventListener('mousedown', (e) => e.button === 0 && e.stopPropagation());
    for (const type of ['touchstart', 'touchmove']) {
      overlay.addEventListener(type, (e) => e.touches.length === 1 && e.stopPropagation());
    }
  }

  async function extract(box, mode) {
    const versionId = getVersionId();
    const area = { sheet_id: Number(getSheetId()), version_id: versionId, box };
    const source = getSheetNumber();
    disarm();
    showToast('Reading the schedule…');
    try {
      const grid = await api('POST', `/api/sheet-versions/${versionId}/schedule-extract`, box);
      if (!grid.rows.length) {
        showToast('No table found there. Try a box that includes all of its lines.', 'error');
      } else {
        if (mode === 'add' && draft) {
          draft.table = { ...model.appendGrid(draft.table, grid), grid: draft.table.grid, source: draft.table.source };
          draft.areas = [...draft.areas, area];
        } else {
          if (mode === 'new' && !(await confirmDiscard())) return;
          const table = { ...model.buildTable(grid), grid, source };
          const keep = mode === 'redo' && draft;
          draft = {
            id: keep ? draft.id : null,
            name: keep ? draft.name : `${table.title || 'Schedule'} (${source})`,
            areas: [area],
            table,
          };
          view = freshView();
        }
        changed();
        if (grid.cut_off) showToast('The box looks like it stopped short of the table - check the row count, or use Redo box.', 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    if (draft) open();
  }

  // ---------- Table window ----------

  function close() {
    disarm();
    if (win) win.remove();
    win = null;
    syncButton();
  }

  async function dismiss() {
    if (!(await confirmDiscard())) return;
    draft = null;
    persist();
    close();
  }

  function resizeHandle() {
    const handle = el('div', { className: 'schedule-resize', title: 'Drag to resize' });
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
      const rect = win.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, width: rect.width, height: rect.height };
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!start) return;
      size = {
        width: `${Math.max(320, start.width + e.clientX - start.x)}px`,
        height: `${Math.max(240, start.height + e.clientY - start.y)}px`,
      };
      Object.assign(win.style, size);
    });
    for (const type of ['pointerup', 'pointercancel']) {
      handle.addEventListener(type, () => {
        start = null;
      });
    }
    return handle;
  }

  function open() {
    if (!win) {
      win = el('div', { className: 'schedule-window' });
      if (size) Object.assign(win.style, size);
      // Typing in here must not trigger the sheet's keyboard shortcuts.
      win.addEventListener('keydown', (e) => e.stopPropagation());
      document.body.appendChild(win);
      makeDraggable(win);
    }
    win.style.display = '';
    syncButton();
    render();
  }

  function syncSaveButton() {
    const btn = win && win.querySelector('.schedule-save');
    if (btn) btn.disabled = saving || !draft || !draft.dirty;
  }

  // Set when the sheet has a newer version than the one a box was read from.
  const isStale = () =>
    draft.areas.some((a) => a.current_version_id && a.version_id && a.current_version_id !== a.version_id);

  function render() {
    const table = draft.table;
    const title = el('h2', { textContent: draft.name });
    const nameInput = el('input', { value: draft.name, maxLength: 200, className: 'schedule-name' });
    nameInput.oninput = () => {
      draft.name = nameInput.value;
      title.textContent = draft.name;
      changed();
    };
    const search = el('input', { type: 'search', placeholder: 'Search rows…', value: view.search, className: 'schedule-search' });
    search.oninput = () => {
      view.search = search.value;
      renderBody();
    };
    const tagSelect = el('select', { title: 'Which column names each row (door number, room number, mark)' });
    tagSelect.add(new Option('None', -1, false, table.tagCol < 0));
    table.headers.forEach((name, i) => tagSelect.add(new Option(name, i, false, i === table.tagCol)));
    tagSelect.onchange = () => {
      table.tagCol = Number(tagSelect.value);
      changed();
      render();
    };
    const headerInput = el('input', { type: 'number', min: 0, max: 12, value: table.headerRows ?? model.countHeaderRows(table.grid), className: 'schedule-header-rows' });
    headerInput.onchange = async () => {
      const n = Math.max(0, Math.min(12, Number(headerInput.value) || 0));
      if (!(await confirmModal({ title: 'Re-split the headers?', message: 'Your edits and any added areas are discarded.' }))) return render();
      draft.table = { ...model.buildTable(table.grid, n), grid: table.grid, source: table.source, headerRows: n };
      draft.areas = draft.areas.slice(0, 1);
      view = freshView();
      changed();
      render();
    };

    win.replaceChildren(
      el('div', { className: 'schedule-titlebar' }, title, button('✕', dismiss, { className: 'icon-btn', title: 'Close' })),
      el(
        'div',
        { className: 'schedule-toolbar' },
        button('Save', save, { className: 'schedule-save', title: 'Save and close. The box stays on the sheet.' }),
        el('label', {}, 'Name ', nameInput),
        search,
        el('label', {}, 'Tag column ', tagSelect),
        el('label', {}, 'Header rows ', headerInput),
        button('Clear filters', () => {
          view = freshView();
          render();
        }),
        button('Add area', () => arm('add'), { title: 'Box the rest of a schedule that continues elsewhere (any sheet)' }),
        button('Redo box', () => arm('redo'), { title: 'Scan this schedule again with a new box (replaces the table)' }),
        button('Export CSV', exportCsv, { title: 'Exports the rows shown below' }),
        ...(draft.id ? [button('Delete', remove, { title: 'Delete this saved schedule' })] : [])
      ),
      ...(isStale()
        ? [el('div', { className: 'schedule-stale', textContent: 'This sheet has been revised since the schedule was scanned. Use Redo box to read it again.' })]
        : []),
      el('div', { className: 'schedule-scroll' }),
      el('div', { className: 'schedule-footer' }),
      resizeHandle()
    );
    syncSaveButton();
    renderTable();
  }

  function renderTable() {
    const table = draft.table;
    const names = el('tr', {}, el('th'));
    const filters = el('tr', {}, el('th'));
    table.headers.forEach((name, i) => {
      const input = el('input', { value: name, title: 'Rename this column', size: Math.min(Math.max(name.length, 6), 24) });
      input.style.minWidth = `${Math.min(Math.ceil(name.length * 1.25) + 1, 28)}ch`; // headers stay readable
      input.onchange = () => {
        table.headers[i] = input.value.trim() || `Column ${i + 1}`;
        changed();
        render();
      };
      const sorted = view.sort && view.sort.col === i ? view.sort.dir : 0;
      const sortBtn = button(sorted === 1 ? '▲' : sorted === -1 ? '▼' : '↕', () => {
        // ascending, descending, back to schedule order
        view.sort = sorted === 0 ? { col: i, dir: 1 } : sorted === 1 ? { col: i, dir: -1 } : null;
        renderTable();
      }, { title: 'Sort', className: sorted ? 'active' : '' });
      const summed = model.isSummed(table, i);
      const sumBtn = button('Σ', () => {
        model.toggleSum(table, i);
        changed();
        renderTable();
      }, { title: 'Total this column', className: summed ? 'active' : '' });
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
        el('th', { className: i === table.tagCol ? 'schedule-tag-col' : '' }, input, el('div', { className: 'schedule-col-tools' }, sortBtn, sumBtn, mergeBtn, removeBtn))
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
    scroll.replaceChildren(el('table', {}, el('thead', {}, names, filters), el('tbody'), el('tfoot')));
    renderBody();
    Object.assign(scroll, { scrollLeft, scrollTop });
  }

  // Column numbers moved, so filters and sort no longer point where they did.
  function columnsChanged() {
    view.filters = {};
    view.sort = null;
    changed();
    render();
  }

  function renderBody() {
    const table = draft.table;
    const rows = model.visibleRows(table, view);
    win.querySelector('tbody').replaceChildren(
      ...rows.map((row) => {
        const include = el('input', { type: 'checkbox', checked: !row.skip, title: 'Count this row' });
        include.onchange = () => {
          row.skip = !include.checked;
          changed();
          renderTable();
        };
        const cells = row.cells.map((value, i) => {
          const td = el('td', { textContent: value, contentEditable: 'true', className: i === table.tagCol ? 'schedule-tag-col' : '' });
          td.oninput = () => {
            row.cells[i] = td.textContent;
            changed();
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
    const table = draft.table;
    const rows = model.visibleRows(table, view);
    const shown = rows.filter((r) => !r.skip).length;
    const total = table.rows.filter((r) => !r.skip).length;
    const dupes = model.duplicateTags(table);
    const footer = win.querySelector('.schedule-footer');
    footer.replaceChildren(el('strong', { textContent: shown === total ? `${total} rows` : `${shown} of ${total} rows` }));

    // Totals follow the filters: they cover the rows shown.
    const totals = table.headers.map((_, i) => (model.isSummed(table, i) ? model.columnTotal(rows, i) : null));
    const tfoot = win.querySelector('tfoot');
    tfoot.replaceChildren();
    if (totals.some(Boolean)) {
      tfoot.append(el('tr', {}, el('td', { textContent: 'Σ' }), ...totals.map((t) => el('td', { textContent: t ? model.formatTotal(t) : '' }))));
    }
    totals.forEach((t, i) => {
      if (!t) return;
      footer.append(el('span', {}, `${table.headers[i]}: `, el('strong', { textContent: model.formatTotal(t) })));
      const problems = [];
      if (t.ignored) problems.push(`${t.ignored} value${t.ignored === 1 ? '' : 's'} not a number, left out`);
      if (t.mixed) problems.push('mixed units');
      if (problems.length) footer.append(el('span', { className: 'schedule-warning', textContent: `${table.headers[i]}: ${problems.join(', ')}` }));
    });

    if (dupes.length) {
      footer.append(el('span', { className: 'schedule-warning', textContent: `Repeated tag: ${dupes.slice(0, 8).join(', ')}${dupes.length > 8 ? '…' : ''}` }));
    }
    footer.append(el('span', { className: 'muted', textContent: 'Unchecked rows (titles, totals) aren’t counted.' }));
  }

  function exportCsv() {
    const rows = model.visibleRows(draft.table, view).filter((r) => !r.skip);
    downloadCsv(draft.name || 'schedule', draft.table.headers, rows);
  }

  return {
    // The toolbar button: hide unsaved work or bring it back, otherwise start a
    // new scan. Saved schedules reopen from their box on the sheet.
    toggle() {
      if (overlay) return disarm();
      if (isWindowShown()) {
        if (!draft.dirty) return dismiss();
        win.style.display = 'none';
        return syncButton();
      }
      if (draft) return open();
      arm('new');
    },
    // Loads the saved schedules, boxes the ones on this sheet, and opens
    // `openId` (arriving from the Take-offs page).
    async init(openId) {
      await reload();
      if (openId) openSaved(openId);
    },
  };
}
