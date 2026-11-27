// The hook as the agent CLI runs it: a child process with JSON on stdin.
import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openStore } from '../src/store/store.js';
import { BIN, tmpDir, rm, makeProject, isolatedEnv, needsFts5, hasFts5, readEvent, waitForWorkerExit } from './_helpers.js';

function runHook(args, { input, env, keepOpen = false, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, NODE_TEST_CONTEXT: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('hook did not exit'));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
    if (input !== undefined) child.stdin.write(input);
    if (!keepOpen) child.stdin.end();
  });
}

test('garbage on stdin: exit 0, nothing on stdout, the error goes to the log', async () => {
  const base = tmpDir();
  try {
    const env = isolatedEnv(base);
    const r = await runHook(['hook'], { input: '{not json', env });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.match(fs.readFileSync(env.ENGRAM_LOG, 'utf8'), /"level":"error","msg":"hook: /);
    const r2 = await runHook(['hook', '--no-such-flag'], { input: '{}', env });
    assert.equal(r2.code, 0, 'even a bad flag does not fail the agent');
  } finally {
    rm(base);
  }
});

test('a stdin that never closes: the hook still exits 0 within its deadline', async () => {
  const base = tmpDir();
  try {
    const r = await runHook(['hook'], { input: '{"hook_event_name":', env: isolatedEnv(base, { ENGRAM_HOOK_TIMEOUT_MS: '800' }), keepOpen: true });
    assert.equal(r.code, 0);
    assert.ok(r.ms < 8000, `took ${r.ms} ms`);
  } finally {
    rm(base);
  }
});

test('ENGRAM_DISABLE=1 writes nothing', async () => {
  const base = tmpDir();
  try {
    const env = isolatedEnv(base, { ENGRAM_DISABLE: '1' });
    const r = await runHook(['hook'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', cwd: base }), env });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.ok(!fs.existsSync(path.join(env.ENGRAM_DATA_DIR, 'engram.sqlite')));
  } finally {
    rm(base);
  }
});

test('recorded events through the hook, then session start returns the index as hook JSON', { skip: needsFts5 }, async (t) => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    const env = isolatedEnv(base);
    const times = [];
    for (const f of ['01-git-log.json', '02-read-store.json', '03-grep-project-filter.json']) {
      const r = await runHook(['hook'], { input: JSON.stringify({ ...readEvent(f), cwd: p }), env });
      assert.deepEqual([r.code, r.stdout], [0, '']);
      times.push(r.ms);
    }
    const big = { hook_event_name: 'PostToolUse', session_id: 'big', cwd: p, tool_name: 'Bash', tool_input: { command: 'cat big.log' }, tool_response: { stdout: 'log line with some text 0123456789\n'.repeat(6000) } };
    const rb = await runHook(['hook'], { input: JSON.stringify(big), env });
    assert.equal(rb.code, 0);
    t.diagnostic(`hook wall time ms: ${times.join(', ')}, 200 KB event ${rb.ms}`);
    const s = await runHook(['hook'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'next', cwd: path.join(p, 'src'), source: 'startup' }), env });
    assert.equal(s.code, 0);
    const out = JSON.parse(s.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(out.hookSpecificOutput.additionalContext, /^<engram-index project="proj" notes="4">/);
    assert.match(out.hookSpecificOutput.additionalContext, /Bash grep -rn "project_id = \?" src/);
    const g = await runHook(['hook', 'session-start'], { input: JSON.stringify({ session_id: 'gen', cwd: p }), env });
    assert.match(g.stdout, /^<engram-index/, 'generic events get the plain text block');
    const store = await openStore(path.join(env.ENGRAM_DATA_DIR, 'engram.sqlite'));
    assert.equal(store.counts().notes, 4);
    store.close();
  } finally {
    rm(base);
  }
});

test('eight hooks in parallel on one database all land (busy timeout and retries)', { skip: needsFts5 }, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    const env = isolatedEnv(base);
    const runs = Array.from({ length: 8 }, (_, i) =>
      runHook(['hook'], { input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: `par-${i % 2}`, cwd: p, tool_name: 'Bash', tool_input: { command: `echo ${i}` }, tool_response: { stdout: `line ${i}\n`.repeat(50) } }), env }),
    );
    const results = await Promise.all(runs);
    assert.ok(results.every((r) => r.code === 0));
    const store = await openStore(path.join(env.ENGRAM_DATA_DIR, 'engram.sqlite'));
    const c = store.counts();
    store.close();
    const log = fs.existsSync(env.ENGRAM_LOG) ? fs.readFileSync(env.ENGRAM_LOG, 'utf8') : '';
    assert.equal(c.notes, 8, `notes ${c.notes}, log: ${log.slice(0, 500)}`);
    assert.doesNotMatch(log, /"level":"error"/);
  } finally {
    rm(base);
  }
});

test('background mode: the hook starts a detached worker that writes the model note', { skip: needsFts5 }, async () => {
  const base = tmpDir();
  try {
    const p = makeProject(base, 'proj');
    const answers = path.join(base, 'answers.json');
    fs.writeFileSync(answers, JSON.stringify([{ notes: [{ event: 1, title: 'Listed the last two commits', did: 'git log showed the paper phase and the core commit.', files: [], decisions: [], outcome: 'success', tags: ['git'], importance: 2 }] }]));
    const env = isolatedEnv(base, { ENGRAM_PROVIDER: 'fake', ENGRAM_FAKE_RESPONSES: answers });
    const r = await runHook(['hook'], { input: JSON.stringify({ ...readEvent('01-git-log.json'), cwd: p }), env });
    assert.equal(r.code, 0);
    const file = path.join(env.ENGRAM_DATA_DIR, 'engram.sqlite');
    let note = null;
    for (let i = 0; i < 100; i++) {
      const store = await openStore(file);
      note = store.getNote(1);
      const lease = store.leaseHeld('worker');
      store.close();
      if (note?.source === 'model' && !lease) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(note?.source, 'model');
    assert.equal(note.title, 'Listed the last two commits');
    assert.ok(await waitForWorkerExit(env.ENGRAM_LOG), 'the worker exited and closed its database');
  } finally {
    rm(base);
  }
});

test('on a Node without FTS5 the CLI says so and exits 3', { skip: hasFts5 ? 'this Node has FTS5' : false }, async () => {
  const base = tmpDir();
  try {
    const r = await runHook(['doctor'], { env: isolatedEnv(base) });
    assert.equal(r.code, 3);
    assert.match(r.stdout, /no FTS5 module|node:sqlite is not available/);
  } finally {
    rm(base);
  }
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
