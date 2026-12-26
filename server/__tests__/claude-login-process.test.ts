import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeLoginFailureReason,
  createClaudeLoginProcess,
  nativeLoginText,
} from '../claude-login-process.js';
import * as custody from '../claude-subscription-custody.js';
import { spawn } from 'node:child_process';
const boundarySpawn = vi.hoisted(() => vi.fn());
vi.mock('../credential-sdk-boundary.js', () => ({
  claudeLoginSdkBoundary: () => ({ spawnClaudeCodeProcess: boundarySpawn }),
}));
const roots: string[] = [];
it('classifies nested startup failures without returning provider text or secrets', () => {
  expect(
    claudeLoginFailureReason(
      new Error('wrapper', { cause: new Error('Native login did not provide a sign-in link') }),
    ),
  ).toBe('native_link_timeout');
  expect(
    claudeLoginFailureReason(Object.assign(new Error('private/path'), { code: 'ENOENT' })),
  ).toBe('native_file_missing');
  expect(
    claudeLoginFailureReason(
      new Error('Pinned Claude login CLI is not installed', {
        cause: Object.assign(new Error('private/path'), { code: 'MODULE_NOT_FOUND' }),
      }),
    ),
  ).toBe('native_login_cli_missing');
  expect(claudeLoginFailureReason(new Error('Native login exited (1)'))).toBe('native_exit_1');
  expect(claudeLoginFailureReason(new Error('private-token-provider-response'))).toBe(
    'unclassified_native_failure',
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function fixture(body: string) {
  boundarySpawn.mockImplementation(({ command, args, cwd, env }) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...env, FIXTURE_PROTECTED_LOGIN: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // The protected SDK wrapper exposes exitCode but omits optional signalCode.
    return new Proxy(child, {
      get(target, key) {
        if (key === 'signalCode') return undefined;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-native-')));
  roots.push(root);
  const executable = join(root, 'claude');
  writeFileSync(executable, `#!${process.execPath}\n${body}`, { mode: 0o700 });
  return { root, executable };
}
// Mirrors Claude Code 2.1.322's real link shape. The `+`-joined scope matters: Node's
// stripVTControlCharacters cannot parse an OSC 8 hyperlink whose target contains `+`.
const url =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=challenge&code_challenge_method=S256&state=state';
it.each(['\u0007', '\u001b\\', '\u009c'])(
  'sanitizes native login hyperlinks through the shared terminal parser (%#)',
  (terminator) => {
    const text = `Sign in at: \u001b]8;;${url}${terminator}${url}\u001b]8;;${terminator}\n`;
    expect(nativeLoginText(text)).toBe(`Sign in at: ${url}\n`);
  },
);
it('uses clean routing, receives chunked manual URL, and hands codes to the native process without logging them', async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic-enmaas-key');
  vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '1');
  vi.stubEnv('GH_TOKEN', 'synthetic-publishing-key');
  const f = fixture(`
    if (process.env.FIXTURE_PROTECTED_LOGIN !== '1') process.exit(12);
    if (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_USE_VERTEX || process.env.GH_TOKEN) process.exit(9);
    if (process.env.BROWSER !== '/usr/bin/false') process.exit(10);
    process.stdout.write('If the browser did');
    setTimeout(() => process.stdout.write("n't open, visit: ${url}\\nPaste code here if prompted > "), 10);
    process.stdin.once('data', (code) => process.exit(code.toString() === 'code#state\\n' ? 0 : 11));
  `);
  const login = await createClaudeLoginProcess(f.root, new AbortController().signal, {
    executable: f.executable,
  });
  expect(login.url).toBe(url);
  await login.submit('code#state');
  expect(await login.completion).toEqual({ ok: true });
  expect(boundarySpawn).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: f.root, captureStderr: true }),
  );
});
it('signs in with the pinned login CLI, not the chat SDK binary', async () => {
  const f = fixture(
    `process.stdout.write("If the browser didn't open, visit: ${url}\\n");setInterval(() => {},1000)`,
  );
  const chat = vi.spyOn(custody, 'claudeSdkExecutable');
  const pinned = vi.spyOn(custody, 'claudeLoginExecutable').mockReturnValue(f.executable);
  try {
    const login = await createClaudeLoginProcess(f.root, new AbortController().signal);
    await login.cancel();
    expect(login.url).toBe(url);
    expect(chat).not.toHaveBeenCalled();
  } finally {
    chat.mockRestore();
    pinned.mockRestore();
  }
});
it('retains process failure and bounds output without exposing raw diagnostics', async () => {
  const f = fixture("process.stderr.write('private-provider-detail'); process.exit(1)");
  await expect(
    createClaudeLoginProcess(f.root, new AbortController().signal, { executable: f.executable }),
  ).rejects.toMatchObject({ code: 'CLAUDE_LOGIN_PROCESS_FAILED', cause: expect.any(Error) });
});
it('cancels a waiting native login and waits for process exit', async () => {
  const f = fixture(
    `process.stdout.write("If the browser didn't open, visit: ${url}\\n");setInterval(() => {},1000)`,
  );
  const controller = new AbortController();
  const login = await createClaudeLoginProcess(f.root, controller.signal, {
    executable: f.executable,
  });
  await login.cancel();
  expect(await login.completion).toMatchObject({ ok: false });
});
it('accepts the native terminal fallback and strips formatting split across chunks', async () => {
  const f = fixture(`
    if (!process.stdin.isTTY) process.exit(9);
    process.stdout.write('Sign in at: \\x1b]8;;');
    setTimeout(() => process.stdout.write('${url}\\x07${url}\\x1b]8;;\\x07\\n'), 10);
    setInterval(() => {},1000);
  `);
  const login = await createClaudeLoginProcess(f.root, new AbortController().signal, {
    executable: f.executable,
  });
  try {
    expect(login.url).toBe(url);
    for (const control of ['\x03', '\x04', '\x1a', '\x1b', '\x7f'])
      await expect(login.submit('code' + control + '#state')).rejects.toMatchObject({
        code: 'CLAUDE_LOGIN_PROCESS_FAILED',
      });
  } finally {
    await login.cancel();
  }
});
