// Shared test helpers. No network anywhere in the test suite.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSqlite } from '../src/store/sqlite.js';
import { openStore } from '../src/store/store.js';
import { openEngram } from '../src/engram.js';
import { createEmbedder } from '../src/embed/provider.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVENTS = path.join(ROOT, 'examples', 'events');
export const FIXTURES = path.join(ROOT, 'test', 'fixtures');
export const BIN = path.join(ROOT, 'bin', 'engram.js');

export const sqlite = await loadSqlite();
export const hasFts5 = (() => {
  if (!sqlite) return false;
  try {
    const d = new sqlite.DatabaseSync(':memory:');
    d.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    d.close();
    return true;
  } catch {
    return false;
  }
})();
/** Pass as the `skip` option of tests that need storage. */
export const needsFts5 = hasFts5 ? false : 'needs node:sqlite with FTS5 (not in this Node)';

export function tmpDir(prefix = 'engram-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

/** A project directory with a .git folder, so it is its own project root. */
export function makeProject(base, name) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return fs.realpathSync.native(dir);
}

/** Env that keeps engram away from the real config, data and log dirs. */
export function isolatedEnv(base, extra = {}) {
  return { ENGRAM_CONFIG_DIR: path.join(base, 'config'), ENGRAM_DATA_DIR: path.join(base, 'data'), ENGRAM_LOG: path.join(base, 'engram.log'), ...extra };
}

export const fakeEmbedder = () => createEmbedder({ provider: 'fake', model: 'fake-64', dim: 64 });

/** An engine over an in-memory store with a fake spawn, for unit tests. */
export async function testEngram({ cwd, provider = null, embedder = null, env = {}, base, store } = {}) {
  const b = base ?? tmpDir();
  const spawned = [];
  const engram = await openEngram({
    env: isolatedEnv(b, env),
    cwd,
    store: store ?? (await openStore(':memory:')),
    provider,
    embedder,
    spawnWorker: () => spawned.push(Date.now()),
  });
  return { engram, spawned, base: b };
}

/** Wait until a detached worker logged its exit (its database handle is closed by then). */
export async function waitForWorkerExit(logFile, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('"msg":"worker exited"')) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

export function readEvent(name) {
  return JSON.parse(fs.readFileSync(path.join(EVENTS, name), 'utf8'));
}

export function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

/** A hook shaped PostToolUse event. */
export function toolEvent(cwd, tool, input, output, session = 'sess-1') {
  return { hook_event_name: 'PostToolUse', session_id: session, cwd, tool_name: tool, tool_input: input, tool_response: output };
}

/** A fake model answer with one note per event in the prompt. */
export function notesAnswer(req, overrides = {}) {
  const n = (req.user.match(/<<<EVENT \d+ /g) ?? []).length;
  return {
    notes: Array.from({ length: n }, (_, i) => ({
      event: i + 1,
      title: `Model note for event ${i + 1}`,
      did: `Summarised event ${i + 1}.`,
      files: [],
      decisions: [],
      outcome: 'success',
      tags: ['test'],
      importance: 2,
      ...overrides,
    })),
  };
}
