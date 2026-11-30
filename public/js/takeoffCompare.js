// The Take-offs page's Compare view: this project against one it has borrowed
// take-offs from. Rows are the other project's items; "linked" items are this
// project's items whose source_item_id points at that row. No name matching.
import { openModal, closeModal, showToast } from '/js/shell.js';
import { orderedFolderPaths } from '/js/takeoffAdvancedFields.js';
import { computeTakeoffOutput } from '/js/takeoffFormula.js';

const STATUSES = [
  { key: 'used', label: 'Used' },
  { key: 'partial', label: 'Partly measured' },
  { key: 'empty', label: 'Added, no quantity' },
  { key: 'notyet', label: 'Not yet' },
  { key: 'notneeded', label: 'Not needed' },
];
const STATUS_LABELS = Object.fromEntries(STATUSES.map((s) => [s.key, s.label]));
const TYPE_UNITS = { area: 'SF', count: 'EA', linear: 'ft', perimeter: 'ft' };

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

// An item's total as the Take-offs page computes it, plus a unitKey saying
// what it can be added to or subtracted from.
function measure(item) {
  const { value, isOutput, label } = computeTakeoffOutput(item, item.total_quantity);
  if (!isOutput) {
    const unit = TYPE_UNITS[item.type];
    return { value, unit, unitKey: unit.toLowerCase(), isOutput };
  }
  const unit = (label || '').trim();
  const key = unit.toLowerCase();
  // A formula with no output label has an unknown unit - it only lines up
  // with the very same formula.
  const unitKey = key ? (key === 'lf' ? 'ft' : key) : `formula:${item.formula.replace(/\s+/g, '')}`;
  return { value, unit, unitKey, isOutput };
}

function formatAmount(value, unit, isOutput) {
  let digits = 2;
  if (!isOutput) digits = unit === 'ft' ? 1 : 0;
  const text = value.toLocaleString(undefined, { maximumFractionDigits: digits });
  return unit ? `${text} ${unit}` : text;
}

function formatMeasure(m) {
  return formatAmount(m.value, m.unit, m.isOutput);
}

// One row per original item: its linked items, status, and the quantities /
// change to show. Everything here is derived, so it's rebuilt on each load.
export function buildComparison({ source_items, items, skips }) {
  const sourceIds = new Set(source_items.map((i) => i.id));
  const linkedBySource = new Map();
  for (const item of items) {
    if (!sourceIds.has(item.source_item_id)) continue;
    if (!linkedBySource.has(item.source_item_id)) linkedBySource.set(item.source_item_id, []);
    linkedBySource.get(item.source_item_id).push(item);
  }
  const skipNotes = new Map(skips.map((s) => [s.source_item_id, s.note]));

  const rows = source_items.map((source) => {
    const linked = linkedBySource.get(source.id) || [];
    const measured = linked.filter((i) => i.instance_count > 0);
    let status;
    if (linked.length) {
      if (measured.length === linked.length) status = 'used';
      else status = measured.length ? 'partial' : 'empty';
    } else status = skipNotes.has(source.id) ? 'notneeded' : 'notyet';

    const original = measure(source);
    const unitKeys = new Set(linked.map((i) => measure(i).unitKey));
    if (linked.length) unitKeys.add(original.unitKey);
    const unitsDiffer = unitKeys.size > 1;

    let currentText = '—';
    let changeText = '—';
    if (measured.length) {
      const parts = measured.map(measure);
      if (unitsDiffer) {
        currentText = parts.map(formatMeasure).join(' + ');
        changeText = 'Different units';
      } else {
        const sum = parts.reduce((total, p) => total + p.value, 0);
        const isOutput = original.isOutput || parts.some((p) => p.isOutput);
        const unit = original.unit || parts[0].unit;
        currentText = formatAmount(sum, unit, isOutput);
        // Compared at the 2 decimals shown, so float noise isn't "+0".
        const delta = Math.round((sum - original.value) * 100) / 100;
        changeText = delta === 0 ? 'No change' : `${delta > 0 ? '+' : '−'}${formatAmount(Math.abs(delta), unit, isOutput)}`;
        if (delta !== 0 && original.value !== 0) {
          const percent = (delta / Math.abs(original.value)) * 100;
          changeText += ` (${percent > 0 ? '+' : '−'}${Math.abs(percent).toLocaleString(undefined, { maximumFractionDigits: 1 })}%)`;
        }
      }
    }
    return {
      source,
      linked,
      status,
      note: skipNotes.get(source.id) || '',
      originalText: formatMeasure(original),
      currentText,
      changeText,
    };
  });

  const newItems = items.filter((i) => !sourceIds.has(i.source_item_id));
  return { rows, newItems };
}

export function createCompareView({ projectId, matchesSearch, getSearchTerm, getFolders }) {
  const root = document.getElementById('takeoff-compare-view');
  const select = document.getElementById('takeoff-compare-source');
  const filtersEl = document.getElementById('takeoff-compare-filters');
  const bodyEl = document.getElementById('takeoff-compare-body');
  const emptyEl = document.getElementById('takeoff-compare-empty-msg');
  const controlsEl = document.getElementById('takeoff-compare-controls');
  const sourceKey = `takeoff-compare-source:${projectId}`;
  const base = `/api/projects/${projectId}/take-off-compare`;

  let data = null; // the selected project's comparison payload
  let statusFilter = '';
  let requestNumber = 0; // drops responses that arrive after a newer request
  const expanded = new Set(); // original item ids with their linked items showing

  function showMessage(text) {
    emptyEl.textContent = text;
    emptyEl.style.display = text ? '' : 'none';
  }

  async function loadSelected() {
    const request = ++requestNumber;
    const sourceId = select.value;
    try {
      const result = await api('GET', `${base}/${sourceId}`);
      if (request !== requestNumber) return;
      data = result;
      showMessage('');
      render();
    } catch (err) {
      if (request !== requestNumber) return;
      data = null;
      filtersEl.innerHTML = '';
      bodyEl.innerHTML = '';
      showMessage(`Failed to load: ${err.message}`);
    }
  }

  // Re-reads everything, so quantities and links are current on each visit.
  async function open() {
    data = null;
    bodyEl.innerHTML = '';
    filtersEl.innerHTML = '';
    controlsEl.style.display = 'none';
    showMessage('Loading...');
    let projects;
    try {
      ({ projects } = await api('GET', `${base}/sources`));
    } catch (err) {
      showMessage(`Failed to load: ${err.message}`);
      return;
    }
    if (!projects.length) {
      showMessage(
        'No take-offs here have been borrowed from another project yet. On a drawing, choose From Existing, pick another project, and create the take-off.'
      );
      return;
    }
    const previous = localStorage.getItem(sourceKey);
    select.innerHTML = projects.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    if (projects.some((p) => String(p.id) === previous)) select.value = previous;
    controlsEl.style.display = '';
    await loadSelected();
  }

  function render() {
    if (!data) return;
    const term = getSearchTerm();
    const { rows, newItems } = buildComparison(data);

    const filters = [{ key: '', label: 'All', count: rows.length }].concat(
      STATUSES.map((s) => ({ ...s, count: rows.filter((r) => r.status === s.key).length }))
    );
    filtersEl.innerHTML = filters
      .map(
        (f) =>
          `<button type="button" data-status="${f.key}" class="${f.key === statusFilter ? 'active' : ''}">${f.label} (${f.count})</button>`
      )
      .join('');

    const visible = rows.filter(
      (r) =>
        (!statusFilter || r.status === statusFilter) &&
        (matchesSearch(r.source.name, term) || r.linked.some((i) => matchesSearch(i.name, term)))
    );

    // Grouped by the other project's folders, in its own tree order.
    const folderPaths = orderedFolderPaths(data.source_folders);
    const folderIds = new Set(folderPaths.map((f) => f.folder.id));
    const groups = folderPaths.map(({ folder, path }) => ({
      name: path,
      rows: visible.filter((r) => r.source.folder_id === folder.id),
    }));
    groups.push({
      name: folderPaths.length ? 'No Folder' : '',
      rows: visible.filter((r) => !folderIds.has(r.source.folder_id)),
    });

    const tableRows = groups
      .filter((g) => g.rows.length)
      .map(
        (g) =>
          (g.name ? `<tr class="takeoff-folder-header-row"><td colspan="7">${escapeHtml(g.name)}</td></tr>` : '') +
          g.rows.map(renderRow).join('')
      )
      .join('');

    const sourceName = escapeHtml(data.source_project.name);
    let html = tableRows
      ? `<table class="takeoff-compare-table">
           <thead><tr>
             <th></th><th>Take-off in ${sourceName}</th><th>Qty there</th><th>Qty here</th><th>Change</th><th>Status</th><th></th>
           </tr></thead>
           <tbody>${tableRows}</tbody>
         </table>`
      : '<p class="muted">No take-offs match.</p>';

    // Not a status of the other project's rows, so only shown under "All".
    if (!statusFilter) {
      const added = newItems.filter((i) => matchesSearch(i.name, term));
      const myFolders = new Map(orderedFolderPaths(getFolders()).map((f) => [f.folder.id, f.path]));
      html += `<h3>New in this project (${added.length})</h3>
        <p class="muted">Take-offs here that aren't linked to ${sourceName}.</p>`;
      if (added.length) {
        html += `<table class="takeoff-compare-table">
          <thead><tr><th>Take-off</th><th>Folder</th><th>Qty here</th></tr></thead>
          <tbody>${added
            .map(
              (i) => `<tr>
                <td>${itemLink(i)}</td>
                <td>${escapeHtml(myFolders.get(i.folder_id) || '—')}</td>
                <td>${i.instance_count ? escapeHtml(formatMeasure(measure(i))) : '—'}</td>
              </tr>`
            )
            .join('')}</tbody>
        </table>`;
      }
    }
    bodyEl.innerHTML = html;
  }

  function itemLink(item) {
    return `<span class="takeoff-color-dot" style="background:${escapeHtml(item.color)};"></span>
      <a href="/takeoffs.html?projectId=${projectId}&itemId=${item.id}">${escapeHtml(item.name)}</a>`;
  }

  function renderRow(row) {
    const { source, linked, status } = row;
    const isOpen = expanded.has(source.id);
    let action = '';
    if (status === 'notyet') action = `<button type="button" data-skip="${source.id}">Not needed</button>`;
    if (status === 'notneeded') action = `<button type="button" data-unskip="${source.id}">Undo</button>`;
    let html = `<tr>
      <td>${
        linked.length
          ? `<button type="button" class="icon-btn" data-expand="${source.id}" title="Show linked take-offs">${isOpen ? '▾' : '▸'}</button>`
          : ''
      }</td>
      <td><span class="takeoff-color-dot" style="background:${escapeHtml(source.color)};"></span> ${escapeHtml(source.name)}</td>
      <td>${escapeHtml(row.originalText)}</td>
      <td>${escapeHtml(row.currentText)}</td>
      <td>${escapeHtml(row.changeText)}</td>
      <td><span class="takeoff-compare-status status-${status}">${STATUS_LABELS[status]}</span>
        ${status === 'notneeded' && row.note ? `<div class="muted">${escapeHtml(row.note)}</div>` : ''}</td>
      <td>${action}</td>
    </tr>`;
    if (linked.length && isOpen) {
      html += linked
        .map(
          (i) => `<tr class="takeoff-compare-linked-row">
            <td></td>
            <td>${itemLink(i)}</td>
            <td></td>
            <td>${i.instance_count ? escapeHtml(formatMeasure(measure(i))) : 'Not measured'}</td>
            <td colspan="3"></td>
          </tr>`
        )
        .join('');
    }
    return html;
  }

  function openSkipModal(sourceId) {
    const source = data.source_items.find((i) => i.id === sourceId);
    openModal(`
      <h2>Mark as not needed</h2>
      <p>${escapeHtml(source.name)}</p>
      <div class="field">
        <label>Note (optional)</label>
        <input id="takeoff-skip-note" autocomplete="off" maxlength="500" placeholder="e.g. changed to metal panel">
      </div>
      <div class="modal-actions">
        <button type="button" id="modal-cancel">Cancel</button>
        <button type="button" id="modal-save" class="primary">Mark not needed</button>
      </div>
    `);
    const noteInput = document.getElementById('takeoff-skip-note');
    noteInput.focus();
    const save = async () => {
      try {
        await api('PUT', `${base}/skips/${sourceId}`, { note: noteInput.value });
        closeModal();
        await loadSelected();
      } catch (err) {
        showToast(`Failed to save: ${err.message}`, 'error');
      }
    };
    document.getElementById('modal-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-save').addEventListener('click', save);
    noteInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
    });
  }

  select.addEventListener('change', () => {
    localStorage.setItem(sourceKey, select.value);
    statusFilter = '';
    expanded.clear();
    loadSelected();
  });

  filtersEl.addEventListener('click', (e) => {
    const button = e.target.closest('[data-status]');
    if (!button) return;
    statusFilter = button.dataset.status;
    render();
  });

  root.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-expand], [data-skip], [data-unskip]');
    if (!button) return;
    if (button.dataset.expand) {
      const id = Number(button.dataset.expand);
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      render();
    } else if (button.dataset.skip) {
      openSkipModal(Number(button.dataset.skip));
    } else {
      button.disabled = true;
      try {
        await api('DELETE', `${base}/skips/${button.dataset.unskip}`);
        await loadSelected();
      } catch (err) {
        showToast(`Failed to undo: ${err.message}`, 'error');
        button.disabled = false;
      }
    }
  });

  return { open, render };
}
