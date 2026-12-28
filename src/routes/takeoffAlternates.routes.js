const express = require('express');
const db = require('../db');
const { requireTakeoff } = require('../middleware/auth');
const { projectSummary } = require('../lib/takeoffAlternates');

const router = express.Router({ mergeParams: true });
const MAX_POINTS = 500;
const DEFAULT_COLOR = '#f97316';

function isViewer(req) {
  return req.session.user.role === 'viewer';
}

function validColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c);
}

function cleanPoints(points) {
  if (!Array.isArray(points) || points.length < 3 || points.length > MAX_POINTS) return null;
  const out = [];
  for (const p of points) {
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    out.push({ x: p.x, y: p.y });
  }
  return out;
}

function loadAlternate(req) {
  return db.prepare('SELECT * FROM take_off_alternates WHERE id = ? AND project_id = ?').get(req.params.altId, req.params.projectId);
}

// Everything the sheet viewer and Take-offs page need to draw/manage alternates.
router.get('/', requireTakeoff, (req, res) => {
  const alternates = db.prepare('SELECT * FROM take_off_alternates WHERE project_id = ? ORDER BY created_at, id').all(req.params.projectId);
  const zones = db
    .prepare(
      `SELECT z.id, z.alternate_id, z.sheet_id, z.points FROM take_off_alternate_zones z
       JOIN take_off_alternates a ON a.id = z.alternate_id WHERE a.project_id = ? ORDER BY z.id`
    )
    .all(req.params.projectId)
    .map((z) => ({ ...z, points: JSON.parse(z.points) }));
  const instances = db
    .prepare(
      `SELECT ai.alternate_id, ai.instance_id FROM take_off_alternate_instances ai
       JOIN take_off_alternates a ON a.id = ai.alternate_id WHERE a.project_id = ?`
    )
    .all(req.params.projectId);
  res.json({ alternates, zones, instances });
});

// Per (sheet, item, alternate) quantities - alternate_id null is "base".
router.get('/summary', requireTakeoff, (req, res) => {
  res.json({ rows: projectSummary(req.params.projectId) });
});

router.post('/', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name is required' });
  const color = validColor(req.body.color) ? req.body.color : DEFAULT_COLOR;
  const result = db
    .prepare('INSERT INTO take_off_alternates (project_id, name, color, created_by) VALUES (?, ?, ?, ?)')
    .run(req.params.projectId, name, color, req.session.user.id);
  res.status(201).json({ alternate: db.prepare('SELECT * FROM take_off_alternates WHERE id = ?').get(result.lastInsertRowid) });
});

// Zone routes first - '/zones/:zoneId' must not be read as '/:altId'.
router.patch('/zones/:zoneId', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const zone = db
    .prepare(
      `SELECT z.* FROM take_off_alternate_zones z JOIN take_off_alternates a ON a.id = z.alternate_id
       WHERE z.id = ? AND a.project_id = ?`
    )
    .get(req.params.zoneId, req.params.projectId);
  if (!zone) return res.status(404).json({ error: 'Not found' });
  const points = cleanPoints(req.body.points);
  if (!points) return res.status(400).json({ error: 'points must be a list of at least 3 {x, y} points' });
  db.prepare('UPDATE take_off_alternate_zones SET points = ? WHERE id = ?').run(JSON.stringify(points), zone.id);
  res.json({ zone: { id: zone.id, alternate_id: zone.alternate_id, sheet_id: zone.sheet_id, points } });
});

router.delete('/zones/:zoneId', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const zone = db
    .prepare(
      `SELECT z.id FROM take_off_alternate_zones z JOIN take_off_alternates a ON a.id = z.alternate_id
       WHERE z.id = ? AND a.project_id = ?`
    )
    .get(req.params.zoneId, req.params.projectId);
  if (!zone) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM take_off_alternate_zones WHERE id = ?').run(zone.id);
  res.json({ ok: true });
});

router.patch('/:altId', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const alt = loadAlternate(req);
  if (!alt) return res.status(404).json({ error: 'Not found' });
  let name = alt.name;
  if (req.body.name !== undefined) {
    name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'name cannot be empty' });
  }
  let color = alt.color;
  if (req.body.color !== undefined) {
    if (!validColor(req.body.color)) return res.status(400).json({ error: 'color must be a #rrggbb value' });
    color = req.body.color;
  }
  db.prepare('UPDATE take_off_alternates SET name = ?, color = ? WHERE id = ?').run(name, color, alt.id);
  res.json({ alternate: db.prepare('SELECT * FROM take_off_alternates WHERE id = ?').get(alt.id) });
});

router.delete('/:altId', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const alt = loadAlternate(req);
  if (!alt) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM take_off_alternates WHERE id = ?').run(alt.id);
  res.json({ ok: true });
});

router.post('/:altId/zones', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const alt = loadAlternate(req);
  if (!alt) return res.status(404).json({ error: 'Not found' });
  const sheet = db.prepare('SELECT id FROM sheets WHERE id = ? AND project_id = ?').get(req.body.sheet_id, req.params.projectId);
  if (!sheet) return res.status(400).json({ error: 'sheet_id is not a sheet in this project' });
  const points = cleanPoints(req.body.points);
  if (!points) return res.status(400).json({ error: 'points must be a list of at least 3 {x, y} points' });
  const result = db
    .prepare('INSERT INTO take_off_alternate_zones (alternate_id, sheet_id, points, created_by) VALUES (?, ?, ?, ?)')
    .run(alt.id, sheet.id, JSON.stringify(points), req.session.user.id);
  res.status(201).json({ zone: { id: result.lastInsertRowid, alternate_id: alt.id, sheet_id: sheet.id, points } });
});

// Manually count whole instances toward an alternate ({instance_ids, include}).
router.post('/:altId/instances', requireTakeoff, (req, res) => {
  if (isViewer(req)) return res.status(403).json({ error: 'Forbidden' });
  const alt = loadAlternate(req);
  if (!alt) return res.status(404).json({ error: 'Not found' });
  const ids = Array.isArray(req.body.instance_ids) ? req.body.instance_ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length || ids.length > 5000) return res.status(400).json({ error: 'instance_ids is required' });
  const include = req.body.include !== false;
  const owns = db.prepare(
    `SELECT inst.id FROM take_off_instances inst JOIN take_off_items ti ON ti.id = inst.item_id
     WHERE inst.id = ? AND ti.project_id = ?`
  );
  const insert = db.prepare('INSERT OR IGNORE INTO take_off_alternate_instances (alternate_id, instance_id) VALUES (?, ?)');
  const remove = db.prepare('DELETE FROM take_off_alternate_instances WHERE alternate_id = ? AND instance_id = ?');
  db.transaction(() => {
    for (const id of ids) {
      if (!owns.get(id, req.params.projectId)) continue;
      if (include) insert.run(alt.id, id);
      else remove.run(alt.id, id);
    }
  })();
  res.json({ ok: true });
});

module.exports = router;
