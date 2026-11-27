// Export and import as JSON lines. An export is human readable and holds the
// notes of one project, optionally with their raw events. An import file is
// untrusted: every line is checked against a closed shape, every string is
// redacted again and capped, and each note is inserted once per origin key.
import { createHash } from 'node:crypto';
import { redactValue, redactText } from './redact.js';
import { finishNote } from './note.js';
import { OUTCOMES } from './compress/schema.js';
import { renderValue } from './events.js';
import { estimateTokens } from './search/tokens.js';
import { RAW_CAP } from './engram.js';

export const FORMAT = 'engram-export';
const NOTE_KEYS = ['type', 'origin', 'kind', 'at', 'session', 'tool', 'title', 'body', 'files', 'decisions', 'tags', 'outcome', 'importance', 'source', 'flags', 'raw'];
const MAX_LINES = 200_000;
const MAX_LINE = 2 * 1024 * 1024;

export class ImportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

export function originOf(n) {
  return n.origin ?? createHash('sha256').update(`${n.kind}\n${n.at}\n${n.sessionKey ?? ''}\n${n.title}\n${n.body}`).digest('hex').slice(0, 32);
}

/** @returns {Generator<string>} JSONL lines without newlines */
export function* exportLines(engram, { dir, withRaw = false } = {}) {
  const project = engram.projectFor(dir);
  const notes = engram.store.exportNotes(project.id);
  yield JSON.stringify({ type: 'header', format: FORMAT, version: 1, engram: engram.version, project: project.path, notes: notes.length, exported_at: new Date().toISOString(), with_raw: withRaw });
  for (const n of notes) {
    const line = {
      type: 'note',
      origin: originOf(n),
      kind: n.kind,
      at: n.at,
      session: n.sessionKey,
      tool: n.tool,
      title: n.title,
      body: n.body,
      files: n.files,
      decisions: n.decisions,
      tags: n.tags,
      outcome: n.outcome,
      importance: n.importance,
      source: n.source,
      flags: n.flags,
    };
    if (withRaw && n.eventId) {
      const r = engram.store.eventRaw(project.id, n.eventId);
      if (r) line.raw = r.raw;
    }
    yield JSON.stringify(line);
  }
}

function checkLine(o, i) {
  const where = `line ${i}`;
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new ImportError(`${where}: not a JSON object`);
  for (const k of Object.keys(o)) if (!NOTE_KEYS.includes(k)) throw new ImportError(`${where}: unknown key "${k.slice(0, 40)}"`);
  if (o.type !== 'note') throw new ImportError(`${where}: type must be "note"`);
  if (!['tool', 'prompt', 'session'].includes(o.kind)) throw new ImportError(`${where}: kind must be tool, prompt or session`);
  if (typeof o.title !== 'string' || !o.title.trim()) throw new ImportError(`${where}: title is required`);
  if (typeof o.body !== 'string') throw new ImportError(`${where}: body must be a string`);
  if (!Number.isFinite(Date.parse(o.at))) throw new ImportError(`${where}: at must be an ISO date`);
  for (const k of ['files', 'decisions', 'tags', 'flags']) {
    if (o[k] !== undefined && (!Array.isArray(o[k]) || !o[k].every((x) => typeof x === 'string'))) throw new ImportError(`${where}: ${k} must be a list of strings`);
  }
  if (o.outcome !== undefined && !OUTCOMES.includes(o.outcome)) throw new ImportError(`${where}: outcome must be one of ${OUTCOMES.join(', ')}`);
  if (o.importance !== undefined && ![1, 2, 3].includes(o.importance)) throw new ImportError(`${where}: importance must be 1, 2 or 3`);
  if (o.session !== undefined && o.session !== null && (typeof o.session !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(o.session))) throw new ImportError(`${where}: bad session id`);
  if (o.origin !== undefined && (typeof o.origin !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(o.origin))) throw new ImportError(`${where}: bad origin`);
  if (o.tool !== undefined && o.tool !== null && (typeof o.tool !== 'string' || o.tool.length > 100)) throw new ImportError(`${where}: bad tool name`);
}

/**
 * Import JSONL text into the current project.
 * @returns {{imported: number, repeated: number, lines: number}}
 */
export function importText(engram, text, { dir } = {}) {
  const project = engram.projectFor(dir);
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  if (lines.length > MAX_LINES) throw new ImportError(`more than ${MAX_LINES} lines`);
  let imported = 0;
  let repeated = 0;
  let count = 0;
  const parsed = [];
  lines.forEach((l, idx) => {
    if (!l.trim()) return;
    if (l.length > MAX_LINE) throw new ImportError(`line ${idx + 1}: longer than 2 MB`);
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      throw new ImportError(`line ${idx + 1}: not valid JSON`);
    }
    if (o?.type === 'header') {
      if (o.format !== FORMAT) throw new ImportError(`line ${idx + 1}: not an engram export`);
      return;
    }
    checkLine(o, idx + 1);
    parsed.push(o);
  });
  for (const o of parsed) {
    count++;
    const sessionKey = o.session ? `imported:${o.session}`.slice(0, 128) : 'imported';
    const sessionId = engram.store.ensureSession(project.id, sessionKey, Date.parse(o.at));
    engram.store.markSummarized(sessionId);
    const r = (s) => redactText(s).text;
    const fields = {
      kind: o.kind,
      title: r(o.title),
      body: r(o.body),
      files: (o.files ?? []).map(r),
      decisions: (o.decisions ?? []).map(r),
      tags: (o.tags ?? []).filter((t) => /^[a-z0-9][a-z0-9._-]{0,31}$/.test(t)),
      outcome: o.outcome ?? 'unknown',
      importance: o.importance ?? 1,
      source: 'imported',
    };
    const note = finishNote(fields, { extraFlags: ['imported', ...(o.flags ?? []).filter((f) => f === 'instruction_like')] });
    let raw = null;
    if (o.raw !== undefined && o.kind === 'tool') {
      const red = redactValue(o.raw);
      let json = JSON.stringify(red.value);
      if (json.length > RAW_CAP) json = JSON.stringify({ input: null, output: `${json.slice(0, RAW_CAP - 100)} [cut]`, truncated: true });
      const plain = renderValue(red.value);
      raw = { json, hash: createHash('sha256').update(`${o.tool ?? ''}\n${json}`).digest('hex'), tokens: estimateTokens(plain), redactions: red.count };
    }
    const id = engram.store.importNote(project.id, sessionId, { ...note, at: o.at, tool: o.tool ?? null, origin: o.origin ?? originOf({ ...o, sessionKey: o.session }) }, raw);
    if (id === null) repeated++;
    else imported++;
  }
  return { imported, repeated, lines: count, project };
}
