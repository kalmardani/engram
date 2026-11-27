// Secret redaction. Runs on every string of an event before anything is
// stored, hashed, sent to a model or embedded. It recognises common key shapes,
// private key blocks, credentials in URLs, authorization headers, and
// assignments whose name says secret (.env, YAML, JSON, shell export). It does
// not find secrets that look like ordinary text; README says so.

const R = (kind) => `[REDACTED:${kind}]`;

const KW = String.raw`(?:SECRETS?|PASSWORDS?|PASSWD|PASSPHRASE|TOKEN|API[_-]?KEYS?|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|CLIENT[_-]?SECRET|CREDENTIALS?|AUTH|AUTHORIZATION|COOKIES?|SESSION[_-]?ID|DSN|CONNECTION[_-]?STRING|DATABASE[_-]?URL)`;
// A name that contains a keyword which ends at a non letter: DB_PASSWORD,
// api_key_id, GITHUB_TOKEN. Not author, tokens, max_tokens or tokenizer.
const NAME = String.raw`[A-Za-z0-9_.-]*?${KW}(?![A-Za-z])(?:[_.-][A-Za-z0-9_.-]*)?`;

/** Ordered list. Each entry is [kind, regex, replacer]. */
const PATTERNS = [
  ['private_key', /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END \1PRIVATE KEY\2-----/g, () => R('private_key')],
  // A block cut off by truncation: redact to the end of the text.
  ['private_key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/g, () => R('private_key')],
  ['aws_access_key', /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, () => R('aws_access_key')],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g, () => R('github_token')],
  ['gitlab_token', /\bglpat-[A-Za-z0-9_-]{20,}\b/g, () => R('gitlab_token')],
  ['anthropic_key', /\bsk-ant-[A-Za-z0-9_-]{20,}/g, () => R('anthropic_key')],
  ['openai_key', /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, () => R('openai_key')],
  ['slack_token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, () => R('slack_token')],
  ['slack_webhook', /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, () => R('slack_webhook')],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}\b/g, () => R('google_api_key')],
  ['stripe_key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, () => R('stripe_key')],
  ['stripe_webhook_secret', /\bwhsec_[A-Za-z0-9]{24,}\b/g, () => R('stripe_webhook_secret')],
  ['npm_token', /\bnpm_[A-Za-z0-9]{36}\b/g, () => R('npm_token')],
  ['pypi_token', /\bpypi-[A-Za-z0-9_-]{50,}/g, () => R('pypi_token')],
  ['huggingface_token', /\bhf_[A-Za-z0-9]{34,}\b/g, () => R('huggingface_token')],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, () => R('jwt')],
  // Authorization: Bearer xyz, Basic xyz, token xyz. The scheme stays visible.
  ['authorization', /\b(authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)\s+)[^\s"',;]{6,}/gi, (_m, p) => `${p}${R('authorization')}`],
  ['bearer_token', /\b(bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi, (_m, p) => `${p}${R('bearer_token')}`],
  // scheme://user:password@host keeps the user and the host.
  ['url_credentials', /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{1,200}:)[^\s@/]{1,500}@/gi, (_m, p) => `${p}${R('url_credentials')}@`],
  ['connection_string_secret', /\b((?:AccountKey|SharedAccessKey|Password|Pwd)=)[^;\s"']{4,}/gi, (_m, p) => `${p}${R('connection_string_secret')}`],
  // JSON or JS object: "api_key": "value"
  ['secret_field', new RegExp(String.raw`(["'](?:${NAME})["']\s*:\s*["'])([^"'\n]{1,2000})(["'])`, 'gi'), (m, a, v, c) => (isRedacted(v) ? m : `${a}${R('secret_field')}${c}`)],
  // .env, shell, YAML, INI: NAME=value, export NAME=value, name: value
  ['env_assignment', new RegExp(String.raw`^([ \t]*(?:export[ \t]+|set[ \t]+)?(?:${NAME})[ \t]*[=:][ \t]*)(\S[^\r\n]*)$`, 'gim'), (m, a, v) => (isRedacted(v) || /^["']?\s*["']?$/.test(v) ? m : `${a}${R('env_assignment')}`)],
  // NAME=value inside a line: `cd x && GITHUB_TOKEN=abc npm publish`, `?password=abc`.
  ['inline_assignment', new RegExp(String.raw`(^|[\s;&|?(])((?:${NAME})=)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"';&|)]+)`, 'gi'), (m, pre, a, v) => (isRedacted(v) || /^["']{2}$/.test(v) ? m : `${pre}${a}${R('inline_assignment')}`)],
];

function isRedacted(v) {
  return /\[REDACTED:[a-z_]+\]/.test(v);
}

/**
 * Redact one string.
 * @returns {{text: string, count: number, kinds: string[]}}
 */
export function redactText(input) {
  let text = String(input ?? '');
  let count = 0;
  const kinds = new Set();
  for (const [kind, re, fn] of PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, (...args) => {
      const out = fn(...args);
      if (out !== args[0]) {
        count++;
        kinds.add(kind);
      }
      return out;
    });
  }
  return { text, count, kinds: [...kinds] };
}

const SECRET_KEY = new RegExp(String.raw`^(?:${NAME})$`, 'i');

/** True when an object key names a secret (password, api_key, client_secret ...). */
export function isSecretKey(key) {
  return SECRET_KEY.test(String(key));
}

/**
 * Redact a JSON value deeply. String values under secret named keys are
 * replaced whole; every other string goes through redactText.
 * @returns {{value: any, count: number, kinds: string[]}}
 */
export function redactValue(value) {
  let count = 0;
  const kinds = new Set();
  const walk = (v, key, depth) => {
    if (typeof v === 'string') {
      if (key !== null && isSecretKey(key) && v.length > 0 && !isRedacted(v)) {
        count++;
        kinds.add('secret_field');
        return R('secret_field');
      }
      const r = redactText(v);
      count += r.count;
      for (const k of r.kinds) kinds.add(k);
      return r.text;
    }
    if (v === null || typeof v !== 'object') return v;
    if (depth > 40) return '[nested too deep]';
    if (Array.isArray(v)) return v.map((x) => walk(x, null, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) out[redactText(k).text] = walk(x, k, depth + 1);
    return out;
  };
  const out = walk(value, null, 0);
  return { value: out, count, kinds: [...kinds] };
}
