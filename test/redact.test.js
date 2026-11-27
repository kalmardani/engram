import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { redactText, redactValue, isSecretKey } from '../src/redact.js';
import { createFakeAdapter } from '../src/model/fake.js';
import { openStore } from '../src/store/store.js';
import { SECRETS, secretsEvent, MUST_NOT_APPEAR } from './fixtures/secrets.js';
import { testEngram, tmpDir, rm, makeProject, needsFts5, notesAnswer } from './_helpers.js';
import { exportLines } from '../src/transfer.js';

test('each key shape is redacted', () => {
  for (const [name, value] of Object.entries(SECRETS)) {
    if (name === 'sshBody' || name === 'dbPassword' || name === 'session') continue;
    const r = redactText(`value: ${value} end`);
    assert.ok(!r.text.includes(value), `${name} survived: ${r.text}`);
    assert.match(r.text, /\[REDACTED:[a-z_]+\]/);
  }
});

test('private key blocks, also when cut off, are redacted whole', () => {
  const block = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA1', '-----END RSA PRIVATE KEY-----'].join('\n');
  assert.equal(redactText(`a\n${block}\nb`).text, 'a\n[REDACTED:private_key]\nb');
  const cut = redactText('x\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg and the output was truncated here');
  assert.equal(cut.text, 'x\n[REDACTED:private_key]');
  assert.equal(redactText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----').text, '[REDACTED:private_key]');
});

test('.env, shell, YAML and JSON assignments with secret names', () => {
  const env = ['DB_PASSWORD=hunter2', 'export GITHUB_TOKEN="abc"', 'api_key: zzz', 'client_secret = yyy', 'SESSION_SECRET=s', 'EMPTY_TOKEN=', 'PORT=3000', 'author: Someone', 'MAX_TOKENS=4096', 'tokenizer: unicode61'].join('\r\n');
  const out = redactText(env).text.split('\r\n');
  assert.equal(out[0], 'DB_PASSWORD=[REDACTED:env_assignment]');
  assert.equal(out[1], 'export GITHUB_TOKEN=[REDACTED:env_assignment]');
  assert.equal(out[2], 'api_key: [REDACTED:env_assignment]');
  assert.equal(out[3], 'client_secret = [REDACTED:env_assignment]');
  assert.equal(out[4], 'SESSION_SECRET=[REDACTED:env_assignment]');
  assert.deepEqual(out.slice(5), ['EMPTY_TOKEN=', 'PORT=3000', 'author: Someone', 'MAX_TOKENS=4096', 'tokenizer: unicode61']);
  assert.equal(redactText('{"password": "p4ss", "user": "bob"}').text, '{"password": "[REDACTED:secret_field]", "user": "bob"}');
  assert.equal(redactText('cd app && NPM_TOKEN=abc123 npm publish').text, 'cd app && NPM_TOKEN=[REDACTED:inline_assignment] npm publish');
  assert.equal(redactText('GET /login?user=bob&password=pw1').text, 'GET /login?user=bob&password=[REDACTED:inline_assignment]');
});

test('URL credentials, authorization headers and connection strings', () => {
  assert.equal(redactText('postgres://app:pw123@db/x').text, 'postgres://app:[REDACTED:url_credentials]@db/x');
  assert.equal(redactText('Authorization: Basic dXNlcjpwYXNz').text, 'Authorization: Basic [REDACTED:authorization]');
  assert.match(redactText('curl -H "authorization: bearer abcdefghijklmnopqrstuvwxyz"').text, /bearer \[REDACTED:authorization\]/);
  assert.equal(redactText('AccountName=a;AccountKey=abcd1234==;Suffix').text, 'AccountName=a;AccountKey=[REDACTED:connection_string_secret];Suffix');
});

test('ordinary text is left alone (no false positives on common shapes)', () => {
  const plain = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'id 123e4567-e89b-12d3-a456-426614174000',
    'https://example.test/path?page=2',
    'const tokens = estimateTokens(text);',
    'sk-learn is a library',
    'skip_tools: Read',
    'The author field is optional.',
  ].join('\n');
  const r = redactText(plain);
  assert.equal(r.text, plain);
  assert.equal(r.count, 0);
});

test('redactValue replaces values under secret named keys and walks arrays', () => {
  const r = redactValue({ headers: { Authorization: 'x' }, list: [{ apiKey: 'k' }, `t ${SECRETS.github}`], tokens: 12, nested: { password: '' } });
  assert.deepEqual(r.value, { headers: { Authorization: '[REDACTED:secret_field]' }, list: [{ apiKey: '[REDACTED:secret_field]' }, 't [REDACTED:github_token]'], tokens: 12, nested: { password: '' } });
  assert.equal(r.count, 3);
  assert.ok(isSecretKey('client_secret') && isSecretKey('DB_PASSWORD') && !isSecretKey('max_tokens') && !isSecretKey('author'));
});

test('secrets never reach the database file, the FTS index, the model prompt, the embedder or the export', { skip: needsFts5 }, async () => {
  const base = tmpDir();
  try {
    const project = makeProject(base, 'app');
    const file = path.join(base, 'mem.sqlite');
    const store = await openStore(file);
    const model = createFakeAdapter({ responses: [(req) => notesAnswer(req)] });
    const embedded = [];
    const embedder = { model: 'spy-8', embed: async (texts) => texts.map((t) => (embedded.push(t), Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]))) };
    const { engram } = await testEngram({ cwd: project, provider: model, embedder, store, base, env: { ENGRAM_COMPRESS: 'off' } });
    const r = await engram.record(secretsEvent(project));
    assert.equal(r.action, 'record');
    assert.ok(r.redactions >= 10, `redactions ${r.redactions}`);
    await engram.work();
    const exported = [...exportLines(engram, { dir: project, withRaw: true })].join('\n');
    const index = engram.index({ dir: project }).text;
    const full = engram.get({ dir: project, id: r.noteId }).text;
    store.close();
    const bytes = Buffer.concat(['', '-wal'].map((s) => (fs.existsSync(file + s) ? fs.readFileSync(file + s) : Buffer.alloc(0)))).toString('latin1');
    const haystacks = { db: bytes, prompt: model.requests.map((q) => q.system + q.user).join('\n'), embed: embedded.join('\n'), exported, index, full };
    assert.ok(model.requests.length >= 1, 'the model was called');
    for (const [where, text] of Object.entries(haystacks)) {
      for (const s of MUST_NOT_APPEAR) assert.ok(!text.includes(s), `${where} contains ${s.slice(0, 12)}...`);
    }
    assert.match(full, /\[REDACTED:/);
  } finally {
    rm(base);
  }
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
