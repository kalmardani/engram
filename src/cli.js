// Command line interface. Every feature is reachable from here: the hook, the
// three retrieval levels, retention, export and import, doctor, stats, the
// worker, auth and the MCP server.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openEngram, VERSION, UsageError } from './engram.js';
import { termText } from './sanitize.js';
import { ConfigError } from './model/provider.js';
import { runDoctor, renderDoctor } from './doctor.js';
import { exportLines, importText } from './transfer.js';
import { startMcpServer } from './mcp/server.js';
import { authStatus, renderAuthStatus } from './auth/status.js';
import { loadOAuthConfig, validateOAuthConfig } from './auth/config.js';
import { createTokenCache, cacheKey } from './auth/token-cache.js';
import { login as oauthLogin } from './auth/oauth.js';
import { loginWithCli } from './auth/subscription.js';
import { openBrowser } from './auth/browser.js';
import { loadSettings, readOptions } from './settings.js';
import { createLog } from './log.js';

export const EXIT = { ok: 0, error: 1, usage: 2, storage: 3, input: 4 };
const MAX_STDIN = 8 * 1024 * 1024;
const MAX_IMPORT = 200 * 1024 * 1024;

const HELP = `engram ${VERSION}, memory across sessions for coding agents

Usage
  engram hook [event]              record one lifecycle event from stdin JSON (for agent hooks)
  engram index                     level 0, the compact index for this project
  engram search <query...>         level 1, notes that match
  engram get <id>                  level 2, one note with its raw tool input and output
  engram timeline                  notes in time order (--session, --around)
  engram forget <id...>            delete notes by id
  engram forget --session <id> | --before <date> | --expired [--yes]
  engram export [--output <file>] [--with-raw]
  engram import <file|->
  engram work                      write model notes, summaries and vectors now
  engram doctor                    check runtime, database, providers, search mode
  engram stats                     sizes, compression ratio, queue
  engram mcp                       MCP server on stdio
  engram auth status | login [claude|chatgpt] | logout

Options
  --project <dir>          project directory (default: the current directory's git root)
  --all-projects           search, stats or --before across every project
  --limit <n>              results (search 8, timeline 30)
  --budget <n>             index token budget (default 250)
  --recency <days>         search: prefer newer notes, half life in days
  --rerank                 search: let the chat model reorder the top results
  --session <id>           timeline or forget one session
  --around <id>            timeline around a note
  --before <date>          forget everything older than this date
  --expired                forget what is older than ENGRAM_MAX_AGE_DAYS
  --yes                    confirm a bulk forget
  --no-raw                 get: the note only
  --offset <n>             get: character offset into the raw text
  --max-chars <n>          get: page size (default 20000)
  --with-raw               export: include raw events
  --output <file>          export: write here instead of stdout
  --provider <name>        openai, anthropic, claude-cli, codex-cli, fake, none
  --auth <kind>            api-key, oauth, subscription, none
  --model <id>             chat model id
  --oauth-config <file>    OAuth config JSON
  --format <text|json>     hook output for generic events
  --json                   machine readable output
  --quiet                  no progress messages

Exit codes  0 done, 2 usage or config error, 3 storage error (node:sqlite or FTS5),
            4 input error or not found, 1 unexpected error. "engram hook" always exits 0.
`;

const OPTIONS = {
  project: { type: 'string' },
  'all-projects': { type: 'boolean' },
  limit: { type: 'string' },
  budget: { type: 'string' },
  recency: { type: 'string' },
  rerank: { type: 'boolean' },
  session: { type: 'string' },
  around: { type: 'string' },
  before: { type: 'string' },
  expired: { type: 'boolean' },
  yes: { type: 'boolean' },
  'no-raw': { type: 'boolean' },
  offset: { type: 'string' },
  'max-chars': { type: 'string' },
  'with-raw': { type: 'boolean' },
  output: { type: 'string' },
  provider: { type: 'string' },
  auth: { type: 'string' },
  model: { type: 'string' },
  'oauth-config': { type: 'string' },
  'max-seconds': { type: 'string' },
  format: { type: 'string' },
  grant: { type: 'string' },
  'no-browser': { type: 'boolean' },
  json: { type: 'boolean' },
  quiet: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const HOOK_ALIASES = { 'session-start': 'session_start', 'user-prompt': 'user_prompt', 'tool-use': 'tool_use', 'session-end': 'session_end' };

function intFlag(v, name, min, max) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** Read stdin with a byte cap and a timeout, so a hook never hangs on an open pipe. */
export function readStdinLimited({ stream = process.stdin, maxBytes = MAX_STDIN, timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    if (stream.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    let total = 0;
    const done = (err, value) => {
      clearTimeout(timer);
      stream.removeAllListeners('data');
      stream.removeAllListeners('end');
      stream.removeAllListeners('error');
      stream.pause?.();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => done(new Error('stdin did not close in time')), timeoutMs);
    stream.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) done(new Error(`stdin is larger than ${Math.round(maxBytes / 1048576)} MB`));
      else chunks.push(c);
    });
    stream.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
    stream.on('error', (e) => done(e));
  });
}

function flagsOf(values) {
  return { provider: values.provider, auth: values.auth, model: values.model };
}

async function open(values, io) {
  return openEngram({ env: io.env, cwd: io.cwd, flags: flagsOf(values), store: io.store, provider: io.provider, embedder: io.embedder, spawnWorker: io.spawnWorker, runner: io.runner, fetch: io.fetch, now: io.now });
}

const dirOf = (values, io) => (values.project ? path.resolve(io.cwd, values.project) : io.cwd);

/** The hook. Never fails the agent: every error goes to the log, the exit code is 0. */
async function cmdHook(positionals, values, io) {
  let log = null;
  try {
    const settings = loadSettings(io.env);
    log = createLog(settings.env);
    const options = readOptions(settings.env);
    if (options.disabled) return EXIT.ok;
    io.deadline?.(options.hookTimeoutMs);
    const arg = positionals[0] ? (HOOK_ALIASES[positionals[0]] ?? positionals[0]) : undefined;
    const raw = await io.readStdin({ timeoutMs: Math.min(2000, options.hookTimeoutMs) });
    const obj = raw.trim() ? JSON.parse(raw) : {};
    const engram = await open(values, io);
    try {
      const r = await engram.record(obj, { event: arg });
      if (r.action === 'context' && r.context) {
        if (r.format === 'hook') io.stdout(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: r.context } })}\n`);
        else if (values.format === 'json') io.stdout(`${JSON.stringify({ context: r.context, tokens: r.tokens, shown: r.shown, total: r.total })}\n`);
        else io.stdout(`${r.context}\n`);
      } else if (values.format === 'json') io.stdout(`${JSON.stringify(r)}\n`);
    } finally {
      engram.close();
    }
  } catch (err) {
    (log ?? createLog(io.env)).write('error', `hook: ${err.message}`, { name: err.name });
    if (io.env.ENGRAM_DEBUG) io.stderr(`engram hook: ${termText(err.message)}\n`);
  }
  return EXIT.ok;
}

async function cmdSearch(positionals, values, io) {
  const query = positionals.join(' ').trim();
  if (!query) throw new UsageError('search needs a query, for example: engram search sqlite fts5');
  const engram = await open(values, io);
  try {
    const r = await engram.search({
      dir: dirOf(values, io),
      query,
      limit: intFlag(values.limit, '--limit', 1, 30) ?? 8,
      allProjects: Boolean(values['all-projects']),
      recencyHalfLifeDays: values.recency !== undefined ? Number(values.recency) : undefined,
      rerank: values.rerank ? true : undefined,
    });
    if (values.json) io.stdout(`${JSON.stringify({ mode: r.mode, reason: r.reason, reranked: r.reranked, results: r.results, notes: r.notes }, null, 2)}\n`);
    else io.stdout(`${r.text}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdIndex(values, io) {
  const engram = await open(values, io);
  try {
    const r = engram.index({ dir: dirOf(values, io), budget: intFlag(values.budget, '--budget', 40, 8000) });
    if (values.json) io.stdout(`${JSON.stringify({ project: r.project, tokens: r.tokens, shown: r.shown, total: r.total, text: r.text }, null, 2)}\n`);
    else io.stdout(r.text ? `${r.text}\n` : `no notes yet for ${r.project.path}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdGet(positionals, values, io) {
  const id = intFlag(positionals[0], 'the note id', 1, Number.MAX_SAFE_INTEGER);
  if (id === undefined) throw new UsageError('get needs a note id, see "engram search" or "engram index"');
  const engram = await open(values, io);
  try {
    const r = engram.get({ dir: dirOf(values, io), id, raw: !values['no-raw'], offset: intFlag(values.offset, '--offset', 0, Number.MAX_SAFE_INTEGER) ?? 0, maxChars: intFlag(values['max-chars'], '--max-chars', 500, 100_000) ?? 20_000, allProjects: Boolean(values['all-projects']) });
    if (!r) {
      io.stderr(`engram: no note ${id} in ${engram.projectFor(dirOf(values, io)).path}\n`);
      return EXIT.input;
    }
    if (values.json) io.stdout(`${JSON.stringify({ note: r.note, page: r.page, raw: r.raw }, null, 2)}\n`);
    else io.stdout(`${r.text}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdTimeline(values, io) {
  const engram = await open(values, io);
  try {
    const r = engram.timeline({ dir: dirOf(values, io), session: values.session ?? null, around: intFlag(values.around, '--around', 1, Number.MAX_SAFE_INTEGER) ?? null, limit: intFlag(values.limit, '--limit', 1, 200) ?? 30 });
    if (values.json) io.stdout(`${JSON.stringify(r.notes, null, 2)}\n`);
    else io.stdout(`${r.text}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdForget(positionals, values, io) {
  const engram = await open(values, io);
  try {
    const dir = dirOf(values, io);
    const ids = positionals.map((p) => intFlag(p, 'a note id', 1, Number.MAX_SAFE_INTEGER));
    const modes = [ids.length > 0, Boolean(values.session), Boolean(values.before), Boolean(values.expired)].filter(Boolean).length;
    if (modes !== 1) throw new UsageError('forget takes note ids, or one of --session <id>, --before <date>, --expired');
    const all = Boolean(values['all-projects']);
    if (all && !(values.before || values.expired)) throw new UsageError('--all-projects works with --before and --expired only');
    if (ids.length) {
      const r = engram.forget({ dir, ids });
      io.stdout(`forgot ${r.notes} note${r.notes === 1 ? '' : 's'}${r.notes < ids.length ? ` (${ids.length - r.notes} not found in this project)` : ''}\n`);
      return EXIT.ok;
    }
    let before = values.before ?? null;
    if (values.expired) {
      if (!engram.options.maxAgeDays) throw new UsageError('ENGRAM_MAX_AGE_DAYS is 0, nothing expires');
      before = Date.now() - engram.options.maxAgeDays * 86_400_000;
    }
    const args = { dir, session: values.session ?? null, before, allProjects: all };
    const scope = all ? 'every project' : engram.projectFor(dir).path;
    if (!values.yes) {
      const c = engram.forget({ ...args, dryRun: true });
      io.stdout(`would forget ${c.notes} notes and ${c.events} events in ${scope}. Run again with --yes to delete them.\n`);
      return EXIT.ok;
    }
    const r = engram.forget(args);
    io.stdout(`forgot ${r.notes} notes and ${r.events} events in ${scope}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdExport(values, io) {
  const engram = await open(values, io);
  try {
    const lines = [...exportLines(engram, { dir: dirOf(values, io), withRaw: Boolean(values['with-raw']) })];
    const text = `${lines.join('\n')}\n`;
    if (values.output) {
      fs.writeFileSync(path.resolve(io.cwd, values.output), text, { mode: 0o600 });
      io.progress(`exported ${lines.length - 1} notes to ${values.output}`);
    } else io.stdout(text);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdImport(positionals, values, io) {
  const src = positionals[0];
  if (!src) throw new UsageError('import needs a file, or - for stdin');
  let text;
  if (src === '-') text = await io.readStdin({ maxBytes: MAX_IMPORT, timeoutMs: 600_000 });
  else {
    const file = path.resolve(io.cwd, src);
    if (!fs.existsSync(file)) throw new UsageError(`no such file: ${src}`);
    if (fs.statSync(file).size > MAX_IMPORT) throw new UsageError('the import file is larger than 200 MB');
    text = fs.readFileSync(file, 'utf8');
  }
  const engram = await open(values, io);
  try {
    const r = importText(engram, text, { dir: dirOf(values, io) });
    io.stdout(`imported ${r.imported} notes into ${r.project.path}${r.repeated ? `, ${r.repeated} were already there` : ''}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdWork(values, io) {
  const engram = await open(values, io);
  try {
    const maxMs = (intFlag(values['max-seconds'], '--max-seconds', 1, 86_400) ?? 600) * 1000;
    const r = await engram.work({ maxMs });
    if (values.json) io.stdout(`${JSON.stringify(r, null, 2)}\n`);
    else if (r.skipped) io.stdout(`skipped: ${r.reason}\n`);
    else if (!values.quiet) {
      const tokens = r.calls ? `, ${r.inputTokens} input and ${r.outputTokens} output tokens` : '';
      io.stdout(`compressed ${r.compressed} events in ${r.calls} model calls${tokens}, ${r.failed} failed, ${r.summaries} session summaries, ${r.embedded} vectors, ${r.pending} pending, ${(r.ms / 1000).toFixed(1)} s${r.embedError ? `, embedding error: ${termText(r.embedError)}` : ''}\n`);
    }
    return EXIT.ok;
  } finally {
    engram.close();
    // The last line a worker writes, after its database handle is closed.
    engram.log.write('info', 'worker exited', { pid: process.pid });
  }
}

function ratio(raw, note) {
  return note ? (raw / note).toFixed(1) : 'n/a';
}

async function cmdStats(values, io) {
  const engram = await open(values, io);
  try {
    const s = engram.stats({ dir: dirOf(values, io), allProjects: Boolean(values['all-projects']) });
    if (values.json) {
      io.stdout(`${JSON.stringify(s, null, 2)}\n`);
      return EXIT.ok;
    }
    const m = s.bySource.model;
    const h = s.bySource.heuristic;
    const out = [
      `project      ${values['all-projects'] ? 'all projects' : s.project.path}`,
      `notes        ${s.notes} (${Object.entries(s.byKind).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}), ${s.flagged} flagged as instruction like`,
      `events       ${s.events}, ${s.pending} pending, ${s.failed} failed, ${s.duplicatesSkipped} duplicates skipped, ${s.redactions} secrets redacted`,
      `raw          ${s.rawChars} chars, about ${s.rawTokens} tokens, ${s.rawStoredBytes} bytes stored (gzip)`,
      `model notes  ${m ? `${m.notes} notes, ${m.rawTokens} raw tokens to ${m.noteTokens} note tokens, ratio ${ratio(m.rawTokens, m.noteTokens)}` : 'none yet'}`,
      `heuristic    ${h ? `${h.notes} notes, ${h.rawTokens} raw tokens to ${h.noteTokens} note tokens, ratio ${ratio(h.rawTokens, h.noteTokens)}` : 'none'}`,
      `vectors      ${s.vectors.length ? s.vectors.map((v) => `${v.count} for ${v.model} (${v.dim} dims)`).join(', ') : 'none (keyword only)'}`,
      `time         ${s.firstAt ?? 'n/a'} to ${s.lastAt ?? 'n/a'}`,
      `database     ${engram.store.file}, ${(engram.store.fileBytes() / 1e6).toFixed(2)} MB`,
    ];
    io.stdout(`${out.join('\n')}\n`);
    return EXIT.ok;
  } finally {
    engram.close();
  }
}

async function cmdAuth(positionals, values, io) {
  const env = loadSettings(io.env).env;
  const [action, target] = positionals;
  if (action === 'status' || action === undefined) {
    const status = await authStatus({ env, runner: io.runner, oauthConfigFile: values['oauth-config'] });
    io.stdout(values.json ? `${JSON.stringify(status, null, 2)}\n` : renderAuthStatus(status));
    return EXIT.ok;
  }
  if (action === 'login' && (target === 'claude' || target === 'chatgpt')) {
    const r = await loginWithCli(target, { runner: io.runner, env, print: io.progressAlways });
    io.stdout(`${r.message}\n`);
    return r.ok ? EXIT.ok : EXIT.input;
  }
  if (action === 'login' || action === 'logout') {
    if (target) throw new UsageError(`unknown auth target "${target}", use claude, chatgpt, or nothing for OAuth`);
    const e = values.grant ? { ...env, ENGRAM_OAUTH_GRANT: values.grant } : env;
    const cfg = loadOAuthConfig({ file: values['oauth-config'], env: e });
    const cache = createTokenCache();
    if (action === 'logout') {
      const removed = cfg.tokenUrl && cfg.clientId ? cache.remove(cacheKey(cfg)) : false;
      io.stdout(removed ? 'removed the cached OAuth token\n' : 'no cached OAuth token for this configuration\n');
      io.stdout('Vendor CLIs keep their own sign in, use "claude auth logout" or "codex logout" for those.\n');
      return EXIT.ok;
    }
    const problems = validateOAuthConfig(cfg);
    if (problems.length) throw new ConfigError(`OAuth config incomplete: ${problems.join('; ')}`);
    const entry = await oauthLogin(cfg, cache, {
      fetch: io.fetch,
      print: io.progressAlways,
      openBrowser: values['no-browser'] ? undefined : (url) => openBrowser(url, { runner: io.runner }),
    });
    io.stdout(`signed in with the ${cfg.grant} grant${entry.expires_at ? `, token valid until ${new Date(entry.expires_at).toISOString()}` : ''}\n`);
    return EXIT.ok;
  }
  throw new UsageError(`unknown auth action "${action}"`);
}

/**
 * @param {string[]} argv arguments after the executable and script
 * @param {object} [ioOverrides] for tests
 */
export async function main(argv, ioOverrides = {}) {
  let quiet = false;
  const io = {
    env: process.env,
    cwd: process.cwd(),
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    readStdin: (opts) => readStdinLimited(opts),
    deadline: null,
    ...ioOverrides,
  };
  io.progress = (msg) => {
    if (!quiet) io.stderr(`engram: ${termText(msg)}\n`);
  };
  io.progressAlways = (msg) => io.stderr(`${termText(msg)}\n`);

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    if (argv[0] === 'hook') return EXIT.ok;
    io.stderr(`engram: ${err.message}\nRun "engram --help" for usage.\n`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  quiet = Boolean(values.quiet);
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return EXIT.ok;
  }
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    io.stdout(HELP);
    return EXIT.ok;
  }
  if (command === 'hook') return cmdHook(rest, values, io);
  try {
    switch (command) {
      case 'search':
        return await cmdSearch(rest, values, io);
      case 'index':
        return await cmdIndex(values, io);
      case 'get':
        return await cmdGet(rest, values, io);
      case 'timeline':
        return await cmdTimeline(values, io);
      case 'forget':
        return await cmdForget(rest, values, io);
      case 'export':
        return await cmdExport(values, io);
      case 'import':
        return await cmdImport(rest, values, io);
      case 'work':
        return await cmdWork(values, io);
      case 'stats':
        return await cmdStats(values, io);
      case 'doctor': {
        const r = await runDoctor({ env: io.env, runner: io.runner });
        io.stdout(values.json ? `${JSON.stringify(r, null, 2)}\n` : renderDoctor(r));
        return r.ok ? EXIT.ok : EXIT.storage;
      }
      case 'auth':
        return await cmdAuth(rest, values, io);
      case 'mcp': {
        const engram = await open(values, io);
        try {
          await startMcpServer({ engram, env: engram.env, cwd: dirOf(values, io), input: io.mcpInput, output: io.mcpOutput, stderr: io.stderr });
        } finally {
          engram.close();
        }
        return EXIT.ok;
      }
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConfigError || err.name === 'ConfigError' || err.name === 'UsageError') {
      io.stderr(`engram: ${termText(err.message)}\n`);
      return EXIT.usage;
    }
    if (err.name === 'StorageError') {
      io.stderr(`engram: ${termText(err.message)}\n`);
      return EXIT.storage;
    }
    if (['InputError', 'HttpError', 'OAuthError', 'EventError', 'ModelOutputError'].includes(err.name)) {
      io.stderr(`engram: ${termText(err.message)}\n`);
      return EXIT.input;
    }
    io.stderr(`engram: unexpected error: ${termText(err.message)}\n`);
    if (io.env.ENGRAM_DEBUG) io.stderr(`${err.stack}\n`);
    return EXIT.error;
  }
}
