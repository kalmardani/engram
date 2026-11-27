# ADR 0006. Three retrieval levels and a hard token budget

## Status
Accepted, 2026-11-27

## Context
Memory that floods the context costs tokens on every turn and hides the current task. The agent
needs to know what exists, and only sometimes needs the detail.

## Decision
Level 0 is the session start index, titles and ids only, newest and most important first, cut at a
hard budget (default 250 tokens) measured by a conservative estimator. Level 1 is search, which
returns notes. Level 2 returns one full note with its raw output, paged by characters. The
estimator counts word pieces, symbols and non ASCII characters, and the smoke test compares it with
the token count a real model reports.

## Consequences
+ The fixed cost per session is bounded and known.
- The estimator is not the model's tokenizer; it errs on the high side by design.

## Confirmation
`test/layers.test.js` checks the budget at the boundary. The Verified section of DEVELOPER.md
records the comparison with real counts.
