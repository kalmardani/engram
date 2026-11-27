// Hand written checks for every model answer that drives logic. Unknown keys
// are rejected at every level, so an injected field can never reach code that
// might act on it, and free text fields are short.

export const OUTCOMES = ['success', 'failure', 'partial', 'unknown'];
const TAG = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const NOTE_KEYS = ['event', 'title', 'did', 'files', 'decisions', 'outcome', 'tags', 'importance'];
const SUMMARY_KEYS = ['title', 'did', 'decisions', 'outcome', 'tags'];

function str(errors, where, v, min, max) {
  if (typeof v !== 'string') errors.push(`${where}: must be a string`);
  else if (v.trim().length < min) errors.push(`${where}: at least ${min} characters`);
  else if (v.length > max) errors.push(`${where}: longer than ${max} characters`);
}

function list(errors, where, v, maxItems, check) {
  if (!Array.isArray(v)) {
    errors.push(`${where}: must be an array`);
    return;
  }
  if (v.length > maxItems) errors.push(`${where}: at most ${maxItems} items`);
  v.slice(0, maxItems).forEach((x, i) => check(`${where}[${i}]`, x));
}

function keys(errors, where, obj, allowed, required = allowed) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`${where}: unknown key "${String(k).slice(0, 40)}"`);
  for (const k of required) if (!(k in obj)) errors.push(`${where}: missing key "${k}"`);
}

function checkNoteFields(errors, where, n, { withEvent }) {
  if (withEvent) {
    keys(errors, where, n, NOTE_KEYS);
  } else keys(errors, where, n, SUMMARY_KEYS);
  str(errors, `${where}.title`, n.title, 3, 120);
  str(errors, `${where}.did`, n.did, 1, 400);
  if (withEvent) list(errors, `${where}.files`, n.files, 20, (w, x) => str(errors, w, x, 1, 300));
  list(errors, `${where}.decisions`, n.decisions, 5, (w, x) => str(errors, w, x, 1, 200));
  if (!OUTCOMES.includes(n.outcome)) errors.push(`${where}.outcome: must be one of ${OUTCOMES.join(', ')}`);
  list(errors, `${where}.tags`, n.tags, 8, (w, x) => {
    if (typeof x !== 'string' || !TAG.test(x)) errors.push(`${w}: tags are lowercase letters, digits, dot, underscore or hyphen, 1 to 32 characters`);
  });
  if (withEvent && ![1, 2, 3].includes(n.importance)) errors.push(`${where}.importance: must be 1, 2 or 3`);
}

/**
 * @param {unknown} value parsed JSON
 * @param {number} eventCount events in the batch, numbered 1..eventCount
 * @returns {{ok: true, notes: Map<number, object>} | {ok: false, errors: string[]}}
 */
export function validateNotes(value, eventCount) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['root: must be a JSON object'] };
  keys(errors, 'root', value, ['notes']);
  if (!Array.isArray(value.notes)) return { ok: false, errors: [...errors, 'notes: must be an array'] };
  const seen = new Map();
  value.notes.slice(0, eventCount + 2).forEach((n, i) => {
    const where = `notes[${i}]`;
    if (!n || typeof n !== 'object' || Array.isArray(n)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    checkNoteFields(errors, where, n, { withEvent: true });
    if (!Number.isInteger(n.event) || n.event < 1 || n.event > eventCount) errors.push(`${where}.event: must be an event number from 1 to ${eventCount}`);
    else if (seen.has(n.event)) errors.push(`${where}.event: event ${n.event} has two notes`);
    else seen.set(n.event, n);
  });
  if (value.notes.length > eventCount) errors.push(`notes: ${value.notes.length} notes for ${eventCount} events`);
  for (let e = 1; e <= eventCount; e++) if (!seen.has(e)) errors.push(`notes: no note for event ${e}`);
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  const notes = new Map();
  for (const [e, n] of seen) {
    notes.set(e, { title: n.title.trim(), did: n.did.trim(), files: n.files.map((f) => f.trim()), decisions: n.decisions.map((d) => d.trim()), outcome: n.outcome, tags: [...new Set(n.tags)], importance: n.importance });
  }
  return { ok: true, notes };
}

export function validateSummary(value) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['root: must be a JSON object'] };
  checkNoteFields(errors, 'root', value, { withEvent: false });
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return { ok: true, value: { title: value.title.trim(), did: value.did.trim(), decisions: value.decisions.map((d) => d.trim()), outcome: value.outcome, tags: [...new Set(value.tags)] } };
}

/** The rerank answer must be an ordered subset of the candidate ids, no repeats. */
export function validateRerank(value, candidateIds) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['root: must be a JSON object'] };
  keys(errors, 'root', value, ['ranked']);
  if (!Array.isArray(value.ranked)) errors.push('ranked: must be an array of note ids');
  else {
    const allowed = new Set(candidateIds);
    const seen = new Set();
    for (const id of value.ranked) {
      if (!Number.isInteger(id) || !allowed.has(id)) errors.push(`ranked: ${JSON.stringify(id).slice(0, 20)} is not a candidate id`);
      else if (seen.has(id)) errors.push(`ranked: ${id} appears twice`);
      else seen.add(id);
    }
    if (value.ranked.length === 0) errors.push('ranked: must not be empty');
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return { ok: true, ranked: value.ranked };
}
