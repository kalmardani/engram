# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's "Report a vulnerability" form on the
repository's Security tab, not in a public issue. Include the version, what you ran and an event or
note that shows the problem, with secrets removed. You will get an answer within a week.

## Supported versions

Only the latest 0.x release gets fixes.

## Threat model summary

engram receives tool output that may be hostile, stores it on disk, sends redacted excerpts to the
model and embedding providers you choose, and hands memory back to an agent.

| Risk | What engram does |
|---|---|
| Secrets in tool output | Redacted before anything is stored, hashed, sent to a model or embedded. Values under secret named keys are replaced whole |
| Memory poisoning (instructions in tool output reach a later session) | Notes are shown only as quoted data with provenance; the content cannot close the block; instruction like text is flagged; engram executes nothing from a note |
| A model that obeys injected text while writing notes | No tools in that call, nonce fenced input, closed schema with short fields, unknown fields rejected, heuristic note kept on failure |
| Reading another project's memory | The project filter is part of every query; MCP clients need `ENGRAM_MCP_ALL_PROJECTS=1` to search across projects |
| Mass deletion through an agent | MCP `forget` deletes by id only, at most 20 per call; bulk deletion is CLI only and needs `--yes` |
| A hook that stalls or breaks the agent | 8 MB stdin cap, read timeout, hard deadline, exit code 0 on every error |
| Recursion through vendor CLI hooks | `ENGRAM_DISABLE=1` in the child environment, `--safe-mode` for the claude CLI, empty temp folder |
| Other local users | Database file 0600 in a 0700 folder where the OS supports it |
| Keys and tokens | Keys only from env vars, OAuth tokens only in a 0600 cache, never printed or logged |
| Hostile import files | Closed line schema, redaction again, size caps, flagged as imported |

## Known limits

Labelling memory as data does not make a model immune to it. A determined attacker can phrase
instructions that the flag does not catch, and a model may follow text it reads. Keep engram's
memory in the same trust class as any other tool output.

Redaction recognises known secret shapes and secret named assignments, not secrets that look like
ordinary text.

With a chat provider or an embedding endpoint configured, redacted tool output leaves the machine.
Choose providers whose data handling fits your code, or keep the default provider `none`.

engram uses a vendor subscription only by starting that vendor's official CLI. It never reads the
credentials those CLIs store.
