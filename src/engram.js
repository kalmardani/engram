// The engine. One object that records lifecycle events and answers the three
// retrieval levels. The CLI, the hook, the MCP server and the JS API are thin
// front ends on it.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { loadSettings, readOptions } from './settings.js';
import { resolveProject, dbPath } from './paths.js';
import { openStore } from './store/store.js';
import { resolveProviderConfig, createProvider } from './model/provider.js';
import { resolveEmbedConfig, createEmbedder } from './embed/provider.js';
import { normalizeEvent, renderValue, headTail, isEngramTool } from './events.js';
import { redactValue, redactText } from './redact.js';
import { looksLikeInstructions } from './flags.js';
import { estimateTokens } from './search/tokens.js';
import { heuristicToolNote, heuristicPromptNote } from './compress/heuristic.js';
import { compressPending, summarizeSession, runWorker, embedMissing, LEASE } from './worker.js';
import { rerankWithModel } from './compress/model.js';
import { finishNote } from './note.js';
import { decideToolEvent } from './decide.js';
import { hybridSearch } from './search/hybrid.js';
import { buildIndex, formatSearch, formatFull, formatTimeline } from './retrieve/layers.js';
import { spawnDetachedWorker } from './spawn.js';
import { createLog, nullLog } from './log.js';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const RAW_CAP = 256 * 1024;
const INPUT_CAP = 64 * 1024;
const DUP_WINDOW = 86_400_000;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** Redact and cap the raw event. Returns the JSON text that gets stored. */
export function prepareRaw(input, output) {
  const red = redactValue({ input, output });
  let obj = red.value;
  let text = JSON.stringify(obj);
  if (text.length > RAW_CAP) {
    const inText = JSON.stringify(obj.input ?? null);
    const inputPart = inText.length > INPUT_CAP ? headTail(renderValue(obj.input), INPUT_CAP) : obj.input;
    const room = RAW_CAP - Math.min(inText.length, INPUT_CAP) - 200;
    obj = { input: inputPart, output: headTail(renderValue(obj.output), Math.max(1000, room)), truncated: true };
    text = JSON.stringify(obj);
  }
  return { obj, text, redactions: red.count, kinds: red.kinds };
}

/**
 * @param {object} [o]
 * @param {object} [o.env] process env; settings from the config file are merged in
 * @param {string} [o.cwd]
 * @param {object} [o.store] an open store (tests)
 * @param {object|null} [o.provider] chat adapter, null for none (default from settings)
 * @param {object|null} [o.embedder]
 * @param {(env:object)=>void} [o.spawnWorker]
 * @param {object} [o.flags] provider flags from the CLI
 * @param {object} [o.log]
 */
export async function openEngram(o = {}) {
  const baseEnv = o.env ?? process.env;
  const settings = loadSettings(baseEnv);
  const env = settings.env;
  const options = readOptions(env);
  const cwd = o.cwd ?? process.cwd();
  // Every configuration error is raised before the database is opened, so a
  // bad setting never leaves a file handle behind (Windows cannot delete an
  // open file).
  let providerCfg = null;
  let provider;
  if (o.provider !== undefined) provider = o.provider;
  else {
    providerCfg = resolveProviderConfig(o.flags ?? {}, env);
    provider = createProvider(providerCfg, { env, fetch: o.fetch, runner: o.runner });
  }
  let embedder;
  if (o.embedder !== undefined) embedder = o.embedder;
  else embedder = createEmbedder(resolveEmbedConfig(env), { env, fetch: o.fetch });
  const store = o.store ?? (await openStore(dbPath(env)));
  const log = o.log ?? (o.store ? nullLog : createLog(env));
  const spawnWorker = o.spawnWorker ?? (() => spawnDetachedWorker(baseEnv));
  const now = o.now ?? Date.now;

  const projectFor = (dir) => {
    const p = resolveProject(dir ?? cwd, env);
    store.ensureProject(p.id, p.path);
    return p;
  };

  function maybeSpawn(reason) {
    if (options.compress === 'off') return false;
    if (store.leaseHeld(LEASE, now())) return false;
    log.write('info', `starting worker: ${reason}`);
    spawnWorker(baseEnv);
    return true;
  }

  async function recordTool(ev, project, sessionId) {
    const skip = options.skipTools.some((t) => t.toLowerCase() === ev.tool.toLowerCase()) || isEngramTool(ev.tool);
    const raw = prepareRaw(ev.input, ev.output);
    const hash = createHash('sha256').update(`${ev.tool}\n${raw.text}`).digest('hex');
    const dup = skip ? null : store.findDuplicate(project.id, hash, ev.at - DUP_WINDOW);
    const plain = `${renderValue(raw.obj.input)}\n${renderValue(raw.obj.output)}`;
    const d = decideToolEvent({
      disabled: skip,
      duplicate: dup !== null,
      worthModel: Boolean(provider) && plain.length >= options.compressMinChars,
      mode: options.compress,
      embed: Boolean(embedder),
      leaseHeld: Boolean(store.leaseHeld(LEASE, now())),
    });
    if (d.action === 'ignore') return { row: d.row, action: 'ignore', reason: 'skipped tool' };
    if (d.action === 'noop') {
      store.bumpSeen(dup);
      return { row: d.row, action: 'noop', eventId: dup };
    }
    const flagged = looksLikeInstructions(plain);
    const note = finishNote(heuristicToolNote({ tool: ev.tool, input: raw.obj.input, output: raw.obj.output, isError: ev.isError }), { flagged });
    const ids = store.insertEventWithNote(
      { projectId: project.id, sessionId, kind: 'tool', tool: ev.tool, at: ev.at, hash, rawJson: raw.text, rawTokens: estimateTokens(plain), status: d.status, redactions: raw.redactions, flagged },
      note,
    );
    let spawned = false;
    if (d.inline) {
      const pending = store.pendingEvents(64).filter((p) => p.id === ids.eventId);
      await compressPending(store, pending, { provider, log, deadline: now() + options.hookTimeoutMs });
      if (embedder) await embedMissing(store, embedder, { log, limit: 8 }).catch((err) => log.write('warn', `embedding failed: ${err.message}`));
    } else if (d.spawn) spawned = maybeSpawn(`tool event ${ids.eventId}`);
    return { row: d.row, action: 'record', status: d.status, eventId: ids.eventId, noteId: ids.noteId, redactions: raw.redactions, flagged, spawned };
  }

  function recordPrompt(ev, project, sessionId) {
    if (options.disabled) return { action: 'ignore' };
    const red = redactText(ev.prompt);
    const rawJson = JSON.stringify({ input: { prompt: red.text }, output: null });
    const hash = createHash('sha256').update(`prompt\n${rawJson}`).digest('hex');
    const dup = store.findDuplicate(project.id, hash, ev.at - DUP_WINDOW);
    if (dup !== null) {
      store.bumpSeen(dup);
      return { action: 'noop', eventId: dup };
    }
    const note = finishNote(heuristicPromptNote(red.text));
    const ids = store.insertEventWithNote({ projectId: project.id, sessionId, kind: 'prompt', tool: null, at: ev.at, hash, rawJson, rawTokens: estimateTokens(red.text), status: 'done', redactions: red.count, flagged: note.flags.includes('instruction_like') }, note);
    return { action: 'record', status: 'done', ...ids, redactions: red.count };
  }

  function index({ dir, budget } = {}) {
    const project = projectFor(dir);
    const total = store.counts(project.id).notes;
    const cands = store.recentNotes(project.id, { limit: 200 });
    return { project, ...buildIndex(cands, { budget: budget ?? options.indexBudget, project: project.name, total, now: now() }) };
  }

  const engram = {
    version: VERSION,
    env,
    settings,
    options,
    store,
    provider,
    providerCfg,
    embedder,
    log,
    projectFor,

    /**
     * Record one lifecycle event, in the generic or the hook shape.
     * @returns {Promise<object>} what happened; `context` for session start
     */
    async record(obj, hint = {}) {
      const ev = normalizeEvent(obj, { cwd, ...hint });
      if (!ev) return { action: 'ignore', reason: 'event not handled' };
      if (options.disabled) return { action: 'ignore', reason: 'ENGRAM_DISABLE is set' };
      const project = projectFor(ev.cwd);
      if (ev.event === 'session_start') {
        store.ensureSession(project.id, ev.sessionKey, ev.at, ev.source);
        const idx = index({ dir: ev.cwd });
        if (store.counts(project.id).pending > 0 && provider) maybeSpawn('pending events at session start');
        return { action: 'context', event: ev.event, format: ev.format, context: idx.text, tokens: idx.tokens, shown: idx.shown, total: idx.total };
      }
      const sessionId = store.ensureSession(project.id, ev.sessionKey, ev.at);
      if (ev.event === 'tool_use') return { event: ev.event, format: ev.format, ...(await recordTool(ev, project, sessionId)) };
      if (ev.event === 'user_prompt') return { event: ev.event, format: ev.format, ...recordPrompt(ev, project, sessionId) };
      // session_end
      store.endSession(project.id, ev.sessionKey, ev.at);
      const session = store.session(sessionId);
      let noteId = null;
      // The heuristic summary is written now; with a provider the session stays
      // open for the worker, which replaces it with a model summary.
      if (session) noteId = await summarizeSession(store, session, { provider: null, log, markDone: !provider });
      if (provider || embedder) maybeSpawn('session end');
      return { event: ev.event, format: ev.format, action: 'record', noteId };
    },

    sessionStart: (e) => engram.record({ ...e, event: 'session_start' }),
    userPrompt: (e) => engram.record({ ...e, event: 'user_prompt' }),
    toolUse: (e) => engram.record({ ...e, event: 'tool_use' }),
    sessionEnd: (e) => engram.record({ ...e, event: 'session_end' }),

    index,

    async search({ dir, query, limit = 8, allProjects = false, recencyHalfLifeDays, rerank } = {}) {
      if (typeof query !== 'string' || !query.trim()) throw new UsageError('search needs a query');
      const project = projectFor(dir);
      const useRerank = rerank ?? options.rerank === 'model';
      const r = await hybridSearch({
        store,
        projectId: allProjects ? null : project.id,
        query: query.slice(0, 500),
        limit: Math.max(1, Math.min(limit, 30)),
        embedder,
        recencyHalfLifeDays: recencyHalfLifeDays ?? options.recencyHalfLifeDays,
        minVectorScore: options.embedMinScore,
        rerank: useRerank && provider ? (q, notes) => rerankWithModel(provider, q, notes) : null,
        now,
      });
      const notes = store.getNotes(r.results.map((x) => x.id));
      const text = formatSearch(notes, { query, project: project.name, mode: r.mode, reason: r.reason ?? (r.embedError ? 'the embedding call failed' : null), allProjects });
      return { project, mode: r.mode, reason: r.reason, reranked: r.reranked, results: r.results, notes, text, tokens: estimateTokens(text) };
    },

    get({ dir, id, raw = true, offset = 0, maxChars = 20_000, allProjects = false } = {}) {
      if (!Number.isInteger(id) || id < 1) throw new UsageError('a note id is a positive integer');
      const project = projectFor(dir);
      const note = store.getNote(id, allProjects ? null : project.id);
      if (!note) return null;
      const rawEvent = raw && note.eventId ? store.eventRaw(allProjects ? null : project.id, note.eventId) : null;
      const out = formatFull(note, rawEvent, { offset, maxChars: Math.max(500, Math.min(maxChars, 100_000)), project: project.name });
      return { project, note, page: out.page, raw: rawEvent?.raw ?? null, text: out.text, tokens: estimateTokens(out.text) };
    },

    timeline({ dir, session = null, around = null, limit = 30 } = {}) {
      const project = projectFor(dir);
      const notes = store.timeline(project.id, { sessionKey: session, aroundId: around, limit: Math.max(1, Math.min(limit, 200)) });
      return { project, notes, text: formatTimeline(notes, { project: project.name }) };
    },

    /** Forget by ids, by session or before a date. dryRun counts only. */
    forget({ dir, ids = null, session = null, before = null, dryRun = false, allProjects = false } = {}) {
      const project = projectFor(dir);
      const pid = allProjects ? null : project.id;
      if (ids) {
        if (!Array.isArray(ids) || ids.length === 0 || !ids.every((x) => Number.isInteger(x) && x > 0)) throw new UsageError('ids must be positive integers');
        if (dryRun) return { project, notes: store.getNotes(ids).filter((n) => n.projectId === project.id).length, events: null, dryRun };
        return { project, ...store.forgetIds(project.id, ids), dryRun };
      }
      if (session) return { project, ...(dryRun ? store.countSession(project.id, session) : store.forgetSession(project.id, session)), dryRun };
      if (before !== null) {
        const t = typeof before === 'number' ? before : Date.parse(before);
        if (!Number.isFinite(t)) throw new UsageError('--before needs a date such as 2026-11-01');
        return { project, ...(dryRun ? store.countBefore(pid, t) : store.forgetBefore(pid, t)), dryRun };
      }
      throw new UsageError('forget needs note ids, --session <id> or --before <date>');
    },

    async work({ maxMs } = {}) {
      return runWorker({ store, provider, embedder, options, log, maxMs });
    },

    stats({ dir, allProjects = false } = {}) {
      const project = projectFor(dir);
      return { project, ...store.stats(allProjects ? null : project.id), workerRunning: Boolean(store.leaseHeld(LEASE, now())) };
    },

    close() {
      if (!o.store) store.close();
    },
  };

  return engram;
}
