// `engram doctor`. Checks the runtime, the database, the configuration and the
// providers without calling a model, and says plainly when search runs on
// keywords only. Never prints a secret.
import { loadSqlite, sqliteMissingMessage } from './store/sqlite.js';
import { openStore } from './store/store.js';
import { loadSettings, readOptions } from './settings.js';
import { dbPath } from './paths.js';
import { resolveProviderConfig } from './model/provider.js';
import { resolveEmbedConfig } from './embed/provider.js';
import { claudeStatus, codexStatus } from './auth/subscription.js';
import { loadOAuthConfig, validateOAuthConfig } from './auth/config.js';
import { safeOrigin } from './http.js';
import { LEASE } from './worker.js';

function nodeAtLeast(v, [a, b]) {
  const [x, y] = v.split('.').map(Number);
  return x > a || (x === a && y >= b);
}

/** @returns {Promise<{checks: {name: string, level: 'ok'|'warn'|'fail', detail: string}[], ok: boolean}>} */
export async function runDoctor({ env: baseEnv = process.env, runner, sqlite } = {}) {
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });
  const node = process.versions.node;
  add('node', nodeAtLeast(node, [22, 5]) ? 'ok' : 'fail', `Node ${node} on ${process.platform} ${process.arch}`);

  let settings;
  try {
    settings = loadSettings(baseEnv);
    add('config', 'ok', settings.fileUsed ? `${settings.file} (${settings.fromFile.length} setting${settings.fromFile.length === 1 ? '' : 's'} used)` : `no config file at ${settings.file}, env and defaults only`);
  } catch (err) {
    add('config', 'fail', err.message);
    return { checks, ok: false };
  }
  const env = settings.env;
  let options;
  try {
    options = readOptions(env);
    add('options', 'ok', `compress ${options.compress}, min ${options.compressMinChars} chars, index budget ${options.indexBudget} tokens, max age ${options.maxAgeDays ? `${options.maxAgeDays} days` : 'none'}, rerank ${options.rerank}${options.disabled ? ', DISABLED by ENGRAM_DISABLE' : ''}`);
  } catch (err) {
    add('options', 'fail', err.message);
  }

  const mod = sqlite ?? (await loadSqlite());
  if (!mod) add('sqlite', 'fail', sqliteMissingMessage());
  let store = null;
  if (mod) {
    try {
      store = await openStore(dbPath(env), { sqlite: mod });
      const mode = store.fileMode();
      add('sqlite', 'ok', `SQLite ${store.sqliteVersion} with FTS5`);
      add('database', mode && mode !== '600' ? 'warn' : 'ok', `${store.file}${mode ? `, mode ${mode}` : ''}, ${(store.fileBytes() / 1e6).toFixed(2)} MB`);
    } catch (err) {
      add('sqlite', 'fail', err.message);
    }
  }

  let providerCfg = null;
  try {
    providerCfg = resolveProviderConfig({}, env);
  } catch (err) {
    add('model', 'fail', err.message);
  }
  if (providerCfg) {
    const p = providerCfg.provider;
    if (p === 'none') add('model', 'warn', 'no chat provider configured: notes are heuristic (deterministic), no model notes or session summaries. Set ENGRAM_PROVIDER');
    else if (p === 'claude-cli' || p === 'codex-cli') {
      const st = p === 'claude-cli' ? await claudeStatus({ runner, env }) : await codexStatus({ runner, env });
      if (!st.installed) add('model', 'fail', `${p}: the official CLI was not found`);
      else add('model', st.signedIn === false ? 'fail' : 'ok', `${p} ${st.version}, ${st.signedIn === true ? 'signed in' : st.signedIn === false ? `not signed in, run "engram auth login ${p === 'claude-cli' ? 'claude' : 'chatgpt'}"` : 'sign in state unknown'}`);
    } else if (p === 'fake') add('model', 'warn', 'fake provider, for tests only');
    else if (providerCfg.auth === 'api-key') {
      const present = Boolean(env[providerCfg.apiKeyEnv]);
      add('model', present ? 'ok' : 'fail', `${p} ${providerCfg.model} at ${safeOrigin(providerCfg.baseUrl)}, ${providerCfg.apiKeyEnv} ${present ? 'set' : 'not set'}`);
    } else {
      const problems = validateOAuthConfig(loadOAuthConfig({ file: providerCfg.oauthConfigFile ?? undefined, env }));
      add('model', problems.length ? 'fail' : 'ok', `${p} ${providerCfg.model} with OAuth${problems.length ? `: ${problems.join('; ')}` : ''}`);
    }
  }

  let embedCfg = null;
  try {
    embedCfg = resolveEmbedConfig(env);
    if (!embedCfg) add('search', 'warn', 'keyword only: no embedding provider configured, so search uses FTS5 without vectors. Set ENGRAM_EMBED_MODEL and ENGRAM_EMBED_BASE_URL for hybrid search');
    else if (embedCfg.provider === 'fake') add('search', 'warn', 'hybrid with the fake embedder, for tests only');
    else {
      const keyOk = embedCfg.auth !== 'api-key' || Boolean(env[embedCfg.apiKeyEnv]);
      add('search', keyOk ? 'ok' : 'fail', `hybrid: ${embedCfg.model}${embedCfg.dim ? ` at ${embedCfg.dim} dimensions` : ''} from ${safeOrigin(embedCfg.baseUrl)}, auth ${embedCfg.auth}${embedCfg.auth === 'api-key' ? `, ${embedCfg.apiKeyEnv} ${keyOk ? 'set' : 'not set'}` : ''}`);
    }
  } catch (err) {
    add('search', 'fail', err.message);
  }

  if (store) {
    try {
      queueChecks(store, add, providerCfg, embedCfg);
    } finally {
      store.close();
    }
  }
  return { checks, ok: !checks.some((c) => c.level === 'fail') };
}

function queueChecks(store, add, providerCfg, embedCfg) {
  {
    const c = store.counts();
    const lease = store.leaseHeld(LEASE);
    const level = c.failed > 0 || (c.pending > 0 && providerCfg?.provider === 'none') ? 'warn' : 'ok';
    const hint = c.pending > 0 && providerCfg?.provider === 'none' ? ', pending events wait for a provider' : '';
    add('queue', level, `${c.notes} notes, ${c.events} events, ${c.pending} pending, ${c.failed} failed after 3 attempts${lease ? ', a worker is running' : ''}${hint}`);
    if (embedCfg) {
      const id = embedCfg.dim ? `${embedCfg.model}@${embedCfg.dim}` : embedCfg.model;
      const have = store.vectorStats().filter((v) => v.model === id).reduce((a, v) => a + v.count, 0);
      add('vectors', have < c.notes ? 'warn' : 'ok', `${have} of ${c.notes} notes have a vector for ${id}${have < c.notes ? ', run "engram work"' : ''}`);
    }
  }
}

export function renderDoctor(r) {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  return `${r.checks.map((c) => `${mark[c.level]}  ${c.name.padEnd(9)} ${c.detail}`).join('\n')}\n`;
}
