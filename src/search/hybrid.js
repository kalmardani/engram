// Hybrid retrieval. Keyword and vector candidate lists, each already limited
// to one project by the store, are merged with reciprocal rank fusion. An
// optional recency weight and an optional model rerank follow. The mode and the
// reason for any degraded mode travel with the result.
import { ftsQuery } from './fts.js';
import { topK } from './vector.js';

export const RRF_K = 60;
export const CANDIDATES = 50;

/** lists: arrays of ids, best first. Returns [{id, score}] best first. */
export function rrf(lists, k = RRF_K) {
  const scores = new Map();
  for (const list of lists) {
    list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Multiplier between 0.7 (very old) and 1.0 (now). halfLife 0 means off. */
export function recencyWeight(ageDays, halfLifeDays) {
  if (!halfLifeDays) return 1;
  return 0.7 + 0.3 * 2 ** (-Math.max(0, ageDays) / halfLifeDays);
}

/**
 * Decide the retrieval mode (decision table "retrieval mode" in DEVELOPER.md).
 * @returns {{mode: 'hybrid'|'keyword'|'vector'|'none', reason: string|null}}
 */
export function retrievalMode({ embedConfigured, queryEmbedded, vectorsExist, hasTerms }) {
  if (!hasTerms) {
    if (embedConfigured && queryEmbedded && vectorsExist) return { mode: 'vector', reason: null };
    return { mode: 'none', reason: 'the query has no searchable terms' };
  }
  if (!embedConfigured) return { mode: 'keyword', reason: 'no embedding provider configured' };
  if (!queryEmbedded) return { mode: 'keyword', reason: 'the embedding call failed' };
  if (!vectorsExist) return { mode: 'keyword', reason: 'no vectors yet, run "engram work"' };
  return { mode: 'hybrid', reason: null };
}

/**
 * @param {object} o
 * @param {object} o.store
 * @param {string|null} o.projectId null searches every project
 * @param {string} o.query
 * @param {number} [o.limit]
 * @param {object|null} [o.embedder]
 * @param {number} [o.recencyHalfLifeDays]
 * @param {number} [o.minVectorScore] cosine below this is not a vector candidate
 * @param {(q:string, cands:object[]) => Promise<number[]|null>} [o.rerank]
 * @param {() => number} [o.now]
 */
export async function hybridSearch(o) {
  const limit = Math.max(1, Math.min(o.limit ?? 8, 50));
  const now = (o.now ?? Date.now)();
  const match = ftsQuery(o.query);
  const keywordIds = match ? o.store.ftsSearch(o.projectId, match, CANDIDATES).map((r) => r.id) : [];

  let queryVec = null;
  let embedError = null;
  if (o.embedder) {
    try {
      [queryVec] = await o.embedder.embed([o.query]);
    } catch (err) {
      embedError = err.message;
    }
  }
  let vectorIds = [];
  let vectorsExist = false;
  if (queryVec) {
    const rows = o.store.vectors(o.projectId, o.embedder.model);
    vectorsExist = rows.length > 0;
    vectorIds = topK(queryVec, rows, CANDIDATES)
      .filter((r) => r.score >= (o.minVectorScore ?? 0.2))
      .map((r) => r.id);
  }
  const decided = retrievalMode({ embedConfigured: Boolean(o.embedder), queryEmbedded: Boolean(queryVec), vectorsExist, hasTerms: Boolean(match) });
  const lists = decided.mode === 'hybrid' ? [keywordIds, vectorIds] : decided.mode === 'vector' ? [vectorIds] : decided.mode === 'keyword' ? [keywordIds] : [];
  let fused = rrf(lists);
  const kwRank = new Map(keywordIds.map((id, i) => [id, i + 1]));
  const vecRank = new Map(vectorIds.map((id, i) => [id, i + 1]));

  if (o.recencyHalfLifeDays && fused.length) {
    const at = o.store.noteTimes(fused.map((f) => f.id));
    fused = fused
      .map((f) => ({ ...f, score: f.score * recencyWeight((now - Date.parse(at.get(f.id) ?? new Date(now).toISOString())) / 86_400_000, o.recencyHalfLifeDays) }))
      .sort((a, b) => b.score - a.score || a.id - b.id);
  }

  let reranked = false;
  if (o.rerank && fused.length > 1) {
    const top = fused.slice(0, 20);
    const notes = o.store.getNotes(top.map((f) => f.id));
    const order = await o.rerank(o.query, notes).catch(() => null);
    if (order) {
      const byId = new Map(fused.map((f) => [f.id, f]));
      const rest = fused.filter((f) => !order.includes(f.id));
      fused = [...order.map((id) => byId.get(id)), ...rest];
      reranked = true;
    }
  }

  return {
    mode: decided.mode,
    reason: decided.reason ?? null,
    embedError,
    reranked,
    results: fused.slice(0, limit).map((f) => ({ id: f.id, score: Number(f.score.toFixed(6)), keywordRank: kwRank.get(f.id) ?? null, vectorRank: vecRank.get(f.id) ?? null })),
  };
}
