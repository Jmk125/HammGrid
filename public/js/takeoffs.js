import { renderShell, openModal, closeModal, confirmModal, promptModal, showToast } from '/js/shell.js';
import { setupAdvancedFields, wireNamePreview, folderChildrenMap, orderedFolderPaths } from '/js/takeoffAdvancedFields.js';
import { computeTakeoffOutput, parseTakeoffProperties, resolveTakeoffName } from '/js/takeoffFormula.js';
import { setupColorRuleEditor, bindRuleColor, templateSwatchStyle } from '/js/takeoffColorRuleUI.js';
import { getDefaultTakeoffFolderId, setDefaultTakeoffFolderId } from '/js/takeoffDefaultFolder.js';
import { createCompareView } from '/js/takeoffCompare.js';
import { createAlternatesView } from '/js/takeoffAlternatesView.js';
import { fetchSchedules, downloadCsv } from '/js/schedule.js';
import * as scheduleModel from '/js/scheduleModel.js';

const params = new URLSearchParams(window.location.search);
const projectId = params.get('projectId');
// Set by "Go to Item in Take-offs" on a sheet's take-off right-click menu.
// Unlike a one-shot flash, this stays set for the life of the page - with
// hundreds of items on screen, a highlight that fades after a couple
// seconds is easy to lose track of while scrolling/searching back to it.
// Re-applied to the matching row on every render (renderByItemTable
// rebuilds the table from scratch on every reload/folder-toggle/search).
let highlightedItemId = params.get('itemId') ? Number(params.get('itemId')) : null;
// One-shot guards, separate from highlightedItemId itself - the
// auto-expand-its-folder and scroll-into-view steps should only happen
// once, on arrival, not redone every time something else re-renders the
// table while the item stays highlighted.
let hasAutoExpandedForHighlight = false;
let hasScrolledToHighlight = false;

let allItems = [];
let bySheetRows = null; // fetched lazily on first switch to the By Sheet view, then cached
let allTemplates = null; // fetched lazily on first switch to the Templates view, then cached
let allTemplateFolders = null; // global (not project-scoped), fetched lazily alongside allTemplates
let allAssemblyTemplates = null; // global assembly-template library, fetched lazily on first switch to the Assemblies view
let allFolders = null; // project-scoped, loaded at init (used by both the By Take-off grouping and the edit modal's folder picker)
let currentView = 'by-item';
let compareView = null; // created in setupViewAndSearch
let alternatesView = null; // created in setupViewAndSearch
let searchTerm = '';
let disciplineFilter = ''; // only meaningful in the By Sheet view - a take-off item has no discipline of its own

// Splitting on "*" turns the search box into an AND of substrings, so
// "continuous * 2.5" finds "2.5' Continuous Footing" without needing the
// words in title order. Plain single-word searches (no "*") behave exactly
// as before. searchTerm is already lowercased at the input handler.
function matchesSearch(name, term) {
  if (!term) return true;
  const lowerName = name.toLowerCase();
  return term
    .split('*')
    .map((t) => t.trim())
    .filter(Boolean)
    .every((t) => lowerName.includes(t));
}

// Collapsed folder-group state persists across reloads, same as the sheet
// pane's section-collapse pattern - keyed by folder id, or 'none' for the
// unfiled bucket. Item folders are per-project; template folders are global,
// so they get their own un-scoped storage key.
const itemFolderCollapseKey = `takeoff-folder-collapsed:${projectId}`;
const templateFolderCollapseKey = 'takeoff-template-folder-collapsed';
function loadCollapsedFolders(storageKey) {
  try {
    return new Set(JSON.parse(localStorage.getItem(storageKey)) || []);
  } catch (err) {
    return new Set();
  }
}
function saveCollapsedFolders(storageKey, set) {
  localStorage.setItem(storageKey, JSON.stringify([...set]));
}
let collapsedItemFolders = loadCollapsedFolders(itemFolderCollapseKey);
let collapsedTemplateFolders = loadCollapsedFolders(templateFolderCollapseKey);

// Shared two-choice delete-folder dialog: unlike confirmModal's single
// confirm button, deleting a folder needs a pick between "keep what's in
// it" (default ON DELETE SET NULL behavior) and "delete it all" (cascade).
function openDeleteFolderModal({ title, message, keepLabel, cascadeLabel, onKeep, onCascade }) {
  openModal(`
    <h2>${escapeHtml(title)}</h2>
    <p>${escapeHtml(message)}</p>
    <div class="modal-actions" style="flex-wrap:wrap;">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" id="modal-keep" class="primary">${escapeHtml(keepLabel)}</button>
      <button type="button" id="modal-cascade" class="danger">${escapeHtml(cascadeLabel)}</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-keep').addEventListener('click', async () => {
    closeModal();
    await onKeep();
  });
  document.getElementById('modal-cascade').addEventListener('click', async () => {
    closeModal();
    await onCascade();
  });
}

async function loadFolders() {
  try {
    const { folders } = await api('GET', `/api/projects/${projectId}/take-off-folders`);
    allFolders = folders;
  } catch (err) {
    // Must never throw - this is awaited from init() before loadItems(), and
    // an uncaught rejection here would abort the rest of init(), leaving the
    // whole page blank over a feature as minor as folder organization.
    allFolders = allFolders || [];
  }
}
async function createFolder(name, parentFolderId = null) {
  try {
    const { folder } = await api('POST', `/api/projects/${projectId}/take-off-folders`, { name, parent_folder_id: parentFolderId });
    await loadFolders();
    return folder;
  } catch (err) {
    showToast(`Failed to create folder: ${err.message}`, 'error');
    return null;
  }
}

async function performFolderDelete(folderId, cascade) {
  try {
    await api('DELETE', `/api/projects/${projectId}/take-off-folders/${folderId}${cascade ? '?cascade=true' : ''}`);
    showToast(cascade ? 'Folder and its items deleted.' : 'Folder deleted.', 'success');
    // Row ids can be reused by SQLite, so don't leave a dead default behind
    // that a later folder might silently inherit.
    if (getDefaultTakeoffFolderId(projectId, allFolders) === folderId) setDefaultTakeoffFolderId(projectId, null);
    await loadFolders();
    await loadItems();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

// folderId plus every folder nested anywhere beneath it.
function folderSubtreeIds(folderId) {
  const children = folderChildrenMap(allFolders || []);
  const ids = new Set();
  const stack = [folderId];
  while (stack.length) {
    const id = stack.pop();
    if (ids.has(id)) continue;
    ids.add(id);
    for (const child of children.get(id) || []) stack.push(child.id);
  }
  return ids;
}

function folderPathById(folderId) {
  const entry = orderedFolderPaths(allFolders || []).find((e) => e.folder.id === folderId);
  return entry ? entry.path : null;
}

async function deleteFolder(folderId) {
  const folder = (allFolders || []).find((f) => f.id === folderId);
  if (!folder) return;
  const subtree = folderSubtreeIds(folder.id);
  const itemCount = allItems.filter((i) => subtree.has(i.folder_id)).length;
  const subfolderCount = subtree.size - 1;
  if (itemCount === 0 && subfolderCount === 0) {
    const ok = await confirmModal({ title: `Delete "${folder.name}"?`, message: 'This folder is empty.', confirmLabel: 'Delete', danger: true });
    if (ok) await performFolderDelete(folder.id, false);
    return;
  }
  const parts = [];
  if (itemCount) parts.push(`${itemCount} take-off item${itemCount === 1 ? '' : 's'}`);
  if (subfolderCount) parts.push(`${subfolderCount} subfolder${subfolderCount === 1 ? '' : 's'}`);
  const parentPath = folder.parent_folder_id ? folderPathById(folder.parent_folder_id) : null;
  openDeleteFolderModal({
    title: `Delete "${folder.name}"?`,
    message: `This folder has ${parts.join(' and ')} in it. Keeping the contents moves them up into ${
      parentPath ? `"${parentPath}"` : 'the top level'
    }.`,
    keepLabel: 'Delete folder, keep contents',
    cascadeLabel: 'Delete folder and everything in it',
    onKeep: () => performFolderDelete(folder.id, false),
    onCascade: () => performFolderDelete(folder.id, true),
  });
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

// Auto-picks a color for a new template so nobody has to open the color
// picker just to avoid every template defaulting to the same blue - golden-
// angle hue rotation (same technique sheet.js uses for new take-off items)
// stays maximally spread rather than hard-repeating, which plain
// Math.random() can't guarantee over a handful of picks.
function nextTemplateColor() {
  const hue = ((allTemplates || []).length * 137.508) % 360;
  return hslToHex(hue, 65, 45);
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x) =>
    Math.round(255 * x)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}

function formatQuantity(type, value) {
  if (type === 'area') return `${value.toLocaleString(undefined, { maximumFractionDigits: 0 })} SF`;
  if (type === 'count') return `${Math.round(value)}`;
  return `${value.toFixed(1)} ft`;
}

// Applies the item's output formula (if any) to rawValue before formatting -
// rawValue can be any subtotal (a whole item's project total, or just one
// sheet's worth), since every real formula is linear in the raw quantity.
// `item` just needs {type, formula, properties, output_label} - works with
// both a full item row and the flat item_* fields the by-sheet endpoint
// returns. Returns separate {output, raw} strings for their own table
// columns - raw is blank when there's no formula, since Total already *is*
// the raw take-off then and repeating it is just noise.
function outputAndRawParts(item, rawValue) {
  const { value, isOutput, label } = computeTakeoffOutput(item, rawValue);
  if (isOutput) {
    const formatted = value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    return { output: label ? `${formatted} ${label}` : formatted, raw: formatQuantity(item.type, rawValue) };
  }
  return { output: formatQuantity(item.type, value), raw: '—' };
}

// Rows picked with click / ctrl+click / shift+click in the By Take-off table;
// a "Selected" row under the grand total sums just these. Survives
// re-renders (collapsing a folder, searching) - ids not currently visible
// are simply left out of the sum.
const selectedItemIds = new Set();
let selectionAnchorId = null;

// Sums each numeric column across whatever items are passed in. The By
// Take-off view passes only items in expanded folders, so collapsing a
// folder drops it out of the grand total (e.g. collapse Building B to see
// just Building A's footing total).
function computeItemsTotals(items) {
  let totalSum = 0;
  const totalUnits = new Set();
  let takeoffSum = 0;
  let hasTakeoff = false;
  const takeoffUnits = new Set();
  let perimeterSum = 0;
  let hasPerimeter = false;
  let instancesSum = 0;
  for (const item of items) {
    const parts = outputAndRawNumeric(item, item.total_quantity);
    totalSum += parts.total;
    if (parts.totalUnit) totalUnits.add(parts.totalUnit);
    if (parts.takeoff !== '') {
      hasTakeoff = true;
      takeoffSum += parts.takeoff;
      if (parts.takeoffUnit) takeoffUnits.add(parts.takeoffUnit);
    }
    if (item.type === 'area' && item.total_perimeter) {
      hasPerimeter = true;
      perimeterSum += item.total_perimeter;
    }
    instancesSum += item.instance_count || 0;
  }
  // Only label the sum with a unit when every summed item agrees on one -
  // adding SF to CY to EA is still shown (better than hiding the number),
  // just without a misleading unit tacked on.
  const totalUnit = totalUnits.size === 1 ? [...totalUnits][0] : '';
  const takeoffUnit = takeoffUnits.size === 1 ? [...takeoffUnits][0] : '';
  return {
    total: `${totalSum.toLocaleString(undefined, { maximumFractionDigits: 2 })}${totalUnit ? ' ' + totalUnit : ''}`,
    takeoff: hasTakeoff ? `${takeoffSum.toLocaleString(undefined, { maximumFractionDigits: 2 })}${takeoffUnit ? ' ' + takeoffUnit : ''}` : '—',
    perimeter: hasPerimeter ? `${perimeterSum.toFixed(1)} ft` : '—',
    instances: instancesSum,
  };
}

function formatType(item) {
  return item.type === 'count' ? `count (${item.shape})` : item.type;
}

function unitForType(type) {
  if (type === 'area') return 'SF';
  if (type === 'count') return 'EA';
  return 'ft';
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Same computation as outputAndRawParts, but plain numbers + separate unit
// labels instead of pre-formatted "133.48 CY" strings - CSV needs numeric
// cells Excel can actually do math on, not text it has to parse first.
function outputAndRawNumeric(item, rawValue) {
  const { value, isOutput, label } = computeTakeoffOutput(item, rawValue);
  if (isOutput) {
    return { total: round2(value), totalUnit: label || '', takeoff: round2(rawValue), takeoffUnit: unitForType(item.type) };
  }
  return { total: round2(value), totalUnit: unitForType(item.type), takeoff: '', takeoffUnit: '' };
}

function csvEscape(value) {
  const str = String(value);
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// Built entirely client-side (no backend endpoint) - the output formula is
// only ever evaluated in the browser (see takeoffFormula.js), and allItems
// is already loaded, so there's nothing a server round-trip would add.
// The By Take-off view asks first: just what's on screen (expanded folders,
// matching the search) or every item. Other views have no folders to collapse,
// so they export the search-filtered list straight away.
function exportTakeoffsCsv() {
  if (currentView === 'by-alternate') {
    alternatesView.exportCsv();
    return;
  }
  if (currentView !== 'by-item') {
    downloadTakeoffsCsv(allItems.filter((i) => matchesSearch(i.name, searchTerm)));
    return;
  }
  const visible = visibleByItem;
  const all = allItems;
  const count = (n) => `${n} item${n === 1 ? '' : 's'}`;
  openModal(`
    <h2>Export CSV</h2>
    <p>"Visible only" leaves out anything inside a collapsed folder or hidden by your search.</p>
    <div class="modal-actions" style="flex-wrap:wrap;">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" id="modal-export-all">Everything (${count(all.length)})</button>
      <button type="button" id="modal-export-visible" class="primary" ${visible.length ? '' : 'disabled'}>Visible only (${count(visible.length)})</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-export-all').addEventListener('click', () => {
    closeModal();
    downloadTakeoffsCsv(all);
  });
  document.getElementById('modal-export-visible').addEventListener('click', () => {
    closeModal();
    downloadTakeoffsCsv(visible);
  });
}

function downloadTakeoffsCsv(items) {
  const header = ['Name', 'Type', 'Total', 'Total Unit', 'Take-off Qty', 'Take-off Unit', 'Perimeter (ft)', 'Instances'];
  const rows = items.map((item) => {
    const parts = outputAndRawNumeric(item, item.total_quantity);
    const perimeter = item.type === 'area' && item.total_perimeter ? round2(item.total_perimeter) : '';
    return [item.name, formatType(item), parts.total, parts.totalUnit, parts.takeoff, parts.takeoffUnit, perimeter, item.instance_count];
  });
  const csv = [header, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'take-offs.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function toggleBreakdown(item, expandBtn, breakdownRow) {
  const isOpen = breakdownRow.style.display !== 'none';
  if (isOpen) {
    breakdownRow.style.display = 'none';
    expandBtn.textContent = '▸'; // ▸
    return;
  }
  expandBtn.textContent = '▾'; // ▾
  breakdownRow.style.display = '';
  const cell = breakdownRow.querySelector('td');
  cell.innerHTML = '<p class="muted">Loading...</p>';
  try {
    const { sheets } = await api('GET', `/api/projects/${projectId}/take-off-items/${item.id}/breakdown`);
    let alternatesHtml = '';
    try {
      await alternatesView.ensureLoaded();
      alternatesHtml = alternatesView.itemBreakdownHtml(item);
    } catch (err) {
      // Alternates are an extra - never block the drawings list on them.
    }
    if (sheets.length === 0) {
      cell.innerHTML = '<p class="muted">Not placed on any sheet yet.</p>';
      return;
    }
    const rows = sheets
      .map((s) => {
        const parts = outputAndRawParts(item, s.quantity);
        const perimeter = item.type === 'area' && s.perimeter ? `${s.perimeter.toFixed(1)} ft` : '—';
        return `
        <tr>
          <td><a href="/sheet.html?projectId=${projectId}&sheetId=${s.sheet_id}&soloItem=${item.id}">${escapeHtml(s.sheet_number)}</a></td>
          <td>${parts.output}</td>
          <td>${parts.raw}</td>
          <td>${perimeter}</td>
        </tr>`;
      })
      .join('');
    cell.innerHTML = `<table class="takeoff-breakdown-table"><thead><tr><th>Drawing</th><th>Total</th><th>Take-off Qty</th><th>Perimeter</th></tr></thead><tbody>${rows}</tbody></table>${alternatesHtml}`;
  } catch (err) {
    cell.innerHTML = `<p class="error">Failed to load: ${escapeHtml(err.message)}</p>`;
  }
}

async function loadItems() {
  try {
    const { items } = await api('GET', `/api/projects/${projectId}/take-off-items`);
    allItems = items;
  } catch (err) {
    allItems = allItems || [];
  }
  renderByItemTable();
}

// Groups rows under collapsible folder headers (By Take-off view only - the
// By Sheet view already has its own structure, sheets, so folders don't
// apply there per spec). Folders nest: each folder's own items come first,
// then its subfolders (items listed after a subfolder would read as
// belonging to it), indented by depth. Siblings sort alphabetically; unfiled
// items land in a trailing "No Folder" bucket, which is also the only
// bucket shown at all when the project has no folders yet.
const FOLDER_INDENT_PX = 18;
let visibleByItem = []; // rows on screen at the last render, in on-screen order - for "export visible"
function renderByItemTable() {
  const items = allItems.filter((i) => matchesSearch(i.name, searchTerm));
  const tbody = document.querySelector('#takeoff-items-table tbody');
  tbody.innerHTML = '';
  document.getElementById('takeoff-empty-msg').style.display = items.length ? 'none' : '';
  document.getElementById('takeoff-empty-msg').textContent = searchTerm
    ? 'No take-off items match your search.'
    : "No take-off items yet. Create one from a sheet's Take-offs pane.";

  const folders = allFolders || [];
  const folderMap = new Map(folders.map((f) => [f.id, f]));
  const children = folderChildrenMap(folders);
  const folderPaths = orderedFolderPaths(folders);
  const groups = new Map(); // folder id, or 'none' -> items[]
  for (const item of items) {
    const key = item.folder_id && folderMap.has(item.folder_id) ? item.folder_id : 'none';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  // Every real folder gets a header even with zero items in it right now -
  // otherwise a freshly-created folder is invisible until something happens
  // to land in it. Exception: while searching, folders with no match
  // anywhere in their subtree are hidden so the results aren't buried.
  const matchCount = new Map();
  function subtreeMatchCount(folderId) {
    if (matchCount.has(folderId)) return matchCount.get(folderId);
    matchCount.set(folderId, 0); // cycle guard
    let n = (groups.get(folderId) || []).length;
    for (const child of children.get(folderId) || []) n += subtreeMatchCount(child.id);
    matchCount.set(folderId, n);
    return n;
  }
  const visibleItems = []; // items not hidden inside a collapsed folder - what the totals row sums
  visibleByItem = visibleItems;

  // Returns whether the folder is collapsed.
  function appendFolderHeader(key, name, depth, folder) {
    // A live search looks inside every folder, collapsed or not.
    const isCollapsed = !searchTerm && collapsedItemFolders.has(String(key));
    const headerRow = document.createElement('tr');
    headerRow.className = 'takeoff-folder-header-row';
    headerRow.innerHTML = `<td colspan="10"><div class="takeoff-folder-header-row-inner" style="padding-left:${depth * FOLDER_INDENT_PX}px;">
      <span class="takeoff-folder-toggle" data-key="${key}">${isCollapsed ? '▸' : '▾'} ${escapeHtml(name)}</span>
      ${
        folder
          ? `<span>
              <button type="button" class="icon-btn takeoff-folder-add-sub-btn" data-id="${folder.id}" title="New subfolder">+</button>
              <button type="button" class="icon-btn takeoff-folder-delete-btn" data-id="${folder.id}" title="Delete folder">&#128465;</button>
            </span>`
          : ''
      }
    </div></td>`;
    tbody.appendChild(headerRow);
    return isCollapsed;
  }

  function appendItemRow(item, depth) {
    visibleItems.push(item);
    const parts = outputAndRawParts(item, item.total_quantity);
    const perimeter = item.type === 'area' && item.total_perimeter ? `${item.total_perimeter.toFixed(1)} ft` : '—';
    const folderOptions =
      '<option value="">No folder</option>' +
      folderPaths
        .map(({ folder, path }) => `<option value="${folder.id}" ${item.folder_id === folder.id ? 'selected' : ''}>${escapeHtml(path)}</option>`)
        .join('');
    const tr = document.createElement('tr');
    tr.dataset.itemId = item.id;
    if (item.id === highlightedItemId) tr.classList.add('takeoff-row-highlighted');
    tr.innerHTML = `
      <td${depth ? ` style="padding-left:${8 + depth * FOLDER_INDENT_PX}px;"` : ''}><button type="button" class="icon-btn takeoff-expand-btn" title="Show drawings">&#9656;</button></td>
      <td><span class="takeoff-color-dot" style="background:${item.color};"></span></td>
      <td>${escapeHtml(item.name)}</td>
      <td>${escapeHtml(formatType(item))}</td>
      <td><select class="takeoff-folder-select" data-id="${item.id}">${folderOptions}</select></td>
      <td>${parts.output}</td>
      <td>${parts.raw}</td>
      <td>${perimeter}</td>
      <td>${item.instance_count}</td>
      <td>
        <button type="button" class="icon-btn" data-action="edit" data-id="${item.id}" title="Rename / recolor">&#9998;</button>
        <button type="button" class="icon-btn" data-action="delete" data-id="${item.id}" title="Delete">&#128465;</button>
      </td>`;
    tbody.appendChild(tr);

    const breakdownRow = document.createElement('tr');
    breakdownRow.className = 'takeoff-breakdown-row';
    breakdownRow.style.display = 'none';
    breakdownRow.innerHTML = '<td colspan="10"></td>';
    tbody.appendChild(breakdownRow);

    tr.querySelector('.takeoff-expand-btn').addEventListener('click', (e) => {
      toggleBreakdown(item, e.currentTarget, breakdownRow);
      updateExpandAllButtonLabel();
    });
  }

  const visited = new Set(); // guards against a parent cycle in bad data
  function renderFolder(folder, depth) {
    if (visited.has(folder.id)) return;
    visited.add(folder.id);
    if (searchTerm && subtreeMatchCount(folder.id) === 0) return;
    if (appendFolderHeader(folder.id, folder.name, depth, folder)) return; // collapsed hides the whole subtree
    for (const item of groups.get(folder.id) || []) appendItemRow(item, depth);
    for (const child of children.get(folder.id) || []) renderFolder(child, depth + 1);
  }

  if (folders.length === 0) {
    for (const item of groups.get('none') || []) appendItemRow(item, 0);
  } else {
    for (const folder of children.get(null) || []) renderFolder(folder, 0);
    if (groups.has('none') && !appendFolderHeader('none', 'No Folder', 0, null)) {
      for (const item of groups.get('none')) appendItemRow(item, 0);
    }
  }

  if (items.length) {
    const totals = computeItemsTotals(visibleItems);
    const totalsRow = document.createElement('tr');
    totalsRow.className = 'takeoff-totals-row';
    totalsRow.innerHTML = `
      <td></td>
      <td></td>
      <td><strong>Total</strong></td>
      <td></td>
      <td></td>
      <td><strong>${totals.total}</strong></td>
      <td><strong>${totals.takeoff}</strong></td>
      <td><strong>${totals.perimeter}</strong></td>
      <td><strong>${totals.instances}</strong></td>
      <td></td>`;
    tbody.appendChild(totalsRow);
  }

  // ---- multi-select: click = just this row, ctrl/cmd+click = toggle,
  // shift+click = range from the last clicked row (in on-screen order).
  let selectedTotalsRow = null;
  function updateSelectionUi() {
    const picked = visibleItems.filter((i) => selectedItemIds.has(i.id));
    tbody.querySelectorAll('tr[data-item-id]').forEach((tr) => {
      tr.classList.toggle('takeoff-row-selected', selectedItemIds.has(Number(tr.dataset.itemId)));
    });
    if (selectedTotalsRow) selectedTotalsRow.remove();
    selectedTotalsRow = null;
    if (!picked.length) return;
    const totals = computeItemsTotals(picked);
    selectedTotalsRow = document.createElement('tr');
    selectedTotalsRow.className = 'takeoff-totals-row takeoff-selected-totals-row';
    selectedTotalsRow.innerHTML = `
      <td></td>
      <td></td>
      <td><strong>Selected (${picked.length})</strong></td>
      <td></td>
      <td></td>
      <td><strong>${totals.total}</strong></td>
      <td><strong>${totals.takeoff}</strong></td>
      <td><strong>${totals.perimeter}</strong></td>
      <td><strong>${totals.instances}</strong></td>
      <td><button type="button" class="icon-btn" title="Clear selection (Esc)">&times;</button></td>`;
    selectedTotalsRow.querySelector('button').addEventListener('click', () => {
      selectedItemIds.clear();
      updateSelectionUi();
    });
    const grand = tbody.querySelector('.takeoff-totals-row');
    if (grand) grand.after(selectedTotalsRow);
    else tbody.appendChild(selectedTotalsRow);
  }
  tbody.querySelectorAll('tr[data-item-id]').forEach((tr) => {
    const id = Number(tr.dataset.itemId);
    // Stops the browser's text-range selection kicking in on shift+click.
    tr.addEventListener('mousedown', (e) => {
      if (e.shiftKey) e.preventDefault();
    });
    tr.addEventListener('click', (e) => {
      if (e.target.closest('button, select, input, a')) return;
      if (e.shiftKey && selectionAnchorId !== null && visibleItems.some((i) => i.id === selectionAnchorId)) {
        const ids = visibleItems.map((i) => i.id);
        const [a, b] = [ids.indexOf(selectionAnchorId), ids.indexOf(id)].sort((x, y) => x - y);
        if (!(e.ctrlKey || e.metaKey)) selectedItemIds.clear();
        for (const rid of ids.slice(a, b + 1)) selectedItemIds.add(rid);
      } else if (e.ctrlKey || e.metaKey) {
        if (selectedItemIds.has(id)) selectedItemIds.delete(id);
        else selectedItemIds.add(id);
        selectionAnchorId = id;
      } else {
        const onlyThis = selectedItemIds.size === 1 && selectedItemIds.has(id);
        selectedItemIds.clear();
        if (!onlyThis) selectedItemIds.add(id);
        selectionAnchorId = id;
      }
      updateSelectionUi();
    });
  });
  updateSelectionUi();

  // ---- drag to move: drag any row (or the whole selection if the row is part
  // of it) onto a folder header - or onto another item row, which means "that
  // item's folder" - to move them all at once. Dragging an unselected row
  // moves just that row.
  const itemById = new Map(items.map((i) => [i.id, i]));
  let dragIds = [];
  function dropFolderOf(tr) {
    if (tr.classList.contains('takeoff-folder-header-row')) {
      const key = tr.querySelector('.takeoff-folder-toggle').dataset.key;
      return key === 'none' ? null : Number(key);
    }
    if (tr.dataset.itemId) return itemById.get(Number(tr.dataset.itemId))?.folder_id ?? null;
    return undefined; // not a drop target
  }
  function clearDropHighlights() {
    tbody.querySelectorAll('.takeoff-drop-target').forEach((el) => el.classList.remove('takeoff-drop-target'));
  }
  function dropGroupRows(tr) {
    // Highlight the whole destination group so it's obvious where they land:
    // for a header, just the header; for an item row, its neighbours too.
    if (tr.classList.contains('takeoff-folder-header-row')) return [tr];
    const folderId = dropFolderOf(tr);
    return [...tbody.querySelectorAll('tr[data-item-id]')].filter((r) => dropFolderOf(r) === folderId);
  }
  tbody.querySelectorAll('tr[data-item-id]').forEach((tr) => {
    tr.draggable = true;
    tr.addEventListener('dragstart', (e) => {
      const id = Number(tr.dataset.itemId);
      if (!selectedItemIds.has(id)) {
        selectedItemIds.clear();
        selectedItemIds.add(id);
        selectionAnchorId = id;
        updateSelectionUi();
      }
      dragIds = visibleItems.filter((i) => selectedItemIds.has(i.id)).map((i) => i.id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `${dragIds.length} take-off${dragIds.length === 1 ? '' : 's'}`);
      const ghost = document.createElement('div');
      ghost.className = 'takeoff-drag-ghost';
      ghost.textContent = `Move ${dragIds.length} take-off${dragIds.length === 1 ? '' : 's'}`;
      document.body.appendChild(ghost);
      e.dataTransfer.setDragImage(ghost, 10, 10);
      setTimeout(() => ghost.remove(), 0);
      tbody.classList.add('takeoff-dragging');
    });
    tr.addEventListener('dragend', () => {
      dragIds = [];
      tbody.classList.remove('takeoff-dragging');
      clearDropHighlights();
    });
  });
  tbody.querySelectorAll('tr.takeoff-folder-header-row, tr[data-item-id]').forEach((tr) => {
    tr.addEventListener('dragover', (e) => {
      if (!dragIds.length) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (tr.classList.contains('takeoff-drop-target')) return;
      clearDropHighlights();
      dropGroupRows(tr).forEach((r) => r.classList.add('takeoff-drop-target'));
    });
    tr.addEventListener('drop', async (e) => {
      if (!dragIds.length) return;
      e.preventDefault();
      const target = dropFolderOf(tr);
      const moving = dragIds.filter((id) => (itemById.get(id)?.folder_id ?? null) !== target);
      dragIds = [];
      clearDropHighlights();
      tbody.classList.remove('takeoff-dragging');
      if (!moving.length) return;
      try {
        for (const id of moving) {
          await api('PATCH', `/api/projects/${projectId}/take-off-items/${id}`, { folder_id: target });
        }
        const name = target ? folderPathById(target) || 'folder' : 'No Folder';
        showToast(`Moved ${moving.length} take-off${moving.length === 1 ? '' : 's'} to ${name}.`, 'success');
        if (target) {
          // A collapsed destination would make the move look like a deletion.
          const folderMap = new Map((allFolders || []).map((f) => [f.id, f]));
          for (let id = target; id; id = folderMap.get(id)?.parent_folder_id) collapsedItemFolders.delete(String(id));
          saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
        }
        await loadItems();
      } catch (err) {
        showToast(`Failed to move: ${err.message}`, 'error');
        await loadItems();
      }
    });
  });

  updateExpandAllButtonLabel();

  tbody.querySelectorAll('[data-action="edit"]').forEach((btn) => {
    btn.addEventListener('click', () => openEditModal(items.find((i) => i.id === Number(btn.dataset.id))));
  });
  tbody.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', () => deleteItem(items.find((i) => i.id === Number(btn.dataset.id))));
  });
  // Quick move in/out of a folder without opening the full edit modal -
  // changing the select PATCHes immediately and re-renders (regrouping).
  tbody.querySelectorAll('.takeoff-folder-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        const folderId = sel.value ? Number(sel.value) : null;
        await api('PATCH', `/api/projects/${projectId}/take-off-items/${sel.dataset.id}`, { folder_id: folderId });
        setDefaultTakeoffFolderId(projectId, folderId);
        await loadItems();
      } catch (err) {
        showToast(`Failed to move: ${err.message}`, 'error');
        sel.disabled = false;
      }
    });
  });
  tbody.querySelectorAll('.takeoff-folder-toggle').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.dataset.key;
      if (collapsedItemFolders.has(key)) collapsedItemFolders.delete(key);
      else collapsedItemFolders.add(key);
      saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
      renderByItemTable();
    });
  });
  tbody.querySelectorAll('.takeoff-folder-add-sub-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openNewFolderModal(Number(btn.dataset.id));
    });
  });
  tbody.querySelectorAll('.takeoff-folder-delete-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteFolder(Number(btn.dataset.id));
    });
  });

  settleItemHighlight();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !selectedItemIds.size) return;
  if (document.querySelector('.modal-backdrop')) return;
  selectedItemIds.clear();
  renderByItemTable();
});

// The persistent highlight class itself is applied inline in the row loop
// above (item.id === highlightedItemId), so it's already correct on every
// render including this one. What's left is the two ONE-TIME arrival
// steps: expand the item's folder if it's collapsed (the row can't be
// scrolled to if it was never in the DOM), then scroll it into view -
// each guarded so neither redoes itself on a later unrelated re-render
// (search, a folder toggle, editing a different item) while the highlight
// stays in place.
function settleItemHighlight() {
  if (highlightedItemId == null) return;
  const item = allItems.find((i) => i.id === highlightedItemId);
  if (!item) return; // wrong project, or the item's gone - nothing to expand/scroll to

  if (!hasAutoExpandedForHighlight) {
    // The item's own folder AND every folder above it - a collapsed
    // ancestor hides the whole subtree just the same.
    const folderMap = new Map((allFolders || []).map((f) => [f.id, f]));
    const keysToOpen = [];
    let folder = item.folder_id ? folderMap.get(item.folder_id) : null;
    if (!folder) keysToOpen.push('none');
    while (folder && !keysToOpen.includes(String(folder.id))) {
      keysToOpen.push(String(folder.id));
      folder = folder.parent_folder_id ? folderMap.get(folder.parent_folder_id) : null;
    }
    hasAutoExpandedForHighlight = true;
    if (keysToOpen.some((k) => collapsedItemFolders.has(k))) {
      keysToOpen.forEach((k) => collapsedItemFolders.delete(k));
      saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
      renderByItemTable();
      return;
    }
  }

  if (!hasScrolledToHighlight) {
    const row = document.querySelector(`#takeoff-items-table tbody tr[data-item-id="${item.id}"]`);
    if (row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      hasScrolledToHighlight = true;
    }
  }
}

async function loadBySheetRows() {
  const { rows } = await api('GET', `/api/projects/${projectId}/take-off-items/by-sheet`);
  bySheetRows = rows;
  populateDisciplineFilter(rows);
}

function populateDisciplineFilter(rows) {
  const select = document.getElementById('takeoff-discipline-filter');
  const current = select.value;
  const disciplines = [...new Set(rows.map((r) => r.discipline).filter(Boolean))].sort();
  select.innerHTML = '<option value="">All</option>' + disciplines.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  select.value = disciplines.includes(current) ? current : '';
}

// bySheetRows is flat (one row per sheet+item); grouped here into one entry
// per sheet, each holding just the items on it that match the search term -
// mirrors the By Take-off view's per-item expand/collapse, but grouped the
// other way around.
function groupRowsBySheet(rows) {
  const bySheet = new Map();
  for (const r of rows) {
    if (!matchesSearch(r.item_name, searchTerm)) continue;
    if (disciplineFilter && r.discipline !== disciplineFilter) continue;
    if (!bySheet.has(r.sheet_id)) bySheet.set(r.sheet_id, { sheet_id: r.sheet_id, sheet_number: r.sheet_number, items: [] });
    bySheet.get(r.sheet_id).items.push(r);
  }
  return [...bySheet.values()].sort((a, b) => naturalSheetCompare(a.sheet_number, b.sheet_number));
}

function renderBySheetTable() {
  const groups = groupRowsBySheet(bySheetRows || []);
  const tbody = document.querySelector('#takeoff-by-sheet-table tbody');
  tbody.innerHTML = '';
  document.getElementById('takeoff-by-sheet-empty-msg').style.display = groups.length ? 'none' : '';
  document.getElementById('takeoff-by-sheet-empty-msg').textContent = searchTerm
    ? 'No take-offs match your search.'
    : 'No take-offs placed yet.';

  for (const group of groups) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><button type="button" class="icon-btn takeoff-expand-btn" title="Show take-offs">&#9656;</button></td>
      <td><a href="/sheet.html?projectId=${projectId}&sheetId=${group.sheet_id}">${escapeHtml(group.sheet_number)}</a></td>
      <td>${group.items.length}</td>`;
    tbody.appendChild(tr);

    const breakdownRow = document.createElement('tr');
    breakdownRow.className = 'takeoff-breakdown-row';
    const itemRows = group.items
      .map((i) => {
        const parts = outputAndRawParts(
          { type: i.item_type, formula: i.item_formula, properties: i.item_properties, output_label: i.item_output_label },
          i.quantity
        );
        const perimeter = i.item_type === 'area' && i.perimeter ? `${i.perimeter.toFixed(1)} ft` : '—';
        return `
        <tr>
          <td><span class="takeoff-color-dot" style="background:${i.item_color};"></span>${escapeHtml(i.item_name)}</td>
          <td>${parts.output}</td>
          <td>${parts.raw}</td>
          <td>${perimeter}</td>
        </tr>`;
      })
      .join('');
    breakdownRow.innerHTML = `<td colspan="3"><table class="takeoff-breakdown-table"><thead><tr><th>Take-off</th><th>Total</th><th>Take-off Qty</th><th>Perimeter</th></tr></thead><tbody>${itemRows}</tbody></table></td>`;
    tbody.appendChild(breakdownRow);

    const expandBtn = tr.querySelector('.takeoff-expand-btn');
    // A live search is already a "show me the match" gesture - expand
    // straight away instead of making the user click again to see it.
    const startOpen = !!searchTerm;
    breakdownRow.style.display = startOpen ? '' : 'none';
    expandBtn.textContent = startOpen ? '▾' : '▸';
    expandBtn.addEventListener('click', () => {
      const isOpen = breakdownRow.style.display !== 'none';
      breakdownRow.style.display = isOpen ? 'none' : '';
      expandBtn.textContent = isOpen ? '▸' : '▾';
      updateExpandAllButtonLabel();
    });
  }
  updateExpandAllButtonLabel();
}

// Reuses each row's own expand button rather than a separate code path -
// "expand all" is just clicking every currently-collapsed one (or every
// expanded one, to collapse), so lazy per-item fetches still go through the
// same toggleBreakdown logic.
function currentViewContainer() {
  return document.getElementById(currentView === 'by-sheet' ? 'takeoff-by-sheet-view' : 'takeoff-by-item-view');
}

// By Take-off view: the button expands/collapses the folders (not each
// item's drawings). Folder ids plus the 'none' bucket are the toggle keys.
function itemFolderKeys() {
  const keys = (allFolders || []).map((f) => String(f.id));
  if (keys.length) keys.push('none');
  return keys;
}

function updateExpandAllButtonLabel() {
  const btn = document.getElementById('takeoff-expand-all-btn');
  if (currentView === 'by-item' || currentView === 'by-alternate') {
    const keys = itemFolderKeys();
    btn.textContent = keys.some((k) => collapsedItemFolders.has(k)) ? 'Expand all' : 'Collapse all';
    btn.disabled = keys.length === 0;
    return;
  }
  const btns = [...currentViewContainer().querySelectorAll('.takeoff-expand-btn')];
  const anyCollapsed = btns.some((b) => b.textContent.trim() === '▸');
  btn.textContent = anyCollapsed ? 'Expand all' : 'Collapse all';
  btn.disabled = btns.length === 0;
}

function toggleExpandAll() {
  if (currentView === 'by-item' || currentView === 'by-alternate') {
    const keys = itemFolderKeys();
    if (keys.some((k) => collapsedItemFolders.has(k))) collapsedItemFolders.clear();
    else keys.forEach((k) => collapsedItemFolders.add(k));
    saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
    if (currentView === 'by-alternate') alternatesView.render();
    else renderByItemTable();
    return;
  }
  const btns = [...currentViewContainer().querySelectorAll('.takeoff-expand-btn')];
  const anyCollapsed = btns.some((b) => b.textContent.trim() === '▸');
  for (const b of btns) {
    const isCollapsed = b.textContent.trim() === '▸';
    if (anyCollapsed ? isCollapsed : !isCollapsed) b.click();
  }
  updateExpandAllButtonLabel();
}

async function refreshCurrentView() {
  await loadItems();
  if (currentView === 'by-sheet') {
    bySheetRows = null;
    await loadBySheetRows();
    renderBySheetTable();
  }
}

function setupViewAndSearch() {
  compareView = createCompareView({
    projectId,
    matchesSearch,
    getSearchTerm: () => searchTerm,
    getFolders: () => allFolders || [],
  });
  alternatesView = createAlternatesView({
    projectId,
    api,
    escapeHtml,
    getItems: () => allItems,
    getFolders: () => allFolders || [],
    folderChildrenMap,
    isCollapsed: (key) => collapsedItemFolders.has(String(key)),
    toggleCollapsed: (key) => {
      key = String(key);
      if (collapsedItemFolders.has(key)) collapsedItemFolders.delete(key);
      else collapsedItemFolders.add(key);
      saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
    },
    matchesSearch,
    getSearchTerm: () => searchTerm,
    outputAndRawParts,
    outputAndRawNumeric,
    formatType,
    csvEscape,
    promptModal,
    confirmModal,
    showToast,
  });
  document.querySelectorAll('#takeoff-view-mode button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      currentView = btn.dataset.view;
      document.querySelectorAll('#takeoff-view-mode button').forEach((b) => b.classList.toggle('active', b === btn));
      document.getElementById('takeoff-by-item-view').style.display = currentView === 'by-item' ? '' : 'none';
      document.getElementById('takeoff-by-sheet-view').style.display = currentView === 'by-sheet' ? '' : 'none';
      document.getElementById('takeoff-by-alternate-view').style.display = currentView === 'by-alternate' ? '' : 'none';
      document.getElementById('takeoff-compare-view').style.display = currentView === 'compare' ? '' : 'none';
      document.getElementById('takeoff-templates-view').style.display = currentView === 'templates' ? '' : 'none';
      document.getElementById('takeoff-assembly-templates-view').style.display = currentView === 'assemblies' ? '' : 'none';
      document.getElementById('takeoff-schedules-view').style.display = currentView === 'schedules' ? '' : 'none';
      // Discipline is a property of sheets, not take-off items, so the
      // filter only makes sense (and only shows) in the By Sheet view.
      document.getElementById('takeoff-discipline-filter-wrap').style.display = currentView === 'by-sheet' ? '' : 'none';
      // Search and expand-all operate on the item/sheet tables, not the
      // template or assembly lists (neither has a per-row expand section or
      // enough rows to usually need searching).
      const isListView = currentView === 'templates' || currentView === 'assemblies' || currentView === 'schedules';
      document.getElementById('takeoff-search').style.display = isListView ? 'none' : '';
      document.getElementById('takeoff-expand-all-btn').style.display = isListView || currentView === 'compare' ? 'none' : '';
      updateExpandAllButtonLabel();
      // CSV export is this project's item list, not the comparison.
      document.getElementById('takeoff-export-csv-btn').style.display = currentView === 'compare' || currentView === 'schedules' ? 'none' : '';
      document.getElementById('takeoff-new-template-btn').style.display = currentView === 'templates' ? '' : 'none';
      document.getElementById('takeoff-new-folder-btn').style.display = currentView === 'by-item' ? '' : 'none';
      document.getElementById('takeoff-new-template-folder-btn').style.display = currentView === 'templates' ? '' : 'none';
      document.getElementById('takeoff-new-assembly-template-btn').style.display = currentView === 'assemblies' ? '' : 'none';
      if (currentView === 'by-sheet') {
        if (!bySheetRows) await loadBySheetRows();
        renderBySheetTable();
      } else if (currentView === 'by-alternate') {
        await alternatesView.render();
      } else if (currentView === 'compare') {
        await compareView.open();
      } else if (currentView === 'templates') {
        if (!allTemplates) await loadTemplates();
        if (!allTemplateFolders) await loadTemplateFolders();
        renderTemplatesTable();
      } else if (currentView === 'assemblies') {
        if (!allAssemblyTemplates) await loadAssemblyTemplates();
        renderAssemblyTemplatesTable();
      } else if (currentView === 'schedules') {
        await renderSchedulesTable();
      } else {
        renderByItemTable();
      }
    });
  });

  document.getElementById('takeoff-search').addEventListener('input', (e) => {
    searchTerm = e.target.value.trim().toLowerCase();
    e.target.classList.toggle('filter-active', !!searchTerm);
    if (currentView === 'by-item') renderByItemTable();
    else if (currentView === 'compare') compareView.render();
    else if (currentView === 'by-alternate') alternatesView.render();
    else renderBySheetTable();
  });

  document.getElementById('takeoff-discipline-filter').addEventListener('change', (e) => {
    disciplineFilter = e.target.value;
    renderBySheetTable();
  });

  document.getElementById('takeoff-expand-all-btn').addEventListener('click', toggleExpandAll);
  document.getElementById('takeoff-export-csv-btn').addEventListener('click', exportTakeoffsCsv);
  document.getElementById('takeoff-new-template-btn').addEventListener('click', () => openTemplateModal());
  // Safe to use promptModal directly here (unlike the inline swap inside
  // setupAdvancedFields) - this button lives on the page itself, not nested
  // inside another already-open modal, so there's no parent form for
  // promptModal's own openModal() call to clobber.
  document.getElementById('takeoff-new-folder-btn').addEventListener('click', () => openNewFolderModal());
  document.getElementById('takeoff-new-template-folder-btn').addEventListener('click', async () => {
    const name = await promptModal({ title: 'New folder', placeholder: 'e.g. Steel', confirmLabel: 'Create' });
    if (!name) return;
    const folder = await createTemplateFolder(name.trim());
    if (folder) {
      showToast('Folder created.', 'success');
      renderTemplatesTable();
    }
  });
  document.getElementById('takeoff-new-assembly-template-btn').addEventListener('click', () => openAssemblyTemplateModal());
}

// Scanned schedules (see schedule.js). Fetched on every visit to the tab, as
// they're saved from the sheet view.
async function renderSchedulesTable() {
  const tbody = document.querySelector('#takeoff-schedules-table tbody');
  const empty = document.getElementById('takeoff-schedules-empty-msg');
  let schedules;
  try {
    schedules = await fetchSchedules(projectId);
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }
  empty.style.display = schedules.length ? 'none' : '';
  tbody.replaceChildren();

  for (const schedule of schedules) {
    const table = schedule.data;
    const rows = table.rows.filter((r) => !r.skip);
    const totals = table.headers
      .map((header, i) => (scheduleModel.isSummed(table, i) ? { header, ...scheduleModel.columnTotal(rows, i) } : null))
      .filter(Boolean)
      .map((t) => `${t.header}: ${scheduleModel.formatTotal(t)}${t.ignored ? ` (${t.ignored} left out)` : ''}${t.mixed ? ' (mixed units)' : ''}`);
    const area = schedule.areas.find((a) => a.sheet_number);
    const href = area && `/sheet.html?projectId=${projectId}&sheetId=${area.sheet_id}&scheduleId=${schedule.id}`;
    const sheetNumbers = [...new Set(schedule.areas.map((a) => a.sheet_number).filter(Boolean))].join(', ');

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${href ? `<a href="${href}">${escapeHtml(schedule.name)}</a>` : escapeHtml(schedule.name)}</td>
      <td>${escapeHtml(sheetNumbers || '—')}</td>
      <td>${rows.length}</td>
      <td class="muted">${totals.map(escapeHtml).join('<br>')}</td>
      <td>
        <button type="button" class="icon-btn" data-action="export" title="Export CSV">&#11015;</button>
        <button type="button" class="icon-btn" data-action="delete" title="Delete">&#128465;</button>
      </td>`;
    tr.querySelector('[data-action="export"]').addEventListener('click', () => downloadCsv(schedule.name, table.headers, rows));
    tr.querySelector('[data-action="delete"]').addEventListener('click', async () => {
      if (!(await confirmModal({ title: `Delete "${schedule.name}"?`, confirmLabel: 'Delete', danger: true }))) return;
      try {
        await api('DELETE', `/api/projects/${projectId}/schedules/${schedule.id}`);
      } catch (err) {
        showToast(err.message, 'error');
      }
      renderSchedulesTable();
    });
    tbody.appendChild(tr);
  }
}

// Name + Location. Location only appears once folders exist (nothing to
// nest into before that), defaults to defaultParentId (set by a folder
// header's "+" New subfolder button), and lists folders by slash path.
function openNewFolderModal(defaultParentId = null) {
  const paths = orderedFolderPaths(allFolders || []);
  openModal(`
    <h2>New folder</h2>
    <div class="field">
      <label>Name</label>
      <input id="new-folder-name" autocomplete="off" placeholder="e.g. Architectural">
    </div>
    ${
      paths.length
        ? `<div class="field">
            <label>Location</label>
            <select id="new-folder-parent">
              <option value="">Top level</option>
              ${paths.map(({ folder, path }) => `<option value="${folder.id}">${escapeHtml(path)}</option>`).join('')}
            </select>
          </div>`
        : ''
    }
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">Create</button>
    </div>
  `);
  const nameInput = document.getElementById('new-folder-name');
  const parentSelect = document.getElementById('new-folder-parent');
  if (parentSelect && defaultParentId) parentSelect.value = String(defaultParentId);
  nameInput.focus();

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  async function submit() {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    const parentId = parentSelect && parentSelect.value ? Number(parentSelect.value) : null;
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    const folder = await createFolder(name, parentId); // toasts its own error
    if (!folder) {
      saveBtn.disabled = false;
      return;
    }
    closeModal();
    // A collapsed ancestor would otherwise hide the folder just created.
    const folderMap = new Map((allFolders || []).map((f) => [f.id, f]));
    for (let id = parentId; id; id = folderMap.get(id)?.parent_folder_id) collapsedItemFolders.delete(String(id));
    saveCollapsedFolders(itemFolderCollapseKey, collapsedItemFolders);
    showToast('Folder created.', 'success');
    renderByItemTable();
  }
  document.getElementById('modal-save').addEventListener('click', submit);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

async function loadTemplates() {
  const { templates } = await api('GET', '/api/take-off-templates');
  allTemplates = templates;
}

async function loadTemplateFolders() {
  try {
    const { folders } = await api('GET', '/api/take-off-template-folders');
    allTemplateFolders = folders;
  } catch (err) {
    // Same rule as loadFolders() above - never throw, so a failure here
    // (e.g. a stale server pre-restart) can't take out the whole Templates
    // view switch over folder organization alone.
    allTemplateFolders = allTemplateFolders || [];
  }
}
async function createTemplateFolder(name) {
  try {
    const { folder } = await api('POST', '/api/take-off-template-folders', { name });
    await loadTemplateFolders();
    return folder;
  } catch (err) {
    showToast(`Failed to create folder: ${err.message}`, 'error');
    return null;
  }
}

function renderTemplatesTable() {
  const tbody = document.querySelector('#takeoff-templates-table tbody');
  tbody.innerHTML = '';
  const templates = allTemplates || [];
  document.getElementById('takeoff-templates-empty-msg').style.display = templates.length ? 'none' : '';

  const folderMap = new Map((allTemplateFolders || []).map((f) => [f.id, f]));
  const groups = new Map();
  for (const t of templates) {
    const key = t.folder_id && folderMap.has(t.folder_id) ? t.folder_id : 'none';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  // Same "show every folder, even empty" rule as the By Take-off view - a
  // folder you just created should be visible immediately, not only once
  // something's filed into it.
  const folderKeys = [...folderMap.keys()].sort((a, b) => folderMap.get(a).name.localeCompare(folderMap.get(b).name));
  const orderedKeys = groups.has('none') || folderKeys.length === 0 ? [...folderKeys, 'none'] : folderKeys;
  const showHeaders = folderKeys.length > 0;

  for (const key of orderedKeys) {
    const isCollapsed = collapsedTemplateFolders.has(String(key));
    if (showHeaders) {
      const folder = key === 'none' ? null : folderMap.get(key);
      const name = folder ? folder.name : 'No Folder';
      const headerRow = document.createElement('tr');
      headerRow.className = 'takeoff-folder-header-row';
      headerRow.innerHTML = `<td colspan="6"><div class="takeoff-folder-header-row-inner">
        <span class="takeoff-folder-toggle" data-key="${key}">${isCollapsed ? '▸' : '▾'} ${escapeHtml(name)}</span>
        ${folder ? `<button type="button" class="icon-btn takeoff-folder-delete-btn" data-id="${folder.id}" data-name="${escapeHtml(folder.name)}" title="Delete folder">&#128465;</button>` : ''}
      </div></td>`;
      tbody.appendChild(headerRow);
    }
    if (isCollapsed) continue;

    for (const t of groups.get(key) || []) {
      const folderOptions =
        '<option value="">No folder</option>' +
        (allTemplateFolders || [])
          .map((f) => `<option value="${f.id}" ${t.folder_id === f.id ? 'selected' : ''}>${escapeHtml(f.name)}</option>`)
          .join('');
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="takeoff-color-dot" style="${templateSwatchStyle(t)}"></span></td>
        <td>${escapeHtml(t.name)}</td>
        <td>${escapeHtml(formatType(t))}</td>
        <td><select class="takeoff-template-folder-select" data-id="${t.id}">${folderOptions}</select></td>
        <td class="muted">${t.formula ? escapeHtml(t.formula) : '—'}</td>
        <td>
          <button type="button" class="icon-btn" data-action="edit" data-id="${t.id}" title="Edit">&#9998;</button>
          <button type="button" class="icon-btn" data-action="delete" data-id="${t.id}" title="Delete">&#128465;</button>
        </td>`;
      tbody.appendChild(tr);
    }
  }
  tbody.querySelectorAll('[data-action="edit"]').forEach((btn) => {
    btn.addEventListener('click', () => openTemplateModal(templates.find((t) => t.id === Number(btn.dataset.id))));
  });
  tbody.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', () => deleteTemplate(templates.find((t) => t.id === Number(btn.dataset.id))));
  });
  tbody.querySelectorAll('.takeoff-template-folder-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        await api('PATCH', `/api/take-off-templates/${sel.dataset.id}`, { folder_id: sel.value ? Number(sel.value) : null });
        await loadTemplates();
        renderTemplatesTable();
      } catch (err) {
        showToast(`Failed to move: ${err.message}`, 'error');
        sel.disabled = false;
      }
    });
  });
  tbody.querySelectorAll('.takeoff-folder-toggle').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.dataset.key;
      if (collapsedTemplateFolders.has(key)) collapsedTemplateFolders.delete(key);
      else collapsedTemplateFolders.add(key);
      saveCollapsedFolders(templateFolderCollapseKey, collapsedTemplateFolders);
      renderTemplatesTable();
    });
  });
  tbody.querySelectorAll('.takeoff-folder-delete-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteTemplateFolder({ id: Number(btn.dataset.id), name: btn.dataset.name });
    });
  });
}

async function performTemplateFolderDelete(folderId, cascade) {
  try {
    await api('DELETE', `/api/take-off-template-folders/${folderId}${cascade ? '?cascade=true' : ''}`);
    showToast(cascade ? 'Folder and its templates deleted.' : 'Folder deleted.', 'success');
    await loadTemplateFolders();
    await loadTemplates();
    renderTemplatesTable();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

async function deleteTemplateFolder(folder) {
  const count = (allTemplates || []).filter((t) => t.folder_id === folder.id).length;
  if (count === 0) {
    const ok = await confirmModal({ title: `Delete "${folder.name}"?`, message: 'This folder is empty.', confirmLabel: 'Delete', danger: true });
    if (ok) await performTemplateFolderDelete(folder.id, false);
    return;
  }
  openDeleteFolderModal({
    title: `Delete "${folder.name}"?`,
    message: `This folder has ${count} template${count === 1 ? '' : 's'} in it. What would you like to do?`,
    keepLabel: 'Delete folder, keep templates',
    cascadeLabel: 'Delete folder and templates',
    onKeep: () => performTemplateFolderDelete(folder.id, false),
    onCascade: () => performTemplateFolderDelete(folder.id, true),
  });
}

// template is undefined for "+ New Template". Reuses the exact field set
// the item creation/edit modals use (name/color/shape/Advanced), just POSTs
// or PATCHes /take-off-templates instead of /take-off-items - a template
// has no placement/instance concept of its own.
function openTemplateModal(template) {
  const isEdit = !!template;
  const isCount = template ? template.type === 'count' : false;
  let selectedType = template ? template.type : 'linear';
  let selectedShape = template ? template.shape : 'square';

  openModal(`
    <h2>${isEdit ? 'Edit template' : 'New template'}</h2>
    <div class="field">
      <label>Name</label>
      <input id="template-name" autocomplete="off" placeholder="e.g. 8in CMU Wall">
    </div>
    <div class="field">
      <label>Type</label>
      <select id="template-type" ${isEdit ? 'disabled' : ''}>
        <option value="linear">linear</option>
        <option value="perimeter">perimeter</option>
        <option value="area">area</option>
        <option value="count">count</option>
      </select>
    </div>
    <div class="field" id="template-shape-field" style="display:${selectedType === 'count' ? '' : 'none'};">
      <label>Shape</label>
      <select id="template-shape">
        <option value="square">square</option>
        <option value="circle">circle</option>
        <option value="triangle">triangle</option>
        <option value="diamond">diamond</option>
      </select>
    </div>
    <div class="field" id="template-color-field">
      <label>Color</label>
      <input type="color" id="template-color" value="${template ? template.color : nextTemplateColor()}">
      <label style="display:flex;align-items:center;justify-content:flex-start;gap:8px;margin-top:8px;font-weight:normal;text-align:left;cursor:pointer;">
        <input type="checkbox" id="template-random-color" style="width:auto;flex:none;margin:0;" ${template && template.random_color ? 'checked' : ''}>
        Pick a random color each time this template is used
      </label>
    </div>
    <div id="template-advanced-root"></div>
    <div id="template-color-rule-root"></div>
    <p class="error" id="template-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">${isEdit ? 'Save' : 'Create'}</button>
    </div>
  `);
  document.getElementById('template-name').value = template ? template.name : '';
  document.getElementById('template-name').focus();
  document.getElementById('template-type').value = selectedType;
  document.getElementById('template-shape').value = selectedShape;
  document.getElementById('template-type').addEventListener('change', (e) => {
    selectedType = e.target.value;
    document.getElementById('template-shape-field').style.display = selectedType === 'count' ? '' : 'none';
  });

  const advanced = setupAdvancedFields(document.getElementById('template-advanced-root'), {
    properties: template ? parseTakeoffProperties(template.properties) : [],
    formula: template ? template.formula || '' : '',
    outputLabel: template ? template.output_label || '' : '',
    folders: allTemplateFolders || [],
    folderId: template ? template.folder_id : null,
    onCreateFolder: createTemplateFolder,
  });
  const colorRule = setupColorRuleEditor(document.getElementById('template-color-rule-root'), {
    rule: template ? template.color_rule : null,
    advanced,
    advancedRoot: document.getElementById('template-advanced-root'),
    manualColorField: document.getElementById('template-color-field'),
  });

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-save').addEventListener('click', async () => {
    const name = document.getElementById('template-name').value.trim();
    const errEl = document.getElementById('template-error');
    if (!name) {
      errEl.textContent = 'Name is required.';
      errEl.style.display = 'block';
      return;
    }
    if (!(await advanced.commitPendingFolder())) return;
    const advancedResult = advanced.validate();
    if (!advancedResult.ok) return;
    if (!colorRule.validate().ok) return;
    const { properties, formula, outputLabel, folderId } = advanced.getValue();
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    const body = {
      name,
      type: selectedType,
      color: colorRule.currentColor() || document.getElementById('template-color').value,
      color_rule: colorRule.getValue(),
      random_color: document.getElementById('template-random-color').checked,
      shape: selectedType === 'count' ? document.getElementById('template-shape').value : null,
      properties,
      formula: formula || null,
      output_label: outputLabel || null,
      folder_id: folderId,
    };
    try {
      if (isEdit) {
        await api('PATCH', `/api/take-off-templates/${template.id}`, body);
      } else {
        await api('POST', '/api/take-off-templates', body);
      }
      closeModal();
      showToast(`Template ${isEdit ? 'updated' : 'created'}.`, 'success');
      allTemplates = null;
      await loadTemplates();
      renderTemplatesTable();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

async function deleteTemplate(template) {
  const ok = await confirmModal({
    title: 'Delete this template?',
    message: `"${template.name}" will be removed from the shared template library. Existing take-off items created from it are unaffected.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/take-off-templates/${template.id}`);
    showToast('Template deleted.', 'success');
    allTemplates = null;
    await loadTemplates();
    renderTemplatesTable();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

// ---------- Assembly templates (box take-off blueprints - see sheet.js's
// openAssemblyPickerModal, which is the only other place these were
// reachable from before this tab existed) ----------
const ASSEMBLY_SLOT_FIELDS = [
  { key: 'area', default: 'Area' },
  { key: 'top', default: 'Head' },
  { key: 'bottom', default: 'Sill' },
  { key: 'left', default: 'Left Jamb' },
  { key: 'right', default: 'Right Jamb' },
];

async function loadAssemblyTemplates() {
  const { templates } = await api('GET', '/api/take-off-assembly-templates');
  allAssemblyTemplates = templates;
}

function renderAssemblyTemplatesTable() {
  const tbody = document.querySelector('#takeoff-assembly-templates-table tbody');
  tbody.innerHTML = '';
  const templates = allAssemblyTemplates || [];
  document.getElementById('takeoff-assembly-templates-empty-msg').style.display = templates.length ? 'none' : '';

  for (const t of templates) {
    const slots = ASSEMBLY_SLOT_FIELDS.map((f) => t[`${f.key}_label`]).join(' / ');
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(t.name)}</td>
      <td class="muted">${escapeHtml(slots)}</td>
      <td>
        <button type="button" class="icon-btn" data-action="edit" data-id="${t.id}" title="Edit">&#9998;</button>
        <button type="button" class="icon-btn" data-action="delete" data-id="${t.id}" title="Delete">&#128465;</button>
      </td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll('[data-action="edit"]').forEach((btn) => {
    btn.addEventListener('click', () => openAssemblyTemplateModal(templates.find((t) => t.id === Number(btn.dataset.id))));
  });
  tbody.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', () => deleteAssemblyTemplate(templates.find((t) => t.id === Number(btn.dataset.id))));
  });
}

function openAssemblyTemplateModal(template) {
  const isEdit = !!template;
  openModal(`
    <h2>${isEdit ? 'Edit assembly template' : 'New assembly template'}</h2>
    <div class="field">
      <label>Name</label>
      <input id="assembly-template-name" autocomplete="off" placeholder="e.g. Window">
    </div>
    ${ASSEMBLY_SLOT_FIELDS.map(
      (f) => `
    <div class="field">
      <label>${f.key === 'area' ? 'Area' : f.key[0].toUpperCase() + f.key.slice(1)} slot label</label>
      <input id="assembly-template-${f.key}-label" autocomplete="off">
    </div>`
    ).join('')}
    <p class="error" id="assembly-template-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">${isEdit ? 'Save' : 'Create'}</button>
    </div>
  `);
  document.getElementById('assembly-template-name').value = template ? template.name : '';
  document.getElementById('assembly-template-name').focus();
  for (const f of ASSEMBLY_SLOT_FIELDS) {
    document.getElementById(`assembly-template-${f.key}-label`).value = template ? template[`${f.key}_label`] : f.default;
  }

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-save').addEventListener('click', async () => {
    const name = document.getElementById('assembly-template-name').value.trim();
    const errEl = document.getElementById('assembly-template-error');
    if (!name) {
      errEl.textContent = 'Name is required.';
      errEl.style.display = 'block';
      return;
    }
    const body = { name };
    for (const f of ASSEMBLY_SLOT_FIELDS) {
      body[`${f.key}_label`] = document.getElementById(`assembly-template-${f.key}-label`).value.trim() || f.default;
    }
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      if (isEdit) {
        await api('PATCH', `/api/take-off-assembly-templates/${template.id}`, body);
      } else {
        await api('POST', '/api/take-off-assembly-templates', body);
      }
      closeModal();
      showToast(`Assembly template ${isEdit ? 'updated' : 'created'}.`, 'success');
      allAssemblyTemplates = null;
      await loadAssemblyTemplates();
      renderAssemblyTemplatesTable();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

async function deleteAssemblyTemplate(template) {
  const ok = await confirmModal({
    title: 'Delete this assembly template?',
    message: `"${template.name}" will be removed from the shared template library. Existing assemblies created from it are unaffected.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/take-off-assembly-templates/${template.id}`);
    showToast('Assembly template deleted.', 'success');
    allAssemblyTemplates = null;
    await loadAssemblyTemplates();
    renderAssemblyTemplatesTable();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

function openEditModal(item) {
  openModal(`
    <h2>Edit take-off item</h2>
    <div class="field">
      <label>Name</label>
      <input id="edit-takeoff-name" autocomplete="off">
      <div class="takeoff-name-preview muted" id="edit-takeoff-name-preview" style="display:none;"></div>
    </div>
    <div class="field">
      <label>Color</label>
      <input type="color" id="edit-takeoff-color">
    </div>
    <div id="edit-takeoff-advanced-root"></div>
    <p class="error" id="edit-takeoff-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">Save</button>
    </div>
  `);
  document.getElementById('edit-takeoff-name').value = item.name;
  document.getElementById('edit-takeoff-color').value = item.color;
  const editAdvancedRoot = document.getElementById('edit-takeoff-advanced-root');
  const advanced = setupAdvancedFields(editAdvancedRoot, {
    properties: parseTakeoffProperties(item.properties),
    formula: item.formula || '',
    outputLabel: item.output_label || '',
    folders: allFolders || [],
    folderId: item.folder_id,
    onCreateFolder: createFolder,
    nestedFolders: true,
  });
  wireNamePreview(document.getElementById('edit-takeoff-name'), document.getElementById('edit-takeoff-name-preview'), editAdvancedRoot, advanced);
  const ruleColor = bindRuleColor({
    colorInput: document.getElementById('edit-takeoff-color'),
    rule: item.color_rule,
    advanced,
    advancedRoot: editAdvancedRoot,
  });
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-save').addEventListener('click', async () => {
    if (!(await advanced.commitPendingFolder())) return;
    const advancedResult = advanced.validate();
    if (!advancedResult.ok) return;
    const { properties, formula, outputLabel, folderId } = advanced.getValue();
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      await api('PATCH', `/api/projects/${projectId}/take-off-items/${item.id}`, {
        name: resolveTakeoffName(document.getElementById('edit-takeoff-name').value.trim(), properties),
        color: document.getElementById('edit-takeoff-color').value,
        color_rule: ruleColor.getRule(),
        properties,
        formula: formula || null,
        output_label: outputLabel || null,
        folder_id: folderId,
      });
      // Only a real folder change counts as "assigning" - renaming an item
      // that's already in some folder shouldn't retarget where new ones go.
      if (folderId !== item.folder_id) setDefaultTakeoffFolderId(projectId, folderId);
      closeModal();
      showToast('Take-off item updated.', 'success');
      await refreshCurrentView();
    } catch (err) {
      const errEl = document.getElementById('edit-takeoff-error');
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

async function deleteItem(item) {
  const ok = await confirmModal({
    title: 'Delete this take-off item?',
    message: `"${item.name}" and all ${item.instance_count} placed segment(s) across every sheet will be permanently removed.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${projectId}/take-off-items/${item.id}`);
    showToast('Take-off item deleted.', 'success');
    await refreshCurrentView();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

(async function init() {
  const me = await requireSession();
  if (!me) return;
  if (me.role !== 'admin' && !me.can_takeoff) {
    window.location.href = '/dashboard.html';
    return;
  }
  await renderShell({
    topbarEl: document.getElementById('topbar'),
    sidebarEl: document.getElementById('sidebar'),
    projectId,
    combinedProjectIds: params.get('combinedProjectIds') || undefined,
    active: 'takeoffs',
    me,
  });
  setupViewAndSearch();
  await loadFolders();
  await loadItems();
})();
