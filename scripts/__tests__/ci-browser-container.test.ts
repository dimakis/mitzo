import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
const clients: number[] = [];
const script = resolve('scripts/ci-browser-container.sh');
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
afterEach(() => {
  for (const pid of clients.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
});
function fixture(docker: string) {
  const root = mkdtempSync(join(tmpdir(), 'ci-browser-container-'));
  roots.push(root);
  const tools = join(root, 'tools');
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, 'node'));
  writeFileSync(join(tools, 'docker'), `#!/bin/bash\n${docker}`, { mode: 0o755 });
  return {
    root,
    env: {
      ...process.env,
      PATH: `${tools}:/usr/bin:/bin`,
      RUNNER_OS: 'Linux',
      RUNNER_TOOL_CACHE: tools,
      RUNNER_TEMP: root,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_RUN_ID: '123',
      TRACE: join(root, 'trace'),
      GITHUB_TOKEN: 'must-not-be-forwarded',
    },
  };
}

it('retains command arguments, narrow mounts and the real failing container exit', () => {
  const { env } = fixture('printf "%s\\n" "$@" > "$TRACE"\nexit 23\n');
  const result = spawnSync('bash', [script, 'node', 'test.js', 'argument with spaces'], { env });
  expect(result.status).toBe(23);
  const args = readFileSync(env.TRACE, 'utf8').trim().split('\n');
  expect(args.slice(-3)).toEqual(['node', 'test.js', 'argument with spaces']);
  expect(args).toContain(`${env.RUNNER_TOOL_CACHE}:${env.RUNNER_TOOL_CACHE}:ro`);
  expect(args).not.toContain(`${env.RUNNER_TEMP}:${env.RUNNER_TEMP}`);
  expect(args).not.toContain('GITHUB_TOKEN');
  expect(args.join(' ')).not.toContain('must-not-be-forwarded');
  expect(args).toContain('--pull=never');
});

// Fake Docker: `pull` fails until the configured attempt, `run` succeeds.
const flakyPull = (failures: number) =>
  `if [ "$1" = pull ]; then\n` +
  `  echo "pull $2" >> "$TRACE"\n` +
  `  [ "$(grep -c '^pull ' "$TRACE")" -gt ${failures} ] || { echo 'Client.Timeout exceeded' >&2; exit 1; }\n` +
  `else echo "$1" >> "$TRACE"; fi\nexit 0\n`;

it('retries a transient pull of the exact pinned image and logs every attempt', () => {
  const { env } = fixture(flakyPull(2));
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_PULL_BACKOFF_SECONDS: '0' },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  const trace = readFileSync(env.TRACE, 'utf8').trim().split('\n');
  expect(trace.at(-1)).toBe('run');
  const pulls = trace.filter((line) => line.startsWith('pull '));
  expect(pulls).toHaveLength(3);
  expect(new Set(pulls).size).toBe(1);
  expect(pulls[0]).toMatch(/^pull mcr\.microsoft\.com\/playwright:.+@sha256:[0-9a-f]{64}$/);
  for (const attempt of [1, 2, 3])
    expect(result.stderr).toContain(`CI_BROWSER_IMAGE_PULL: attempt ${attempt} of 3`);
  expect(result.stderr.match(/CI_BROWSER_IMAGE_PULL_RETRY/g)).toHaveLength(2);
});

it('fails the job after three failed pulls without starting the browser container', () => {
  const { env } = fixture(flakyPull(3));
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_PULL_BACKOFF_SECONDS: '0' },
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('CI_BROWSER_IMAGE_PULL_FAILED');
  expect(readFileSync(env.TRACE, 'utf8').trim().split('\n')).toEqual(
    Array(3).fill(expect.stringMatching(/^pull /)),
  );
});

it('bounds each pull attempt so a stalled pull is retried and logged, not left to the step timeout', () => {
  // The first pull stalls (as a slow MCR edge did on 14 Dec); later pulls succeed.
  const { env } = fixture(
    `if [ "$1" = pull ]; then\n` +
      `  echo "pull $2" >> "$TRACE"\n` +
      `  if [ "$(grep -c '^pull ' "$TRACE")" -eq 1 ]; then echo $$ > "$TRACE.pid"; exec sleep 60; fi\n` +
      `else echo "$1" >> "$TRACE"; fi\nexit 0\n`,
  );
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_PULL_BACKOFF_SECONDS: '0', CI_BROWSER_PULL_ATTEMPT_SECONDS: '0.3' },
    encoding: 'utf8',
  });
  const stalledPid = Number(readFileSync(`${env.TRACE}.pid`, 'utf8').trim());
  clients.push(stalledPid);
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('CI_BROWSER_IMAGE_PULL_TIMEOUT: attempt 1 exceeded 0.3s');
  expect(result.stderr.match(/CI_BROWSER_IMAGE_PULL_RETRY/g)).toHaveLength(1);
  expect(readFileSync(env.TRACE, 'utf8').trim().split('\n').at(-1)).toBe('run');
  // The stalled client is retired, not left running beside the retry.
  expect(() => process.kill(stalledPid, 0)).toThrowError(
    expect.objectContaining({ code: 'ESRCH' }),
  );
});

it('handles cancellation at once while waiting to retry a pull', async () => {
  const { env } = fixture(
    `[ "$1" = pull ] && { echo 'Client.Timeout exceeded' >&2; exit 1; }\nexit 0\n`,
  );
  const child = spawn('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_PULL_BACKOFF_SECONDS: '30' },
  });
  const finished = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stderr.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('CI_BROWSER_IMAGE_PULL_RETRY')) resolve();
    });
  });
  const cancelledAt = Date.now();
  child.kill('SIGTERM');
  expect(await finished).toBe(143);
  // A foreground backoff would hold the trap for the whole 30 s delay.
  expect(Date.now() - cancelledAt).toBeLessThan(1_000);
});

it('handles cancellation at once during a stalled pull and retires the pull client', async () => {
  const { env } = fixture(
    `if [ "$1" = pull ]; then echo $$ > "$TRACE.pid"; echo pulling; exec sleep 60; fi\nexit 0\n`,
  );
  const child = spawn('bash', [script, '--prepare', 'webkit'], { env });
  const finished = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
  });
  const pullPid = Number(readFileSync(`${env.TRACE}.pid`, 'utf8').trim());
  clients.push(pullPid);
  const cancelledAt = Date.now();
  child.kill('SIGTERM');
  expect(await finished).toBe(143);
  expect(Date.now() - cancelledAt).toBeLessThan(1_000);
  expect(() => process.kill(pullPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
});

it('refuses Node outside the selected tool cache before starting Docker', () => {
  const { env } = fixture('touch "$TRACE"\n');
  const result = spawnSync('bash', [script, 'node', 'test.js'], {
    env: { ...env, RUNNER_TOOL_CACHE: '/different-tool-cache' },
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('CI_BROWSER_NODE_CUSTODY');
});

it('stops its container promptly on cancellation and retains the signal exit', async () => {
  const { env } = fixture(`
case "$1" in
  run) echo $$ > "$TRACE.pid"; echo ready; exec sleep 60 ;;
  stop) echo stopped > "$TRACE" ;;
  rm) echo removed >> "$TRACE" ;;
esac
`);
  const child = spawn('bash', [script, 'node', 'test.js'], { env });
  const finished = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
  });
  child.kill('SIGTERM');
  expect(await finished).toBe(143);
  expect(readFileSync(env.TRACE, 'utf8').trim()).toBe('stopped\nremoved');
});

it('retires the Docker client when cancelled before container creation', async () => {
  const { env } = fixture(`
case "$1" in
  run) echo $$ > "$TRACE.pid"; echo creating; exec sleep 60 ;;
  stop) echo stopped > "$TRACE"; echo 'No such container' >&2; exit 1 ;;
  rm) echo removed >> "$TRACE"; echo 'No such container' >&2; exit 1 ;;
esac
`);
  const child = spawn('bash', [script, 'node', 'test.js'], { env });
  const finished = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => resolve());
  });
  const clientPid = Number(readFileSync(`${env.TRACE}.pid`, 'utf8').trim());
  clients.push(clientPid);
  child.kill('SIGTERM');
  expect(await finished).toBe(143);
  expect(() => process.kill(clientPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  expect(readFileSync(env.TRACE, 'utf8').trim()).toBe('stopped\nremoved');
});
