# ADR 0002. Provider adapter and auth as two dimensions, vendor CLIs in safe mode

## Status
Accepted, 2026-11-27

## Context
Users connect with an API key, through an OAuth protected gateway, or with their own subscription.
Subscriptions may only be used through the vendor's official CLI. engram runs inside the hooks of
an agent CLI, so a vendor CLI that engram starts could run the user's hooks again and call engram
recursively.

## Decision
`src/model/provider.js` resolves an adapter (`openai`, `anthropic`, `claude-cli`, `codex-cli`,
`fake`, `none`) and an auth kind (`api-key`, `oauth`, `subscription`, `none`). HTTP adapters take
`api-key` or `oauth`; the CLI adapters take only `subscription`. engram never reads, copies or
forwards the credentials those CLIs store. Each CLI call runs in a fresh empty temp dir with no
tools, without session persistence, with `ENGRAM_DISABLE=1` in its environment, and the claude
CLI additionally with `--safe-mode` (hooks, CLAUDE.md, plugins and MCP servers off, sign in
unchanged). If an older CLI rejects `--safe-mode`, the call is retried once without it. The
default provider is `none`, which writes heuristic notes only. The embedding endpoint has its own
small module with the same auth kinds.

## Consequences
+ The rest of the code sees only `complete({system, user})` and `embed(texts)`.
+ No recursion through the user's hooks, and no user instruction files in the compression prompt.
- The CLI adapters are slow per call; batching keeps the number of calls low.

## Confirmation
`test/providers.test.js` checks the combination rules, the CLI arguments, the child environment and
the fallback. `test/workdir.test.js` checks the empty temp dir. `test/oauth.test.js` checks the
grants against a local fake token server.
