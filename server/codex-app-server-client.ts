import {
  ApiHarnessConnectionSchema,
  apiHarnessConnection,
  type ApiHarnessConnection,
} from './account-harness-connection.js';
import {
  summarizeTurnStartFrame,
  type TurnInputWriteObserver,
} from './codex-turn-input-receipt.js';
import { agentLaunchFailure, agentProcessCommand } from './agent-process-tier.js';
import { nativeRoutingMessages, type NativeRoutingFailure } from './codex-native-diagnostics.js';
import {
  validateOpenShellCliEnvironment,
  type OpenShellCliEnvironment,
} from './openshell-cli-environment.js';
import { JIRA_API_ENDPOINT } from './connections-gateway.js';
import { applicationVersion } from './application-version.js';
import { spawn, spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { observeLocalCodexSyncPhase } from './local-codex-observation.js';
import { z } from 'zod';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { isAbsolute, posix } from 'node:path';
import {
  AccountBindingSchema,
  CHAT_MAX_NATIVE_FRAME_BYTES,
  type AccountBinding,
} from '@mitzo/protocol';
import { codexRuntimeOverrides } from './codex-runtime-policy.js';
import {
  assertCodexApiProviderConfiguration,
  codexApiProvider,
  type CodexApiProvider,
} from './codex-api-provider.js';
import { FrozenHostCodexExecutable } from './frozen-host-codex-executable.js';
import { createLogger } from './logger.js';
import { tracer } from './tracing.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { findSessionRuntimeError } from './session-runtime-error.js';
import {
  codexVersionFromUserAgent,
  reviewedOpenShellCodexPriorVersions,
} from './openshell-codex-version.js';

export const SUPPORTED_CODEX_CLI_VERSION = readFileSync(
  new URL('../docs/spikes/openshell-codex/runtime-codex-version', import.meta.url),
  'utf8',
).trim();
if (!/^\d+\.\d+\.\d+$/.test(SUPPORTED_CODEX_CLI_VERSION))
  throw new Error('Invalid Codex runtime version pin');

export function assertSupportedCodexCliVersion(output: string): void {
  const version = /^codex-cli\s+(\S+)\s*$/.exec(output)?.[1];
  if (version !== SUPPORTED_CODEX_CLI_VERSION)
    throw new Error(`Unsupported Codex CLI version; expected ${SUPPORTED_CODEX_CLI_VERSION}`);
}

/** The sandbox image launcher checks only its own baked pin. OpenShell
 * connections admit the current pin and reviewed earlier versions, which only
 * retained sandboxes can run once the deployment preflight has verified the
 * pinned image. Everything else is refused at initialize. */
export function openShellAcceptedCodexVersions(): readonly string[] {
  return [
    SUPPORTED_CODEX_CLI_VERSION,
    ...reviewedOpenShellCodexPriorVersions(SUPPORTED_CODEX_CLI_VERSION),
  ];
}

function assertHostCodexRuntimeVersion(base: NodeJS.ProcessEnv, executable = 'codex'): void {
  const result = spawnSync(executable, ['--version'], {
    env: base,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.error || result.status !== 0)
    throw new Error('Unable to verify the Codex CLI version');
  assertSupportedCodexCliVersion(result.stdout);
}

type JsonObject = Record<string, unknown>;
interface RpcProcess extends EventEmitter {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(): unknown;
}
const hostToolFailureMessages = {
  invalid_tool_request:
    'Mitzo rejected an invalid tool request. Correct the request format before retrying.',
  tool_identity_mismatch:
    'Mitzo rejected this tool request because its thread or turn identity is stale. No tool was executed. Reconnect the conversation before retrying.',
  tool_unavailable:
    'This tool is unavailable in the current Mitzo conversation. Check the exposed tools and connection grants. Do not bypass the missing grant with shell networking.',
  tool_ledger_unavailable:
    'Mitzo could not record this tool request safely. No tool was executed. Inspect conversation recovery before retrying.',
  tool_admission_timeout:
    'Mitzo could not confirm this tool request in time because the host is busy. No tool was executed. Retry the same request.',
  tool_admission_exhausted:
    'Mitzo could not confirm several tool requests in a row because the host is busy. No tool was executed. Do not retry now: tell the user the host is busy and end this turn.',
} as const;

/** Server-authored classes only: never expose provider arguments or exception text.
 * `diagnosticId` is a server-generated reference only. */
export class CodexHostToolRequestError extends Error {
  constructor(
    readonly category: keyof typeof hostToolFailureMessages,
    readonly diagnosticId?: string,
  ) {
    super(hostToolFailureMessages[category]);
    this.name = 'CodexHostToolRequestError';
  }
}
function hostToolFailureText(error: CodexHostToolRequestError): string {
  return (
    hostToolFailureMessages[error.category] +
    (error.diagnosticId ? ` Reference: ${error.diagnosticId}` : '')
  );
}

/** The launched app-server reported a Codex version outside the trusted launcher
 * policy. No thread or turn request was sent on this connection. */
export class CodexRuntimeVersionError extends Error {
  readonly code = 'codex_runtime_version_unsupported';
  constructor(
    readonly observed: string | undefined,
    readonly accepted: readonly string[],
  ) {
    super(`Unsupported Codex runtime version; expected ${accepted.join(' or ')}`);
    this.name = 'CodexRuntimeVersionError';
  }
}

/** Private transport cleanup marker. It carries only the consumed RPC identity;
 * normal aborts, owner revocation and transport closure are different failures. */
export class CodexServerRequestResolvedError extends Error {
  constructor(readonly requestId: string | number) {
    super('Codex server request already resolved');
    this.name = 'CodexServerRequestResolvedError';
  }
}
/** Exact native terminal cancellation, scoped to this client's original RPC. */
export class CodexTurnCompletedError extends Error {
  constructor(
    readonly requestId: string | number,
    readonly threadId: string,
    readonly turnId: string,
  ) {
    super('Codex request belongs to a completed provider turn');
    this.name = 'CodexTurnCompletedError';
    Object.freeze(this);
  }
}

export interface CodexServerRequestContext {
  readonly requestId: string | number;
  /** Private owning-conversation proof for this exact RPC. Only refusals before
   * tool claim/execution qualify; an error class alone cannot prove settlement. */
  readonly registerPreExecutionRefusal?: (error: CodexHostToolRequestError) => void;
  /** Trusted owner fences run synchronously immediately before the RPC reply. */
  readonly registerResponseFence?: (assertCurrent: () => void) => void;
}

export interface CodexLifecycleTransport {
  onNotification(method: string, params: JsonObject): void;
  onRequest(
    method: string,
    params: JsonObject,
    signal: AbortSignal,
    context?: CodexServerRequestContext,
  ): Promise<JsonObject>;
  onClose(error: Error): void;
}

/** The existing admission owner supplies an exclusively owned, new private home
 * and its credential/revocation fence. API account/read reports only an auth
 * mode, so it cannot replace that owner's proof of the selected billing account.
 */
export interface CodexApiBootstrapOptions {
  connection?: ApiHarnessConnection;
  privateHome: string;
  executable: FrozenHostCodexExecutable;
  binding: AccountBinding;
  lifecycle: CodexLifecycleTransport;
  signal: AbortSignal;
  resolveKey(binding: Readonly<AccountBinding>, signal: AbortSignal): Promise<string>;
  assertCurrent(binding: Readonly<AccountBinding>): Promise<void>;
  /** Optional trusted synchronous ownership fence when resolveKey itself checks
   * current credential/controller/rotation authority. Must return undefined.
   * Full asynchronous checks still run after native RPC boundaries. */
  assertCurrentSync?(binding: Readonly<AccountBinding>): void;
  base?: NodeJS.ProcessEnv;
}
interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CodexRequestErrorCategory =
  | NativeRoutingFailure
  | 'thread_state'
  | 'provider_transport'
  | 'context_limit'
  | 'rate_limit'
  | 'authentication'
  | 'invalid_request'
  | 'unknown';

function requestErrorCategory(message: string, method: string): CodexRequestErrorCategory {
  if (method === 'account/read' && Object.hasOwn(nativeRoutingMessages, message))
    return nativeRoutingMessages[message as keyof typeof nativeRoutingMessages];
  if (/(?:active turn|turn.*(?:running|in progress)|thread.*busy)/i.test(message))
    return 'thread_state';
  if (/(?:stream.*disconnect|connection.*(?:closed|lost)|transport)/i.test(message))
    return 'provider_transport';
  if (/context[_ -]length|too many tokens/i.test(message)) return 'context_limit';
  if (/(?:rate limit|too many requests|quota)/i.test(message)) return 'rate_limit';
  if (/(?:unauthenticated|unauthorized|forbidden|credential)/i.test(message))
    return 'authentication';
  if (/(?:invalid (?:params|request)|method not found)/i.test(message)) return 'invalid_request';
  return 'unknown';
}

/** Carries only a bounded failure class and numeric JSON-RPC code. The provider
 * message is inspected in-process but never retained in the Error or logs. */
export class CodexRequestError extends Error {
  constructor(
    readonly method: string,
    readonly category: CodexRequestErrorCategory,
    readonly code?: number,
  ) {
    super('Codex request failed; check configuration and retry');
    this.name = 'CodexRequestError';
  }
}

/** Local transport failures carry only a fixed reason, never a provider frame. */
export class CodexTransportError extends Error {
  constructor(
    readonly category: 'timeout' | 'connection' | 'protocol' | 'environment_pending',
    readonly diagnostic?: {
      reason:
        | 'frame_too_large'
        | 'invalid_json'
        | 'invalid_envelope'
        | 'notification_handler_failed'
        | 'host_tool_admission_timeout'
        | 'host_response_fence_failed'
        | 'reply_provenance_failed'
        | 'child_exit'
        | 'process_error'
        | 'stream_error';
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stream?: 'stdin' | 'stdout' | 'stderr';
      causeCode?: string;
      pendingRequestMethod?: string;
      frameBytes?: number;
      limitBytes?: number;
    },
    options?: ErrorOptions,
  ) {
    super(
      {
        timeout: 'Codex request timed out; retry explicitly',
        connection: 'Codex connection closed',
        protocol: 'Invalid Codex protocol',
        environment_pending:
          'Approved integration environment is pending. No model turn was started.',
      }[category],
      options,
    );
    this.name = 'CodexTransportError';
  }
}

export interface OpenShellCodexOptions {
  sandboxName: string;
  workdir: string;
  appServerCommand?:
    | '/sandbox/run-mitzo-app-server'
    | '/sandbox/run-mitzo-subscription-app-server'
    | '/usr/local/bin/symposium-subscription-app-server';
  cli?: string;
  gateway?: string;
  workspace?: string;
  gatewayEndpoint?: string;
  gatewayInsecure?: boolean;
  cliEnvironment?: OpenShellCliEnvironment;
  /** Required service credentials derived only from verified public profiles.
   * A string requires that name; an alias group requires any one name in it. */
  requiredProviderEnvironment?: readonly (string | readonly string[])[];
  /** Non-secret, reviewed external-service context for managed sandbox tools. */
  connectionEnv?: { JIRA_URL: typeof JIRA_API_ENDPOINT; JIRA_EMAIL: string };
}

/** Build the development transport without forwarding host credentials to the
 * OpenShell CLI. Credential placeholders are attached to the sandbox by its
 * gateway providers; the custom provider deliberately uses inspected HTTPS.
 */
export function openShellSshProcessSpec(
  options: OpenShellCodexOptions,
  remoteCommand: string,
  base: NodeJS.ProcessEnv = process.env,
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(options.sandboxName))
    throw new Error('Invalid OpenShell sandbox name');
  const workdir = posix.resolve(options.workdir);
  if (workdir === '/sandbox/workspaces' || !workdir.startsWith('/sandbox/workspaces/'))
    throw new Error('OpenShell workdir must be inside /sandbox/workspaces');
  const env: Record<string, string> = {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'OPENSHELL_GATEWAY',
    'OPENSHELL_GATEWAY_ENDPOINT',
    'OPENSHELL_GATEWAY_INSECURE',
    'OPENSHELL_WORKSPACE',
  ]) {
    if (base[key]) env[key] = base[key]!;
  }
  const workspace = options.workspace || base.OPENSHELL_WORKSPACE || 'default';
  const gateway = options.gateway || base.OPENSHELL_GATEWAY || 'openshell';
  const cli = options.cli || 'openshell';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(workspace))
    throw new Error('Invalid OpenShell workspace name');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(gateway))
    throw new Error('Invalid OpenShell gateway name');
  if ((cli !== 'openshell' && !isAbsolute(cli)) || !/^[A-Za-z0-9_./+-]+$/.test(cli))
    throw new Error('Invalid OpenShell CLI path');
  if (
    options.gatewayEndpoint &&
    !/^https?:\/\/[A-Za-z0-9.:[\]_-]+(?::\d+)?$/.test(options.gatewayEndpoint)
  )
    throw new Error('Invalid OpenShell gateway endpoint');
  if (!/^\/[A-Za-z0-9_./ -]+$/.test(remoteCommand))
    throw new Error('Invalid OpenShell remote command');
  return openShellSshProcessSpecTrusted(options, remoteCommand, base);
}

/** Builds a remote shell command from argv using POSIX single-quote escaping.
 * This is reserved for internal calls that need to carry opaque identity data;
 * unlike the legacy string API it accepts arbitrary non-NUL argument values. */
export function openShellSshArgvProcessSpec(
  options: OpenShellCodexOptions,
  argv: readonly string[],
  base: NodeJS.ProcessEnv = process.env,
) {
  if (!argv.length || argv.some((value) => !value || value.includes('\0')))
    throw new Error('Invalid OpenShell remote argv');
  return openShellSshProcessSpecTrusted(
    options,
    argv.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(' '),
    base,
  );
}

function openShellSshProcessSpecTrusted(
  options: OpenShellCodexOptions,
  remoteCommand: string,
  base: NodeJS.ProcessEnv,
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(options.sandboxName))
    throw new Error('Invalid OpenShell sandbox name');
  const workdir = posix.resolve(options.workdir);
  if (workdir === '/sandbox/workspaces' || !workdir.startsWith('/sandbox/workspaces/'))
    throw new Error('OpenShell workdir must be inside /sandbox/workspaces');
  const env: Record<string, string> = options.cliEnvironment
    ? validateOpenShellCliEnvironment(options.cliEnvironment)
    : {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'OPENSHELL_GATEWAY',
    'OPENSHELL_GATEWAY_ENDPOINT',
    'OPENSHELL_GATEWAY_INSECURE',
    'OPENSHELL_WORKSPACE',
  ]) {
    if (!options.cliEnvironment && base[key]) env[key] = base[key]!;
  }
  const workspace = options.workspace || base.OPENSHELL_WORKSPACE || 'default';
  const gateway = options.gateway || base.OPENSHELL_GATEWAY || 'openshell';
  const cli = options.cli || 'openshell';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(workspace))
    throw new Error('Invalid OpenShell workspace name');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(gateway))
    throw new Error('Invalid OpenShell gateway name');
  if ((cli !== 'openshell' && !isAbsolute(cli)) || !/^[A-Za-z0-9_./+-]+$/.test(cli))
    throw new Error('Invalid OpenShell CLI path');
  if (
    options.gatewayEndpoint &&
    !/^https?:\/\/[A-Za-z0-9.:[\]_-]+(?::\d+)?$/.test(options.gatewayEndpoint)
  )
    throw new Error('Invalid OpenShell gateway endpoint');
  const proxyCommand = options.gatewayEndpoint
    ? `${cli}${options.gatewayInsecure ? ' --gateway-insecure' : ''} ssh-proxy --server '${options.gatewayEndpoint}'`
    : `${cli} ssh-proxy --gateway-name ${gateway}`;
  return {
    command: 'ssh',
    args: [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'PreferredAuthentications=none',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-o',
      'LogLevel=ERROR',
      '-o',
      `ProxyCommand=${proxyCommand} --name ${options.sandboxName} --workspace ${workspace}`,
      `sandbox@openshell-${options.sandboxName}.${workspace}`,
      connectionCommand(options, remoteCommand),
    ],
    env,
  };
}

function connectionCommand(options: OpenShellCodexOptions, command: string) {
  if (!options.connectionEnv) return command;
  const { JIRA_URL, JIRA_EMAIL } = options.connectionEnv;
  if (
    JIRA_URL !== JIRA_API_ENDPOINT ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(JIRA_EMAIL)
  )
    throw new Error('Invalid managed Jira connection environment');
  // Email syntax permits shell metacharacters, so quote each generated assignment.
  const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  return `env JIRA_URL=${quote(JIRA_URL)} JIRA_EMAIL=${quote(JIRA_EMAIL)} ${command}`;
}

export function openShellCodexProcessSpec(
  options: OpenShellCodexOptions,
  base: NodeJS.ProcessEnv = process.env,
) {
  if (options.appServerCommand === '/usr/local/bin/symposium-subscription-app-server')
    throw new Error('Native ChatGPT launch requires the isolated Symposium controller');
  const required = options.requiredProviderEnvironment ?? [];
  const groups = required.map((value) => (typeof value === 'string' ? [value] : value));
  if (
    groups.length > 64 ||
    groups.some(
      (group) =>
        !Array.isArray(group) ||
        !group.length ||
        group.length > 64 ||
        group.some((key) => typeof key !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(key)),
    ) ||
    new Set(groups.flat()).size > 64
  )
    throw new Error('Invalid required provider environment name');
  const command = options.appServerCommand || '/sandbox/run-mitzo-app-server';
  if (!required.length) return openShellSshProcessSpec(options, command, base);
  // This shell becomes the app-server. Its check never prints or copies values.
  const gate = groups
    .map(
      (group) =>
        [...new Set(group)].map((key) => `test -n "\${${key}:-}"`).join(' || ') + ' || exit 78',
    )
    .join('; ');
  return openShellSshArgvProcessSpec(
    options,
    ['/bin/sh', '-c', `${gate}; exec '${command}'`],
    base,
  );
}

export function terminateOpenShellProcess(
  child: { pid?: number; kill(): unknown },
  killGroup: (pid: number, signal: NodeJS.Signals) => unknown = process.kill,
) {
  if (child.pid)
    try {
      killGroup(-child.pid, 'SIGTERM');
      return true;
    } catch {
      /* Fall back if the process exited before its group was established. */
    }
  return child.kill();
}

/** Explicit login storage; never pass API billing or arbitrary server secrets to Codex. */
export function codexEnvironment(
  credentialRef: string,
  base: NodeJS.ProcessEnv,
): Record<string, string> {
  if (!isAbsolute(credentialRef)) throw new Error('Codex login directory must be absolute');
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (base[key]) env[key] = base[key];
  }
  return { ...env, CODEX_HOME: credentialRef };
}

/** Private stdio transport. It never retries a request with an uncertain outcome. */
export class CodexAppServerClient {
  private sequence = 0;
  private readonly hostAbort = new AbortController();
  // Keep consumed IDs for this transport lifetime: resolved work is never replayed.
  private readonly hostRequests = new Set<string | number>();
  private readonly activeHostRequests = new Map<
    string | number,
    { abort: AbortController; threadId: unknown; turnId: unknown }
  >();
  private readonly lifecycle?: CodexLifecycleTransport;
  private pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private bufferedBytes = 0;
  private closed = false;
  private readonly resourceCloses: Promise<void>[] = [];
  private readonly hostSettlements = new Set<Promise<void>>();
  private resourceDrain?: Promise<void>;
  private closeFailure?: { cause: unknown };
  private checkingHostResponse = false;
  private ready = false;
  private initializing?: Promise<void>;
  private initializationFrame?: JsonObject;
  private environmentLaunch?: { create: () => RpcProcess };
  private readonly launchedExecutable?: string;
  private environmentAttempts = 0;
  private environmentRetryTimer?: ReturnType<typeof setTimeout>;
  private waitingForEnvironment = false;
  private retiredChildren = new WeakSet<RpcProcess>();
  private readonly maxFrameBytes: number;
  private readonly timeoutMs: number;
  private readonly loginOnly: boolean;
  private readonly observeTurnStartWrite?: TurnInputWriteObserver;
  readonly modelProvider?: string;
  private readonly apiProvider?: CodexApiProvider;
  private readonly acceptedRuntimeVersions?: readonly string[];

  constructor(
    private child: RpcProcess,
    options: {
      timeoutMs?: number;
      maxFrameBytes?: number;
      lifecycle?: CodexLifecycleTransport;
      loginOnly?: boolean;
      /** Trusted same-command fresh process launch, before any model turn. */
      environmentLaunch?: { create: () => RpcProcess };
      /** The target of an agentProcessCommand launch, to explain a failed start. */
      launchedExecutable?: string;
      /** Trusted opt-in metadata observer; prepared persistence must succeed before write. */
      observeTurnStartWrite?: TurnInputWriteObserver;
      /** Trusted launcher selection; never read from provider notifications. */
      modelProvider?: string;
      apiProvider?: CodexApiProvider;
      /** Trusted launcher policy: initialize must report one of these versions. */
      acceptedRuntimeVersions?: readonly string[];
    } = {},
  ) {
    this.acceptedRuntimeVersions = options.acceptedRuntimeVersions;
    this.lifecycle = options.lifecycle;
    this.modelProvider = options.modelProvider;
    this.apiProvider = options.apiProvider;
    this.observeTurnStartWrite = options.observeTurnStartWrite;
    this.loginOnly = options.loginOnly ?? false;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxFrameBytes = options.maxFrameBytes ?? CHAT_MAX_NATIVE_FRAME_BYTES;
    this.environmentLaunch = options.environmentLaunch;
    this.launchedExecutable = options.launchedExecutable;
    this.bindChild(child);
  }

  private bindChild(child: RpcProcess) {
    // `exit` and registry removal do not prove stdio/resource retirement. Keep
    // every process generation, including an environment-refresh predecessor.
    this.resourceCloses.push(new Promise<void>((resolve) => child.once('close', resolve)));
    const current = () => child === this.child && !this.retiredChildren.has(child);
    child.stdout.on('data', (chunk: Buffer) => {
      if (current()) this.receive(chunk);
    });
    // Provider diagnostics may contain private paths or credential material.
    child.stderr.resume();
    child.on('error', (error: unknown) => {
      if (current()) this.close(this.processFailure('process_error', error));
    });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (!current() || this.closed) return;
      if (!this.ready && code === 78 && this.environmentLaunch) {
        this.waitingForEnvironment = true;
        if (this.environmentAttempts >= 2) {
          this.close(new CodexTransportError('environment_pending'));
          return;
        }
        this.environmentAttempts++;
        this.retiredChildren.add(child);
        child.kill();
        this.buffer = Buffer.alloc(0);
        this.bufferedBytes = 0;
        // The pinned supervisor polls provider configuration every ten seconds.
        this.environmentRetryTimer = setTimeout(() => {
          this.environmentRetryTimer = undefined;
          if (this.closed) return;
          try {
            this.child = this.environmentLaunch!.create();
            this.bindChild(this.child);
            if (this.initializationFrame) this.write(this.initializationFrame);
          } catch {
            this.close(new CodexTransportError('environment_pending'));
          }
        }, 10_000);
        return;
      }
      const launchFailure =
        !this.ready && this.launchedExecutable
          ? agentLaunchFailure(this.launchedExecutable, code)
          : undefined;
      if (launchFailure) {
        this.close(this.processFailure('process_error', launchFailure));
        return;
      }
      this.close(
        new CodexTransportError('connection', {
          reason: 'child_exit',
          exitCode: Number.isSafeInteger(code) ? code : null,
          signal: signal && Object.hasOwn(osConstants.signals, signal) ? signal : null,
        }),
      );
    });
    for (const stream of ['stdin', 'stdout', 'stderr'] as const)
      child[stream].on('error', (error: unknown) => {
        if (current()) this.close(this.processFailure('stream_error', error, stream));
      });
  }

  private processFailure(
    reason: 'process_error' | 'stream_error',
    error: unknown,
    stream?: 'stdin' | 'stdout' | 'stderr',
  ): CodexTransportError {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return new CodexTransportError('connection', {
      reason,
      ...(stream ? { stream } : {}),
      ...(typeof code === 'string' && Object.hasOwn(osConstants.errno, code)
        ? { causeCode: code }
        : {}),
    });
  }

  static launch(
    credentialRef: string,
    base: NodeJS.ProcessEnv = process.env,
    lifecycle?: CodexLifecycleTransport,
  ) {
    return this.launchHost(credentialRef, base, lifecycle, false);
  }

  /** Metadata only, using the native executable selected by the owning runtime.
   * No lifecycle means this transport cannot start threads or model turns.
   */
  static launchPreflight(
    credentialRef: string,
    executablePath: string,
    base: NodeJS.ProcessEnv = process.env,
  ) {
    if (!isAbsolute(executablePath)) throw new Error('Codex executable must be absolute');
    return this.launchHost(
      credentialRef,
      base,
      undefined,
      false,
      undefined,
      'chatgpt',
      executablePath,
    );
  }

  /** Only the private bootstrap owner supplies this home, after durable effect
   * admission. File-only custody prevents a shared keychain login from replacing
   * the frozen account. The original configured profile remains routing identity.
   */
  static launchIsolated(
    privateHome: string,
    base: NodeJS.ProcessEnv = process.env,
    lifecycle?: CodexLifecycleTransport,
    executable?: FrozenHostCodexExecutable,
  ) {
    if (!(executable instanceof FrozenHostCodexExecutable))
      throw new Error('Host Codex runtime unavailable');
    executable.assertForLoginHome(privateHome);
    executable.assertLaunchCurrent();
    return this.launchHost(privateHome, base, lifecycle, true, executable);
  }
  /** The native owner has revalidated its retained API auth file and key controller. */
  static launchIsolatedApiResume(
    privateHome: string,
    base: NodeJS.ProcessEnv = process.env,
    lifecycle?: CodexLifecycleTransport,
    executable?: FrozenHostCodexExecutable,
    connection?: ApiHarnessConnection,
  ) {
    if (!(executable instanceof FrozenHostCodexExecutable))
      throw new Error('Host Codex runtime unavailable');
    executable.assertForLoginHome(privateHome);
    executable.assertLaunchCurrent();
    return this.launchHost(
      privateHome,
      base,
      lifecycle,
      true,
      executable,
      'api',
      undefined,
      connection,
    );
  }

  /** New-account bootstrap only. Login is private to this operation; the returned
   * transport cannot log in again or switch billing through its public RPC API.
   * The caller retains workspace/command authority and owns subsequent custody,
   * credential renewal and cold continuation. This does not enable a chat route.
   */
  static async launchIsolatedApi(options: CodexApiBootstrapOptions): Promise<{
    client: CodexAppServerClient;
    binding: Readonly<AccountBinding>;
  }> {
    let client: CodexAppServerClient | undefined;
    const { privateHome, executable, signal, lifecycle } = options;
    const assertCurrent = options.assertCurrent.bind(options);
    const assertCurrentSync = options.assertCurrentSync?.bind(options);
    const assertBeforeKey = (binding: Readonly<AccountBinding>) => {
      if (!assertCurrentSync) return assertCurrent(binding);
      const result = assertCurrentSync(binding);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => {});
        throw Error('Synchronous API account ownership check required');
      }
    };
    const resolveKey = options.resolveKey.bind(options);
    const base = { ...(options.base ?? process.env) };
    const onAbort = () => client?.close();
    try {
      const binding = Object.freeze(AccountBindingSchema.parse(options.binding));
      if (binding.provider !== 'openai') throw new Error('API account required');
      // Snapshot and validate before any asynchronous credential access.
      const connection = options.connection
        ? ApiHarnessConnectionSchema.parse(options.connection)
        : undefined;
      apiHarnessConnection(connection);
      signal.throwIfAborted();
      const home = lstatSync(privateHome);
      const assertNewHome = () => {
        const current = lstatSync(privateHome);
        if (
          !isAbsolute(privateHome) ||
          realpathSync(privateHome) !== privateHome ||
          !current.isDirectory() ||
          current.dev !== home.dev ||
          current.ino !== home.ino ||
          (current.mode & 0o077) !== 0 ||
          current.uid !== process.getuid?.() ||
          !(executable instanceof FrozenHostCodexExecutable) ||
          lstatSync(`${privateHome}/auth.json`, { throwIfNoEntry: false }) ||
          lstatSync(`${privateHome}/config.toml`, { throwIfNoEntry: false })
        )
          throw new Error('New private API home required');
        executable.assertForLoginHome(privateHome);
      };
      assertNewHome();
      await assertBeforeKey(binding);
      signal.throwIfAborted();
      const key = await resolveKey(binding, signal);
      signal.throwIfAborted();
      if (typeof key !== 'string' || !key.trim()) throw new Error('API credential required');
      await assertBeforeKey(binding);
      signal.throwIfAborted();
      executable.assertLaunchCurrent();
      assertNewHome();
      client = this.launchHost(
        privateHome,
        base,
        lifecycle,
        true,
        executable,
        'api',
        undefined,
        connection,
      );
      signal.addEventListener('abort', onAbort, { once: true });
      signal.throwIfAborted();
      await client.initialize();
      await assertCurrent(binding);
      signal.throwIfAborted();
      assertNewHome();
      const login = await client.sendRequest('account/login/start', {
        type: 'apiKey',
        apiKey: key,
      });
      signal.throwIfAborted();
      z.object({ type: z.literal('apiKey') }).parse(login);
      const observed = await client.request('account/read', { refreshToken: false });
      z.object({
        account: z.object({ type: z.literal('apiKey') }),
        requiresOpenaiAuth: z.literal(true),
      }).parse(observed);
      await assertCurrent(binding);
      signal.throwIfAborted();
      return { client, binding };
    } catch {
      client?.close();
      // Neither credential-provider errors nor login frames are public diagnostics.
      throw new Error('API Codex authentication unavailable');
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private static launchHost(
    credentialRef: string,
    base: NodeJS.ProcessEnv,
    lifecycle: CodexLifecycleTransport | undefined,
    isolated: boolean,
    executable?: FrozenHostCodexExecutable,
    authentication: 'chatgpt' | 'api' = 'chatgpt',
    preflightExecutable?: string,
    connection?: ApiHarnessConnection,
  ) {
    const provider = authentication === 'api' ? codexApiProvider(connection) : undefined;
    const env = codexEnvironment(credentialRef, base);
    const executablePath = executable?.path ?? preflightExecutable;
    observeLocalCodexSyncPhase('native_version_check', () =>
      assertHostCodexRuntimeVersion(isolated ? env : base, executablePath),
    );
    executable?.assertCurrent();
    const [command, args] = agentProcessCommand(executablePath ?? 'codex', [
      'app-server',
      '--stdio',
      '-c',
      `forced_login_method="${authentication}"`,
      ...Object.entries(provider?.configuration ?? { model_provider: 'openai' }).flatMap(
        ([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`],
      ),
      ...(isolated ? ['-c', 'cli_auth_credentials_store="file"'] : []),
      ...(lifecycle || authentication === 'api'
        ? Object.entries(codexRuntimeOverrides({})).flatMap(([key, value]) => [
            '-c',
            `${key}=${JSON.stringify(value)}`,
          ])
        : []),
    ]);
    return new CodexAppServerClient(
      spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }),
      {
        lifecycle,
        modelProvider: provider?.modelProvider ?? 'openai',
        apiProvider: provider,
        launchedExecutable: executablePath,
      },
    );
  }

  static launchOpenShell(
    options: OpenShellCodexOptions,
    base: NodeJS.ProcessEnv = process.env,
    lifecycle?: CodexLifecycleTransport,
  ) {
    const spec = openShellCodexProcessSpec(options, base);
    const create = () => {
      const child = spawn(spec.command, spec.args, {
        detached: true,
        env: spec.env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const killChild = child.kill.bind(child);
      child.kill = (() =>
        terminateOpenShellProcess({ pid: child.pid, kill: killChild })) as typeof child.kill;
      return child;
    };
    return new CodexAppServerClient(create(), {
      lifecycle,
      acceptedRuntimeVersions: openShellAcceptedCodexVersions(),
      ...(options.requiredProviderEnvironment?.length ? { environmentLaunch: { create } } : {}),
    });
  }

  validateConfiguration(configuration: unknown): void {
    if (this.apiProvider) assertCodexApiProviderConfiguration(configuration, this.apiProvider);
  }

  initialize(): Promise<void> {
    this.initializing ??= this.sendRequest('initialize', {
      clientInfo: { name: 'mitzo', version: applicationVersion },
      capabilities: { experimentalApi: true },
    }).then((result) => {
      if (this.acceptedRuntimeVersions) {
        const observed = codexVersionFromUserAgent(
          result && typeof result === 'object' ? (result as JsonObject).userAgent : undefined,
        );
        if (!observed || !this.acceptedRuntimeVersions.includes(observed)) {
          const error = new CodexRuntimeVersionError(observed, this.acceptedRuntimeVersions);
          createLogger('codex-app-server-client').warn('Codex runtime version refused', {
            stage: 'initialize',
            errorCode: error.code,
            observedVersion: observed ?? null,
            acceptedVersions: this.acceptedRuntimeVersions,
          });
          try {
            this.close(error);
          } catch (cause) {
            // Cleanup failure must not replace the version refusal.
            createLogger('codex-app-server-client').warn('Codex client cleanup failed', {
              stage: 'initialize_cleanup',
              errorCode: 'codex_client_cleanup_failed',
              causeType: cause instanceof Error ? cause.name : typeof cause,
            });
          }
          throw error;
        }
      }
      this.write({ method: 'initialized', params: {} });
      this.ready = true;
      this.waitingForEnvironment = false;
      this.initializationFrame = undefined;
    });
    return this.initializing;
  }

  request(method: string, params: JsonObject): Promise<unknown> {
    if (this.closed) return Promise.reject(new CodexTransportError('connection'));
    if (!this.ready) return Promise.reject(new Error('Codex connection not initialized'));
    const allowed = this.loginOnly
      ? ['account/read', 'account/login/start', 'account/login/cancel']
      : ['account/read', 'model/list'];
    if (this.lifecycle && !this.loginOnly)
      allowed.push(
        'config/read',
        'skills/list',
        'thread/start',
        'thread/resume',
        'thread/unsubscribe',
        'thread/fork',
        'thread/read',
        'thread/turns/list',
        'thread/items/list',
        'turn/start',
        'turn/steer',
        'turn/interrupt',
      );
    if (!allowed.includes(method))
      return Promise.reject(
        new Error(
          this.lifecycle
            ? 'Codex method not supported'
            : 'Codex connection supports preflight only',
        ),
      );
    return this.sendRequest(method, params);
  }

  close(
    error: Error = new CodexTransportError(
      'connection',
      this.checkingHostResponse ? { reason: 'host_response_fence_failed' } : undefined,
    ),
  ) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.environmentRetryTimer);
    this.environmentRetryTimer = undefined;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.bufferedBytes = 0;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.hostAbort.abort();
    this.hostRequests.clear();
    this.activeHostRequests.clear();
    try {
      this.child.kill();
    } catch (cause) {
      this.closeFailure = { cause };
    }
    try {
      this.lifecycle?.onClose(error);
    } catch (cause) {
      this.closeFailure ??= { cause };
    }
    if (this.closeFailure) throw this.closeFailure.cause;
  }

  /** Host-only retirement proof. Never closes or interrupts an active owner.
   * A timed-out/failed drain remains failed for this exact transport on replay. */
  drain(timeoutMs = 5000): Promise<void> {
    if (!this.closed) return Promise.reject(new Error('Transport must be closed before drain'));
    if (this.resourceDrain) return this.resourceDrain;
    this.resourceDrain = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Transport resource drain unconfirmed')),
        timeoutMs,
      );
      Promise.all([...this.resourceCloses, ...this.hostSettlements]).then(
        () => {
          clearTimeout(timer);
          if (this.closeFailure)
            reject(new Error('Transport resource drain failed', this.closeFailure));
          else resolve();
        },
        (cause: unknown) => {
          clearTimeout(timer);
          reject(new Error('Transport resource drain failed', { cause }));
        },
      );
    });
    return this.resourceDrain;
  }

  private sendRequest(method: string, params: JsonObject): Promise<unknown> {
    if (this.closed) return Promise.reject(new CodexTransportError('connection'));
    const id = ++this.sequence;
    // initialize and request's allowlist supply bounded method names. Frames,
    // response bodies and upstream exception text never enter telemetry.
    const span = tracer.startSpan('codex.rpc', {
      attributes: {
        'rpc.system': 'jsonrpc',
        'rpc.method': method,
        'rpc.timeout_ms': this.timeoutMs,
      },
    });
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          this.close(
            new CodexTransportError(this.waitingForEnvironment ? 'environment_pending' : 'timeout'),
          ),
        this.timeoutMs,
      );
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        const frame = { id, method, params };
        if (method === 'initialize') this.initializationFrame = frame;
        this.write(frame);
      } catch {
        this.close();
      }
    }).then(
      (result) => {
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return result;
      },
      (error: unknown) => {
        span.setAttribute(
          'rpc.failure.category',
          error instanceof CodexTransportError || error instanceof CodexRequestError
            ? error.category
            : 'unknown',
        );
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        throw error;
      },
    );
  }

  private write(value: JsonObject) {
    if (this.closed) throw new CodexTransportError('connection');
    const frame = JSON.stringify(value) + '\n';
    if (!this.observeTurnStartWrite || value.method !== 'turn/start') {
      this.child.stdin.write(frame);
      return;
    }
    const metadata = summarizeTurnStartFrame(frame);
    const observe = this.observeTurnStartWrite;
    observe({ ...metadata, boundary: 'prepared' });
    let queued = false;
    let completed = false;
    let failed = false;
    const finish = () => {
      if (!queued || !completed) return;
      try {
        observe({ ...metadata, boundary: failed ? 'write_failed' : 'write_completed' });
      } catch {
        this.close();
      }
    };
    try {
      this.child.stdin.write(frame, (error) => {
        completed = true;
        failed = Boolean(error);
        finish();
        if (error) this.close(this.processFailure('stream_error', error, 'stdin'));
      });
    } catch (error) {
      observe({ ...metadata, boundary: 'write_failed' });
      const failure = this.processFailure('stream_error', error, 'stdin');
      this.close(failure);
      throw failure;
    }
    observe({ ...metadata, boundary: 'write_queued' });
    queued = true;
    finish();
  }

  private handleHostRequest(id: string | number, method: string, params: JsonObject) {
    if (!this.lifecycle) {
      try {
        this.write({ id, error: { code: -32601, message: 'Unsupported Codex request' } });
      } catch {
        this.close();
      }
      return;
    }
    // Repeated requests, including settled requests, cannot repeat a side effect.
    if (this.hostRequests.has(id)) {
      try {
        this.write({ id, error: { code: -32600, message: 'Duplicate Codex request' } });
      } catch {
        this.close();
      }
      return;
    }
    this.hostRequests.add(id);
    const abort = new AbortController();
    const signal = AbortSignal.any([this.hostAbort.signal, abort.signal]);
    this.activeHostRequests.set(id, { abort, threadId: params.threadId, turnId: params.turnId });
    const responseFences: Array<() => void> = [];
    const context: CodexServerRequestContext = Object.freeze({
      requestId: id,
      registerResponseFence: (assertCurrent: () => void) => responseFences.push(assertCurrent),
    });
    const mayReply = () => {
      if (this.closed || signal.aborted) return false;
      // Both success and refusal replies resume provider inference. Keep the
      // same final authority fence and reentrant-close diagnostic for each.
      this.checkingHostResponse = true;
      try {
        for (const assertCurrent of responseFences) {
          const result: unknown = assertCurrent();
          if (result !== undefined) {
            void Promise.resolve(result).catch(() => {});
            throw new CodexTransportError('connection');
          }
        }
      } catch (cause) {
        this.close(
          new CodexTransportError(
            'connection',
            { reason: 'host_response_fence_failed' },
            { cause },
          ),
        );
        return false;
      } finally {
        this.checkingHostResponse = false;
      }
      return !this.closed && !signal.aborted;
    };
    const settlement = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return this.lifecycle!.onRequest(method, params, signal, context);
      })
      .then(
        (result) => {
          if (mayReply()) this.write({ id, result });
        },
        (error: unknown) => {
          // A policy refusal can precede response-fence registration. Returning
          // a generic RPC error would resume inference on the stale sandbox.
          if (findSessionRuntimeError(error)?.code === 'native_policy_changed') {
            this.close(
              new CodexTransportError(
                'connection',
                { reason: 'host_response_fence_failed' },
                { cause: error },
              ),
            );
            return;
          }
          if (!mayReply()) return;
          if (method === 'item/tool/call') {
            const known = error instanceof CodexHostToolRequestError;
            createLogger('codex-app-server-client').warn('Codex host tool request rejected', {
              failureClass: known ? error.category : 'tool_dispatch_failed',
              ...(known && error.diagnosticId ? { diagnosticId: error.diagnosticId } : {}),
            });
            // JSON-RPC errors are collapsed by Codex into "dynamic tool request
            // failed". A failed tool result preserves our bounded diagnostic.
            this.write({
              id,
              result: {
                success: false,
                contentItems: [
                  {
                    type: 'inputText',
                    text: known
                      ? hostToolFailureText(error)
                      : 'Mitzo could not dispatch this tool request. No external action was confirmed. Inspect current state before retrying.',
                  },
                ],
              },
            });
          } else {
            this.write({ id, error: { code: -32603, message: 'Host request failed' } });
          }
        },
      )
      .catch((cause: unknown) =>
        this.close(new CodexTransportError('connection', undefined, { cause })),
      )
      .finally(() => {
        this.activeHostRequests.delete(id);
        this.hostSettlements.delete(settlement);
      });
    this.hostSettlements.add(settlement);
  }

  private receive(chunk: Buffer) {
    let offset = 0;
    while (!this.closed && offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      const frameBytes = this.bufferedBytes + part.length;
      if (frameBytes > this.maxFrameBytes) {
        this.frameFailure('protocol', 'frame_too_large', frameBytes);
        return;
      }
      let frame = part;
      if (this.bufferedBytes || newline === -1) {
        // Grow geometrically, bounded by one frame. Repeated concatenation of
        // a fragmented response copies the entire prefix on every chunk.
        if (this.buffer.length < frameBytes) {
          const capacity = Math.min(
            this.maxFrameBytes,
            Math.max(4096, this.buffer.length * 2, frameBytes),
          );
          const next = Buffer.allocUnsafe(capacity);
          this.buffer.copy(next, 0, 0, this.bufferedBytes);
          this.buffer = next;
        }
        part.copy(this.buffer, this.bufferedBytes);
        this.bufferedBytes = frameBytes;
        if (newline === -1) return;
        frame = this.buffer.subarray(0, frameBytes);
        this.buffer = Buffer.alloc(0);
        this.bufferedBytes = 0;
      }
      offset = end + 1;
      this.receiveFrame(frame);
    }
  }

  private frameFailure(
    category: 'protocol' | 'connection',
    reason: NonNullable<CodexTransportError['diagnostic']>['reason'],
    frameBytes?: number,
  ) {
    const pending = this.pending.size === 1 ? this.pending.values().next().value : undefined;
    this.close(
      new CodexTransportError(category, {
        reason,
        ...(pending ? { pendingRequestMethod: pending.method } : {}),
        ...(reason === 'frame_too_large' ? { frameBytes, limitBytes: this.maxFrameBytes } : {}),
      }),
    );
  }

  private receiveFrame(bytes: Buffer) {
    let frame: unknown;
    try {
      frame = JSON.parse(bytes.toString('utf8'));
    } catch {
      this.frameFailure('protocol', 'invalid_json');
      return;
    }
    const invalid = () => this.frameFailure('protocol', 'invalid_envelope');
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return invalid();
    const message = frame as JsonObject;
    if (typeof message.method === 'string') {
      const params = message.params ?? {};
      if (!params || typeof params !== 'object' || Array.isArray(params)) return invalid();
      if (message.id === undefined) {
        if (message.method === 'turn/completed') {
          const terminal = params as JsonObject;
          const turn = terminal.turn as JsonObject | undefined;
          if (
            typeof terminal.threadId === 'string' &&
            typeof turn?.id === 'string' &&
            ['completed', 'failed', 'interrupted'].includes(String(turn.status))
          ) {
            for (const [id, request] of this.activeHostRequests) {
              if (request.threadId === terminal.threadId && request.turnId === turn.id)
                request.abort.abort(new CodexTurnCompletedError(id, terminal.threadId, turn.id));
            }
          }
        }
        if (message.method === 'serverRequest/resolved') {
          const resolved = params as JsonObject;
          if (typeof resolved.requestId === 'string' || typeof resolved.requestId === 'number') {
            const request = this.activeHostRequests.get(resolved.requestId);
            if (request && request.threadId === resolved.threadId)
              request.abort.abort(new CodexServerRequestResolvedError(resolved.requestId));
          }
        }
        try {
          this.lifecycle?.onNotification(message.method, params as JsonObject);
        } catch {
          this.frameFailure('connection', 'notification_handler_failed');
        }
      } else if (typeof message.id === 'string' || typeof message.id === 'number') {
        this.handleHostRequest(message.id, message.method, params as JsonObject);
      } else invalid();
      return;
    }
    if (typeof message.id !== 'number') return invalid();
    const request = this.pending.get(message.id);
    if (!request) return;
    if (!message.error && !('result' in message)) return invalid();
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) {
      const parsed = z
        .object({ code: z.number().int().optional(), message: z.string().optional() })
        .passthrough()
        .safeParse(message.error);
      request.reject(
        new CodexRequestError(
          request.method,
          requestErrorCategory(parsed.success ? (parsed.data.message ?? '') : '', request.method),
          parsed.success ? parsed.data.code : undefined,
        ),
      );
    } else request.resolve(message.result);
  }
}
