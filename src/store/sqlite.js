// Loads node:sqlite and proves that its bundled SQLite has FTS5. Node 22.5 to
// 22.12 need --experimental-sqlite (bin/engram.js adds it), and the SQLite in
// some of those releases (22.5.1 for one) was built without FTS5.

export class StorageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StorageError';
  }
}

let cached;

/** The node:sqlite module, or null when this Node has none. */
export async function loadSqlite() {
  if (cached !== undefined) return cached;
  try {
    cached = await import('node:sqlite');
  } catch {
    cached = null;
  }
  return cached;
}

export function sqliteMissingMessage(version = process.versions.node) {
  return `node:sqlite is not available in Node ${version}. engram needs Node 22.5 or newer; on 22.5 to 22.12 run it through bin/engram.js, which adds --experimental-sqlite, or set NODE_OPTIONS=--experimental-sqlite.`;
}

export function fts5MissingMessage(sqliteVersion, version = process.versions.node) {
  return `The SQLite ${sqliteVersion} bundled with Node ${version} has no FTS5 module, and engram needs FTS5 for keyword search. Use Node 22.16 or newer, the first 22.x release whose SQLite has FTS5, then run "engram doctor".`;
}

/**
 * Create a throwaway FTS5 table. Throws StorageError with the fix when FTS5 is missing.
 * @returns {{sqliteVersion: string}}
 */
export function checkFts5(db, version = process.versions.node) {
  const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
  try {
    db.exec('CREATE VIRTUAL TABLE temp.engram_fts5_probe USING fts5(x); DROP TABLE temp.engram_fts5_probe;');
  } catch (err) {
    if (/no such module: fts5/i.test(err.message)) throw new StorageError(fts5MissingMessage(sqliteVersion, version));
    throw err;
  }
  return { sqliteVersion };
}
