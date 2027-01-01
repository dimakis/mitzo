import { chmodSync, cpSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../async-queue.js';
import { sdkFixtureBoundary, sdkInputReplay, sdkQueryPeer } from './fixtures/sdk-query-peer.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';
import { setDeviceShift } from './fixtures/renumbered-volume.js';

// 31 Dec 2026: the Mac restarted and every existing Local Mac Claude chat was
// refused with "The original runtime custody is unavailable". These cases run
// one turn, restart the server on a volume with another device number, and send
// the next message through the real continuation status, owned entry, command
// owner, SDK authority and query loop against an offline SDK protocol peer.

vi.mock('node:fs', async (original) =>
  (await import('./fixtures/renumbered-volume.js')).renumberedFs(await original()),
);
vi.mock('node:fs/promises', async (original) =>
  (await import('./fixtures/renumbered-volume.js')).renumberedFsPromises(await original()),
);
const refusalLog = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) =>
      module === 'resume-refusal' ? { warn: refusalLog } : actual.createLogger(module),
  };
});
vi.mock('../auth.js', async (original) => ({
  ...(await original<object>()),
  hasPersistentRevocationAuthority: () => true,
}));
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<object>()),
  query: vi.fn(),
  getSessionInfo: vi.fn(async (sessionId: string, options: { dir: string }) => ({
    sessionId,
    cwd: options.dir,
  })),
  getSessionMessages: vi.fn(async () => [{ uuid: 'retained-input' }]),
}));
vi.mock('../claude-account-history.js', () => ({
  readClaudeAccountHistory: vi.fn(async (sessionId: string, cwd: string) => ({
    info: { sessionId, cwd },
    messages: [{ type: 'user', uuid: 'retained-input' }],
  })),
}));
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

// Each case builds a real repository workspace and runs two server processes.
vi.setConfig({ testTimeout: 120_000 });
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  resetOfflineUserEnvironment();
  refusalLog.mockClear();
  vi.resetModules();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setDeviceShift(() => 0);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Personal sign-in checks use the fixture's installed binary on every host OS,
 * and never run it. */
async function offlineSignIn() {
  const custody = await import('../claude-subscription-custody.js');
  const capture = custody.ClaudeSubscriptionCustody.capture;
  vi.spyOn(custody.ClaudeSubscriptionCustody, 'capture').mockImplementation((env) =>
    capture(env, custody.claudeSdkInstallation.executable()!),
  );
  vi.spyOn(custody.ClaudeSubscriptionCustody.prototype, 'verify').mockResolvedValue();
  return custody.claudeSdkInstallation;
}
type Peer = { events: AsyncQueue<Record<string, unknown>>; inputs: SDKUserMessage[] };
/** A chat whose first turn completed while the volume had its earlier number. */
async function chatBeforeRestart({
  personal,
  linked,
  prepared = linked,
}: {
  personal: boolean;
  linked: boolean;
  prepared?: boolean;
}) {
  setDeviceShift(() => 0);
  await offlineSignIn();
  const { ownedVertexRuntimeFixture } = await import('./fixtures/owned-local-vertex-runtime.js');
  const f = await ownedVertexRuntimeFixture(cleanups, {
    personal,
    chatRoute: true,
    localRepository: linked,
    // The prepared proof digests the credential identity, device included.
    ordinaryPreparation: prepared,
    preparedClone: prepared && !linked,
  });
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ boot: { content: '', sources: [] } }))),
  );
  const publication = hostKnowledgePublication(f.root, 'a', 'Accepted shared memory');
  const sessionId = f.reservation.conversationId;

  /** One server process: its own module state over the same stored records. */
  const serve = async (workspace: typeof f.workspace, operatorConnectionId: string) => {
    const repositories = await import('../repository-workspace-runtime.js');
    vi.spyOn(repositories, 'getRepositoryWorkspaces').mockReturnValue(workspace);
    const library = await import('../agent-library-runtime.js');
    vi.spyOn(library, 'getAgentLibrary').mockReturnValue(f.library);
    const boundary = await import('../credential-sdk-boundary.js');
    vi.spyOn(boundary, 'credentialSdkBoundary').mockReturnValue({
      ...sdkFixtureBoundary(),
      credentialIsolation: true,
    } as never);
    const knowledge = await import('../published-host-knowledge.js');
    cleanups.push(
      knowledge.installHostKnowledgeStore({ id: 'mgmt', reconcile: async () => publication }),
    );
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const peers: Peer[] = [];
    vi.mocked(query).mockImplementation((request) => {
      const peer: Peer = { events: new AsyncQueue(), inputs: [] };
      peers.push(peer);
      if (typeof request.prompt === 'string') throw Error('Expected guarded SDK input');
      const input = request.prompt[Symbol.asyncIterator]();
      void (async () => {
        for (let next = await input.next(); !next.done; next = await input.next())
          peer.inputs.push(next.value);
      })().catch(() => peer.events.close());
      const native = sdkQueryPeer(
        request,
        (async function* () {
          for await (const event of peer.events) yield event;
        })(),
      );
      const close = native.close;
      native.close = () => {
        peer.events.close();
        close();
      };
      native.accountInfo = async () => ({
        apiProvider: 'firstParty',
        email: 'person@example.test',
        subscriptionType: 'Claude Max',
      });
      return native;
    });
    const chat = await import('../chat.js');
    const entry = await import('../ordinary-local-vertex-entry.js');
    const status = await import('../ordinary-codex-continuation-status.js');
    const store = chat.eventStore;
    return {
      store,
      stop: async () => {
        chat.registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner?.close();
        await vi.waitFor(() => expect(!chat.registry.findBySessionId(sessionId)).toBe(true), {
          timeout: 20_000,
        });
        chat.registry.dispose();
        store.close();
      },
      continuation: () => status.ordinaryCodexContinuationStatus(sessionId, f.auth.id),
      /** Send one message and let the agent answer it. */
      turn: async (clientMsgId: string, resume: boolean) => {
        const sent = await entry.startOwnedLocalVertexCommand(
          { send: vi.fn(), isOpen: () => true },
          `client-${clientMsgId}`,
          {
            command: { ...f.request, clientMsgId },
            reservation: f.reservation,
            operatorConnectionId,
            ownerConnectionId: `conn-${clientMsgId}`,
            ownerAuthSessionId: f.auth.id,
            resume,
          },
        );
        expect(sent).toMatchObject({ dispatched: true });
        const peer = peers.at(-1)!;
        await vi.waitFor(() => expect(peer.inputs).toHaveLength(1), { timeout: 20_000 });
        const event = (value: Record<string, unknown>) =>
          peer.events.push({ session_id: sessionId, parent_tool_use_id: null, ...value });
        event({ type: 'system', subtype: 'init', uuid: 'init' });
        peer.events.push(sdkInputReplay(peer.inputs[0]!, sessionId));
        event({
          type: 'stream_event',
          event: { type: 'message_start', message: { id: `reply-${clientMsgId}`, usage: {} } },
        });
        event({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          result: 'done',
          user_message_uuid: peer.inputs[0]!.uuid,
        });
        await vi.waitFor(
          () =>
            expect(store.getSession(sessionId)).toMatchObject({
              executionPhase: 'TERMINAL',
              executionTerminalReason: 'completed',
            }),
          { timeout: 20_000 },
        );
      },
    };
  };

  const first = await serve(f.workspace, f.dependencies.operatorConnectionId);
  await first.turn(f.request.clientMsgId, false);
  return {
    f,
    sessionId,
    /** Restart the server; `shift` says where the volumes are mounted now. */
    restart: async (
      shift: (path: string) => number = () => 1,
      whileStopped: () => void = () => {},
    ) => {
      await first.stop();
      whileStopped();
      f.workspace.close();
      vi.resetModules();
      setDeviceShift(shift);
      const installation = await offlineSignIn();
      vi.spyOn(installation, 'executable').mockReturnValue(f.personalExecutable);
      const { RepositoryWorkspaces } = await import('../repository-workspaces.js');
      const authority = prepared
        ? await import('../ordinary-repository-preparation-authority.js')
        : undefined;
      const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
      const connection = randomUUID();
      cleanups.push(bindAgentLibraryTransport(connection, f.auth));
      const next = await serve(f.openWorkspace(RepositoryWorkspaces, authority), connection);
      cleanups.push(next.stop);
      return next;
    },
  };
}

it.each([
  ['Personal Claude in a linked worktree', { personal: true, linked: true }],
  ['Personal Claude in a self-contained checkout', { personal: true, linked: false }],
  ['Personal Claude in a prepared GitHub clone', { personal: true, linked: false, prepared: true }],
  ['Vertex Claude in a prepared GitHub clone', { personal: false, linked: false, prepared: true }],
  ['Vertex Claude in a linked worktree', { personal: false, linked: true }],
  ['Vertex Claude in a self-contained checkout', { personal: false, linked: false }],
] as const)(
  'resumes and completes a turn after a restart renumbered the volume: %s',
  async (_name, options) => {
    const x = await chatBeforeRestart(options);
    const server = await x.restart();
    expect(server.continuation()).toEqual({ available: true });
    await server.turn('next', true);
  },
);
it('control: resumes when the restart kept the device number', async () => {
  const x = await chatBeforeRestart({ personal: true, linked: true });
  const server = await x.restart(() => 0);
  expect(server.continuation()).toEqual({ available: true });
  await server.turn('next', true);
});

const replace = (path: string) => {
  renameSync(path, `${path}-before`);
  cpSync(`${path}-before`, path, { recursive: true });
  chmodSync(path, statSync(`${path}-before`).mode);
};
const mountedAt =
  (path: string) =>
  (current: string): number =>
    current === path || current.startsWith(`${path}/`) ? 1 : 0;
it.each([
  ['a replaced sign-in folder', (): number => 0, replace],
  ['a replaced sign-in folder on a renumbered volume', (): number => 1, replace],
  ['another volume mounted at the sign-in folder', undefined, () => {}],
] as const)('refuses %s, with a reason, a next step and one log', async (_name, shift, change) => {
  const x = await chatBeforeRestart({ personal: true, linked: true });
  const config = join(x.f.root, 'personal-claude');
  const server = await x.restart(shift ?? mountedAt(config), () => change(config));
  const refused = {
    available: false,
    reason:
      'This chat’s Claude sign-in folder was moved or replaced. Restore the original folder, or continue in a new chat. The saved conversation and workspace are retained.',
  };
  expect(server.continuation()).toEqual(refused);
  expect(server.continuation()).toEqual(refused);
  // Every field, so a path, account or provider message cannot join it unnoticed.
  expect(refusalLog).toHaveBeenCalledExactlyOnceWith('Saved chat cannot resume', {
    code: 'session_resume_refused',
    stage: 'session_resume',
    sessionId: x.sessionId,
    failedCheck: 'claude.config_identity',
    authorityChecks: expect.arrayContaining(['resume.credential', 'claude.config_identity']),
    causeType: 'Error',
  });
  await expect(server.turn('next', true)).rejects.toThrow();
});
it.each([
  ['a replaced checkout', (): number => 0, replace],
  ['another volume mounted at the checkout', undefined, () => {}],
] as const)('refuses the next turn in %s', async (_name, shift, change) => {
  const x = await chatBeforeRestart({ personal: true, linked: false });
  const { directory } = x.f.workspace.getForConversation(x.sessionId)!;
  const server = await x.restart(shift ?? mountedAt(directory!), () => change(directory!));
  await expect(server.turn('next', true)).rejects.toThrow('Owned Local Claude runtime unavailable');
});
