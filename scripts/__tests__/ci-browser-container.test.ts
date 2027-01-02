import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
      // The pull watch notices an exited pull on its next poll.
      CI_BROWSER_PULL_POLL_SECONDS: '0.05',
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

/**
 * Pull watch timing for tests: progress is polled every 0.1 s, a stall is
 * 0.3 s without progress. Production defaults are 1 s, 120 s and a 780 s
 * overall deadline.
 *
 * These tests measure real elapsed time across stall windows with real
 * subprocesses, so their cost is the behavior: about 0.3-1.9 s each locally.
 * 10 s (a 4 s duration budget) leaves room on a loaded runner.
 */
const PULL_WATCH_TIMEOUT_MS = 10_000;
const watch = (root: string, deadline = '10', stall = '0.3') => ({
  CI_BROWSER_PULL_BACKOFF_SECONDS: '0',
  CI_BROWSER_PULL_POLL_SECONDS: '0.1',
  CI_BROWSER_PULL_STALL_SECONDS: stall,
  CI_BROWSER_PULL_DEADLINE_SECONDS: deadline,
  CI_BROWSER_NET_DEV: join(root, 'net-dev'),
});
// A pull that receives bytes but prints nothing, as a large layer does without a TTY.
// Each count replaces the file in one step: the real /proc/net/dev is never empty,
// but a file truncated and then rewritten can be, which reads as a stalled pull.
const silentDownload = (ticks: number) =>
  `i=0; while [ $i -lt ${ticks} ]; do i=$((i + 1)); sleep 0.15; ` +
  `printf 'Inter-|\\n face |\\n  eth0: %d 0 0\\n    lo: 7 0 0\\n' $((i * 4194304)) > "$CI_BROWSER_NET_DEV.next"; ` +
  `mv -f "$CI_BROWSER_NET_DEV.next" "$CI_BROWSER_NET_DEV"; done`;

it(
  'never kills a slow pull that keeps receiving bytes, even with no output',
  () => {
    // Longer than two stall windows, but progressing throughout. The window is
    // four counts wide, so one late count on a loaded runner is not a stall.
    const { root, env } = fixture(
      `if [ "$1" = pull ]; then echo "pull" >> "$TRACE"; ${silentDownload(9)}; exit 0; fi\n` +
        `echo "$1" >> "$TRACE"\n`,
    );
    const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
      env: { ...env, ...watch(root, '10', '0.6') },
      encoding: 'utf8',
    });
    expect(result.stderr).not.toMatch(/CI_BROWSER_IMAGE_PULL_(STALLED|RETRY|TIMEOUT)/);
    expect(result.status).toBe(0);
    expect(readFileSync(env.TRACE, 'utf8').trim().split('\n')).toEqual(['pull', 'run']);
  },
  PULL_WATCH_TIMEOUT_MS,
);

it(
  'never kills a slow pull that keeps reporting layers',
  () => {
    const { root, env } = fixture(
      `if [ "$1" = pull ]; then echo "pull" >> "$TRACE"; ` +
        `for i in 1 2 3 4 5; do sleep 0.15; echo "layer$i: Pull complete"; done; exit 0; fi\n` +
        `echo "$1" >> "$TRACE"\n`,
    );
    const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
      env: { ...env, ...watch(root) },
      encoding: 'utf8',
    });
    expect(result.stderr).not.toMatch(/CI_BROWSER_IMAGE_PULL_(STALLED|RETRY|TIMEOUT)/);
    expect(result.status).toBe(0);
    // The pull's own progress is still shown in the step log.
    expect(result.stdout).toContain('layer5: Pull complete');
  },
  PULL_WATCH_TIMEOUT_MS,
);

it(
  'retries a pull that makes no progress for the stall window and retires its client',
  () => {
    // The first pull stalls: no output and no bytes. The retry succeeds.
    const { root, env } = fixture(
      `if [ "$1" = pull ]; then\n` +
        `  echo "pull $2" >> "$TRACE"\n` +
        `  if [ "$(grep -c '^pull ' "$TRACE")" -eq 1 ]; then echo $$ > "$TRACE.pid"; exec sleep 60; fi\n` +
        `else echo "$1" >> "$TRACE"; fi\nexit 0\n`,
    );
    const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
      env: { ...env, ...watch(root) },
      encoding: 'utf8',
    });
    const stalledPid = Number(readFileSync(`${env.TRACE}.pid`, 'utf8').trim());
    clients.push(stalledPid);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'CI_BROWSER_IMAGE_PULL_STALLED: attempt 1 made no progress for 0.3s (received 0 MiB in',
    );
    expect(result.stderr.match(/CI_BROWSER_IMAGE_PULL_RETRY/g)).toHaveLength(1);
    expect(readFileSync(env.TRACE, 'utf8').trim().split('\n').at(-1)).toBe('run');
    // The stalled client is retired, not left running beside the retry.
    expect(() => process.kill(stalledPid, 0)).toThrowError(
      expect.objectContaining({ code: 'ESRCH' }),
    );
  },
  PULL_WATCH_TIMEOUT_MS,
);

it(
  'fails with the named code when the overall deadline runs out, without starting the browser',
  () => {
    // Progressing forever: only the deadline can stop it.
    const { root, env } = fixture(
      `if [ "$1" = pull ]; then echo $$ > "$TRACE.pid"; ${silentDownload(600)}; exit 0; fi\n` +
        `echo "$1" >> "$TRACE"\n`,
    );
    const startedAt = Date.now();
    const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
      env: { ...env, ...watch(root, '0.6') },
      encoding: 'utf8',
    });
    clients.push(Number(readFileSync(`${env.TRACE}.pid`, 'utf8').trim()));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CI_BROWSER_IMAGE_PULL_TIMEOUT: pull deadline of 0.6s reached');
    // Evidence for tuning stall detection on hosted runners: what arrived meanwhile.
    // (The count itself is timing-dependent here; byte counting is proven above.)
    expect(result.stderr).toMatch(/TIMEOUT: .* received \d+ MiB in \d+(\.\d+)?s of attempt 1/);
    expect(result.stderr).toContain('CI_BROWSER_IMAGE_PULL_FAILED');
    expect(result.stderr).not.toContain('CI_BROWSER_IMAGE_PULL_RETRY');
    // Ends near the 0.6 s deadline, not after the pull's 90 s of progress.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(() => readFileSync(env.TRACE, 'utf8')).toThrow();
  },
  PULL_WATCH_TIMEOUT_MS,
);

it(
  'honours a pull that finished during the last poll before the deadline',
  () => {
    // The poll is longer than the deadline, so the first check finds both the
    // deadline reached and the pull already done: the pull's real result wins.
    const { root, env } = fixture(
      `if [ "$1" = pull ]; then echo "pull" >> "$TRACE"; sleep 0.1; exit 0; fi\n` +
        `echo "$1" >> "$TRACE"\n`,
    );
    const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
      env: { ...env, ...watch(root, '0.3'), CI_BROWSER_PULL_POLL_SECONDS: '0.5' },
      encoding: 'utf8',
    });
    expect(result.stderr).not.toMatch(/CI_BROWSER_IMAGE_PULL_(TIMEOUT|FAILED|STALLED)/);
    expect(result.status).toBe(0);
    expect(readFileSync(env.TRACE, 'utf8').trim().split('\n')).toEqual(['pull', 'run']);
  },
  PULL_WATCH_TIMEOUT_MS,
);

// Fake Docker for the image cache: `load` reports $LOADED_ID, `image inspect`
// reports the pulled image's ID, `save -o <path>` writes the archive.
const cachingDocker =
  `echo "$*" >> "$TRACE"\n` +
  `case "$1" in\n` +
  `  load) echo "Loaded image ID: $LOADED_ID" ;;\n` +
  `  image) echo sha256:pulled ;;\n` +
  `  save) echo archive > "$3" ;;\n` +
  `esac\nexit 0\n`;
function cached(root: string, recordedId: string | null) {
  const cache = join(root, 'ci-browser-image');
  mkdirSync(cache);
  if (recordedId) {
    writeFileSync(join(cache, 'image.tar'), 'archive');
    writeFileSync(join(cache, 'image.id'), `${recordedId}\n`);
  }
  return cache;
}
const trace = (env: { TRACE: string }) => readFileSync(env.TRACE, 'utf8').trim().split('\n');
const lastRun = (env: { TRACE: string }) =>
  trace(env)
    .filter((line) => line.startsWith('run '))
    .at(-1);

it('runs the cached image when its loaded ID matches the one recorded from the pinned pull', () => {
  const { root, env } = fixture(cachingDocker);
  const cache = cached(root, 'sha256:recorded');
  const prepare = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_IMAGE_CACHE: cache, LOADED_ID: 'sha256:recorded' },
    encoding: 'utf8',
  });
  expect(prepare.status).toBe(0);
  expect(prepare.stderr).toContain('CI_BROWSER_IMAGE_CACHE_HIT: loaded sha256:recorded');
  expect(trace(env).some((line) => line.startsWith('pull '))).toBe(false);
  expect(lastRun(env)).toMatch(/^run .* sha256:recorded node -e/);
  // Later container runs in the job use the verified image ID too.
  const later = spawnSync('bash', [script, 'node', 'test.js'], { env, encoding: 'utf8' });
  expect(later.status).toBe(0);
  expect(lastRun(env)).toMatch(/^run .* sha256:recorded node test\.js$/);
});

it('discards a cached archive whose loaded ID does not match, then pulls the pin', () => {
  const { root, env } = fixture(cachingDocker);
  const cache = cached(root, 'sha256:recorded');
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...env, CI_BROWSER_IMAGE_CACHE: cache, LOADED_ID: 'sha256:other' },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toContain(
    'CI_BROWSER_IMAGE_CACHE_MISMATCH: the archive for mcr.microsoft.com/playwright',
  );
  expect(result.stderr).toContain("loaded 'sha256:other'");
  const calls = trace(env);
  expect(calls).toContain('rmi --force sha256:other');
  expect(
    calls.some((line) =>
      /^pull mcr\.microsoft\.com\/playwright:.+@sha256:[0-9a-f]{64}$/.test(line),
    ),
  ).toBe(true);
  expect(lastRun(env)).toMatch(
    /^run .* mcr\.microsoft\.com\/playwright:.+@sha256:[0-9a-f]{64} node -e/,
  );
  // The rejected archive is gone, so nothing passes it on.
  expect(() => readFileSync(join(cache, 'image.tar'))).toThrow();
});

it('pulls on a cache miss and, on main, saves the pulled image by its ID', () => {
  const { root, env } = fixture(cachingDocker);
  const cache = cached(root, null);
  const output = join(root, 'github-output');
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: {
      ...env,
      CI_BROWSER_IMAGE_CACHE: cache,
      CI_BROWSER_IMAGE_SAVE: '1',
      GITHUB_OUTPUT: output,
    },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('CI_BROWSER_IMAGE_CACHE_MISS');
  expect(result.stderr).toContain('CI_BROWSER_IMAGE_CACHE_SAVED: sha256:pulled');
  // The cache save step runs only when an archive was written.
  expect(readFileSync(output, 'utf8')).toBe('saved=true\n');
  expect(trace(env)).toContain(`save -o ${join(cache, 'image.tar')} sha256:pulled`);
  expect(readFileSync(join(cache, 'image.id'), 'utf8').trim()).toBe('sha256:pulled');
  // A pull request run (no save flag) pulls without writing an archive.
  const { root: other, env: prEnv } = fixture(cachingDocker);
  const prCache = cached(other, null);
  spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: { ...prEnv, CI_BROWSER_IMAGE_CACHE: prCache },
  });
  expect(trace(prEnv).some((line) => line.startsWith('save '))).toBe(false);
});

it('reports no archive and leaves no cache directory when saving on main fails', () => {
  // An empty directory would be cached under the immutable key and disable the cache.
  const { root, env } = fixture(
    cachingDocker.replace('save) echo archive > "$3" ;;', 'save) exit 1 ;;'),
  );
  const cache = join(root, 'ci-browser-image');
  const output = join(root, 'github-output');
  writeFileSync(output, '');
  const result = spawnSync('bash', [script, '--prepare', 'webkit'], {
    env: {
      ...env,
      CI_BROWSER_IMAGE_CACHE: cache,
      CI_BROWSER_IMAGE_SAVE: '1',
      GITHUB_OUTPUT: output,
    },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('CI_BROWSER_IMAGE_CACHE_SAVE_FAILED');
  expect(readFileSync(output, 'utf8')).toBe('');
  expect(existsSync(cache)).toBe(false);
});

it('keys the image cache on the pinned digest and architecture', () => {
  const { env } = fixture('exit 1\n');
  const result = spawnSync('bash', [script, '--image-cache-key'], { env, encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toMatch(/^key=ci-browser-image-[0-9a-f]{64}-[a-z0-9_]+-v1$/);
  expect(readFileSync(script, 'utf8')).toContain(result.stdout.trim().slice(21, 85));
});

it('ends the default pull budget before the browser step timeout', () => {
  const source = readFileSync(script, 'utf8');
  const deadline = Number(/CI_BROWSER_PULL_DEADLINE_SECONDS:-(\d+)/.exec(source)?.[1]);
  const stall = Number(/CI_BROWSER_PULL_STALL_SECONDS:-(\d+)/.exec(source)?.[1]);
  const steps = [
    ...readFileSync(resolve('.github/workflows/ci.yml'), 'utf8').matchAll(
      /uses: \.\/\.github\/actions\/ci-playwright\n\s+timeout-minutes: (\d+)/g,
    ),
  ].map((match) => Number(match[1]) * 60);
  expect(steps.length).toBeGreaterThan(0);
  // A minute is left for the image check and cleanup, so the named failure is logged.
  for (const step of steps) expect(deadline).toBeLessThanOrEqual(step - 60);
  // A healthy pull takes about 20-40 s; a stall must be far longer than that.
  expect(stall).toBeGreaterThanOrEqual(120);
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
