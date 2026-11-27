import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, retryBusy, isBusy } from '../src/store/store.js';
import { checkFts5, fts5MissingMessage } from '../src/store/sqlite.js';
import { exportLines, importText } from '../src/transfer.js';
import { pruneIfDue } from '../src/worker.js';
import { testEngram, tmpDir, rm, makeProject, needsFts5, toolEvent, fakeEmbedder, readEvent } from './_helpers.js';

const opts = { skip: needsFts5 };

test('two projects never see each other unless asked', opts, async () => {
  const base = tmpDir();
  try {
    const a = makeProject(base, 'alpha');
    const b = makeProject(base, 'beta');
    const { engram } = await testEngram({ cwd: a, base, embedder: fakeEmbedder() });
    await engram.record(toolEvent(a, 'Bash', { command: 'npm run migrate' }, { stdout: 'migration 0042 applied to the billing database' }));
    await engram.record(toolEvent(b, 'Bash', { command: 'npm run migrate' }, { stdout: 'migration 0007 applied to the inventory database' }));
    await engram.work();
    const ra = await engram.search({ dir: a, query: 'migration database' });
    assert.equal(ra.notes.length, 1);
    assert.match(ra.notes[0].body, /billing/);
    assert.equal(ra.mode, 'hybrid');
    const rb = await engram.search({ dir: path.join(b, 'sub'), query: 'migration database' });
    assert.equal(rb.notes.length, 1, 'a subfolder belongs to its git root');
    assert.match(rb.notes[0].body, /inventory/);
    const all = await engram.search({ dir: a, query: 'migration', allProjects: true });
    assert.equal(all.notes.length, 2);
    assert.equal(engram.get({ dir: b, id: ra.notes[0].id }), null, 'get by id is scoped too');
    assert.equal(engram.timeline({ dir: b }).notes.length, 1);
    assert.equal(engram.index({ dir: a }).shown, 1);
    assert.equal(engram.forget({ dir: b, ids: [ra.notes[0].id] }).notes, 0, 'forget cannot reach another project');
  } finally {
    rm(base);
  }
});

test('forget by id, session and date removes notes, events, FTS rows and vectors', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'p');
    const { engram } = await testEngram({ cwd: p, base, embedder: fakeEmbedder(), env: { ENGRAM_MAX_AGE_DAYS: '0' } });
    const old = Date.parse('2026-01-01T00:00:00Z');
    const r1 = await engram.record({ ...toolEvent(p, 'Read', { file_path: 'a.js' }, 'alpha content', 's-old'), time: old });
    const r2 = await engram.record(toolEvent(p, 'Read', { file_path: 'b.js' }, 'bravo content', 's-new'));
    const r3 = await engram.record(toolEvent(p, 'Read', { file_path: 'c.js' }, 'charlie content', 's-new'));
    await engram.work();
    const s = engram.store;
    assert.equal(s.vectorStats()[0].count, 4, 'three tool notes and the summary of the idle old session');
    assert.deepEqual(engram.forget({ dir: p, ids: [r3.noteId] }).notes, 1);
    assert.deepEqual(s.ftsSearch(null, '"charlie"*'), [], 'FTS row is gone');
    assert.ok(!(await engram.search({ dir: p, query: 'charlie' })).notes.some((n) => n.id === r3.noteId));
    assert.equal(s.eventRaw(null, r3.eventId), null, 'raw event is gone');
    assert.equal(s.vectorStats()[0].count, 3, 'vector is gone');
    const dry = engram.forget({ dir: p, before: '2026-06-01', dryRun: true });
    assert.deepEqual([dry.notes, dry.events], [2, 1]);
    assert.equal(s.counts().notes, 3, 'dry run deletes nothing');
    assert.equal(engram.forget({ dir: p, before: '2026-06-01' }).notes, 2);
    assert.equal(s.getNote(r1.noteId), null);
    assert.equal(engram.forget({ dir: p, session: 's-new' }).notes, 1);
    assert.equal(s.getNote(r2.noteId), null);
    assert.deepEqual(s.counts(), { notes: 0, events: 0, sessions: 0, pending: 0, failed: 0 });
    assert.throws(() => engram.forget({ dir: p }), /forget needs/);
  } finally {
    rm(base);
  }
});

test('retention prune runs once a day and honours max age', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'p');
    const { engram } = await testEngram({ cwd: p, base });
    const now = Date.parse('2026-11-27T12:00:00Z');
    await engram.record({ ...toolEvent(p, 'Read', { file_path: 'x' }, 'old', 's1'), time: now - 100 * 86_400_000 });
    await engram.record({ ...toolEvent(p, 'Read', { file_path: 'y' }, 'new', 's2'), time: now - 10 * 86_400_000 });
    assert.deepEqual(pruneIfDue(engram.store, 90, { nowMs: now }), { notes: 1, events: 1 });
    assert.equal(pruneIfDue(engram.store, 90, { nowMs: now + 1000 }), null, 'not again within a day');
    assert.equal(pruneIfDue(engram.store, 0, { nowMs: now, force: true }), null, 'max age 0 keeps everything');
    assert.equal(engram.store.counts().notes, 1);
  } finally {
    rm(base);
  }
});

test('duplicates are a no op that counts, not a second note', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'p');
    const { engram } = await testEngram({ cwd: p, base });
    const ev = toolEvent(p, 'Bash', { command: 'git status' }, { stdout: 'nothing to commit' });
    const a = await engram.record(ev);
    const b = await engram.record(ev);
    assert.equal(a.action, 'record');
    assert.deepEqual([b.action, b.row, b.eventId], ['noop', 2, a.eventId]);
    assert.equal(engram.store.counts().notes, 1);
    assert.equal(engram.store.eventRaw(null, a.eventId).seen, 2);
  } finally {
    rm(base);
  }
});

test('export and import round trip, idempotent, re-redacted and flagged', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'p');
    const q = makeProject(base, 'q');
    const { engram } = await testEngram({ cwd: p, base });
    const ev = readEvent('01-git-log.json');
    await engram.record({ ...ev, cwd: p });
    const lines = [...exportLines(engram, { dir: p, withRaw: true })];
    assert.equal(JSON.parse(lines[0]).format, 'engram-export');
    const note = JSON.parse(lines[1]);
    note.body = `${note.body} DB_PASSWORD=hunter2`;
    const text = [lines[0], JSON.stringify(note)].join('\r\n');
    const r1 = importText(engram, text, { dir: q });
    assert.deepEqual([r1.imported, r1.repeated], [1, 0]);
    const r2 = importText(engram, text, { dir: q });
    assert.deepEqual([r2.imported, r2.repeated], [0, 1]);
    const got = engram.timeline({ dir: q }).notes[0];
    assert.equal(got.source, 'imported');
    assert.ok(got.flags.includes('imported'));
    assert.doesNotMatch(got.body, /hunter2/);
    assert.ok(engram.get({ dir: q, id: got.id }).raw, 'raw came along');
    assert.throws(() => importText(engram, '{"type":"note","kind":"tool","title":"x","body":"","at":"2026-01-01","command":"rm -rf /"}', { dir: q }), /unknown key "command"/);
    assert.throws(() => importText(engram, 'not json', { dir: q }), /not valid JSON/);
    assert.throws(() => importText(engram, '{"type":"header","format":"other"}', { dir: q }), /not an engram export/);
  } finally {
    rm(base);
  }
});

test('the database file is created with mode 0600', { skip: needsFts5 || (process.platform === 'win32' ? 'no POSIX modes on Windows' : false) }, async () => {
  const base = tmpDir();
  try {
    const file = path.join(base, 'deep', 'engram.sqlite');
    const s = await openStore(file);
    assert.equal(s.fileMode(), '600');
    assert.equal((fs.statSync(path.dirname(file)).mode & 0o777).toString(8), '700');
    s.close();
  } finally {
    rm(base);
  }
});

test('a newer schema is refused, the lease admits one holder', opts, async () => {
  const s = await openStore(':memory:');
  assert.ok(s.acquireLease('worker', 'a', 1000, 0));
  assert.equal(s.acquireLease('worker', 'b', 1000, 500), false);
  assert.ok(s.acquireLease('worker', 'b', 1000, 1500), 'an expired lease can be taken');
  assert.ok(s.leaseHeld('worker', 1600));
  s.releaseLease('worker', 'b');
  assert.equal(s.leaseHeld('worker', 1600), null);
  s.close();
  const base = tmpDir();
  try {
    const file = path.join(base, 'x.sqlite');
    const s2 = await openStore(file);
    s2.setMeta('schema_version', 99);
    s2.close();
    await assert.rejects(openStore(file), /newer engram/);
  } finally {
    rm(base);
  }
});

test('SQLITE_BUSY is retried with backoff, other errors are not', () => {
  const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  const snapshot = Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode: 517 });
  assert.ok(isBusy(busy) && isBusy(snapshot) && !isBusy(new Error('no such table')));
  const waits = [];
  let n = 0;
  assert.equal(retryBusy(() => (++n < 3 ? (() => { throw busy; })() : 'ok'), { sleep: (ms) => waits.push(ms) }), 'ok');
  assert.equal(waits.length, 2);
  assert.ok(waits[1] > waits[0]);
  let m = 0;
  assert.throws(() => retryBusy(() => { m++; throw busy; }, { tries: 4, sleep: () => {} }), /locked/);
  assert.equal(m, 4);
  let k = 0;
  assert.throws(() => retryBusy(() => { k++; throw new Error('constraint'); }, { sleep: () => {} }), /constraint/);
  assert.equal(k, 1);
});

test('FTS5 check gives the fix when the module is missing', () => {
  const fake = { prepare: () => ({ get: () => ({ v: '3.46.0' }) }), exec: () => { throw new Error('no such module: fts5'); } };
  assert.throws(() => checkFts5(fake, '22.5.1'), (err) => err.name === 'StorageError' && err.message === fts5MissingMessage('3.46.0', '22.5.1'));
  assert.match(fts5MissingMessage('3.46.0', '22.5.1'), /Node 22\.5\.1 has no FTS5 module.*Use Node 22\.16 or newer/);
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
