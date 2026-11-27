// The one SQLite file. Every query that returns notes or events filters by
// project inside the same statement (ADR 0003). All writes that belong together
// run in one transaction.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { loadSqlite, checkFts5, StorageError, sqliteMissingMessage } from './sqlite.js';
import { toBlob, fromBlob } from '../search/vector.js';

export const SCHEMA_VERSION = 1;
export const BUSY_TIMEOUT_MS = 5000;

/** SQLITE_BUSY (5) or SQLITE_LOCKED (6), including their extended codes. */
export function isBusy(err) {
  if (!err) return false;
  const code = typeof err.errcode === 'number' ? err.errcode & 0xff : null;
  return code === 5 || code === 6 || /database is locked|database table is locked|SQLITE_BUSY/i.test(String(err.message));
}

const openFiles = new Set();
/** Paths of database files this process has open. Tests use it to find leaked handles. */
export function openDatabaseFiles() {
  return [...openFiles];
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, ms);
}

/**
 * Run a synchronous SQLite step again when another process holds the lock past
 * the busy timeout, or when SQLite returns BUSY without waiting (WAL snapshot
 * upgrades, recovery). Backoff 50 ms doubling to 800 ms, at most 7 tries.
 */
export function retryBusy(fn, { tries = 7, sleep = sleepSync } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusy(err) || i >= tries - 1) throw err;
      sleep(Math.min(800, 50 * 2 ** i) + Math.floor(Math.random() * 25));
    }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY CHECK (length(id) = 16),
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL CHECK (length(session_key) BETWEEN 1 AND 128),
  started_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  ended_at TEXT,
  source TEXT,
  summarized INTEGER NOT NULL DEFAULT 0 CHECK (summarized IN (0, 1)),
  UNIQUE (project_id, session_key)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tool', 'prompt')),
  tool TEXT,
  at TEXT NOT NULL,
  hash TEXT NOT NULL,
  raw BLOB NOT NULL,
  raw_chars INTEGER NOT NULL,
  raw_tokens INTEGER NOT NULL,
  seen INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  redactions INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1))
);
CREATE INDEX IF NOT EXISTS events_project_hash ON events(project_id, hash, at);
CREATE INDEX IF NOT EXISTS events_status ON events(status, id);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
  event_id INTEGER UNIQUE REFERENCES events(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('tool', 'prompt', 'session')),
  at TEXT NOT NULL,
  tool TEXT,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body TEXT NOT NULL CHECK (length(body) <= 2000),
  files TEXT NOT NULL DEFAULT '[]',
  decisions TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'partial', 'unknown')),
  importance INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 3),
  source TEXT NOT NULL CHECK (source IN ('heuristic', 'model', 'imported')),
  model TEXT,
  prompt_version TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  note_tokens INTEGER NOT NULL,
  origin TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, origin)
);
CREATE INDEX IF NOT EXISTS notes_project_at ON notes(project_id, at);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(title, body, files, tags, tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, body, files, tags) VALUES (new.id, new.title, new.body || ' ' || new.decisions, new.files, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE OF title, body, decisions, files, tags ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = old.id;
  INSERT INTO notes_fts(rowid, title, body, files, tags) VALUES (new.id, new.title, new.body || ' ' || new.decisions, new.files, new.tags);
END;
CREATE TABLE IF NOT EXISTS vectors (
  note_id INTEGER PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL CHECK (dim > 0),
  vec BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;

const iso = (t) => new Date(t).toISOString();
const json = (v) => JSON.stringify(v ?? []);
const parseList = (s) => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

function noteFromRow(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    projectId: r.project_id,
    sessionKey: r.session_key ?? null,
    eventId: r.event_id === null || r.event_id === undefined ? null : Number(r.event_id),
    kind: r.kind,
    at: r.at,
    tool: r.tool ?? null,
    title: r.title,
    body: r.body,
    files: parseList(r.files),
    decisions: parseList(r.decisions),
    tags: parseList(r.tags),
    outcome: r.outcome,
    importance: Number(r.importance),
    source: r.source,
    model: r.model ?? null,
    promptVersion: r.prompt_version ?? null,
    flags: parseList(r.flags),
    noteTokens: Number(r.note_tokens),
    rawTokens: r.raw_tokens === null || r.raw_tokens === undefined ? null : Number(r.raw_tokens),
    updatedAt: r.updated_at,
  };
}

const NOTE_SELECT = `SELECT n.*, s.session_key, e.raw_tokens FROM notes n
  LEFT JOIN sessions s ON s.id = n.session_id
  LEFT JOIN events e ON e.id = n.event_id`;

function placeholders(n) {
  return new Array(n).fill('?').join(',');
}

/**
 * Open (and create) the database. Throws StorageError with a fix hint when
 * node:sqlite or FTS5 is missing.
 * @param {string} file path, or ':memory:'
 */
export async function openStore(file, { sqlite } = {}) {
  const mod = sqlite ?? (await loadSqlite());
  if (!mod) throw new StorageError(sqliteMissingMessage());
  const memory = file === ':memory:';
  if (!memory) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
  }
  const db = new mod.DatabaseSync(file);
  let info;
  try {
    // The busy timeout comes first: every later statement may meet a lock held
    // by a hook or the worker in another process.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`);
    info = checkFts5(db);
    if (!memory) {
      const mode = retryBusy(() => db.prepare('PRAGMA journal_mode').get());
      if (String(Object.values(mode)[0]).toLowerCase() !== 'wal') retryBusy(() => db.exec('PRAGMA journal_mode = WAL'));
      db.exec('PRAGMA synchronous = NORMAL;');
    }
    const hasMeta = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const v = hasMeta ? db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() : null;
    if (v && Number(v.value) > SCHEMA_VERSION) throw new StorageError(`the database was written by a newer engram (schema ${v.value}); upgrade engram`);
    if (!v || Number(v.value) < SCHEMA_VERSION) {
      // Only a new or older file runs DDL, inside one write transaction.
      retryBusy(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(SCHEMA);
          db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA_VERSION));
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw err;
        }
      });
    }
  } catch (err) {
    db.close();
    throw err;
  }
  if (!memory) openFiles.add(file);
  return createStore(db, { file, sqliteVersion: info.sqliteVersion });
}

function createStore(db, { file, sqliteVersion }) {
  const st = new Map();
  // Every statement runs through retryBusy, so a lock held by another
  // process (a hook, the worker, the CLI) delays a call instead of failing it.
  const q = (sql) => {
    let s = st.get(sql);
    if (!s) {
      const raw = db.prepare(sql);
      s = {
        run: (...a) => (inTx ? raw.run(...a) : retryBusy(() => raw.run(...a))),
        get: (...a) => (inTx ? raw.get(...a) : retryBusy(() => raw.get(...a))),
        all: (...a) => (inTx ? raw.all(...a) : retryBusy(() => raw.all(...a))),
      };
      st.set(sql, s);
    }
    return s;
  };
  let inTx = false;

  /** One write transaction. On BUSY the whole transaction is rolled back and run again. */
  function tx(fn) {
    if (inTx) return fn();
    return retryBusy(() => {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      } finally {
        inTx = false;
      }
    });
  }

  const store = {
    file,
    sqliteVersion,
    tx,

    ensureProject(id, projectPath, at = Date.now()) {
      q('INSERT INTO projects(id, path, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING').run(id, projectPath, iso(at));
      return id;
    },

    projects() {
      return q('SELECT id, path, created_at FROM projects ORDER BY path').all().map((r) => ({ id: r.id, path: r.path, createdAt: r.created_at }));
    },

    projectByPath(p) {
      const r = q('SELECT id, path FROM projects WHERE path = ?').get(p);
      return r ? { id: r.id, path: r.path } : null;
    },

    /** Session row id for (project, key), created on first use. */
    ensureSession(projectId, key, at = Date.now(), source = null) {
      const t = iso(at);
      q(`INSERT INTO sessions(project_id, session_key, started_at, last_at, source) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, session_key) DO UPDATE SET last_at = excluded.last_at`).run(projectId, key, t, t, source);
      return Number(q('SELECT id FROM sessions WHERE project_id = ? AND session_key = ?').get(projectId, key).id);
    },

    endSession(projectId, key, at = Date.now()) {
      const id = store.ensureSession(projectId, key, at);
      q('UPDATE sessions SET ended_at = ?, summarized = 0 WHERE id = ?').run(iso(at), id);
      return id;
    },

    /** Earlier event with the same hash inside the window, for the no op operation. */
    findDuplicate(projectId, hash, sinceMs) {
      const r = q('SELECT id FROM events WHERE project_id = ? AND hash = ? AND at >= ? ORDER BY id DESC LIMIT 1').get(projectId, hash, iso(sinceMs));
      return r ? Number(r.id) : null;
    },

    bumpSeen(eventId) {
      q('UPDATE events SET seen = seen + 1 WHERE id = ?').run(eventId);
    },

    /** Insert an event and its first (heuristic) note in one transaction. */
    insertEventWithNote(ev, note) {
      return tx(() => {
        const raw = gzipSync(Buffer.from(ev.rawJson, 'utf8'));
        const r = q(
          `INSERT INTO events(project_id, session_id, kind, tool, at, hash, raw, raw_chars, raw_tokens, status, redactions, flagged)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(ev.projectId, ev.sessionId, ev.kind, ev.tool ?? null, iso(ev.at), ev.hash, raw, ev.rawJson.length, ev.rawTokens, ev.status, ev.redactions ?? 0, ev.flagged ? 1 : 0);
        const eventId = Number(r.lastInsertRowid);
        const noteId = insertNote({ ...note, projectId: ev.projectId, sessionId: ev.sessionId, eventId, at: ev.at, tool: ev.tool ?? null });
        return { eventId, noteId };
      });
    },

    insertNote(note) {
      return insertNote(note);
    },

    /** Replace the note of an event (heuristic to model). Its vector is dropped, the text changed. */
    replaceEventNote(eventId, note) {
      return tx(() => {
        const cur = q('SELECT id FROM notes WHERE event_id = ?').get(eventId);
        if (!cur) return null;
        const id = Number(cur.id);
        q(
          `UPDATE notes SET title = ?, body = ?, files = ?, decisions = ?, tags = ?, outcome = ?, importance = ?, source = ?, model = ?,
           prompt_version = ?, flags = ?, note_tokens = ?, updated_at = ? WHERE id = ?`,
        ).run(note.title, note.body, json(note.files), json(note.decisions), json(note.tags), note.outcome, note.importance, note.source, note.model ?? null, note.promptVersion ?? null, json(note.flags), note.noteTokens, iso(Date.now()), id);
        q('DELETE FROM vectors WHERE note_id = ?').run(id);
        q("UPDATE events SET status = 'done' WHERE id = ?").run(eventId);
        return id;
      });
    },

    setEventStatus(eventId, status, { attempt = false } = {}) {
      q(`UPDATE events SET status = ?, attempts = attempts + ? WHERE id = ?`).run(status, attempt ? 1 : 0, eventId);
    },

    /** Pending events, oldest first, any project. */
    pendingEvents(limit = 64, maxAttempts = 3) {
      return q(
        `SELECT e.id, e.project_id, e.session_id, e.kind, e.tool, e.at, e.raw, e.raw_chars, e.attempts, e.flagged FROM events e
         WHERE e.status = 'pending' AND e.attempts < ? ORDER BY e.id LIMIT ?`,
      )
        .all(maxAttempts, limit)
        .map((r) => ({
          id: Number(r.id),
          projectId: r.project_id,
          sessionId: Number(r.session_id),
          kind: r.kind,
          tool: r.tool,
          at: r.at,
          rawChars: Number(r.raw_chars),
          attempts: Number(r.attempts),
          flagged: Number(r.flagged) === 1,
          raw: JSON.parse(gunzipSync(Buffer.from(r.raw)).toString('utf8')),
        }));
    },

    counts(projectId = null) {
      const where = projectId ? 'WHERE project_id = ?' : '';
      const args = projectId ? [projectId] : [];
      const one = (sql) => Number(q(sql).get(...args).c);
      return {
        notes: one(`SELECT count(*) c FROM notes ${where}`),
        events: one(`SELECT count(*) c FROM events ${where}`),
        sessions: one(`SELECT count(*) c FROM sessions ${where}`),
        pending: one(`SELECT count(*) c FROM events ${where ? `${where} AND` : 'WHERE'} status = 'pending'`),
        failed: one(`SELECT count(*) c FROM events ${where ? `${where} AND` : 'WHERE'} status = 'failed'`),
      };
    },

    /** Raw event JSON for an event inside the project. */
    eventRaw(projectId, eventId) {
      const r = projectId
        ? q('SELECT raw, raw_chars, seen, redactions FROM events WHERE id = ? AND project_id = ?').get(eventId, projectId)
        : q('SELECT raw, raw_chars, seen, redactions FROM events WHERE id = ?').get(eventId);
      if (!r) return null;
      return { raw: JSON.parse(gunzipSync(Buffer.from(r.raw)).toString('utf8')), rawChars: Number(r.raw_chars), seen: Number(r.seen), redactions: Number(r.redactions) };
    },

    getNote(id, projectId = null) {
      const r = projectId ? q(`${NOTE_SELECT} WHERE n.id = ? AND n.project_id = ?`).get(id, projectId) : q(`${NOTE_SELECT} WHERE n.id = ?`).get(id);
      return noteFromRow(r);
    },

    /** Notes by id in the given order. */
    getNotes(ids) {
      if (!ids.length) return [];
      const rows = q(`${NOTE_SELECT} WHERE n.id IN (${placeholders(ids.length)})`).all(...ids);
      const byId = new Map(rows.map((r) => [Number(r.id), noteFromRow(r)]));
      return ids.map((id) => byId.get(id)).filter(Boolean);
    },

    noteTimes(ids) {
      if (!ids.length) return new Map();
      return new Map(q(`SELECT id, at FROM notes WHERE id IN (${placeholders(ids.length)})`).all(...ids).map((r) => [Number(r.id), r.at]));
    },

    /** FTS5 bm25 search, project filter inside the statement. */
    ftsSearch(projectId, match, limit = 50) {
      const sql = `SELECT n.id, bm25(notes_fts, 4.0, 1.0, 2.0, 2.0) AS score FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
        WHERE notes_fts MATCH ? ${projectId ? 'AND n.project_id = ?' : ''} ORDER BY score, n.id DESC LIMIT ?`;
      const args = projectId ? [match, projectId, limit] : [match, limit];
      return q(sql).all(...args).map((r) => ({ id: Number(r.id), score: Number(r.score) }));
    },

    /** Every vector of one embedding model in the project, decoded. */
    vectors(projectId, model) {
      const sql = `SELECT v.note_id, v.vec FROM vectors v JOIN notes n ON n.id = v.note_id WHERE v.model = ? ${projectId ? 'AND n.project_id = ?' : ''}`;
      const args = projectId ? [model, projectId] : [model];
      return q(sql).all(...args).map((r) => ({ id: Number(r.note_id), vec: fromBlob(r.vec) }));
    },

    notesWithoutVector(model, limit = 64) {
      return q(
        `SELECT n.id, n.title, n.body, n.files, n.decisions, n.tags FROM notes n LEFT JOIN vectors v ON v.note_id = n.id AND v.model = ?
         WHERE v.note_id IS NULL ORDER BY n.id LIMIT ?`,
      )
        .all(model, limit)
        .map((r) => ({ id: Number(r.id), title: r.title, body: r.body, files: parseList(r.files), decisions: parseList(r.decisions), tags: parseList(r.tags) }));
    },

    putVector(noteId, model, vec) {
      q('INSERT INTO vectors(note_id, model, dim, vec) VALUES (?, ?, ?, ?) ON CONFLICT(note_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vec = excluded.vec').run(
        noteId,
        model,
        vec.length,
        toBlob(vec),
      );
    },

    vectorStats(projectId = null) {
      const sql = `SELECT v.model, v.dim, count(*) c FROM vectors v JOIN notes n ON n.id = v.note_id ${projectId ? 'WHERE n.project_id = ?' : ''} GROUP BY v.model, v.dim`;
      return q(sql)
        .all(...(projectId ? [projectId] : []))
        .map((r) => ({ model: r.model, dim: Number(r.dim), count: Number(r.c) }));
    },

    /** Candidates for the level 0 index, newest first. */
    recentNotes(projectId, { kinds = ['tool', 'session'], limit = 200 } = {}) {
      return q(`${NOTE_SELECT} WHERE n.project_id = ? AND n.kind IN (${placeholders(kinds.length)}) ORDER BY n.at DESC, n.id DESC LIMIT ?`)
        .all(projectId, ...kinds, limit)
        .map(noteFromRow);
    },

    /** Chronological notes for a session, around a note, or the latest. */
    timeline(projectId, { sessionKey = null, aroundId = null, limit = 30 } = {}) {
      if (sessionKey) {
        return q(`${NOTE_SELECT} WHERE n.project_id = ? AND s.session_key = ? ORDER BY n.at, n.id LIMIT ?`).all(projectId, sessionKey, limit).map(noteFromRow);
      }
      if (aroundId) {
        const half = Math.max(1, Math.floor(limit / 2));
        const before = q(`${NOTE_SELECT} WHERE n.project_id = ? AND n.id <= ? ORDER BY n.id DESC LIMIT ?`).all(projectId, aroundId, half + 1);
        const after = q(`${NOTE_SELECT} WHERE n.project_id = ? AND n.id > ? ORDER BY n.id LIMIT ?`).all(projectId, aroundId, half);
        return [...before.reverse(), ...after].map(noteFromRow);
      }
      return q(`${NOTE_SELECT} WHERE n.project_id = ? ORDER BY n.at DESC, n.id DESC LIMIT ?`).all(projectId, limit).map(noteFromRow).reverse();
    },

    sessionNotes(sessionId) {
      return q(`${NOTE_SELECT} WHERE n.session_id = ? AND n.kind = 'tool' ORDER BY n.at, n.id`).all(sessionId).map(noteFromRow);
    },

    sessionNote(sessionId) {
      return noteFromRow(q(`${NOTE_SELECT} WHERE n.session_id = ? AND n.kind = 'session'`).get(sessionId));
    },

    /** Sessions that ended, or went quiet for idleMs, and are not summarized yet. */
    sessionsToSummarize(nowMs, idleMs = 6 * 3_600_000, limit = 10) {
      return q(
        `SELECT s.id, s.project_id, s.session_key, s.started_at, s.last_at, s.ended_at FROM sessions s
         WHERE s.summarized = 0 AND (s.ended_at IS NOT NULL OR s.last_at < ?)
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id AND e.status = 'pending' AND e.attempts < 3)
         ORDER BY s.id LIMIT ?`,
      )
        .all(iso(nowMs - idleMs), limit)
        .map((r) => ({ id: Number(r.id), projectId: r.project_id, sessionKey: r.session_key, startedAt: r.started_at, lastAt: r.last_at, endedAt: r.ended_at }));
    },

    session(id) {
      const r = q('SELECT id, project_id, session_key, started_at, last_at, ended_at, summarized FROM sessions WHERE id = ?').get(id);
      return r ? { id: Number(r.id), projectId: r.project_id, sessionKey: r.session_key, startedAt: r.started_at, lastAt: r.last_at, endedAt: r.ended_at, summarized: Number(r.summarized) === 1 } : null;
    },

    markSummarized(sessionId) {
      q('UPDATE sessions SET summarized = 1 WHERE id = ?').run(sessionId);
    },

    /** Upsert the session summary note. */
    putSessionNote(projectId, sessionId, note) {
      return tx(() => {
        const cur = q("SELECT id FROM notes WHERE session_id = ? AND kind = 'session'").get(sessionId);
        if (cur) {
          q(
            `UPDATE notes SET title = ?, body = ?, files = ?, decisions = ?, tags = ?, outcome = ?, importance = ?, source = ?, model = ?, prompt_version = ?, flags = ?, note_tokens = ?, at = ?, updated_at = ? WHERE id = ?`,
          ).run(note.title, note.body, json(note.files), json(note.decisions), json(note.tags), note.outcome, note.importance, note.source, note.model ?? null, note.promptVersion ?? null, json(note.flags), note.noteTokens, iso(note.at), iso(Date.now()), Number(cur.id));
          q('DELETE FROM vectors WHERE note_id = ?').run(Number(cur.id));
          return Number(cur.id);
        }
        return insertNote({ ...note, projectId, sessionId, eventId: null, kind: 'session', tool: null });
      });
    },

    /** Delete notes by id inside the project. Their events, FTS rows and vectors go with them. */
    forgetIds(projectId, ids) {
      return tx(() => {
        let notes = 0;
        for (const id of ids) {
          const n = q('SELECT id, event_id FROM notes WHERE id = ? AND project_id = ?').get(id, projectId);
          if (!n) continue;
          if (n.event_id !== null) q('DELETE FROM events WHERE id = ?').run(n.event_id);
          q('DELETE FROM notes WHERE id = ?').run(id);
          notes++;
        }
        return { notes };
      });
    },

    forgetSession(projectId, sessionKey) {
      return tx(() => {
        const s = q('SELECT id FROM sessions WHERE project_id = ? AND session_key = ?').get(projectId, sessionKey);
        if (!s) return { notes: 0, events: 0 };
        const notes = Number(q('SELECT count(*) c FROM notes WHERE session_id = ?').get(s.id).c);
        const events = Number(q('SELECT count(*) c FROM events WHERE session_id = ?').get(s.id).c);
        q('DELETE FROM sessions WHERE id = ?').run(s.id);
        return { notes, events };
      });
    },

    /** Delete everything older than the cutoff, in one project or all of them. */
    forgetBefore(projectId, cutoffMs) {
      return tx(() => {
        const t = iso(cutoffMs);
        const p = projectId ? ' AND project_id = ?' : '';
        const args = projectId ? [t, projectId] : [t];
        const notes = Number(q(`SELECT count(*) c FROM notes WHERE at < ?${p}`).get(...args).c);
        const events = Number(q(`SELECT count(*) c FROM events WHERE at < ?${p}`).get(...args).c);
        q(`DELETE FROM notes WHERE at < ?${p}`).run(...args);
        q(`DELETE FROM events WHERE at < ?${p}`).run(...args);
        q(`DELETE FROM sessions WHERE last_at < ?${p} AND id NOT IN (SELECT session_id FROM events) AND id NOT IN (SELECT session_id FROM notes WHERE session_id IS NOT NULL)`).run(...args);
        return { notes, events };
      });
    },

    countBefore(projectId, cutoffMs) {
      const p = projectId ? ' AND project_id = ?' : '';
      const args = projectId ? [iso(cutoffMs), projectId] : [iso(cutoffMs)];
      return { notes: Number(q(`SELECT count(*) c FROM notes WHERE at < ?${p}`).get(...args).c), events: Number(q(`SELECT count(*) c FROM events WHERE at < ?${p}`).get(...args).c) };
    },

    countSession(projectId, sessionKey) {
      const s = q('SELECT id FROM sessions WHERE project_id = ? AND session_key = ?').get(projectId, sessionKey);
      if (!s) return { notes: 0, events: 0 };
      return { notes: Number(q('SELECT count(*) c FROM notes WHERE session_id = ?').get(s.id).c), events: Number(q('SELECT count(*) c FROM events WHERE session_id = ?').get(s.id).c) };
    },

    meta(key) {
      const r = q('SELECT value FROM meta WHERE key = ?').get(key);
      return r ? r.value : null;
    },

    setMeta(key, value) {
      q('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
    },

    /** Try to take or renew a lease. Returns true when this holder has it. */
    acquireLease(name, holder, ttlMs, nowMs = Date.now()) {
      return tx(() => {
        const cur = q('SELECT holder, expires_at FROM lease WHERE name = ?').get(name);
        if (cur && cur.holder !== holder && Number(cur.expires_at) > nowMs) return false;
        q('INSERT INTO lease(name, holder, expires_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at').run(name, holder, nowMs + ttlMs);
        return true;
      });
    },

    leaseHeld(name, nowMs = Date.now()) {
      const cur = q('SELECT holder, expires_at FROM lease WHERE name = ?').get(name);
      return cur && Number(cur.expires_at) > nowMs ? { holder: cur.holder, expiresAt: Number(cur.expires_at) } : null;
    },

    releaseLease(name, holder) {
      q('DELETE FROM lease WHERE name = ? AND holder = ?').run(name, holder);
    },

    /** Aggregates for `engram stats`. */
    stats(projectId = null) {
      const p = projectId ? 'WHERE project_id = ?' : '';
      const args = projectId ? [projectId] : [];
      const ev = q(`SELECT count(*) c, coalesce(sum(raw_chars), 0) chars, coalesce(sum(raw_tokens), 0) tokens, coalesce(sum(length(raw)), 0) stored, coalesce(sum(redactions), 0) red, coalesce(sum(seen - 1), 0) dup, min(at) first, max(at) last FROM events ${p}`).get(...args);
      const pair = q(
        `SELECT n.source, count(*) c, coalesce(sum(e.raw_tokens), 0) raw, coalesce(sum(n.note_tokens), 0) note FROM notes n JOIN events e ON e.id = n.event_id ${projectId ? 'WHERE n.project_id = ?' : ''} GROUP BY n.source`,
      ).all(...args);
      const kinds = q(`SELECT kind, count(*) c FROM notes ${p} GROUP BY kind`).all(...args);
      const flagged = Number(q(`SELECT count(*) c FROM notes ${p ? `${p} AND` : 'WHERE'} flags LIKE '%instruction_like%'`).get(...args).c);
      return {
        ...store.counts(projectId),
        rawChars: Number(ev.chars),
        rawTokens: Number(ev.tokens),
        rawStoredBytes: Number(ev.stored),
        redactions: Number(ev.red),
        duplicatesSkipped: Number(ev.dup),
        firstAt: ev.first ?? null,
        lastAt: ev.last ?? null,
        bySource: Object.fromEntries(pair.map((r) => [r.source, { notes: Number(r.c), rawTokens: Number(r.raw), noteTokens: Number(r.note) }])),
        byKind: Object.fromEntries(kinds.map((r) => [r.kind, Number(r.c)])),
        flagged,
        vectors: store.vectorStats(projectId),
      };
    },

    /** Notes for export, oldest first. */
    exportNotes(projectId) {
      return q(`${NOTE_SELECT} WHERE n.project_id = ? ORDER BY n.at, n.id`).all(projectId).map(noteFromRow);
    },

    /** Insert an imported note once per origin. Returns the new id or null for a repeat. */
    importNote(projectId, sessionId, note, raw) {
      return tx(() => {
        const exists = q('SELECT id FROM notes WHERE project_id = ? AND origin = ?').get(projectId, note.origin);
        if (exists) return null;
        let eventId = null;
        if (raw) {
          const gz = gzipSync(Buffer.from(raw.json, 'utf8'));
          const r = q(
            `INSERT INTO events(project_id, session_id, kind, tool, at, hash, raw, raw_chars, raw_tokens, status, redactions, flagged) VALUES (?, ?, 'tool', ?, ?, ?, ?, ?, ?, 'done', ?, ?)`,
          ).run(projectId, sessionId, note.tool ?? null, iso(note.at), raw.hash, gz, raw.json.length, raw.tokens, raw.redactions, note.flags.includes('instruction_like') ? 1 : 0);
          eventId = Number(r.lastInsertRowid);
        }
        return insertNote({ ...note, projectId, sessionId, eventId });
      });
    },

    fileMode() {
      if (process.platform === 'win32' || file === ':memory:') return null;
      try {
        return (fs.statSync(file).mode & 0o777).toString(8);
      } catch {
        return null;
      }
    },

    fileBytes() {
      if (file === ':memory:') return 0;
      let total = 0;
      for (const f of [file, `${file}-wal`]) {
        try {
          total += fs.statSync(f).size;
        } catch {}
      }
      return total;
    },

    close() {
      st.clear();
      db.close();
      openFiles.delete(file);
    },
  };

  function insertNote(n) {
    const r = q(
      `INSERT INTO notes(project_id, session_id, event_id, kind, at, tool, title, body, files, decisions, tags, outcome, importance, source, model, prompt_version, flags, note_tokens, origin, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      n.projectId,
      n.sessionId ?? null,
      n.eventId ?? null,
      n.kind,
      iso(n.at),
      n.tool ?? null,
      n.title,
      n.body,
      json(n.files),
      json(n.decisions),
      json(n.tags),
      n.outcome,
      n.importance,
      n.source,
      n.model ?? null,
      n.promptVersion ?? null,
      json(n.flags),
      n.noteTokens,
      n.origin ?? null,
      iso(Date.now()),
    );
    return Number(r.lastInsertRowid);
  }

  return store;
}

export { StorageError };
