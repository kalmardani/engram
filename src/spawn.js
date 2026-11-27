// Starts `engram work` as a detached process that outlives the hook. It runs
// from the OS temp dir (so it holds no project folder open on Windows), with no
// stdio, and with the --experimental-sqlite flag when this process has it.
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/engram.js', import.meta.url));

export function spawnDetachedWorker(env = process.env) {
  const flags = process.execArgv.filter((a) => a === '--experimental-sqlite');
  try {
    const child = spawn(process.execPath, [...flags, BIN, 'work', '--quiet'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      cwd: os.tmpdir(),
      env: { ...env, ENGRAM_WORKER: '1' },
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
