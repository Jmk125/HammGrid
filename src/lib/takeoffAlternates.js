const db = require('../db');
const { insideFractions, pointInRing, splitInstance } = require('../../public/js/takeoffAlternatesCore');

const EPS = 1e-9;

// Take-off alternates, server side: sums each placed instance's split (see
// public/js/takeoffAlternatesCore.js for the geometry) into per-(sheet, item,
// alternate) rows for the Take-offs page.

function parsePoints(text) {
  try {
    const pts = JSON.parse(text);
    return Array.isArray(pts) ? pts.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)) : [];
  } catch {
    return [];
  }
}

// One row per (sheet, item, alternate) for the whole project, alternate_id null
// = "base" (outside every alternate shape and not manually assigned). An
// instance sitting inside two alternates counts in both (and in neither base).
// Rows with nothing in them are left out.
function projectSummary(projectId) {
  const alternates = db.prepare('SELECT id FROM take_off_alternates WHERE project_id = ?').all(projectId);
  if (!alternates.length) return [];
  const zonesBySheet = new Map(); // sheet_id -> Map(alt_id -> [ring])
  const forced = new Map(); // instance_id -> Set(alt_id)
  if (alternates.length) {
    const zones = db
      .prepare(
        `SELECT z.alternate_id, z.sheet_id, z.points FROM take_off_alternate_zones z
         JOIN take_off_alternates a ON a.id = z.alternate_id WHERE a.project_id = ?`
      )
      .all(projectId);
    for (const z of zones) {
      const ring = parsePoints(z.points);
      if (ring.length < 3) continue;
      if (!zonesBySheet.has(z.sheet_id)) zonesBySheet.set(z.sheet_id, new Map());
      const byAlt = zonesBySheet.get(z.sheet_id);
      if (!byAlt.has(z.alternate_id)) byAlt.set(z.alternate_id, []);
      byAlt.get(z.alternate_id).push(ring);
    }
    const links = db
      .prepare(
        `SELECT ai.alternate_id, ai.instance_id FROM take_off_alternate_instances ai
         JOIN take_off_alternates a ON a.id = ai.alternate_id WHERE a.project_id = ?`
      )
      .all(projectId);
    for (const l of links) {
      if (!forced.has(l.instance_id)) forced.set(l.instance_id, new Set());
      forced.get(l.instance_id).add(l.alternate_id);
    }
  }

  const instances = db
    .prepare(
      `SELECT inst.id, inst.item_id, inst.sheet_id, inst.geometry, inst.quantity, inst.perimeter, ti.type
       FROM take_off_instances inst
       JOIN take_off_items ti ON ti.id = inst.item_id
       WHERE ti.project_id = ?`
    )
    .all(projectId);

  const totals = new Map(); // `${sheet}|${item}|${alt|base}` -> {sheet_id,item_id,alternate_id,quantity,perimeter}
  function add(inst, altId, q, p) {
    if (q < EPS && p < EPS) return;
    const key = `${inst.sheet_id}|${inst.item_id}|${altId === null ? 'base' : altId}`;
    let row = totals.get(key);
    if (!row) {
      row = { sheet_id: inst.sheet_id, item_id: inst.item_id, alternate_id: altId, quantity: 0, perimeter: 0 };
      totals.set(key, row);
    }
    row.quantity += q;
    row.perimeter += p;
  }

  for (const inst of instances) {
    const byAlt = zonesBySheet.get(inst.sheet_id);
    const forcedAlts = forced.get(inst.id);
    const quantity = inst.quantity || 0;
    const perimeter = inst.perimeter || 0;
    if (!byAlt && !forcedAlts) {
      add(inst, null, quantity, perimeter);
      continue;
    }
    let geometry = null;
    try {
      geometry = JSON.parse(inst.geometry);
    } catch {
      geometry = null;
    }
    const parts = splitInstance(inst.type, geometry, quantity, perimeter, byAlt, forcedAlts);
    for (const [key, part] of parts) add(inst, key === 'base' ? null : key, part.q, part.p);
  }
  return [...totals.values()];
}

module.exports = { insideFractions, projectSummary, pointInRing };
