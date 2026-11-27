# Changelog

The format follows Keep a Changelog, and the project uses semantic versioning. Versions below
1.0.0 make no stability promise.

## 0.1.0, 2026-11-27

### Added
- Lifecycle events: session start, user prompt, tool use with input and output, session end,
  through a generic event API (`openEngram`, `engram hook <event>`) and a command hook adapter for
  agent CLIs that send JSON on stdin, with an example hook configuration.
- A hook that always exits 0, reads at most 8 MB from stdin with a timeout, has a hard deadline and
  logs errors to a capped file.
- Secret redaction before storage and before any model or embedding call, binary and image removal,
  a 256 KiB cap on raw events, and duplicate detection.
- Heuristic notes at once, model notes from a detached worker with a lease, in batches per project,
  with a versioned prompt, a closed schema, one repair round and fail closed behaviour; session
  summaries; `ENGRAM_COMPRESS` with `background`, `inline` and `off`.
- Robust concurrent access to the SQLite file: a 5 s busy timeout, retries with backoff on
  SQLITE_BUSY and SQLITE_LOCKED for every statement and transaction, no write lock when an existing
  file is opened, and no file handle left open after a configuration error.
- One `node:sqlite` file with FTS5 keyword search (checked at open time, with a clear message when
  FTS5 is missing), float32 vectors from any OpenAI compatible `/embeddings` endpoint, cosine
  similarity, reciprocal rank fusion, optional recency weight and optional model rerank.
- Project scoping in every query; cross project search only on request.
- Three retrieval levels: the session start index under a hard token budget, search results, and a
  full note with its raw output, paged. Every result wrapped as quoted data with provenance and an
  instruction like flag.
- Retention: `forget` by id, by session, before a date, `--expired`, and `ENGRAM_MAX_AGE_DAYS`.
- `export` and `import` as JSON lines, idempotent, with redaction on import.
- `doctor`, `stats`, `work`, `timeline`, `index`, `search`, `get`.
- MCP stdio server with `index`, `search`, `get`, `timeline` and `forget`.
- Providers `openai`, `anthropic`, `claude-cli`, `codex-cli`, `fake` and `none`, with the auth kinds
  `api-key`, `oauth` (client credentials, PKCE, device grant) and `subscription`; `auth login`,
  `auth login claude`, `auth login chatgpt`, `auth status`, `auth logout`.
