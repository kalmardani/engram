// Settings from a small JSON file in the per user config dir and from env vars.
// Env wins. The file never holds secrets; keys come from env vars only. The
// result is an "effective env": the real env plus ENGRAM_* values taken from
// the file, so every module reads one object.
import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './paths.js';

export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** File key to env var. */
export const FILE_KEYS = {
  provider: 'ENGRAM_PROVIDER',
  auth: 'ENGRAM_AUTH',
  model: 'ENGRAM_MODEL',
  max_tokens: 'ENGRAM_MAX_TOKENS',
  timeout_ms: 'ENGRAM_TIMEOUT_MS',
  openai_base_url: 'ENGRAM_OPENAI_BASE_URL',
  anthropic_base_url: 'ENGRAM_ANTHROPIC_BASE_URL',
  api_key_env: 'ENGRAM_API_KEY_ENV',
  oauth_config: 'ENGRAM_OAUTH_CONFIG',
  embed_provider: 'ENGRAM_EMBED_PROVIDER',
  embed_base_url: 'ENGRAM_EMBED_BASE_URL',
  embed_model: 'ENGRAM_EMBED_MODEL',
  embed_auth: 'ENGRAM_EMBED_AUTH',
  embed_api_key_env: 'ENGRAM_EMBED_API_KEY_ENV',
  embed_dim: 'ENGRAM_EMBED_DIM',
  embed_min_score: 'ENGRAM_EMBED_MIN_SCORE',
  compress: 'ENGRAM_COMPRESS',
  compress_min_chars: 'ENGRAM_COMPRESS_MIN_CHARS',
  skip_tools: 'ENGRAM_SKIP_TOOLS',
  max_age_days: 'ENGRAM_MAX_AGE_DAYS',
  index_budget_tokens: 'ENGRAM_INDEX_BUDGET',
  rerank: 'ENGRAM_RERANK',
  recency_half_life_days: 'ENGRAM_RECENCY_HALF_LIFE_DAYS',
  hook_timeout_ms: 'ENGRAM_HOOK_TIMEOUT_MS',
  db: 'ENGRAM_DB',
};

const SECRETISH = /secret|password|token|^key$|api_key$/i;

export function settingsFile(env = process.env) {
  return env.ENGRAM_CONFIG ? path.resolve(env.ENGRAM_CONFIG) : path.join(configDir(env), 'config.json');
}

/** @returns {{env: object, file: string, fileUsed: boolean, fromFile: string[]}} */
export function loadSettings(env = process.env) {
  const file = settingsFile(env);
  const out = { ...env };
  const fromFile = [];
  let fileUsed = false;
  if (fs.existsSync(file)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new SettingsError(`cannot parse ${file}: ${err.message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SettingsError(`${file} must hold a JSON object`);
    for (const [k, v] of Object.entries(data)) {
      if (!(k in FILE_KEYS)) {
        const hint = SECRETISH.test(k) ? ' Secrets belong in env vars, never in this file.' : '';
        throw new SettingsError(`${file} has an unknown key "${k.slice(0, 40)}".${hint}`);
      }
      const name = FILE_KEYS[k];
      if (out[name] !== undefined && out[name] !== '') continue;
      let value = v;
      if (Array.isArray(v)) value = v.map(String).join(',');
      if (value === null || typeof value === 'object') throw new SettingsError(`${file}: "${k}" must be a string, number, boolean or list`);
      out[name] = String(value);
      fromFile.push(k);
    }
    fileUsed = true;
  }
  return { env: out, file, fileUsed, fromFile };
}

function int(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || Math.floor(n) !== n) throw new SettingsError(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function num(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new SettingsError(`${name} must be a number between ${min} and ${max}`);
  return n;
}

const MODES = ['background', 'inline', 'off'];

/** Typed options for the engine. Throws SettingsError with a fix hint. */
export function readOptions(env = process.env) {
  const compress = env.ENGRAM_COMPRESS || 'background';
  if (!MODES.includes(compress)) throw new SettingsError(`ENGRAM_COMPRESS must be one of ${MODES.join(', ')}`);
  const rerank = env.ENGRAM_RERANK || 'off';
  if (!['off', 'model'].includes(rerank)) throw new SettingsError('ENGRAM_RERANK must be off or model');
  return {
    disabled: env.ENGRAM_DISABLE === '1' || env.ENGRAM_DISABLE === 'true',
    compress,
    compressMinChars: int(env, 'ENGRAM_COMPRESS_MIN_CHARS', 400, 0, 1_000_000),
    skipTools: (env.ENGRAM_SKIP_TOOLS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    maxAgeDays: int(env, 'ENGRAM_MAX_AGE_DAYS', 90, 0, 36_500),
    indexBudget: int(env, 'ENGRAM_INDEX_BUDGET', 250, 40, 8000),
    rerank,
    recencyHalfLifeDays: num(env, 'ENGRAM_RECENCY_HALF_LIFE_DAYS', 0, 0, 3650),
    embedMinScore: num(env, 'ENGRAM_EMBED_MIN_SCORE', 0.2, -1, 1),
    hookTimeoutMs: int(env, 'ENGRAM_HOOK_TIMEOUT_MS', 4000, 200, 120_000),
  };
}
