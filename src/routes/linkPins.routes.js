// Personal pinned details. Any signed-in user, including viewers, may pin -
// every query here is scoped to the session user, so nobody sees or changes
// anyone else's.
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { streamFile } = require('../lib/streamFile');
const pins = require('../lib/linkPins');

const router = express.Router({ mergeParams: true });

function ownPin(req) {
  return db
    .prepare('SELECT * FROM sheet_link_pins WHERE id = ? AND project_id = ? AND user_id = ?')
    .get(req.params.pinId, req.params.projectId, req.session.user.id);
}

function parseRegion(region) {
  if (!region || typeof region !== 'object') return null;
  const clamp = (v) => Math.min(1, Math.max(0, Number(v)));
  const x = clamp(region.x);
  const y = clamp(region.y);
  const w = Math.min(1 - x, Number(region.w));
  const h = Math.min(1 - y, Number(region.h));
  if (![x, y, w, h].every(Number.isFinite) || w < 0.005 || h < 0.005) return null;
  return { x, y, w, h };
}

function getLink(linkId, projectId) {
  const link = db.prepare('SELECT * FROM sheet_links WHERE id = ? AND project_id = ?').get(linkId, projectId);
  return link ? { ...link, rect: JSON.parse(link.rect) } : null;
}

// The pin currently shown on this link for this user, if any.
function pinOnLink(req, link) {
  const { links } = pins.getSheetLinksWithPins({
    projectId: req.params.projectId,
    sheetId: link.source_sheet_id,
    versionId: link.source_version_id,
    userId: req.session.user.id,
  });
  const match = links.find((l) => l.id === link.id);
  if (!match || !match.pin) return null;
  return db.prepare('SELECT * FROM sheet_link_pins WHERE id = ?').get(match.pin.id);
}

router.get('/bundle', requireAuth, (req, res) => {
  pins.refreshStalePins(req.params.projectId);
  res.json({
    user_id: req.session.user.id,
    sheets: pins.getProjectLinkBundle({ projectId: req.params.projectId, userId: req.session.user.id }),
  });
});

// Creates the pin for a link, or replaces the one already on it.
router.put('/', requireAuth, async (req, res, next) => {
  try {
    const link = getLink(req.body.link_id, req.params.projectId);
    if (!link) return res.status(404).json({ error: 'That link no longer exists - reload the sheet and try again.' });
    const region = parseRegion(req.body.region);
    if (!region) return res.status(400).json({ error: 'Invalid pin region' });
    const target = db
      .prepare(
        `SELECT sv.id, sv.pdf_path FROM sheets s JOIN sheet_versions sv ON sv.id = s.current_version_id WHERE s.id = ?`
      )
      .get(link.target_sheet_id);
    if (!target) return res.status(404).json({ error: 'The linked sheet has no current version' });
    // The region was framed on a particular version; refuse to apply it to a
    // newer one the user hasn't seen.
    if (req.body.target_version_id && Number(req.body.target_version_id) !== target.id) {
      return res.status(409).json({ error: 'The linked sheet was just revised - open Pin detail again.' });
    }

    // Not queued: it's one small render the user is waiting on, and the queue
    // may be busy with a long ingest.
    const imagePath = await pins.renderPinImage(link.project_id, target.pdf_path, target.id, region);
    const center = pins.linkCenter(link.rect);
    const existing = pinOnLink(req, link);
    if (existing) {
      db.prepare(
        `UPDATE sheet_link_pins SET source_version_id = ?, anchor_x = ?, anchor_y = ?, region = ?,
           confirmed_version_id = ?, image_version_id = ?, image_path = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(link.source_version_id, center.x, center.y, JSON.stringify(region), target.id, target.id, imagePath, existing.id);
      pins.removeImage(existing.image_path);
    } else {
      db.prepare(
        `INSERT INTO sheet_link_pins (user_id, project_id, source_sheet_id, source_version_id, target_sheet_id,
           anchor_x, anchor_y, region, confirmed_version_id, image_version_id, image_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        req.session.user.id,
        link.project_id,
        link.source_sheet_id,
        link.source_version_id,
        link.target_sheet_id,
        center.x,
        center.y,
        JSON.stringify(region),
        target.id,
        target.id,
        imagePath
      );
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Copies one pin onto other links to the same sheet, replacing any pin already
// on them. Each copy gets its own image file, so unpinning or re-pinning one
// never affects the others.
router.post('/:pinId/paste', requireAuth, async (req, res, next) => {
  try {
    const pin = ownPin(req);
    if (!pin) return res.status(404).json({ error: 'The copied pin no longer exists.' });
    const ids = Array.isArray(req.body.link_ids) ? [...new Set(req.body.link_ids.map(Number))] : [];
    const links = ids.map((id) => getLink(id, req.params.projectId));
    if (!links.length || links.some((l) => !l)) {
      return res.status(404).json({ error: 'Some of those links no longer exist - reload the sheet and try again.' });
    }
    if (links.some((l) => l.target_sheet_id !== pin.target_sheet_id)) {
      return res.status(400).json({ error: 'A pin can only be pasted onto links to the same sheet.' });
    }
    // Resolved before any insert, so new copies can't shift which pin counts
    // as already being on a neighboring link.
    const replaced = links.map((link) => pinOnLink(req, link)).map((p) => (p && p.id !== pin.id ? p : null));

    const copies = [];
    try {
      for (const link of links) copies.push({ link, imagePath: await pins.copyPinImage(pin.image_path) });
    } catch (err) {
      copies.forEach((c) => pins.removeImage(c.imagePath));
      throw err;
    }

    const insert = db.prepare(
      `INSERT INTO sheet_link_pins (user_id, project_id, source_sheet_id, source_version_id, target_sheet_id,
         anchor_x, anchor_y, region, confirmed_version_id, image_version_id, image_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const remove = db.prepare('DELETE FROM sheet_link_pins WHERE id = ?');
    db.transaction(() => {
      copies.forEach(({ link, imagePath }, i) => {
        if (replaced[i]) remove.run(replaced[i].id);
        const center = pins.linkCenter(link.rect);
        insert.run(
          req.session.user.id,
          link.project_id,
          link.source_sheet_id,
          link.source_version_id,
          link.target_sheet_id,
          center.x,
          center.y,
          pin.region,
          pin.confirmed_version_id,
          pin.image_version_id,
          imagePath
        );
      });
    })();
    replaced.forEach((p) => p && pins.removeImage(p.image_path));
    res.json({ ok: true, pasted: copies.length });
  } catch (err) {
    next(err);
  }
});

// "Looks right": accepts the target's current version and the callout's
// current position.
router.post('/:pinId/confirm', requireAuth, (req, res) => {
  const pin = ownPin(req);
  if (!pin) return res.status(404).json({ error: 'Pin not found' });
  const link = getLink(req.body.link_id, req.params.projectId);
  if (!link || link.source_sheet_id !== pin.source_sheet_id || link.target_sheet_id !== pin.target_sheet_id) {
    return res.status(400).json({ error: 'That link does not belong to this pin' });
  }
  const target = db.prepare('SELECT current_version_id FROM sheets WHERE id = ?').get(pin.target_sheet_id);
  // The user can only vouch for the image they were shown.
  if (target.current_version_id !== pin.image_version_id) {
    pins.refreshStalePins(pin.project_id);
    return res.status(409).json({ error: 'The updated detail is still being prepared - try again in a moment.' });
  }
  const center = pins.linkCenter(link.rect);
  db.prepare(
    `UPDATE sheet_link_pins SET confirmed_version_id = ?, source_version_id = ?, anchor_x = ?, anchor_y = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(target.current_version_id, link.source_version_id, center.x, center.y, pin.id);
  res.json({ ok: true });
});

router.delete('/:pinId', requireAuth, (req, res) => {
  const pin = ownPin(req);
  if (!pin) return res.status(404).json({ error: 'Pin not found' });
  db.prepare('DELETE FROM sheet_link_pins WHERE id = ?').run(pin.id);
  pins.removeImage(pin.image_path);
  res.json({ ok: true });
});

router.get('/:pinId/image', requireAuth, (req, res) => {
  const pin = ownPin(req);
  if (!pin) return res.status(404).end();
  // The ?v= stamp changes whenever the image does, but only cache hard when it
  // matches - a stale URL must not pin the new bytes under the old name.
  const current = pins.publicPin(pin).image_url.endsWith(`v=${req.query.v}`);
  res.set('Cache-Control', current ? 'private, max-age=31536000, immutable' : 'no-store');
  streamFile(res, pin.image_path, 'image/webp');
});

module.exports = router;
