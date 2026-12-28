// Take-offs page side of alternates: a "By Alternate" matrix (every item's
// quantity in Base and in each alternate), plus a per-item split that
// takeoffs.js shows inside an item's expanded breakdown. The numbers come from
// GET .../take-off-alternates/summary; output formulas are applied here to each
// part, same as every other total on the page (every real formula is linear in
// the raw quantity).

export function createAlternatesView(ctx) {
  const { projectId, api, escapeHtml } = ctx;
  let alternates = [];
  let zoneCounts = new Map(); // alternate_id -> shapes in the project
  let rows = []; // {sheet_id, item_id, alternate_id|null, quantity, perimeter}
  let canEdit = true;
  let loaded = false;

  async function ensureLoaded() {
    if (!loaded) await load();
  }

  async function load() {
    const [list, summary] = await Promise.all([
      api('GET', `/api/projects/${projectId}/take-off-alternates`),
      api('GET', `/api/projects/${projectId}/take-off-alternates/summary`),
    ]);
    alternates = list.alternates;
    zoneCounts = new Map();
    for (const z of list.zones) zoneCounts.set(z.alternate_id, (zoneCounts.get(z.alternate_id) || 0) + 1);
    rows = summary.rows;
    loaded = true;
  }

  function setCanEdit(value) {
    canEdit = value;
  }

  // item_id -> Map('base' | alt id -> {quantity, perimeter})
  function partsByItem() {
    const byItem = new Map();
    for (const r of rows) {
      if (!byItem.has(r.item_id)) byItem.set(r.item_id, new Map());
      const parts = byItem.get(r.item_id);
      const key = r.alternate_id === null ? 'base' : r.alternate_id;
      const cur = parts.get(key) || { quantity: 0, perimeter: 0 };
      cur.quantity += r.quantity;
      cur.perimeter += r.perimeter;
      parts.set(key, cur);
    }
    return byItem;
  }

  const hasAlternates = () => alternates.length > 0;

  // Table for one item's expanded breakdown: Base plus each alternate it touches.
  function itemBreakdownHtml(item) {
    if (!alternates.length) return '';
    const parts = partsByItem().get(item.id);
    if (!parts || ![...parts.keys()].some((k) => k !== 'base')) return '';
    const line = (label, dot, part) => {
      if (!part) return '';
      const out = ctx.outputAndRawParts(item, part.quantity);
      const perimeter = item.type === 'area' && part.perimeter ? `${part.perimeter.toFixed(1)} ft` : '—';
      return `<tr><td>${dot}${escapeHtml(label)}</td><td>${out.output}</td><td>${out.raw}</td><td>${perimeter}</td></tr>`;
    };
    const body =
      line('Base (outside every alternate)', '', parts.get('base')) +
      alternates
        .map((a) => line(a.name, `<span class="alt-dot" style="background:${a.color};margin-right:6px;"></span>`, parts.get(a.id)))
        .join('');
    return `<table class="takeoff-breakdown-table" style="margin-top:10px;"><thead><tr><th>Alternate</th><th>Total</th><th>Take-off Qty</th><th>Perimeter</th></tr></thead><tbody>${body}</tbody></table>`;
  }

  function visibleItems() {
    const byItem = partsByItem();
    return ctx
      .getItems()
      .filter((i) => byItem.has(i.id) && ctx.matchesSearch(i.name, ctx.getSearchTerm()))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async function render() {
    const root = document.getElementById('takeoff-by-alternate-view');
    root.innerHTML = '<p class="muted">Loading...</p>';
    try {
      await load();
    } catch (err) {
      root.innerHTML = `<p class="error">Failed to load: ${escapeHtml(err.message)}</p>`;
      return;
    }
    if (!alternates.length) {
      root.innerHTML = `<p class="muted">No alternates yet. Open a drawing, expand <b>Take-offs</b> in the side pane, and use <b>Alternates &rarr; + New</b> to create one.
        Then draw a box or shape around the area it covers - everything you take off inside it is totalled here separately, without making new take-off items.</p>`;
      return;
    }

    const chips = alternates
      .map((a) => {
        const n = zoneCounts.get(a.id) || 0;
        return `<span class="alt-chip" data-alt="${a.id}">
          <span class="alt-dot" style="background:${a.color};"></span>
          <b>${escapeHtml(a.name)}</b>
          <span class="muted">${n} shape${n === 1 ? '' : 's'}</span>
          ${
            canEdit
              ? `<button type="button" class="icon-btn" data-act="rename" title="Rename">&#9998;</button>
                 <button type="button" class="icon-btn" data-act="delete" title="Delete">&#128465;</button>`
              : ''
          }
        </span>`;
      })
      .join('');

    const byItem = partsByItem();
    const items = visibleItems();
    const colCount = alternates.length + 4;
    const head = `<tr><th>Take-off</th><th>Type</th><th>Base</th>${alternates
      .map((a) => `<th><span class="alt-dot" style="background:${a.color};margin-right:6px;"></span>${escapeHtml(a.name)}</th>`)
      .join('')}<th>Project Total</th></tr>`;
    const itemRow = (item, depth) => {
      const parts = byItem.get(item.id);
      const cell = (key) => {
        const p = parts.get(key);
        return p && p.quantity > 1e-9 ? ctx.outputAndRawParts(item, p.quantity).output : '—';
      };
      return `<tr>
          <td${depth ? ` style="padding-left:${8 + depth * 18}px;"` : ''}><span class="takeoff-color-dot" style="background:${item.color};"></span> ${escapeHtml(item.name)}</td>
          <td>${escapeHtml(ctx.formatType(item))}</td>
          <td>${cell('base')}</td>
          ${alternates.map((a) => `<td>${cell(a.id)}</td>`).join('')}
          <td>${ctx.outputAndRawParts(item, item.total_quantity).output}</td>
        </tr>`;
    };

    // Same folder tree as the By Take-off view (and the same collapsed state).
    const folders = ctx.getFolders();
    const folderMap = new Map(folders.map((f) => [f.id, f]));
    const children = ctx.folderChildrenMap(folders);
    const groups = new Map(); // folder id, or 'none' -> items
    for (const item of items) {
      const key = item.folder_id && folderMap.has(item.folder_id) ? item.folder_id : 'none';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const subtreeCache = new Map();
    function subtreeCount(folderId) {
      if (subtreeCache.has(folderId)) return subtreeCache.get(folderId);
      subtreeCache.set(folderId, 0); // cycle guard
      let n = (groups.get(folderId) || []).length;
      for (const child of children.get(folderId) || []) n += subtreeCount(child.id);
      subtreeCache.set(folderId, n);
      return n;
    }
    const headerRow = (key, name, depth, collapsed) =>
      `<tr class="takeoff-folder-header-row"><td colspan="${colCount}"><div class="takeoff-folder-header-row-inner" style="padding-left:${depth * 18}px;">
        <span class="takeoff-folder-toggle" data-key="${key}">${collapsed ? '▸' : '▾'} ${escapeHtml(name)}</span>
      </div></td></tr>`;
    const searching = !!ctx.getSearchTerm();
    let body = '';
    const visited = new Set();
    function renderFolder(folder, depth) {
      if (visited.has(folder.id) || subtreeCount(folder.id) === 0) return;
      visited.add(folder.id);
      const collapsed = !searching && ctx.isCollapsed(folder.id);
      body += headerRow(folder.id, folder.name, depth, collapsed);
      if (collapsed) return;
      for (const item of groups.get(folder.id) || []) body += itemRow(item, depth);
      for (const child of children.get(folder.id) || []) renderFolder(child, depth + 1);
    }
    if (!folders.length) {
      for (const item of items) body += itemRow(item, 0);
    } else {
      for (const folder of children.get(null) || []) renderFolder(folder, 0);
      if (groups.has('none')) {
        const collapsed = !searching && ctx.isCollapsed('none');
        body += headerRow('none', 'No Folder', 0, collapsed);
        if (!collapsed) for (const item of groups.get('none')) body += itemRow(item, 0);
      }
    }

    root.innerHTML = `
      <div class="alt-chips">${chips}</div>
      <table class="takeoff-breakdown-table alt-matrix">
        <thead>${head}</thead>
        <tbody>${body || `<tr><td colspan="${alternates.length + 4}" class="muted">${ctx.getSearchTerm() ? 'No take-offs match your search.' : 'No take-offs placed yet.'}</td></tr>`}</tbody>
      </table>
      <p class="muted" style="margin-top:8px;">Base is everything outside every alternate. A take-off crossing a shape's edge is split at the edge. ${
        alternates.length > 1 ? 'If alternates overlap, work inside both counts in each, so columns can add up to more than the project total.' : ''
      }</p>`;

    root.querySelectorAll('.takeoff-folder-toggle').forEach((el) => {
      el.addEventListener('click', () => {
        ctx.toggleCollapsed(el.dataset.key);
        render();
      });
    });

    root.querySelectorAll('.alt-chip .icon-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const alt = alternates.find((a) => a.id === Number(btn.closest('.alt-chip').dataset.alt));
        if (!alt) return;
        if (btn.dataset.act === 'rename') {
          const name = await ctx.promptModal({ title: 'Rename alternate', defaultValue: alt.name, confirmLabel: 'Save' });
          if (!name || !name.trim()) return;
          try {
            await api('PATCH', `/api/projects/${projectId}/take-off-alternates/${alt.id}`, { name: name.trim() });
          } catch (err) {
            ctx.showToast(`Couldn't rename: ${err.message}`, 'error');
          }
        } else {
          const ok = await ctx.confirmModal({
            title: `Delete "${alt.name}"?`,
            message: 'Its shapes on every drawing and any manual assignments are removed. The take-offs themselves are not touched.',
            confirmLabel: 'Delete alternate',
            danger: true,
          });
          if (!ok) return;
          try {
            await api('DELETE', `/api/projects/${projectId}/take-off-alternates/${alt.id}`);
          } catch (err) {
            ctx.showToast(`Couldn't delete: ${err.message}`, 'error');
          }
        }
        render();
      });
    });
  }

  // One row per item, a quantity column per alternate (numeric, for Excel).
  async function exportCsv() {
    try {
      await load();
    } catch (err) {
      ctx.showToast(`Failed to load: ${err.message}`, 'error');
      return;
    }
    const byItem = partsByItem();
    const items = visibleItems();
    const header = ['Name', 'Type', 'Unit', 'Base', ...alternates.map((a) => a.name), 'Project Total'];
    const csvRows = items.map((item) => {
      const parts = byItem.get(item.id);
      const num = (key) => {
        const p = parts.get(key);
        return p && p.quantity > 1e-9 ? ctx.outputAndRawNumeric(item, p.quantity).total : '';
      };
      const total = ctx.outputAndRawNumeric(item, item.total_quantity);
      return [item.name, ctx.formatType(item), total.totalUnit, num('base'), ...alternates.map((a) => num(a.id)), total.total];
    });
    const csv = [header, ...csvRows].map((row) => row.map(ctx.csvEscape).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'take-offs-by-alternate.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return { load, ensureLoaded, render, exportCsv, itemBreakdownHtml, hasAlternates, setCanEdit };
}
