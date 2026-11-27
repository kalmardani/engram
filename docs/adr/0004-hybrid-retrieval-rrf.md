# ADR 0004. Hybrid retrieval with reciprocal rank fusion, optional recency and rerank

## Status
Accepted, 2026-11-27

## Context
Notes mix prose with exact names (files, functions, error codes). Keyword search finds the names,
vectors find paraphrases. Scores from BM25 and cosine are on different scales.

## Decision
Keyword (FTS5 bm25, every query term quoted) and vector (cosine) each return up to 50 candidates
from the current project. They are merged by reciprocal rank fusion with k = 60. An optional
recency weight multiplies the fused score by `0.7 + 0.3 * 2^(-age / half_life)`. An optional rerank
step sends the top 20 to the chat model, which returns an ordered subset of the candidate ids; any
other answer leaves the fused order. When vectors are not available the search says why and runs
keyword only.

## Consequences
+ No score calibration, and either list alone still works.
+ The degraded mode is explicit in every result and in `engram doctor`.
- Rerank costs one model call per search, so it is off by default.

## Confirmation
`test/hybrid.test.js` checks the fusion arithmetic against a hand computed trace, the recency
weight, the mode decision table and a small retrieval eval with recall at 3.
