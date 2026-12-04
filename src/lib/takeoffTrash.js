const db = require('../db');

// Recently deleted take-off instances, kept so the sheet viewer's Undo can put
// a row back exactly as it was (same id, author, date and PlanSwift link).
// In memory on purpose: undo history is per page session, and a server restart
// just means those deletes can no longer be undone.
const LIMIT = 5000;
const trash = new Map(); // id -> full row

function stash(row) {
  trash.delete(row.id);
  trash.set(row.id, row);
  if (trash.size > LIMIT) trash.delete(trash.keys().next().value);
}

function peek(id) {
  return trash.get(Number(id));
}

function restore(id) {
  const row = trash.get(Number(id));
  const columns = Object.keys(row); // our own column names, straight from SELECT *
  db.prepare(
    `INSERT INTO take_off_instances (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`
  ).run(row);
  trash.delete(row.id);
}

module.exports = { stash, peek, restore };
