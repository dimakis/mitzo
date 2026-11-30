import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sdkFixtureBoundary } from './fixtures/sdk-query-peer.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';
import {
  claudeCliAvailable,
  claudeCliExecutable,
  offlineAnthropicApi,
} from './fixtures/offline-anthropic-api.js';

// Built-in Agent sub-agents in an owned Claude SDK chat (chat 4db5a298 and its
// workers, 28 Nov 2026). These cases drive the real owned entry, startChat,
// command owner, owned SDK query, query loop and event store against the
// actual bundled Claude Code CLI, which runs real parallel sub-agents and real
// Bash. Only the Anthropic API is a scripted local endpoint: no model is called.

vi.mock('../auth.js', async (original) => ({
  ...(await original<object>()),
  hasPersistentRevocationAuthority: () => true,
}));
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => {
  const actual = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    // The offline CLI writes its history under its own synthetic project
    // directory; the owner verifies the session identity it resumes.
    getSessionInfo: vi.fn(async (sessionId: string, options: { dir: string }) => ({
      sessionId,
      cwd: options.dir,
    })),
  };
});
vi.mock('../mcp-config.js', () => ({ loadMcpServers: () => ({}) }));
vi.mock('../session-index.js', async (original) => ({
  ...(await original<object>()),
  registerSession: vi.fn(),
}));
vi.mock('../prompt-compare.js', () => ({ capturePromptComparison: vi.fn(async () => {}) }));
vi.mock('../auto-rename.js', async (original) => ({
  ...(await original<object>()),
  shouldAutoRename: () => false,
}));
vi.mock('../hook-bridge.js', async (original) => ({
  ...(await original<object>()),
  loadProjectHooks: vi.fn(),
}));

// Each case starts the real CLI, which runs its sub-agents' Bash commands.
vi.setConfig({ testTimeout: 60_000 });
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  resetOfflineUserEnvironment();
  vi.resetModules();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** An owned Claude chat whose CLI launches `agents` parallel Agent sub-agents;
 * each runs `childCommand` once in Bash, then answers. */
async function realCliClaudeChat(agents: number, childCommand: (n: number) => string) {
  const api = await offlineAnthropicApi({ agents, childCommand });
  cleanups.push(api.close);
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mitzo-subagent-cli-')));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'config'), { mode: 0o700 });
  const children: ChildProcess[] = [];
  cleanups.push(() => {
    for (const child of children)
      if (child.pid && child.exitCode === null && child.signalCode === null)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          // ESRCH: already gone. EPERM (macOS): the exited group's leader is
          // being reaped, so the group can no longer be signalled.
          if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
            throw error;
        }
  });
  const { ownedVertexRuntimeFixture } = await import('./fixtures/owned-local-vertex-runtime.js');
  const f = await ownedVertexRuntimeFixture(cleanups, { chatRoute: true });
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  // The SDK's history readers and the offline CLI share one config directory.
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'config'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ boot: { content: '', sources: [] } }))),
  );
  const repositories = await import('../repository-workspace-runtime.js');
  vi.spyOn(repositories, 'getRepositoryWorkspaces').mockReturnValue(f.workspace);
  const library = await import('../agent-library-runtime.js');
  vi.spyOn(library, 'getAgentLibrary').mockReturnValue(f.library);
  const boundary = await import('../credential-sdk-boundary.js');
  vi.spyOn(boundary, 'credentialSdkBoundary').mockReturnValue({
    ...sdkFixtureBoundary(),
    credentialIsolation: true,
    // The real CLI with an offline environment: never the host's provider
    // selection, auth variables or login files.
    spawnClaudeCodeProcess: (input: {
      args: string[];
      cwd?: string;
      env: Record<string, string | undefined>;
    }) => {
      const child = spawn(claudeCliExecutable, input.args, {
        cwd: input.cwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: home,
          CLAUDE_CODE_TMPDIR: home,
          CLAUDE_CONFIG_DIR: join(home, 'config'),
          ANTHROPIC_API_KEY: 'offline-only',
          ANTHROPIC_BASE_URL: api.baseUrl,
          DISABLE_AUTOUPDATER: '1',
          DISABLE_TELEMETRY: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
          // Mitzo's own setting: sub-agents run inside the parent turn.
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: input.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
        },
      });
      children.push(child);
      return child;
    },
  } as never);
  const knowledge = await import('../published-host-knowledge.js');
  const publication = hostKnowledgePublication(f.root, 'a', 'Accepted shared memory');
  cleanups.push(
    knowledge.installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }),
  );
  const chat = await import('../chat.js');
  const entry = await import('../ordinary-local-vertex-entry.js');
  const { ordinaryCodexContinuationStatus } =
    await import('../ordinary-codex-continuation-status.js');
  const permissions = await import('../permissions.js');
  const sessionId = f.reservation.conversationId;
  cleanups.push(async () => {
    chat.registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner?.close();
    chat.registry.dispose();
    chat.eventStore.close();
  });
  const store = chat.eventStore;
  // The attached user answers each approval card once, as on a phone, unless
  // the case holds a card open.
  const prompted: string[] = [];
  const held: string[] = [];
  const approval = { hold: (_tool: string) => false };
  const sent = vi.fn((event: Record<string, unknown>) => {
    if (event.type !== 'permission_request') return;
    prompted.push(String(event.toolName));
    if (approval.hold(String(event.toolName))) return void held.push(String(event.permId));
    queueMicrotask(() =>
      permissions.resolvePending(String(event.permId), 'once', undefined, sessionId),
    );
  });
  const command = (clientMsgId: string, text: string) => ({
    ...f.request,
    clientMsgId,
    payload: { ...f.request.payload, text },
  });
  const operatorConnectionId = f.dependencies.operatorConnectionId;
  /** The first message: a fresh owned runtime. */
  const start = (text: string) =>
    entry.startOwnedLocalVertexCommand(
      { send: sent, isOpen: () => true },
      `client-${f.request.clientMsgId}`,
      {
        command: command(f.request.clientMsgId, text),
        reservation: f.reservation,
        operatorConnectionId,
        ownerConnectionId: 'conn-first',
        ownerAuthSessionId: f.auth.id,
      },
    );
  /** A later message: the live runtime admits it; a released one resumes. */
  const next = (clientMsgId: string, text: string) =>
    chat.registry.findBySessionId(sessionId)
      ? entry.sendOwnedLocalVertexCommand({
          sessionId,
          command: command(clientMsgId, text),
          operatorConnectionId,
        })
      : entry.startOwnedLocalVertexCommand(
          { send: sent, isOpen: () => true },
          `client-${clientMsgId}`,
          {
            command: command(clientMsgId, text),
            reservation: f.reservation,
            operatorConnectionId,
            ownerConnectionId: `conn-${clientMsgId}`,
            ownerAuthSessionId: f.auth.id,
            resume: true,
          },
        );
  const events = (type: string) =>
    store
      .getSessionEvents(sessionId)
      .filter((event) => event.type === type)
      .map((event) => event.payload as Record<string, unknown>);
  const session = () => store.getSession(sessionId);
  /** Every sub-agent has started and asked to run its Bash command. */
  const childrenAtTheirTool = () =>
    vi.waitFor(
      () => {
        expect(events('subagent_start')).toHaveLength(agents);
        expect(prompted.filter((name) => name === 'Bash')).toHaveLength(agents);
      },
      { timeout: 30_000, interval: 25 },
    );
  const terminal = (timeout = 30_000) =>
    vi.waitFor(() => expect(session()?.executionPhase).toBe('TERMINAL'), {
      timeout,
      interval: 25,
    });
  const childOutcomes = () =>
    events('subagent_end')
      .map((end) => [end.parentToolId, end.status])
      .sort();
  /** The next explicit message runs a full turn: the chat stays usable. */
  const nextTurnCompletes = async () => {
    const before = session()?.executionId;
    const requests = api.requests.length;
    expect(ordinaryCodexContinuationStatus(sessionId, f.auth.id)).toEqual({ available: true });
    await expect(next('next-turn', 'A plain follow-up question')).resolves.toMatchObject({
      dispatched: true,
    });
    await vi.waitFor(
      () => {
        expect(session()?.executionId).not.toBe(before);
        expect(session()).toMatchObject({
          executionPhase: 'TERMINAL',
          executionTerminalReason: 'completed',
        });
      },
      { timeout: 30_000, interval: 25 },
    );
    expect(api.requests.length).toBeGreaterThan(requests);
  };
  return {
    f,
    api,
    chat,
    store,
    sessionId,
    sent,
    prompted,
    held,
    approval,
    children,
    permissions,
    start,
    events,
    session,
    childrenAtTheirTool,
    terminal,
    childOutcomes,
    nextTurnCompletes,
    clientId: `client-${f.request.clientMsgId}`,
  };
}

const PARENT = 'OFFLINE-PARENT survey the workspace with three sub-agents';
const allThree = (status: string) => [1, 2, 3].map((n) => [`toolu_offline_agent_${n}`, status]);

it.skipIf(!claudeCliAvailable)(
  'runs three parallel built-in sub-agents to completion and keeps the chat usable',
  async () => {
    const x = await realCliClaudeChat(3, (n) => `sleep 1; ls -1 | head -3; echo child-${n}`);
    await expect(x.start(PARENT)).resolves.toMatchObject({ dispatched: true });
    await x.terminal(45_000);
    expect(x.session()?.executionTerminalReason).toBe('completed');
    expect(x.childOutcomes()).toEqual(allThree('completed'));
    expect(x.events('subagent_start')).toHaveLength(3);
    // The sub-agents ran in parallel: all three asked for their tool before
    // any of them answered.
    const kinds = x.api.requests.map((request) => request.kind);
    expect(kinds.slice(0, 4).sort()).toEqual([
      'child-1-tool',
      'child-2-tool',
      'child-3-tool',
      'parent-launch',
    ]);
    await x.nextTurnCompletes();
  },
);

it.skipIf(!claudeCliAvailable).each([
  ['all are running their tools', false],
  ['one is waiting on its approval card', true],
] as const)(
  'Stop while three sub-agents run and %s stops the turn and cancels every sub-agent',
  async (_label, holdOne) => {
    const x = await realCliClaudeChat(3, (n) => `sleep 20; echo child-${n}`);
    if (holdOne) x.approval.hold = (tool) => tool === 'Bash' && x.held.length === 0;
    await x.start(PARENT);
    await x.childrenAtTheirTool();
    // Answered cards have returned to the CLI; a held card is still open.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(x.held).toHaveLength(holdOne ? 1 : 0);

    x.chat.stopOrdinaryChat(x.clientId);

    await x.terminal();
    // The CLI honoured the interrupt: the turn is stopped, not a runtime
    // failure, and the runtime that ran it stays live for the next message.
    expect(x.session()?.executionTerminalReason).toBe('stopped');
    expect(x.childOutcomes()).toEqual(allThree('cancelled'));
    expect(x.events('error')).toEqual([]);
    expect(x.chat.registry.findBySessionId(x.sessionId)).toBeTruthy();
    // The held card is no longer awaiting the user.
    for (const permId of x.held) expect(x.permissions.hasPending(permId)).toBe(false);
    await x.nextTurnCompletes();
  },
);

it.skipIf(!claudeCliAvailable)(
  'a full disk while sub-agents run does not block the chat once the store is writable again',
  async () => {
    const x = await realCliClaudeChat(3, (n) => `sleep 2; echo child-${n}`);
    x.chat.ordinarySdkSettlementRetry.delaysMs = [200];
    await x.start(PARENT);
    await x.childrenAtTheirTool();
    // The host disk fills: every durable write fails while the sub-agents
    // finish and the CLI returns its result (chat 4db5a298, 28 Nov).
    const full = vi.spyOn(x.store, 'append').mockImplementation(() => {
      throw Error('SQLITE_FULL: database or disk is full');
    });
    await vi.waitFor(() => expect(x.chat.registry.findBySessionId(x.sessionId)).toBeFalsy(), {
      timeout: 30_000,
      interval: 25,
    });
    // Nothing could be recorded: the turn is not settled yet, and the chat
    // says why without blaming its runtime or account configuration.
    expect(x.session()?.executionPhase).not.toBe('TERMINAL');
    const live = x.sent.mock.calls
      .map(([event]) => event as Record<string, unknown>)
      .filter((event) => event.type === 'error')
      .map((event) => String(event.error));
    expect(live).toEqual([expect.stringMatching(/could not record the outcome of this turn/)]);
    expect(live.join('\n')).not.toMatch(/could not start this chat/);

    // Space is freed. The retained settlement retries without a restart.
    full.mockRestore();
    await x.terminal(10_000);
    expect(x.session()?.executionTerminalReason).toBe('interrupted');
    expect(x.events('error')).toEqual([
      expect.objectContaining({
        interruption: expect.objectContaining({ reason: 'runtime_ended' }),
      }),
    ]);
    // The sub-agents' own ends were lost with the refused writes; the
    // settlement ends each one, so none is left showing as working.
    expect(x.childOutcomes()).toEqual(allThree('unavailable'));
    await x.nextTurnCompletes();
  },
);

it.skipIf(!claudeCliAvailable)(
  'a server restart while sub-agents run ends the turn and no sub-agent stays shown as working',
  async () => {
    const x = await realCliClaudeChat(3, (n) => `sleep 20; echo child-${n}`);
    await x.start(PARENT);
    await x.childrenAtTheirTool();
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The server process dies mid-turn: it writes nothing more, and the CLI
    // it owned goes with it.
    const dbPath = join(process.env.REPO_PATH ?? '.', '.mitzo', 'events.db');
    x.store.close();
    process.kill(-x.children[0]!.pid!, 'SIGKILL');
    // The next server process opens the same store and runs startup recovery.
    const { EventStore } = await import('@mitzo/protocol/event-store');
    const restarted = new EventStore(dbPath);
    cleanups.push(() => restarted.close());
    const { recoverAfterRestart } = await import('../restart-interruption.js');
    recoverAfterRestart(restarted);

    expect(restarted.getSession(x.sessionId)).toMatchObject({
      executionPhase: 'TERMINAL',
      executionTerminalReason: 'server_restart',
    });
    expect(restarted.hasUncertainOrdinaryCommand(x.sessionId)).toBe(false);
    // A reopened chat never shows a sub-agent as still working. Its outcome is
    // unavailable, not a confirmed stop: the detached CLI group may outlive
    // the killed server.
    const { replayEventsToMessages } = await import('../conversation-transcript.js');
    const restored = replayEventsToMessages(restarted.getSessionEvents(x.sessionId))
      .flatMap((message) => message.blocks)
      .flatMap((block) => ('subagent' in block && block.subagent ? [block.subagent] : []));
    expect(restored).toHaveLength(3);
    for (const subagent of restored)
      expect(subagent).toMatchObject({
        status: 'unavailable',
        diagnostic: { code: 'claude_child_outcome_unavailable' },
      });
    expect(restored.some((subagent) => 'running' in subagent)).toBe(false);
    // Recovery is idempotent: a second startup adds nothing.
    const events = restarted.getSessionEvents(x.sessionId).length;
    recoverAfterRestart(restarted);
    expect(restarted.getSessionEvents(x.sessionId)).toHaveLength(events);
  },
);
