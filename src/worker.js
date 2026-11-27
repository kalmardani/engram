// `engram work`. Drains the queue: model notes for pending events (batched per
// project), session summaries, embeddings for notes without a vector, and the
// retention prune once a day. One worker at a time through a lease in SQLite.
// It exits when there is nothing left, or after maxMs.
import { randomBytes } from 'node:crypto';
import { packBatches, compressBatch, summarizeWithModel } from './compress/model.js';
import { heuristicSessionNote } from './compress/heuristic.js';
import { finishNote, noteText } from './note.js';

export const LEASE = 'worker';
const LEASE_TTL = 90_000;
const DAY = 86_400_000;

/** Write the session note (model if possible) and mark the session summarized. */
export async function summarizeSession(store, session, { provider = null, log, nowMs = Date.now(), markDone = true } = {}) {
  const notes = store.sessionNotes(session.id);
  if (notes.length === 0) {
    store.markSummarized(session.id);
    return null;
  }
  let fields = heuristicSessionNote(notes, { startedAt: session.startedAt, lastAt: session.endedAt ?? session.lastAt });
  if (provider && notes.length >= 2) {
    try {
      const t0 = Date.now();
      fields = { ...(await summarizeWithModel(provider, notes)), at: session.endedAt ?? session.lastAt ?? new Date(nowMs).toISOString() };
      log?.write('info', 'session summary', { session: session.id, model: fields.model, ms: Date.now() - t0 });
    } catch (err) {
      log?.write('warn', `session summary failed, heuristic kept: ${err.message}`, { session: session.id });
    }
  }
  const flagged = notes.some((n) => n.flags.includes('instruction_like'));
  const note = finishNote(fields, { flagged });
  const id = store.putSessionNote(session.projectId, session.id, { ...note, at: fields.at ?? session.lastAt });
  if (markDone) store.markSummarized(session.id);
  return id;
}

/** Compress a list of pending events. Returns counts. Failures keep the heuristic note. */
export async function compressPending(store, events, { provider, log, deadline = Infinity }) {
  const out = { compressed: 0, failed: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  for (const batch of packBatches(events)) {
    if (Date.now() >= deadline) break;
    const t0 = Date.now();
    try {
      const r = await compressBatch(provider, batch);
      out.calls += r.attempts;
      out.inputTokens += r.usage.inputTokens ?? 0;
      out.outputTokens += r.usage.outputTokens ?? 0;
      for (const ev of batch) {
        const note = finishNote(r.notes.get(ev.id), { flagged: ev.flagged });
        store.replaceEventNote(ev.id, note);
        out.compressed++;
      }
      log?.write('info', 'compressed batch', { events: batch.length, model: r.model, inputTokens: r.usage.inputTokens ?? null, outputTokens: r.usage.outputTokens ?? null, attempts: r.attempts, ms: Date.now() - t0 });
    } catch (err) {
      for (const ev of batch) {
        const final = ev.attempts + 1 >= 3;
        store.setEventStatus(ev.id, final ? 'failed' : 'pending', { attempt: true });
        if (final) out.failed++;
      }
      log?.write('warn', `compression failed, heuristic notes kept: ${err.message}`, { events: batch.length, ms: Date.now() - t0 });
      if (/not signed in|could not be started|not set|needs/i.test(err.message)) break;
    }
  }
  return out;
}

export async function embedMissing(store, embedder, { log, limit = 256 } = {}) {
  let done = 0;
  for (;;) {
    const notes = store.notesWithoutVector(embedder.model, Math.min(64, limit - done));
    if (notes.length === 0 || done >= limit) break;
    const t0 = Date.now();
    const vecs = await embedder.embed(notes.map(noteText));
    store.tx(() => notes.forEach((n, i) => store.putVector(n.id, embedder.model, vecs[i])));
    done += notes.length;
    log?.write('info', 'embedded notes', { notes: notes.length, model: embedder.model, ms: Date.now() - t0 });
  }
  return done;
}

/** Delete what is older than maxAgeDays, at most once a day unless forced. */
export function pruneIfDue(store, maxAgeDays, { nowMs = Date.now(), force = false, log } = {}) {
  if (!maxAgeDays) return null;
  const last = Number(store.meta('last_prune') ?? 0);
  if (!force && nowMs - last < DAY) return null;
  const r = store.forgetBefore(null, nowMs - maxAgeDays * DAY);
  store.setMeta('last_prune', nowMs);
  if (r.notes || r.events) log?.write('info', 'retention prune', { ...r, maxAgeDays });
  return r;
}

/**
 * @param {object} o
 * @param {object} o.store
 * @param {object|null} o.provider
 * @param {object|null} o.embedder
 * @param {object} o.options from readOptions
 * @param {object} [o.log]
 * @param {number} [o.maxMs]
 */
export async function runWorker({ store, provider, embedder, options, log, maxMs = 600_000 }) {
  const holder = `${process.pid}-${randomBytes(4).toString('hex')}`;
  if (!store.acquireLease(LEASE, holder, LEASE_TTL)) return { skipped: true, reason: 'another worker holds the lease' };
  const started = Date.now();
  const deadline = started + maxMs;
  const total = { compressed: 0, failed: 0, calls: 0, inputTokens: 0, outputTokens: 0, summaries: 0, embedded: 0, pruned: null, embedError: null };
  try {
    total.pruned = pruneIfDue(store, options.maxAgeDays, { log });
    for (let round = 0; round < 1000 && Date.now() < deadline; round++) {
      store.acquireLease(LEASE, holder, LEASE_TTL);
      let progress = false;
      if (provider) {
        const pending = store.pendingEvents(32);
        if (pending.length) {
          const r = await compressPending(store, pending, { provider, log, deadline });
          for (const k of ['compressed', 'failed', 'calls', 'inputTokens', 'outputTokens']) total[k] += r[k];
          progress = r.compressed > 0 || r.failed > 0;
          if (r.compressed === 0 && r.failed === 0) break;
        }
      }
      for (const s of store.sessionsToSummarize(Date.now())) {
        if (Date.now() >= deadline) break;
        await summarizeSession(store, s, { provider, log });
        total.summaries++;
        progress = true;
      }
      if (embedder && !total.embedError) {
        try {
          const n = await embedMissing(store, embedder, { log });
          total.embedded += n;
          progress = progress || n > 0;
        } catch (err) {
          total.embedError = err.message;
          log?.write('warn', `embedding failed: ${err.message}`);
        }
      }
      if (!progress) break;
    }
  } finally {
    store.releaseLease(LEASE, holder);
  }
  total.ms = Date.now() - started;
  total.pending = store.counts().pending;
  return total;
}
