# Contributing

Thank you for helping. Small, focused pull requests are easiest to review.

- Node.js 22.16 or newer (the first 22.x release whose bundled SQLite has FTS5). No runtime or dev
  dependencies, only the standard library.
- Run `node --test` before you open a pull request. Tests must not use the network.
- Code must run unchanged on Windows, macOS and Linux. Use `path.join`, spawn with argument arrays
  and `shell: false`, and `os.tmpdir()` for temp files.
- A new secret shape belongs in `src/redact.js` with a test, and its fixture assembled at run time.
- A prompt change is a new versioned file in `src/prompts/`.
- Decisions that are hard to reverse get an ADR in `docs/adr/`.
- Docs, comments and messages use plain sentences, no dash characters as punctuation, no emoji.
