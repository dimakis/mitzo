import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { OrdinaryLocalVertexOwnedDispatch } from '../ordinary-local-vertex-owned-runtime.js';
import { AsyncQueue } from '../async-queue.js';
import {
  expectAskModeSdkPermissionGate,
  sdkFixtureBoundary,
  sdkQueryPeer,
} from './fixtures/sdk-query-peer.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

vi.mock('../auth.js', async (original) => ({
  ...(await original<object>()),
  hasPersistentRevocationAuthority: () => true,
  // HTTP entry cases supply the operator login in res.locals, as the cookie
  // middleware does in production.
  operatorAuthMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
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

const TASK_RULES = '# Task rules\nKeep the admitted branch.';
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

async function fixture(personal: boolean, consumeInput = false, editFirst?: string) {
  const { ownedVertexRuntimeFixture } = await import('./fixtures/owned-local-vertex-runtime.js');
  const { OrdinaryLocalVertexOwnedRuntime } =
    await import('../ordinary-local-vertex-owned-runtime.js');
  const { OrdinaryLocalVertexSdkAuthority } =
    await import('../ordinary-local-vertex-sdk-authority.js');
  const f = await ownedVertexRuntimeFixture(cleanups, { personal, chatRoute: true });
  // A send from the app carries no separate intent.
  if (editFirst) delete (f.request.payload as { intent?: string }).intent;
  if (personal) {
    const { ClaudeSubscriptionCustody } = await import('../claude-subscription-custody.js');
    const capture = ClaudeSubscriptionCustody.capture;
    vi.spyOn(ClaudeSubscriptionCustody, 'capture').mockImplementation((env) =>
      capture(env, f.personalExecutable),
    );
    vi.spyOn(ClaudeSubscriptionCustody.prototype, 'verify').mockResolvedValue();
  }
  vi.stubEnv('WORKTREE_ENABLED', 'false');
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            boot: {
              content: 'Compiled ordinary boot context',
              sources: ['memory/Profile/Working Style.md'],
              tokens: 10,
            },
          }),
        ),
    ),
  );
  const repositories = await import('../repository-workspace-runtime.js');
  vi.spyOn(repositories, 'getRepositoryWorkspaces').mockReturnValue(f.workspace);
  const library = await import('../agent-library-runtime.js');
  vi.spyOn(library, 'getAgentLibrary').mockReturnValue(f.library);
  const boundary = await import('../credential-sdk-boundary.js');
  vi.spyOn(boundary, 'credentialSdkBoundary').mockReturnValue({
    ...sdkFixtureBoundary(),
    // The protocol peer never executes project commands or inspects host roots.
    credentialIsolation: true,
  } as never);
  const knowledge = await import('../published-host-knowledge.js');
  // The task checkout is an MGMT checkout: its AGENTS.md is the published one.
  const first = hostKnowledgePublication(f.root, 'a', 'Accepted shared memory', '0644', TASK_RULES);
  const second = hostKnowledgePublication(
    f.root,
    'b',
    'Next accepted shared memory',
    '0644',
    TASK_RULES,
  );
  const reconcile = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
  // Startup reaching publication reconcile is an event, not a deadline: a loaded
  // CI shard can take longer than vi.waitFor's 1 s default to get there.
  let markReconciled!: () => void;
  const reconciled = new Promise<void>((resolve) => {
    markReconciled = resolve;
  });
  const restorePublication = knowledge.installHostKnowledgeStore({
    id: 'mgmt',
    reconcile: (...args: Parameters<typeof reconcile>) => {
      markReconciled();
      return reconcile(...args);
    },
  });
  cleanups.push(restorePublication);
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const calls: Options[] = [];
  const streams: AsyncQueue<Record<string, unknown>>[] = [];
  const inputs: unknown[] = [];
  const inputFailures: unknown[] = [];
  vi.mocked(query).mockImplementation((request) => {
    calls.push(request.options!);
    const events = new AsyncQueue<Record<string, unknown>>();
    streams.push(events);
    const peer = sdkQueryPeer(
      request,
      (async function* () {
        for await (const event of events) yield event;
      })(),
    );
    const close = peer.close;
    peer.close = () => {
      events.close();
      close();
    };
    peer.accountInfo = async () => ({
      apiProvider: 'firstParty',
      email: 'person@example.test',
      subscriptionType: 'Claude Max',
    });
    if (consumeInput) {
      if (typeof request.prompt === 'string') throw Error('Expected guarded SDK input');
      void request.prompt[Symbol.asyncIterator]()
        .next()
        .then(
          (result) => {
            if (!result.done) inputs.push(result.value);
          },
          (error: unknown) => {
            inputFailures.push(error);
            events.close();
          },
        );
    }
    return peer;
  });
  const chat = await import('../chat.js');
  const sent = vi.fn();
  const tasks: Promise<void>[] = [];
  let currentCommand: string = f.request.clientMsgId;
  let reopen!: (
    selection: import('@mitzo/protocol').OrdinaryLocalCommandAdmission['selection'],
  ) => Promise<void>;
  let push!: (...args: unknown[]) => void;
  const dispatch = async (selected: OrdinaryLocalVertexOwnedDispatch) => {
    currentCommand = selected.commandId;
    if (calls.length) {
      await reopen(selected.expected.selection);
      push(
        selected.commandId,
        f.events.getOrdinaryLocalVertexCommandAdmission(selected.commandId)!,
        selected.payload,
      );
      return;
    }
    await writeFile(join(selected.workspace.directory!, 'AGENTS.md'), TASK_RULES);
    const authority = new OrdinaryLocalVertexSdkAuthority({
      store: f.events,
      custody: f.events.getOrdinaryLocalVertexCustody(selected.sessionId)!,
      commandId: selected.commandId,
      ownerAuthSessionId: owner.authSessionId,
      signal: owner.signal,
      environment: () => owner.environment(),
      sourceWriteRoots: [],
      assertCurrent: () => owner.assertEffect(currentCommand),
      assertToolCurrent: () => owner.assertToolEffect(currentCommand),
      assertCurrentSync: () => owner.assertStart(currentCommand),
    });
    let resolveAdmission!: () => void;
    let rejectAdmission!: (error: unknown) => void;
    const admitted = new Promise<void>((resolve, reject) => {
      resolveAdmission = resolve;
      rejectAdmission = reject;
    });
    const task = chat.startChat(
      { send: sent, isOpen: () => true },
      'startup-context',
      selected.payload.text,
      {
        initialSessionId: selected.sessionId,
        cwd: selected.workspace.directory,
        repositoryWorkspaceId: selected.workspace.id,
        accountId: selected.binding.accountId,
        model: selected.expected.selection.model,
        reasoningEffort: selected.expected.selection.thinking,
        agentProfile: selected.expected.selection.agent,
        clientMsgId: selected.commandId,
        operatorConnectionId: f.dependencies.operatorConnectionId,
        ordinarySdkAuthority: authority,
        ordinarySdkCommandOwner: (_native, send, apply) => {
          chat.registry.get('startup-context')!.ordinaryRuntimeOwner = {
            location: 'local',
            authSessionId: owner.authSessionId,
            identity: owner,
            initialCommandId: f.request.clientMsgId,
            admit: (request) => owner.admit(request),
            retryInitial: (request) => owner.admit(request),
            close: () => owner.close(),
          };
          reopen = apply;
          push = send as never;
          return {
            enqueue: async () => {
              await apply(selected.expected.selection);
              if (editFirst) {
                // A reopened owner can put its first command behind older work.
                const { text } = selected.payload;
                const { sessionId, commandId } = selected;
                f.events.append(sessionId, 'user_message', { v: 2, messageId: commandId, text });
                expect(
                  f.events.editQueuedCommand(
                    { sessionId, commandId, from: text, text: editFirst },
                    () => true,
                  ).status,
                ).toBe('edited');
              }
              send(
                selected.commandId,
                f.events.getOrdinaryLocalVertexCommandAdmission(selected.commandId)!,
                editFirst ? { ...selected.payload, text: editFirst } : selected.payload,
              );
            },
            inputObserved: () => {},
            assertInputCurrent: (id: string) => {
              owner.assertStart(id);
              return true;
            },
            messageStarted: () => {},
            resultObserved: async () => {},
            activeCommandId: () => currentCommand,
            peerTurnTarget: () => currentCommand,
            acceptsPeerMessages: () => true,
            runtimeEnded: () => undefined,
          } as never;
        },
        onStartupAdmission: (error) => (error ? rejectAdmission(error) : resolveAdmission()),
      },
    );
    tasks.push(task);
    void task.catch(rejectAdmission);
    await admitted;
  };
  const owner = new OrdinaryLocalVertexOwnedRuntime({
    enabled: true,
    eventStore: f.events,
    library: f.library,
    workspace: f.workspace,
    reservation: f.reservation,
    commandId: f.request.clientMsgId,
    operatorConnectionId: f.dependencies.operatorConnectionId,
    signal: f.signal.signal,
    env: f.dependencies.env,
    dispatch,
    dispatchContinuation: dispatch,
  });
  cleanups.push(async () => {
    chat.registry.dispose();
    owner.close();
    await Promise.allSettled(tasks);
    chat.eventStore.close();
  });
  return {
    f,
    calls,
    streams,
    inputs,
    inputFailures,
    owner,
    chat,
    sent,
    first,
    second,
    reconcile,
    reconciled,
    restorePublication,
  };
}
/** Start admission and observe its settlement at once, so a failing assertion
 * before `await admitted` cannot leave teardown's abort as an unhandled rejection. */
function startAdmission(x: Awaited<ReturnType<typeof fixture>>) {
  const admitted = x.owner.admit(x.f.request);
  admitted.catch(() => {});
  return admitted;
}
it.each(['unavailable', 'invalid'] as const)(
  'reports an enrolled publication %s through actual startup without creating a provider',
  async (failure) => {
    const x = await fixture(false);
    x.reconcile.mockReset();
    if (failure === 'unavailable')
      x.reconcile.mockRejectedValue(Error('PRIVATE_PUBLISHER_FAILURE'));
    else x.reconcile.mockResolvedValue({ ...x.first, sourceCommit: 'c'.repeat(40) });
    await expect(x.owner.admit(x.f.request)).rejects.toThrow();
    expect(x.calls).toEqual([]);
    const errors = x.sent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'error');
    expect(errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(errors)).not.toContain('PRIVATE_PUBLISHER_FAILURE');
  },
  20_000,
);

it.each([false, true])(
  'settles source cleanup before creating the SDK that can consume its first input, personal=%s',
  async (personal) => {
    const x = await fixture(personal, true);
    const release = x.f.workspace.releaseSource.bind(x.f.workspace);
    const providerCounts: number[] = [];
    vi.spyOn(x.f.workspace, 'releaseSource').mockImplementation(async (...args) => {
      providerCounts.push(x.calls.length);
      await release(...args);
    });
    await x.owner.admit(x.f.request);
    expect(providerCounts).toEqual([0]);
    expect(x.f.workspace.get(x.f.reservation.id).sourceReleased).toBe(true);
    expect(x.calls).toHaveLength(1);
    await vi.waitFor(() =>
      expect({ inputs: x.inputs.length, failures: x.inputFailures }).toEqual({
        inputs: 1,
        failures: [],
      }),
    );
  },
  20_000,
);

it('sends the edited wording of the command this start was called with', async () => {
  const x = await fixture(false, true, 'Reworded while it waited');
  await x.owner.admit(x.f.request);
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1));
  const input = JSON.stringify(x.inputs[0]);
  expect(input).toContain('Reworded while it waited');
  expect(input).not.toContain(x.f.request.payload.text);
}, 20_000);

it('retains a cleanup failure without retrying it beside the first SDK input', async () => {
  const x = await fixture(true, true);
  const release = vi
    .spyOn(x.f.workspace, 'releaseSource')
    .mockRejectedValue(Error('PRIVATE_SEED_FAILURE'));
  await x.owner.admit(x.f.request);
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1));
  expect(x.inputFailures).toEqual([]);
  expect(release).toHaveBeenCalledOnce();
  expect(x.f.workspace.get(x.f.reservation.id).sourceReleased).not.toBe(true);
  expect(JSON.stringify(x.sent.mock.calls)).not.toContain('PRIVATE_SEED_FAILURE');
}, 20_000);

it('releases the registered driver when retained repository restoration fails', async () => {
  const x = await fixture(false);
  const repositories = await import('../sdk-secondary-repository.js');
  vi.spyOn(repositories, 'restoreSdkSecondaryRepositories').mockRejectedValue(
    Error('PRIVATE_RESTORE_FAILURE'),
  );
  await expect(x.owner.admit(x.f.request)).rejects.toThrow();
  expect(x.calls).toEqual([]);
  expect(x.chat.registry.get('startup-context')).toBeUndefined();
  expect(JSON.stringify(x.sent.mock.calls)).not.toContain('PRIVATE_RESTORE_FAILURE');
}, 20_000);

it('rechecks cancellation after source cleanup before creating the SDK', async () => {
  const x = await fixture(true, true);
  vi.spyOn(x.f.workspace, 'releaseSource').mockImplementation(async () => {
    x.f.signal.abort(Error('PRIVATE_CANCEL_REASON'));
  });
  await expect(x.owner.admit(x.f.request)).rejects.toThrow();
  expect(x.calls).toEqual([]);
  expect(x.inputs).toEqual([]);
  expect(JSON.stringify(x.sent.mock.calls)).not.toContain('PRIVATE_CANCEL_REASON');
}, 20_000);

it('protects the selected executable itself without denying its entire parent workspace', async () => {
  const x = await fixture(true);
  await x.owner.admit(x.f.request);
  const boundary = await import('../credential-sdk-boundary.js');
  const selected = vi.mocked(boundary.credentialSdkBoundary).mock.calls[0][1];
  expect(selected).toContain(x.f.personalExecutable);
  expect(selected).not.toContain(x.f.root);
}, 20000);

it('gates bare-allowlisted helpers with the PreToolUse hook on the owned ordinary SDK query in Ask mode', async () => {
  const x = await fixture(false);
  await x.owner.admit(x.f.request);
  const options = x.calls[0];
  for (const name of ['mcp__mitzo-connections__SaveKnowledgeDraft', 'mcp__telos__TelosGetItem'])
    expect(options.allowedTools).toContain(name);
  // The user switches this live conversation to Ask after its query started.
  x.chat.registry.get('startup-context')!.mode = 'ask';
  await expectAskModeSdkPermissionGate(options);
}, 20000);

it('explains the enforced outer boundary when a Bash request asks to disable the SDK sandbox', async () => {
  const x = await fixture(true);
  await x.owner.admit(x.f.request);
  const decision = await x.calls[0].canUseTool!(
    'Bash',
    { command: 'true', dangerouslyDisableSandbox: true },
    {
      signal: new AbortController().signal,
      toolUseID: 'sandbox-override-probe',
      requestId: 'sandbox-override-probe',
    },
  );
  expect(decision).toMatchObject({
    behavior: 'deny',
    message: expect.stringContaining('outer host sandbox'),
  });
}, 20000);

it('retains the explicit empty boot fallback when ContexGin is unavailable while delivering verified project/publication context', async () => {
  const x = await fixture(false);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline boot service')));
  await x.owner.admit(x.f.request);
  const session = x.chat.registry.get('startup-context')!;
  expect(session.bootContext).toMatchObject({ source: 'local-fallback', sourceCount: 0 });
  const append = (x.calls[0].systemPrompt as { append: string }).append;
  expect(append).toContain('Keep the admitted branch.');
  expect(append).toContain(x.first.sourceCommit);
  expect(append).not.toContain('Compiled ordinary boot context');
}, 20_000);
it.each([false, true])(
  'delivers boot/project/published context to the actual ordinary SDK adapter, personal=%s',
  async (personal) => {
    const x = await fixture(personal);
    await x.owner.admit(x.f.request);
    const append = (index: number) => (x.calls[index].systemPrompt as { append: string }).append;
    expect(append(0)).toContain('Compiled ordinary boot context');
    expect(append(0)).toContain('Keep the admitted branch.');
    expect(append(0)).toContain(x.first.sourceCommit);
    expect(append(0)).toContain('ReadKnowledge with action published');
    expect(append(0)).toContain('PrepareLocalRepository');
    // Prompt snapshot (ordinary chat, MGMT workspace): AGENTS.md once, as the
    // published copy; no lead-only Telos tool guidance; no redundant pointer
    // to re-read CLAUDE.md and .cursor/rules/ beside the injected context.
    expect(append(0).split(TASK_RULES)).toHaveLength(2);
    expect(append(0)).not.toContain('# Project instructions');
    expect(append(0)).not.toContain('Read CLAUDE.md and .cursor/rules/');
    expect(append(0)).not.toMatch(/[Uu]se TelosGetItem|[Uu]se TelosUpdateItem/);
    expect(append(0)).toContain('Ordinary chats use TelosManageItem read/update.');
    expect(x.calls[0].settingSources).toEqual([]);
    // Native per-account/per-checkout memory would strand learning where other
    // accounts and engines cannot reach it; CaptureMemoryCandidate is the path.
    expect(x.calls[0].settings).toEqual({ autoMemoryEnabled: false, autoDreamEnabled: false });
    const session = x.chat.registry.get('startup-context')!;
    const server = x.calls[0].mcpServers!['mitzo-connections'];
    if (server.type !== 'sdk') throw Error('Expected in-process SDK tools');
    const client = new Client({ name: 'offline-published-reader', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(a);
    await client.connect(b);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          'DiscoverLocalRepository',
          'InspectLocalRepository',
          'PrepareLocalRepository',
          'ReadKnowledge',
          'SaveKnowledgeDraft',
          'CaptureMemoryCandidate',
        ]),
      );
      const read = await client.callTool({
        name: 'ReadKnowledge',
        arguments: { action: 'published', path: 'memory/Observations/lesson.md' },
      });
      expect(read.isError).not.toBe(true);
      expect(JSON.stringify(read.content)).toContain('Accepted shared memory');
    } finally {
      await client.close();
    }
    expect(session.bootContext).toMatchObject({ fullMarkdown: 'Compiled ordinary boot context' });
    expect(
      x.chat.eventStore
        .getSessionEvents(x.f.reservation.conversationId)
        .filter((event) => event.type === 'published_knowledge_adopted'),
    ).toHaveLength(0);
    x.streams[0].push({
      type: 'stream_event',
      session_id: x.f.reservation.conversationId,
      event: {
        type: 'message_start',
        message: { id: 'accepted-first-context', role: 'assistant', content: [] },
      },
    });
    await vi.waitFor(() =>
      expect(
        x.chat.eventStore
          .getSessionEvents(x.f.reservation.conversationId)
          .filter((event) => event.type === 'published_knowledge_adopted'),
      ).toHaveLength(1),
    );
    x.owner.commandTerminal(x.f.request.clientMsgId);
    await x.owner.admitContinuation({ ...x.f.request, clientMsgId: 'next-context' });
    expect(append(1)).toContain(x.second.sourceCommit);
    expect(append(1)).not.toContain(x.first.sourceCommit);
    expect(append(0)).toContain(x.first.sourceCommit);
    expect(x.reconcile).toHaveBeenCalledTimes(2);
    x.restorePublication();
    // The original authority aborts the query; its SDK callback wrapper returns
    // the canonical retirement denial after that abort.
    await expect(
      x.calls[1].canUseTool!(
        'Read',
        { file_path: join(x.f.reserved.directory!, 'task.txt') },
        {
          signal: new AbortController().signal,
          toolUseID: 'revoked-publication',
          requestId: 'revoked-publication',
        },
      ),
    ).resolves.toMatchObject({ behavior: 'deny' });
    expect(session.abortController.signal.aborted).toBe(true);
  },
  20_000,
);
it.each([false, true])(
  'registers managed GitHub publication on the actual ordinary SDK route, personal=%s',
  async (personal) => {
    const x = await fixture(personal);
    await x.owner.admit(x.f.request);
    const { GITHUB_PUBLISH_SDK_TOOL } = await import('../web-access-sdk.js');
    const options = x.calls[0];
    expect(options.allowedTools).toContain(GITHUB_PUBLISH_SDK_TOOL);
    expect(options.disallowedTools).not.toContain(GITHUB_PUBLISH_SDK_TOOL);
    const { GITHUB_PUBLISHING_INSTRUCTIONS, ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS } =
      await import('../github-publishing-tool.js');
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain(ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS);
    expect(append).not.toContain(GITHUB_PUBLISHING_INSTRUCTIONS);
    // Managed publication is presented as one route, never the only one.
    expect(ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS).toMatch(
      /RequestGithubPublish is the managed route/,
    );
    expect(ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS).toMatch(/TaskExecution github_read/);
    expect(ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS).toMatch(/native git or TaskExecution commit/);
    expect(ORDINARY_CLAUDE_GITHUB_INSTRUCTIONS).not.toMatch(/only (route|way)/i);
    // The tool owns its forced approval cards; the outer SDK prompt is not duplicated.
    expect(
      await options.canUseTool!(
        GITHUB_PUBLISH_SDK_TOOL,
        {},
        { signal: new AbortController().signal, toolUseID: 'publish', requestId: 'publish' },
      ),
    ).toMatchObject({ behavior: 'allow' });
    const server = options.mcpServers!['mitzo-web-access'];
    if (server.type !== 'sdk') throw Error('Expected in-process SDK tools');
    const client = new Client({ name: 'offline-publisher', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(a);
    await client.connect(b);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['RequestWebAccess', 'RequestGithubPublish']),
      );
      const result = await client.callTool({
        name: 'RequestGithubPublish',
        arguments: {
          repositoryPath: x.f.reserved.directory!,
          baseBranch: 'main',
          title: 'Offline publication',
          body: '',
          draft: true,
        },
      });
      // The per-query server carries the native call fence through owner
      // capture: the driver is bound to its operator from registration, so the
      // call reaches the managed-connection check, which this offline fixture
      // lacks. The signed publication chain is covered in
      // github-publishing-tool.test.ts with the same server and fence.
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0].text).toMatch(
        /needs a configured managed GitHub connection/,
      );
    } finally {
      await client.close();
    }
  },
  20_000,
);

it('revalidates workspace authority only at startup boundaries before creating the SDK', async () => {
  const x = await fixture(false, true);
  const beforeProvider: number[] = [];
  const effect = x.owner.assertEffect.bind(x.owner);
  vi.spyOn(x.owner, 'assertEffect').mockImplementation(async (id) => {
    if (!x.calls.length) beforeProvider.push(1);
    await effect(id);
  });
  await x.owner.admit(x.f.request);
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1));
  // Dispatch, chat start, after the context reads, after context and Tool
  // Library discovery, after source cleanup (was 7: two adjacent duplicates).
  // Each check reruns workspace reservation, credential and checkout checks.
  expect(beforeProvider).toHaveLength(5);
}, 20_000);

it('runs the deep proof at prompt release and none in per-tool SDK callbacks', async () => {
  const x = await fixture(false, true);
  const { resetSdkAuthorityCheckCounts, sdkAuthorityCheckCounts } =
    await import('../sdk-authority-observation.js');
  resetSdkAuthorityCheckCounts();
  const deep = vi.spyOn(x.owner, 'assertEffect');
  const tool = vi.spyOn(x.owner, 'assertToolEffect');
  await x.owner.admit(x.f.request);
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1));
  // The input reached the native process only after its deep proof.
  expect(sdkAuthorityCheckCounts()['deep:prompt_release']).toBeGreaterThanOrEqual(1);
  expect(sdkAuthorityCheckCounts()['tool:hook']).toBeUndefined();
  resetSdkAuthorityCheckCounts();
  deep.mockClear();
  tool.mockClear();
  const options = x.calls[0];
  const signal = new AbortController().signal;
  const cwd = x.f.reserved.directory!;
  const file = join(cwd, 'task.txt');
  const base = { session_id: x.f.reservation.conversationId, transcript_path: '', cwd };
  const hooks = async (event: string, input: Record<string, unknown>) => {
    for (const matcher of options.hooks?.[event as 'PreToolUse'] ?? [])
      for (const hook of matcher.hooks)
        await hook({ ...base, hook_event_name: event, ...input } as never, 'tool-1', { signal });
  };
  // One native tool call as the SDK drives it, plus one in-process MCP call.
  await hooks('PreToolUse', {
    tool_name: 'Read',
    tool_input: { file_path: file },
    tool_use_id: 'tool-1',
  });
  await options.canUseTool!(
    'Read',
    { file_path: file },
    { signal, toolUseID: 'tool-1', requestId: 'tool-1' },
  );
  await hooks('PostToolUse', {
    tool_name: 'Read',
    tool_input: { file_path: file },
    tool_response: {},
    tool_use_id: 'tool-1',
  });
  await hooks('PostToolBatch', {});
  const server = options.mcpServers!['mitzo-connections'];
  if (server.type !== 'sdk') throw Error('Expected in-process SDK tools');
  const client = new Client({ name: 'offline-per-tool', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  await client.connect(b);
  try {
    await client.callTool({
      name: 'ReadKnowledge',
      arguments: { action: 'published', path: 'memory/Observations/lesson.md' },
    });
  } finally {
    await client.close();
  }
  const counts = sdkAuthorityCheckCounts();
  expect(Object.keys(counts).filter((key) => key.startsWith('deep:'))).toEqual([]);
  expect(counts['tool:hook']).toBeGreaterThan(0);
  expect(counts['tool:decide']).toBeGreaterThan(0);
  expect(counts['tool:mcp']).toBeGreaterThan(0);
  expect(deep).not.toHaveBeenCalled();
  expect(tool).toHaveBeenCalled();
  // The chat stays usable: callbacks did not retire the provider.
  expect(x.chat.registry.get('startup-context')!.abortController.signal.aborted).toBe(false);
}, 20_000);

it('prepares startup context while Tool Library discovery is still pending', async () => {
  const x = await fixture(false, true);
  const library = await import('../tool-library-sdk.js');
  let finishDiscovery!: () => void;
  const discovery = new Promise<undefined>((resolve) => {
    finishDiscovery = () => resolve(undefined);
  });
  vi.spyOn(library, 'createSdkToolLibrary').mockReturnValue(discovery);
  const admitted = startAdmission(x);
  await x.reconciled;
  expect(x.reconcile).toHaveBeenCalled();
  expect(x.calls).toHaveLength(0);
  finishDiscovery();
  await admitted;
  // The admitted prompt reaches the SDK stream asynchronously; a loaded shard
  // needs more than the 1 s default. Stay well inside the 20 s test bound.
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1), { timeout: 10_000 });
}, 20_000);

it('keeps the operator in control when its stream reconnects during Claude startup', async () => {
  const x = await fixture(false, true);
  const library = await import('../tool-library-sdk.js');
  let finishDiscovery!: () => void;
  const discovery = new Promise<undefined>((resolve) => {
    finishDiscovery = () => resolve(undefined);
  });
  vi.spyOn(library, 'createSdkToolLibrary').mockReturnValue(discovery);
  const admitted = startAdmission(x);
  await x.reconciled;
  expect(x.reconcile).toHaveBeenCalled();
  // Startup is registered but the native SDK query does not exist yet.
  expect(x.calls).toHaveLength(0);
  const session = x.chat.registry.get('startup-context')!;
  expect(session.ownedLocalAuthSessionId).toBe(x.owner.authSessionId);

  const { claimTransportConnection, releaseTransportConnection } =
    await import('../transport-auth-ownership.js');
  const { ownedLocalControlStatus } = await import('../owned-local-codex-control.js');
  const ctx = { sessionRegistry: x.chat.registry, eventStore: x.chat.eventStore };
  const open = { isOpen: () => true } as never;
  const reconnected = 'conn-reconnected-during-startup';
  claimTransportConnection(reconnected, x.owner.authSessionId);
  cleanups.push(() => releaseTransportConnection(reconnected, x.owner.authSessionId));
  expect(ownedLocalControlStatus(reconnected, session.sessionId!, open, ctx)).toBe('authorized');
  const stranger = 'conn-other-login-during-startup';
  claimTransportConnection(stranger, 'other-login');
  cleanups.push(() => releaseTransportConnection(stranger, 'other-login'));
  expect(ownedLocalControlStatus(stranger, session.sessionId!, open, ctx)).toBe('denied');

  finishDiscovery();
  await admitted;
  // The admitted prompt reaches the SDK stream asynchronously; a loaded shard
  // needs more than the 1 s default. Stay well inside the 20 s test bound.
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1), { timeout: 10_000 });
}, 20_000);

async function ownedEntry(x: Awaited<ReturnType<typeof fixture>>, ownerConnectionId: string) {
  // The entry constructs its own owner for the same admitted command.
  x.owner.close();
  const entry = await import('../ordinary-local-vertex-entry.js');
  const sessionId = x.f.reservation.conversationId;
  cleanups.push(() =>
    x.chat.registry.findBySessionId(sessionId)?.session.ordinaryRuntimeOwner?.close(),
  );
  return () =>
    entry.startOwnedLocalVertexCommand(
      { send: x.sent, isOpen: () => false },
      `${ownerConnectionId}:${sessionId}`,
      {
        command: x.f.request,
        reservation: x.f.reservation,
        // Login-bound authority retained by the HTTP entry for this operation.
        operatorConnectionId: x.f.dependencies.operatorConnectionId,
        // The phone stream that sent the command; never an authority.
        ownerConnectionId,
        ownerAuthSessionId: x.f.auth.id,
      },
    );
}

it('starts Claude through the owned entry after the sending stream closed before registration', async () => {
  const x = await fixture(false, true);
  // The stream reconnected under a new ID, so this one is no longer bound to the login.
  const closedStream = 'conn-closed-before-registration';
  const start = await ownedEntry(x, closedStream);
  const result = await start();
  expect(result.sessionId).toBe(x.f.reservation.conversationId);
  const session = x.chat.registry.findBySessionId(result.sessionId)!.session;
  // Attachment still names the sending stream so its reconnect can reattach.
  expect(session.ownerConnectionId).toBe(closedStream);
  expect(session.ownedLocalAuthSessionId).toBe(x.f.auth.id);
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1));
}, 20_000);

it('identifies only its own in-flight startup dispatch while the SDK is still starting', async () => {
  const x = await fixture(false, true);
  const library = await import('../tool-library-sdk.js');
  let finishDiscovery!: () => void;
  const discovery = new Promise<undefined>((resolve) => {
    finishDiscovery = () => resolve(undefined);
  });
  vi.spyOn(library, 'createSdkToolLibrary').mockReturnValue(discovery);
  const start = await ownedEntry(x, 'conn-startup-status');
  const entry = await import('../ordinary-local-vertex-entry.js');
  const sessionId = x.f.reservation.conversationId;
  expect(entry.ownedLocalVertexStartupInFlight(sessionId, x.f.auth.id)).toBe(false);
  const started = start();
  await vi.waitFor(() => expect(x.chat.registry.findBySessionId(sessionId)).toBeDefined());
  // The first command is durably uncertain from its dispatch claim until the
  // SDK accepts its input; the claim follows registration.
  await vi.waitFor(() =>
    expect(x.chat.eventStore.hasUncertainOrdinaryCommand(sessionId)).toBe(true),
  );
  expect(entry.ownedLocalVertexStartupInFlight(sessionId, x.f.auth.id)).toBe(true);
  expect(entry.ownedLocalVertexStartupInFlight(sessionId, 'other-login')).toBe(false);
  expect(entry.ownedLocalVertexStartupInFlight('other-conversation', x.f.auth.id)).toBe(false);
  finishDiscovery();
  await started;
  expect(x.chat.eventStore.hasUncertainOrdinaryCommand(sessionId)).toBe(false);
  expect(entry.ownedLocalVertexStartupInFlight(sessionId, x.f.auth.id)).toBe(false);
}, 20_000);

it('keeps the original cause and failing stage when owned Claude startup fails', async () => {
  const x = await fixture(false, true);
  const start = await ownedEntry(x, 'conn-startup-failure');
  vi.spyOn(x.chat.eventStore, 'reserveOrdinaryStartup').mockImplementation(() => {
    throw Error('ORIGINAL_STARTUP_CAUSE');
  });
  const failure: unknown = await start().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe('Owned Local Claude runtime unavailable');
  expect(((failure as Error).cause as Error).message).toBe('ORIGINAL_STARTUP_CAUSE');
  const { runtimeFailureDiagnostics } = await import('../runtime-failure-diagnostics.js');
  expect(runtimeFailureDiagnostics(failure).authorityChecks).toContain('claude.owned_startup');
}, 20_000);

it('refuses owned Claude startup when the retained operator login is revoked', async () => {
  const x = await fixture(false, true);
  const start = await ownedEntry(x, 'conn-revoked-login');
  // Logout or expiry removes the operation's own binding; a stream ID cannot restore it.
  x.f.detach();
  await expect(start()).rejects.toThrow();
  expect(x.calls).toEqual([]);
}, 20_000);

it('reports a logout between worktree creation and registration as auth_revoked', async () => {
  const x = await fixture(false, true);
  const start = await ownedEntry(x, 'conn-logout-during-startup');
  const { revokeAuthSession } = await import('../auth.js');
  const claim = x.f.workspace.claimReservedHostTask.bind(x.f.workspace);
  vi.spyOn(x.f.workspace, 'claimReservedHostTask').mockImplementation(async (...args) => {
    const claimed = await claim(...args);
    revokeAuthSession(x.f.auth);
    return claimed;
  });
  const failure: unknown = await start().catch((error: unknown) => error);
  // The closed owner keeps the classified login loss, not a bare "unavailable".
  const { findSessionRuntimeError } = await import('../session-runtime-error.js');
  expect(findSessionRuntimeError(failure)?.code).toBe('auth_revoked');
  expect(x.chat.registry.findBySessionId(x.f.reservation.conversationId)).toBeFalsy();
  expect(x.calls).toEqual([]);
}, 20_000);

/** Discovery of the whole Tool Library rejects, as one timed-out source did in
 * production before per-source isolation (chat 14c1d9f9, command 87f5bd8f). */
async function failToolDiscovery() {
  const library = await import('../tool-library-sdk.js');
  const { annotateMcpSourceFailure } = await import('../runtime-failure-diagnostics.js');
  const timeout = Object.assign(Error('Request timed out'), { code: -32001 });
  const failed = annotateMcpSourceFailure(Error('MCP connection failed', { cause: timeout }), {
    sourceId: '0472116c93c00c7c',
    stage: 'connect',
    reason: 'timeout',
  });
  vi.spyOn(library, 'createSdkToolLibrary').mockRejectedValue(
    Error('MCP initialization failed. Check configured servers and retry.', { cause: failed }),
  );
}

it('settles a Claude startup that failed before any SDK query, leaving the chat sendable', async () => {
  // Record structured diagnostics from the modules this startup loads fresh.
  const logs: Array<Record<string, unknown>> = [];
  vi.doMock('../logger.js', async (original) => {
    const actual = await original<typeof import('../logger.js')>();
    return {
      ...actual,
      createLogger: (module: string) => {
        const child = actual.createLogger(module);
        const record =
          (level: 'debug' | 'info' | 'warn' | 'error') =>
          (message: string, attributes?: Record<string, unknown>) => {
            logs.push({ module, message, ...(attributes ?? {}) });
            child[level](message, attributes);
          };
        return {
          debug: record('debug'),
          info: record('info'),
          warn: record('warn'),
          error: record('error'),
        };
      },
    };
  });
  cleanups.push(() => void vi.doUnmock('../logger.js'));
  const x = await fixture(false, true);
  await failToolDiscovery();
  const start = await ownedEntry(x, 'conn-startup-tool-discovery');
  const failure: unknown = await start().catch((error: unknown) => error);
  const sessionId = x.f.reservation.conversationId;
  const commandId = x.f.request.clientMsgId;
  const events = x.chat.eventStore;
  // No SDK query existed, so nothing could have received the input.
  expect(x.calls).toEqual([]);
  const { findSessionRuntimeError } = await import('../session-runtime-error.js');
  expect(findSessionRuntimeError(failure)?.code).toBe('tool_discovery_failed');
  // Settled now, not at the next restart: the claim no longer blocks the chat.
  expect(events.hasUncertainOrdinaryCommand(sessionId)).toBe(false);
  expect(events.getSettledOrdinarySdkCommand(sessionId, commandId)).toEqual({
    outcome: 'not_delivered',
    notice: expect.stringMatching(/Claude could not start, so this message never reached/),
  });
  const { ordinaryCodexContinuationStatus } =
    await import('../ordinary-codex-continuation-status.js');
  expect(ordinaryCodexContinuationStatus(sessionId, x.f.auth.id)).toEqual({ available: true });
  // The inner cause is preserved as stable, sanitized fields instead of "Error".
  expect(logs).toContainEqual(
    expect.objectContaining({
      code: 'ordinary_sdk_startup_failed',
      stage: 'sdk_startup',
      runtimeFailureCode: 'tool_discovery_failed',
      mcpSourceId: '0472116c93c00c7c',
      mcpStage: 'connect',
      mcpFailure: 'timeout',
    }),
  );
  expect(JSON.stringify(logs)).not.toContain('Check runtime and account configuration');
  // Restart settlement finds nothing left to settle and replays nothing.
  const { recoverAfterRestart } = await import('../restart-interruption.js');
  recoverAfterRestart(events);
  expect(events.getSettledOrdinarySdkCommand(sessionId, commandId)?.outcome).toBe('not_delivered');
}, 30_000);

/** The real ordinary HTTP entry for this fixture's operator stream, as the phone uses it. */
async function entryRouter(x: Awaited<ReturnType<typeof fixture>>) {
  // The entry constructs its own owner for the same command.
  x.owner.close();
  const { SessionSseRegistry } = await import('../session-sse-registry.js');
  const { ConnectionRegistry } = await import('@mitzo/harness');
  const { claimTransportConnection, releaseTransportConnection } =
    await import('../transport-auth-ownership.js');
  const entry = await import('../ordinary-local-codex-entry.js');
  const streams = new SessionSseRegistry();
  const conns = new ConnectionRegistry();
  const stream = x.f.dependencies.operatorConnectionId;
  streams.add(
    stream,
    { write: vi.fn(() => true), end: vi.fn(), writableEnded: false } as never,
    x.f.auth.id,
  );
  conns.register(stream, { send: vi.fn(), isOpen: () => true });
  claimTransportConnection(stream, x.f.auth.id);
  cleanups.push(() => {
    x.chat.registry
      .findBySessionId(x.f.reservation.conversationId)
      ?.session.ordinaryRuntimeOwner?.close();
    streams.remove(stream);
    releaseTransportConnection(stream, x.f.auth.id);
  });
  const router = entry.createOwnedLocalCodexEntryRouter(
    streams,
    { connRegistry: conns, sessionRegistry: x.chat.registry, eventStore: x.chat.eventStore },
    true,
  );
  const invoke = (url: string, body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      let status = 200;
      const res = {
        locals: { authSession: x.f.auth },
        status(code: number) {
          status = code;
          return this;
        },
        set() {
          return this;
        },
        json(value: Record<string, unknown>) {
          resolve({ status, body: value });
          return this;
        },
      };
      (router as unknown as { handle: (...args: unknown[]) => void }).handle(
        {
          method: 'POST',
          url,
          query: {},
          headers: { 'x-connection-id': stream, 'content-type': 'application/json' },
          is: () => true,
          get: () => undefined,
          header: () => undefined,
          body,
        },
        res,
        (error?: unknown) => reject(error ?? Error('Route did not handle request')),
      );
    });
  const original = {
    ...x.f.request,
    runOn: 'local',
    repositoryWorkspaceId: x.f.reservation.id,
  };
  return { invoke, original };
}

it('answers a failed Claude startup over HTTP with its settlement and classified cause', async () => {
  const x = await fixture(false, true);
  await failToolDiscovery();
  const { invoke, original } = await entryRouter(x);
  // The real dispatch: startup fails before any SDK query exists.
  const response = await invoke('/send', original);
  const { OrdinarySdkSettledCommandSchema } = await import('@mitzo/protocol');
  expect(response.status).toBe(409);
  const settled = OrdinarySdkSettledCommandSchema.parse(response.body);
  expect(settled).toMatchObject({
    code: 'command_settled',
    settlement: 'not_delivered',
    clientMsgId: x.f.request.clientMsgId,
    sessionId: x.f.reservation.conversationId,
    runtimeFailure: { runtimeFailureCode: 'tool_discovery_failed' },
  });
  // The classified cause is what the user reads, never the old catch-all.
  expect(settled.error).toMatch(/^Claude could not load its Tool Library/);
  expect(settled.error).toContain(settled.runtimeFailure!.diagnosticId);
  expect(settled.error).not.toContain('account configuration');
  expect(x.calls).toEqual([]);
}, 30_000);

/** The production state: startup failed, the claim stayed uncertain (before this
 * fix) and the restart then settled it not_delivered. The phone still retains
 * the original command and reads its receipt through the real HTTP entry. */
it('lets a device retire a restart-settled failed startup through the HTTP receipt', async () => {
  const x = await fixture(false, true);
  await failToolDiscovery();
  const events = x.chat.eventStore;
  // Reproduce the pre-fix outcome exactly: no immediate settlement.
  vi.spyOn(events, 'settleUncertainOrdinarySdkCommand').mockReturnValueOnce(undefined);
  const start = await ownedEntry(x, 'conn-restart-settled');
  await start().catch(() => undefined);
  const sessionId = x.f.reservation.conversationId;
  const commandId = x.f.request.clientMsgId;
  expect(events.hasUncertainOrdinaryCommand(sessionId)).toBe(true);
  const { recoverAfterRestart } = await import('../restart-interruption.js');
  recoverAfterRestart(events);
  expect(events.getSettledOrdinarySdkCommand(sessionId, commandId)?.outcome).toBe('not_delivered');

  const { invoke, original } = await entryRouter(x);
  const receipt = await invoke('/send/receipt', original);
  const { OrdinarySdkSettledCommandSchema } = await import('@mitzo/protocol');
  expect(receipt).toMatchObject({ status: 409, body: { code: 'command_settled' } });
  expect(OrdinarySdkSettledCommandSchema.parse(receipt.body)).toEqual({
    ok: false,
    code: 'command_settled',
    settlement: 'not_delivered',
    error: expect.stringMatching(/Mitzo restarted before this message reached the agent/),
    clientMsgId: commandId,
    sessionId,
  });
  // An explicit retry of the same ID is answered the same way; nothing replays.
  const retry = await invoke('/send', original);
  expect(retry.body.code).toBe('command_settled');
  expect(x.calls).toEqual([]);
}, 30_000);

it('starts Claude without a failed Tool Library source and reports which one is missing', async () => {
  const x = await fixture(false, true);
  const library = await import('../tool-library-sdk.js');
  const recovered = 'mcp__mitzo-tool-library__mitzo_mcp_recovered';
  let recoveredPublished = false;
  const retryUnavailable = vi.fn(async () => {
    recoveredPublished = true;
    return [];
  });
  vi.spyOn(library, 'createSdkToolLibrary').mockResolvedValue({
    allowedTools: [],
    handles: (wire: string) => recoveredPublished && wire === recovered,
    unavailable: () => [
      { server: 'jira', sourceId: '0472116c93c00c7c', stage: 'connect', reason: 'timeout' },
    ],
    retryUnavailable,
    createServer: () => ({ type: 'sdk', name: 'mitzo-tool-library', instance: {} as never }),
  } as never);
  const start = await ownedEntry(x, 'conn-degraded-tools');
  await start();
  await vi.waitFor(() => expect(x.inputs).toHaveLength(1), { timeout: 10_000 });
  const session = x.chat.registry.findBySessionId(x.f.reservation.conversationId)!.session;
  const status = await import('../tool-library-status.js');
  expect(status.hasToolLibraryStatus(session)).toBe(true);
  expect(status.readToolLibraryStatus(session)).toEqual({
    live: true,
    retrying: false,
    unavailable: [{ server: 'jira', stage: 'connect', reason: 'timeout' }],
  });
  await status.retryToolLibrary(session);
  expect(retryUnavailable).toHaveBeenCalledTimes(1);
  // A recovered tool is not in the query's pre-approved allowedTools, so the
  // SDK asks the real ordinary permission path: the frozen ceiling, then the
  // published Tool Library owner, which admits it like a startup-discovered tool.
  expect(x.calls[0]!.allowedTools).not.toContain(recovered);
  const decision = await x.calls[0]!.canUseTool!(recovered, {}, {
    signal: new AbortController().signal,
    toolUseID: 'recovered-tool-call',
  } as never);
  expect(decision).toMatchObject({ behavior: 'allow' });
}, 30_000);

it('starts Claude without slow published knowledge and tells only its operator', async () => {
  const x = await fixture(false);
  // The publisher never answers within the start-up budget (a conversion).
  x.reconcile.mockReset();
  x.reconcile.mockImplementation(() => new Promise(() => {}));
  await x.owner.admit(x.f.request);
  // The command started; its context says what is missing, never a selection.
  const append = (x.calls[0].systemPrompt as { append: string }).append;
  expect(append).toContain('Keep the admitted branch.');
  expect(append).toMatch(/# Published MGMT knowledge\nUnavailable for this turn/);
  expect(append).not.toContain(x.first.sourceCommit);
  const status = await import('../startup-context-status.js');
  const conversation = x.f.reservation.conversationId;
  expect(
    status.readAuthorizedStartupContextStatus(x.chat.registry, conversation, x.owner.authSessionId),
  ).toEqual({
    allowed: true,
    status: { live: true, knowledge: { state: 'omitted', reason: 'timeout' } },
  });
  // Another sign-in cannot read this chat's status.
  expect(
    status.readAuthorizedStartupContextStatus(x.chat.registry, conversation, 'another-login'),
  ).toEqual({ allowed: false });
}, 30_000);

it('keeps cancellation and authority failures out of tool_discovery_failed', async () => {
  const x = await fixture(false, true);
  const library = await import('../tool-library-sdk.js');
  vi.spyOn(library, 'createSdkToolLibrary').mockRejectedValue(
    Error('Original Tool Library owner unavailable'),
  );
  const start = await ownedEntry(x, 'conn-tool-authority');
  const failure: unknown = await start().catch((error: unknown) => error);
  const { findSessionRuntimeError } = await import('../session-runtime-error.js');
  expect(findSessionRuntimeError(failure)?.code).not.toBe('tool_discovery_failed');
  expect(x.calls).toEqual([]);
}, 30_000);
