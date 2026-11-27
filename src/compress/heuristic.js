// Deterministic notes, written in the hook without a model. They make memory
// searchable at once and stay as the final note when no model is configured or
// the model answer fails the schema.
import { renderValue } from '../events.js';
import { termText } from '../sanitize.js';

const PRIMARY_KEYS = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'query', 'url', 'description', 'prompt', 'name'];
const FILE_KEY = /(^|_)(file|path|paths|filename|notebook_path|file_path|dir|directory)$/i;
const PATH_TOKEN = /(?:^|[\s"'`(=:,])((?:[A-Za-z]:)?(?:\.{1,2}[\\/])?(?:[\w@.+-]+[\\/])+[\w@.+-]+|[\w@+-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|ps1|yml|yaml|toml|sql|html|css|scss|vue|svelte|txt|lock|env|cfg|ini|xml))(?=$|[\s"'`),:;])/g;

const oneLine = (s) => termText(String(s ?? '')).replace(/\s+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

export function slugTag(s) {
  const t = String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 32)
    .replace(/[-.]+$/, '');
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(t) ? t : null;
}

function primaryArg(input) {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'object') return String(input);
  for (const k of PRIMARY_KEYS) if (typeof input[k] === 'string' && input[k].trim()) return input[k];
  for (const v of Object.values(input)) if (typeof v === 'string' && v.trim()) return v;
  return '';
}

export function filesFrom(input, limit = 20) {
  const found = new Set();
  const walk = (v, key, depth) => {
    if (found.size >= limit || depth > 6) return;
    if (typeof v === 'string') {
      if (key && FILE_KEY.test(key) && v.length <= 300) found.add(v.trim());
      else if (key === 'command' || key === 'pattern' || key === 'glob') {
        for (const m of v.slice(0, 5000).matchAll(PATH_TOKEN)) if (m[1].length <= 300) found.add(m[1]);
      }
      return;
    }
    if (v && typeof v === 'object') {
      if (Array.isArray(v)) for (const x of v) walk(x, key, depth + 1);
      else for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
    }
  };
  walk(input, null, 0);
  return [...found].filter(Boolean).slice(0, limit);
}

function outcomeOf(output, isError) {
  if (isError) return 'failure';
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    if (output.is_error === true || output.interrupted === true) return 'failure';
    for (const k of ['exitCode', 'exit_code', 'returncode', 'code']) {
      if (typeof output[k] === 'number') return output[k] === 0 ? 'success' : 'failure';
    }
    if (output.success === true) return 'success';
    if (output.success === false || (typeof output.error === 'string' && output.error)) return 'failure';
  }
  const first = (typeof output === 'string' ? output : renderValue(output)).trimStart().slice(0, 200);
  if (/^(?:error|fatal|traceback)\b/i.test(first)) return 'failure';
  return 'unknown';
}

/** @returns note fields without ids */
export function heuristicToolNote({ tool, input, output, isError }) {
  const arg = oneLine(primaryArg(input));
  let shellOut = null;
  if (output && typeof output === 'object') {
    if (typeof output.stdout === 'string') shellOut = [output.stdout, output.stderr].filter(Boolean).join('\n');
    else if (typeof output.file?.content === 'string') shellOut = output.file.content;
  }
  const outText = oneLine(shellOut ?? renderValue(output));
  const outcome = outcomeOf(output, isError);
  const title = cut(`${tool}${arg ? ` ${arg}` : ''}`, 120);
  const body = cut(outText ? `${outcome === 'failure' ? 'Failed. ' : ''}${outText}` : 'No output.', 300);
  const tag = slugTag(tool);
  return {
    kind: 'tool',
    title,
    body,
    files: filesFrom(input),
    decisions: [],
    tags: tag ? [tag] : [],
    outcome,
    importance: outcome === 'failure' ? 2 : 1,
    source: 'heuristic',
  };
}

export function heuristicPromptNote(prompt) {
  const text = oneLine(prompt);
  return {
    kind: 'prompt',
    title: cut(`Prompt: ${text}`, 120) || 'Prompt',
    body: cut(text, 400),
    files: [],
    decisions: [],
    tags: ['prompt'],
    outcome: 'unknown',
    importance: 1,
    source: 'heuristic',
  };
}

/** Session summary without a model: counts and the most important titles. */
export function heuristicSessionNote(notes, { startedAt, lastAt }) {
  const failures = notes.filter((n) => n.outcome === 'failure').length;
  const top = [...notes].sort((a, b) => b.importance - a.importance || a.id - b.id).slice(0, 5);
  const day = String(startedAt).slice(0, 10);
  const tags = [...new Set(notes.flatMap((n) => n.tags))].slice(0, 8);
  return {
    kind: 'session',
    title: cut(`Session ${day}: ${notes.length} tool call${notes.length === 1 ? '' : 's'}${failures ? `, ${failures} failed` : ''}`, 120),
    body: cut(top.map((n) => n.title).join('; '), 400),
    files: [...new Set(notes.flatMap((n) => n.files))].slice(0, 10),
    decisions: [],
    tags,
    outcome: failures ? 'partial' : 'unknown',
    importance: 2,
    source: 'heuristic',
    at: lastAt,
  };
}
