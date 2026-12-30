import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CodexLifecycleTransport } from '../codex-app-server-client.js';
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, homedir: () => `${actual.tmpdir()}/mitzo-launch-offline-home` };
});

const services = vi.hoisted(() => ({ workspace: undefined as unknown }));
vi.mock('../repository-workspace-runtime.js', async (original) => ({
  ...(await original<object>()),
  getOrdinaryWorkspaces: () => services.workspace,
}));
vi.mock('../internal-token.js', () => ({
  INTERNAL_TOKEN: 'offline-session-launch',
  isValidInternalToken: () => false,
  createSignalCallbackToken: () => 'offline-callback',
  revokeSignalCallbackToken() {},
  isValidSignalCallbackToken: () => false,
}));
vi.mock('../mcp-config.js', () => ({
  loadMcpServers: () => ({}),
  getMcpConfigPaths: () => [],
  loadFromFile: () => ({}),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => {
    throw Error('Real model execution forbidden');
  },
}));
vi.mock('../auto-rename.js', () => ({
  shouldAutoRename: () => {
    throw Error('Model naming forbidden');
  },
}));
vi.mock('../notify.js', () => ({ sendTurnCompleteNotification: vi.fn(async () => {}) }));
vi.mock('../pushover.js', () => ({ sendTurnCompleteNotification: vi.fn(async () => {}) }));
vi.mock('../goal-client.js', () => ({
  createGoal: vi.fn(async () => null),
  reportUsage: vi.fn(async () => {}),
  deriveGoalTitle: () => 'Offline',
}));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// The first stage used to load the whole chat runtime graph cold inside its own
// 20 s budget: 4.1 s locally against 0.65 s for each later stage, and over 20 s
// under parallel CPU load, after which its abandoned body raced the next stage.
// Load the graph once under its own deadline; every stage still evaluates fresh
// modules after vi.resetModules().
beforeAll(async () => {
  await import('./fixtures/owned-ordinary-workspace-runtime.js');
  const chat = await import('../chat.js');
  const { closeAgentLibrary } = await import('../agent-library-runtime.js');
  closeAgentLibrary();
  chat.eventStore.close();
}, 120_000);

const CHILD_RELEASE_DEADLINE_MS = 5_000;
/**
 * Revokes the operator login and waits a bounded time for the launched child to
 * leave the registry. If it does not, closes the child transport itself and fails
 * with a stable code. A teardown failure never replaces the stage's own failure.
 */
async function releaseLaunchedChild(input: {
  revoke: () => void;
  childId: string | null;
  isRegistered: (childId: string) => boolean;
  closeTransport: () => void;
  failure: unknown;
}) {
  input.revoke();
  const childId = input.childId;
  if (!childId) return;
  const released = (timeout: number) =>
    vi.waitFor(() => expect(input.isRegistered(childId)).toBe(false), { timeout, interval: 20 });
  try {
    await released(CHILD_RELEASE_DEADLINE_MS);
    return;
  } catch (cause) {
    input.closeTransport();
    let closed = true;
    try {
      await released(1_000);
    } catch {
      closed = false;
    }
    const error = Object.assign(
      Error(
        `owned_runtime_teardown_timeout: child ${childId} stayed registered ${CHILD_RELEASE_DEADLINE_MS} ms after login revocation; ` +
          (closed
            ? 'closing its transport released it'
            : 'it stayed registered after its transport closed'),
        { cause },
      ),
      { code: 'owned_runtime_teardown_timeout' },
    );
    if (input.failure === undefined) throw error;
    // Keep the stage's own failure as the reported cause; record the teardown one.
    console.error(
      JSON.stringify({
        stage: 'owned_runtime_teardown',
        code: error.code,
        childId,
        transportCloseReleased: closed,
      }),
    );
  }
}

it.each([
  'normal',
  'coordinator-tools',
  'before-reservation',
  'after-reservation',
  'before-dispatch',
  'remove-prepared',
  'disk-runs-out',
] as const)(
  'starts or resumes real ordinary ownership exactly once after %s',
  async (stage) => {
    vi.resetModules();
    for (const name of [
      'CODEX_HOME',
      'MITZO_KEYCHAIN_HELPER',
      'MITZO_KEYCHAIN_CONNECTIONS_DIR',
      'MITZO_ORDINARY_OPENSHELL_CODEX_TARGET_FILE',
      'MITZO_KNOWLEDGE_LIBRARY_CONFIG',
      'MITZO_WORKSPACE_RUNTIME_CONFIG',
    ])
      vi.stubEnv(name, undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw Error('External network forbidden');
      }),
    );
    const { ownedOrdinaryRuntimeFixture } =
      await import('./fixtures/owned-ordinary-workspace-runtime.js');
    const f = await ownedOrdinaryRuntimeFixture(cleanups, {
      chatRoute: true,
      tools: ['AgentCommunication', 'TaskExecution', 'StartSession', 'SessionTimers'].map(
        (name) => ({ id: `mitzo:${name}`, version: 1 }),
      ),
    });
    services.workspace = f.workspaces;
    const chat = await import('../chat.js');
    const { closeAgentLibrary } = await import('../agent-library-runtime.js');
    cleanups.push(() => {
      closeAgentLibrary();
      chat.eventStore.close();
    });
    const native = await import('../codex-app-server-client.js');
    const { revokeAuthSession } = await import('../auth.js');
    let lifecycle: CodexLifecycleTransport | undefined;
    let closed = false;
    const raw = f.first.rpc.request.getMockImplementation()!;
    f.first.rpc.request.mockImplementation(async (method: string) => {
      if (method === 'thread/start' || method === 'thread/resume')
        return {
          thread: { id: 'launch-thread' },
          model: 'fixture-model',
          modelProvider: 'openai',
        } as never;
      if (method === 'turn/start') return { turn: { id: 'launch-turn' } } as never;
      if (method === 'turn/interrupt') return {} as never;
      return raw(method);
    });
    f.first.rpc.close.mockImplementation(() => {
      if (!closed) {
        closed = true;
        lifecycle?.onClose?.(Error('Offline close'));
      }
    });
    const launch = vi
      .spyOn(native.CodexAppServerClient, 'launchIsolated')
      .mockImplementation((_home, _env, callbacks) => {
        lifecycle = callbacks;
        // Each launch gets a transport of its own to close.
        closed = false;
        return f.first.rpc as unknown as ReturnType<
          typeof native.CodexAppServerClient.launchIsolated
        >;
      });
    for (const method of ['launch', 'launchOpenShell'] as const)
      vi.spyOn(native.CodexAppServerClient, method).mockImplementation(() => {
        throw Error('Alternate provider forbidden');
      });
    const { SessionLaunchStore } = await import('../session-launch-store.js');
    const { SessionLaunchService } = await import('../session-launch-service.js');
    const { createSessionLaunchPort } = await import('../session-launch-runtime.js');
    const { withAgentLibraryRecoveryAuthorization, captureAgentLibraryAuthorization } =
      await import('../agent-library-transport.js');
    const store = new SessionLaunchStore(join(f.configuredWorkspace, '.mitzo', 'events.db'));
    cleanups.push(() => store.close());
    // Runs first: a body abandoned by its timeout loses authority before the
    // stores close, instead of continuing into the next stage.
    cleanups.push(() => f.signal.abort(Error('Stage ended')));
    const port = createSessionLaunchPort();
    const originalStart = port.start;
    let startupError: unknown;
    vi.spyOn(port, 'start').mockImplementation(async (...args) => {
      try {
        return await originalStart(...args);
      } catch (error) {
        startupError = error;
        throw error;
      }
    });
    const service = new SessionLaunchService(store, port);
    const proposal = store.propose({
      operatorId: 'user',
      sourceSessionId: f.first.receipt.sessionId,
      requestId: randomUUID(),
      title: 'Reviewed ordinary launch',
      prompt: 'Write the reviewed report.',
      configuration: {
        version: 1,
        runtime: {
          version: 1,
          account: {
            accountId: f.binding.accountId,
            model: 'fixture-model',
            reasoningEffort: 'low',
          },
          accountReference: f.first.receipt.settings.binding.account,
          agentProfile: { profileId: f.agentProfile.profileId, revision: f.agentProfile.revision },
          execution: { location: 'local', targetId: 'ordinary-fixture-local' },
        },
        mode: 'agent',
        isolation: true,
        repositoryWorkspaceId: null,
        contextBlocks: [],
        extraTools:
          stage === 'coordinator-tools'
            ? ['AgentCommunication', 'TaskExecution', 'StartSession', 'SessionTimers']
            : [],
      },
    });
    const edits = {
      title: proposal.title,
      prompt: proposal.prompt,
      configuration: proposal.configuration,
    };
    const authority = {
      operatorConnectionId: f.operatorConnectionId,
      authSessionId: f.auth.id,
      signal: f.signal.signal,
      assertCurrent: () => {
        f.signal.signal.throwIfAborted();
      },
    };
    let childId: string | null = null;
    let failure: unknown;
    try {
      expect(launch).not.toHaveBeenCalled();
      let created: Awaited<ReturnType<typeof service.approve>>;
      if (stage === 'disk-runs-out') {
        const assertSpace = port.assertSpace.bind(port);
        // Space is there at the preflight and gone at the workspace claim.
        vi.spyOn(port, 'assertSpace').mockImplementationOnce(async (configuration) => {
          await assertSpace(configuration);
          vi.stubEnv('MITZO_DISK_FLOOR_GB', '99999999');
        });
        type Operator = Omit<typeof authority, 'operatorConnectionId'> & {
          operatorConnectionId: string;
        };
        const asOperator = <T>(action: (current: Operator) => Promise<T>) =>
          withAgentLibraryRecoveryAuthorization(f.auth, async (operatorConnectionId) =>
            action({ ...authority, operatorConnectionId: operatorConnectionId! }),
          );
        const stopped = await asOperator((current) =>
          service.approve(proposal.proposalId, 'user', edits, proposal.revision, current),
        );
        const advice =
          /^Not enough disk: .* GB free, need 99999999 GB\. Nothing ran, and this request cannot be resumed\..*start it again as a new request\.$/;
        expect(stopped.state).toBe('failed');
        expect(stopped.error).toMatch(advice);
        expect(
          f.first.rpc.request.mock.calls.filter(([method]) => method === 'turn/start'),
        ).toHaveLength(0);
        // The card reads the same on its next refresh, and is not resumable.
        const refreshed = await asOperator((current) =>
          service.refresh(proposal.proposalId, 'user', current),
        );
        expect(refreshed).toEqual(stopped);
        await expect(
          asOperator((current) =>
            service.resume(proposal.proposalId, 'user', refreshed.revision, current),
          ),
        ).rejects.toThrow(/Startup changed/);
        // The advised next step, once there is space again.
        vi.stubEnv('MITZO_DISK_FLOOR_GB', undefined);
        const again = store.propose({
          operatorId: 'user',
          sourceSessionId: f.first.receipt.sessionId,
          requestId: randomUUID(),
          ...edits,
        });
        const restarted = await asOperator((current) =>
          service.approve(again.proposalId, 'user', edits, again.revision, current),
        );
        childId = restarted.childSessionId;
        expect(childId).not.toBe(stopped.childSessionId);
        expect(restarted.state, restarted.error).toMatch(/created|running/);
        await vi.waitFor(() =>
          expect(
            f.first.rpc.request.mock.calls.filter(([method]) => method === 'turn/start'),
          ).toHaveLength(1),
        );
        expect((await service.refresh(again.proposalId, 'user', authority)).state).toBe('running');
        // The refused command stays retained and was never dispatched.
        expect(chat.eventStore.getOrdinaryCommandAdmission(stopped.commandId!)?.state).toBe(
          'uncertain',
        );
        return;
      }
      if (stage === 'before-reservation') {
        store.approve(proposal.proposalId, 'user', edits, proposal.revision);
        store.claimStart(proposal.proposalId);
        created = await service.refresh(proposal.proposalId, 'user', authority);
      } else {
        const interruption =
          stage === 'after-reservation'
            ? vi
                .spyOn(chat.eventStore, 'prepareOrdinaryWorkspaceSession')
                .mockImplementationOnce(() => {
                  throw Error('Offline interruption after reservation');
                })
            : stage === 'before-dispatch' || stage === 'remove-prepared'
              ? vi
                  .spyOn(
                    await import('../ordinary-scoped-command.js'),
                    'dispatchOwnedOrdinaryCommand',
                  )
                  .mockRejectedValueOnce(Error('Offline interruption before dispatch'))
              : undefined;
        created = await withAgentLibraryRecoveryAuthorization(
          f.auth,
          async (operatorConnectionId) =>
            service.approve(proposal.proposalId, 'user', edits, proposal.revision, {
              ...authority,
              operatorConnectionId: operatorConnectionId!,
            }),
        );
        interruption?.mockRestore();
      }
      if (stage === 'remove-prepared') {
        childId = created.childSessionId;
        expect(childId).toBeTruthy();
        expect(created.state).toBe('uncertain');
        const { getCodexConversationStore } = await import('../codex-chat-session.js');
        const { createSessionRemovalRuntime } = await import('../session-removal-runtime.js');
        const { SessionResourceRemovalService } = await import('../session-resource-removal.js');
        const nativeStore = getCodexConversationStore();
        expect(nativeStore.hasConversation(childId!)).toBe(false);
        const commands = vi.spyOn(nativeStore, 'commands');
        const stopped = vi.spyOn(nativeStore, 'assertRepositoryTaskStopped');
        const removalRuntime = createSessionRemovalRuntime({
          events: chat.eventStore,
          registry: chat.registry,
          tasks: { getTree: () => [], getTelosExecutionBinding: () => null },
          native: () => nativeStore,
          stop: chat.stopChat,
        });
        const removal = new SessionResourceRemovalService({
          ...removalRuntime,
          store: chat.eventStore.removals,
          cancelPrompts: async () => {},
        });
        const preparedRemoval = await removal.prepare(childId!, authority.assertCurrent);
        expect(preparedRemoval.preparationCompleted).toBe(true);
        removalRuntime.assertSettled(childId!);
        expect(commands).not.toHaveBeenCalled();
        expect(stopped).not.toHaveBeenCalled();
        const metadata = vi.spyOn(chat.eventStore, 'prepareOrdinaryWorkspaceSession');
        const title = vi.spyOn(chat.eventStore, 'upsertSession');
        await expect(
          service.resume(proposal.proposalId, 'user', created.revision, authority),
        ).rejects.toThrow(/being removed/);
        expect(metadata).not.toHaveBeenCalled();
        expect(title).not.toHaveBeenCalled();
        removal.keep(childId!, preparedRemoval.operationId, authority.assertCurrent);
        chat.eventStore.hideSession(childId!);
        await expect(
          service.resume(proposal.proposalId, 'user', created.revision, authority),
        ).rejects.toThrow(/hidden/);
        expect(metadata).not.toHaveBeenCalled();
        expect(title).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
        return;
      }
      if (stage !== 'normal' && stage !== 'coordinator-tools') {
        expect(created.state).toBe('uncertain');
        expect(launch).not.toHaveBeenCalled();
        const originalWorkspace = f.workspaces.getOrdinaryWorkspaceForOperation(
          created.allocationId!,
        );
        const originalCommandId = created.commandId;
        const resumed = await withAgentLibraryRecoveryAuthorization(
          f.auth,
          async (operatorConnectionId) =>
            service.resume(proposal.proposalId, 'user', created.revision, {
              ...authority,
              operatorConnectionId: operatorConnectionId!,
            }),
        );
        expect(resumed.allocationId).toBe(created.allocationId);
        expect(resumed.commandId).toBe(originalCommandId);
        if (originalWorkspace)
          expect(resumed.childSessionId).toBe(originalWorkspace.conversationId);
        created = resumed;
      }
      childId = created.childSessionId;
      expect(
        childId,
        startupError instanceof Error ? startupError.stack : String(created.error),
      ).toBeTruthy();
      expect(childId).not.toBe(f.first.receipt.sessionId);
      expect(
        created.state,
        startupError instanceof Error ? startupError.stack : created.error,
      ).toMatch(/created|running/);
      await vi.waitFor(() =>
        expect(
          f.first.rpc.request.mock.calls.filter(([method]) => method === 'turn/start'),
        ).toHaveLength(1),
      );
      const running = await service.refresh(proposal.proposalId, 'user', authority);
      expect(running.state, running.error).toBe('running');
      expect(chat.eventStore.getSession(childId!)?.ordinaryWorkspaceId).toBeTruthy();
      expect(chat.eventStore.getSession(childId!)?.cwd).not.toBe(f.first.reserved.directory);
      expect(
        chat.eventStore.getOrdinaryWorkspaceSessionPreparation(running.allocationId!)
          ?.firstCommandId,
      ).toBe(running.commandId);
      expect(chat.eventStore.getOrdinaryCommandAdmission(running.commandId!)?.state).toBe(
        'consumed',
      );
      expect(chat.registry.findBySessionId(childId!)?.session.sessionAllowList.size).toBe(0);
      const retainedOwner = chat.registry.findBySessionId(childId!)!.session.ownerConnectionId;
      expect(retainedOwner).toMatch(/^native-host:/);
      expect(captureAgentLibraryAuthorization(retainedOwner).auth.id).toBe(f.auth.id);
      expect(store.forSession(childId!, 'user')).toHaveLength(1);
      expect(
        await service.approve(proposal.proposalId, 'user', edits, proposal.revision, authority),
      ).toEqual(running);
      expect(launch).toHaveBeenCalledOnce();
      if (stage === 'coordinator-tools') {
        const thread = f.first.rpc.request.mock.calls.find(([method]) => method === 'thread/start');
        const tools = (thread?.[1] as { dynamicTools: Array<{ name: string }> }).dynamicTools;
        for (const name of ['AgentCommunication', 'TaskExecution', 'StartSession', 'SessionTimers'])
          expect(tools.map((tool) => tool.name)).toContain(name);
      }
      expect(f.forbidden).not.toHaveBeenCalled();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await releaseLaunchedChild({
        revoke: () => revokeAuthSession(f.auth),
        childId,
        isRegistered: (id) => Boolean(chat.registry.findBySessionId(id)),
        closeTransport: () => f.first.rpc.close(),
        failure,
      });
    }
  },
  20000,
);
