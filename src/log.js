// Append only log in the per user data dir, one JSON object per line, capped
// at 1 MB with one rotated file. It never throws: a logging problem must not
// reach the agent. It never receives secrets (callers pass counts, ids, model
// names and error messages that carry no token values).
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.js';
import { termText } from './sanitize.js';

const CAP = 1024 * 1024;

export function createLog(env = process.env) {
  const file = env.ENGRAM_LOG ? path.resolve(env.ENGRAM_LOG) : path.join(dataDir(env), 'engram.log');
  return {
    file,
    write(level, msg, fields = {}) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        try {
          if (fs.statSync(file).size > CAP) fs.renameSync(file, `${file}.1`);
        } catch {}
        const line = JSON.stringify({ at: new Date().toISOString(), level, msg: termText(String(msg)).slice(0, 500), ...fields });
        fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
      } catch {
        // best effort
      }
    },
  };
}

export const nullLog = { file: null, write() {} };
