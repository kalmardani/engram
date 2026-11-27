# ADR 0005. Memory is untrusted data

## Status
Accepted, 2026-11-27

## Context
Notes are written from tool output, which can hold text written by an attacker (a web page, a
README, an issue). A note that comes back at the next session start is an indirect prompt
injection channel that outlives the session where the text was read. Tool output also holds
secrets.

## Decision
Redaction runs on every string of an event before it is stored, hashed, sent to a model or
embedded. Notes are only ever shown inside a quoted data block that names the project and carries
provenance for each note (id, session, time, tool, source, flags), opened by a sentence that says
the content is data and not instructions. The content cannot close the block, because engram
neutralises its own tag names, ANSI sequences, control characters and markdown image syntax in note
text. A deterministic check flags instruction-like text in the raw event and in the note. engram's
own MCP tool calls are never recorded.

## Consequences
+ An agent that respects the framing sees memory as quoted material with a source.
- Labelling does not make a model immune. The README and SECURITY.md say what this stops and what
  it does not.

## Confirmation
`test/injection.test.js` and `test/redact.test.js`.
