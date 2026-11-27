// Where engram keeps its files on each OS, and how a working directory maps to
// a project. Nothing here touches the network or starts a process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { configDir } from './auth/token-cache.js';

export { configDir };

/** Per user data dir for the database and the hook error log. */
export function dataDir(env = process.env, platform = process.platform) {
  if (env.ENGRAM_DATA_DIR) return path.resolve(env.ENGRAM_DATA_DIR);
  const home = os.homedir();
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'engram');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'engram');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'engram');
}

export function dbPath(env = process.env) {
  return env.ENGRAM_DB ? path.resolve(env.ENGRAM_DB) : path.join(dataDir(env), 'engram.sqlite');
}

function real(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The project of a working directory: the nearest ancestor that holds `.git`
 * (a folder, or a file in a worktree), otherwise the directory itself.
 */
export function projectRoot(dir) {
  const start = real(dir);
  let cur = start;
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return start;
}

/** Stable id of a project path. Case folded on Windows, where paths are case insensitive. */
export function projectId(root, platform = process.platform) {
  const key = platform === 'win32' ? root.toLowerCase() : root;
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** Resolve the project for a directory, honouring ENGRAM_PROJECT. */
export function resolveProject(dir, env = process.env) {
  const root = env.ENGRAM_PROJECT ? real(path.resolve(env.ENGRAM_PROJECT)) : projectRoot(dir);
  return { id: projectId(root), path: root, name: path.basename(root) || root };
}
