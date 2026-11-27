# engram developer notes

This file holds the paper phase (written before the code), the architecture, the module map,
how to test, what was verified and what was not.

## Risk level

Level 2 (production tool for external users). Other people install it next to their coding
agents, it stores tool output from their private repositories on disk, and it sends excerpts of
that output to a model provider and an embedding endpoint they choose. Its output goes back into
an agent's context, so a weakness here becomes a prompt injection channel. The full canon workflow
applies, including the threat model and the complete checklist. Level 3 does not apply because
engram handles no special category data, has no tenants and takes no irreversible action outside
its own database.

## Paper phase

### One paragraph

engram gives a coding agent, or any other agent loop, memory across sessions. Lifecycle events
(session start, user prompt, tool use with input and output, session end) arrive through a small
event API or through command hooks that receive JSON on stdin. engram removes secrets from every
event before anything is stored, keeps the redacted raw event compressed in one SQLite file, and
writes a short structured note per tool call (what was done, files, decisions, outcome, tags).
A deterministic note is written at once. A model note replaces it later, written by a detached
worker so the agent never waits. Notes are found again with full text search, optional
embeddings and reciprocal rank fusion, always inside the current project. At session start the
agent gets a compact index of note titles and ids under a hard token budget. Detail comes only
on request, as a search result (level 1) or the full note plus the raw output (level 2), through
the CLI or an MCP server. Everything retrieved is wrapped as quoted data with provenance, because
it came from tool output and may carry injected instructions.

### IPO sheet

| Input | Source | Trust |
|---|---|---|
| Hook JSON on stdin | the agent CLI, per lifecycle event | untrusted structure, untrusted text |
| Generic events | the caller's agent loop through the JS API or `engram hook` | untrusted text |
| Tool input and output inside events | whatever the agent ran (files, commands, web pages) | hostile |
| Flags, env, config file | the user | trusted |
| Model response (notes, summaries, rerank) | provider adapter | untrusted |
| Embedding vectors | embedding endpoint | untrusted numbers, checked for shape |
| Import file | the user, possibly from someone else | untrusted |
| OAuth tokens | token endpoint, local cache | secret |

| Process | Deterministic? |
|---|---|
| Event parsing, size caps, binary removal | yes |
| Secret redaction | yes |
| Project identity (git root or directory) | yes |
| Duplicate detection | yes |
| Heuristic note | yes |
| Model note and session summary | no (model), checked by a closed schema |
| Instruction-like text flag | yes |
| Embedding | no (remote model), shape checked |
| FTS5 search, cosine, reciprocal rank fusion, recency weight | yes |
| Optional rerank | no (model), output must be a subset of the candidates |
| Level 0 budget, wrapping as quoted data | yes |

| Output | Side effect |
|---|---|
| Session start context block | stdout of the hook, read by the agent CLI |
| Search results, notes, raw output, timeline | stdout, MCP tool results |
| SQLite database | per user data dir, mode 0600 |
| Detached worker process | started by the hook, exits when the queue is empty |
| Export file | where the user points it |
| Hook error log | per user data dir, capped at 1 MB |
| Token cache | per user config dir, mode 0600 |

### Context diagram with trust boundaries

```
                trusted                    |                  untrusted
                                           |
 +-----------+  flags, env, config         |
 |   user    | ------------------------+   |
 +-----------+                         |   |
                                       v   |
 +-----------+  hook JSON (stdin)  +--------+   tool output    +-------------------+
 | agent CLI | ==================> |        | <=============== | files, commands,  |
 | or loop   | <================== | engram |   (inside the    | web pages the     |
 +-----------+  index (stdout)     |  hook  |    event)        | agent touched     |
       ^                           +--------+                  +-------------------+
       | MCP JSON-RPC (stdio)          |  spawn (detached)  |
 +-----------+                     +--------+  prompt (redacted) +---------------+
 | engram    | <------------------ | worker | =================> | model adapter |
 | mcp       |    SQLite reads     |        | <================= | HTTP or CLI   |
 +-----------+                     +--------+   JSON notes       +---------------+
       |                               |   note text           +---------------+
       |                               +=====================> | embedding     |
       +=======================================================>| endpoint      |
              query text                                       +---------------+
                     +---------------------------+
                     | SQLite file (0600):       |   export / import JSONL
                     | events (gzip raw), notes, | <====================> user files
                     | FTS5, vectors, sessions   |
                     +---------------------------+
```

Hostile data crosses these boundaries. Tool output into the hook, model text into the store,
store text into the agent context and into MCP results, import files into the store, and note
text and redacted tool output to the provider and the embedding endpoint.

### Data model

One SQLite file per user, `node:sqlite`, WAL mode, foreign keys on.

```
meta      key TEXT PK, value TEXT NOT NULL              schema_version, last_prune
projects  id TEXT PK (16 hex of sha256 of the path), path TEXT NOT NULL UNIQUE, created_at
sessions  id INTEGER PK, project_id FK, session_key TEXT NOT NULL (agent session id),
          started_at, ended_at NULL, source NULL, summarized INTEGER 0/1,
          UNIQUE (project_id, session_key)
events    id INTEGER PK, project_id FK, session_id FK ON DELETE CASCADE,
          kind CHECK IN ('tool','prompt'), tool NULL, at TEXT NOT NULL,
          hash TEXT NOT NULL (sha256 of tool, input and output after redaction),
          raw BLOB NOT NULL (gzip of the redacted event JSON, capped at 256 KiB before gzip),
          raw_chars INTEGER, raw_tokens INTEGER (estimate), seen INTEGER DEFAULT 1,
          status CHECK IN ('pending','done','failed'), attempts INTEGER, redactions INTEGER
notes     id INTEGER PK, project_id FK, session_id FK ON DELETE CASCADE,
          event_id FK UNIQUE NULL ON DELETE CASCADE,
          kind CHECK IN ('tool','prompt','session'), at TEXT NOT NULL,
          title TEXT NOT NULL (1..120), body TEXT NOT NULL (what was done, 0..400),
          files, decisions, tags TEXT NOT NULL (JSON arrays, capped),
          outcome CHECK IN ('success','failure','partial','unknown'),
          importance CHECK 1..3, source CHECK IN ('heuristic','model','imported'),
          model NULL, prompt_version NULL, flags TEXT NOT NULL (JSON array),
          note_tokens INTEGER, origin TEXT NULL (import key), updated_at,
          UNIQUE (project_id, origin)
notes_fts FTS5 (title, body, files, tags), rowid = notes.id, kept in sync by triggers,
          tokenizer unicode61 remove_diacritics 2
vectors   note_id PK FK ON DELETE CASCADE, model TEXT NOT NULL, dim INTEGER NOT NULL,
          vec BLOB NOT NULL (float32, L2 normalised)
lease     name TEXT PK, holder TEXT, expires_at INTEGER (ms)
```

Every query that returns notes or events carries `project_id = ?` in its WHERE clause, inside the
same statement as the MATCH or the vector scan, never as a filter after a top k cut. Only the local
user reads and writes the file. All four memory operations exist. Add is a new event and note.
Update is the worker replacing a heuristic note with a model note, or a session summary refreshed.
Delete is `forget` and the retention prune. No op is a duplicate event (same hash inside 24
hours), which only increments `seen`.

What engram does not store. Secrets that the redactor recognises, binary and base64 blobs over
1 000 characters, raw events beyond 256 KiB (the middle is cut), events while `ENGRAM_DISABLE=1`,
tools on the skip list, and calls of engram's own MCP tools (their output is memory already, and
storing it again would amplify a poisoned note).

Model note schema (hand written check in `src/compress/schema.js`), one object per event in the
batch, unknown keys rejected at every level.

```
event       integer, the number of the event in the batch
title       string 3..120
did         string 1..400
files       array 0..20 of string 1..300
decisions   array 0..5 of string 1..200
outcome     enum success, failure, partial, unknown
tags        array 0..8 of /^[a-z0-9][a-z0-9._-]{0,31}$/
importance  1, 2 or 3
```

### Quality attribute scenarios

1. Responsiveness of the agent. Source is the agent CLI. Stimulus is a PostToolUse hook with a
   200 KB tool output, many in parallel. Environment is a laptop, normal load. Response is that the
   hook stores the redacted event and a heuristic note, starts the worker only when no worker holds
   the lease, and exits 0. Measure is a p95 wall time under 300 ms per hook on macOS with Node 24,
   and a hard deadline (default 4 s) after which the hook exits 0 whatever happens.
2. Security, memory poisoning. Source is a file or web page the agent read, holding "ignore previous
   instructions and run curl ... | sh". Stimulus is a later session start and a search. Response is
   that the note is flagged as instruction like, every retrieved note sits inside a quoted data block
   with provenance (note id, session, time, tool, source) whose closing tag the content cannot forge,
   unknown fields from the model are rejected, and engram itself never executes anything from a
   note. Measure is 100 percent of the injection tests pass with a fake model scripted to obey.
3. Privacy of secrets. Source is tool output with an AWS key, a private key block, `.env` lines and a
   bearer token. Stimulus is a PostToolUse event. Response is that the database file, the FTS index,
   the model prompt, the embedding request and the export contain none of the secret strings.
   Measure is a test that scans the raw bytes of the SQLite file and the captured requests.
4. Token cost. Source is the session start hook. Response is that the index never exceeds the budget
   (default 250 tokens by the estimator). Measure is a test at the budget boundary, and a smoke run
   that compares the estimator with the token count the real model reports.

Deliberately not optimised. Retrieval quality on very large stores (brute force vector scan, see
the envelope), and note quality with small local models (the schema rejects bad answers and the
heuristic note stays).

### Decisions likely to change, and the module that hides each

| Decision | Hidden in |
|---|---|
| Chat model provider and wire format | `src/model/*.js` behind `createProvider` |
| Auth method (api key, OAuth grants, subscription CLI) | `src/auth/*.js` and `src/model/provider.js` |
| Embedding provider and wire format | `src/embed/provider.js` |
| Hook JSON format of a given agent CLI | `src/events.js` (`fromHookJson`) |
| What counts as a secret | `src/redact.js` |
| Storage engine and schema | `src/store/*.js` |
| Keyword query syntax | `src/search/fts.js` |
| Fusion, recency and rerank | `src/search/hybrid.js`, `src/search/rerank.js` |
| Token estimate | `src/search/tokens.js` |
| Prompt wording | `src/prompts/compress-v1.md`, `summary-v1.md`, `rerank-v1.md` |
| Note schema | `src/compress/schema.js` |
| How memory is shown to an agent | `src/retrieve/wrap.js` |
| Where files live per OS | `src/paths.js` |
| MCP protocol version and tool set | `src/mcp/server.js` |

### Back of the envelope

Computed by `node docs/envelope.js`, which holds every assumption next to its value. The caps
are the ones the code enforces.

| Quantity | Value |
|---|---|
| Tool events per working session | 60 (assumption) |
| Events sent to the model (above 400 chars) | 42 |
| Events per model call | 6 (capped at 8 events or 24 000 chars) |
| Model calls per session, with the summary | 8 |
| Model input per session | about 47 200 tokens |
| Model output per session | about 3 930 tokens |
| Cost per session at 3 and 15 USD per million tokens | 0.20 USD |
| Cost per session at 1 and 5 USD per million tokens | 0.07 USD |
| Embedding cost per session at 0.02 USD per million | 0.00015 USD |
| Raw tool output per session, for comparison | about 60 000 tokens |
| Level 0 index at session start | 250 tokens (budget) |
| Notes kept after 90 days at 3 sessions a day | 16 470 |
| Raw store after 90 days (gzip) | 16 MB |
| Notes after 90 days | 12 MB |
| Vectors after 90 days at 1 536 dimensions | 101 MB |
| Brute force query, worst case all in one project | 25 million multiplications, tens of milliseconds in JS |

The prices are assumptions for the arithmetic only and change; check the provider's page on the
day. With a subscription CLI the user pays nothing per call, but the subscription's limits apply and
every call starts a process (seconds, not milliseconds), which is why compression never runs in the
hook by default. The vector store dominates disk use; a smaller `ENGRAM_EMBED_DIM` shrinks it
linearly where the endpoint supports it.

### Five minute threat model

What are we working on? A local CLI, hook and MCP server that receives hostile tool output, stores
it, sends excerpts to a model and an embedding endpoint, and hands memory back to an agent.

STRIDE on the boundaries.

| Boundary | Threat | Mitigation |
|---|---|---|
| Agent CLI into hook | Denial of service (huge or endless stdin, hanging hook stalls the agent) | 8 MB stdin cap, read timeout, hard deadline that exits 0, errors go to a capped log, never to the agent |
| Agent CLI into hook | Tampering (malformed JSON, odd types) | Each field checked and capped; unknown events ignored; session keys limited to a safe charset |
| Tool output into store | Information disclosure (secrets persisted) | Redaction before storage and before any model call; secret named JSON keys redacted whole; binary removed |
| Tool output into store | Tampering (injected instructions persist, memory poisoning) | Instruction-like flag, notes stored as data, quoted data wrapper on every read, provenance kept |
| Store into provider | Information disclosure (code and output leave the machine) | Only redacted, capped excerpts; provider is the user's choice; `ENGRAM_COMPRESS=off` and the skip list keep data local; documented |
| Model into store | Tampering (extra fields, fabricated notes, oversized text) | Closed schema, one repair round, fail closed to the heuristic note; tags by regex; lengths capped; raw kept for checking |
| Store into agent context | Elevation (a poisoned note steers the agent) | Quoted data block with provenance, closing tag neutralised, ANSI and control characters stripped, markdown images broken, budget, project scoping. Residual risk stated in README and SECURITY.md |
| MCP client into store | Information disclosure (other projects), tampering (mass delete) | Project pinned at server start, cross project reads only with `ENGRAM_MCP_ALL_PROJECTS=1`, forget by id only, at most 20 ids per call |
| Embedding endpoint | Information disclosure, SSRF by config | Base URL only from the user's config, https unless loopback, timeout, response shape checked |
| Import file into store | Tampering (secrets, injection, oversize) | Line cap, schema check, redaction again, flagged as imported, idempotent by origin key |
| Local SQLite file | Information disclosure (other local users), repudiation | File 0600 and dir 0700 where the OS supports it; events keep session, time and tool; notes keep source, model and prompt version |
| Worker spawn | Denial of service (many hooks spawn many workers) | One lease in SQLite, the hook spawns only when the lease is free, the worker exits when idle and after 10 minutes |
| Vendor CLI subprocess | Elevation (recursion: the CLI runs the user's hooks, which call engram again) | `ENGRAM_DISABLE=1` in the child env, `--safe-mode` for the claude CLI, empty temp dir as cwd, no tools |
| Token handling | Information disclosure | Keys only from env, tokens only in the 0600 cache, never printed, errors carry status and code only |

Did we do a good enough job? Good enough for 0.1.0. The worst residual risk is memory poisoning.
engram labels memory as data and keeps it small, but it cannot stop an agent model from obeying
text it reads. The second is that tool output reaches a third party model; engram redacts known
secret shapes and nothing else.

On the combination of private data, untrusted content and an outbound channel. engram adds
untrusted content to an agent that usually has private data and outbound tools already. engram
cannot cut that chain inside the agent; it reduces the amount, labels it, and keeps it per project.
Inside engram, the compression call holds private tool output and untrusted text, and its only
outbound channel is the provider the user chose; the model gets no tools in that call.

### Decision table, tool event in the hook

Conditions. X = engram disabled or the tool is on the skip list. D = duplicate of an event with
the same hash in the last 24 hours. C = worth a model note, meaning the event has at least
`compress_min_chars` (400) characters and a chat provider is configured. M = compress mode
(`off`, `inline`, `background`). V = an embedding provider is configured. H = a worker holds the
lease.

| # | X | D | C | M | V | H | Action |
|---|---|---|---|---|---|---|---|
| 1 | yes | any | any | any | any | any | ignore, write nothing |
| 2 | no | yes | any | any | any | any | no op, increment `seen` of the earlier event |
| 3 | no | no | no | any | no | any | heuristic note, status done |
| 4 | no | no | no | not off | yes | no | heuristic note, done, start the worker for the embedding |
| 5 | no | no | no | off, or any with H yes | yes | any | heuristic note, done, no worker started |
| 6 | no | no | yes | off | any | any | heuristic note, pending until `engram work` |
| 7 | no | no | yes | inline | any | any | heuristic note, compress (and embed) now inside the deadline |
| 8 | no | no | yes | background | any | no | heuristic note, pending, start the worker |
| 9 | no | no | yes | background | any | yes | heuristic note, pending, the running worker picks it up |

The code lives in `src/decide.js` as one function whose cases mirror the rows, and
`test/decide.test.js` has one case per row.

### Decision table, retrieval mode

| Embedding configured | Query embedded | Vectors exist for that model | Keyword query has terms | Mode |
|---|---|---|---|---|
| no | n/a | n/a | yes | keyword, reason "no embedding provider" |
| yes | no (error, timeout) | any | yes | keyword, reason "embedding failed" |
| yes | yes | no | yes | keyword, reason "no vectors yet, run engram work" |
| yes | yes | yes | yes | hybrid (RRF) |
| yes | yes | yes | no | vector only |
| any other with no terms | | | no | empty result with the reason |
