#!/usr/bin/env node
// End to end run on the recorded events in examples/events, through the real
// hook path, in a throwaway data dir and project dir.
//
//   node examples/smoke.js                       heuristic notes, no model
//   node examples/smoke.js --provider claude-cli model notes through the claude CLI
//   node examples/smoke.js --provider claude-cli --measure
//                                                 also ask the model for real token counts
//
// --measure sends each text once more to the claude CLI and reads the input
// token count it reports, minus a baseline call, which gives the tokenizer's
// count for that text. It costs a few small calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'engram.js');
const { values } = parseArgs({ options: { provider: { type: 'string' }, measure: { type: 'boolean' }, keep: { type: 'boolean' } } });

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-smoke-'));
const project = path.join(base, 'demo-project');
fs.mkdirSync(path.join(project, '.git'), { recursive: true });
const env = { ...process.env, ENGRAM_DATA_DIR: path.join(base, 'data'), ENGRAM_CONFIG_DIR: path.join(base, 'config'), ENGRAM_LOG: path.join(base, 'engram.log'), ENGRAM_PROVIDER: values.provider ?? 'none' };

function run(args, input) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: project, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
    child.stdin.end(input ?? '');
  });
}

const files = fs.readdirSync(path.join(here, 'events')).filter((f) => f.endsWith('.json')).sort();
console.log(`data dir ${base}`);
for (const f of files) {
  const ev = JSON.parse(fs.readFileSync(path.join(here, 'events', f), 'utf8'));
  const r = await run(['hook'], JSON.stringify({ ...ev, cwd: project }));
  console.log(`hook ${f.padEnd(28)} exit ${r.code}, ${r.ms} ms`);
}
await run(['hook'], JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'example-session-1', cwd: project, reason: 'exit' }));

// The hook started a detached worker; wait until the queue is empty and the
// worker has released its lease.
for (let i = 0; i < 600; i++) {
  const s = JSON.parse((await run(['stats', '--json'])).out);
  if (s.pending === 0 && !s.workerRunning) break;
  await new Promise((r) => setTimeout(r, 1000));
}
await run(['work']);

const stats = JSON.parse((await run(['stats', '--json'])).out);
console.log(JSON.stringify({ notes: stats.notes, pending: stats.pending, failed: stats.failed, bySource: stats.bySource, redactions: stats.redactions }, null, 2));
const start = await run(['hook'], JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'example-session-2', cwd: project, source: 'startup' }));
const index = JSON.parse(start.out).hookSpecificOutput.additionalContext;
console.log(`\nsession start hook, ${start.ms} ms:\n${index}\n`);
const search = await run(['search', 'which Node versions have FTS5']);
console.log(search.out);
const timeline = JSON.parse((await run(['timeline', '--json'])).out);

if (values.measure) {
  const { createClaudeCliAdapter } = await import('../src/model/claude-cli.js');
  const { estimateTokens } = await import('../src/search/tokens.js');
  const { renderValue } = await import('../src/events.js');
  const { noteText } = await import('../src/note.js');
  const claude = createClaudeCliAdapter({ timeoutMs: 300_000, env: process.env });
  const system = 'Reply with the single word OK.';
  const count = async (text) => (await claude.complete({ system, user: text })).usage.inputTokens;
  const baseline = await count('x');
  const real = async (text) => (await count(text)) - baseline + 1;
  const tools = timeline.filter((n) => n.kind === 'tool');
  const raws = [];
  for (const n of tools) {
    const g = JSON.parse((await run(['get', String(n.id), '--json', '--max-chars', '100000'])).out);
    raws.push(`${renderValue(g.raw.input)}\n${renderValue(g.raw.output)}`);
  }
  const rawText = raws.join('\n');
  const notesText = tools.map(noteText).join('\n');
  const rows = [
    ['raw tool events', rawText],
    ['notes of those events', notesText],
    ['level 0 index', index],
  ];
  console.log('token sizes, estimator against the tokenizer of the model behind the claude CLI');
  for (const [name, text] of rows) console.log(`  ${name.padEnd(24)} estimate ${String(estimateTokens(text)).padStart(6)}   measured ${String(await real(text)).padStart(6)}   chars ${text.length}`);
}
if (!values.keep) fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
