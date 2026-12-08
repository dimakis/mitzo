import { retainCallbackOutcome } from './turn-callbacks.js';
import { createHash } from 'node:crypto';
import { observeOperationAsync } from './operation-observation.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runBoundedToolCleanup, type ToolDefinition, type ToolGuardPolicy } from '@mitzo/harness';
import type { McpServerConfig } from './mcp-config.js';
import { normalizeMcpToolResult } from './codex-tool-result.js';
import { CodexToolFailure, codexToolFailureResult } from './codex-tool-failure.js';
import { createLogger } from './logger.js';
import {
  annotateMcpSourceFailure,
  catalogPolicyFailure,
  isMcpTimeout,
  runtimeFailureDiagnostics,
} from './runtime-failure-diagnostics.js';
import {
  mcpStdioEnvironment,
  snapshotMcpEnvironment,
  type McpLaunchEnvironment,
} from './mcp-launch-environment.js';
type Input = Record<string, unknown>;
/** Preserve the original operation failure even when closing its MCP resources fails. */
export async function closeMcpAfterFailure(
  peer: { close(): Promise<void> },
  primary: unknown,
): Promise<never> {
  try {
    await peer.close();
  } catch (cleanupError) {
    throw new AggregateError([cleanupError], 'MCP operation and cleanup failed', {
      // eslint-disable-next-line preserve-caught-error -- The cleanup error is retained in errors; primary remains the cause.
      cause: primary,
    });
  }
  throw primary;
}
interface Connection {
  listTools(cursor?: string): Promise<{
    tools: { name: string; description?: string; inputSchema: Input }[];
    nextCursor?: string;
  }>;
  callTool(
    params: { name: string; arguments: Input },
    signal: AbortSignal,
  ): Promise<{ content?: unknown; isError?: boolean }>;
  close(): Promise<void>;
}
export interface McpToolsOptions {
  /** Trusted host policy; never a tool argument or peer descriptor. */
  toolGuardPolicy?: Readonly<ToolGuardPolicy>;
  projectTextOutput?: (wire: string, text: string) => string;
  assertRuntimeCurrent?: () => void;
  cwd: string;
  /** Private receipt-owned launch directory for an admitted source. */
  cwdForSource?: (server: string) => string;
  env: McpLaunchEnvironment;
  signal: AbortSignal;
  connect?: (config: McpServerConfig, options: McpToolsOptions) => Promise<Connection>;
  /** Discovery-only degradation: a source whose launch, initialize or listing
   * fails is reported in `unavailable` and omitted, rather than failing every
   * other source. Host policy limits, cancellation and authority loss still fail. */
  isolateSourceFailures?: boolean;
}
/** One configured source that discovery omitted. `server` is the operator's own
 * configured source name; peer error text is never retained. */
export interface UnavailableMcpSource {
  server: string;
  sourceId: string;
  stage: 'connect' | 'list_tools';
  reason: 'timeout' | 'failed';
}
export function mcpSourceId(server: string): string {
  return createHash('sha256').update(server).digest('hex').slice(0, 16);
}
interface StartupSource {
  index: number;
  id: string;
}
function mcpSourceAttributes(source: StartupSource) {
  return { 'mcp.source.index': source.index, 'mcp.source.id': source.id, 'mcp.transport': 'stdio' };
}
async function connect(
  config: McpServerConfig,
  options: McpToolsOptions,
  source: StartupSource,
): Promise<Connection> {
  options.signal.throwIfAborted();
  options.assertRuntimeCurrent?.();
  const client = new Client({ name: 'mitzo-codex', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: config.command,
    args: config.args,
    cwd: options.cwd,
    env: config.librarySourceId
      ? mcpStdioEnvironment(options.env, config.env)
      : ({ ...options.env, ...config.env } as Record<string, string>),
    stderr: 'pipe',
  });
  // The SDK starts the transport during connect; observe that exact invocation once.
  const startTransport = transport.start.bind(transport);
  transport.start = () => observeMcpStartup('spawn', source, startTransport);
  try {
    options.signal.throwIfAborted();
    options.assertRuntimeCurrent?.();
    await observeMcpStartup('initialize', source, () =>
      client.connect(transport, { signal: options.signal, timeout: 15000 }),
    );
    options.signal.throwIfAborted();
    options.assertRuntimeCurrent?.();
    transport.stderr?.on('data', () => {});
  } catch (error) {
    createLogger('mcp').warn('MCP connection failed', {
      code: 'mcp_connection_failed',
      stage: 'initialize',
      sourceId: source.id,
      // Distinguish owner cancellation from a peer failure. The MCP SDK rewraps
      // an abort reason without a cause, so report this connector's own signal.
      cancelled: options.signal.aborted,
      ...runtimeFailureDiagnostics(options.signal.aborted ? options.signal.reason : error),
    });
    try {
      await runBoundedToolCleanup(() => client.close(), options.toolGuardPolicy?.cleanupMs);
    } catch (cleanupError) {
      createLogger('mcp').warn('MCP connection cleanup failed', {
        code: 'mcp_cleanup_failed',
        stage: 'initialize',
        sourceId: source.id,
      });
      throw new AggregateError([cleanupError], 'MCP connection and cleanup failed', {
        // eslint-disable-next-line preserve-caught-error -- Keep the primary cause and retain cleanup separately in errors.
        cause: error,
      });
    }
    throw new Error('MCP connection failed', { cause: error });
  }
  return {
    listTools: (cursor) =>
      client.listTools(cursor ? { cursor } : undefined, { signal: options.signal, timeout: 15000 }),
    callTool: async (params, signal) => {
      const result = await client.callTool(params, undefined, { signal, timeout: 60000 });
      return { content: result.content, isError: result.isError === true };
    },
    close: () => client.close(),
  };
}
interface McpSessionGrant {
  sessionGrantKey: string;
  sessionGrantDescription: string;
}
type Permission = (
  name: string,
  input: Input,
  signal: AbortSignal,
  grant?: McpSessionGrant,
) => Promise<{
  behavior: 'allow' | 'deny';
  updatedInput?: Input;
  message?: string;
  failure?: import('@mitzo/protocol').ToolFailure;
}>;
export function mcpWireName(canonical: string): string {
  const identity = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return `mitzo_mcp_${identity}`;
}
export function mcpToolOutputScope(
  config: McpServerConfig,
  options: Pick<McpToolsOptions, 'cwd' | 'env'>,
  descriptor: Input,
): string {
  const launchIdentity = JSON.stringify({
    command: config.command,
    args: config.args,
    cwd: options.cwd,
    sourceId: config.librarySourceId,
    env: config.librarySourceId
      ? mcpStdioEnvironment(options.env, config.env)
      : snapshotMcpEnvironment(options.env, config.env),
  });
  return createHash('sha256')
    .update(launchIdentity)
    .update(JSON.stringify(descriptor))
    .digest('hex');
}
/** Bounded phase/index metadata only; provider errors can contain credentials. */
async function observeMcpStartup<T>(
  phase: 'connect' | 'spawn' | 'initialize' | 'list_tools',
  source: StartupSource,
  work: () => Promise<T>,
): Promise<T> {
  return observeOperationAsync(`mcp.startup.${phase}`, work, mcpSourceAttributes(source));
}
/** Owns configured MCP clients; all calls pass the same host permission boundary as native tools. */
export async function connectCodexMcpTools(
  configs: Record<string, McpServerConfig>,
  options: McpToolsOptions,
) {
  const peers: Connection[] = [];
  const mapping = new Map<
    string,
    { peer: Connection; name: string; canonical: string; grant?: McpSessionGrant }
  >();
  const outputScopes = new Map<string, string>();
  const definitions: ToolDefinition[] = [];
  const discovered: {
    server: string;
    tool: string;
    definition: ToolDefinition;
    descriptor: Input;
  }[] = [];
  const unavailable: UnavailableMcpSource[] = [];
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const peerShutdowns = new WeakMap<Connection, Promise<void>>();
  const peerSources = new WeakMap<Connection, StartupSource>();
  const activePeerShutdowns = new Set<Promise<void>>();
  let shutdownDeadline: number | undefined;
  const closePeer = (peer: Connection): Promise<void> => {
    let pending = peerShutdowns.get(peer);
    if (!pending) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      pending = new Promise<void>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      peerShutdowns.set(peer, pending);
      activePeerShutdowns.add(pending);
      const settled = () => activePeerShutdowns.delete(pending!);
      void pending.then(settled, settled);
      // Retire the transport immediately, while retaining its actual shutdown
      // promise and at-most-once ownership for concurrent/late cleanup.
      try {
        const remaining =
          shutdownDeadline === undefined
            ? options.toolGuardPolicy?.cleanupMs
            : Math.max(1, shutdownDeadline - performance.now());
        void observeOperationAsync(
          'mcp.shutdown',
          () => runBoundedToolCleanup(() => peer.close(), remaining),
          peerSources.has(peer) ? mcpSourceAttributes(peerSources.get(peer)!) : {},
        ).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    }
    return pending;
  };
  let cancelStartup: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    cancelStartup = () => reject(Error('MCP initialization cancelled'));
  });
  let closed = false;
  let shutdown: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (shutdown) return shutdown;
    closed = true;
    shutdownDeadline = performance.now() + (options.toolGuardPolicy?.cleanupMs ?? 10_000);
    cancelStartup?.();
    cancelStartup = undefined;
    lifetime.abort(Error('MCP clients closed'));
    options.signal.removeEventListener('abort', onAbort);
    shutdown = (async () => {
      const results = await Promise.allSettled(peers.map(closePeer));
      // A pending connector can finish while shutdown awaits an acquired peer.
      // Include its real close if it arrives before this drain has completed.
      while (activePeerShutdowns.size)
        results.push(...(await Promise.allSettled([...activePeerShutdowns])));
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length) {
        createLogger('mcp').warn('MCP cleanup failed', {
          code: 'mcp_cleanup_failed',
          stage: 'shutdown',
          count: failures.length,
        });
        throw new AggregateError(
          failures.map((result) => result.reason),
          'MCP cleanup failed',
        );
      }
    })();
    return shutdown;
  };
  const onAbort = () => {
    void close().catch(() => {
      /* Shutdown reports the failure; explicit close retains its rejected receipt. */
    });
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    // Servers have independent transports. Merge their catalogs in configured
    // order after concurrent discovery, retaining the same wire identities.
    const wireNames = new Set<string>();
    let catalogCount = 0;
    let catalogBytes = 2; // JSON array brackets; include commas below.
    const discovery = Promise.all(
      Object.entries(configs).map(async ([server, config], sourceIndex) => {
        const source = { index: sourceIndex, id: mcpSourceId(server) };
        if (config.execution === 'sandbox') return [];
        // Only a failure inside this source's own I/O is attributable to it.
        let ioStage: UnavailableMcpSource['stage'] | undefined;
        let acquired: Connection | undefined;
        let reservedBytes = 0;
        let reservedCount = 0;
        const reservedWires: string[] = [];
        try {
          return await discoverSource();
        } catch (error) {
          const stage = ioStage;
          const reason = isMcpTimeout(error) ? 'timeout' : 'failed';
          if (stage) annotateMcpSourceFailure(error, { sourceId: source.id, stage, reason });
          if (!options.isolateSourceFailures || !stage || closed || signal.aborted) throw error;
          // The connector also rechecks runtime authority. Authority or ownership
          // loss is never a source outage: fail the whole discovery instead.
          // The authority error itself is rethrown so it keeps its classification.
          options.assertRuntimeCurrent?.();
          // Release this source's reservations so the omitted catalog grants nothing.
          catalogBytes -= reservedBytes;
          catalogCount -= reservedCount;
          for (const wire of reservedWires) wireNames.delete(wire);
          createLogger('mcp').warn('MCP source unavailable; continuing without it', {
            code: 'mcp_source_unavailable',
            stage,
            sourceId: source.id,
            reason,
            ...runtimeFailureDiagnostics(error),
          });
          if (acquired) {
            await closePeer(acquired).catch((cleanupError: unknown) => {
              createLogger('mcp').warn('MCP source cleanup failed', {
                code: 'mcp_cleanup_failed',
                stage,
                sourceId: source.id,
                ...runtimeFailureDiagnostics(cleanupError),
              });
            });
            // Its shutdown is settled and reported; a later close() of the
            // healthy sources must not rethrow this omitted source's cleanup.
            const index = peers.indexOf(acquired);
            if (index >= 0) peers.splice(index, 1);
          }
          unavailable.push({ server, sourceId: source.id, stage, reason });
          return [];
        }
        async function discoverSource() {
          signal.throwIfAborted();
          options.assertRuntimeCurrent?.();
          const peerOptions: McpToolsOptions = {
            ...options,
            signal,
            env: snapshotMcpEnvironment(options.env),
            cwd: options.cwdForSource?.(server) ?? options.cwd,
          };
          ioStage = 'connect';
          const peer = await observeMcpStartup('connect', source, () =>
            options.connect
              ? options.connect(config, peerOptions)
              : connect(config, peerOptions, source),
          );
          ioStage = undefined;
          acquired = peer;
          peerSources.set(peer, source);
          peers.push(peer);
          if (closed) {
            await closePeer(peer);
            throw new Error('MCP initialization cancelled');
          }
          signal.throwIfAborted();
          options.assertRuntimeCurrent?.();
          const catalog: Array<{
            wire: string;
            canonical: string;
            outputScope: string;
            peer: Connection;
            discovery: (typeof discovered)[number];
            grant?: McpSessionGrant;
          }> = [];
          let cursor: string | undefined;
          const seen = new Set<string>();
          let pages = 0;
          do {
            signal.throwIfAborted();
            options.assertRuntimeCurrent?.();
            if (++pages > 100) throw catalogPolicyFailure('MCP pagination limit exceeded');
            ioStage = 'list_tools';
            const page = await observeMcpStartup('list_tools', source, () =>
              peer.listTools(cursor),
            );
            ioStage = undefined;
            signal.throwIfAborted();
            options.assertRuntimeCurrent?.();
            for (const received of page.tools) {
              // A received descriptor is a snapshot. Other concurrent peers must
              // never be able to mutate its definition after the custody check.
              const tool = JSON.parse(JSON.stringify(received)) as typeof received;
              const canonical = `mcp__${server}__${tool.name}`;
              const wire = mcpWireName(
                config.librarySourceId
                  ? JSON.stringify([config.librarySourceId, tool.name])
                  : canonical,
              );
              if (wireNames.has(wire)) throw catalogPolicyFailure('Duplicate MCP tool');
              wireNames.add(wire);
              reservedWires.push(wire);
              const discovery = {
                server,
                tool: tool.name,
                definition: {
                  name: wire,
                  description: `${canonical}: ${tool.description ?? 'Configured MCP tool'}`,
                  input_schema: tool.inputSchema,
                },
                descriptor: JSON.parse(JSON.stringify(tool)) as Input,
              };
              // Reserve the aggregate budget while results arrive, rather than
              // allowing each concurrent source its own full catalog allowance.
              const bytes = Buffer.byteLength(JSON.stringify(discovery)) + (catalogCount ? 1 : 0);
              catalogBytes += bytes;
              reservedBytes += bytes;
              if (catalogBytes > 1048576) throw catalogPolicyFailure('MCP definitions too large');
              catalogCount++;
              reservedCount++;
              if (catalogCount > 1000) throw catalogPolicyFailure('MCP tool catalog too large');
              catalog.push({
                wire,
                canonical,
                outputScope: mcpToolOutputScope(config, peerOptions, tool),
                peer,
                discovery,
                grant: config.librarySourceId
                  ? {
                      sessionGrantKey: `configured-mcp:${JSON.stringify([config.librarySourceId, tool.name])}`,
                      sessionGrantDescription: `Session allowance covers only ${tool.name} from ${server} until the session ends.`,
                    }
                  : undefined,
              });
            }
            cursor = page.nextCursor;
            if (cursor && seen.has(cursor)) throw catalogPolicyFailure('Repeated MCP cursor');
            if (cursor) seen.add(cursor);
          } while (cursor);
          return catalog;
        }
      }),
    );
    const catalogs = await Promise.race([discovery, interrupted]);
    cancelStartup = undefined;
    for (const catalog of catalogs) {
      for (const { wire, canonical, outputScope, peer, discovery, grant } of catalog) {
        outputScopes.set(wire, outputScope);
        mapping.set(wire, { peer, name: discovery.tool, canonical, grant });
        definitions.push(discovery.definition);
        discovered.push(discovery);
      }
    }
    // Preserve the final bound even if a peer retained and mutated an earlier
    // schema object while another source's asynchronous discovery was pending.
    if (Buffer.byteLength(JSON.stringify(discovered)) > 1048576)
      throw catalogPolicyFailure('MCP definitions too large');
    options.signal.throwIfAborted();
    options.assertRuntimeCurrent?.();
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([cleanupError], 'MCP initialization and cleanup failed', {
        // eslint-disable-next-line preserve-caught-error -- Keep the primary cause and retain cleanup separately in errors.
        cause: error,
      });
    }
    throw new Error('MCP initialization failed. Check configured servers and retry.', {
      cause: error,
    });
  }
  // Configured order, independent of which concurrent source failed first.
  unavailable.sort(
    (a, b) => Object.keys(configs).indexOf(a.server) - Object.keys(configs).indexOf(b.server),
  );
  return {
    definitions,
    discovered,
    unavailable,
    displayName: (wire: string) => mapping.get(wire)?.canonical ?? wire,
    outputScope(wire: string): string {
      options.signal.throwIfAborted();
      options.assertRuntimeCurrent?.();
      if (closed || !mapping.has(wire)) throw new CodexToolFailure('stale_owner');
      return outputScopes.get(wire)!;
    },
    assertToolCurrent(wire: string) {
      options.signal.throwIfAborted();
      options.assertRuntimeCurrent?.();
      if (closed || !mapping.has(wire)) throw new CodexToolFailure('stale_owner');
    },
    close,
    async execute(wire: string, input: Input, permission: Permission, signal: AbortSignal) {
      const tool = mapping.get(wire);
      if (!tool) throw new CodexToolFailure('invalid_input');
      if (closed) throw new CodexToolFailure('stale_owner');
      signal.throwIfAborted();
      // Skill policy and user-facing identity retain the existing canonical name.
      // Only retained approval scope uses the source/tool-specific grant key.
      const decision = tool.grant
        ? await permission(tool.canonical, input, signal, tool.grant)
        : await permission(tool.canonical, input, signal);
      signal.throwIfAborted();
      if (decision.behavior !== 'allow') {
        const code =
          decision.failure?.code === 'approval_expired'
            ? 'approval_expired'
            : decision.message === 'Session taken over by another device'
              ? 'stale_owner'
              : decision.message === 'User denied' ||
                  decision.message === 'Tool not allowed by active skill policy'
                ? 'permission_denied'
                : 'approval_unavailable';
        const failure = codexToolFailureResult(
          new CodexToolFailure(
            code,
            code === 'approval_expired'
              ? {
                  stage: 'tool_execution',
                  phase: 'approval',
                  reason: 'approval_expired',
                  effectStatus: 'not_started',
                }
              : undefined,
          ),
          false,
        );
        // Preserve the permission owner's existing public reason, never an executor exception.
        return retainCallbackOutcome(
          {
            ...failure,
            content: JSON.stringify({
              ...JSON.parse(failure.content),
              reason: decision.message ?? 'Execution was not approved',
            }),
          },
          'settled',
        );
      }
      options.assertRuntimeCurrent?.();
      const result = await tool.peer.callTool(
        { name: tool.name, arguments: decision.updatedInput ?? input },
        signal,
      );
      signal.throwIfAborted();
      options.assertRuntimeCurrent?.();
      if (closed) throw new Error('MCP clients closed');
      return normalizeMcpToolResult(
        result.content,
        !!result.isError,
        options.projectTextOutput ? (text) => options.projectTextOutput!(wire, text) : undefined,
      );
    },
  };
}
