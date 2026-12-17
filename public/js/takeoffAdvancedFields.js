// Shared "Advanced" properties + output-formula UI, embedded in three
// places: the sheet-view item creation modal, its edit modal, and the
// Templates tab's template modal (see sheet.js/takeoffs.js). Renders into a
// caller-provided placeholder <div> and returns { getValue, validate } for
// the caller to pull final state from on submit.
import { evaluateFormula, normalizeFormula, slugifyPropertyName, resolveProperties, RESERVED_VARIABLE_NAME, resolveTakeoffName } from '/js/takeoffFormula.js';

// Live "Preview: 2 x 2.5 Footing" hint below a Name field that contains
// "[Property]" placeholders - purely informational, doesn't touch the input
// itself. The actual resolution into a real name happens once, at submit
// time, in the caller (see resolveTakeoffName usage in sheet.js/takeoffs.js).
export function wireNamePreview(nameInput, previewEl, advancedContainerEl, advanced) {
  function update() {
    if (/\[[^\]]+\]/.test(nameInput.value)) {
      const { properties } = advanced.getValue();
      previewEl.textContent = `Preview: ${resolveTakeoffName(nameInput.value, properties)}`;
      previewEl.style.display = '';
    } else {
      previewEl.style.display = 'none';
    }
  }
  nameInput.addEventListener('input', update);
  advancedContainerEl.addEventListener('input', update);
  update();
}

// Take-off folders self-nest via parent_folder_id (template folders don't
// have that column, so they just come out flat/top-level here). A folder
// whose parent is missing from the list is treated as top level rather than
// dropped. Returns Map(parentId | null -> child folders sorted by name).
export function folderChildrenMap(folders) {
  const ids = new Set(folders.map((f) => f.id));
  const children = new Map();
  for (const f of folders) {
    const parentKey = f.parent_folder_id && ids.has(f.parent_folder_id) ? f.parent_folder_id : null;
    if (!children.has(parentKey)) children.set(parentKey, []);
    children.get(parentKey).push(f);
  }
  for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name));
  return children;
}

// Depth-first tree order, each with its slash path ("Base Bid/Architectural")
// - used for every folder dropdown so nesting reads at a glance. Tree order
// (not a plain sort on the path string) keeps a folder's subfolders directly
// under it, e.g. "Base Bid 2" can't land between "Base Bid" and its children.
export function orderedFolderPaths(folders) {
  const children = folderChildrenMap(folders);
  const out = [];
  const seen = new Set(); // guards against a parent cycle in bad data
  (function walk(parentKey, prefix, depth) {
    for (const folder of children.get(parentKey) || []) {
      if (seen.has(folder.id)) continue;
      seen.add(folder.id);
      const path = prefix ? `${prefix}/${folder.name}` : folder.name;
      out.push({ folder, path, depth });
      walk(folder.id, path, depth + 1);
    }
  })(null, '', 0);
  return out;
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

export function setupAdvancedFields(containerEl, initial = {}) {
  // What each value box shows: the formula if it has one, else the number.
  const initialProperties = (initial.properties || []).map((p) => ({ name: p.name || '', value: p.expr || (p.value ?? '') }));
  let expanded = initial.expanded !== undefined ? initial.expanded : initialProperties.length > 0 || !!initial.formula;
  // Folder UI is opt-in - only the sheet-view/takeoffs.html item modals pass
  // `folders` (project-scoped organization); the global Templates modal
  // doesn't, since a folder is project-specific and a template isn't.
  const hasFolders = Array.isArray(initial.folders);
  // Take-off item folders nest (the inline "+ New folder..." row then asks
  // where to put it); template folders are flat, so they leave this off.
  const nestedFolders = hasFolders && !!initial.nestedFolders;
  const NEW_FOLDER_VALUE = '__new__';

  containerEl.innerHTML = `
      ${
        hasFolders
          ? `<div class="field">
               <label>Folder</label>
               <select id="ta-folder"></select>
               <div class="row" id="ta-folder-new-row" style="display:none; margin-top:4px;">
                 <input type="text" id="ta-folder-new-name" placeholder="New folder name" autocomplete="off" style="flex:1;">
                 ${nestedFolders ? '<select id="ta-folder-new-parent" title="Location"></select>' : ''}
                 <button type="button" id="ta-folder-new-add">Add</button>
                 <button type="button" id="ta-folder-new-cancel">Cancel</button>
               </div>
             </div>`
          : ''
      }
    <button type="button" class="takeoff-advanced-toggle" id="ta-toggle">${expanded ? '▾' : '▸'} Advanced</button>
    <div class="takeoff-advanced-body" id="ta-body" style="display:${expanded ? '' : 'none'};">
      <div class="field ta-properties">
        <label>Properties</label>
        <div id="ta-property-rows"></div>
        <button type="button" class="takeoff-advanced-add-btn" id="ta-add-property">+ Add property</button>
      </div>
      <div class="ta-output">
      <div class="field">
        <label>Output formula</label>
        <input type="text" id="ta-formula" placeholder="e.g. takeoff * Wall_Height" autocomplete="off">
        <div class="takeoff-formula-hint" id="ta-hint"></div>
        <div class="takeoff-formula-chips" id="ta-chips"></div>
      </div>
      <div class="field">
        <label>Output label</label>
        <input type="text" id="ta-output-label" placeholder="e.g. SF, CY, EA" autocomplete="off">
      </div>
      </div>
      <p class="error" id="ta-error" style="display:none;"></p>
    </div>
  `;

  const toggleBtn = containerEl.querySelector('#ta-toggle');
  const body = containerEl.querySelector('#ta-body');
  const rowsEl = containerEl.querySelector('#ta-property-rows');
  const addBtn = containerEl.querySelector('#ta-add-property');
  const formulaInput = containerEl.querySelector('#ta-formula');
  const hintEl = containerEl.querySelector('#ta-hint');
  const chipsEl = containerEl.querySelector('#ta-chips');
  const outputLabelInput = containerEl.querySelector('#ta-output-label');
  const errorEl = containerEl.querySelector('#ta-error');

  formulaInput.value = initial.formula || '';
  outputLabelInput.value = initial.outputLabel || '';

  let commitPendingFolder = async () => true;
  let folders = hasFolders ? [...initial.folders] : [];
  const folderSelect = hasFolders ? containerEl.querySelector('#ta-folder') : null;
  function renderFolderOptions(selectedId) {
    if (!folderSelect) return;
    folderSelect.innerHTML =
      '<option value="">No folder</option>' +
      orderedFolderPaths(folders)
        .map(({ folder, path }) => `<option value="${folder.id}">${escapeHtml(path)}</option>`)
        .join('') +
      `<option value="${NEW_FOLDER_VALUE}">+ New folder...</option>`;
    folderSelect.value = selectedId ? String(selectedId) : '';
  }
  if (hasFolders) {
    renderFolderOptions(initial.folderId);
    folderSelect.dataset.prev = initial.folderId ? String(initial.folderId) : '';
    const newRow = containerEl.querySelector('#ta-folder-new-row');
    const newNameInput = containerEl.querySelector('#ta-folder-new-name');
    const newParentSelect = containerEl.querySelector('#ta-folder-new-parent');
    // An inline swap, not a nested promptModal() - promptModal opens its own
    // modal-backdrop, and openModal() always calls closeModal() first (see
    // shell.js), which would silently wipe out this entire item-creation
    // form (name, properties, everything typed so far) the instant a second
    // modal opened on top of it.
    folderSelect.addEventListener('change', () => {
      if (folderSelect.value !== NEW_FOLDER_VALUE) {
        folderSelect.dataset.prev = folderSelect.value;
        return;
      }
      folderSelect.style.display = 'none';
      newRow.style.display = 'flex';
      newNameInput.value = '';
      if (newParentSelect) {
        // Only worth asking once there's somewhere to nest it. Defaults to
        // whatever folder was picked before choosing "+ New folder...".
        newParentSelect.style.display = folders.length ? '' : 'none';
        newParentSelect.innerHTML =
          '<option value="">Top level</option>' +
          orderedFolderPaths(folders)
            .map(({ folder, path }) => `<option value="${folder.id}">In ${escapeHtml(path)}</option>`)
            .join('');
        newParentSelect.value = folderSelect.dataset.prev || '';
      }
      newNameInput.focus();
    });
    containerEl.querySelector('#ta-folder-new-cancel').addEventListener('click', () => {
      newRow.style.display = 'none';
      folderSelect.style.display = '';
      renderFolderOptions(folderSelect.dataset.prev);
    });
    // Also called by the host modal's Save, so a name typed into the inline
    // row is created even if the user never clicked the small Add button.
    commitPendingFolder = async function () {
      if (newRow.style.display === 'none') return true;
      const name = newNameInput.value.trim();
      if (!name) {
        // Nothing typed: just drop back to the previous selection.
        newRow.style.display = 'none';
        folderSelect.style.display = '';
        renderFolderOptions(folderSelect.dataset.prev);
        return true;
      }
      const addBtn2 = containerEl.querySelector('#ta-folder-new-add');
      addBtn2.disabled = true;
      try {
        const parentId = newParentSelect && newParentSelect.value ? Number(newParentSelect.value) : null;
        const created = initial.onCreateFolder ? await initial.onCreateFolder(name, parentId) : null;
        if (created) {
          folders.push(created);
          folderSelect.dataset.prev = String(created.id);
        }
        newRow.style.display = 'none';
        folderSelect.style.display = '';
        renderFolderOptions(created ? created.id : folderSelect.dataset.prev);
        return !!created;
      } finally {
        addBtn2.disabled = false;
      }
    };
    containerEl.querySelector('#ta-folder-new-add').addEventListener('click', () => commitPendingFolder());
    newNameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitPendingFolder();
      }
    });
  }

  function setExpanded(next) {
    expanded = next;
    body.style.display = expanded ? '' : 'none';
    toggleBtn.textContent = `${expanded ? '▾' : '▸'} Advanced`;
    const modal = containerEl.closest('.modal');
    if (modal) modal.classList.toggle('modal-advanced-open', expanded);
  }
  setExpanded(expanded);
  toggleBtn.addEventListener('click', () => setExpanded(!expanded));

  function currentVariableNames() {
    const names = [RESERVED_VARIABLE_NAME];
    for (const row of rowsEl.querySelectorAll('.takeoff-property-row')) {
      const nameVal = row.querySelector('.takeoff-property-name').value.trim();
      if (nameVal) names.push(slugifyPropertyName(nameVal));
    }
    return names;
  }

  function insertAtCursor(text) {
    const start = formulaInput.selectionStart ?? formulaInput.value.length;
    const end = formulaInput.selectionEnd ?? formulaInput.value.length;
    formulaInput.value = formulaInput.value.slice(0, start) + text + formulaInput.value.slice(end);
    const caret = start + text.length;
    formulaInput.focus();
    formulaInput.setSelectionRange(caret, caret);
    formulaInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function refreshChipsAndHint() {
    const names = currentVariableNames();
    hintEl.textContent = `Available: ${names.join(', ')}`;
    chipsEl.innerHTML = '';
    for (const name of names) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'takeoff-formula-chip';
      chip.textContent = name;
      chip.addEventListener('click', () => insertAtCursor(name));
      chipsEl.appendChild(chip);
    }
    refreshCalculated();
  }

  // The line under each property: what its formula comes to (or what's wrong
  // with it), and while it's being typed, the other values it can use.
  function refreshCalculated() {
    const rows = [...rowsEl.querySelectorAll('.takeoff-property-row')];
    const raw = rows.map(readRow);
    const results = resolveProperties(raw.map(toProperty));
    rows.forEach((row, i) => {
      const note = row.querySelector('.takeoff-property-result');
      const r = results[i];
      let text = '';
      let bad = false;
      if (raw[i].value.trim() !== '' && toProperty(raw[i]).expr) {
        if (r.error) {
          text = r.error;
          bad = true;
        } else if (r.dynamic) text = 'Calculated from the take-off quantity';
        else text = `= ${r.value.toLocaleString(undefined, { maximumFractionDigits: 4 })}`;
      }
      note.textContent = text;
      note.classList.toggle('error', bad);

      const picks = row.querySelector('.takeoff-property-picks');
      picks.innerHTML = '';
      if (!row.classList.contains('editing-value')) return;
      const own = slugifyPropertyName(raw[i].name);
      const names = [
        ...raw.filter((p, j) => j !== i && p.name && slugifyPropertyName(p.name) !== own).map((p) => slugifyPropertyName(p.name)),
        RESERVED_VARIABLE_NAME,
      ];
      const valueInput = row.querySelector('.takeoff-property-value');
      for (const name of names) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'takeoff-formula-chip';
        chip.textContent = name;
        // Keeps the value box focused (and its caret where it was).
        chip.addEventListener('mousedown', (e) => e.preventDefault());
        chip.addEventListener('click', () => {
          valueInput.setRangeText(name, valueInput.selectionStart, valueInput.selectionEnd, 'end');
          valueInput.focus();
          valueInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        picks.appendChild(chip);
      }
    });
  }

  function addPropertyRow(name = '', value = '') {
    const row = document.createElement('div');
    row.className = 'takeoff-property-row';
    row.innerHTML = `
      <input type="text" class="takeoff-property-name" placeholder="Property name (e.g. Wall Height)" autocomplete="off">
      <input type="text" class="takeoff-property-value" placeholder="Value or formula" autocomplete="off" spellcheck="false">
      <button type="button" class="icon-btn takeoff-property-remove" title="Remove property">&#128465;</button>
      <div class="takeoff-property-result muted"></div>
      <div class="takeoff-property-picks takeoff-formula-chips"></div>
    `;
    const nameInput = row.querySelector('.takeoff-property-name');
    const valueInput = row.querySelector('.takeoff-property-value');
    nameInput.value = name;
    valueInput.value = value;
    nameInput.addEventListener('input', refreshChipsAndHint);
    valueInput.addEventListener('input', refreshCalculated);
    valueInput.addEventListener('focus', () => {
      row.classList.add('editing-value');
      refreshCalculated();
    });
    valueInput.addEventListener('blur', () => {
      row.classList.remove('editing-value');
      refreshCalculated();
    });
    row.querySelector('.takeoff-property-remove').addEventListener('click', () => {
      row.remove();
      refreshChipsAndHint();
    });
    rowsEl.appendChild(row);
  }

  for (const p of initialProperties) addPropertyRow(p.name, p.value);
  addBtn.addEventListener('click', () => {
    addPropertyRow();
    refreshChipsAndHint();
  });
  refreshChipsAndHint();

  function readRow(row) {
    return {
      name: row.querySelector('.takeoff-property-name').value.trim(),
      value: row.querySelector('.takeoff-property-value').value,
    };
  }

  // A plain number is stored as one; anything else is a formula (a leading "="
  // is allowed out of habit). An empty box counts as 0.
  function toProperty({ name, value }) {
    const text = value.trim().replace(/^=\s*/, '');
    const number = Number(text);
    return Number.isFinite(number) ? { name, value: number } : { name, value: null, expr: text };
  }

  function readRawProperties() {
    return [...rowsEl.querySelectorAll('.takeoff-property-row')].map(readRow).filter((p) => p.name || p.value !== '');
  }

  function readProperties() {
    const properties = readRawProperties().map(toProperty);
    const results = resolveProperties(properties);
    return properties.map((p, i) => (p.expr ? { ...p, value: results[i].value } : p));
  }

  function getValue() {
    return {
      properties: readProperties(),
      formula: formulaInput.value.trim(),
      outputLabel: outputLabelInput.value.trim(),
      folderId: hasFolders ? (folderSelect.value ? Number(folderSelect.value) : null) : undefined,
    };
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.style.display = message ? 'block' : 'none';
    if (message && !expanded) setExpanded(true);
  }

  function validate() {
    const { properties: props, formula } = getValue();
    for (const p of props) {
      if (!p.name) return fail('Every property needs a name.');
    }
    const slugs = props.map((p) => slugifyPropertyName(p.name));
    if (slugs.some((s) => s === RESERVED_VARIABLE_NAME)) {
      return fail(`A property can't be named "${RESERVED_VARIABLE_NAME}" - that name is reserved for the raw take-off quantity.`);
    }
    const dupe = slugs.find((s, i) => slugs.indexOf(s) !== i);
    if (dupe) return fail(`Property names must be unique ("${dupe}" is used more than once).`);
    const broken = resolveProperties(props).findIndex((r) => r.error);
    if (broken >= 0) return fail(`"${props[broken].name}": ${resolveProperties(props)[broken].error}`);
    if (formula) {
      // A sample quantity of 1, just to prove the formula can be worked out.
      const variables = { [RESERVED_VARIABLE_NAME]: 1 };
      resolveProperties(props, 1).forEach((r) => {
        variables[r.slug] = r.value ?? 1;
      });
      const result = evaluateFormula(normalizeFormula(formula, props), variables);
      if (!result.ok) return fail(`Formula error: ${result.error}`);
    }
    showError('');
    return { ok: true };

    function fail(message) {
      showError(message);
      return { ok: false, error: message };
    }
  }

  return { getValue, validate, commitPendingFolder: () => commitPendingFolder() };
}
