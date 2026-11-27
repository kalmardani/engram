// Lifecycle events. Two input shapes are accepted and both become one internal
// event. The generic shape is engram's own API. The hook shape is the stdin
// JSON of agent CLIs with command hooks (fields hook_event_name, session_id,
// cwd, tool_name, tool_input, tool_response, prompt). Every field is checked
// and capped here; nothing downstream trusts the input.
import path from 'node:path';

export class EventError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EventError';
  }
}

export const EVENTS = ['session_start', 'user_prompt', 'tool_use', 'session_end'];

const HOOK_NAMES = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt',
  PostToolUse: 'tool_use',
  PostToolUseFailure: 'tool_use',
  SessionEnd: 'session_end',
};

const SESSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_TOOL_NAME = 100;
const MAX_PROMPT = 20_000;
const BINARY_MIN = 1000;
const BASE64_RE = /^[A-Za-z0-9+/=\r\n_-]+$/;

/** Base64 or similar: only base64 characters, long unbroken runs, digits and both cases. */
function looksBinary(v) {
  const head = v.slice(0, 4000);
  if (!BASE64_RE.test(head) || !/[0-9]/.test(head) || !/[a-z]/.test(head) || !/[A-Z]/.test(head)) return false;
  if (!/[A-Za-z0-9+/=_-]{60}/.test(head)) return false;
  return BASE64_RE.test(v);
}

/** Replace binary looking strings and image blocks, cap depth and size. */
export function stripBinary(value) {
  const walk = (v, depth) => {
    if (typeof v === 'string') {
      if (v.length >= BINARY_MIN && looksBinary(v)) {
        return `[binary or base64 data, ${v.length} characters omitted]`;
      }
      return v;
    }
    if (v === null || typeof v !== 'object') return typeof v === 'number' || typeof v === 'boolean' || v === null ? v : String(v);
    if (depth > 20) return '[nested too deep]';
    if (Array.isArray(v)) return v.slice(0, 2000).map((x) => walk(x, depth + 1));
    if ((v.type === 'image' || v.type === 'document') && v.source && typeof v.source === 'object') return `[${v.type} omitted]`;
    const out = {};
    let n = 0;
    for (const [k, x] of Object.entries(v)) {
      if (n++ >= 500) break;
      out[k.slice(0, 200)] = walk(x, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

function str(v, name, max, { required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new EventError(`${name} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new EventError(`${name} must be a string`);
  return v.slice(0, max);
}

function when(v) {
  if (v === undefined || v === null || v === '') return Date.now();
  const t = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(t)) throw new EventError('time must be an ISO 8601 date or milliseconds');
  return t;
}

/** True for calls of engram's own MCP tools, which are never recorded. */
export function isEngramTool(name) {
  return /(^|[_.:-])engram([_.:-]|$)/i.test(String(name ?? ''));
}

/**
 * Normalise a parsed JSON object into an internal event.
 * @param {object} obj parsed stdin JSON or an API call argument
 * @param {{event?: string, cwd?: string}} [hint] event name from the command line, fallback cwd
 * @returns {{event: string, format: 'hook'|'generic', sessionKey: string, cwd: string, at: number, tool: string|null, input: any, output: any, isError: boolean, prompt: string|null, source: string|null} | null}
 *   null for hook events engram does not handle
 */
export function normalizeEvent(obj, hint = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new EventError('the event must be a JSON object');
  const hookName = typeof obj.hook_event_name === 'string' ? obj.hook_event_name : null;
  const format = hookName ? 'hook' : 'generic';
  let event;
  if (hookName) {
    event = HOOK_NAMES[hookName] ?? null;
    if (!event) return null;
  } else {
    event = obj.event ?? hint.event ?? null;
    if (!EVENTS.includes(event)) throw new EventError(`event must be one of ${EVENTS.join(', ')}`);
  }
  const sessionKey = str(obj.session_id ?? obj.session, 'session_id', 128, { required: true });
  if (!SESSION_RE.test(sessionKey)) throw new EventError('session_id may hold only letters, digits and . _ : - (1 to 128 characters)');
  const cwdRaw = str(obj.cwd, 'cwd', 4096) ?? hint.cwd ?? process.cwd();
  const cwd = path.resolve(cwdRaw);
  const at = when(obj.time ?? obj.timestamp);

  const out = { event, format, sessionKey, cwd, at, tool: null, input: null, output: null, isError: false, prompt: null, source: null };
  if (event === 'tool_use') {
    out.tool = str(format === 'hook' ? obj.tool_name : obj.tool, 'tool', MAX_TOOL_NAME, { required: true });
    out.input = stripBinary(format === 'hook' ? obj.tool_input ?? null : obj.input ?? null);
    const rawOut = format === 'hook' ? obj.tool_response ?? obj.error ?? null : obj.output ?? null;
    out.output = stripBinary(rawOut);
    out.isError = hookName === 'PostToolUseFailure' || obj.is_error === true || (rawOut && typeof rawOut === 'object' && rawOut.is_error === true);
  } else if (event === 'user_prompt') {
    out.prompt = str(obj.prompt, 'prompt', MAX_PROMPT, { required: true });
  } else if (event === 'session_start') {
    out.source = str(obj.source, 'source', 40);
  } else {
    out.source = str(obj.reason ?? obj.source, 'reason', 40);
  }
  return out;
}

/** Plain text view of a JSON value: strings as they are, objects as key: value lines. */
export function renderValue(v, indent = '') {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v !== 'object') return String(v);
  const lines = [];
  const entries = Array.isArray(v) ? v.map((x, i) => [`-`, x, i]) : Object.entries(v);
  for (const [k, x] of entries) {
    const label = Array.isArray(v) ? '-' : `${k}:`;
    if (x !== null && typeof x === 'object') {
      const inner = renderValue(x, `${indent}  `);
      lines.push(`${indent}${label}`);
      if (inner) lines.push(inner);
    } else {
      const s = x === null || x === undefined ? '' : String(x);
      if (s.includes('\n')) {
        lines.push(`${indent}${label}`);
        lines.push(s.replace(/\r\n/g, '\n').replace(/^/gm, `${indent}  `));
      } else lines.push(`${indent}${label} ${s}`);
    }
  }
  return lines.join('\n');
}

/** Head and tail of a long text with a marker in between. */
export function headTail(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.66);
  const tail = max - head;
  return `${s.slice(0, head)}\n[... ${s.length - max} characters cut ...]\n${s.slice(s.length - tail)}`;
}
