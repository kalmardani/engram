import test, { after } from 'node:test';
import { openDatabaseFiles } from '../src/store/store.js';
import assert from 'node:assert/strict';
import { rrf, recencyWeight, retrievalMode, hybridSearch } from '../src/search/hybrid.js';
import { ftsQuery } from '../src/search/fts.js';
import { normalize, toBlob, fromBlob, topK } from '../src/search/vector.js';
import { openStore } from '../src/store/store.js';
import { finishNote } from '../src/note.js';
import { fakeEmbedder, needsFts5 } from './_helpers.js';

test('reciprocal rank fusion matches the hand computed trace', () => {
  // keyword: 7, 3, 9. vector: 3, 5. k = 60.
  const out = rrf([[7, 3, 9], [3, 5]]);
  const s = Object.fromEntries(out.map((r) => [r.id, Number(r.score.toFixed(6))]));
  assert.deepEqual(out.map((r) => r.id), [3, 7, 5, 9]);
  assert.equal(s[3], Number((1 / 62 + 1 / 61).toFixed(6)));
  assert.equal(s[7], Number((1 / 61).toFixed(6)));
  assert.equal(s[5], Number((1 / 62).toFixed(6)));
  assert.equal(s[9], Number((1 / 63).toFixed(6)));
  assert.deepEqual(rrf([]), []);
  assert.deepEqual(rrf([[4], []]).map((r) => r.id), [4], 'one empty list is fine');
});

test('recency weight is between 0.7 and 1, off at half life 0', () => {
  assert.equal(recencyWeight(0, 7), 1);
  assert.equal(recencyWeight(7, 7), 0.85);
  assert.ok(Math.abs(recencyWeight(3650, 7) - 0.7) < 1e-9);
  assert.equal(recencyWeight(100, 0), 1);
  assert.equal(recencyWeight(-5, 7), 1, 'a future timestamp counts as now');
});

test('retrieval mode decision table', () => {
  const m = (embedConfigured, queryEmbedded, vectorsExist, hasTerms) => retrievalMode({ embedConfigured, queryEmbedded, vectorsExist, hasTerms });
  assert.deepEqual(m(false, false, false, true), { mode: 'keyword', reason: 'no embedding provider configured' });
  assert.deepEqual(m(true, false, true, true), { mode: 'keyword', reason: 'the embedding call failed' });
  assert.deepEqual(m(true, true, false, true), { mode: 'keyword', reason: 'no vectors yet, run "engram work"' });
  assert.deepEqual(m(true, true, true, true), { mode: 'hybrid', reason: null });
  assert.deepEqual(m(true, true, true, false), { mode: 'vector', reason: null });
  assert.deepEqual(m(false, false, false, false), { mode: 'none', reason: 'the query has no searchable terms' });
});

test('FTS queries quote every term, so FTS5 syntax in the input is inert', () => {
  assert.equal(ftsQuery('the NEAR(a b) title:secret OR "x" *'), '"near"* OR "b" OR "title"* OR "secret"* OR "x"');
  assert.equal(ftsQuery('árvíztűrő fts5'), '"árvíztűrő"* OR "fts5"*');
  assert.equal(ftsQuery('?? -- **'), null);
  assert.equal(ftsQuery('what is the'), null, 'stop words only');
});

test('vectors survive the BLOB round trip and rank by cosine', () => {
  const v = normalize([3, 4]);
  assert.deepEqual([...fromBlob(toBlob(v))].map((x) => Number(x.toFixed(4))), [0.6, 0.8]);
  const rows = [{ id: 1, vec: normalize([1, 0]) }, { id: 2, vec: normalize([0.6, 0.8]) }, { id: 3, vec: normalize([1, 2, 3]) }];
  assert.deepEqual(topK(normalize([0, 1]), rows, 5).map((r) => r.id), [2, 1], 'other dimensions are skipped');
  assert.throws(() => normalize([0, 0]), /zero length/);
});

const CORPUS = [
  ['Ran node --test, store.test.js failed on FTS5 missing in Node 22.5.1', 'The bundled SQLite 3.46.0 has no fts5 module.'],
  ['Added reciprocal rank fusion to hybrid search', 'rrf with k 60 merges keyword and vector candidates.'],
  ['Fixed redaction of .env lines', 'env_assignment no longer swallows the next line on CRLF input.'],
  ['Wrote the OAuth device grant', 'Polling honours slow_down and authorization_pending.'],
  ['Read src/store/store.js', 'Schema with notes, events, vectors and the notes_fts table.'],
  ['Configured the claude CLI adapter with safe mode', 'ENGRAM_DISABLE stops hook recursion.'],
  ['Measured hook latency on macOS', 'p95 under 300 ms for a 200 KB tool output.'],
  ['Exported memory to JSONL', 'Import is idempotent by origin key.'],
];
const QUERIES = [
  ['fts5 node 22', 0],
  ['rank fusion', 1],
  ['redacting dotenv secrets', 2],
  ['device authorization polling', 3],
  ['notes_fts schema', 4],
  ['hook recursion claude', 5],
  ['latency of the hook', 6],
  ['jsonl export import', 7],
];

test('small retrieval eval: recall at 3 for keyword, vector and hybrid', { skip: needsFts5 }, async (t) => {
  const store = await openStore(':memory:');
  store.ensureProject('0123456789abcdef', '/eval');
  const sid = store.ensureSession('0123456789abcdef', 'eval');
  const emb = fakeEmbedder();
  const ids = [];
  for (const [title, body] of CORPUS) {
    const n = finishNote({ kind: 'tool', title, body, files: [], decisions: [], tags: [], outcome: 'success', importance: 2, source: 'model' });
    const id = store.insertNote({ ...n, projectId: '0123456789abcdef', sessionId: sid, at: Date.now() });
    ids.push(id);
    store.putVector(id, emb.model, (await emb.embed([`${title}\n${body}`]))[0]);
  }
  const recall = async (embedder, keywordOff) => {
    let hit = 0;
    for (const [q, want] of QUERIES) {
      const r = await hybridSearch({ store, projectId: '0123456789abcdef', query: keywordOff ? '' : q, limit: 3, embedder, minVectorScore: -1 });
      const got = keywordOff ? (await hybridSearch({ store, projectId: '0123456789abcdef', query: '??', limit: 3, embedder: { model: emb.model, embed: () => emb.embed([q]) }, minVectorScore: -1 })).results : r.results;
      if (got.slice(0, 3).some((x) => x.id === ids[want])) hit++;
    }
    return hit / QUERIES.length;
  };
  const keyword = await recall(null, false);
  const vector = await recall(emb, true);
  const hybrid = await recall(emb, false);
  t.diagnostic(`recall@3 keyword ${keyword}, vector ${vector}, hybrid ${hybrid}`);
  assert.ok(hybrid >= keyword, `hybrid ${hybrid} is not below keyword ${keyword}`);
  assert.ok(keyword >= 0.75, `keyword recall ${keyword}`);
  store.close();
});

after(() => assert.deepEqual(openDatabaseFiles(), [], 'every database handle is closed'));
