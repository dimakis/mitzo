import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from './logger.js';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import { currentIdentity } from './volume-identity.js';
import { z } from 'zod';
import {
  ClaudeSubscriptionCustodySchema,
  type ClaudeSubscriptionCustodySnapshot,
} from '@mitzo/protocol';

const execute = promisify(execFile);
const log = createLogger('claude-subscription-custody');
type SignInFailureReason =
  | 'custody_changed'
  | 'identity_mismatch'
  | 'invalid_response'
  | 'native_command_failed'
  | 'cancelled';
type IdentityDiagnostic = {
  identitySource: 'native_status' | 'sdk_account';
  mismatches: ('email' | 'plan' | 'provider' | 'billing')[];
};
export class ClaudeSubscriptionSignInError extends Error {
  readonly code = 'claude_subscription_sign_in_unavailable';
  readonly stage = 'claude_sign_in_verification';
  readonly diagnosticId = randomUUID();
  private readonly identity?: IdentityDiagnostic;
  constructor(
    readonly reason: SignInFailureReason,
    options?: ErrorOptions & { identity?: IdentityDiagnostic },
  ) {
    super(
      'Claude subscription sign-in unavailable; check the configured Claude account on this Mac',
      options,
    );
    this.name = 'ClaudeSubscriptionSignInError';
    this.identity = options?.identity;
  }
  telemetry() {
    return {
      code: this.code,
      stage: this.stage,
      diagnosticId: this.diagnosticId,
      reason: this.reason,
      ...this.identity,
    };
  }
}
const unavailable = () => new ClaudeSubscriptionSignInError('custody_changed');
export function assertClaudeSubscriptionAccount(
  info: import('@anthropic-ai/claude-agent-sdk').AccountInfo,
  env: Readonly<NodeJS.ProcessEnv>,
) {
  // SDK accountInfo() uses display labels; `claude auth status --json` uses IDs.
  // Accept only the known personal plans, never arbitrary matching strings.
  // The SDK can render planDisplayName as "Claude Ultra" over a native Max
  // subscription. Native custody verification still requires the exact plan ID.
  const plan =
    info.subscriptionType === 'Claude Max' || info.subscriptionType === 'max'
      ? 'max'
      : info.subscriptionType === 'Claude Ultra' && env.MITZO_CLAUDE_EXPECTED_PLAN === 'max'
        ? 'max'
        : info.subscriptionType === 'Claude Ultra' || info.subscriptionType === 'ultra'
          ? 'ultra'
          : info.subscriptionType === 'Claude Pro' || info.subscriptionType === 'pro'
            ? 'pro'
            : undefined;
  const mismatches: IdentityDiagnostic['mismatches'] = [];
  if (!info.email || info.email.toLowerCase() !== env.MITZO_CLAUDE_EXPECTED_EMAIL?.toLowerCase())
    mismatches.push('email');
  if (!plan || plan !== env.MITZO_CLAUDE_EXPECTED_PLAN) mismatches.push('plan');
  if (info.apiProvider !== 'firstParty') mismatches.push('provider');
  if (info.apiKeySource && info.apiKeySource !== 'none') mismatches.push('billing');
  if (mismatches.length)
    throw new ClaudeSubscriptionSignInError('identity_mismatch', {
      identity: { identitySource: 'sdk_account', mismatches },
    });
}
export function claudeSdkExecutable(): string {
  if (process.platform !== 'darwin') throw unavailable();
  return createRequire(import.meta.url).resolve(
    `@anthropic-ai/claude-agent-sdk-darwin-${process.arch}/claude`,
  );
}
/** Sign-in only: the last reviewed CLI whose link exposes `state` and PKCE, which
 * Mitzo validates and binds to the pasted code. Claude Code 2.1.354 prints an
 * opaque link instead. Chats, discovery and verification use the SDK binary. */
export function claudeLoginExecutable(): string {
  if (process.platform !== 'darwin') throw unavailable();
  try {
    return createRequire(import.meta.url).resolve(`claude-login-cli-darwin-${process.arch}/claude`);
  } catch (cause) {
    throw new Error('Pinned Claude login CLI is not installed', { cause });
  }
}
/** This release's installed SDK binary. Only Darwin hosts install one; elsewhere
 * reopen keeps the retained identity, which must still match exactly. */
export const claudeSdkInstallation = {
  executable(): string | undefined {
    return process.platform === 'darwin' ? claudeSdkExecutable() : undefined;
  },
};
/** First identity this process observed for each SDK binary path. Durable chat
 * custody can name an earlier release, so the current release's binary is pinned
 * here instead: every later capture or reopen must observe the same file, and an
 * in-place replacement after first use fails closed. */
const pinnedExecutables = new Map<string, ReturnType<typeof identity>>();
function pinnedExecutable(path: string) {
  const current = identity(path, false);
  const pinned = pinnedExecutables.get(path);
  if (!pinned) pinnedExecutables.set(path, current);
  else if (JSON.stringify(pinned) !== JSON.stringify(current)) throw unavailable();
  return current;
}
function identity(path: string, directory: boolean) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw unavailable();
  const stat = lstatSync(path, { bigint: true });
  if (
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== BigInt(process.getuid!()) ||
    (stat.mode & (directory ? 0o077n : 0o022n)) !== 0n
  )
    throw unavailable();
  return {
    path,
    dev: String(stat.dev),
    ino: String(stat.ino),
    uid: String(stat.uid),
    mode: String(stat.mode),
    ...(directory
      ? {}
      : { size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) }),
  };
}
/** Largest `.claude.json` parsed for its account; a larger file never matches. */
const ACCOUNT_FILE_MAX_BYTES = 32 * 1024 * 1024;
/** Parsed `.claude.json` account per path, keyed by the file's stat: an
 * unchanged file is not read again, and concurrent checks of one version
 * share a single asynchronous read (the file can be several MB and the CLI
 * rewrites it on every session start, so it must not block the event loop). */
const accountCache = new Map<string, { stat: string; account: Promise<string> }>();
/** A value that never equals any other: its check is never reused. */
const neverMatches = (why: string) => `${why}:${randomUUID()}`;
/** Sign-in stamp diagnostics reported once per process and kind; the stamp only
 * decides whether a native check may be reused, so repeats would be noise. */
const reportedStampIssues = new Set<string>();
function reportStampIssue(code: string, errorCode: string | undefined, message: string) {
  const key = `${code}:${errorCode ?? ''}`;
  if (reportedStampIssues.has(key)) return;
  reportedStampIssues.add(key);
  log.warn(message, { code, stage: 'claude_sign_in_stamp', errorCode });
}
const errorCodeOf = (error: unknown) => {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]{2,20}$/.test(code) ? code : undefined;
};
/** Stat identity of a sign-in file: `null` when absent. Anything but a regular
 * file (a symlink, whose target lstat would not track) never matches, so a
 * check stamped with it is never reused. An unexpected stat failure refuses
 * with its cause retained. */
function signInFileStamp(path: string): string | null {
  let stat: BigIntStats;
  try {
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null;
    reportStampIssue(
      'claude_sign_in_stamp_stat_failed',
      errorCodeOf(error),
      'Claude sign-in file could not be inspected',
    );
    throw new ClaudeSubscriptionSignInError('custody_changed', { cause: error });
  }
  if (!stat.isFile()) {
    reportStampIssue(
      'claude_sign_in_stamp_not_regular',
      undefined,
      'Claude sign-in file is not a regular file; its sign-in check is never reused',
    );
    return neverMatches('not-regular');
  }
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}
/** Digest of the `oauthAccount` entry of `.claude.json`: `null` when absent,
 * a value that never matches when the file is not regular, too large, or
 * cannot be read or parsed (a parse failure is expected while another process
 * rewrites it; other read failures are also reported). */
async function signedInAccount(path: string): Promise<string | null> {
  const key = signInFileStamp(path);
  if (key === null) {
    accountCache.delete(path);
    return null;
  }
  if (key.startsWith('not-regular:')) {
    accountCache.delete(path);
    return key;
  }
  const cached = accountCache.get(path);
  if (cached?.stat === key) return cached.account.catch(() => neverMatches('unreadable'));
  if (BigInt(key.split(':')[1]!) > ACCOUNT_FILE_MAX_BYTES) {
    accountCache.delete(path);
    return neverMatches('too-large');
  }
  const entry = {
    stat: key,
    account: readFile(path, 'utf8').then((raw) => {
      const parsed = JSON.parse(raw) as { oauthAccount?: unknown } | null;
      return createHash('sha256')
        .update(JSON.stringify(parsed?.oauthAccount ?? null))
        .digest('hex');
    }),
  };
  accountCache.set(path, entry);
  try {
    return await entry.account;
  } catch (error) {
    if (accountCache.get(path) === entry) accountCache.delete(path);
    // Partial JSON or a file replaced mid-read is the expected concurrent rewrite.
    if (!(error instanceof SyntaxError) && errorCodeOf(error) !== 'ENOENT')
      reportStampIssue(
        'claude_sign_in_stamp_read_failed',
        errorCodeOf(error),
        'Claude account file could not be read; its sign-in check is not reused',
      );
    return neverMatches('unreadable');
  }
}
function configIdentity(path: string) {
  try {
    return identity(path, true);
  } catch (error) {
    throw annotateAuthorityFailure(error, 'claude.config_identity');
  }
}
function configured(env: Readonly<NodeJS.ProcessEnv>) {
  if (
    !env.CLAUDE_CONFIG_DIR ||
    !env.MITZO_CLAUDE_EXPECTED_EMAIL ||
    !env.MITZO_CLAUDE_EXPECTED_PLAN ||
    Object.keys(env).some(
      (key) =>
        /^(ANTHROPIC_|GOOGLE_|GCLOUD_|VERTEX_REGION_|CLAUDE_CODE_USE_)/.test(key) && !!env[key],
    ) ||
    env.CLAUDE_CODE_OAUTH_TOKEN
  )
    throw unavailable();
  return {
    email: env.MITZO_CLAUDE_EXPECTED_EMAIL,
    planType: env.MITZO_CLAUDE_EXPECTED_PLAN,
    config: configIdentity(env.CLAUDE_CONFIG_DIR),
  };
}
const Status = z.object({
  loggedIn: z.literal(true),
  authMethod: z.literal('claude.ai'),
  apiProvider: z.literal('firstParty'),
  email: z.email(),
  subscriptionType: z.enum(['pro', 'max', 'ultra']),
});

/** Native Claude owns OAuth and token refresh. Only account/root/binary identity is retained here. */
export class ClaudeSubscriptionCustody {
  private constructor(private readonly retained: ClaudeSubscriptionCustodySnapshot) {}
  static capture(env: Readonly<NodeJS.ProcessEnv>, executable = claudeSdkExecutable()) {
    const selected = configured(env);
    return new ClaudeSubscriptionCustody(
      ClaudeSubscriptionCustodySchema.parse({
        kind: 'claude-host-login',
        version: 1,
        ...selected,
        executable: pinnedExecutable(realpathSync(executable)),
      }),
    );
  }
  /** The account and config root are durable chat custody. The SDK binary is the
   * current server's execution authority: each deploy installs it under a new
   * release path, so a chat admitted by an earlier release runs this release's
   * own binary, pinned for this process. An in-place change at either the
   * retained or the installed path fails closed. */
  static reopen(
    value: unknown,
    env: Readonly<NodeJS.ProcessEnv>,
    executable: string | undefined = claudeSdkInstallation.executable(),
  ) {
    const retained = ClaudeSubscriptionCustodySchema.parse(value);
    const current = executable === undefined ? undefined : realpathSync(executable);
    const custody = new ClaudeSubscriptionCustody(
      current !== undefined && current !== retained.executable.path
        ? ClaudeSubscriptionCustodySchema.parse({
            ...retained,
            executable: pinnedExecutable(current),
          })
        : retained,
    );
    custody.assertCurrent(env);
    return custody;
  }
  /** Credential identity without the per-release executable attestation. */
  accountIdentity() {
    const { kind, version, email, planType, config } = this.retained;
    return structuredClone({ kind, version, email, planType, config });
  }
  snapshot() {
    return structuredClone(this.retained);
  }
  assertCurrent(env: Readonly<NodeJS.ProcessEnv>) {
    const { email, planType, config, executable } = this.retained;
    let check = 'claude.account_identity';
    const same = (current: unknown, retained: unknown) => {
      if (JSON.stringify(current) !== JSON.stringify(retained)) throw unavailable();
    };
    try {
      const selected = configured(env);
      same([selected.email, selected.planType], [email, planType]);
      check = 'claude.config_identity';
      same(selected.config, currentIdentity(config.path, config));
      check = 'claude.executable_identity';
      same(identity(executable.path, false), currentIdentity(executable.path, executable));
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  /** A cheap stamp of the sign-in state Claude keeps in the config directory:
   * the signed-in account recorded in `.claude.json` (`oauthAccount`), and
   * the stat of `.credentials.json` (file-stored tokens). Login, logout and
   * account switches change these. Only the account entry of `.claude.json`
   * counts: every live chat sharing the directory rewrites the rest of that
   * file constantly, which would otherwise prevent any reuse. An unreadable
   * file yields a fresh marker, so it is never mistaken for an unchanged
   * sign-in. Keychain-only changes on macOS are not covered; callers that
   * reuse `verify` bound its age (reuseCredentialCheck). */
  async signInStamp(env: Readonly<NodeJS.ProcessEnv>) {
    this.assertCurrent(env);
    const root = this.retained.config.path;
    const credentials = signInFileStamp(join(root, '.credentials.json'));
    const account = await signedInAccount(join(root, '.claude.json'));
    this.assertCurrent(env);
    return { account, credentials };
  }
  async verify(env: Readonly<NodeJS.ProcessEnv>, signal: AbortSignal) {
    try {
      signal.throwIfAborted();
      this.assertCurrent(env);
      const { stdout } = await execute(
        this.retained.executable.path,
        ['auth', 'status', '--json'],
        {
          env: Object.fromEntries(
            ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'CLAUDE_CONFIG_DIR'].flatMap((key) =>
              env[key] === undefined ? [] : [[key, env[key]!]],
            ),
          ),
          signal,
          timeout: 10_000,
          maxBuffer: 32_768,
          encoding: 'utf8',
        },
      );
      const status = Status.parse(JSON.parse(stdout));
      const mismatches: IdentityDiagnostic['mismatches'] = [];
      if (status.email.toLowerCase() !== this.retained.email.toLowerCase())
        mismatches.push('email');
      if (status.subscriptionType !== this.retained.planType) mismatches.push('plan');
      if (mismatches.length)
        throw new ClaudeSubscriptionSignInError('identity_mismatch', {
          identity: { identitySource: 'native_status', mismatches },
        });
      this.assertCurrent(env);
      signal.throwIfAborted();
    } catch (cause) {
      if (signal.aborted) throw new ClaudeSubscriptionSignInError('cancelled', { cause });
      if (cause instanceof ClaudeSubscriptionSignInError) throw cause;
      throw new ClaudeSubscriptionSignInError(
        cause instanceof SyntaxError || cause instanceof z.ZodError
          ? 'invalid_response'
          : 'native_command_failed',
        { cause },
      );
    }
  }
}
