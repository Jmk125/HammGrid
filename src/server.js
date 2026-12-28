const config = require('./config');
const express = require('express');
const session = require('express-session');
const path = require('path');
const db = require('./db');
const SqliteSessionStore = require('./db/sessionStore');
const authRoutes = require('./routes/auth.routes');
const usersRoutes = require('./routes/users.routes');
const adminRoutes = require('./routes/admin.routes');
const projectsRoutes = require('./routes/projects.routes');
const revisionsRoutes = require('./routes/revisions.routes');
const stagedSheetsRoutes = require('./routes/stagedSheets.routes');
const sheetsRoutes = require('./routes/sheets.routes');
const sheetVersionsRoutes = require('./routes/sheetVersions.routes');
const documentsRoutes = require('./routes/documents.routes');
const documentFilesRoutes = require('./routes/documentFiles.routes');
const documentVersionsRoutes = require('./routes/documentVersions.routes');
const documentFoldersRoutes = require('./routes/documentFolders.routes');
const markupsRoutes = require('./routes/markups.routes');
const documentMarkupsRoutes = require('./routes/documentMarkups.routes');
const sheetLinksRoutes = require('./routes/sheetLinks.routes');
const projectSheetLinksRoutes = require('./routes/projectSheetLinks.routes');
const projectSheetTextRoutes = require('./routes/projectSheetText.routes');
const takeoffItemsRoutes = require('./routes/takeoffItems.routes');
const takeoffItemsSearchRoutes = require('./routes/takeoffItemsSearch.routes');
const takeoffCompareRoutes = require('./routes/takeoffCompare.routes');
const takeoffInstancesRoutes = require('./routes/takeoffInstances.routes');
const takeoffProjectInstancesRoutes = require('./routes/takeoffProjectInstances.routes');
const takeoffInstanceByIdRoutes = require('./routes/takeoffInstanceById.routes');
const takeoffTemplatesRoutes = require('./routes/takeoffTemplates.routes');
const takeoffFoldersRoutes = require('./routes/takeoffFolders.routes');
const takeoffTemplateFoldersRoutes = require('./routes/takeoffTemplateFolders.routes');
const scaleZonesRoutes = require('./routes/scaleZones.routes');
const takeoffAlternatesRoutes = require('./routes/takeoffAlternates.routes');
const takeoffAssemblyTemplatesRoutes = require('./routes/takeoffAssemblyTemplates.routes');
const takeoffAssembliesRoutes = require('./routes/takeoffAssemblies.routes');
const schedulesRoutes = require('./routes/schedules.routes');
const markupByIdRoutes = require('./routes/markupById.routes');
const flagsRoutes = require('./routes/flags.routes');
const flagsCombinedRoutes = require('./routes/flagsCombined.routes');
const syncRoutes = require('./routes/sync.routes');
const sharesRoutes = require('./routes/shares.routes');
const shareAccessRoutes = require('./routes/shareAccess.routes');
const exportsRoutes = require('./routes/exports.routes');
const activityRoutes = require('./routes/activity.routes');
const compositesRoutes = require('./routes/composites.routes');
const compositeFragmentsRoutes = require('./routes/compositeFragments.routes');
const importsRoutes = require('./routes/imports.routes');
const { cleanupStaleImports } = require('./lib/importers');
const https = require('https');
const fs = require('fs');

const app = express();

// Default 100kb is too tight for the take-off legend export payload (sheet
// pane's POST /api/sheet-versions/:id/download) - a logistics plan with a
// few dozen area/perimeter take-offs, each with a real vertex count, adds up
// fast. Every other route's body is tiny by comparison, so a generous cap
// here costs nothing.
app.use(express.json({ limit: '5mb' }));
app.use(
  session({
    store: new SqliteSessionStore(db),
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
    },
  })
);

app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/projects', projectsRoutes);
app.use('/api/imports', importsRoutes);
app.use('/api/projects/:projectId/revisions', revisionsRoutes);
app.use('/api/staged-sheets', stagedSheetsRoutes);
app.use('/api/projects/:projectId/sheets', sheetsRoutes);
app.use('/api/projects/:projectId/sheets/:sheetId/links', sheetLinksRoutes);
app.use('/api/projects/:projectId/sheet-links', projectSheetLinksRoutes);
app.use('/api/projects/:projectId/sheet-text', projectSheetTextRoutes);
app.use('/api/projects/:projectId/link-pins', require('./routes/linkPins.routes'));
app.use('/api/projects/:projectId/take-off-items', takeoffItemsRoutes);
app.use('/api/projects/:projectId/take-off-alternates', takeoffAlternatesRoutes);
app.use('/api/projects/:projectId/take-off-compare', takeoffCompareRoutes);
app.use('/api/projects/:projectId/sheets/:sheetId/take-off-instances', takeoffInstancesRoutes);
app.use('/api/projects/:projectId/take-off-instances', takeoffProjectInstancesRoutes);
app.use('/api/projects/:projectId/sheets/:sheetId/scale-zones', scaleZonesRoutes);
app.use('/api/take-off-instances', takeoffInstanceByIdRoutes);
app.use('/api/take-off-items', takeoffItemsSearchRoutes);
app.use('/api/take-off-templates', takeoffTemplatesRoutes);
app.use('/api/projects/:projectId/take-off-folders', takeoffFoldersRoutes);
app.use('/api/take-off-template-folders', takeoffTemplateFoldersRoutes);
app.use('/api/take-off-assembly-templates', takeoffAssemblyTemplatesRoutes);
app.use('/api/projects/:projectId/take-off-assemblies', takeoffAssembliesRoutes);
app.use('/api/projects/:projectId/schedules', schedulesRoutes);
app.use('/api/projects/:projectId/earthwork', require('./routes/earthwork.routes'));
app.use('/api/sheet-versions', sheetVersionsRoutes);
app.use('/api/projects/:projectId/documents', documentsRoutes);
app.use('/api/documents', documentFilesRoutes);
app.use('/api/document-versions', documentVersionsRoutes);
app.use('/api/document-folders', documentFoldersRoutes);
app.use('/api/sheets/:sheetId/markups', markupsRoutes);
app.use('/api/documents/:documentId/markups', documentMarkupsRoutes);
app.use('/api/markups', markupByIdRoutes);
app.use('/api/projects/:projectId/flags', flagsRoutes);
app.use('/api/flags/combined', flagsCombinedRoutes);
app.use('/api/projects/:projectId/sync', syncRoutes);
app.use('/api/projects/:projectId/shares', sharesRoutes);
app.use('/api/share', shareAccessRoutes);
app.use('/api/projects/:projectId/export', exportsRoutes);
app.use('/api/projects/:projectId/activity', activityRoutes);
app.use('/api/projects/:projectId/composites', compositesRoutes);
app.use('/api/projects/:projectId/sheets/:sheetId/composite-fragments', compositeFragmentsRoutes);

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  // A client that disconnects mid-request (closes the tab, navigates away,
  // or a flaky network) while a large PDF is still uploading is routine, not
  // exceptional - multer correctly forwards that as an error here rather
  // than throwing. But the connection is already gone by the time we get
  // it, so writing a response to it can itself throw (e.g. attempting to
  // .end() an already-destroyed socket) - Express's own default error
  // handler explicitly guards against this same case. Skipping the response
  // (and the try/catch below as a second layer of defense) is what actually
  // stops one aborted upload from crashing the whole server for everyone
  // else in the field.
  console.error(err);
  if (res.headersSent || res.destroyed) return next(err);
  try {
    res.status(500).json({ error: 'Internal server error' });
  } catch (writeErr) {
    console.error('Failed to write error response (connection likely already closed):', writeErr);
  }
});

// Last-resort safety net: an uncaught exception or unhandled rejection
// anywhere in the process must never take the whole server down - this is
// shared infrastructure for a live field team (per CLAUDE.md), not a
// single-user script, so "one bad request crashes it for everyone" is the
// worst possible failure mode. Route-level fixes (like the error handler
// above) are still the right first line of defense since they can respond
// to the actual request; this only catches whatever slips past that.
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (server staying up):', err);
});
process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection (server staying up):', err);
});

// "Import from..." conversions the user walked away from (never imported or
// cancelled) - see lib/importers/index.js.
const staleImports = cleanupStaleImports();
if (staleImports) console.log(`Removed ${staleImports} stale import staging folder(s)`);

const httpsOptions = {
  key: fs.readFileSync(config.tlsKeyPath),
  cert: fs.readFileSync(config.tlsCertPath),
};

// No host passed to listen() - binds all interfaces, same as the previous
// app.listen(config.port) did. The printed URL is just informational (uses
// the LAN IP the current cert was actually issued for, not necessarily the
// only address it's reachable on) - see config.js if that cert ever moves
// to a different host/IP.
https.createServer(httpsOptions, app).listen(config.port, () => {
  console.log(`Drawing app server listening on https://10.0.30.50:${config.port}`);
  require('./lib/documentThumbs').backfillThumbs();
});
