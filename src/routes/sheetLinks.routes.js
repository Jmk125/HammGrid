const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getSheetLinksWithPins, refreshStalePins } = require('../lib/linkPins');

const router = express.Router({ mergeParams: true });

function parseRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.w);
  const h = Number(rect.h);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function sheetInSameProject(sheetId, projectId) {
  return db.prepare('SELECT id FROM sheets WHERE id = ? AND project_id = ?').get(sheetId, projectId);
}

router.get('/', requireAuth, (req, res) => {
  // Auto-links are re-scanned (and their old rows deleted) against the sheet's
  // *current* PDF on every publish - there is no historical scan data for
  // older versions. Scoping to whichever version is actually being viewed
  // (falling back to current when unspecified) stops auto-link rects scanned
  // against a newer/different page layout from being overlaid on an older
  // version's canvas, where they'd land at unrelated positions/sizes. Manual
  // links are unaffected - those persist across versions by design.
  const requestedVersionId = req.query.versionId ? Number(req.query.versionId) : null;
  refreshStalePins(req.params.projectId);
  res.json({
    user_id: req.session.user.id,
    ...getSheetLinksWithPins({
      projectId: req.params.projectId,
      sheetId: req.params.sheetId,
      versionId: requestedVersionId,
      userId: req.session.user.id,
    }),
  });
});

router.post('/', requireRole('admin', 'editor'), (req, res) => {
  const { target_sheet_id, rect, label, source_version_id = null } = req.body;
  const sourceSheetId = Number(req.params.sheetId);
  const targetSheetId = Number(target_sheet_id);
  const projectId = Number(req.params.projectId);
  const parsedRect = parseRect(rect);

  if (!parsedRect) return res.status(400).json({ error: 'rect must include numeric x, y, w, and h values' });
  if (!sheetInSameProject(sourceSheetId, projectId)) return res.status(404).json({ error: 'Source sheet not found' });
  if (!sheetInSameProject(targetSheetId, projectId)) return res.status(400).json({ error: 'Target sheet must be in the same project' });

  const result = db
    .prepare(
      `INSERT INTO sheet_links (project_id, source_sheet_id, source_version_id, target_sheet_id, rect, label, link_type, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)`
    )
    .run(projectId, sourceSheetId, source_version_id, targetSheetId, JSON.stringify(parsedRect), label || null, req.session.user.id);

  const link = db.prepare('SELECT * FROM sheet_links WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ link: { ...link, rect: JSON.parse(link.rect) } });
});

router.delete('/:linkId', requireRole('admin', 'editor'), (req, res) => {
  const result = db
    .prepare(
      `DELETE FROM sheet_links
       WHERE id = ? AND project_id = ? AND source_sheet_id = ?`
    )
    .run(req.params.linkId, req.params.projectId, req.params.sheetId);
  if (result.changes === 0) return res.status(404).json({ error: 'Link not found' });
  res.json({ ok: true });
});

module.exports = router;
