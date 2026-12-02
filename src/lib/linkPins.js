// Personal "pinned details" on sheet links (see sheet_link_pins in schema.sql).
// Pins are matched to links at read time rather than stored by link id, since
// auto links are deleted and re-created on every rescan.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const queue = require('./queue');
const { runPython } = require('./pyRunner');
const { toPortablePath } = require('./paths');

const CROP_SCRIPT = path.join(__dirname, '..', '..', 'pyproc', 'pin_crop.py');

// Distances between callout centers, as fractions of the source page (0.02 is
// about 1" on a 48" sheet). Beyond the match limit a pin is reported lost
// rather than attached to a guess; beyond the "moved" limit it still matches
// but is flagged for the user to check, since a neighboring callout to the
// same sheet could be what's now sitting there.
const MATCH_LIMIT = 0.02;
const MOVED_LIMIT = 0.004;

// Same scoping as the plain link list: auto links are only meaningful against
// the version they were scanned from, manual links persist across versions.
const LINK_SELECT = `
  SELECT sl.id, sl.source_sheet_id, sl.source_version_id, sl.target_sheet_id, sl.rect, sl.label, sl.link_type,
         ts.sheet_number AS target_sheet_number, ts.current_version_id AS target_version_id, sv.title AS target_title,
         sv.pdf_path AS target_pdf_path
  FROM sheet_links sl
  JOIN sheets source ON source.id = sl.source_sheet_id
  JOIN sheets ts ON ts.id = sl.target_sheet_id
  LEFT JOIN sheet_versions sv ON sv.id = ts.current_version_id`;

const PIN_SELECT = `
  SELECT p.*, ts.sheet_number AS target_sheet_number, ts.current_version_id AS target_version_id, sv.title AS target_title
  FROM sheet_link_pins p
  JOIN sheets ts ON ts.id = p.target_sheet_id
  LEFT JOIN sheet_versions sv ON sv.id = ts.current_version_id`;

function linkCenter(rect) {
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
}

function publicPin(pin) {
  const stamp = path.basename(pin.image_path, '.webp');
  return {
    id: pin.id,
    target_sheet_id: pin.target_sheet_id,
    target_sheet_number: pin.target_sheet_number,
    target_title: pin.target_title,
    region: JSON.parse(pin.region),
    image_key: `pinimg_${pin.id}_${stamp}`,
    image_url: `/api/projects/${pin.project_id}/link-pins/${pin.id}/image?v=${stamp}`,
    image_version_id: pin.image_version_id,
  };
}

// One-to-one, closest pairs first.
function attachPins(linkRows, pinRows) {
  const links = linkRows.map((l) => ({ ...l, rect: JSON.parse(l.rect), pin: null }));
  const pairs = [];
  for (const pin of pinRows) {
    for (const link of links) {
      if (link.target_sheet_id !== pin.target_sheet_id) continue;
      const c = linkCenter(link.rect);
      const dist = Math.hypot(c.x - pin.anchor_x, c.y - pin.anchor_y);
      if (dist <= MATCH_LIMIT) pairs.push({ pin, link, dist });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);
  const used = new Set();
  for (const { pin, link, dist } of pairs) {
    if (used.has(pin.id) || link.pin) continue;
    used.add(pin.id);
    const revised = pin.confirmed_version_id !== pin.target_version_id;
    const moved = dist > MOVED_LIMIT;
    link.pin = { ...publicPin(pin), check: revised ? 'revised' : moved ? 'moved' : null };
  }
  return { links, unmatched: pinRows.filter((p) => !used.has(p.id)).map(publicPin) };
}

function getSheetLinksWithPins({ projectId, sheetId, versionId, userId }) {
  const source = db.prepare('SELECT current_version_id FROM sheets WHERE id = ? AND project_id = ?').get(sheetId, projectId);
  if (!source) return { links: [], lost: [] };
  const viewing = versionId || source.current_version_id;
  const linkRows = db
    .prepare(
      `${LINK_SELECT}
       WHERE sl.source_sheet_id = ? AND source.project_id = ?
         AND (sl.link_type = 'manual' OR sl.source_version_id = ?)
       ORDER BY sl.created_at, sl.id`
    )
    .all(sheetId, projectId, viewing);
  const pinRows = db.prepare(`${PIN_SELECT} WHERE p.user_id = ? AND p.source_sheet_id = ?`).all(userId, sheetId);
  const { links, unmatched } = attachPins(linkRows, pinRows);
  // On an older version, a pin made on a newer layout not matching is expected.
  return { links, lost: viewing === source.current_version_id ? unmatched : [] };
}

// Every current sheet's links and this user's pins, for the offline sync.
function getProjectLinkBundle({ projectId, userId }) {
  const sheets = db.prepare('SELECT id, current_version_id FROM sheets WHERE project_id = ? AND current_version_id IS NOT NULL').all(projectId);
  const linkRows = db
    .prepare(
      `${LINK_SELECT}
       WHERE source.project_id = ? AND (sl.link_type = 'manual' OR sl.source_version_id = source.current_version_id)
       ORDER BY sl.created_at, sl.id`
    )
    .all(projectId);
  const pinRows = db.prepare(`${PIN_SELECT} WHERE p.user_id = ? AND p.project_id = ?`).all(userId, projectId);
  const bySheet = (rows) => {
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.source_sheet_id)) map.set(row.source_sheet_id, []);
      map.get(row.source_sheet_id).push(row);
    }
    return map;
  };
  const linksBySheet = bySheet(linkRows);
  const pinsBySheet = bySheet(pinRows);
  return sheets.map((s) => {
    const { links, unmatched } = attachPins(linksBySheet.get(s.id) || [], pinsBySheet.get(s.id) || []);
    return { sheet_id: s.id, version_id: s.current_version_id, links, lost: unmatched };
  });
}

async function renderPinImage(projectId, pdfPath, versionId, region) {
  const dir = path.join(config.storageDir, 'projects', String(projectId), 'pins');
  fs.mkdirSync(dir, { recursive: true });
  const output = toPortablePath(path.join(dir, `${crypto.randomBytes(8).toString('hex')}_v${versionId}.webp`));
  await runPython(CROP_SCRIPT, [pdfPath, JSON.stringify(region), output]);
  return output;
}

// A second file with the same bytes, keeping the _v<version> suffix.
async function copyPinImage(imagePath) {
  const suffix = path.basename(imagePath).replace(/^[^_]+/, '');
  const output = toPortablePath(path.join(path.dirname(imagePath), `${crypto.randomBytes(8).toString('hex')}${suffix}`));
  await fs.promises.copyFile(imagePath, output);
  return output;
}

function removeImage(imagePath) {
  if (imagePath) fs.rm(imagePath, { force: true }, () => {});
}

const refreshing = new Set(); // pin ids with a re-render queued or running
const failed = new Set(); // "pinId:versionId" that would just fail again

// Re-renders pins whose target sheet has a newer current version than their
// image. Called after publish, and from the link list as a catch-all for the
// other ways a current version changes (composites, imports, deletions).
function refreshStalePins(projectId) {
  const stale = db
    .prepare(
      `SELECT p.id, p.project_id, p.region, p.image_path, sv.id AS version_id, sv.pdf_path
       FROM sheet_link_pins p
       JOIN sheets s ON s.id = p.target_sheet_id
       JOIN sheet_versions sv ON sv.id = s.current_version_id
       WHERE p.project_id = ? AND p.image_version_id != s.current_version_id`
    )
    .all(projectId);
  const jobs = [];
  for (const pin of stale) {
    const failKey = `${pin.id}:${pin.version_id}`;
    if (refreshing.has(pin.id) || failed.has(failKey)) continue;
    refreshing.add(pin.id);
    jobs.push(
      queue
        .enqueue(async () => {
          const output = await renderPinImage(pin.project_id, pin.pdf_path, pin.version_id, JSON.parse(pin.region));
          // Matching on the old image path drops this result if the user
          // re-pinned or unpinned while it was rendering.
          const result = db
            .prepare(
              `UPDATE sheet_link_pins SET image_path = ?, image_version_id = ?, updated_at = datetime('now')
               WHERE id = ? AND image_path = ?`
            )
            .run(output, pin.version_id, pin.id, pin.image_path);
          removeImage(result.changes ? pin.image_path : output);
        })
        .catch((err) => {
          failed.add(failKey);
          console.error(`Failed to re-render pinned detail ${pin.id}`, err);
        })
        .finally(() => refreshing.delete(pin.id))
    );
  }
  return Promise.all(jobs);
}

module.exports = {
  linkCenter,
  publicPin,
  PIN_SELECT,
  getSheetLinksWithPins,
  getProjectLinkBundle,
  renderPinImage,
  copyPinImage,
  removeImage,
  refreshStalePins,
};
