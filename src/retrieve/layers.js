// The three retrieval levels (ADR 0006). Level 0 is the session start index
// under a hard token budget, level 1 is search results as notes, level 2 is one
// note with its raw event, paged by characters.
import { estimateTokens } from '../search/tokens.js';
import { renderValue } from '../events.js';
import { DATA_NOTICE, noteBlock, openTag, neutral, minute } from './wrap.js';

/** Priority for the index: importance, session summaries, failures, and recency. */
export function indexPriority(n, nowMs) {
  const ageDays = Math.max(0, (nowMs - Date.parse(n.at)) / 86_400_000);
  return n.importance + (n.kind === 'session' ? 1 : 0) + (n.outcome === 'failure' ? 0.5 : 0) + 2 * 2 ** (-ageDays / 7);
}

function indexLine(n) {
  const mark = [n.kind === 'session' ? 'session' : null, n.outcome === 'failure' ? 'failed' : null, n.flags?.includes('instruction_like') ? 'flagged' : null].filter(Boolean);
  const title = neutral(n.title).replace(/\s+/g, ' ');
  return `#${n.id} ${String(n.at).slice(5, 10)} ${title}${mark.length ? ` (${mark.join(', ')})` : ''}`;
}

/**
 * Build the level 0 index. Never exceeds `budget` estimated tokens; when even
 * the frame does not fit, the result is empty.
 * @returns {{text: string, tokens: number, shown: number, total: number}}
 */
export function buildIndex(candidates, { budget = 250, project = '', total = candidates.length, now = Date.now() } = {}) {
  const head = `${openTag('engram-index', { project, notes: total })}\n${DATA_NOTICE} Detail on request with the engram search and get tools, or "engram get <id>".`;
  const tail = '</engram-index>';
  const frame = estimateTokens(`${head}\n${tail}`);
  if (candidates.length === 0 || frame + 8 > budget) return { text: '', tokens: 0, shown: 0, total };
  const ranked = [...candidates].sort((a, b) => indexPriority(b, now) - indexPriority(a, now) || b.id - a.id);
  const picked = [];
  let used = frame;
  for (const n of ranked) {
    const l = indexLine(n);
    const cost = estimateTokens(l) + 1;
    if (used + cost > budget) continue;
    picked.push({ n, l });
    used += cost;
  }
  if (picked.length === 0) return { text: '', tokens: 0, shown: 0, total };
  picked.sort((a, b) => Date.parse(b.n.at) - Date.parse(a.n.at) || b.n.id - a.n.id);
  const text = `${head}\n${picked.map((p) => p.l).join('\n')}\n${tail}`;
  return { text, tokens: estimateTokens(text), shown: picked.length, total };
}

/** Level 1, search results as quoted notes. */
export function formatSearch(notes, { query, project, mode, reason, allProjects = false }) {
  const head = openTag('engram-memory', { query, project: allProjects ? 'all' : project, results: notes.length, mode });
  const lines = [head, DATA_NOTICE];
  if (reason) lines.push(`Search mode ${mode}, because ${neutral(reason)}.`);
  if (notes.length === 0) lines.push('No matching notes.');
  for (const n of notes) lines.push(noteBlock(n));
  lines.push('</engram-memory>');
  return lines.join('\n');
}

/** Level 2, one note and a page of its raw event. */
export function formatFull(note, raw, { offset = 0, maxChars = 20_000, project } = {}) {
  const lines = [openTag('engram-memory', { project, note: note.id, level: 2 }), DATA_NOTICE, noteBlock(note)];
  let page = null;
  if (raw) {
    const text = `INPUT\n${renderValue(raw.raw.input)}\nOUTPUT\n${renderValue(raw.raw.output)}`;
    const start = Math.max(0, Math.min(offset, text.length));
    const slice = text.slice(start, start + maxChars);
    page = { offset: start, length: slice.length, total: text.length, next: start + slice.length < text.length ? start + slice.length : null };
    lines.push(openTag('raw', { event: note.eventId, chars: text.length, offset: start, next: page.next ?? '', seen: raw.seen > 1 ? raw.seen : null, redactions: raw.redactions || null }));
    lines.push(neutral(slice));
    lines.push('</raw>');
  }
  lines.push('</engram-memory>');
  return { text: lines.join('\n'), page };
}

/** Timeline lines, oldest first. */
export function formatTimeline(notes, { project }) {
  const lines = [openTag('engram-timeline', { project, notes: notes.length }), DATA_NOTICE];
  for (const n of notes) {
    const tool = n.kind === 'tool' ? neutral(n.tool ?? '') : n.kind;
    const what = n.title.startsWith(`${n.tool} `) ? '' : `${tool} `;
    const flag = n.flags?.includes('instruction_like') ? ' (flagged)' : '';
    lines.push(`#${n.id} ${minute(n.at)} ${what}${neutral(n.title).replace(/\s+/g, ' ')} [${n.outcome}]${flag}`);
  }
  lines.push('</engram-timeline>');
  return lines.join('\n');
}
