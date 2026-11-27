// Embedding provider. One wire format, the OpenAI compatible `/embeddings`
// endpoint, which hosted services and local servers both speak, plus a
// deterministic fake for tests. The model id stored next to each vector
// includes the dimension, so a change of model or size never mixes vectors.
import { createHash } from 'node:crypto';
import { fetchWithRetry } from '../http.js';
import { providerError } from '../model/openai.js';
import { createAuth, isLoopbackUrl, ConfigError } from '../model/provider.js';
import { normalize } from '../search/vector.js';

export const EMBED_PROVIDERS = ['openai', 'fake', 'none'];
const BATCH = 32;

/** @returns {null | object} null when no embedding provider is configured */
export function resolveEmbedConfig(env = process.env) {
  const explicit = env.ENGRAM_EMBED_PROVIDER;
  const provider = explicit || (env.ENGRAM_EMBED_BASE_URL || env.ENGRAM_EMBED_MODEL ? 'openai' : 'none');
  if (!EMBED_PROVIDERS.includes(provider)) throw new ConfigError(`ENGRAM_EMBED_PROVIDER must be one of ${EMBED_PROVIDERS.join(', ')}`);
  if (provider === 'none') return null;
  if (provider === 'fake') return { provider, model: 'fake-64', dim: 64 };
  const baseUrl = env.ENGRAM_EMBED_BASE_URL || 'https://api.openai.com/v1';
  const model = env.ENGRAM_EMBED_MODEL;
  if (!model) throw new ConfigError('embeddings need a model id. Set ENGRAM_EMBED_MODEL (and ENGRAM_EMBED_BASE_URL for a local server)');
  if (!/^https:\/\//.test(baseUrl) && !isLoopbackUrl(baseUrl)) throw new ConfigError('ENGRAM_EMBED_BASE_URL must use https unless it points at localhost');
  const auth = env.ENGRAM_EMBED_AUTH || (isLoopbackUrl(baseUrl) && !env[env.ENGRAM_EMBED_API_KEY_ENV || 'OPENAI_API_KEY'] ? 'none' : 'api-key');
  if (!['api-key', 'oauth', 'none'].includes(auth)) throw new ConfigError('ENGRAM_EMBED_AUTH must be api-key, oauth or none');
  if (auth === 'none' && !isLoopbackUrl(baseUrl)) throw new ConfigError('ENGRAM_EMBED_AUTH none is allowed only for a localhost endpoint');
  let dim = null;
  if (env.ENGRAM_EMBED_DIM) {
    dim = Number(env.ENGRAM_EMBED_DIM);
    if (!Number.isInteger(dim) || dim < 8 || dim > 8192) throw new ConfigError('ENGRAM_EMBED_DIM must be an integer between 8 and 8192');
  }
  const timeoutMs = Number(env.ENGRAM_EMBED_TIMEOUT_MS || 20_000);
  return { provider, baseUrl, model, auth, apiKeyEnv: env.ENGRAM_EMBED_API_KEY_ENV || 'OPENAI_API_KEY', dim, timeoutMs, oauthConfigFile: env.ENGRAM_OAUTH_CONFIG || null };
}

/** Bag of hashed character trigrams. Deterministic, local, for tests only. */
export function fakeVector(text, dim = 64) {
  const v = new Float32Array(dim);
  const words = String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const w of words) {
    const padded = ` ${w} `;
    for (let i = 0; i + 3 <= padded.length; i++) {
      const h = createHash('md5').update(padded.slice(i, i + 3)).digest();
      v[h[0] % dim] += h[1] & 1 ? 1 : -1;
    }
  }
  if (v.every((x) => x === 0)) v[0] = 1;
  return normalize(v);
}

/**
 * @returns {null | {model: string, embed: (texts: string[]) => Promise<Float32Array[]>}}
 */
export function createEmbedder(cfg, deps = {}) {
  if (!cfg) return null;
  if (cfg.provider === 'fake') {
    return { name: 'fake', model: cfg.model, embed: async (texts) => texts.map((t) => fakeVector(t, cfg.dim)) };
  }
  const env = deps.env ?? process.env;
  const auth =
    cfg.auth === 'none'
      ? { kind: 'none', canRefresh: false, bearer: async () => null }
      : createAuth({ auth: cfg.auth, provider: 'openai', apiKeyEnv: cfg.apiKeyEnv, baseUrl: cfg.baseUrl, oauthConfigFile: cfg.oauthConfigFile }, { env, fetch: deps.fetch, cache: deps.cache });
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/embeddings`;
  const modelId = cfg.dim ? `${cfg.model}@${cfg.dim}` : cfg.model;

  async function one(texts) {
    const body = { model: cfg.model, input: texts, encoding_format: 'float' };
    if (cfg.dim) body.dimensions = cfg.dim;
    const send = async (force) => {
      const headers = { 'content-type': 'application/json', 'user-agent': 'engram' };
      const token = await auth.bearer({ forceRefresh: force });
      if (token) headers.authorization = `Bearer ${token}`;
      return fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(body) }, { fetch: deps.fetch, timeoutMs: cfg.timeoutMs, retries: 2, sleep: deps.sleep });
    };
    let res = await send(false);
    if (res.status === 401 && auth.canRefresh) res = await send(true);
    if (!res.ok) throw await providerError('embeddings', res);
    const data = await res.json();
    if (!Array.isArray(data?.data) || data.data.length !== texts.length) throw new Error('embeddings response has the wrong number of vectors');
    const sorted = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    let dim = null;
    return sorted.map((d) => {
      const e = d?.embedding;
      if (!Array.isArray(e) || e.length < 8 || e.length > 8192 || !e.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('embeddings response holds an invalid vector');
      if (dim !== null && e.length !== dim) throw new Error('embeddings response mixes vector sizes');
      dim = e.length;
      return normalize(e);
    });
  }

  return {
    name: 'openai',
    model: modelId,
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH) out.push(...(await one(texts.slice(i, i + BATCH).map((t) => String(t).slice(0, 8000)))));
      return out;
    },
  };
}
