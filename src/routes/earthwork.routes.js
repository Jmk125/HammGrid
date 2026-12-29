const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const { runPython } = require('../lib/pyRunner');
const { requireEarthwork } = require('../middleware/auth');

// Experimental cut/fill. Mounted at /api/projects/:projectId/earthwork.
// Everything is gated by users.can_earthwork (admins always pass).
const router = express.Router({ mergeParams: true });
router.use(requireEarthwork);

const EXPORT_SCRIPT = path.join(__dirname, '..', '..', 'pyproc', 'earthwork_export.py');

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

// ---------- Bringing items over from another job (phasing) ----------
// Copies are ordinary new shapes: editing them never changes the source job.

// The shape to insert when copying `shape` from one surface to another, or null
// if it doesn't belong to that surface.
function copiedShape(shape, fromSurface, toSurface) {
  if (shape.kind === 'contour' || shape.kind === 'spot') {
    return shape.surface === fromSurface ? { ...shape, surface: toSurface } : null;
  }
  if (shape.kind === 'removal') return fromSurface === 'existing' && toSurface === 'existing' ? shape : null;
  if (shape.kind === 'section') return fromSurface === 'proposed' && toSurface === 'proposed' ? shape : null;
  if (shape.kind === 'pad' && fromSurface === 'proposed') {
    if (toSurface === 'proposed') return shape;
    // There is no "existing pad": it becomes a closed contour at the pad elevation.
    const points = JSON.parse(shape.points);
    return { ...shape, kind: 'contour', surface: 'existing', label: null, points: JSON.stringify([...points, points[0]]) };
  }
  return null;
}

// Checks the `import` part of a request. Returns { error } or the plan to run.
// body: { sources: [{ job_id, from: surface, to: surface }], outline_job_id }
function planImport(body, projectId, targetJobId) {
  if (body === undefined || body === null) return { sources: [], outlineJob: null };
  const findJob = (id) =>
    Number.isInteger(id) && id !== targetJobId
      ? db.prepare('SELECT * FROM earthwork_jobs WHERE id = ? AND project_id = ?').get(id, projectId)
      : null;
  const sources = [];
  for (const src of Array.isArray(body.sources) ? body.sources : []) {
    const job = findJob(src && src.job_id);
    if (!job) return { error: 'Choose another job in this project to import from' };
    if (!SURFACES.includes(src.from) || !SURFACES.includes(src.to)) {
      return { error: `surface must be one of: ${SURFACES.join(', ')}` };
    }
    sources.push({ job, from: src.from, to: src.to });
  }
  let outlineJob = null;
  if (body.outline_job_id !== undefined && body.outline_job_id !== null) {
    outlineJob = findJob(body.outline_job_id);
    if (!outlineJob) return { error: 'Choose another job in this project to import from' };
  }
  return { sources, outlineJob };
}

// Returns how many shapes were added. Call inside a transaction.
function runImport(plan, targetJobId, userId) {
  const read = db.prepare('SELECT * FROM earthwork_shapes WHERE job_id = ? ORDER BY id');
  const insert = db.prepare(
    `INSERT INTO earthwork_shapes (job_id, sheet_id, kind, surface, elevation, thickness, label, points, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let added = 0;
  const add = (s) => {
    insert.run(targetJobId, s.sheet_id, s.kind, s.surface, s.elevation, s.thickness, s.label, s.points, userId);
    added++;
  };
  for (const { job, from, to } of plan.sources) {
    for (const shape of read.all(job.id)) {
      const copy = copiedShape(shape, from, to);
      if (copy) add(copy);
    }
  }
  if (plan.outlineJob) {
    for (const shape of read.all(plan.outlineJob.id)) {
      if (shape.kind === 'limit' || shape.kind === 'hole') add(shape);
    }
  }
  return added;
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
  const plan = planImport(req.body.import, project.id, null);
  if (plan.error) return res.status(400).json({ error: plan.error });
  const create = db.transaction(() => {
    const result = db
      .prepare('INSERT INTO earthwork_jobs (project_id, name, created_by) VALUES (?, ?, ?)')
      .run(project.id, name, req.session.user.id);
    const id = result.lastInsertRowid;
    // A phase started from another job keeps that job's settings.
    const from = plan.sources.length ? plan.sources[0].job : plan.outlineJob;
    if (from) {
      db.prepare(
        'UPDATE earthwork_jobs SET contour_interval = ?, grid_spacing = ?, shrink_pct = ?, swell_pct = ? WHERE id = ?'
      ).run(from.contour_interval, from.grid_spacing, from.shrink_pct, from.swell_pct, id);
    }
    return { id, imported: runImport(plan, id, req.session.user.id) };
  });
  const { id, imported } = create();
  const job = db.prepare('SELECT * FROM earthwork_jobs WHERE id = ?').get(id);
  res.status(201).json({ job, imported });
});

// Same import, into a job that already exists.
router.post('/jobs/:jobId/import', (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const plan = planImport(req.body, job.project_id, job.id);
  if (plan.error) return res.status(400).json({ error: plan.error });
  const imported = db.transaction(() => runImport(plan, job.id, req.session.user.id))();
  res.json({ imported });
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

// ---------- Export ----------
// The viewer sends what to draw (it already has the shapes, the calculation and
// the look of each); this draws it onto a copy of the sheet's PDF. Nothing is
// saved.
router.post('/jobs/:jobId/export', async (req, res) => {
  const job = loadJob(req, res);
  if (!job) return;
  const { version_id, items, grid, grid_size, image, box } = req.body || {};
  const row = db
    .prepare(
      `SELECT sv.pdf_path, s.sheet_number FROM sheet_versions sv JOIN sheets s ON s.id = sv.sheet_id
       WHERE sv.id = ? AND s.project_id = ?`
    )
    .get(version_id, req.params.projectId);
  if (!row || !row.pdf_path) return res.status(404).json({ error: 'Drawing not found' });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hammgrid-earthwork-'));
  const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
  const jsonPath = path.join(dir, 'data.json');
  const outPath = path.join(dir, 'earthwork.pdf');
  try {
    fs.writeFileSync(jsonPath, JSON.stringify({ items, grid, grid_size, image, box }));
    await runPython(EXPORT_SCRIPT, [row.pdf_path, jsonPath, outPath]);
  } catch (err) {
    console.error(err);
    cleanup();
    return res.status(500).json({ error: 'Could not build the PDF' });
  }
  const safe = (v) => String(v || '').replace(/[^\w .-]+/g, '_');
  res.download(outPath, `${safe(row.sheet_number)} - ${safe(job.name)} - earthwork.pdf`, cleanup);
});

module.exports = router;
