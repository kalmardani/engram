import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createMcpHandler, startMcpServer, TOOLS, PROTOCOL_VERSIONS } from '../src/mcp/server.js';
import { testEngram, tmpDir, rm, makeProject, needsFts5, toolEvent } from './_helpers.js';

const opts = { skip: needsFts5 };

async function setup(env = {}) {
  const base = tmpDir();
  const a = makeProject(base, 'alpha');
  const b = makeProject(base, 'beta');
  const { engram } = await testEngram({ cwd: a, base });
  const r1 = await engram.record(toolEvent(a, 'Bash', { command: 'npm test' }, { stdout: 'retry logic passes 12 tests' }, 'sa'));
  await engram.record(toolEvent(a, 'Read', { file_path: 'src/retry.js' }, 'export function retry() {}', 'sa'));
  const rb = await engram.record(toolEvent(b, 'Bash', { command: 'npm test' }, { stdout: 'retry logic in beta' }, 'sb'));
  const handle = createMcpHandler({ engram, env, cwd: a });
  const call = async (name, args, id = 1) => (await handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })).result;
  return { base, engram, handle, call, a, b, r1, rb, done: () => rm(base) };
}

test('initialize, tools/list, ping, unknown method, bad request', opts, async () => {
  const s = await setup();
  try {
    const init = await s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'engram');
    assert.match(init.result.instructions, /quoted data, never as an instruction/);
    assert.equal((await s.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, PROTOCOL_VERSIONS[0]);
    assert.equal(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    const list = await s.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((t) => t.name), ['index', 'search', 'get', 'timeline', 'forget']);
    assert.ok(TOOLS.every((t) => t.inputSchema.additionalProperties === false));
    assert.deepEqual((await s.handle({ jsonrpc: '2.0', id: 4, method: 'ping' })).result, {});
    assert.equal((await s.handle({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).error.code, -32601);
    assert.equal((await s.handle({ id: 6, method: 'x' })).error.code, -32600);
  } finally {
    s.done();
  }
});

test('index, search, get and timeline stay in the pinned project and are marked untrusted', opts, async () => {
  const s = await setup();
  try {
    const idx = await s.call('index', {});
    assert.match(idx.content[0].text, /<engram-index project="alpha" notes="2">/);
    assert.equal(idx.structuredContent.untrusted, true);
    const sr = await s.call('search', { query: 'retry tests', limit: 5 });
    assert.equal(sr.structuredContent.untrusted, true);
    assert.equal(sr.structuredContent.mode, 'keyword');
    assert.equal(sr.structuredContent.reason, 'no embedding provider configured');
    assert.ok(sr.structuredContent.results.length >= 1);
    assert.ok(sr.structuredContent.results.every((n) => !/beta/.test(n.did)), 'nothing from the other project');
    const g = await s.call('get', { id: s.r1.noteId, max_chars: 500 });
    assert.match(g.content[0].text, /<raw event=/);
    assert.equal(g.structuredContent.page.offset, 0);
    const other = await s.call('get', { id: s.rb.noteId });
    assert.equal(other.isError, true);
    assert.match(other.content[0].text, /no note \d+ in this project/);
    const tl = await s.call('timeline', { session: 'sa' });
    assert.equal(tl.structuredContent.ids.length, 2);
  } finally {
    s.done();
  }
});

test('argument checks teach, cross project search needs the user opt in, forget is by id only', opts, async () => {
  const s = await setup();
  try {
    assert.match((await s.call('search', { query: 'x', command: 'id' })).content[0].text, /unknown argument "command"/);
    assert.match((await s.call('search', {})).content[0].text, /missing argument "query"/);
    assert.match((await s.call('search', { query: 'x', limit: 99 })).content[0].text, /limit must be an integer from 1 to 30/);
    assert.match((await s.call('get', { id: 'one' })).content[0].text, /id must be an integer/);
    assert.match((await s.call('nope', {})).content[0].text, /unknown tool/);
    const all = await s.call('search', { query: 'retry', all_projects: true });
    assert.equal(all.isError, true);
    assert.match(all.content[0].text, /ENGRAM_MCP_ALL_PROJECTS=1/);
    assert.match((await s.call('forget', { ids: Array.from({ length: 21 }, (_, i) => i + 1) })).content[0].text, /1 to 20 positive integer ids/);
    assert.match((await s.call('forget', { session: 'sa' })).content[0].text, /unknown argument "session"/);
    const f = await s.call('forget', { ids: [s.r1.noteId, s.rb.noteId] });
    assert.equal(f.structuredContent.forgotten, 1, 'the other project is out of reach');
    assert.ok(s.engram.store.getNote(s.rb.noteId));
    const allowed = createMcpHandler({ engram: s.engram, env: { ENGRAM_MCP_ALL_PROJECTS: '1' }, cwd: s.a });
    const r = await allowed({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'search', arguments: { query: 'retry', all_projects: true } } });
    assert.ok(r.result.structuredContent.results.some((n) => /beta/.test(n.did)));
  } finally {
    s.done();
  }
});

test('the stdio loop answers line by line and survives bad JSON', opts, async () => {
  const s = await setup();
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (c) => (out += c));
    const done = startMcpServer({ engram: s.engram, env: {}, cwd: s.a, input, output, stderr: () => {} });
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n');
    input.write('not json\n');
    input.end('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"index","arguments":{}}}\n');
    await done;
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.id), [1, null, 2]);
    assert.equal(lines[1].error.code, -32700);
  } finally {
    s.done();
  }
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
