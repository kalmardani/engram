import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, indexPriority, formatFull } from '../src/retrieve/layers.js';
import { estimateTokens } from '../src/search/tokens.js';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const note = (id, over = {}) => ({ id, kind: 'tool', at: new Date(NOW - id * 3_600_000).toISOString(), title: `Did step number ${id} of the migration work`, outcome: 'success', importance: 2, flags: [], ...over });

test('the index never exceeds its budget, at the boundary too', () => {
  const cands = Array.from({ length: 60 }, (_, i) => note(i + 1));
  for (const budget of [40, 80, 120, 250, 400, 1000]) {
    const r = buildIndex(cands, { budget, project: 'p', now: NOW });
    assert.ok(r.tokens <= budget, `budget ${budget}, got ${r.tokens}`);
    if (r.text) assert.equal(estimateTokens(r.text), r.tokens);
  }
  const small = buildIndex(cands, { budget: 40, project: 'p', now: NOW });
  assert.deepEqual([small.text, small.shown], ['', 0], 'the frame alone does not fit, so nothing is shown');
  const def = buildIndex(cands, { budget: 250, project: 'p', now: NOW });
  assert.ok(def.shown > 0 && def.shown < 60);
  const lines = def.text.split('\n').filter((l) => l.startsWith('#'));
  assert.equal(lines.length, def.shown);
  const ids = lines.map((l) => Number(l.slice(1).split(' ')[0]));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'newest first (lower id is newer here)');
  assert.deepEqual(buildIndex([], { budget: 250 }), { text: '', tokens: 0, shown: 0, total: 0 });
});

test('the index prefers important, failed and session notes over routine reads', () => {
  const cands = [
    ...Array.from({ length: 40 }, (_, i) => note(i + 1, { importance: 1 })),
    note(100, { importance: 3, title: 'Decided to keep vectors as BLOBs' }),
    note(101, { kind: 'session', title: 'Session summary' }),
    note(102, { outcome: 'failure', title: 'Tests failed on Windows' }),
  ];
  const r = buildIndex(cands, { budget: 160, project: 'p', now: NOW });
  for (const t of ['Decided to keep vectors as BLOBs', 'Session summary (session)', 'Tests failed on Windows (failed)']) assert.ok(r.text.includes(t), t);
  assert.ok(indexPriority(note(1, { importance: 3 }), NOW) > indexPriority(note(1, { importance: 1 }), NOW));
  assert.ok(indexPriority(note(1), NOW) > indexPriority(note(400), NOW), 'newer ranks higher');
});

test('level 2 pages the raw text by characters', () => {
  const n = { id: 3, kind: 'tool', at: '2026-11-27T10:00:00.000Z', tool: 'Bash', source: 'model', outcome: 'success', title: 't', body: 'b', files: [], decisions: [], tags: [], flags: [], eventId: 9 };
  const raw = { raw: { input: { command: 'seq' }, output: 'x'.repeat(5000) }, seen: 1, redactions: 0 };
  const p1 = formatFull(n, raw, { maxChars: 2000 });
  assert.deepEqual([p1.page.offset, p1.page.length, p1.page.next], [0, 2000, 2000]);
  const last = formatFull(n, raw, { offset: 4000, maxChars: 2000 });
  assert.equal(last.page.next, null);
  assert.equal(last.page.offset + last.page.length, last.page.total);
  assert.match(p1.text, /<raw event="9" chars="\d+" offset="0" next="2000">/);
});
