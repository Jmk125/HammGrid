// Safe, consistent snapshot of the live SQLite database.
// Uses SQLite's online backup API, so it is safe to run while the server is
// running (unlike copying app.db / app.db-wal by hand).
//
// Usage (from the project root):  node src/scripts/backup-db.js <dest-file>
// Normally called by backup.bat, not directly.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const config = require('../config');

const dest = process.argv[2];
if (!dest) {
  console.error('Usage: node src/scripts/backup-db.js <dest-file>');
  process.exit(1);
}

const src = path.resolve(config.dbPath);
if (!fs.existsSync(src)) {
  console.error(`Database not found: ${src}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });

const db = new Database(src, { fileMustExist: true });
db.backup(path.resolve(dest))
  .then(() => {
    db.close();
    const kb = Math.round(fs.statSync(dest).size / 1024);
    console.log(`Database backed up: ${dest} (${kb} KB)`);
  })
  .catch((err) => {
    db.close();
    console.error('Database backup FAILED:', err.message);
    process.exit(1);
  });
