#!/usr/bin/env node
// Entry point. Node 22.5 to 22.12 ship node:sqlite behind --experimental-sqlite;
// there engram starts itself once more with the flag. The SQLite experimental
// warning is the only warning filtered out. "engram hook" gets a hard deadline
// after which it exits 0, so a stuck hook never blocks the agent.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let hasSqlite = true;
try {
  await import('node:sqlite');
} catch {
  hasSqlite = false;
}
if (!hasSqlite && !process.execArgv.includes('--experimental-sqlite') && process.env.ENGRAM_REEXEC !== '1') {
  const r = spawnSync(process.execPath, ['--experimental-sqlite', ...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, ENGRAM_REEXEC: '1' },
    windowsHide: true,
  });
  process.exit(r.status ?? (process.argv[2] === 'hook' ? 0 : 1));
}

process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

const { main } = await import('../src/cli.js');
const isHook = process.argv[2] === 'hook';
const code = await main(process.argv.slice(2), {
  deadline: isHook
    ? (ms) => {
        const t = setTimeout(() => process.exit(0), ms);
        t.unref();
      }
    : null,
});
process.exitCode = code;
