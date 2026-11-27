# ADR 0003. One SQLite file per user, project scope in every query, FTS5 required

## Status
Accepted, 2026-11-27

## Context
The rules allow only the standard library. `node:sqlite` exists from Node 22.5 (behind
`--experimental-sqlite` until 22.13). Its bundled SQLite in Node 22.5.1 has no FTS5 module; newer
releases have it (checked locally on 22.23.5, 24.16.0 and 24.22.1).

## Decision
All memory lives in one SQLite file in the per user data dir, WAL mode, mode 0600. Projects are
rows, keyed by the real path of the git root (or the directory when there is no git). Every query
that returns notes filters by project inside the same statement. Keyword search uses an FTS5 table
kept in sync by triggers. engram checks at open time that FTS5 works by creating a temporary FTS5
table, and fails with a message that names the Node version and the fix. Vectors are float32 BLOBs,
L2 normalised at write time, scanned brute force per project with the embedding model id next to
each vector. The entry point re-executes itself with `--experimental-sqlite` on Node versions that
need the flag.

Hooks, the worker and the CLI are separate processes on the same file. The busy timeout is the
first statement after open, and every statement and write transaction is retried with backoff on
SQLITE_BUSY or SQLITE_LOCKED (`retryBusy` in `src/store/store.js`).

## Consequences
+ One file to back up, export or delete. No server, no extension, no build step.
+ Deleting a note removes its FTS row and vector through triggers and foreign keys.
- Node releases before 22.16.0 can start engram but cannot store memory; `engram doctor` says so. The engines floor is 22.16 (measured 2026-11-28).
- Brute force vector search is linear in the project's notes; fine for tens of thousands.

## Confirmation
`test/store.test.js` covers isolation between two projects, cascades, retention and the file mode.
`test/store.test.js` checks the FTS5 message with a stand in module, and `test/hook.test.js`, on a Node without FTS5,
checks it with the real runtime (the Node 22.5.1 CI job).
