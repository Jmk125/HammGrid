const express = require('express');
const db = require('../db');
const { requireTakeoff } = require('../middleware/auth');

// Project-scoped (mounted at /api/projects/:projectId/schedules): schedules
// scanned off drawings. Each keeps the box(es) it was read from, so it can be
// reopened from the sheet. Same requireTakeoff gate and creator-or-non-viewer
// mutate rule as takeoffItems.routes.js.
const router = express.Router({ mergeParams: true });

const MAX_DATA_LENGTH = 2 * 1024 * 1024;
const MAX_AREAS = 50;

const canMutate = (schedule, user) => schedule.created_by === user.id || user.role !== 'viewer';
const findSchedule = (req) =>
  db.prepare('SELECT * FROM take_off_schedules WHERE id = ? AND project_id = ?').get(req.params.id, req.params.projectId);

// Returns {name, areas, data} ready to store, or {error}.
function readBody(body, projectId) {
  const name = String(body.name || '').trim().slice(0, 200);
  if (!name) return { error: 'Give the schedule a name' };

  const { areas, data } = body;
  if (!Array.isArray(areas) || areas.length === 0 || areas.length > MAX_AREAS) return { error: 'Invalid schedule area' };
  const sheetInProject = db.prepare('SELECT id FROM sheets WHERE id = ? AND project_id = ?');
  const clean = [];
  for (const area of areas) {
    const box = (area && area.box) || {};
    const { x0, y0, x1, y1 } = box;
    if (![x0, y0, x1, y1].every((v) => Number.isFinite(v) && v >= 0 && v <= 1) || x1 <= x0 || y1 <= y0) {
      return { error: 'Invalid schedule area' };
    }
    if (!sheetInProject.get(area.sheet_id, projectId)) return { error: 'Sheet not found in this project' };
    clean.push({ sheet_id: area.sheet_id, version_id: Number(area.version_id) || null, box: { x0, y0, x1, y1 } });
  }

  if (!data || !Array.isArray(data.headers) || !Array.isArray(data.rows) || !data.rows.every((r) => Array.isArray(r && r.cells))) {
    return { error: 'Invalid schedule data' };
  }
  const json = JSON.stringify(data);
  if (json.length > MAX_DATA_LENGTH) return { error: 'That schedule is too large to save' };
  return { name, areas: JSON.stringify(clean), data: json };
}

// Adds what the client needs to link back to each area's sheet and to tell
// whether that sheet has been revised since it was scanned.
function present(rows, projectId) {
  const sheets = new Map(
    db
      .prepare('SELECT id, sheet_number, current_version_id FROM sheets WHERE project_id = ?')
      .all(projectId)
      .map((s) => [s.id, s])
  );
  return rows.map((row) => ({
    ...row,
    data: JSON.parse(row.data),
    areas: JSON.parse(row.areas).map((area) => {
      const sheet = sheets.get(area.sheet_id);
      return { ...area, sheet_number: sheet ? sheet.sheet_number : null, current_version_id: sheet ? sheet.current_version_id : null };
    }),
  }));
}

router.get('/', requireTakeoff, (req, res) => {
  const rows = db
    .prepare('SELECT * FROM take_off_schedules WHERE project_id = ? ORDER BY natsort_key(name), id')
    .all(req.params.projectId);
  res.json({ schedules: present(rows, req.params.projectId) });
});

router.post('/', requireTakeoff, (req, res) => {
  const fields = readBody(req.body || {}, req.params.projectId);
  if (fields.error) return res.status(400).json({ error: fields.error });
  const info = db
    .prepare('INSERT INTO take_off_schedules (project_id, name, areas, data, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(req.params.projectId, fields.name, fields.areas, fields.data, req.session.user.id);
  res.status(201).json({ id: info.lastInsertRowid });
});

router.put('/:id', requireTakeoff, (req, res) => {
  const schedule = findSchedule(req);
  if (!schedule) return res.status(404).json({ error: 'That schedule has been deleted' });
  if (!canMutate(schedule, req.session.user)) return res.status(403).json({ error: 'Forbidden' });
  const fields = readBody(req.body || {}, req.params.projectId);
  if (fields.error) return res.status(400).json({ error: fields.error });
  db.prepare("UPDATE take_off_schedules SET name = ?, areas = ?, data = ?, updated_at = datetime('now') WHERE id = ?").run(
    fields.name,
    fields.areas,
    fields.data,
    schedule.id
  );
  res.json({ id: schedule.id });
});

router.delete('/:id', requireTakeoff, (req, res) => {
  const schedule = findSchedule(req);
  if (!schedule) return res.status(404).json({ error: 'Not found' });
  if (!canMutate(schedule, req.session.user)) return res.status(403).json({ error: 'Forbidden' });
  db.prepare('DELETE FROM take_off_schedules WHERE id = ?').run(schedule.id);
  res.json({ ok: true });
});

module.exports = router;
