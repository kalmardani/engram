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
          started_at, last_at, ended_at NULL, source NULL, summarized INTEGER 0/1,
          UNIQUE (project_id, session_key)
events    id INTEGER PK, project_id FK, session_id FK ON DELETE CASCADE,
          kind CHECK IN ('tool','prompt'), tool NULL, at TEXT NOT NULL,
          hash TEXT NOT NULL (sha256 of tool, input and output after redaction),
          raw BLOB NOT NULL (gzip of the redacted event JSON, capped at 256 KiB before gzip),
          raw_chars INTEGER, raw_tokens INTEGER (estimate), seen INTEGER DEFAULT 1,
          status CHECK IN ('pending','done','failed'), attempts INTEGER, redactions INTEGER,
          flagged INTEGER 0/1 (instruction like text in the raw event)
notes     id INTEGER PK, project_id FK, session_id FK ON DELETE CASCADE,
          event_id FK UNIQUE NULL ON DELETE CASCADE,
          kind CHECK IN ('tool','prompt','session'), at TEXT NOT NULL, tool NULL,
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
the decision table test in `test/events.test.js` has one case per row.

### Decision table, retrieval mode

| Embedding configured | Query embedded | Vectors exist for that model | Keyword query has terms | Mode |
|---|---|---|---|---|
| no | n/a | n/a | yes | keyword, reason "no embedding provider" |
| yes | no (error, timeout) | any | yes | keyword, reason "embedding failed" |
| yes | yes | no | yes | keyword, reason "no vectors yet, run engram work" |
| yes | yes | yes | yes | hybrid (RRF) |
| yes | yes | yes | no | vector only |
| any other with no terms | | | no | empty result with the reason |

## Architecture

See `docs/adr/` for the decisions. One process per call (modular monolith, one quantum), one
SQLite file, one engine object (`src/engram.js`) behind four front ends: the hook, the CLI, the
MCP server and the JS API. The model is a step that proposes a note; code checks and stores it.
There is no agent loop and the model never chooses an action.

```
hook stdin -> normalizeEvent -> redact -> cap -> hash -> decide (table) -> store event + heuristic note
                                                           |-> spawn worker (lease free) or inline
worker     -> pending events -> batches per project -> prompt (nonce fences) -> provider
           -> extract JSON -> schema check (one repair) -> finishNote (flags, caps, tokens) -> replace note
           -> session summaries -> embeddings -> retention prune
search     -> ftsQuery (quoted terms) -> FTS5 bm25 in project ┐
           -> embed query -> cosine over project vectors     ┴-> RRF -> recency -> rerank? -> wrap
session start -> recent notes -> priority -> budget -> wrap as engram-index
```

The addendum rules (CLI, MCP, auth dimension, own subscription) follow the sibling design: the
provider layer and the OAuth client are the same modules, with engram's env names, the recursion
guard and `--safe-mode` added to the vendor CLI adapters.

## Module map

| Module | Responsibility |
|---|---|
| `bin/engram.js` | entry point, re-exec with `--experimental-sqlite` where needed, SQLite warning filter, hook deadline |
| `src/cli.js` | argument parsing, commands, exit codes, capped stdin with a timeout |
| `src/engram.js` | the engine: record events, the three levels, forget, work, stats |
| `src/index.js` | the public JS API |
| `src/events.js` | the two event shapes, field checks, binary removal, text rendering |
| `src/redact.js` | secret redaction of strings and JSON values |
| `src/flags.js` | instruction like text check |
| `src/decide.js` | the hook decision table |
| `src/note.js` | the last step before any note is stored |
| `src/compress/heuristic.js` | deterministic tool, prompt and session notes |
| `src/compress/model.js`, `src/prompts/*.md` | batching, prompts with nonce fences, model notes, summaries, rerank |
| `src/compress/schema.js` | closed schema checks of every model answer |
| `src/worker.js` | the queue worker with its lease, summaries, embeddings, retention |
| `src/spawn.js` | the detached worker process |
| `src/store/sqlite.js`, `src/store/store.js` | `node:sqlite`, FTS5 check, schema, every query |
| `src/search/fts.js`, `vector.js`, `hybrid.js`, `tokens.js` | keyword query, vectors, fusion, token estimate |
| `src/embed/provider.js` | embedding endpoint and the test embedder |
| `src/retrieve/wrap.js`, `layers.js` | quoted data wrapper, level 0, 1 and 2 formats |
| `src/transfer.js` | export and import as JSON lines |
| `src/doctor.js` | `engram doctor` |
| `src/settings.js`, `src/paths.js`, `src/log.js` | config file and env, per OS paths and project identity, capped log |
| `src/model/*.js` | chat providers (openai, anthropic, claude-cli, codex-cli, fake), prompt helpers, empty work dir |
| `src/auth/*.js` | OAuth client, token cache, OAuth config, vendor CLI status and sign in, auth status |
| `src/mcp/server.js` | MCP stdio server with five tools |
| `src/http.js`, `src/proc.js`, `src/sanitize.js` | fetch with timeout and retries, child processes, terminal safe text |

The import graph has no cycles. `cli`, `mcp/server` and `index` import `engram`, `engram` imports
the steps, the steps import `store`, `http` and `proc`. Nothing imports `cli`.

What stays in code and what goes to the model.

| Code | Model |
|---|---|
| what is stored, redaction, caps, duplicates, which events go to the model | the wording of a note: title, what was done, files, decisions, tags, importance |
| the schema, the flag, the token budget, the project filter | the session summary text |
| keyword and vector ranking, fusion, recency | an optional reorder of the top 20 candidates |

## How to test

```
node --test
```

94 tests, no network, no secrets. They use in memory and temp file databases, the `fake` chat
adapter, a deterministic test embedder, local fake HTTP servers on 127.0.0.1 for the chat,
embedding and OAuth endpoints, a fake process runner for the vendor CLIs, and real child processes
of `bin/engram.js` for the hook. Storage tests skip on a Node without FTS5, and one test then checks
the clear failure instead. Every test file that touches a database asserts at the end that no
database handle is left open, because Windows cannot delete an open file. The secrets fixture is assembled at run time so that no key shape sits in
the repository.

The CI matrix runs Node 22 and 24 on Ubuntu, macOS and Windows, plus a job on Node 22.5.1 (the
engines floor) that runs the suite and checks that `engram doctor` exits 3 with the FTS5 message.

Manual runs:

```
node examples/smoke.js                                   # heuristic notes, no model
node examples/smoke.js --provider claude-cli --measure   # model notes and real token counts
node examples/agent-loop.js                              # the JS API in a tiny loop
```

## Desk check

Trace table for the level 0 budget (`buildIndex`). The values come from running the code. Three
candidates at 2026-11-27 12:00 UTC: #1 "Read README.md" (importance 1, 1 hour old), #2 "node --test
failed in store.test.js" (importance 2, failure, 30 hours old), #3 "Decided to keep vectors as
float32 BLOBs" (importance 3, 200 hours old). Priorities 2.99, 4.27, 3.88; line costs 13, 23 and 22
estimated tokens (#2 a little more with its "(failed)" mark). The frame costs 84.

| Budget | Order tried | Picked | Index tokens | Note |
|---|---|---|---|---|
| 80 (boundary) | none, the frame alone does not fit | none | 0 | empty string, nothing injected |
| 100 | #2 does not fit, #3 does not fit, #1 fits | #1 | 96 | the greedy fill takes what fits |
| 120 | #2 fits | #2 | 111 | |
| 130 | #2, then #3 does not fit, #1 fits | #2, #1 | 123 | printed newest first |
| 250 | all fit | #1, #2, #3 | 143 | |

Trace table for reciprocal rank fusion (`rrf`, k = 60), keyword list [7, 3, 9] and vector list
[3, 5] (boundary cases are an empty input and one empty list).

| Id | Keyword rank | Vector rank | Score | Final rank |
|---|---|---|---|---|
| 3 | 2 | 1 | 1/62 + 1/61 = 0.032518 | 1 |
| 7 | 1 | none | 1/61 = 0.016393 | 2 |
| 5 | none | 2 | 1/62 = 0.016129 | 3 |
| 9 | 3 | none | 1/63 = 0.015873 | 4 |

Trace table for one tool event through the hook decision table (provider set, background mode).

| Input | X | D | C | H | Row | Result |
|---|---|---|---|---|---|---|
| `mcp__engram__search` call | yes | | | | 1 | nothing stored |
| `git status`, second time within 24 h | no | yes | | | 2 | `seen` becomes 2 |
| `pwd` with output `/x` (boundary, under 400 characters) | no | no | no | | 3 | heuristic note, done |
| git log, 3.6 KB, no worker running | no | no | yes | no | 8 | pending, worker started |
| the next event while the worker runs | no | no | yes | yes | 9 | pending, no second worker |

Reader pass, in my own words. The hook reads one JSON object, turns it into an event, drops images
and base64, replaces anything that looks like a secret, and stores the event compressed with a
plain note that says which tool ran with which argument and how the output began. If the same event
came in during the last day it only counts it. If the event is big enough and a model is set up, it
marks the event pending and starts one background worker. The worker sends the pending events of
one project at a time to the model inside fences, accepts only the fixed note shape, and replaces
the plain note. Search looks up words in the notes of the current project, optionally adds vector
neighbours, merges the two lists by rank, and shows each note inside a block that says it is data.
Session start shows the most useful titles that fit in 250 tokens. The paraphrase matches the
intent. Three divergences were found during this pass and the tests, and fixed: the `.env` pattern
took the next line as the value of an empty assignment; a run of short lines was taken for base64
and dropped; and the worker wrote a session summary before the session's last events had model
notes (summaries now wait for the session's pending events).

## Verified

- 2026-11-28, after the Windows fixes below, macOS: Node 24.22.1, 22.23.5 and 22.16.0 passed 93 of 94
  (one skipped), Node 22.5.1 passed 69 and skipped 25. The parallel hook test (eight hooks on one
  file) passed three runs in a row.
- 2026-11-27, macOS (Darwin 24.6, x64), `node --test`: Node 24.22.1 and 22.23.5 passed 91 of 92
  (the skipped one only runs on a Node without FTS5); Node 22.5.1 passed 68 and skipped 24, the
  storage tests, with the FTS5 failure test passing.
- 2026-11-27, FTS5 in the bundled SQLite: Node 22.5.1 (SQLite 3.46.0) no; 22.23.5 (3.54.1),
  24.16.0 (3.53.0) and 24.22.1 (3.53.4) yes. `engram doctor` on 22.5.1 exits 3 with the message.
- 2026-11-27 23:36 UTC, real smoke test with the `claude-cli` adapter (claude CLI 2.1.329,
  subscription sign in, model reported as `claude-fable-5-2`), Node 24.22.1:

  ```
  node examples/smoke.js --provider claude-cli --measure --keep
  ```

  Six recorded events went through `engram hook` as child processes (exit 0 each, 166 to 184 ms).
  The hook started one detached worker, which wrote four model notes in two calls (3 279 in and 328
  out tokens in 6.9 s for one event, 6 686 in and 863 out tokens in 11.4 s for three events) and a
  model session summary (8.8 s). One event stayed heuristic because it is under 400 characters.
  Queue empty, nothing failed. Token sizes, measured by the claude CLI's reported input tokens minus
  a baseline call: raw tool events 6 404 (estimate 6 562), their notes 1 129 (estimate 1 125), a
  compression of 5.7 times; session start index 216 (estimate 228, budget 250). The session start
  hook took 156 ms.
- The first smoke run of the same day, before two changes, measured raw 6 403, notes 1 770 (3.6
  times) and an index of 251 tokens against an estimate of 218, which broke the 250 budget. The
  estimator then got its 1.2 margin and the prompt asks for fewer files and decisions; the numbers
  above are from the run after those changes.
- 2026-11-27, real hook contract with the claude CLI: a `claude -p` session with
  `--settings` registering `engram hook` for SessionStart, run in the smoke project, answered with
  the note ids of the index it received ("6, 4, 3"). A second session with the Bash tool allowed ran
  `echo hello-engram`; its PostToolUse and SessionEnd hooks stored the tool call (input `command`,
  `description`, output `stdout`, `stderr`, `interrupted`, `isImage`, `noOutputExpected`) and a
  session note.
- 2026-11-27, `engram mcp` answered initialize, tools/list and tools/call over real stdio.
- Hook wall time in the test suite on the same machine: 162 to 166 ms for the recorded events,
  177 ms for a 200 KB event.
- Small retrieval eval in `test/hybrid.test.js` (8 notes, 8 queries, recall at 3): keyword 0.875,
  vector 1.0, hybrid 1.0. The vectors come from the deterministic test embedder, so this checks the
  mechanics of fusion, not the quality of a real embedding model.

## Not verified

- Windows and Linux, and Node 22 on CI. Only macOS ran here; the CI matrix and the Node 22.5.1 job
  have not run because the repository has no remote yet. Windows specifics that only CI can show:
  the detached worker with `windowsHide`, path case folding in project ids, and that the database
  has no POSIX mode there.
- Settled on 2026-11-28: the first Node 22.x release with FTS5 in node:sqlite is 22.16.0 (22.12.0 to 22.15.0 have none). The engines floor and the CI floor job are 22.16. Earlier note: only 22.5.1 (no) and 22.23.5 (yes)
  were checked.
- A real embedding endpoint, the `openai` and `anthropic` chat adapters against hosted APIs, the
  `codex-cli` adapter with a real call, model rerank with a real model, and OAuth against a real
  identity provider. All were tested against local fakes only.
- The p95 hook latency under parallel hooks and under load. Only single sequential hooks were timed.
- Search latency and disk use at the sizes in the envelope (tens of thousands of notes).
- Hook formats of other agent CLIs, and the UserPromptSubmit hook with the real claude CLI.
- How well real agents respect the quoted data framing. The injection tests check what engram
  produces, not how a model reacts to it.
- The `--safe-mode` fallback against a claude CLI that lacks the flag (tested with a fake only).

## Windows fixes after CI run 1 (2026-11-28)

CI run 1 failed on Windows (Node 22 and 24) with EPERM when a test removed its temp folder, and with
`SQLITE_BUSY` (errcode 5). Linux and macOS passed. Causes and fixes.

- `openEngram` opened the database before it resolved the provider settings, so a bad setting (the
  usage test with `ENGRAM_PROVIDER=nope`) threw with the file still open. All configuration is now
  resolved before the database opens. `engram doctor` closes its store in a `finally`.
- A detached worker could still hold the file after it released its lease. The worker now logs
  "worker exited" after it closed the database, and the test waits for that line. Test cleanup
  retries 20 times at 100 ms.
- Concurrency in the product. The busy timeout (now 5 s) is the first statement after open. Every
  statement and every write transaction goes through `retryBusy`, which runs it again with backoff
  (50 ms doubling to 800 ms, 7 tries) on SQLITE_BUSY or SQLITE_LOCKED, including the cases where
  SQLite returns BUSY without waiting. A transaction that meets BUSY is rolled back and run again as
  a whole. WAL is switched on only when the file is not in WAL mode yet, and the schema DDL runs only
  for a new or older file, inside one write transaction, so opening an existing database takes no
  write lock.
- New tests. Eight hook processes in parallel on one file must store eight notes with no error in
  the log, a unit test covers the retry rules, and the open handle check above.

Not verified: these fixes on Windows itself. They target what the CI log reported; the next CI run
is the check.

## Known gaps

- Brute force vector scan; no approximate index.
- The redactor knows shapes, not meaning. A password in prose passes.
- Notes are only replaced, never merged: two notes that contradict each other both stay until one
  is forgotten or expires. A merge step is a candidate for a later version.
- Pending events wait while no chat provider is configured, and their sessions are not summarised
  by a model until one is.
