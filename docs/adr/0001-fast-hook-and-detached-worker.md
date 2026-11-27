# ADR 0001. The hook records, a detached worker compresses

## Status
Accepted, 2026-11-27

## Context
Lifecycle hooks run inside the agent's turn. A model call takes seconds (minutes on a slow local
server), and a subscription CLI starts a process per call. A memory tool must never make the agent
wait or fail.

## Decision
The hook does only local work. It parses and caps the event, redacts secrets, stores the raw event
gzip compressed and a deterministic heuristic note, and exits 0 within a hard deadline whatever
happens. Model notes, session summaries and embeddings are written by `engram work`, which the hook
starts as a detached process when a lease row in SQLite is free. The worker drains the queue in
batches and exits when it is idle. `ENGRAM_COMPRESS=inline` runs the same step inside the hook for
loops that prefer it, and `off` keeps events pending for a manual `engram work`.

## Consequences
+ Search works at once with the heuristic note, and better notes arrive seconds later.
+ A failed or missing provider degrades to keyword search over heuristic notes, never to an error.
- A detached process outlives the hook; the lease and the idle exit keep it to one at a time.
- Notes are briefly heuristic; a session that starts within seconds of the last one may see them.

## Confirmation
The decision table test in `test/events.test.js` has one case per row of the hook decision table. `test/hook.test.js`
checks the deadline, the exit code on garbage input and the lease.
