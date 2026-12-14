// Pure logic behind the schedule scanner (no DOM): turning an extracted grid
// into headed rows, then filtering, sorting and exporting them.

const TAG_VALUE = /^\s*[A-Z]{0,3}-?\d/i;
const TAG_HEADER = /(\bno\b\.?|number|\bnum\b|\bmark\b|^door$|tag|opening)/i;

// grid = {cols, rows: [[[col, span, text], ...]]} from schedule_extract.py
function expandRow(row, cols) {
  const cells = new Array(cols).fill('');
  for (const [col, , text] of row) if (col < cols) cells[col] = text;
  return cells;
}

const filledCount = (cells) => cells.filter((c) => c.trim()).length;

// Titles, level names and totals aren't schedule entries (and counting a total
// row would double a column's sum).
function looksLikeSectionRow(cells) {
  return filledCount(cells) <= 1 || /\btotal\b/i.test(cells[0]) || cells.some((c) => /^\s*(grand |sub ?)?totals?\b/i.test(c));
}

// Header rows are everything above the first row that starts with a number.
export function countHeaderRows(grid) {
  const rows = grid.rows.map((r) => expandRow(r, grid.cols));
  let n = rows.findIndex((cells) => TAG_VALUE.test(cells[0]) && filledCount(cells) > 1);
  if (n < 0) {
    // Nothing starts with a number (e.g. names down the left): take any title
    // lines plus one header row.
    const first = rows.findIndex((cells) => filledCount(cells) > 1);
    return first < 0 ? Math.min(1, rows.length) : first + 1;
  }
  // A section label ("BASEMENT") just above the first door belongs with the doors.
  while (n > 0 && filledCount(rows[n - 1]) === 1) n -= 1;
  return n;
}

export function buildTable(grid, headerRows = countHeaderRows(grid)) {
  const headers = Array.from({ length: grid.cols }, () => []);
  let title = '';
  for (const row of grid.rows.slice(0, headerRows)) {
    if (filledCount(expandRow(row, grid.cols)) <= 1 && grid.cols > 2) {
      title = title || row.map((c) => c[2]).join(' ').trim(); // "ROOM FINISH SCHEDULE"
      continue;
    }
    for (const [col, span, text] of row) {
      if (!text) continue;
      for (let c = col; c < Math.min(col + span, grid.cols); c++) {
        if (headers[c].includes(text)) continue;
        // "DOOR" over "DOOR NUMBER" reads better as just "DOOR NUMBER".
        const last = headers[c][headers[c].length - 1];
        if (last && text.toLowerCase().startsWith(`${last.toLowerCase()} `)) headers[c].pop();
        headers[c].push(text);
      }
    }
  }
  const names = headers.map((parts, i) => parts.join(' ') || `Column ${i + 1}`);
  const rows = grid.rows
    .slice(headerRows)
    .map((r) => expandRow(r, grid.cols))
    .filter((cells) => filledCount(cells) > 0)
    .map((cells) => ({ cells, skip: looksLikeSectionRow(cells) }));
  const tagCol = names.findIndex((n) => TAG_HEADER.test(n)); // -1: none
  // sum[i]: true/false once someone chooses whether to total a column, else null.
  return { title, headers: names, rows, tagCol, sum: names.map(() => null) };
}

// Adds a second boxed area (schedule continued elsewhere) under the first. Its
// repeated header rows are dropped.
export function appendGrid(table, grid) {
  const added = buildTable(grid);
  const width = Math.max(table.headers.length, added.headers.length);
  const pad = (cells) => cells.concat(new Array(width - cells.length).fill(''));
  const headers = table.headers.slice();
  while (headers.length < width) headers.push(`Column ${headers.length + 1}`);
  return {
    ...table,
    headers,
    sum: headers.map((_, i) => table.sum?.[i] ?? null),
    rows: table.rows.concat(added.rows).map((r) => ({ ...r, cells: pad(r.cells) })),
  };
}

export function removeColumn(table, col) {
  const drop = (arr) => arr.filter((_, i) => i !== col);
  table.headers = drop(table.headers);
  if (table.sum) table.sum = drop(table.sum);
  for (const row of table.rows) row.cells = drop(row.cells);
  if (table.tagCol > col || table.tagCol >= table.headers.length) table.tagCol = Math.max(0, table.tagCol - 1);
}

export function mergeColumnLeft(table, col) {
  if (col < 1) return;
  for (const row of table.rows) {
    row.cells[col - 1] = [row.cells[col - 1], row.cells[col]].filter((t) => t.trim()).join(' ');
  }
  removeColumn(table, col);
}

const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

// filters: {colIndex: exact value}. search: text matched against any cell.
// sort: {col, dir: 1 | -1} or null (schedule order).
export function visibleRows(table, { filters = {}, search = '', sort = null } = {}) {
  const needle = search.trim().toLowerCase();
  const active = Object.entries(filters);
  const rows = table.rows.filter((row) => {
    if (active.length === 0 && !needle && !sort) return true;
    if (row.skip) return false; // section rows only make sense in schedule order
    if (active.some(([col, value]) => row.cells[col].trim() !== value)) return false;
    return !needle || row.cells.some((c) => c.toLowerCase().includes(needle));
  });
  if (sort) rows.sort((a, b) => sort.dir * compare(a.cells[sort.col], b.cells[sort.col]));
  return rows;
}

export function columnValues(table, col) {
  const values = new Set(table.rows.filter((r) => !r.skip).map((r) => r.cells[col].trim()));
  return [...values].sort(compare);
}

export function duplicateTags(table) {
  const seen = new Set();
  const dupes = new Set();
  for (const row of table.rows) {
    const tag = !row.skip && row.cells[table.tagCol]?.trim();
    if (!tag) continue;
    if (seen.has(tag)) dupes.add(tag);
    seen.add(tag);
  }
  return [...dupes].sort(compare);
}

// ---------- Column totals ----------

const QUANTITY_HEADER = /(^|[^a-z])(s\.?f\.?|sq\.? ?ft|square f[a-z]*|area|l\.?f\.?|lin\.? ?ft|s\.?y\.?|c\.?y\.?|qty|quantity|count)($|[^a-z])/i;
const QUANTITY = /^[~±]?\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|-?\.\d+)\s*(s\.?f\.?|sq\.? ?ft\.?|l\.?f\.?|s\.?y\.?|c\.?y\.?|c\.?f\.?|ea\.?)?$/i;
const NO_VALUE = /^(|-+|–|—|n\/?a)$/i;

// {n, unit} for "1,234 SF" or "12"; null for text such as 3' - 0" or "VARIES".
export function parseQuantity(value) {
  const match = QUANTITY.exec(String(value).trim());
  if (!match) return null;
  const unit = (match[2] || '').replace(/[^a-z]/gi, '').toUpperCase();
  return { n: Number(match[1].replace(/,/g, '')), unit: unit === 'SQFT' ? 'SF' : unit };
}

// A column is totalled on its own when its values carry units, or its header
// says it's a quantity and the values are numbers. Door and room numbers aren't.
function looksLikeQuantity(table, col) {
  if (col === table.tagCol) return false;
  const values = table.rows.filter((r) => !r.skip).map((r) => r.cells[col].trim()).filter((v) => !NO_VALUE.test(v));
  const parsed = values.map(parseQuantity).filter(Boolean);
  if (!parsed.length || parsed.length < values.length * 0.6) return false;
  return QUANTITY_HEADER.test(table.headers[col]) || parsed.filter((p) => p.unit).length >= values.length * 0.6;
}

export function isSummed(table, col) {
  return table.sum?.[col] ?? looksLikeQuantity(table, col);
}

export function toggleSum(table, col) {
  const next = !isSummed(table, col);
  table.sum = table.headers.map((_, i) => table.sum?.[i] ?? null);
  table.sum[col] = next;
}

// Total of one column over the given rows. `ignored` counts values that have
// something in them but aren't numbers, so a short total is never silent.
export function columnTotal(rows, col) {
  let total = 0;
  let ignored = 0;
  const units = new Set();
  for (const row of rows) {
    const value = row.cells[col].trim();
    if (row.skip || NO_VALUE.test(value)) continue;
    const q = parseQuantity(value);
    if (!q) ignored += 1;
    else {
      total += q.n;
      if (q.unit) units.add(q.unit);
    }
  }
  const [unit = ''] = units;
  return { total: Math.round(total * 100) / 100, unit: units.size === 1 ? unit : '', mixed: units.size > 1, ignored };
}

export const formatTotal = (t) => `${t.total.toLocaleString()}${t.unit ? ` ${t.unit}` : ''}`;

export function toCsv(headers, rows) {
  const cell = (value) => {
    let v = String(value);
    if (/^[=+@]/.test(v)) v = `'${v}`; // don't let a spreadsheet read it as a formula
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return [headers, ...rows.map((r) => r.cells)].map((line) => line.map(cell).join(',')).join('\r\n');
}
