const express = require('express');
const db = require('../db');
const { requireTakeoff } = require('../middleware/auth');

// Backs the Take-offs page's Compare view: this project against one it has
// borrowed take-offs from (take_off_items.source_item_id). Only raw sums are
// returned - output formulas are evaluated in the browser.
const router = express.Router({ mergeParams: true });

const SOURCE_PROJECTS_SQL = `
  SELECT p.id, p.name
  FROM take_off_items ti
  JOIN take_off_items src ON src.id = ti.source_item_id
  JOIN projects p ON p.id = src.project_id
  WHERE ti.project_id = ? AND src.project_id != ti.project_id
  GROUP BY p.id
  ORDER BY p.name`;

function linkedSourceProjects(projectId) {
  return db.prepare(SOURCE_PROJECTS_SQL).all(projectId);
}

function itemsWithTotals(projectId) {
  return db
    .prepare(
      `SELECT ti.*, COALESCE(SUM(inst.quantity), 0) AS total_quantity, COUNT(inst.id) AS instance_count
       FROM take_off_items ti
       LEFT JOIN take_off_instances inst ON inst.item_id = ti.id
       WHERE ti.project_id = ?
       GROUP BY ti.id
       ORDER BY ti.name`
    )
    .all(projectId);
}

// An original item this project may mark - it has to belong to a project
// that's currently linked.
function comparableSourceItem(projectId, itemId) {
  const item = db.prepare('SELECT id, project_id FROM take_off_items WHERE id = ?').get(itemId);
  if (!item) return null;
  return linkedSourceProjects(projectId).some((p) => p.id === item.project_id) ? item : null;
}

router.get('/sources', requireTakeoff, (req, res) => {
  res.json({ projects: linkedSourceProjects(req.params.projectId) });
});

router.get('/:sourceProjectId', requireTakeoff, (req, res) => {
  const sourceProject = linkedSourceProjects(req.params.projectId).find((p) => p.id === Number(req.params.sourceProjectId));
  if (!sourceProject) return res.status(404).json({ error: 'No take-offs here are linked to that project' });

  res.json({
    source_project: sourceProject,
    source_items: itemsWithTotals(sourceProject.id),
    source_folders: db.prepare('SELECT * FROM take_off_folders WHERE project_id = ?').all(sourceProject.id),
    items: itemsWithTotals(req.params.projectId),
    skips: db
      .prepare('SELECT source_item_id, note FROM take_off_compare_skips WHERE project_id = ?')
      .all(req.params.projectId),
  });
});

router.put('/skips/:sourceItemId', requireTakeoff, (req, res) => {
  const item = comparableSourceItem(req.params.projectId, req.params.sourceItemId);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const note = String((req.body && req.body.note) || '').trim().slice(0, 500);
  db.prepare(
    `INSERT INTO take_off_compare_skips (project_id, source_item_id, note) VALUES (?, ?, ?)
     ON CONFLICT (project_id, source_item_id) DO UPDATE SET note = excluded.note`
  ).run(req.params.projectId, item.id, note);
  res.json({ ok: true });
});

router.delete('/skips/:sourceItemId', requireTakeoff, (req, res) => {
  db.prepare('DELETE FROM take_off_compare_skips WHERE project_id = ? AND source_item_id = ?').run(
    req.params.projectId,
    req.params.sourceItemId
  );
  res.json({ ok: true });
});

module.exports = router;
