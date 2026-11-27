import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { fetchWithRetry, safeOrigin } from '../src/http.js';
import { resolveProviderConfig, createProvider, createAuth, ConfigError } from '../src/model/provider.js';
import { createClaudeCliAdapter, claudeArgs } from '../src/model/claude-cli.js';
import { createCodexCliAdapter } from '../src/model/codex-cli.js';
import { claudeStatus, codexStatus, loginWithCli, cliEnv } from '../src/auth/subscription.js';
import { authStatus, renderAuthStatus } from '../src/auth/status.js';
import { resolveEmbedConfig, createEmbedder, fakeVector } from '../src/embed/provider.js';
import { dot } from '../src/search/vector.js';
import { tmpDir, rm } from './_helpers.js';

const noSleep = async () => {};

function res(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('fetchWithRetry retries 429 and 5xx, honours Retry-After, not 4xx, and hides query strings', async () => {
  const waits = [];
  let n = 0;
  const f = async () => [res(429, {}, { 'retry-after': '2' }), res(503, {}), res(200, { ok: true })][n++];
  const r = await fetchWithRetry('https://x.test/a?key=secret', {}, { fetch: f, sleep: async (ms) => waits.push(ms) });
  assert.equal(r.status, 200);
  assert.equal(waits[0], 2000);
  assert.equal(waits.length, 2);
  let m = 0;
  const bad = await fetchWithRetry('https://x.test', {}, { fetch: async () => (m++, res(400, {})), sleep: noSleep });
  assert.deepEqual([bad.status, m], [400, 1]);
  const err = await fetchWithRetry('https://x.test/p?token=abc', {}, { fetch: async () => { throw new TypeError('fetch failed'); }, sleep: noSleep, retries: 2 }).catch((e) => e);
  assert.match(err.message, /https:\/\/x\.test\/p failed/);
  assert.doesNotMatch(err.message, /token=abc/);
  assert.equal(safeOrigin('https://a.b/c?d=e'), 'https://a.b/c');
});

test('provider config: none by default, and the auth dimension rules', () => {
  assert.equal(resolveProviderConfig({}, {}).provider, 'none');
  assert.equal(createProvider(resolveProviderConfig({}, {})), null);
  assert.throws(() => resolveProviderConfig({ provider: 'openai' }, {}), /needs a model id/);
  assert.throws(() => resolveProviderConfig({ provider: 'openai', model: 'm', auth: 'subscription' }, {}), /only through the official CLIs/);
  assert.throws(() => resolveProviderConfig({ provider: 'claude-cli', auth: 'api-key' }, {}), /signs in through its own CLI/);
  assert.throws(() => resolveProviderConfig({ provider: 'fake', auth: 'oauth' }, {}), /takes no auth/);
  assert.throws(() => resolveProviderConfig({ provider: 'openai', model: 'm' }, { ENGRAM_OPENAI_BASE_URL: 'http://gateway.example/v1' }), /must use https/);
  assert.throws(() => resolveProviderConfig({ provider: 'x' }, {}), ConfigError);
  const c = resolveProviderConfig({ provider: 'anthropic', model: 'm' }, { ENGRAM_MAX_TOKENS: '3000' });
  assert.deepEqual([c.auth, c.maxTokens, c.apiKeyEnv, c.baseUrl], ['api-key', 3000, 'ANTHROPIC_API_KEY', 'https://api.anthropic.com']);
  assert.equal(resolveProviderConfig({ provider: 'codex-cli' }, {}).auth, 'subscription');
  assert.equal(resolveProviderConfig({ provider: 'openai', model: 'm' }, { ENGRAM_API_KEY_ENV: 'MY_KEY' }).apiKeyEnv, 'MY_KEY');
});

test('api-key auth: a missing key is an error except for a local OpenAI compatible server', async () => {
  assert.throws(() => createAuth({ auth: 'api-key', provider: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { env: {} }), /ANTHROPIC_API_KEY is not set/);
  const local = createAuth({ auth: 'api-key', provider: 'openai', apiKeyEnv: 'OPENAI_API_KEY', baseUrl: 'http://127.0.0.1:11434/v1' }, { env: {} });
  assert.equal(await local.bearer(), null);
});

async function jsonServer(handler) {
  const seen = [];
  const server = http.createServer(async (req, resp) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    const [status, payload] = handler(seen.length, seen.at(-1));
    resp.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('openai adapter talks chat completions to a local server', async () => {
  const s = await jsonServer(() => [200, { model: 'local-7b', choices: [{ message: { content: '{"x":1}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } }]);
  try {
    const cfg = resolveProviderConfig({ provider: 'openai', model: 'local-7b' }, { ENGRAM_OPENAI_BASE_URL: `${s.base}/v1` });
    const p = createProvider(cfg, { env: { OPENAI_API_KEY: 'sk-test' } });
    const out = await p.complete({ system: 'sys', user: 'usr' });
    assert.equal(out.text, '{"x":1}');
    assert.deepEqual([out.usage.inputTokens, out.usage.outputTokens], [10, 3]);
    assert.equal(s.seen[0].url, '/v1/chat/completions');
    assert.equal(s.seen[0].headers.authorization, 'Bearer sk-test');
    assert.equal(s.seen[0].body.max_tokens, 2048);
    assert.deepEqual(s.seen[0].body.messages.map((m) => m.role), ['system', 'user']);
  } finally {
    await s.close();
  }
});

test('anthropic adapter sends x-api-key, or a bearer token with OAuth, and refreshes once on 401', async () => {
  const s = await jsonServer((n) =>
    n === 2 ? [401, { type: 'error', error: { type: 'authentication_error' } }] : [200, { model: 'm-1', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 5, output_tokens: 1 }, stop_reason: 'end_turn' }],
  );
  try {
    const cfg = resolveProviderConfig({ provider: 'anthropic', model: 'm-1' }, { ENGRAM_ANTHROPIC_BASE_URL: s.base });
    const p = createProvider(cfg, { env: { ANTHROPIC_API_KEY: 'key-1' } });
    assert.equal((await p.complete({ system: 's', user: 'u' })).text, 'hi');
    assert.equal(s.seen[0].headers['x-api-key'], 'key-1');
    assert.equal(s.seen[0].url, '/v1/messages');
    const { createAnthropicAdapter } = await import('../src/model/anthropic.js');
    const tokens = [];
    const oauthAuth = { kind: 'oauth', canRefresh: true, bearer: async ({ forceRefresh }) => (tokens.push(forceRefresh), forceRefresh ? 'tok-2' : 'tok-1') };
    const a = createAnthropicAdapter({ baseUrl: s.base, model: 'm-1', maxTokens: 100, timeoutMs: 5000, auth: oauthAuth });
    assert.equal((await a.complete({ system: 's', user: 'u' })).text, 'hi');
    assert.equal(s.seen[1].headers.authorization, 'Bearer tok-1');
    assert.equal(s.seen[2].headers.authorization, 'Bearer tok-2');
    assert.deepEqual(tokens, [false, true]);
  } finally {
    await s.close();
  }
});

function fakeRunner(script) {
  const calls = [];
  return {
    calls,
    async run(cmd, args, opts) {
      calls.push({ cmd, args, opts });
      return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, ms: 1, ...script(cmd, args, opts, calls.length) };
    },
    async runInteractive(cmd, args) {
      calls.push({ cmd, args, interactive: true });
      return 0;
    },
  };
}

test('claude-cli adapter: no tools, no MCP, safe mode, prompt on stdin, recursion guard in the env', async () => {
  const runner = fakeRunner(() => ({
    stdout: JSON.stringify({ type: 'result', is_error: false, result: '{"ok":true}', total_cost_usd: 0.01, usage: { input_tokens: 4, cache_read_input_tokens: 6, output_tokens: 2 }, modelUsage: { 'claude-x-1': {} } }),
  }));
  const a = createClaudeCliAdapter({ model: null, timeoutMs: 1000, runner, env: { ENGRAM_OAUTH_CLIENT_SECRET: 'cs', PATH: process.env.PATH } });
  const out = await a.complete({ system: 'SYS', user: 'USER' });
  assert.equal(out.text, '{"ok":true}');
  assert.equal(out.model, 'claude-x-1');
  assert.deepEqual([out.usage.inputTokens, out.usage.outputTokens, out.usage.costUsd], [10, 2, 0.01]);
  const c = runner.calls[0];
  assert.equal(c.cmd, 'claude');
  assert.deepEqual(c.args, ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--safe-mode', '--system-prompt', 'SYS']);
  assert.equal(c.opts.input, 'USER');
  assert.equal(c.opts.env.ENGRAM_DISABLE, '1', 'hooks the CLI runs cannot call engram again');
  assert.equal(c.opts.env.ENGRAM_OAUTH_CLIENT_SECRET, undefined);
  assert.ok(!c.args.includes('USER'));
  assert.deepEqual(claudeArgs({ system: 's', model: 'm', safeMode: false, maxBudgetUsd: '0.5' }).slice(-5), ['s', '--model', 'm', '--max-budget-usd', '0.5']);
});

test('claude-cli adapter drops --safe-mode once for an older CLI, retries transient errors, reports missing sign in', async () => {
  const old = fakeRunner((cmd, args) => (args.includes('--safe-mode') ? { code: 1, stderr: "error: unknown option '--safe-mode'" } : { stdout: JSON.stringify({ is_error: false, result: 'x' }) }));
  const a = createClaudeCliAdapter({ timeoutMs: 1000, runner: old, env: {}, sleep: noSleep });
  assert.equal((await a.complete({ system: 's', user: 'u' })).text, 'x');
  assert.equal((await a.complete({ system: 's', user: 'u' })).text, 'x');
  assert.deepEqual(old.calls.map((c) => c.args.includes('--safe-mode')), [true, false, false], 'remembered after the first fallback');
  const flaky = fakeRunner((cmd, args, opts, n) => (n === 1 ? { code: 1, stderr: 'API Error: 529 overloaded' } : { stdout: JSON.stringify({ is_error: false, result: 'y' }) }));
  assert.equal((await createClaudeCliAdapter({ timeoutMs: 1000, runner: flaky, env: {}, sleep: noSleep }).complete({ system: 's', user: 'u' })).text, 'y');
  const notSigned = createClaudeCliAdapter({ timeoutMs: 1000, runner: fakeRunner(() => ({ code: 1, stdout: JSON.stringify({ is_error: true, result: 'Not logged in. Please run /login' }) })), env: {}, sleep: noSleep });
  await assert.rejects(notSigned.complete({ system: 's', user: 'u' }), /engram auth login claude/);
});

test('codex-cli adapter runs exec in a read only sandbox and reads the last message', async () => {
  const runner = fakeRunner((cmd, args) => {
    fs.writeFileSync(args[args.indexOf('-o') + 1], '{"from":"codex"}');
    return {};
  });
  const a = createCodexCliAdapter({ model: null, timeoutMs: 1000, runner, env: {} });
  assert.equal((await a.complete({ system: 'S', user: 'U' })).text, '{"from":"codex"}');
  const c = runner.calls[0];
  assert.equal(c.cmd, 'codex');
  for (const flag of ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-rules']) assert.ok(c.args.includes(flag), flag);
  assert.equal(c.args[c.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(c.args.at(-1), '-');
  assert.equal(c.opts.input, 'S\n\nU');
  assert.equal(c.opts.env.ENGRAM_DISABLE, '1');
});

test('subscription status and login use only the official CLI commands', async () => {
  const runner = fakeRunner((cmd, args) => {
    if (args[0] === '--version') return { stdout: cmd === 'claude' ? '2.1.0 (Claude Code)\n' : 'codex-cli 0.1.0\n' };
    if (cmd === 'claude' && args[0] === 'auth') return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'person@example.com', orgName: 'Org' }) };
    if (cmd === 'claude' && args[0] === '-p') return { stdout: JSON.stringify({ is_error: false, result: 'OK' }) };
    if (cmd === 'codex' && args[0] === 'login') return { code: 1, stdout: 'Not logged in' };
    return { code: 1 };
  });
  const cs = await claudeStatus({ runner, env: {} });
  assert.deepEqual(cs, { installed: true, version: '2.1.0 (Claude Code)', signedIn: true, method: 'claude.ai' });
  assert.ok(!JSON.stringify(cs).includes('person@example.com'));
  assert.equal((await codexStatus({ runner, env: {} })).signedIn, false);
  const claude = await loginWithCli('claude', { runner, env: {}, print: () => {} });
  assert.equal(claude.ok, true);
  assert.ok(!runner.calls.some((c) => c.interactive), 'already signed in, no interactive login');
  const before = runner.calls.length;
  await loginWithCli('chatgpt', { runner, env: {}, print: () => {} });
  assert.deepEqual(runner.calls.slice(before).filter((c) => c.interactive).map((c) => [c.cmd, ...c.args]), [['codex', 'login']]);
  assert.ok(runner.calls.every((c) => c.interactive || c.opts.env.ENGRAM_DISABLE === '1'));
  assert.equal(cliEnv({ A: '1' }).ENGRAM_DISABLE, '1');
});

test('subscription login prints the install hint when the CLI is missing', async () => {
  const runner = { run: async () => { const e = new Error('spawn claude ENOENT'); e.code = 'ENOENT'; throw e; }, runInteractive: async () => 0 };
  const r = await loginWithCli('claude', { runner, env: {}, print: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.message, /claude CLI not found. Install the official/);
});

test('auth status covers every connection type and never prints a secret', async () => {
  const runner = fakeRunner((cmd, args) => (args[0] === '--version' ? { stdout: `${cmd} 1.0\n` } : cmd === 'claude' ? { stdout: '{"loggedIn":false}' } : { code: 0, stdout: 'Logged in using ChatGPT' }));
  const dir = tmpDir();
  try {
    const env = { OPENAI_API_KEY: 'sk-very-secret', ENGRAM_CONFIG_DIR: dir, ENGRAM_OAUTH_TOKEN_URL: 'https://id.example/token', ENGRAM_OAUTH_CLIENT_ID: 'cid', ENGRAM_OAUTH_AUTH_URL: 'https://id.example/auth', ENGRAM_EMBED_BASE_URL: 'https://emb.example/v1?k=1' };
    const s = await authStatus({ env, runner });
    const text = renderAuthStatus(s);
    assert.match(text, /OPENAI_API_KEY set, ANTHROPIC_API_KEY not set/);
    assert.match(text, /oauth +grant pkce, no token/);
    assert.match(text, /claude-cli +claude 1\.0, not signed in, run "engram auth login claude"/);
    assert.match(text, /codex-cli +codex 1\.0, signed in \(chatgpt\)/);
    assert.match(text, /embedding +https:\/\/emb\.example\/v1, OPENAI_API_KEY set/);
    assert.doesNotMatch(text + JSON.stringify(s), /sk-very-secret|k=1/);
  } finally {
    rm(dir);
  }
});

test('embedding config: off by default, https or loopback, dimensions in the model id', () => {
  assert.equal(resolveEmbedConfig({}), null);
  assert.throws(() => resolveEmbedConfig({ ENGRAM_EMBED_BASE_URL: 'https://e.test/v1' }), /ENGRAM_EMBED_MODEL/);
  assert.throws(() => resolveEmbedConfig({ ENGRAM_EMBED_BASE_URL: 'http://e.test/v1', ENGRAM_EMBED_MODEL: 'm' }), /must use https/);
  assert.throws(() => resolveEmbedConfig({ ENGRAM_EMBED_MODEL: 'm', ENGRAM_EMBED_AUTH: 'none' }), /only for a localhost/);
  const local = resolveEmbedConfig({ ENGRAM_EMBED_BASE_URL: 'http://127.0.0.1:11434/v1', ENGRAM_EMBED_MODEL: 'nomic' });
  assert.deepEqual([local.provider, local.auth], ['openai', 'none']);
  const dim = resolveEmbedConfig({ ENGRAM_EMBED_MODEL: 'text-embed', ENGRAM_EMBED_DIM: '256' });
  assert.equal(createEmbedder(dim, { env: { OPENAI_API_KEY: 'k' } }).model, 'text-embed@256');
  assert.throws(() => resolveEmbedConfig({ ENGRAM_EMBED_MODEL: 'm', ENGRAM_EMBED_DIM: '3' }), /between 8 and 8192/);
  const a = fakeVector('sqlite fts5 search');
  assert.ok(dot(a, fakeVector('fts5 sqlite searching')) > dot(a, fakeVector('oauth device grant')));
});

test('openai compatible embeddings against a local server, batched, checked and normalised', async () => {
  const s = await jsonServer((n, req) => [200, { data: req.body.input.map((t, i) => ({ index: i, embedding: Array.from({ length: 8 }, (_, k) => (k === (t.length % 8) ? 3 : 0)) })) }]);
  try {
    const cfg = resolveEmbedConfig({ ENGRAM_EMBED_BASE_URL: `${s.base}/v1`, ENGRAM_EMBED_MODEL: 'local-embed', ENGRAM_EMBED_DIM: '8' });
    const e = createEmbedder(cfg, { env: {} });
    const texts = Array.from({ length: 40 }, (_, i) => 'x'.repeat(i + 1));
    const v = await e.embed(texts);
    assert.equal(v.length, 40);
    assert.equal(s.seen.length, 2, 'batches of 32');
    assert.equal(s.seen[0].url, '/v1/embeddings');
    assert.deepEqual([s.seen[0].body.model, s.seen[0].body.dimensions, s.seen[0].headers.authorization], ['local-embed', 8, undefined]);
    assert.ok(Math.abs(dot(v[0], v[0]) - 1) < 1e-6);
  } finally {
    await s.close();
  }
  const bad = await jsonServer(() => [200, { data: [{ embedding: ['x'] }] }]);
  try {
    const e = createEmbedder(resolveEmbedConfig({ ENGRAM_EMBED_BASE_URL: `${bad.base}/v1`, ENGRAM_EMBED_MODEL: 'm' }), { env: {} });
    await assert.rejects(e.embed(['a']), /invalid vector/);
    await assert.rejects(e.embed(['a', 'b']), /wrong number of vectors/);
  } finally {
    await bad.close();
  }
});
