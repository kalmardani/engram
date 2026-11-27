# ADR 0007. MCP tools are pinned to one project and forget only by id

## Status
Accepted, 2026-11-27

## Context
The agent that calls the MCP tools reads memory that may hold injected instructions, and an
injected instruction could ask it to read other projects or to delete memory.

## Decision
The MCP server pins the project at start (the working directory or `ENGRAM_PROJECT`). Reading other
projects needs `ENGRAM_MCP_ALL_PROJECTS=1` set by the user. The `forget` tool deletes by id only,
at most 20 ids per call, inside the pinned project; bulk deletion by session or date is CLI only.
Every listing tool has a limit and a size cap. Results carry the same quoted data wrapper as the
hook output, plus structured content with an `untrusted` marker.

## Consequences
+ An injected request cannot widen what the agent sees or wipe the store in one call.
- An agent working across several repositories needs the user to opt in.

## Confirmation
`test/mcp.test.js`.
