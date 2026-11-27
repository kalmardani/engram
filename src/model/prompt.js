// Prompt helpers. Prompts live in versioned files under src/prompts. Untrusted
// material goes inside fences that carry a random nonce, so text from tool
// output cannot close a fence and pose as instructions.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

const cache = new Map();

/** Read a versioned prompt file, for example `compress-v1`. */
export function loadPrompt(name) {
  if (!/^[a-z]+-v\d+$/.test(name)) throw new Error(`bad prompt name ${name}`);
  if (!cache.has(name)) {
    const text = fs.readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    cache.set(name, text);
  }
  return cache.get(name);
}

/** A nonce that occurs in none of the bodies. */
export function pickNonce(bodies) {
  for (;;) {
    const n = randomBytes(8).toString('hex');
    if (!bodies.some((b) => b.includes(n))) return n;
  }
}

export function fence(label, nonce, body) {
  return `<<<${label} ${nonce}>>>\n${body}\n<<<END ${label} ${nonce}>>>`;
}

/** Pull one JSON object out of model text: plain, fenced, or with prose around it. */
export function extractJson(text) {
  const s = String(text ?? '').trim();
  const tryParse = (t) => {
    try {
      return { ok: true, value: JSON.parse(t) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
  let r = tryParse(s);
  if (r.ok) return r;
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(s);
  if (fenced) {
    r = tryParse(fenced[1]);
    if (r.ok) return r;
  }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a !== -1 && b > a) {
    r = tryParse(s.slice(a, b + 1));
    if (r.ok) return r;
  }
  return { ok: false, error: `response is not a JSON object (${r.error})` };
}
