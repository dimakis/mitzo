import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeLoginFailureReason,
  claudeLoginUrlDiagnostic,
  createClaudeLoginProcess,
  nativeLoginLink,
  nativeLoginText,
} from '../claude-login-process.js';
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
it('joins a hard-wrapped native link and describes a cut link only by parameter names', () => {
  const lines = url.match(/.{1,80}/g)!;
  const following = lines.slice(1).join('\r\n') + '\r\nPaste code here if prompted > ';
  expect(nativeLoginLink(lines[0], '', following)).toEqual({ url, closed: true });
  let failure: unknown;
  try {
    nativeLoginLink(lines[0], '', 'Paste code here if prompted > ');
  } catch (cause) {
    failure = cause;
  }
  const inner = (failure as Error & { cause: Record<string, unknown> }).cause;
  expect(inner).toMatchObject({
    check: 'redirect_uri',
    length: 80,
    ellipsis: false,
    // The 80-character cut lands inside response_type; a partial or unknown
    // name may be an opaque value and is never reported.
    queryKeys: ['code', 'client_id', '<other>'],
    linkShape: lines[0].replace(/[A-Za-z0-9]/g, 'a'),
    followingShape: ['aaaaa_aaaa_aaaa_aa_aaaaaaaa_>_'],
    continuationLines: 0,
    closed: true,
  });
  expect(JSON.stringify(inner)).not.toMatch(/synthetic-client|platform|Paste/);
});
it('joins a link wrapped inside box borders', () => {
  const [first, ...rest] = url.match(/.{1,79}/g)!;
  const boxed = rest.map((line) => `│ ${line.padEnd(79)} │`).join('\r\n');
  expect(nativeLoginLink(first, '', `${boxed}\r\n│${' '.repeat(81)}│\r\n`)).toEqual({
    url,
    closed: true,
  });
});
// Box framing is a hypothesis for the 2.1.354 renderer, not recorded output.
it('reads a fully box-framed, wrapped native link end to end', async () => {
  const lines = url.match(/.{1,76}/g)!;
  const frame = (line: string) => `│ ${line.padEnd(76)} │`;
  const output =
    frame('Sign in at:') +
    '\n' +
    lines.map(frame).join('\n') +
    '\n' +
    frame('') +
    '\nPaste code here > ';
  const f = fixture(`process.stdout.write(${JSON.stringify(output)});setInterval(() => {},1000)`);
  const login = await createClaudeLoginProcess(f.root, new AbortController().signal, {
    executable: f.executable,
  });
  try {
    expect(login.url).toBe(url);
  } finally {
    await login.cancel();
  }
});
it('describes an unjoined boxed wrap by structure only', () => {
  const opaque = 'z-sAkxNeViPL5HyTVzHGy3lvbRTY63a2AGZ4e8eK';
  const first = `https://claude.com/cai/oauth/authorize?${opaque}`;
  let failure: unknown;
  try {
    nativeLoginLink(first, '', `│ xxxx&state=abc then │\r\n\r\n`);
  } catch (cause) {
    failure = cause;
  }
  const inner = (failure as Error & { cause: Record<string, unknown> }).cause;
  expect(inner).toMatchObject({
    check: 'redirect_uri',
    length: 79,
    queryKeys: ['<other>'],
    followingShape: ['│_aaaa&aaaaa=aaa_aaaa_│', '', ''],
    continuationLines: 0,
  });
  expect(JSON.stringify(inner)).not.toContain(opaque);
  expect(JSON.stringify(inner)).not.toContain('state=abc');
});
it('never treats a wrapped link as closed while its last line may still be arriving', () => {
  // Wrap so that state begins on a complete line and ends on the last line.
  const cut = url.indexOf('state=') + 'state=st'.length;
  const lines = [url.slice(0, 80), url.slice(80, cut), url.slice(cut)];
  // Chunk boundary inside the last line: its fragment is not yet part of the URL,
  // and a candidate that validates with a truncated state must stay unclosed.
  const partial = nativeLoginLink(lines[0], '', `${lines[1]}\r\n${lines[2].slice(0, 2)}`);
  expect(partial.closed).toBe(false);
  expect(partial.url).not.toBe(url);
  // Chunk boundary between the last two lines: still unclosed.
  expect(nativeLoginLink(lines[0], '', `${lines[1]}\r\n`).closed).toBe(false);
  // Only the indentation of the next wrapped line has arrived: still unclosed.
  expect(nativeLoginLink(lines[0], '', `${lines[1]}\r\n  \t`).closed).toBe(false);
  // Once a blank line or the prompt arrives, the complete link is closed.
  expect(nativeLoginLink(lines[0], '', `${lines[1]}\r\n${lines[2]}\r\n\r\n`)).toEqual({
    url,
    closed: true,
  });
  expect(
    nativeLoginLink(lines[0], '', `${lines[1]}\r\n${lines[2]}\r\nPaste code here if prompted > `),
  ).toEqual({ url, closed: true });
  // A single-line link with nothing after it is valid but not closed.
  expect(nativeLoginLink(url, '', '')).toEqual({ url, closed: false });
});
it.each([
  ['in one write', 0],
  ['split inside its last line', 50],
])('reads a native link hard-wrapped across lines %s', async (_label, delay) => {
  const cut = url.indexOf('state=') + 'state=st'.length;
  const wrapped = [url.slice(0, 80), url.slice(80, cut), url.slice(cut)].join('\n');
  const output = 'Sign in at:\n' + wrapped + '\n\nPaste code here if prompted > ';
  const split = output.indexOf('state=st') + 'state=st'.length + 2;
  const f = fixture(
    `process.stdout.write(${JSON.stringify(output.slice(0, split))});` +
      `setTimeout(() => process.stdout.write(${JSON.stringify(output.slice(split))}), ${delay});` +
      'setInterval(() => {},1000)',
  );
  const login = await createClaudeLoginProcess(f.root, new AbortController().signal, {
    executable: f.executable,
  });
  try {
    expect(login.url).toBe(url);
  } finally {
    await login.cancel();
  }
});
it('follows the hyperlink target when the visible native link is shortened', () => {
  const shortened = url.slice(0, 80) + '…';
  const raw = `Sign in at:\n\u001b]8;;${url}\u0007${shortened}\u001b]8;;\u0007\n`;
  expect(nativeLoginLink(shortened, raw).url).toBe(url);
  expect(nativeLoginLink(url, raw).url).toBe(url);
});
it.each([
  [
    url.replace('platform.claude.com%2Foauth', 'example.com%2Foauth'),
    'redirect_uri',
    'https://example.com/oauth/code/callback',
  ],
  [
    url.replace('claude.com/cai/oauth', 'claude.com/other/oauth'),
    'endpoint',
    'https://claude.com/other/oauth/authorize',
  ],
  [url.replace('&state=state', ''), 'state', undefined],
  [url.replace('S256', 'plain'), 'code_challenge_method', undefined],
  [url + '#fragment', 'fragment', undefined],
])(
  'names the failed sign-in URL check without exposing state or challenge (%#)',
  (value, check, observed) => {
    let failure: unknown;
    try {
      nativeLoginLink(value, value);
    } catch (cause) {
      failure = cause;
    }
    const inner = (failure as Error & { cause: Error & { check: string; observed?: string } })
      .cause;
    expect(inner.message).toBe('Native login URL unsupported');
    expect(claudeLoginFailureReason(failure)).toBe('native_url_unsupported');
    expect(inner.check).toBe(check);
    expect(inner.observed).toBe(observed);
    expect(JSON.stringify(inner)).not.toMatch(/challenge=|state=|synthetic-client/);
  },
);
it('logs only the fixed URL check and a reviewed-domain endpoint for a rejected sign-in link', () => {
  const diagnose = (value: string, following = '') => {
    try {
      nativeLoginLink(value, value, following);
    } catch (cause) {
      const logged = claudeLoginUrlDiagnostic(
        new Error('Claude account sign-in failed', { cause }),
      );
      expect(JSON.stringify(logged)).not.toMatch(
        /synthetic-client|challenge=|state=|Paste|Veuillez/,
      );
      return logged;
    }
    throw Error('expected rejection');
  };
  expect(diagnose(url.replace('&state=state', ''))).toMatchObject({
    urlCheck: 'state',
    urlLength: url.length - '&state=state'.length,
    urlContinuationLines: 0,
    urlClosed: false,
  });
  expect(diagnose(url.replace('claude.com/cai/oauth', 'claude.com/other/oauth'))).toMatchObject({
    urlCheck: 'endpoint',
    urlObserved: 'https://claude.com/other/oauth/authorize',
  });
  // An endpoint or redirect outside the reviewed domains is classified, not logged.
  const foreign = diagnose(url.replace('platform.claude.com%2Foauth', 'example.com%2Foauth'));
  expect(foreign.urlCheck).toBe('redirect_uri');
  expect(foreign).not.toHaveProperty('urlObserved');
  // Shape is content-free: letters/digits masked, other non-URL text replaced.
  const shaped = diagnose(url.slice(0, 79), '│ Veuillez continuer é │\r\nPaste code > ');
  expect(shaped).toMatchObject({
    urlQueryKeys: ['code', 'client_id', '<other>'],
    urlFollowingShape: ['│_aaaaaaaa_aaaaaaaaa_?_│', 'aaaaa_aaaa_>_'],
    urlClosed: true,
  });
  expect(shaped.urlLinkShape).toMatch(/^aaaaa:\/\/aaaaaa\.aaa\/aaa\/aaaaa\/aaaaaaaaa\?/);
  expect(claudeLoginUrlDiagnostic(new Error('Native login exited (1)'))).toEqual({});
  expect(
    claudeLoginUrlDiagnostic(
      Object.assign(Error('Native login URL unsupported'), { check: 'private text' }),
    ),
  ).toEqual({});
});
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
// Claude Code 2.1.354 keeps "Sign in at:" as its own string (no trailing space)
// and words the browser fallback "If your browser didn't open, visit".
it.each([
  ['Sign in at:\n', 'label line, link on the next line'],
  ['Sign in at:\r\n', 'label line with CRLF'],
  ["If your browser didn't open, visit:\n", 'reworded fallback with a colon'],
  ["If your browser didn't open, visit ", 'reworded fallback without a colon'],
])('reads the sign-in link after the native label %j (%s)', async (label) => {
  const f = fixture(
    `process.stdout.write(${JSON.stringify(label + url + '\n')});setInterval(() => {},1000)`,
  );
  const login = await createClaudeLoginProcess(f.root, new AbortController().signal, {
    executable: f.executable,
  });
  try {
    expect(login.url).toBe(url);
  } finally {
    await login.cancel();
  }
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
