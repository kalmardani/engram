import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main, EXIT, readStdinLimited } from '../src/cli.js';
import { PassThrough } from 'node:stream';
import { tmpDir, rm, makeProject, isolatedEnv, needsFts5, readEvent, fakeEmbedder } from './_helpers.js';

const opts = { skip: needsFts5 };

function io(base, cwd, extra = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    o: {
      env: isolatedEnv(base, extra.env),
      cwd,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      readStdin: async () => extra.stdin ?? '',
      spawnWorker: () => {},
      embedder: extra.embedder,
      ...extra.o,
    },
    text: () => out.join(''),
    errText: () => err.join(''),
  };
}

test('every command works end to end on one data dir', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    for (const f of ['01-git-log.json', '02-read-store.json', '03-grep-project-filter.json', '04-doctor-node-22-5-1.json']) {
      const x = io(base, p, { stdin: JSON.stringify({ ...readEvent(f), cwd: p }) });
      assert.equal(await main(['hook'], x.o), EXIT.ok);
    }
    let x = io(base, p);
    assert.equal(await main(['index'], x.o), EXIT.ok);
    assert.match(x.text(), /<engram-index project="proj" notes="4">/);

    x = io(base, p);
    assert.equal(await main(['search', 'FTS5', 'module'], x.o), EXIT.ok);
    assert.match(x.text(), /mode="keyword"/);
    assert.match(x.text(), /Search mode keyword, because no embedding provider configured/);
    assert.match(x.text(), /no FTS5 module/);

    x = io(base, p);
    assert.equal(await main(['search', 'grep', '--json'], x.o), EXIT.ok);
    const found = JSON.parse(x.text());
    const id = found.notes[0].id;

    x = io(base, p);
    assert.equal(await main(['get', String(id), '--max-chars', '600'], x.o), EXIT.ok);
    assert.match(x.text(), /<raw event=/);
    x = io(base, p);
    assert.equal(await main(['get', '9999'], x.o), EXIT.input);

    x = io(base, p);
    assert.equal(await main(['timeline', '--session', 'example-session-1'], x.o), EXIT.ok);
    assert.equal(x.text().split('\n').filter((l) => l.startsWith('#')).length, 4);

    x = io(base, p);
    assert.equal(await main(['stats'], x.o), EXIT.ok);
    assert.match(x.text(), /notes +4 \(4 tool\)/);
    assert.match(x.text(), /vectors +none \(keyword only\)/);

    const exportFile = path.join(base, 'out.jsonl');
    x = io(base, p);
    assert.equal(await main(['export', '--output', exportFile, '--with-raw'], x.o), EXIT.ok);
    assert.equal(fs.readFileSync(exportFile, 'utf8').trim().split('\n').length, 5);

    const q = makeProject(base, 'other');
    x = io(base, q);
    assert.equal(await main(['import', exportFile], x.o), EXIT.ok);
    assert.match(x.text(), /imported 4 notes into/);

    x = io(base, p);
    assert.equal(await main(['forget', '--session', 'example-session-1'], x.o), EXIT.ok);
    assert.match(x.text(), /would forget 4 notes and 4 events.*--yes/);
    x = io(base, p);
    assert.equal(await main(['forget', String(id)], x.o), EXIT.ok);
    assert.match(x.text(), /forgot 1 note/);
    x = io(base, p);
    assert.equal(await main(['forget', '--session', 'example-session-1', '--yes'], x.o), EXIT.ok);
    assert.match(x.text(), /forgot 3 notes and 3 events/);

    x = io(base, p);
    assert.equal(await main(['work', '--json'], x.o), EXIT.ok);
    assert.equal(JSON.parse(x.text()).compressed, 0);

    x = io(base, p);
    assert.equal(await main(['doctor'], x.o), EXIT.ok);
    assert.match(x.text(), /warn +search +keyword only/);
  } finally {
    rm(base);
  }
});

test('usage errors exit 2 with a hint, help and version exit 0', async () => {
  const base = tmpDir();
  try {
    let x = io(base, base);
    assert.equal(await main(['--version'], x.o), EXIT.ok);
    assert.match(x.text(), /^\d+\.\d+\.\d+\n$/);
    x = io(base, base);
    assert.equal(await main([], x.o), EXIT.ok);
    assert.match(x.text(), /engram hook \[event\]/);
    x = io(base, base);
    assert.equal(await main(['frobnicate'], x.o), EXIT.usage);
    x = io(base, base);
    assert.equal(await main(['search', '--bogus'], x.o), EXIT.usage);
    assert.match(x.errText(), /Run "engram --help"/);
    if (!needsFts5) {
      x = io(base, base);
      assert.equal(await main(['search'], x.o), EXIT.usage);
      x = io(base, base);
      assert.equal(await main(['forget'], x.o), EXIT.usage);
      x = io(base, base);
      assert.equal(await main(['forget', '1', '--session', 's'], x.o), EXIT.usage);
      x = io(base, base, { env: { ENGRAM_PROVIDER: 'nope' } });
      assert.equal(await main(['search', 'x'], x.o), EXIT.usage);
      assert.match(x.errText(), /unknown provider "nope"/);
    }
  } finally {
    rm(base);
  }
});

test('the hook command prints the hook JSON only for session start', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    let x = io(base, p, { stdin: JSON.stringify({ ...readEvent('03-grep-project-filter.json'), cwd: p }) });
    await main(['hook'], x.o);
    assert.equal(x.text(), '');
    x = io(base, p, { stdin: JSON.stringify({ ...readEvent('00-session-start.json'), cwd: p }) });
    await main(['hook'], x.o);
    const j = JSON.parse(x.text());
    assert.match(j.hookSpecificOutput.additionalContext, /Bash grep/);
    x = io(base, p, { stdin: JSON.stringify({ session_id: 'g', cwd: p }) });
    await main(['hook', 'session-start', '--format', 'json'], x.o);
    assert.equal(JSON.parse(x.text()).shown, 1);
  } finally {
    rm(base);
  }
});

test('hybrid search through the CLI when an embedder is configured', opts, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    const embedder = fakeEmbedder();
    await main(['hook'], io(base, p, { stdin: JSON.stringify({ ...readEvent('05-sqlite-fts5-probe.json'), cwd: p }), embedder }).o);
    await main(['work'], io(base, p, { embedder }).o);
    const x = io(base, p, { embedder });
    await main(['search', 'fts5 probe', '--json'], x.o);
    assert.equal(JSON.parse(x.text()).mode, 'hybrid');
  } finally {
    rm(base);
  }
});

test('readStdinLimited caps size and time', async () => {
  const big = new PassThrough();
  const p = readStdinLimited({ stream: big, maxBytes: 10, timeoutMs: 1000 });
  big.write('x'.repeat(20));
  await assert.rejects(p, /larger than/);
  const open = new PassThrough();
  await assert.rejects(readStdinLimited({ stream: open, timeoutMs: 50 }), /did not close in time/);
  const ok = new PassThrough();
  const q = readStdinLimited({ stream: ok });
  ok.end('{"a":1}');
  assert.equal(await q, '{"a":1}');
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
