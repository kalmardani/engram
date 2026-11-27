// Subscription adapter through the official `claude` CLI. The CLI runs with no
// tools, no MCP servers, no saved session and in safe mode (no hooks, no
// instruction files, no plugins), in an empty temp directory, with
// ENGRAM_DISABLE=1 in its environment so that the user's own hooks can never
// call engram again from inside this call. The prompt goes in on stdin.
// engram never touches the CLI's stored credentials.
import { defaultRunner } from '../proc.js';
import { makeWorkDir, removeWorkDir } from './workdir.js';
import { claudeBin, cliEnv, INSTALL_HINT } from '../auth/subscription.js';

const TRANSIENT = /overloaded|rate.?limit|\b429\b|\b5\d\d\b|timed? ?out|ECONNRESET|network/i;
const UNKNOWN_SAFE_MODE = /unknown option.*safe-mode|safe-mode.*(unknown|not recognized|unexpected)/i;

export function claudeArgs({ system, model, safeMode = true, maxBudgetUsd }) {
  const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
  if (safeMode) args.push('--safe-mode');
  args.push('--system-prompt', system);
  if (model) args.push('--model', model);
  if (maxBudgetUsd) args.push('--max-budget-usd', String(maxBudgetUsd));
  return args;
}

export function createClaudeCliAdapter({ model, timeoutMs, runner = defaultRunner, env = process.env, sleep }) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let safeMode = env.ENGRAM_CLAUDE_SAFE_MODE !== '0';
  return {
    name: 'claude-cli',
    model: model ?? 'cli default',
    async complete({ system, user }) {
      const childEnv = cliEnv(env);
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        const args = claudeArgs({ system, model, safeMode, maxBudgetUsd: env.ENGRAM_MAX_BUDGET_USD });
        const cwd = makeWorkDir();
        let r;
        try {
          r = await runner.run(claudeBin(env), args, { cwd, input: user, timeoutMs, env: childEnv });
        } catch (err) {
          if (err.code === 'ENOENT' || err.code === 'EINVAL') throw new Error(`claude CLI could not be started. ${INSTALL_HINT.claude}`);
          throw err;
        } finally {
          removeWorkDir(cwd);
        }
        let data = null;
        try {
          data = JSON.parse(r.stdout);
        } catch {}
        if (r.code === 0 && data && data.is_error !== true && typeof data.result === 'string') {
          const models = data.modelUsage && typeof data.modelUsage === 'object' ? Object.keys(data.modelUsage) : [];
          return {
            text: data.result,
            model: models[0] ?? model ?? 'cli default',
            usage: {
              inputTokens: sumTokens(data.usage),
              outputTokens: data.usage?.output_tokens ?? null,
              costUsd: typeof data.total_cost_usd === 'number' ? data.total_cost_usd : null,
            },
            truncated: false,
          };
        }
        const detail = r.timedOut ? 'timed out' : `${data?.result ?? ''} ${r.stderr}`.trim().slice(0, 300) || `exit code ${r.code}`;
        lastErr = new Error(`claude CLI call failed: ${detail}`);
        if (safeMode && UNKNOWN_SAFE_MODE.test(detail)) {
          // An older CLI without --safe-mode. ENGRAM_DISABLE still stops recursion.
          safeMode = false;
          continue;
        }
        if (/not logged in|login|authenticat/i.test(detail)) {
          throw new Error('claude CLI is not signed in. Run "engram auth login claude"');
        }
        if (!TRANSIENT.test(detail) || attempt === 2) break;
        await wait(1000 * 2 ** attempt);
      }
      throw lastErr;
    },
  };
}

function sumTokens(u) {
  if (!u || typeof u !== 'object') return null;
  const parts = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].filter((n) => typeof n === 'number');
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}
