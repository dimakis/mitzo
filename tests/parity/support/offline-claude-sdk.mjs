// The Claude Agent SDK as the server sees it, with one change: every Claude
// Code process it starts is the bundled CLI with an environment that can only
// reach the parity stub model on loopback. The server's own options pass
// through unchanged, including its permission callback, hooks, mode, tools,
// resume and its own process spawner (which it uses to observe process exit).
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import * as actual from '@anthropic-ai/claude-agent-sdk';

export * from '@anthropic-ai/claude-agent-sdk';

const executable = process.env.PARITY_CLAUDE_EXECUTABLE;
const modelUrl = process.env.PARITY_MODEL_URL;
const cliHome = process.env.PARITY_CLI_HOME;
if (!executable || !modelUrl || !cliHome)
  throw new Error(
    'Parity SDK stub needs PARITY_CLAUDE_EXECUTABLE, PARITY_MODEL_URL, PARITY_CLI_HOME',
  );

/** Provider routing the server chose for a real account is replaced, never merged. */
function offlineEnvironment(env = {}) {
  const kept = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_|GOOGLE_|GCLOUD_|VERTEX_)/.test(key))
      continue;
    if (['CLOUD_ML_REGION', 'CLAUDE_CODE_OAUTH_TOKEN'].includes(key)) continue;
    kept[key] = value;
  }
  // HOME and CLAUDE_CONFIG_DIR stay as the server chose them (the parity
  // server's own temporary home): the server reads the CLI's session history
  // from there. PARITY_CLI_HOME is only the fallback when none was given.
  return {
    ...kept,
    HOME: env.HOME ?? cliHome,
    // Claude Code's shell scratch, otherwise under the host's /tmp.
    CLAUDE_CODE_TMPDIR: env.TMPDIR ?? cliHome,
    ANTHROPIC_BASE_URL: modelUrl,
    ANTHROPIC_API_KEY: 'parity-offline',
    CLAUDE_CODE_USE_VERTEX: '0',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

/** The SDK's default spawner, used only when the server supplies none. */
function spawnDefault(request) {
  return spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    signal: request.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Evidence for the harness: which CLI processes this server started, and why they ended. */
function observe(child) {
  if (process.env.PARITY_CLI_PID_FILE && child.pid)
    appendFileSync(process.env.PARITY_CLI_PID_FILE, `${child.pid}\n`);
  const log = process.env.PARITY_CLI_LOG;
  if (!log) return;
  child.stderr?.on('data', (chunk) => appendFileSync(log, `[cli ${child.pid}] ${chunk}`));
  child.once('exit', (code, signal) =>
    appendFileSync(log, `[cli ${child.pid}] exit code=${code} signal=${signal}\n`),
  );
}

export function query(params) {
  const serverSpawn = params.options?.spawnClaudeCodeProcess;
  return actual.query({
    ...params,
    options: {
      ...params.options,
      pathToClaudeCodeExecutable: executable,
      spawnClaudeCodeProcess: (request) => {
        const offline = { ...request, command: executable, env: offlineEnvironment(request.env) };
        const child = serverSpawn ? serverSpawn(offline) : spawnDefault(offline);
        observe(child);
        return child;
      },
    },
  });
}
