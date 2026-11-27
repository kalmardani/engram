// The last step before any note is stored, whatever wrote it: control
// characters stripped, lengths capped, the instruction-like flag set, and the
// token size measured with the same estimator the budget uses.
import { termText } from './sanitize.js';
import { looksLikeInstructions } from './flags.js';
import { estimateTokens } from './search/tokens.js';

const clean = (s, max) => {
  const t = termText(String(s ?? '')).replace(/[\t ]+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};
const cleanList = (v, maxItems, maxLen) => (Array.isArray(v) ? v : []).map((x) => clean(x, maxLen)).filter(Boolean).slice(0, maxItems);

/** Text of a note as level 1 shows it. Used for token sizes and embeddings. */
export function noteText(n) {
  const parts = [n.title, n.body];
  if (n.files?.length) parts.push(`files: ${n.files.join(', ')}`);
  if (n.decisions?.length) parts.push(`decisions: ${n.decisions.join('; ')}`);
  if (n.tags?.length) parts.push(`tags: ${n.tags.join(', ')}`);
  return parts.filter(Boolean).join('\n');
}

/**
 * @param {object} fields kind, title, body, files, decisions, tags, outcome, importance, source, model, promptVersion
 * @param {{flagged?: boolean, extraFlags?: string[]}} [opts] flagged when the raw event already looked like instructions
 */
export function finishNote(fields, { flagged = false, extraFlags = [] } = {}) {
  const n = {
    ...fields,
    title: clean(fields.title, 120).replace(/\s*\n\s*/g, ' ') || 'Untitled',
    body: clean(fields.body, 400),
    files: cleanList(fields.files, 20, 300),
    decisions: cleanList(fields.decisions, 5, 200),
    tags: cleanList(fields.tags, 8, 32),
  };
  const flags = new Set([...(fields.flags ?? []), ...extraFlags]);
  if (flagged || looksLikeInstructions(noteText(n))) flags.add('instruction_like');
  n.flags = [...flags];
  n.noteTokens = estimateTokens(noteText(n));
  return n;
}
