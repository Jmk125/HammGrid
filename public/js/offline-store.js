// Sheet/thumbnail/markup data lives here (IndexedDB for structured metadata,
// OPFS for binary PDF/WebP blobs when available, with an IndexedDB blob
// fallback for browsers/origins that do not expose OPFS) - not the HTTP cache.
// This is what lets the thumbnail grid and sheet viewer read with zero
// network in the path once synced.

const DB_NAME = 'drawing-app';
const DB_VERSION = 7;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sheets')) db.createObjectStore('sheets', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('markups')) db.createObjectStore('markups', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'name' });
      // v3: the dashboard's project list itself was never cached anywhere -
      // syncProject() only ever caches sheets/thumbnails/markups WITHIN a
      // project you've already opened, so a device that goes offline before
      // ever loading the dashboard online has no way to discover which
      // projects even exist. See cacheProjectList/getCachedProjectList.
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      // v4: take-off items/assemblies/instances were never cached either -
      // same gap as v3's project list, one level down (the pane's tools
      // silently showed nothing/stale data offline). Each row gets a
      // synthetic project_id field at write time (items/assemblies already
      // have one from the API; instances don't - sheet_id is what the
      // server row actually has) so reads/reconciliation can scope by
      // project without a second lookup, same trick the 'sheets' store
      // already uses.
      if (!db.objectStoreNames.contains('takeoff_items')) db.createObjectStore('takeoff_items', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('takeoff_assemblies')) db.createObjectStore('takeoff_assemblies', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('takeoff_instances')) db.createObjectStore('takeoff_instances', { keyPath: 'id' });
      // v5: the RFI/submittal/photo library (documents.js/document-view.js)
      // had zero offline support at all - not even the folder/document
      // metadata, let alone the files themselves. Document files reuse the
      // existing 'assets'/OPFS blob store (writeAssetFile etc.) rather than
      // a new one - see getCachedDocumentAsset for the distinct key prefix
      // that keeps them from colliding with sheet_versions' asset keys
      // (separate auto-increment PKs that can easily land on the same
      // number on a small project).
      if (!db.objectStoreNames.contains('documents')) db.createObjectStore('documents', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('document_folders')) db.createObjectStore('document_folders', { keyPath: 'id' });
      // v6: photos taken on a photo pin while offline (or on flaky trailer
      // WiFi) - held here, blob and all, until photoOutbox.js can upload
      // them. Unlike every other store this is the ONLY copy of the data,
      // so nothing here is ever cleared by deleteCachedProject/re-sync.
      if (!db.objectStoreNames.contains('photo_outbox')) db.createObjectStore('photo_outbox', { keyPath: 'id', autoIncrement: true });
      // v7: pinned reference pane captures (see sheet.js) - full-resolution
      // images are far too big for the localStorage quota that holds the rest
      // of each pane's state. Local-only, like photo_outbox: never synced.
      if (!db.objectStoreNames.contains('pane_images')) db.createObjectStore('pane_images', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(db, store, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(db, store) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDelete(db, store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function putMeta(db, key, value) {
  await idbPut(db, 'meta', { key, value });
}

async function opfsRoot() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  try {
    return await navigator.storage.getDirectory();
  } catch (err) {
    return null;
  }
}

async function writeAssetFile(name, blob) {
  const root = await opfsRoot();
  if (root) {
    const handle = await root.getFileHandle(name, { create: true });
    // Safari's OPFS implementation exposes getDirectory()/getFileHandle()
    // (so opfsRoot() above succeeds) but does NOT implement
    // createWritable() at all - only the synchronous access-handle API,
    // which is worker-only and a much bigger redesign than this warrants.
    // Chrome has always supported createWritable() (why this only ever
    // showed up on the iPad, never on PC) - detect it explicitly and fall
    // back to the IndexedDB blob store (below) rather than crash.
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    }
    // getFileHandle(create:true) above already created a real (empty) file
    // as a side effect, regardless of whether createWritable exists - left
    // in place, that empty file would poison every future read.
    // readAssetFile tries OPFS first and only falls through to IndexedDB on
    // an error, but an empty file IS a successful read (a valid, if
    // pointless, zero-byte File) - it would never even look at IndexedDB,
    // where the real blob is about to be written instead. Clean it up.
    await root.removeEntry(name).catch(() => {});
  }
  const db = await openDb();
  await idbPut(db, 'assets', { name, blob });
}

async function readAssetFile(name) {
  const root = await opfsRoot();
  if (root) {
    try {
      const handle = await root.getFileHandle(name);
      return await handle.getFile();
    } catch (err) {
      // Fall through to IndexedDB in case this asset was cached before OPFS was available.
    }
  }
  const db = await openDb();
  const row = await idbGet(db, 'assets', name);
  return row ? row.blob : null;
}

async function deleteAssetFile(name) {
  const root = await opfsRoot();
  if (root) {
    try {
      await root.removeEntry(name);
    } catch (err) {
      // Missing files are already clean.
    }
  }
  const db = await openDb();
  await idbDelete(db, 'assets', name);
}

async function deleteVersionAssets(versionId) {
  await Promise.all(['pdf', 'thumb', 'preview'].map((kind) => deleteAssetFile(`v${versionId}_${kind}`)));
}

export async function requestPersistentStorage() {
  if (navigator.storage && navigator.storage.persist) {
    const already = await navigator.storage.persisted();
    if (!already) await navigator.storage.persist();
  }
}


export async function updateCachedSheetMetadata(projectId, sheet) {
  const db = await openDb();
  const key = `${projectId}:${sheet.id || sheet.sheet_id}`;
  const existing = await idbGet(db, 'sheets', key);
  if (!existing) return;
  await idbPut(db, 'sheets', {
    ...existing,
    sheet_number: sheet.sheet_number ?? existing.sheet_number,
    discipline: sheet.discipline ?? existing.discipline,
    current_version_id: sheet.current_version_id ?? existing.current_version_id,
    current_revision_id: sheet.current_revision_id ?? existing.current_revision_id,
    current_title: sheet.current_title ?? existing.current_title,
    scale_feet_per_inch: sheet.scale_feet_per_inch !== undefined ? sheet.scale_feet_per_inch : existing.scale_feet_per_inch,
  });
}

async function refreshCachedSheetMetadata(projectId, currentSheets) {
  if (!Array.isArray(currentSheets) || currentSheets.length === 0) return;
  const db = await openDb();
  for (const sheet of currentSheets) {
    const key = `${projectId}:${sheet.id}`;
    const existing = await idbGet(db, 'sheets', key);
    if (!existing || existing.current_version_id !== sheet.current_version.id) continue;
    await idbPut(db, 'sheets', {
      ...existing,
      sheet_number: sheet.sheet_number,
      discipline: sheet.discipline,
      current_revision_id: sheet.current_version.revision_id,
      current_title: sheet.current_version.title,
      // The viewer's PlanSwift-raster check reads pdf_path; offline there is
      // no other source for it, so it must live in the cached row.
      current_pdf_path: sheet.current_version.pdf_path ?? existing.current_pdf_path,
      // Scale/scale-zones are sheet metadata (not tied to the PDF version),
      // so this needs refreshing even when the sheet's current version -
      // and therefore its cached PDF - hasn't changed at all.
      scale_feet_per_inch: sheet.scale_feet_per_inch,
      scale_zones: sheet.scale_zones || [],
    });
  }
}


// Caches the dashboard's project list (id/name/number/location/size/
// first_thumbnail_url/current_sheet_count/latest_published_at - whatever
// GET /api/projects returns) so the dashboard itself has something to
// render offline, not just individual projects already opened once. A
// straight replace, not an incremental sync like sheets/markups get - this
// is "what does the dashboard look like right now", so a project deleted
// or renamed server-side should disappear/update here too the next time
// this succeeds while online, not linger as a stale duplicate.
export async function cacheProjectList(projects) {
  const db = await openDb();
  const existing = await idbGetAll(db, 'projects');
  const currentIds = new Set(projects.map((p) => p.id));
  for (const old of existing) {
    if (!currentIds.has(old.id)) await idbDelete(db, 'projects', old.id);
  }
  for (const p of projects) await idbPut(db, 'projects', p);
}

export async function getCachedProjectList() {
  const db = await openDb();
  return idbGetAll(db, 'projects');
}

// Shared by the three take-off stores below - all are "this project's
// current full list", replaced (not incrementally merged) on every sync,
// same reasoning as cacheProjectList: small lists, and a deleted/edited
// item/assembly/instance should disappear/update here too, not linger.
// scopeKey lets the same helper work for items/assemblies (already carry
// project_id from the API) and instances (only carry sheet_id - the caller
// passes a synthetic project_id per row instead, see cacheTakeoffInstances).
async function reconcileProjectScopedStore(store, projectId, rows) {
  const db = await openDb();
  const existing = await idbGetAll(db, store);
  const existingForProject = existing.filter((r) => r.project_id === Number(projectId));
  const newIds = new Set(rows.map((r) => r.id));
  for (const old of existingForProject) {
    if (!newIds.has(old.id)) await idbDelete(db, store, old.id);
  }
  for (const row of rows) await idbPut(db, store, { ...row, project_id: Number(projectId) });
}

export async function cacheTakeoffItems(projectId, items) {
  await reconcileProjectScopedStore('takeoff_items', projectId, items);
}

export async function getCachedTakeoffItems(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'takeoff_items');
  return all.filter((r) => r.project_id === Number(projectId));
}

export async function cacheTakeoffAssemblies(projectId, assemblies) {
  await reconcileProjectScopedStore('takeoff_assemblies', projectId, assemblies);
}

export async function getCachedTakeoffAssemblies(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'takeoff_assemblies');
  return all.filter((r) => r.project_id === Number(projectId));
}

// Instances don't carry project_id on the server row (only sheet_id) -
// reconcileProjectScopedStore still works, it just gets project_id attached
// per-row here (rather than it already being present, like items/
// assemblies) before being handed off, so reads can still scope by project
// without a sheets lookup.
export async function cacheTakeoffInstances(projectId, instances) {
  await reconcileProjectScopedStore('takeoff_instances', projectId, instances);
}

export async function getCachedTakeoffInstancesForSheet(sheetId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'takeoff_instances');
  return all.filter((r) => r.sheet_id === Number(sheetId));
}

// Sheet ids with at least one cached take-off instance (drawing-list badge).
export async function getCachedTakeoffSheetIds(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'takeoff_instances');
  return new Set(all.filter((r) => r.project_id === Number(projectId)).map((r) => r.sheet_id));
}

// Neither documents nor document_folders carry project_id on the server row
// (both are already fetched via a project-scoped URL) - reconcileProjectScopedStore
// attaches it synthetically at write time, same as take-off instances above.
export async function cacheDocuments(projectId, docs) {
  await reconcileProjectScopedStore('documents', projectId, docs);
}

export async function getCachedDocuments(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'documents');
  return all.filter((r) => r.project_id === Number(projectId));
}

// Documents are keyed by their own (globally unique) id in the 'documents'
// store, so a single document can be looked up directly with no project_id
// needed - useful for document-view.js specifically, which only ever has
// documentId from the URL and would otherwise have no way to learn the
// project offline (its own project_id normally comes from the live
// metadata fetch, which is exactly what's failing in this code path).
export async function getCachedDocumentById(documentId) {
  const db = await openDb();
  return idbGet(db, 'documents', Number(documentId));
}

export async function cacheDocumentFolders(projectId, docFolders) {
  await reconcileProjectScopedStore('document_folders', projectId, docFolders);
}

export async function getCachedDocumentFolders(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'document_folders');
  return all.filter((r) => r.project_id === Number(projectId));
}

// The Flags page's list (sheet AND document flags, with sheet number /
// document name / author already resolved server-side) - kept as one meta
// row per project, replaced whole on every successful fetch, since that
// list is exactly what the page renders and is small.
export async function cacheFlags(projectId, flags) {
  const db = await openDb();
  await putMeta(db, `flags:${projectId}`, flags);
}

export async function getCachedFlags(projectId) {
  const db = await openDb();
  const row = await idbGet(db, 'meta', `flags:${projectId}`);
  return row ? row.value : null;
}

export async function ensureProjectCacheFresh(projectId, project = {}) {
  if (!project.created_at) return;
  const db = await openDb();
  const key = `project-created-at:${projectId}`;
  const row = await idbGet(db, 'meta', key);
  if (row && row.value && row.value !== project.created_at) {
    await deleteCachedProject(projectId);
  }
  const freshDb = await openDb();
  await putMeta(freshDb, key, project.created_at);
}

export async function syncProject(projectId, { onProgress } = {}) {
  const db = await openDb();
  const cursorKey = `sync-cursor:${projectId}`;
  const stateKey = `sync-state:${projectId}`;
  const cursorRow = await idbGet(db, 'meta', cursorKey);
  const since = cursorRow ? cursorRow.value : undefined;
  const previousSheets = await getCachedSheets(projectId);

  await putMeta(db, stateKey, { status: 'syncing', started_at: new Date().toISOString() });
  try {
    const cachedVersionIds = previousSheets.map((sheet) => sheet.current_version_id).filter(Boolean);
    const res = await fetch(`/api/projects/${projectId}/sync`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ since, cached_version_ids: cachedVersionIds }),
    });
    if (!res.ok) throw new Error(`Sync failed: ${res.status}`);
    const data = await res.json();

    // fetch() only rejects on a network-level failure - a 404/500 response
    // still resolves successfully, and .blob() on it would silently cache the
    // server's error JSON as if it were the real PDF/thumb/preview. Checking
    // res.ok here means a bad asset fails the sync loudly (surfaced as
    // "Offline - showing last synced data" client-side) instead of quietly
    // corrupting what's cached.
    function fetchBlob(url) {
      return fetch(url).then((r) => {
        if (!r.ok) throw new Error(`Failed to fetch ${url}: ${r.status}`);
        return r.blob();
      });
    }

    await refreshCachedSheetMetadata(projectId, data.current_sheets);

    const previouslyCachedVersionIds = new Set(previousSheets.map((sheet) => sheet.current_version_id));
    const sheetsToDownload = data.sheets.filter((sheet) => !previouslyCachedVersionIds.has(sheet.current_version.id));

    let done = 0;
    let failedCount = 0;
    if (onProgress && sheetsToDownload.length > 0) onProgress(done, sheetsToDownload.length);
    for (const sheet of sheetsToDownload) {
      // Per-sheet isolation matters a lot here: this had none before, so
      // one bad fetch (a transient network blip, a timeout on a large PDF)
      // threw straight out of the whole loop and silently left every sheet
      // AFTER it in the batch un-downloaded for the rest of this sync -
      // easy to miss since opening a sheet individually still works fine
      // while online (falls back to a live fetch), so nothing looked wrong
      // until actually going offline. A sheet that fails here never gets an
      // idbPut below, so it's naturally retried on the next sync (it won't
      // be in cached_version_ids, so the server includes it again) without
      // any special-cased retry logic needed.
      try {
        const cv = sheet.current_version;
        const [pdfBlob, thumbBlob, previewBlob] = await Promise.all([
          fetchBlob(cv.pdf_url),
          fetchBlob(cv.thumb_url),
          fetchBlob(cv.preview_url),
        ]);
        await writeAssetFile(`v${cv.id}_pdf`, pdfBlob);
        await writeAssetFile(`v${cv.id}_thumb`, thumbBlob);
        await writeAssetFile(`v${cv.id}_preview`, previewBlob);

        await idbPut(db, 'sheets', {
          id: `${projectId}:${sheet.id}`,
          project_id: Number(projectId),
          sheet_id: sheet.id,
          sheet_number: sheet.sheet_number,
          discipline: sheet.discipline,
          current_version_id: cv.id,
          current_revision_id: cv.revision_id,
          current_title: cv.title,
          current_pdf_path: cv.pdf_path,
          scale_feet_per_inch: sheet.scale_feet_per_inch,
          scale_zones: sheet.scale_zones || [],
        });
      } catch (err) {
        failedCount += 1;
      }
      done += 1;
      if (onProgress) onProgress(done, sheetsToDownload.length);
    }

    for (const m of data.markups) {
      await idbPut(db, 'markups', { ...m, project_id: Number(projectId) });
    }

    // Take-off items/assemblies/instances - separate endpoints, not part of
    // the main sync payload above (see takeoffProjectInstances.routes.js's
    // comment for why instances specifically needed a new project-wide
    // route). Wrapped in its own try/catch, deliberately isolated from the
    // rest of this function: these endpoints 403 for any user without
    // can_takeoff (view-only/non-takeoff viewers are common and expected),
    // and that must not fail the whole sync - sheets/markups already
    // succeeded above and should still count as synced.
    try {
      const [itemsRes, assembliesRes, instancesRes] = await Promise.all([
        fetch(`/api/projects/${projectId}/take-off-items`, { credentials: 'same-origin' }),
        fetch(`/api/projects/${projectId}/take-off-assemblies`, { credentials: 'same-origin' }),
        fetch(`/api/projects/${projectId}/take-off-instances`, { credentials: 'same-origin' }),
      ]);
      if (itemsRes.ok && assembliesRes.ok && instancesRes.ok) {
        const [{ items }, { assemblies }, { instances }] = await Promise.all([
          itemsRes.json(),
          assembliesRes.json(),
          instancesRes.json(),
        ]);
        await cacheTakeoffItems(projectId, items);
        await cacheTakeoffAssemblies(projectId, assemblies);
        await cacheTakeoffInstances(projectId, instances);
      }
    } catch (err) {
      // Take-off caching is best-effort - sheets/markups syncing
      // successfully is the part that must not be undermined by this.
    }

    // Flags list - best-effort like the take-offs above, so the Flags page
    // has something to show offline (see flags.js).
    try {
      const flagsRes = await fetch(`/api/projects/${projectId}/flags`, { credentials: 'same-origin' });
      if (flagsRes.ok) await cacheFlags(projectId, (await flagsRes.json()).flags);
    } catch (err) {
      // Flags caching is best-effort.
    }

    // Sheet link hotspots and this user's pinned details - best-effort too.
    try {
      await syncLinksAndPins(projectId, fetchBlob);
    } catch (err) {
      // The sheet viewer also caches these as each sheet is opened online.
    }

    // Documents (RFI/submittal/photo library) - same "best-effort, isolated
    // failure" treatment as take-offs above, though these endpoints don't
    // 403 for anyone with requireAuth - isolating this is still right in
    // case of a transient failure fetching/downloading a large photo
    // library specifically.
    try {
      const previousDocs = await getCachedDocuments(projectId);
      const previousDocVersionIds = new Set(previousDocs.map((d) => d.current_version_id).filter(Boolean));

      const [foldersRes, docsRes] = await Promise.all([
        fetch(`/api/projects/${projectId}/documents/folders`, { credentials: 'same-origin' }),
        fetch(`/api/projects/${projectId}/documents`, { credentials: 'same-origin' }),
      ]);
      if (foldersRes.ok && docsRes.ok) {
        const [{ folders: docFolders }, { documents: docs }] = await Promise.all([foldersRes.json(), docsRes.json()]);
        await cacheDocumentFolders(projectId, docFolders);
        await cacheDocuments(projectId, docs);

        const docsToDownload = docs.filter((d) => d.current_version_id && !previousDocVersionIds.has(d.current_version_id));
        for (const doc of docsToDownload) {
          try {
            const fileBlob = await fetchBlob(`/api/document-versions/${doc.current_version_id}/pdf`);
            await writeAssetFile(documentAssetKey(doc.current_version_id), fileBlob);
          } catch (err) {
            // One bad document file shouldn't abort the rest of the batch -
            // same reasoning as sheets failing loudly enough to surface in
            // the sync-status text (fetchBlob already throws on a non-ok
            // response) without corrupting what's already cached.
          }
        }

        // Clean up asset blobs no longer referenced by any current document
        // (deleted document, or a new version superseding the cached one) -
        // same two-pass reasoning as the sheets cleanup below.
        const currentDocVersionIds = new Set(docs.map((d) => d.current_version_id).filter(Boolean));
        for (const oldVersionId of previousDocVersionIds) {
          if (!currentDocVersionIds.has(oldVersionId)) await deleteAssetFile(documentAssetKey(oldVersionId));
        }
      }
    } catch (err) {
      // Document caching is best-effort - see the take-offs comment above.
    }

    const currentSheetIds = new Set((data.current_sheet_ids || []).map((id) => Number(id)));
    for (const old of previousSheets) {
      if (currentSheetIds.size > 0 && !currentSheetIds.has(Number(old.sheet_id))) {
        await deleteVersionAssets(old.current_version_id);
        await idbDelete(db, 'sheets', old.id);
      }
    }

    const currentSheets = await getCachedSheets(projectId);
    const currentVersionIds = new Set(currentSheets.map((sheet) => sheet.current_version_id));
    for (const old of previousSheets) {
      if (!currentVersionIds.has(old.current_version_id)) await deleteVersionAssets(old.current_version_id);
    }

    await putMeta(db, cursorKey, data.since);
    await putMeta(db, stateKey, { status: 'synced', last_success_at: new Date().toISOString(), since: data.since });
    return {
      sheetCount: sheetsToDownload.length - failedCount,
      failedSheetCount: failedCount,
      markupCount: data.markups.length,
      since: data.since,
    };
  } catch (err) {
    await putMeta(db, stateKey, { status: 'error', last_error_at: new Date().toISOString(), message: err.message });
    throw err;
  }
}

export async function getCachedSheets(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'sheets');
  return all.filter((s) => s.project_id === Number(projectId));
}

export async function getCachedMarkupsForSheet(sheetId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'markups');
  return all.filter((m) => m.sheet_id === Number(sheetId));
}

export async function getLastSyncTime(projectId) {
  const db = await openDb();
  const row = await idbGet(db, 'meta', `sync-cursor:${projectId}`);
  return row ? row.value : null;
}

export async function deleteCachedProject(projectId) {
  const db = await openDb();
  const [sheets, markups] = await Promise.all([getCachedSheets(projectId), getCachedMarkupsForSheetProject(projectId)]);
  const versionIds = [...new Set(sheets.map((sheet) => sheet.current_version_id).filter(Boolean))];
  await Promise.all(versionIds.map(deleteVersionAssets));
  await deleteCachedLinks(projectId, sheets.map((sheet) => sheet.sheet_id));
  await Promise.all(sheets.map((sheet) => idbDelete(db, 'sheets', sheet.id)));
  await Promise.all(markups.map((markup) => idbDelete(db, 'markups', markup.id)));
  await Promise.all([
    idbDelete(db, 'meta', `sync-cursor:${projectId}`),
    idbDelete(db, 'meta', `sync-state:${projectId}`),
    idbDelete(db, 'meta', `project-created-at:${projectId}`),
    idbDelete(db, 'meta', `flags:${projectId}`),
  ]);
}

async function getCachedMarkupsForSheetProject(projectId) {
  const db = await openDb();
  const all = await idbGetAll(db, 'markups');
  return all.filter((m) => m.project_id === Number(projectId));
}

export async function getProjectSyncInfo(projectId, project = {}) {
  const db = await openDb();
  const [cursorRow, stateRow, cachedSheets] = await Promise.all([
    idbGet(db, 'meta', `sync-cursor:${projectId}`),
    idbGet(db, 'meta', `sync-state:${projectId}`),
    getCachedSheets(projectId),
  ]);
  const lastSync = cursorRow ? cursorRow.value : null;
  const latestPublished = project.latest_published_at || null;
  const currentSheetCount = Number(project.current_sheet_count || 0);
  const cachedSheetCount = cachedSheets.length;
  const state = stateRow ? stateRow.value : null;
  let status = 'not-synced';
  if (state && state.status === 'syncing') status = 'syncing';
  // state is overwritten on every attempt (see syncProject's try/catch), so
  // 'error' here always means the MOST RECENT attempt failed - regardless
  // of whether an earlier attempt (reflected in lastSync) ever succeeded.
  // Surfacing this distinctly (not just falling through to the generic
  // not-synced/needs-sync text below) is what actually makes a real
  // failure diagnosable from the UI instead of looking identical to
  // "just hasn't synced yet".
  else if (state && state.status === 'error') status = 'error';
  else if (currentSheetCount === 0) status = 'empty';
  else if (!lastSync || cachedSheetCount === 0) status = 'not-synced';
  else if (latestPublished && lastSync < latestPublished) status = 'needs-sync';
  else if (cachedSheetCount < currentSheetCount) status = 'needs-sync';
  else status = 'synced';
  return { status, lastSync, latestPublished, currentSheetCount, cachedSheetCount, state };
}

// kind: 'pdf' | 'thumb' | 'preview'. Returns a File (Blob) or null if not cached.
export async function getCachedAsset(versionId, kind) {
  return readAssetFile(`v${versionId}_${kind}`);
}

// Distinct 'docv' prefix, not 'v' - sheet_versions.id and document_versions.id
// are separate auto-increment PKs that can easily collide on a small
// project, and both would otherwise land in the same 'assets'/OPFS store.
// One blob per document version (unlike sheets' pdf/thumb/preview trio) -
// the document store has no separate pre-generated thumbnail, the "thumb"
// shown in documents.js's table for a photo document is just this same
// file (see documents.js's is_image thumbnail rendering).
function documentAssetKey(versionId) {
  return `docv${versionId}`;
}

export async function getCachedDocumentAsset(versionId) {
  return readAssetFile(documentAssetKey(versionId));
}

// ---------- Sheet links and pinned details (see pinnedDetails.js) ----------
// One meta row per sheet: {user_id, version_id, links, lost}. Pins are
// personal, so readers must check user_id before showing them.
const linkKey = (projectId, sheetId) => `links:${projectId}:${sheetId}`;

export async function cacheSheetLinks(projectId, sheetId, entry) {
  const db = await openDb();
  await putMeta(db, linkKey(projectId, sheetId), entry);
}

export async function getCachedSheetLinks(projectId, sheetId) {
  const db = await openDb();
  const row = await idbGet(db, 'meta', linkKey(projectId, sheetId));
  return row ? row.value : null;
}

export async function cachePinImage(imageKey, blob) {
  await writeAssetFile(imageKey, blob);
}

export async function getCachedPinImage(imageKey) {
  return readAssetFile(imageKey);
}

async function syncLinksAndPins(projectId, fetchBlob) {
  const res = await fetch(`/api/projects/${projectId}/link-pins/bundle`, { credentials: 'same-origin' });
  if (!res.ok) return;
  const { user_id: userId, sheets } = await res.json();
  const pins = new Map();
  for (const sheet of sheets) {
    await cacheSheetLinks(projectId, sheet.sheet_id, { user_id: userId, version_id: sheet.version_id, links: sheet.links, lost: sheet.lost });
    for (const pin of [...sheet.links.map((l) => l.pin).filter(Boolean), ...sheet.lost]) pins.set(pin.image_key, pin);
  }

  const db = await openDb();
  const listKey = `pin-images:${projectId}`;
  const row = await idbGet(db, 'meta', listKey);
  for (const key of row ? row.value : []) {
    if (!pins.has(key)) await deleteAssetFile(key);
  }
  await putMeta(db, listKey, [...pins.keys()]);
  for (const pin of pins.values()) {
    if (await readAssetFile(pin.image_key)) continue;
    try {
      await writeAssetFile(pin.image_key, await fetchBlob(pin.image_url));
    } catch (err) {
      // Retried on the next sync, since it still isn't cached.
    }
  }
}

async function deleteCachedLinks(projectId, sheetIds) {
  const db = await openDb();
  const listKey = `pin-images:${projectId}`;
  const row = await idbGet(db, 'meta', listKey);
  for (const key of row ? row.value : []) await deleteAssetFile(key);
  await Promise.all([listKey, ...sheetIds.map((id) => linkKey(projectId, id))].map((key) => idbDelete(db, 'meta', key)));
}

// ---------- Pinned reference pane images (see sheet.js) ----------
export async function putPaneImage(id, blob) {
  const db = await openDb();
  await idbPut(db, 'pane_images', { id, blob });
}

export async function getPaneImage(id) {
  const db = await openDb();
  const row = await idbGet(db, 'pane_images', id);
  return row ? row.blob : null;
}

export async function deletePaneImage(id) {
  const db = await openDb();
  await idbDelete(db, 'pane_images', id);
}

// ---------- Photo outbox (see photoOutbox.js) ----------
export async function addOutboxPhoto(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photo_outbox', 'readwrite');
    const req = tx.objectStore('photo_outbox').add(entry);
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
  });
}

// Oldest first (autoIncrement ids) - upload order matters, since a pin's
// first queued photo creates the document the later ones get added to.
export async function getOutboxPhotos() {
  const db = await openDb();
  const all = await idbGetAll(db, 'photo_outbox');
  return all.sort((a, b) => a.id - b.id);
}

export async function putOutboxPhoto(entry) {
  const db = await openDb();
  await idbPut(db, 'photo_outbox', entry);
}

export async function deleteOutboxPhoto(id) {
  const db = await openDb();
  await idbDelete(db, 'photo_outbox', id);
}

// Keeps the offline copy of one markup current after the outbox creates or
// links it, so it doesn't vanish (or show stale) if the device goes offline
// again before the next full sync.
export async function cacheMarkup(projectId, markup) {
  if (!markup || !markup.sheet_id) return;
  const db = await openDb();
  await idbPut(db, 'markups', { ...markup, project_id: Number(projectId) });
}
