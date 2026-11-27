#!/usr/bin/env node
// A minimal agent loop that uses engram through the JS API instead of command
// hooks. It runs in a throwaway data dir and needs no model: notes are
// heuristic unless ENGRAM_PROVIDER is set.
//
//   node examples/agent-loop.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEngram } from '../src/index.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-loop-'));
const project = path.join(base, 'my-project');
fs.mkdirSync(path.join(project, '.git'), { recursive: true });
fs.writeFileSync(path.join(project, 'retry.js'), 'export const RETRIES = 3; // backoff doubles from 500 ms\n');
process.env.ENGRAM_DATA_DIR = path.join(base, 'data');
process.env.ENGRAM_CONFIG_DIR = path.join(base, 'config');
process.env.ENGRAM_COMPRESS = 'off';

// Session one: the loop reads a file and records the tool call.
let memory = await openEngram({ cwd: project });
await memory.sessionStart({ session_id: 'run-1' });
const file = path.join(project, 'retry.js');
await memory.toolUse({ session_id: 'run-1', tool: 'read_file', input: { path: 'retry.js' }, output: fs.readFileSync(file, 'utf8') });
await memory.sessionEnd({ session_id: 'run-1' });
memory.close();

// Session two: the loop starts with the index and searches on demand.
memory = await openEngram({ cwd: project });
const { context } = await memory.sessionStart({ session_id: 'run-2' });
console.log(`${context}\n`);
const hits = await memory.search({ query: 'retry backoff' });
console.log(hits.text);
memory.close();
fs.rmSync(base, { recursive: true, force: true });
