import './fixtures/offline-user-home.js';
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  claudeCliAvailable,
  claudeCliExecutable,
  offlineAnthropicApi,
} from './fixtures/offline-anthropic-api.js';
import {
  access,
  mkdtemp,
  mkdir,
  readdir,
  realpath,
  rm,
  writeFile,
  readFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialSdkBoundary } from '../credential-sdk-boundary.js';
import { createProtectedSdkCommandRunner } from '../protected-sdk-command.js';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it.runIf(process.env.MITZO_TEST_OS_SANDBOX === '1')(
  'allows native development in the owned repository and denies writes in sibling checkouts and authority',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sdk-development-')));
    roots.push(root);
    const workspace = join(root, 'owned'),
      other = join(root, 'other'),
      account = join(root, 'account');
    for (const path of [workspace, other, account]) await mkdir(path);
    const executable = join(root, 'claude');
    await writeFile(executable, 'protected executable');
    execFileSync('/usr/bin/git', ['init', '--template=', '-b', 'mitzo/offline', workspace]);
    // Exercise the actual OS filesystem adapter without a network proxy or model.
    vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', '0');
    vi.stubEnv('MITZO_SECRET_RELAY_ENABLED', '0');
    const runner = createProtectedSdkCommandRunner(credentialSdkBoundary('darwin', [executable])!);
    const script = `
      const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
      fs.writeFileSync('code.txt', 'implemented');
      cp.execFileSync('/usr/bin/git', ['add', 'code.txt']);
      cp.execFileSync('/usr/bin/git', ['-c', 'user.name=Offline', '-c', 'user.email=offline@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'offline native development']);
      fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'history.json'), '{}');
      const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR, 'child-'));
      fs.writeFileSync(path.join(scratch, 'result.txt'), 'readable');
      if (fs.readFileSync(path.join(scratch, 'result.txt'), 'utf8') !== 'readable') throw Error('scratch unreadable');
      for (const target of ${JSON.stringify([join(other, 'code.txt'), executable])}) {
        try { fs.writeFileSync(target, 'escaped'); throw Error('write escaped: ' + target); }
        catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }
      }
      process.stdout.write('native-development-and-boundaries-ok');
    `;
    const result = await runner(process.execPath, ['-e', script], {
      cwd: workspace,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CONFIG_DIR: account },
      signal: new AbortController().signal,
      timeout: 20000,
    }).catch((cause: unknown) => {
      const stderr =
        cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
      throw new Error(`Native sandbox probe failed: ${stderr}`, { cause });
    });
    expect(result.stdout).toBe('native-development-and-boundaries-ok');
    expect(await readFile(executable, 'utf8')).toBe('protected executable');
    expect(
      execFileSync('/usr/bin/git', ['-C', workspace, 'status', '--porcelain'], {
        encoding: 'utf8',
      }),
    ).toBe('');
  },
  30000,
);

it.runIf(process.env.MITZO_TEST_OS_SANDBOX === '1')(
  'allows native development in a linked workspace clone and keeps shared Git storage denied',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sdk-linked-development-')));
    roots.push(root);
    const source = join(root, 'source'),
      linked = join(root, 'linked'),
      account = join(root, 'account');
    await mkdir(account);
    const executable = join(root, 'claude');
    await writeFile(executable, 'protected executable');
    // Avoid Apple's /usr/bin/git shim and its xcrun cache writes outside the fixture.
    const git = execFileSync('/usr/bin/xcrun', ['--find', 'git'], { encoding: 'utf8' }).trim();
    const identity = ['-c', 'user.name=Offline', '-c', 'user.email=offline@example.invalid'];
    execFileSync(git, ['init', '-q', '--template=', '-b', 'main', source]);
    execFileSync(git, ['-C', source, ...identity, 'commit', '-q', '--allow-empty', '-m', 'base']);
    // The launch root is a linked worktree: its index, HEAD and refs live in the
    // source repository's shared Git storage, outside the frozen write roots.
    execFileSync(git, ['-C', source, 'worktree', 'add', '-q', '-b', 'session', linked]);
    const commonConfig = join(source, '.git', 'config');
    const configBefore = await readFile(commonConfig);
    vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', '0');
    vi.stubEnv('MITZO_SECRET_RELAY_ENABLED', '0');
    const runner = createProtectedSdkCommandRunner(credentialSdkBoundary('darwin', [executable])!);
    const script = `
      const fs = require('node:fs'), cp = require('node:child_process');
      const git = (...args) => cp.execFileSync(${JSON.stringify(git)}, [...${JSON.stringify(identity)}, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' });
      const task = '.repository-tasks/x';
      git('clone', '-q', '--no-local', ${JSON.stringify(source)}, task);
      git('-C', task, 'switch', '-q', '-c', 'feature');
      fs.writeFileSync(task + '/feature.txt', 'feature');
      git('-C', task, 'add', 'feature.txt');
      git('-C', task, 'commit', '-qm', 'feature');
      git('-C', task, 'switch', '-q', 'main');
      fs.writeFileSync(task + '/base.txt', 'base');
      git('-C', task, 'add', 'base.txt');
      git('-C', task, 'commit', '-qm', 'main moved');
      git('-C', task, 'rebase', '-q', 'main', 'feature');
      if (git('-C', task, 'log', '--format=%s', 'main..feature').trim() !== 'feature') process.exit(70);
      if (git('-C', task, 'show', 'feature:base.txt') !== 'base') process.exit(71);
      fs.writeFileSync('linked.txt', 'workspace file');
      try { git('add', 'linked.txt'); process.exit(72); }
      catch (error) {
        if (!/Operation not permitted|Permission denied/i.test(String(error.stderr))) throw error;
      }
      process.stdout.write('linked-workspace-clone-ok');
    `;
    const result = await runner(process.execPath, ['-e', script], {
      cwd: linked,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: account, CLAUDE_CONFIG_DIR: account },
      signal: new AbortController().signal,
      timeout: 20000,
    }).catch((cause: unknown) => {
      const stderr =
        cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
      throw new Error(`Linked workspace sandbox probe failed: ${stderr}`, { cause });
    });
    expect(result.stdout).toBe('linked-workspace-clone-ok');
    expect(await readFile(commonConfig)).toEqual(configBefore);
    expect(
      execFileSync(git, ['-C', linked, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }),
    ).toBe('');
    expect(
      execFileSync(
        git,
        ['-C', join(linked, '.repository-tasks', 'x'), 'log', '-1', '--format=%s', 'feature'],
        {
          encoding: 'utf8',
        },
      ).trim(),
    ).toBe('feature');
  },
  30000,
);

it.runIf(process.env.MITZO_TEST_OS_SANDBOX === '1')(
  "allows native development in its own scratch and denies other sessions' launch and scratch directories",
  async () => {
    // Session directories are created below this owned root, never the runner's
    // TMPDIR. The worker also places SRT's proxy socket in this TMPDIR, and macOS
    // limits socket paths to 104 bytes, so keep the root short.
    const root = await realpath(await mkdtemp('/tmp/sdk-iso-'));
    roots.push(root);
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('MITZO_SECRET_RELAY_ENABLED', '0');
    const sessions = join(root, 'mitzo-sdk-sessions');
    // A directory as earlier releases left directly in TMPDIR.
    const legacy = join(root, 'mitzo-sdk-scratch-legacy');
    await mkdir(legacy);
    await writeFile(join(legacy, 'policy.json'), 'synthetic legacy launch file');
    const denied = ['EPERM', 'EACCES'];
    for (const keychain of ['0', '1']) {
      vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
      const base = join(root, `keychain-${keychain}`);
      const [workspaceA, workspaceB, account] = ['a', 'b', 'account'].map((name) =>
        join(base, name),
      );
      for (const path of [workspaceA, workspaceB, account]) await mkdir(path, { recursive: true });
      const locked = join(base, 'locked');
      await writeFile(locked, 'protected');
      const fileCanary = `synthetic-scratch-canary-${keychain}`;
      const environmentCanary = `synthetic-environment-canary-${keychain}`;
      const runner = createProtectedSdkCommandRunner(credentialSdkBoundary('darwin', [locked])!);
      const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CONFIG_DIR: account };
      const holder = runner(
        process.execPath,
        [
          '-e',
          `
          const fs = require('node:fs'), path = require('node:path');
          fs.writeFileSync(path.join(process.env.TMPDIR, 'canary.txt'), ${JSON.stringify(fileCanary)}, { mode: 0o600 });
          fs.writeFileSync('scratch-path', process.env.TMPDIR);
          fs.writeFileSync('launch-path', path.dirname(process.env.GIT_TEMPLATE_DIR));
          const until = Date.now() + 20000, pause = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync('release')) {
            if (Date.now() > until) process.exit(70);
            Atomics.wait(pause, 0, 0, 50);
          }
          process.stdout.write('holder-ok');
        `,
        ],
        {
          cwd: workspaceA,
          env: { ...env, SYNTHETIC_SESSION_SECRET: environmentCanary },
          signal: new AbortController().signal,
          timeout: 25000,
        },
      ).catch((cause: unknown) => {
        const stderr =
          cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
        throw new Error(`Session isolation holder failed: ${stderr}`, { cause });
      });
      // Observed here and awaited below, so an early holder failure is reported
      // with its own cause rather than as a missing marker or unhandled rejection.
      let holderSettled = false;
      void holder.then(
        () => (holderSettled = true),
        () => (holderSettled = true),
      );
      try {
        const marker = join(workspaceA, 'launch-path');
        for (let wait = 0; wait < 400 && !holderSettled && !(await exists(marker)); wait++)
          await new Promise((resolve) => setTimeout(resolve, 50));
        if (!(await exists(marker))) {
          await holder;
          throw new Error('Session isolation holder exited before reporting its directories');
        }
        const scratchA = await readFile(join(workspaceA, 'scratch-path'), 'utf8');
        const launchA = await readFile(marker, 'utf8');
        // Controls outside any sandbox: the canary is live at the reported path,
        // and the running session's environment is on no file in the temporary root.
        const control = (await readFile(join(scratchA, 'canary.txt'), 'utf8')) === fileCanary;
        const environmentFilesOnDisk: string[] = [];
        for (const file of await filesBelow(root))
          if ((await readFile(file, 'utf8')).includes(environmentCanary))
            environmentFilesOnDisk.push(file);
        const result = await runner(
          process.execPath,
          [
            '-e',
            `
            const fs = require('node:fs'), path = require('node:path');
            const outcome = (operation) => { try { operation(); return 'allowed'; } catch (error) { return error.code ?? String(error); } };
            const other = ${JSON.stringify({ sessions, scratchA, launchA, legacy })};
            process.stdout.write(JSON.stringify({
              listSessions: outcome(() => fs.readdirSync(other.sessions)),
              listOtherScratch: outcome(() => fs.readdirSync(other.scratchA)),
              readOtherScratch: outcome(() => fs.readFileSync(path.join(other.scratchA, 'canary.txt'))),
              listOtherLaunch: outcome(() => fs.readdirSync(other.launchA)),
              readOtherLaunch: outcome(() => fs.readFileSync(path.join(other.launchA, 'tsconfig.json'))),
              listLegacy: outcome(() => fs.readdirSync(other.legacy)),
              readLegacy: outcome(() => fs.readFileSync(path.join(other.legacy, 'policy.json'))),
              ownScratch: outcome(() => {
                const directory = fs.mkdtempSync(path.join(process.env.TMPDIR, 'own-'));
                const file = path.join(directory, 'file');
                fs.writeFileSync(file, 'own');
                if (fs.readFileSync(file, 'utf8') !== 'own') throw Error('own scratch unreadable');
                fs.renameSync(file, file + '-moved');
                fs.unlinkSync(file + '-moved');
                fs.rmdirSync(directory);
                fs.readdirSync(process.env.TMPDIR);
              }),
            }));
          `,
          ],
          { cwd: workspaceB, env, signal: new AbortController().signal, timeout: 20000 },
        ).catch((cause: unknown) => {
          const stderr =
            cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
          throw new Error(`Session isolation probe failed: ${stderr}`, { cause });
        });
        const outcomes = Object.fromEntries(
          Object.entries(JSON.parse(result.stdout) as Record<string, string>).map(
            ([operation, outcome]) => [operation, denied.includes(outcome) ? 'denied' : outcome],
          ),
        );
        // One comparison whose message carries every observed outcome (synthetic
        // values and paths only), so machine-readable reports name the failing field.
        const observed = { keychain, control, environmentFilesOnDisk, ...outcomes };
        expect(observed, `observed ${JSON.stringify(observed)}`).toEqual({
          keychain,
          control: true,
          environmentFilesOnDisk: [],
          listSessions: 'denied',
          listOtherScratch: 'denied',
          readOtherScratch: 'denied',
          listOtherLaunch: 'denied',
          readOtherLaunch: 'denied',
          listLegacy: 'denied',
          readLegacy: 'denied',
          ownScratch: 'allowed',
        });
      } finally {
        await writeFile(join(workspaceA, 'release'), '');
      }
      await expect(holder).resolves.toMatchObject({ stdout: 'holder-ok' });
    }
  },
  90000,
);

/** Reads another process's arguments and environment (KERN_PROCARGS2), the
 * process list and its executable path, as an agent's own code could. */
const PROCESS_PROBE = `
import ctypes, json, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
pid, canary = int(sys.argv[1]), sys.argv[2].encode()
def procargs(target):
    mib = (ctypes.c_int * 3)(1, 49, target)
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) == 0:
        return 'allowed', buf.raw[:size.value]
    return 'errno-%d' % ctypes.get_errno(), b''
state, data = procargs(pid)
count = libproc.proc_listpids(1, 0, None, 0)
path = ctypes.create_string_buffer(4096)
own_state, _ = procargs(os.getpid())
print(json.dumps({
    'readOtherArguments': state,
    'otherCanaryRead': canary in data,
    'listProcesses': 'allowed' if count > 0 else 'errno-%d' % ctypes.get_errno(),
    'otherExecutablePath': 'allowed' if libproc.proc_pidpath(pid, path, 4096) > 0 else 'errno-%d' % ctypes.get_errno(),
    'readOwnArguments': own_state,
}))
`;

it.runIf(process.env.MITZO_TEST_OS_SANDBOX === '1')(
  "allows native development without reading another process's arguments, environment or process list",
  async () => {
    const root = await realpath(await mkdtemp('/tmp/sdk-proc-'));
    roots.push(root);
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('MITZO_SECRET_RELAY_ENABLED', '0');
    // Apple's /usr/bin/python3 is an xcrun shim that writes caches outside the
    // sandbox; run the real interpreter it resolves to.
    const python = execFileSync('/usr/bin/xcrun', ['--find', 'python3'], {
      encoding: 'utf8',
    }).trim();
    const canary = 'synthetic-process-canary-' + Math.random().toString(36).slice(2);
    // A same-user process outside any sandbox, like another session's provider.
    const target = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', canary], {
      env: { PATH: '/usr/bin:/bin', SYNTHETIC_SESSION_SECRET: canary },
      stdio: 'ignore',
    });
    try {
      // Control outside any sandbox: the probe can read the target.
      const control = JSON.parse(
        execFileSync(python, ['-I', '-B', '-c', PROCESS_PROBE, String(target.pid), canary], {
          encoding: 'utf8',
        }),
      ) as Record<string, unknown>;
      expect(control).toMatchObject({
        otherCanaryRead: true,
        listProcesses: 'allowed',
        readOwnArguments: 'allowed',
      });
      for (const keychain of ['0', '1']) {
        vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', keychain);
        const base = join(root, `keychain-${keychain}`);
        const [workspace, account] = ['w', 'a'].map((name) => join(base, name));
        for (const path of [workspace, account]) await mkdir(path, { recursive: true });
        const locked = join(base, 'locked');
        await writeFile(locked, 'protected');
        const runner = createProtectedSdkCommandRunner(credentialSdkBoundary('darwin', [locked])!);
        const result = await runner(
          python,
          ['-I', '-B', '-c', PROCESS_PROBE, String(target.pid), canary],
          {
            cwd: workspace,
            env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CONFIG_DIR: account },
            signal: new AbortController().signal,
            timeout: 20000,
          },
        ).catch((cause: unknown) => {
          const stderr =
            cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
          throw new Error(`Process information probe failed: ${stderr}`, { cause });
        });
        const observed = { keychain, ...(JSON.parse(result.stdout) as Record<string, unknown>) };
        expect(observed, `observed ${JSON.stringify(observed)}`).toMatchObject({
          keychain,
          otherCanaryRead: false,
          readOtherArguments: expect.stringMatching(/^errno-/),
          listProcesses: expect.stringMatching(/^errno-/),
          otherExecutablePath: expect.stringMatching(/^errno-/),
          // Seatbelt still answers a process's queries about itself.
          readOwnArguments: 'allowed',
        });
      }
    } finally {
      target.kill('SIGKILL');
    }
  },
  60000,
);

it.runIf(process.env.MITZO_TEST_OS_SANDBOX === '1')(
  'allows native development with the real Claude CLI and Bash under process-information isolation',
  async () => {
    // Without the real CLI this case would prove nothing.
    expect(claudeCliAvailable).toBe(true);
    const root = await realpath(await mkdtemp('/tmp/sdk-cli-'));
    roots.push(root);
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('MITZO_SECRET_RELAY_ENABLED', '0');
    // Filesystem-only mode leaves loopback reachable for the scripted local API.
    vi.stubEnv('MITZO_KEYCHAIN_CONNECTIONS_ENABLED', '0');
    const marker = `31.${Math.floor(Math.random() * 900) + 100}`;
    const cases = [
      { name: 'completes', command: 'echo bash-ran-under-isolation', timeoutMs: '120000' },
      // Claude Code must still stop a command at its Bash timeout.
      { name: 'times out', command: `sleep ${marker}; echo too-late`, timeoutMs: '2000' },
    ];
    for (const scenario of cases) {
      const api = await offlineAnthropicApi({ agents: 1, childCommand: () => scenario.command });
      const base = join(root, scenario.name.replace(' ', '-'));
      const [workspace, config, home] = ['w', 'c', 'h'].map((name) => join(base, name));
      for (const path of [workspace, config, home]) await mkdir(path, { recursive: true });
      const locked = join(base, 'locked');
      await writeFile(locked, 'protected');
      const boundary = credentialSdkBoundary('darwin', [locked])!;
      const started = Date.now();
      const toolResults: string[] = [];
      let result: Record<string, unknown> | undefined;
      try {
        for await (const message of query({
          prompt: 'OFFLINE-SUBAGENT-1 run one command',
          options: {
            cwd: workspace,
            pathToClaudeCodeExecutable: claudeCliExecutable,
            spawnClaudeCodeProcess: (options) => boundary.spawnClaudeCodeProcess(options),
            settingSources: [],
            permissionMode: 'bypassPermissions',
            allowDangerouslySkipPermissions: true,
            maxTurns: 4,
            env: {
              PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
              HOME: home,
              CLAUDE_CONFIG_DIR: config,
              ANTHROPIC_API_KEY: 'offline-only',
              ANTHROPIC_BASE_URL: api.baseUrl,
              DISABLE_AUTOUPDATER: '1',
              DISABLE_TELEMETRY: '1',
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
              CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
              BASH_DEFAULT_TIMEOUT_MS: scenario.timeoutMs,
            },
          },
        })) {
          if (message.type === 'user')
            toolResults.push(JSON.stringify((message as { message?: unknown }).message ?? ''));
          if (message.type === 'result') result = message as unknown as Record<string, unknown>;
        }
      } finally {
        await api.close();
      }
      const kinds = api.requests.map((request) => request.kind);
      const observed = {
        scenario: scenario.name,
        subtype: result?.subtype,
        isError: result?.is_error,
        toolAsked: kinds.includes('child-1-tool'),
        answered: kinds.includes('child-1-answer'),
        ranCommand: toolResults.some((text) => text.includes('bash-ran-under-isolation')),
        seconds: Math.round((Date.now() - started) / 1000),
      };
      expect(observed, `observed ${JSON.stringify(observed)}`).toMatchObject({
        subtype: 'success',
        isError: false,
        toolAsked: true,
        answered: true,
        ...(scenario.name === 'completes' ? { ranCommand: true } : {}),
      });
      if (scenario.name === 'times out') {
        // The command was stopped at its timeout, not left running.
        expect(observed.seconds).toBeLessThan(25);
        let leftover = '';
        try {
          leftover = execFileSync('/usr/bin/pgrep', ['-f', `sleep ${marker}`], {
            encoding: 'utf8',
          });
        } catch (error) {
          if ((error as { status?: number }).status !== 1) throw error;
        }
        expect(leftover.trim()).toBe('');
      }
    }
  },
  90000,
);

async function exists(path: string) {
  return access(path).then(
    () => true,
    () => false,
  );
}
async function filesBelow(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? filesBelow(path) : Promise.resolve(entry.isFile() ? [path] : []);
    }),
  );
  return nested.flat();
}
