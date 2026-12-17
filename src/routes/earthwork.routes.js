const express = require('express');
const db = require('../db');
const { requireEarthwork } = require('../middleware/auth');

// Experimental cut/fill. Mounted at /api/projects/:projectId/earthwork.
// Everything is gated by users.can_earthwork (admins always pass).
const router = express.Router({ mergeParams: true });
router.use(requireEarthwork);

const KINDS = ['contour', 'spot', 'breakline', 'limit', 'hole', 'pad', 'removal', 'section'];
const SURFACES = ['existing', 'proposed'];
const MAX_POINTS = 5000;

function validPoints(points, kind) {
  if (!Array.isArray(points) || points.length === 0 || points.length > MAX_POINTS) return false;
  if (!points.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))) return false;
  if (kind === 'spot') return points.length === 1;
  if (kind === 'limit' || kind === 'hole' || kind === 'pad' || kind === 'removal' || kind === 'section') {
    return points.length >= 3;
  }
  return points.length >= 2; // contour, breakline
}

function validateShape(body) {
  const { kind, surface, elevation, thickness, label, points } = body;
  if (!KINDS.includes(kind)) return `kind must be one of: ${KINDS.join(', ')}`;
  if (kind === 'contour' || kind === 'spot' || kind === 'breakline') {
    if (!SURFACES.includes(surface)) return `surface must be one of: ${SURFACES.join(', ')}`;
  } else if (surface !== undefined && surface !== null && !SURFACES.includes(surface)) {
    return `surface must be one of: ${SURFACES.join(', ')}`;
  }
  if (kind === 'contour' || kind === 'spot' || kind === 'pad') {
    if (typeof elevation !== 'number' || !Number.isFinite(elevation)) return 'elevation must be a number';
  }
  if (elevation !== undefined && elevation !== null && !Number.isFinite(elevation)) return 'elevation must be a number';
  if (kind === 'removal' || kind === 'section') {
    if (!(typeof thickness === 'number' && Number.isFinite(thickness) && thickness > 0)) {
      return 'thickness (inches) must be more than zero';
    }
  } else if (thickness !== undefined && thickness !== null && !(Number.isFinite(thickness) && thickness >= 0)) {
    return 'thickness must be zero or more';
  }
  if (label !== undefined && label !== null && typeof label !== 'string') return 'label must be text';
  if (!validPoints(points, kind)) return 'points are missing or invalid for this kind of shape';
  return null;
}

function shapeRow(row) {
  return { ...row, points: JSON.parse(row.points) };
}

function loadJob(req, res) {
  const job = db
    .prepare('SELECT * FROM earthwork_jobs WHERE id = ? AND project_id = ?')
    .get(req.params.jobId, req.params.projectId);
  if (!job) res.status(404).json({ error: 'Job not found' });
  return job;
}

// ---------- Jobs ----------
router.get('/jobs', (req, res) => {
  const jobs = db
    .prepare('SELECT * FROM earthwork_jobs WHERE project_id = ? ORDER BY created_at, id')
    .all(req.params.projectId);
  res.json({ jobs });
});

router.post('/jobs', (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name is required' });
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.projectId);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const result = db
    .prepare('INSERT INTO earthwork_jobs (project_id, name, created_by) VALUES (?, ?, ?)')
    .run(project.id, name, req.session.user.id);
  const job = db.prepare('SELECT * FROM earthwork_jobs WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ job });
});

router.patch('/jobs/:jobId', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const merged = {
    name: req.body.name !== undefined ? req.body.name : job.name,
    contour_interval: req.body.contour_interval !== undefined ? req.body.contour_interval : job.contour_interval,
    grid_spacing: req.body.grid_spacing !== undefined ? req.body.grid_spacing : job.grid_spacing,
    shrink_pct: req.body.shrink_pct !== undefined ? req.body.shrink_pct : job.shrink_pct,
    swell_pct: req.body.swell_pct !== undefined ? req.body.swell_pct : job.swell_pct,
  };
  if (typeof merged.name !== 'string' || !merged.name.trim()) return res.status(400).json({ error: 'name is required' });
  if (!(Number.isFinite(merged.contour_interval) && merged.contour_interval > 0)) {
    return res.status(400).json({ error: 'contour_interval must be more than zero' });
  }
  if (!(Number.isFinite(merged.grid_spacing) && merged.grid_spacing > 0)) {
    return res.status(400).json({ error: 'grid_spacing must be more than zero' });
  }
  for (const key of ['shrink_pct', 'swell_pct']) {
    if (!Number.isFinite(merged[key])) return res.status(400).json({ error: `${key} must be a number` });
  }
  db.prepare(
    `UPDATE earthwork_jobs SET name = ?, contour_interval = ?, grid_spacing = ?, shrink_pct = ?, swell_pct = ? WHERE id = ?`
  ).run(merged.name.trim(), merged.contour_interval, merged.grid_spacing, merged.shrink_pct, merged.swell_pct, job.id);
  res.json({ job: db.prepare('SELECT * FROM earthwork_jobs WHERE id = ?').get(job.id) });
});

router.delete('/jobs/:jobId', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  db.prepare('DELETE FROM earthwork_jobs WHERE id = ?').run(job.id);
  res.json({ ok: true });
});

// ---------- Shapes ----------
// Optional ?sheetId= limits to one sheet (the viewer only draws its own).
router.get('/jobs/:jobId/shapes', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const rows = req.query.sheetId
    ? db.prepare('SELECT * FROM earthwork_shapes WHERE job_id = ? AND sheet_id = ? ORDER BY id').all(job.id, req.query.sheetId)
    : db.prepare('SELECT * FROM earthwork_shapes WHERE job_id = ? ORDER BY id').all(job.id);
  res.json({ shapes: rows.map(shapeRow) });
});

router.post('/jobs/:jobId/shapes', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const error = validateShape(req.body);
  if (error) return res.status(400).json({ error });
  const sheet = db
    .prepare('SELECT id FROM sheets WHERE id = ? AND project_id = ?')
    .get(req.body.sheet_id, req.params.projectId);
  if (!sheet) return res.status(404).json({ error: 'Sheet not found' });

  const { kind, surface, elevation, thickness, label, points } = req.body;
  const result = db
    .prepare(
      `INSERT INTO earthwork_shapes (job_id, sheet_id, kind, surface, elevation, thickness, label, points, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      job.id,
      sheet.id,
      kind,
      surface || null,
      elevation === undefined ? null : elevation,
      thickness === undefined ? null : thickness,
      label || null,
      JSON.stringify(points),
      req.session.user.id
    );
  const shape = db.prepare('SELECT * FROM earthwork_shapes WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ shape: shapeRow(shape) });
});

function loadShape(req, res) {
  const shape = db
    .prepare(
      `SELECT s.* FROM earthwork_shapes s
       JOIN earthwork_jobs j ON j.id = s.job_id
       WHERE s.id = ? AND j.project_id = ?`
    )
    .get(req.params.shapeId, req.params.projectId);
  if (!shape) res.status(404).json({ error: 'Not found' });
  return shape;
}

router.patch('/shapes/:shapeId', (req, res) => {
  const shape = loadShape(req, res);
  if (!shape) return;
  const merged = {
    kind: shape.kind,
    surface: req.body.surface !== undefined ? req.body.surface : shape.surface,
    elevation: req.body.elevation !== undefined ? req.body.elevation : shape.elevation,
    thickness: req.body.thickness !== undefined ? req.body.thickness : shape.thickness,
    label: req.body.label !== undefined ? req.body.label : shape.label,
    points: req.body.points !== undefined ? req.body.points : JSON.parse(shape.points),
  };
  const error = validateShape(merged);
  if (error) return res.status(400).json({ error });
  db.prepare(
    `UPDATE earthwork_shapes SET surface = ?, elevation = ?, thickness = ?, label = ?, points = ? WHERE id = ?`
  ).run(merged.surface || null, merged.elevation, merged.thickness, merged.label || null, JSON.stringify(merged.points), shape.id);
  const updated = db.prepare('SELECT * FROM earthwork_shapes WHERE id = ?').get(shape.id);
  res.json({ shape: shapeRow(updated) });
});

router.delete('/shapes/:shapeId', (req, res) => {
  const shape = loadShape(req, res);
  if (!shape) return;
  db.prepare('DELETE FROM earthwork_shapes WHERE id = ?').run(shape.id);
  res.json({ ok: true });
});

// Bulk-delete: every shape at one elevation on a surface, or a whole job's
// shapes of a kind - used by the pane's "delete contour set" / "clear".
router.delete('/jobs/:jobId/shapes', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.filter(Number.isInteger) : [];
  if (ids.length === 0) return res.status(400).json({ error: 'ids is required' });
  const del = db.prepare('DELETE FROM earthwork_shapes WHERE id = ? AND job_id = ?');
  const run = db.transaction(() => ids.reduce((n, id) => n + del.run(id, job.id).changes, 0));
  res.json({ ok: true, deleted: run() });
});

module.exports = router;
