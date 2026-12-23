import { execFile, spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { terminalOutputText } from './terminal-output-text.js';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { claudeSdkExecutable, ClaudeSubscriptionCustody } from './claude-subscription-custody.js';
import type { ClaudeIdentity } from './claude-account-store.js';
import { claudeLoginSdkBoundary } from './credential-sdk-boundary.js';
import { discoverClaudeModels } from './claude-model-discovery.js';

/** Only fixed classifications enter logs; native output and filesystem paths stay private. */
export function claudeLoginFailureReason(cause: unknown): string {
  const reasons: Record<string, string> = {
    'Native login did not provide a sign-in link': 'native_link_timeout',
    'Native login expired': 'native_login_expired',
    'Native login custody unavailable': 'native_custody_unavailable',
    'Native login custody changed': 'native_custody_changed',
    'Native login URL unsupported': 'native_url_unsupported',
    'Native login output exceeded its bound': 'native_output_limit',
    'Protected Claude SDK requires complete OS sandbox dependencies; install them before retrying':
      'native_sandbox_dependencies',
    'Keychain SDK sandbox requires a hostname provider endpoint outside local controller addresses':
      'native_provider_endpoint',
  };
  const system: Record<string, string> = {
    ENOENT: 'native_file_missing',
    EACCES: 'native_access_denied',
    EPERM: 'native_permission_denied',
    ENOSPC: 'native_storage_full',
  };
  for (let depth = 0; depth < 5 && cause instanceof Error; depth++, cause = cause.cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code && Object.hasOwn(system, code)) return system[code];
    if (Object.hasOwn(reasons, cause.message)) return reasons[cause.message];
    const exit = /^Native login exited \((\d{1,3}|SIGTERM|SIGKILL)\)$/.exec(cause.message);
    if (exit) return `native_exit_${exit[1]}`;
  }
  return 'unclassified_native_failure';
}

const LOGIN_URL_CHECKS = new Set([
  'parse',
  'endpoint',
  'credentials',
  'fragment',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
]);
/** Public Claude/Anthropic hosts whose rejected endpoint may be logged. */
const LOGIN_OBSERVED_HOSTS = /(?:^|\.)(?:claude\.com|claude\.ai|anthropic\.com)$/;
/** Log-safe detail for a rejected sign-in link: a fixed-vocabulary check and,
 * only for a reviewed host, the rejected endpoint's origin and path. */
export function claudeLoginUrlDiagnostic(cause: unknown): {
  urlCheck?: string;
  urlObserved?: string;
  urlLength?: number;
  urlQueryKeys?: string[];
  urlLinkShape?: string;
  urlFollowingShape?: string[];
  urlContinuationLines?: number;
  urlClosed?: boolean;
} {
  for (let depth = 0; depth < 5 && cause instanceof Error; depth++, cause = cause.cause) {
    if (cause.message !== 'Native login URL unsupported') continue;
    const detail = cause as Error & Record<string, unknown>;
    const { check, observed } = detail;
    if (typeof check !== 'string' || !LOGIN_URL_CHECKS.has(check)) return {};
    // Re-derive every logged field from its fixed vocabulary or content-free form.
    const shape = (value: unknown) =>
      typeof value === 'string' ? loginTextShape(value, 1, 200)[0] : undefined;
    const keys = Array.isArray(detail.queryKeys)
      ? detail.queryKeys
          .slice(0, 16)
          .map((key) =>
            typeof key === 'string' && KNOWN_LOGIN_QUERY_KEYS.has(key) ? key : '<other>',
          )
      : undefined;
    const following = Array.isArray(detail.followingShape)
      ? detail.followingShape.slice(0, 6).map((line) => shape(line) ?? '')
      : undefined;
    let shown: string | undefined;
    try {
      if (typeof observed === 'string' && LOGIN_OBSERVED_HOSTS.test(new URL(observed).hostname))
        shown = observed;
    } catch {
      // An unparsable observation is classified only.
    }
    return {
      urlCheck: check,
      ...(shown === undefined ? {} : { urlObserved: shown }),
      ...(Number.isInteger(detail.length) ? { urlLength: detail.length as number } : {}),
      ...(keys ? { urlQueryKeys: keys } : {}),
      ...(shape(detail.linkShape) === undefined ? {} : { urlLinkShape: shape(detail.linkShape) }),
      ...(following ? { urlFollowingShape: following } : {}),
      ...(Number.isInteger(detail.continuationLines)
        ? { urlContinuationLines: detail.continuationLines as number }
        : {}),
      ...(typeof detail.closed === 'boolean' ? { urlClosed: detail.closed } : {}),
    };
  }
  return {};
}

export class ClaudeLoginProcessError extends Error {
  readonly code = 'CLAUDE_LOGIN_PROCESS_FAILED';
  constructor(cause: unknown) {
    super('Claude sign-in could not complete. Check its status before retrying.', { cause });
  }
}
export interface ClaudeNativeLogin {
  url: string;
  completion: Promise<{ ok: true } | { ok: false; cause: Error }>;
  submit(code: string): Promise<void>;
  cancel(): Promise<void>;
}
function cleanEnvironment(config: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL'].flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]],
      ),
    ),
    CLAUDE_CONFIG_DIR: config,
    BROWSER: '/usr/bin/false',
    DISABLE_AUTOUPDATER: '1',
  };
}
function custody(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  if (
    realpathSync(path) !== path ||
    stat.uid !== BigInt(process.getuid!()) ||
    (directory
      ? !stat.isDirectory() || (stat.mode & 0o077n) !== 0n
      : !stat.isFile() || (stat.mode & 0o022n) !== 0n)
  )
    throw new ClaudeLoginProcessError(Error('Native login custody unavailable'));
  return JSON.stringify([
    String(stat.dev),
    String(stat.ino),
    String(stat.mode),
    ...(directory ? [] : [String(stat.size), String(stat.mtimeNs)]),
  ]);
}
export function nativeLoginText(raw: string) {
  return terminalOutputText(raw);
}
/** OAuth parameter names a native authorization link is expected to carry.
 * Any other name is reported only as `<other>`: it may be an opaque value. */
const KNOWN_LOGIN_QUERY_KEYS = new Set([
  'code',
  'client_id',
  'response_type',
  'redirect_uri',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'state',
  'login_hint',
  'login_method',
  'orgUUID',
]);
/** Structure without content: letters and digits become `a`, whitespace `_`,
 * URL punctuation is kept and any other character (such as a box border) is
 * shown as itself. */
export function loginTextShape(text: string, maxLines = 6, maxWidth = 120): string[] {
  return text
    .split('\n')
    .slice(0, maxLines)
    .map((line) =>
      [...line.replace(/\r+$/, '').slice(0, maxWidth)]
        .map((char) =>
          /[A-Za-z0-9]/.test(char)
            ? 'a'
            : /\s/.test(char)
              ? '_'
              : /[-._~:/?#[\]@!$&'()*+,;=%|>…─-╿]/.test(char)
                ? char
                : '?',
        )
        .join(''),
    );
}
/** Names the failed check. Only public endpoint parts are ever retained as
 * `observed`; state, challenge and other query values are never included. The
 * link's known parameter names (never their values), length and a trailing
 * ellipsis describe its shape, so a shortened or wrapped link is recognisable. */
function unsupportedLoginUrl(
  check: string,
  observed?: string,
  link?: { value: string; url?: URL },
) {
  return new ClaudeLoginProcessError(
    Object.assign(Error('Native login URL unsupported'), {
      check,
      ...(observed === undefined ? {} : { observed: observed.slice(0, 200) }),
      ...(link
        ? {
            length: link.value.length,
            ellipsis: /(?:…|\.\.\.)$/.test(link.value),
            ...(link.url
              ? {
                  queryKeys: [...link.url.searchParams.keys()]
                    .slice(0, 16)
                    .map((key) => (KNOWN_LOGIN_QUERY_KEYS.has(key) ? key : '<other>')),
                }
              : {}),
          }
        : {}),
    }),
  );
}
const LOGIN_REDIRECTS = [
  'https://platform.claude.com/oauth/code/callback',
  'https://console.anthropic.com/oauth/code/callback',
];
function loginUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw unsupportedLoginUrl('parse', undefined, { value });
  }
  const link = { value, url };
  const allowed =
    (url.origin === 'https://claude.com' && url.pathname === '/cai/oauth/authorize') ||
    (url.origin === 'https://claude.ai' && url.pathname === '/oauth/authorize');
  if (!allowed) throw unsupportedLoginUrl('endpoint', url.origin + url.pathname, link);
  if (url.username || url.password) throw unsupportedLoginUrl('credentials', undefined, link);
  if (url.hash) throw unsupportedLoginUrl('fragment', undefined, link);
  const redirect = url.searchParams.get('redirect_uri') || '';
  if (!LOGIN_REDIRECTS.includes(redirect)) {
    let shown: string | undefined;
    try {
      const parsed = new URL(redirect);
      shown = parsed.origin + parsed.pathname;
    } catch {
      shown = undefined;
    }
    throw unsupportedLoginUrl('redirect_uri', shown, link);
  }
  if (!url.searchParams.get('state')) throw unsupportedLoginUrl('state', undefined, link);
  if (!url.searchParams.get('code_challenge'))
    throw unsupportedLoginUrl('code_challenge', undefined, link);
  if (url.searchParams.get('code_challenge_method') !== 'S256')
    throw unsupportedLoginUrl('code_challenge_method', undefined, link);
  return url.toString();
}
const OSC8_TARGET =
  // eslint-disable-next-line no-control-regex -- OSC 8 hyperlink targets are parsed intentionally.
  /(?:\u001b\]|\u009d)8;[^;\u0007\u001b\u009c]*;(https:\/\/[^\u0007\u001b\u009c\s]+)/g;
/** Characters a wrapped URL line may contain: URL characters only, no spaces. */
const URL_CONTINUATION = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
/** The visible link may be shortened or hard-wrapped by the native renderer.
 * Only complete lines count: a trailing fragment without a newline may still be
 * growing. `closed` means the link cannot continue (a complete non-URL line, or
 * a fragment containing a non-URL character such as the prompt's space); an
 * unclosed link may still gain a wrapped tail, so callers wait before using it.
 * Candidates, each fully validated: the link joined with its complete URL-only
 * continuation lines, the first line alone, then each hyperlink target a
 * terminal user would follow. Reports the first line's failed check if none
 * validates. */
export function nativeLoginLink(
  visible: string,
  raw: string,
  following = '',
): { url: string; closed: boolean } {
  // Box borders and padding around a wrapped line are never URL characters.
  const unframe = (line: string) => line.replace(/\r+$/, '').replace(/^[\s│┃║|]+|[\s│┃║|]+$/g, '');
  const lines = following.split('\n');
  const fragment = lines.pop()!;
  const continuation: string[] = [];
  let closed = false;
  for (const line of lines) {
    const part = unframe(line);
    if (!URL_CONTINUATION.test(part)) {
      closed = true;
      break;
    }
    continuation.push(part);
  }
  const tail = unframe(fragment);
  if (!closed && tail && !URL_CONTINUATION.test(tail)) closed = true;
  const candidates = [
    ...(continuation.length ? [visible + continuation.join('')] : []),
    visible,
    ...[...raw.matchAll(OSC8_TARGET)].map(([, target]) => target),
  ];
  let visibleFailure: unknown;
  for (const candidate of candidates) {
    try {
      return { url: loginUrl(candidate), closed };
    } catch (cause) {
      if (candidate === visible) visibleFailure ??= cause;
    }
  }
  // Content-free layout of the link line and what follows, so an unrecognised
  // wrap or decoration can be diagnosed from the retained cause.
  const inner = (visibleFailure as Error | undefined)?.cause;
  if (inner instanceof Error)
    Object.assign(inner, {
      linkShape: loginTextShape(visible, 1)[0],
      followingShape: loginTextShape(following),
      continuationLines: continuation.length,
      closed,
    });
  throw visibleFailure;
}

/** Wrap the documented native command; no token exchange or credential parsing in Mitzo. */
export async function createClaudeLoginProcess(
  config: string,
  signal: AbortSignal,
  options: { executable?: string } = {},
): Promise<ClaudeNativeLogin> {
  signal.throwIfAborted();
  const executable = realpathSync(options.executable || claudeSdkExecutable());
  const originalConfig = custody(config, true),
    originalExecutable = custody(executable, false);
  const assertCurrent = () => {
    if (
      custody(config, true) !== originalConfig ||
      custody(executable, false) !== originalExecutable
    )
      throw new ClaudeLoginProcessError(Error('Native login custody changed'));
  };
  // Native login must see the same storage restrictions as discovery/chat.
  // Otherwise it can save a keychain-only login that the SDK cannot subsequently
  // read. Claude owns its storage selection and fallback; Mitzo never copies tokens.
  const boundary = claudeLoginSdkBoundary();
  const args = [
    fileURLToPath(new URL('./claude-login-supervisor.cjs', import.meta.url)),
    executable,
  ];
  const env = cleanEnvironment(config);
  const child = boundary
    ? boundary.spawnClaudeCodeProcess({
        command: process.execPath,
        args,
        cwd: config,
        env,
        signal,
        // Native authentication output can contain private authorization URLs.
        captureStderr: true,
      })
    : spawn(process.execPath, args, { cwd: config, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let finish!: (result: Awaited<ClaudeNativeLogin['completion']>) => void;
  const completion = new Promise<Awaited<ClaudeNativeLogin['completion']>>((resolve) => {
    finish = resolve;
  });
  let ready!: (url: string) => void, rejectReady!: (cause: Error) => void;
  const urlReady = new Promise<string>((resolve, reject) => {
    ready = resolve;
    rejectReady = reject;
  });
  let buffer = '',
    bytes = 0,
    urlFound = false,
    sent = false,
    failure: Error | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill('SIGTERM');
    escalation ??= setTimeout(() => {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    }, 5000);
    escalation.unref();
  };
  const killTimer = setTimeout(() => {
    failure = new ClaudeLoginProcessError(Error('Native login expired'));
    stop();
  }, 10 * 60_000);
  killTimer.unref();
  const abort = () => {
    failure ??= new ClaudeLoginProcessError(signal.reason ?? Error('Native login cancelled'));
    stop();
  };
  signal.addEventListener('abort', abort, { once: true });
  const fail = (cause: unknown) => {
    failure ??=
      cause instanceof ClaudeLoginProcessError ? cause : new ClaudeLoginProcessError(cause);
    stop();
  };
  // A link that fails validation may still be arriving (wrapped across lines),
  // so its failure is retained and reported only if no valid link follows.
  let linkFailure: unknown;
  const startupTimer = setTimeout(
    () => fail(linkFailure ?? Error('Native login did not provide a sign-in link')),
    15_000,
  );
  startupTimer.unref();
  child.on('error', fail);
  child.stdin.on('error', fail);
  // A valid link that could still gain a wrapped tail is published only after
  // a short quiet period; any further output re-evaluates it first.
  let settle: ReturnType<typeof setTimeout> | undefined;
  const publish = (url: string) => {
    clearTimeout(settle);
    try {
      assertCurrent();
    } catch (cause) {
      return fail(cause);
    }
    urlFound = true;
    buffer = '';
    clearTimeout(startupTimer);
    ready(url);
  };
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 32_768) return fail(Error('Native login output exceeded its bound'));
    if (urlFound) return;
    clearTimeout(settle);
    buffer += chunk.toString('utf8');
    // Claude Code 2.1.322 wrote "Sign in at: <url>"; 2.1.354 keeps "Sign in at:"
    // as its own string and rewords the fallback to "If your browser didn't open,
    // visit". Accept either label, an optional colon and the link on the same or
    // the next line. CI showed 2.1.354 wrapping the link near 80 columns; box
    // framing around the label and link lines is tolerated as a hypothesis, not
    // recorded output. loginUrl still validates the complete authorization URL.
    const text = nativeLoginText(buffer);
    const match =
      /(?:If (?:the|your) browser didn't open, visit|Sign in at):?[ \t│┃║|]*(?:\r*\n[ \t│┃║|]*)?(https:\/\/[^\s│┃║|]+)[ \t│┃║|]*\r*\n/.exec(
        text,
      );
    if (match) {
      try {
        assertCurrent();
      } catch (cause) {
        return fail(cause);
      }
      let link: { url: string; closed: boolean };
      try {
        link = nativeLoginLink(match[1], buffer, text.slice(match.index + match[0].length));
      } catch (cause) {
        linkFailure = cause;
        return;
      }
      linkFailure = undefined;
      if (link.closed) publish(link.url);
      else {
        settle = setTimeout(() => publish(link.url), 300);
        settle.unref();
      }
    }
  });
  // Drain but never retain/log raw native stderr: provider messages may contain secrets.
  child.stderr.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 32_768) fail(Error('Native login output exceeded its bound'));
  });
  child.once('close', (code, termination) => {
    clearTimeout(killTimer);
    clearTimeout(startupTimer);
    clearTimeout(settle);
    clearTimeout(escalation);
    signal.removeEventListener('abort', abort);
    buffer = '';
    try {
      assertCurrent();
    } catch (cause) {
      failure ??= new ClaudeLoginProcessError(cause);
    }
    if (!urlFound && linkFailure instanceof ClaudeLoginProcessError) failure ??= linkFailure;
    if (failure || code !== 0 || !urlFound) {
      const cause =
        failure ||
        new ClaudeLoginProcessError(Error(`Native login exited (${code ?? termination})`));
      if (!urlFound) rejectReady(cause);
      finish({ ok: false, cause });
    } else finish({ ok: true });
  });
  if (signal.aborted) abort();
  try {
    const url = await urlReady;
    return {
      url,
      completion,
      async submit(code) {
        signal.throwIfAborted();
        assertCurrent();
        const hasTerminalControl = [...code].some((character) => {
          const value = character.charCodeAt(0);
          return value < 32 || (value >= 127 && value <= 159);
        });
        if (sent || !code || hasTerminalControl || code.length > 4096)
          throw new ClaudeLoginProcessError(Error('Login code unavailable'));
        sent = true;
        await new Promise<void>((resolve, reject) =>
          child.stdin.write(code + '\n', (error) =>
            error ? reject(new ClaudeLoginProcessError(error)) : resolve(),
          ),
        );
      },
      async cancel() {
        abort();
        await completion;
      },
    };
  } catch (cause) {
    abort();
    await completion;
    throw cause;
  }
}

/** Native status is bounded and verified without inference. Never reads credential files. */
export async function verifyClaudeLoginIdentity(
  config: string,
  signal: AbortSignal,
): Promise<ClaudeIdentity> {
  const executable = claudeSdkExecutable(),
    env = cleanEnvironment(config);
  const { stdout } = await promisify(execFile)(executable, ['auth', 'status', '--json'], {
    env,
    cwd: config,
    signal,
    timeout: 10_000,
    maxBuffer: 32_768,
    encoding: 'utf8',
  });
  const status = z
    .object({
      loggedIn: z.literal(true),
      authMethod: z.literal('claude.ai'),
      apiProvider: z.literal('firstParty'),
      email: z.email(),
      subscriptionType: z.enum(['pro', 'max', 'ultra']),
    })
    .parse(JSON.parse(stdout));
  const selected = {
    ...env,
    MITZO_CLAUDE_EXPECTED_EMAIL: status.email,
    MITZO_CLAUDE_EXPECTED_PLAN: status.subscriptionType,
  };
  await ClaudeSubscriptionCustody.capture(selected, executable).verify(selected, signal);
  // A CLI-only success cannot qualify the SDK route used by chat. This is a
  // tool-free metadata query; no model turn or paid inference is submitted.
  await discoverClaudeModels(selected, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
  signal.throwIfAborted();
  return { email: status.email, planType: status.subscriptionType };
}
