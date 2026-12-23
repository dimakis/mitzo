import { TerminalSessionMissing, sanitizedProcessCause } from './terminal-errors.js';
import * as pty from 'node-pty';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openShellSshArgvProcessSpec } from './codex-app-server-client.js';
import { TerminalSshApi } from './terminal-ssh-api.js';
import type { OpenShellRuntime } from './openshell-runtime.js';
import type { TerminalBackend, TerminalRecord } from './terminal-service.js';

const execute = promisify(execFile);
function isMissingSession(error: unknown, id: string, namespace: string) {
  if (
    !error ||
    typeof error !== 'object' ||
    !('code' in error) ||
    error.code !== 1 ||
    !('stderr' in error) ||
    typeof error.stderr !== 'string'
  )
    return false;
  const detail = error.stderr.trim();
  return (
    detail.startsWith('no server running on ') ||
    detail === `can't find session: ${id}` ||
    // Once tmux removes its last session, the owned socket may already be gone.
    (detail.startsWith('error connecting to /') &&
      !detail.includes('\n') &&
      detail.endsWith(`/${namespace} (No such file or directory)`))
  );
}
export function safeTerminalEnvironment(base: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ'])
    if (base[key]) env[key] = base[key]!;
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}
type TerminalProcessOperation = 'attach' | 'resume' | 'check' | 'end' | 'scroll' | 'capture';
/** Joined pane text, including tmux history (bounded by its history-limit), without escapes. */
const CAPTURE_ARGS = ['capture-pane', '-p', '-J', '-S', '-'];
/** Upper bound for one captured pane; 2000 history lines of wide output fit comfortably. */
const CAPTURE_MAX_BUFFER = 4 * 1024 * 1024;
interface TerminalSshGrant {
  sandboxId: string;
  proxyUrl: string;
  token: string;
}
export function terminalProcessSpec(
  record: TerminalRecord,
  namespace: string,
  operation: TerminalProcessOperation,
  grant?: TerminalSshGrant,
  hostEnvironment: NodeJS.ProcessEnv = process.env,
  lines: number | null = null,
) {
  if (!/^term-[0-9a-f-]{36}$/.test(record.id) || !/^mitzo-[a-zA-Z0-9_-]+$/.test(namespace))
    throw new Error('Invalid owned terminal selector');
  if (
    operation === 'scroll' &&
    lines !== null &&
    (!Number.isInteger(lines) || !lines || Math.abs(lines) > 100)
  )
    throw Error('Invalid terminal scroll');
  const pane = `=${record.id}:`;
  const scroll =
    lines === null
      ? ['if-shell', '-F', '-t', pane, '#{pane_in_mode}', `send-keys -X -t ${pane} cancel`]
      : [
          'copy-mode',
          '-e',
          '-t',
          pane,
          ';',
          'send-keys',
          '-X',
          '-N',
          String(Math.abs(lines)),
          '-t',
          pane,
          lines < 0 ? 'scroll-up' : 'scroll-down',
        ];
  const args = [
    '-L',
    namespace,
    '-f',
    '/dev/null',
    ...(operation === 'scroll'
      ? scroll
      : operation === 'capture'
        ? [...CAPTURE_ARGS, '-t', pane]
        : operation === 'attach'
          ? [
              'new-session',
              '-A',
              '-s',
              record.id,
              '-c',
              record.cwd,
              ';',
              'set-option',
              '-t',
              record.id,
              'status',
              'off',
            ]
          : [
              operation === 'resume'
                ? 'attach-session'
                : operation === 'check'
                  ? 'has-session'
                  : 'kill-session',
              '-t',
              record.id,
            ]),
  ];
  if (record.kind === 'host')
    return { command: 'tmux', args, env: safeTerminalEnvironment(hostEnvironment) };
  if (!record.target?.runtime?.sandboxId) throw new Error('Sandbox terminal unavailable');
  const runtime = record.target.runtime;
  if (
    !grant ||
    grant.sandboxId !== runtime.sandboxId ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(grant.sandboxId) ||
    !/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(grant.token)
  )
    throw Error('Pinned terminal SSH grant unavailable');
  const proxy = new URL(grant.proxyUrl);
  if (
    proxy.protocol !== 'https:' ||
    proxy.username ||
    proxy.password ||
    proxy.search ||
    proxy.hash ||
    proxy.pathname !== '/proxy/connect'
  )
    throw Error('Pinned terminal SSH gateway unavailable');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const spec = openShellSshArgvProcessSpec(runtime, ['tmux', ...args]);
  const proxyCommand = `ProxyCommand=${quote(runtime.cli || 'openshell')} ssh-proxy --gateway ${quote(grant.proxyUrl)} --sandbox-id ${quote(grant.sandboxId)} --token ${quote(grant.token)} --workspace ${quote(runtime.workspace || 'default')}`;
  spec.args = spec.args.map((value) => (value.startsWith('ProxyCommand=') ? proxyCommand : value));
  return {
    ...spec,
    args: spec.args.map((value) =>
      value === '-T' && (operation === 'attach' || operation === 'resume') ? '-tt' : value,
    ),
    env: { ...spec.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  };
}
export class TmuxTerminalBackend implements TerminalBackend {
  private gateways = new Map<string, TerminalSshApi>();
  constructor(
    private namespace: string,
    private hostEnvironment: NodeJS.ProcessEnv = process.env,
  ) {}
  private async spec(
    record: TerminalRecord,
    operation: TerminalProcessOperation,
    lines: number | null = null,
  ) {
    if (record.kind === 'host')
      return terminalProcessSpec(
        record,
        this.namespace,
        operation,
        undefined,
        this.hostEnvironment,
        lines,
      );
    const runtime = record.target?.runtime as
      (OpenShellRuntime & { sandboxId: string }) | undefined;
    if (!runtime?.sandboxId) throw Error('Sandbox terminal unavailable');
    const home = runtime.cliEnvironment?.HOME;
    if (!home) throw Error('Private terminal gateway environment unavailable');
    const key = JSON.stringify([home, runtime.gateway, runtime.gatewayEndpoint, runtime.workspace]);
    let gateway = this.gateways.get(key);
    if (!gateway) {
      gateway = new TerminalSshApi({
        home,
        gateway: runtime.gateway || 'openshell',
        endpoint: runtime.gatewayEndpoint,
        workspace: runtime.workspace || 'default',
        protocol: 'openshell-v1',
      });
      this.gateways.set(key, gateway);
    }
    const grant = await gateway.createTerminalSsh(runtime.sandboxId, AbortSignal.timeout(15000));
    return terminalProcessSpec(
      record,
      this.namespace,
      operation,
      grant,
      this.hostEnvironment,
      lines,
    );
  }
  private async checkSession(record: TerminalRecord) {
    const check = await this.spec(record, 'check');
    try {
      await execute(check.command, check.args, {
        env: check.env,
        timeout: 15000,
        maxBuffer: 64 * 1024,
      });
    } catch (error) {
      if (isMissingSession(error, record.id, this.namespace)) throw new TerminalSessionMissing();
      // Process errors include SSH proxy arguments and their short-lived grant token;
      // retain only the sanitized code/exit status for diagnostics.
      // eslint-disable-next-line preserve-caught-error -- deliberately sanitized cause
      throw Error('Terminal transport unavailable', { cause: sanitizedProcessCause(error) });
    }
  }
  async start(
    record: TerminalRecord,
    resume: boolean,
    callbacks: { data(data: string): void; exit(reason?: 'disconnected'): void },
  ) {
    if (resume) await this.checkSession(record);
    const spec = await this.spec(record, resume ? 'resume' : 'attach');
    const process = pty.spawn(spec.command, spec.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: record.kind === 'host' ? record.cwd : undefined,
      env: spec.env,
    });
    let detached = false;
    const data = process.onData((value) => {
      if (!detached) callbacks.data(value);
    });
    const exit = process.onExit(() => {
      if (detached) return;
      void this.checkSession(record).then(
        () => {
          if (!detached) callbacks.exit('disconnected');
        },
        (error) => {
          if (!detached)
            callbacks.exit(error instanceof TerminalSessionMissing ? undefined : 'disconnected');
        },
      );
    });
    // A reattached tmux pane may still be in history mode from the prior client.
    let browsing = resume;
    let scrollQueue = Promise.resolve();
    const scroll = (lines: number | null, authorize: () => void, signal?: AbortSignal) => {
      const operation = scrollQueue.then(async () => {
        if (detached) throw Error('Terminal disconnected');
        authorize();
        if (lines === null && !browsing) return;
        const spec = await this.spec(record, 'scroll', lines);
        authorize();
        if (detached) throw Error('Terminal disconnected');
        // Mark before dispatch: a failed/aborted transport may already have entered copy mode.
        browsing = true;
        try {
          await execute(spec.command, spec.args, {
            env: spec.env,
            timeout: 15000,
            maxBuffer: 65536,
            signal,
          });
          if (lines === null) browsing = false;
        } catch {
          throw Error('Terminal history unavailable');
        }
      });
      scrollQueue = operation.catch(() => {});
      return operation;
    };
    const capture = async (authorize: () => void, signal?: AbortSignal) => {
      if (detached) throw Error('Terminal disconnected');
      authorize();
      const spec = await this.spec(record, 'capture');
      authorize();
      if (detached) throw Error('Terminal disconnected');
      try {
        const { stdout } = await execute(spec.command, spec.args, {
          env: spec.env,
          timeout: 15000,
          maxBuffer: CAPTURE_MAX_BUFFER,
          signal,
        });
        return stdout;
      } catch (error) {
        // Process errors include SSH proxy arguments and their short-lived grant token.
        // eslint-disable-next-line preserve-caught-error -- deliberately sanitized cause
        throw Error('Terminal output unavailable', { cause: sanitizedProcessCause(error) });
      }
    };
    return {
      scroll,
      capture,
      write: (value: string) => process.write(value),
      resize: (cols: number, rows: number) => process.resize(cols, rows),
      detach: () => {
        detached = true;
        data.dispose();
        exit.dispose();
        try {
          process.kill();
        } catch {
          /* The tmux client may already have exited. */
        }
      },
    };
  }
  async end(record: TerminalRecord) {
    const spec = await this.spec(record, 'end');
    try {
      await execute(spec.command, spec.args, {
        env: spec.env,
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      });
    } catch (error) {
      if (isMissingSession(error, record.id, this.namespace)) return;
      // Process failures may include a short-lived SSH grant in their arguments.
      // eslint-disable-next-line preserve-caught-error -- deliberately sanitized cause
      throw Error('Terminal cleanup unavailable', { cause: sanitizedProcessCause(error) });
    }
  }
}
