import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionLaunchConfig, SymposiumProfileDefinition } from '@mitzo/protocol';
import {
  createSessionLaunchPort,
  isLocalCodexLaunchProvider,
  prepareTelosSessionSettings,
  qualifyTelosSessionLaunchConfig,
  resolveSessionLaunchProposalRoute,
  SESSION_LAUNCH_ACCOUNT_UNRESOLVED,
  SESSION_LAUNCH_ROUTE_UNAVAILABLE,
  SESSION_LAUNCH_TARGET_MISMATCH,
  SESSION_LAUNCH_UNSUPPORTED_ACCOUNT,
  sessionLaunchRepositoryWorkspaceId,
  sessionLaunchStartupBlocker,
  TELOS_SESSION_CODEX_ONLY,
} from '../session-launch-runtime.js';
import type { RetainedSessionLaunch } from '../session-launch-store.js';
const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  reserve: vi.fn(),
  prepareSession: vi.fn(),
  dispatch: vi.fn(),
  ack: vi.fn(),
  commands: vi.fn(),
  workspaceOperation: vi.fn(),
  revalidate: vi.fn(),
  assertDiskSpace: vi.fn(),
  preparation: vi.fn(),
  sendCommand: vi.fn(),
  hasNative: vi.fn(),
  sessionMeta: vi.fn(),
  removalFence: vi.fn(),
  inventory: vi.fn(),
  sdkCustody: vi.fn(),
  sdkAdmission: vi.fn(),
  executionAdmission: vi.fn(),
  upsert: vi.fn(),
  rename: vi.fn(),
  selectRepository: vi.fn(),
  prepareRepositorySession: vi.fn(),
  repositoryRecord: vi.fn(),
  repositoryPreparation: vi.fn(),
  mkdir: vi.fn(),
  resolve: vi.fn(),
  selectedTools: undefined as SymposiumProfileDefinition['tools'],
  binding: {
    accountId: 'personal',
    accountLabel: 'Personal',
    provider: 'openai-codex' as const,
    profileRevision: 'v1',
    model: 'fixture-model',
  },
  runtime: {
    version: 2 as const,
    account: { accountId: 'personal', provider: 'openai-codex' as const, profileRevision: 'v1' },
    harness: { implementation: 'codex' as const },
    execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target-v1' },
  },
}));
vi.mock('../agent-library-transport.js', () => ({
  captureAgentLibraryAuthorization: () => ({ auth: { id: 'login' }, assertCurrent: () => {} }),
}));
vi.mock('../account-profiles.js', () => ({
  loadAccountProfiles: () => ({ resolve: mocks.resolve, validateModelSelection: () => {} }),
}));
vi.mock('../ordinary-local-codex-entry.js', () => ({
  ordinaryRepositoryRuntimeInventory: (location: string, harness: string) => ({
    catalog: {
      resolve: () => (
        mocks.inventory(location, harness),
        { status: 'compatible', binding: mocks.runtime }
      ),
    },
    result: {
      capabilityRevision: 'catalog-v1',
      routes: [
        {
          account: mocks.runtime.account,
          harness: mocks.runtime.harness.implementation,
          targetId: 'mac',
          modes: ['ask', 'agent', 'auto'],
        },
      ],
      accounts: [
        {
          account: mocks.runtime.account,
          modelDiscovery: { stale: false },
          models: [{ id: 'fixture-model', reasoningEfforts: ['high'] }],
        },
      ],
    },
  }),
}));
vi.mock('../agent-library-runtime.js', () => ({ getAgentLibrary: () => ({}) }));
vi.mock('../ordinary-codex-agent-profile.js', () => ({
  readOrdinaryCodexAgentProfile: () => ({
    profileId: 'default',
    revision: 1,
    kind: 'builtin',
    definition: { name: 'Default', tools: mocks.selectedTools },
  }),
  ordinaryCodexAgentProfileRouteProjection: () => ({ agentProfileRejections: [] }),
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<object>()),
  mkdirSync: mocks.mkdir,
}));
vi.mock('../repository-workspace-runtime.js', () => ({
  getLocalRepositoryWorkspaces: () => ({
    selectLocalRepository: mocks.selectRepository,
    prepareOrdinarySession: mocks.prepareRepositorySession,
    get: mocks.repositoryRecord,
  }),
  getOrdinaryWorkspaces: () => ({
    prepareOrdinaryWorkspace: mocks.prepare,
    reserveOrdinaryWorkspace: mocks.reserve,
    getOrdinaryWorkspaceForOperation: mocks.workspaceOperation,
    revalidateOrdinaryWorkspace: mocks.revalidate,
  }),
}));
vi.mock('../disk-guard.js', async (original) => ({
  ...(await original<object>()),
  assertDiskSpaceForAllocation: mocks.assertDiskSpace,
}));
vi.mock('../ordinary-workspace-runtime.js', () => ({
  ordinaryWorkspaceTaskRoot: () => '/ordinary-root',
}));
vi.mock('../ordinary-scoped-command.js', () => ({ dispatchOwnedOrdinaryCommand: mocks.dispatch }));
vi.mock('../chat.js', () => ({
  eventStore: {
    prepareOrdinaryWorkspaceSession: mocks.prepareSession,
    upsertSession: mocks.upsert,
    markManuallyRenamed: mocks.rename,
    getOrdinaryWorkspaceSessionPreparation: mocks.preparation,
    getOrdinarySessionPreparation: mocks.repositoryPreparation,
    getSendCommand: mocks.sendCommand,
    getOrdinaryCommandAdmission: () => ({ state: 'consumed' }),
    getOrdinaryLocalVertexCustody: mocks.sdkCustody,
    getOrdinaryLocalVertexCommandAdmission: mocks.sdkAdmission,
    getExecutionAdmission: mocks.executionAdmission,
    getSession: mocks.sessionMeta,
    removals: { assertAdmissible: mocks.removalFence },
  },
  registry: { findBySessionId: () => null },
  BASE_REPO: '/base',
}));
vi.mock('../codex-chat-session.js', () => ({
  getCodexConversationStore: () => ({
    hasConversation: mocks.hasNative,
    acceptedProviderTurnForCommand: mocks.ack,
    commands: mocks.commands,
  }),
}));
const configuration: SessionLaunchConfig = {
  version: 1,
  runtime: {
    version: 1,
    account: { accountId: 'personal', model: 'fixture-model', reasoningEffort: 'high' },
    accountReference: mocks.runtime.account,
    agentProfile: { profileId: 'default', revision: 1, kind: 'builtin' },
    execution: { location: 'local', targetId: 'mac' },
  },
  mode: 'agent',
  isolation: true,
  repositoryWorkspaceId: null,
  contextBlocks: [],
  extraTools: [],
};
const record = {
  proposalId: 'proposal',
  title: 'Reviewed title',
  prompt: 'Reviewed handoff',
  configuration,
  allocationId: 'allocation',
  commandId: 'command',
} as RetainedSessionLaunch;
const authority = {
  operatorConnectionId: 'authenticated-operation',
  authSessionId: 'login',
  signal: new AbortController().signal,
  assertCurrent: () => {},
};
const codexBinding = mocks.binding;
const codexRuntime = mocks.runtime;
const claudeAccount = {
  accountId: 'claude',
  provider: 'anthropic-claude' as const,
  profileRevision: 'v1',
};
const claudeConfiguration: SessionLaunchConfig = {
  ...configuration,
  runtime: {
    ...configuration.runtime,
    account: { accountId: 'claude', model: 'fixture-model', reasoningEffort: 'high' },
    accountReference: claudeAccount,
  },
};
const claudeRecord = { ...record, configuration: claudeConfiguration } as RetainedSessionLaunch;
function useClaude() {
  mocks.binding = { ...codexBinding, ...claudeAccount, accountLabel: 'Personal Claude' } as never;
  mocks.runtime = {
    ...codexRuntime,
    account: claudeAccount,
    harness: { implementation: 'claude-sdk' },
  } as never;
  mocks.sessionMeta.mockReturnValue({ accountBinding: mocks.binding });
  mocks.prepare.mockResolvedValue({ preparationId: 'preparation', runtimeBinding: mocks.runtime });
}
const claudeWorkspaceId = sessionLaunchRepositoryWorkspaceId('allocation');
const claudeTaskRoot = '/base/.claude/repository-tasks';
const claudeReceipt = () => ({
  version: 1,
  allocationOperationId: 'allocation',
  sessionId: 'child',
  workspaceId: claudeWorkspaceId,
  preparationFingerprint: 'repository-fingerprint',
  firstCommandId: null as string | null,
  settings: {
    binding: mocks.runtime,
    selection: {
      version: 1,
      agent: configuration.runtime.agentProfile,
      context: { source: 'none', revision: null },
      permission: { mode: 'agent', revision: 0 },
      model: 'fixture-model',
      thinking: 'high',
    },
    repositoryWorkspaceId: claudeWorkspaceId,
  },
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.binding = codexBinding;
  mocks.runtime = codexRuntime;
  mocks.resolve.mockImplementation(() => mocks.binding);
  mocks.sdkCustody.mockReturnValue(undefined);
  mocks.repositoryPreparation.mockReturnValue(undefined);
  mocks.selectRepository.mockResolvedValue({ id: claudeWorkspaceId });
  mocks.prepareRepositorySession.mockImplementation(async () => ({ receipt: claudeReceipt() }));
  mocks.repositoryRecord.mockReturnValue({
    id: claudeWorkspaceId,
    sandbox: false,
    hostReservation: { taskRoot: claudeTaskRoot },
  });
  mocks.sdkAdmission.mockReturnValue(undefined);
  mocks.executionAdmission.mockReturnValue(undefined);
  mocks.selectedTools = undefined;
  mocks.prepare.mockResolvedValue({ preparationId: 'preparation', runtimeBinding: mocks.runtime });
  mocks.reserve.mockImplementation(async (input) => ({
    id: 'workspace',
    conversationId: 'child',
    directory: '/ordinary-root/child',
    hostReservation: { taskRoot: '/ordinary-root' },
    preparationFingerprint: 'fingerprint',
    settings: input.settings,
    preparationId: input.preparationId,
    binding: input.binding,
    agentProfile: input.agentProfile,
  }));
  mocks.dispatch.mockResolvedValue({ dispatched: true, sessionId: 'child' });
  mocks.ack.mockReturnValue(undefined);
  mocks.preparation.mockReturnValue({
    sessionId: 'child',
    settings: { workspace: { preparationId: 'preparation' } },
  });
  mocks.sendCommand.mockReturnValue({ sessionId: 'child' });
  mocks.hasNative.mockReturnValue(true);
  mocks.sessionMeta.mockReturnValue({ accountBinding: mocks.binding });
  mocks.removalFence.mockImplementation(() => {});
  mocks.workspaceOperation.mockReturnValue(undefined);
  mocks.revalidate.mockResolvedValue(undefined);
  mocks.commands.mockReturnValue([
    { id: 'command', prompt: 'Reviewed handoff', model: 'fixture-model', reasoningEffort: 'high' },
  ]);
});
it('reuses ordinary native dispatch with the approved choices and durable IDs', async () => {
  const port = createSessionLaunchPort();
  const prepared = vi.fn();
  await port.start(record, authority, prepared);
  expect(prepared).toHaveBeenCalledWith('child', 'preparation');
  const call = mocks.dispatch.mock.calls[0][0];
  expect(call).toMatchObject({
    commandId: 'command',
    preparationOperationId: 'allocation',
    workspaceKind: 'ordinary',
    command: {
      payload: { text: 'Reviewed handoff' },
      selection: {
        permission: { mode: 'agent', revision: 0 },
        model: 'fixture-model',
        thinking: 'high',
      },
    },
  });
  expect(call.transport.isOpen()).toBe(true);
  expect(call).not.toHaveProperty('adviserScope');
  expect(mocks.upsert).toHaveBeenCalledWith({ sessionId: 'child', summary: 'Reviewed title' });
});
it('prepares the independent Telos child tuple without allocating a session or command', async () => {
  const settings = await prepareTelosSessionSettings(configuration, authority);
  expect(settings).toMatchObject({
    version: 2,
    binding: mocks.runtime,
    selection: {
      agent: configuration.runtime.agentProfile,
      model: 'fixture-model',
      permission: { mode: 'agent' },
    },
  });
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.reserve).not.toHaveBeenCalled();
  expect(mocks.prepareSession).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
it('refuses repository preparation without native primitives before any workspace effect', async () => {
  mocks.selectedTools = [{ id: 'mitzo:PrepareLocalRepository', version: 1 }];
  const selected = {
    ...record,
    configuration: { ...configuration, extraTools: ['PrepareLocalRepository'] },
  };
  await expect(createSessionLaunchPort().start(selected, authority, vi.fn())).rejects.toThrow(
    /Bash.*Read.*Write.*Edit/,
  );
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.reserve).not.toHaveBeenCalled();
  expect(mocks.prepareSession).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
it.each(['openshell', 'claude'] as const)(
  'rejects an unsupported Telos child %s route before preparation',
  async (route) => {
    const selected = structuredClone(configuration);
    if (route === 'openshell')
      selected.runtime.execution = { location: 'openshell', targetId: 'shell' };
    else
      selected.runtime.accountReference = {
        accountId: 'claude',
        provider: 'claude',
        profileRevision: 'v1',
      } as never;
    await expect(prepareTelosSessionSettings(selected, authority)).rejects.toThrow();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.prepareSession).not.toHaveBeenCalled();
  },
);
it('admits Codex and Claude accounts at proposal but keeps Telos workers Codex-only', () => {
  expect(sessionLaunchStartupBlocker(configuration)).toBeNull();
  expect(sessionLaunchStartupBlocker(configuration, 'telos')).toBeNull();
  for (const provider of ['anthropic-claude', 'anthropic-vertex', 'anthropic-api']) {
    const claude = structuredClone(claudeConfiguration);
    claude.runtime.accountReference = { ...claudeAccount, provider } as never;
    expect(sessionLaunchStartupBlocker(claude)).toBeNull();
    expect(sessionLaunchStartupBlocker(claude, 'telos')).toBe(TELOS_SESSION_CODEX_ONLY);
  }
  const gemini = structuredClone(claudeConfiguration);
  gemini.runtime.accountReference = { ...claudeAccount, provider: 'google-vertex' } as never;
  expect(sessionLaunchStartupBlocker(gemini)).toBe(SESSION_LAUNCH_UNSUPPORTED_ACCOUNT);
});
it('refuses a Claude Telos child before preparation until worker startup supports it', async () => {
  useClaude();
  await expect(prepareTelosSessionSettings(claudeConfiguration, authority)).rejects.toThrow(
    TELOS_SESSION_CODEX_ONLY,
  );
  await expect(qualifyTelosSessionLaunchConfig(claudeConfiguration, authority)).rejects.toThrow(
    TELOS_SESSION_CODEX_ONLY,
  );
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it('rejects an account provider without a supported launch engine before workspace effects', async () => {
  mocks.binding = { ...codexBinding, provider: 'google-vertex' } as never;
  await expect(createSessionLaunchPort().validate(configuration, authority)).rejects.toThrow(
    SESSION_LAUNCH_UNSUPPORTED_ACCOUNT,
  );
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it('checks free space on the volume each engine allocates its workspace on', async () => {
  const port = createSessionLaunchPort();
  await port.assertSpace(configuration);
  expect(mocks.assertDiskSpace).toHaveBeenLastCalledWith('workspace', '/ordinary-root');
  const claude = structuredClone(configuration);
  claude.runtime.accountReference = {
    accountId: 'claude',
    provider: 'anthropic-claude',
    profileRevision: 'v1',
  };
  const { BASE_REPO } = await import('../chat.js');
  await port.assertSpace(claude);
  expect(mocks.assertDiskSpace).toHaveBeenLastCalledWith(
    'workspace',
    `${BASE_REPO}/.claude/repository-tasks`,
  );
  mocks.assertDiskSpace.mockImplementationOnce(() => {
    throw new Error('full');
  });
  await expect(port.assertSpace(configuration)).rejects.toThrow('full');
});
const enMaasAccount = {
  accountId: 'openai-enmaas',
  provider: 'openai' as const,
  profileRevision: 'v1',
};
const enMaasConfiguration: SessionLaunchConfig = {
  ...configuration,
  runtime: {
    ...configuration.runtime,
    account: { accountId: 'openai-enmaas', model: 'fixture-model', reasoningEffort: 'high' },
    accountReference: enMaasAccount,
  },
};
function useEnMaas() {
  mocks.binding = { ...codexBinding, ...enMaasAccount, accountLabel: 'enMaas' } as never;
  mocks.runtime = { ...codexRuntime, account: enMaasAccount } as never;
  mocks.sessionMeta.mockReturnValue({ accountBinding: mocks.binding });
  mocks.prepare.mockResolvedValue({ preparationId: 'preparation', runtimeBinding: mocks.runtime });
}
it('starts a reviewed enMaas OpenAI-compatible account on Local Codex, as New chat does', async () => {
  useEnMaas();
  expect(sessionLaunchStartupBlocker(enMaasConfiguration)).toBeNull();
  expect(sessionLaunchStartupBlocker(enMaasConfiguration, 'telos')).toBeNull();
  const prepared = vi.fn();
  await createSessionLaunchPort().start(
    { ...record, configuration: enMaasConfiguration } as RetainedSessionLaunch,
    authority,
    prepared,
  );
  expect(mocks.inventory).toHaveBeenCalledWith('local', 'codex');
  expect(prepared).toHaveBeenCalledWith('child', 'preparation');
  expect(mocks.dispatch.mock.calls[0][0]).toMatchObject({
    workspaceKind: 'ordinary',
    command: { runtime: { account: enMaasAccount, harness: 'codex', targetId: 'mac' } },
  });
  expect(mocks.dispatch.mock.calls[0][0]).not.toHaveProperty('ownerConnectionId');
  expect(mocks.selectRepository).not.toHaveBeenCalled();
  expect(mocks.prepareRepositorySession).not.toHaveBeenCalled();
});
it('prepares an enMaas Telos child on Local Codex, and TelosStartSlice admits the same providers', async () => {
  useEnMaas();
  await expect(prepareTelosSessionSettings(enMaasConfiguration, authority)).resolves.toMatchObject({
    version: 2,
    binding: { account: enMaasAccount, harness: { implementation: 'codex' } },
  });
  for (const provider of ['openai-codex', 'openai'])
    expect(isLocalCodexLaunchProvider(provider)).toBe(true);
  for (const provider of [
    'anthropic-claude',
    'anthropic-vertex',
    'anthropic-api',
    'google-vertex',
    'unknown',
    undefined,
  ])
    expect(isLocalCodexLaunchProvider(provider)).toBe(false);
});
it('still refuses providers New chat cannot start locally, for sessions and Telos children', async () => {
  for (const provider of ['google-vertex', 'unknown']) {
    mocks.binding = { ...codexBinding, provider } as never;
    await expect(createSessionLaunchPort().validate(configuration, authority)).rejects.toThrow(
      SESSION_LAUNCH_UNSUPPORTED_ACCOUNT,
    );
    await expect(qualifyTelosSessionLaunchConfig(configuration, authority)).rejects.toThrow(
      TELOS_SESSION_CODEX_ONLY,
    );
  }
  const openshell = structuredClone(enMaasConfiguration);
  openshell.runtime.execution = { location: 'openshell', targetId: 'shell' };
  useEnMaas();
  await expect(createSessionLaunchPort().validate(openshell, authority)).rejects.toThrow(
    /Local Mac/,
  );
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it('requalifies an enMaas launch at approval: stale identity or a non-Codex host is refused', async () => {
  useEnMaas();
  const stale = structuredClone(enMaasConfiguration);
  stale.runtime.accountReference = { ...enMaasAccount, profileRevision: 'old' };
  await expect(createSessionLaunchPort().validate(stale, authority)).rejects.toThrow(
    /saved account identity changed/,
  );
  const missing = structuredClone(enMaasConfiguration);
  missing.runtime.accountReference = null;
  await expect(createSessionLaunchPort().validate(missing, authority)).rejects.toThrow(
    /saved account identity changed or is missing/,
  );
  const vertexHost = structuredClone(enMaasConfiguration);
  vertexHost.runtime.execution = { location: 'local', targetId: 'host-mac-vertex' };
  await expect(createSessionLaunchPort().validate(vertexHost, authority)).rejects.toThrow(
    /unavailable/,
  );
  expect(mocks.prepare).not.toHaveBeenCalled();
});
describe('proposal route for an agent-edited account', () => {
  // The operator's saved default is a Claude account on the Claude SDK host.
  const claudeDefaultWithEnMaas: SessionLaunchConfig = {
    ...enMaasConfiguration,
    runtime: {
      ...enMaasConfiguration.runtime,
      accountReference: null,
      execution: { location: 'local', targetId: 'host-mac-vertex' },
    },
  };
  it('resolves an account-only override to the Local Codex host New chat uses', async () => {
    useEnMaas();
    const result = await resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
      scope: 'session',
      targetSupplied: false,
    });
    expect(result.blocker).toBeNull();
    expect(result.configuration.runtime.accountReference).toEqual(enMaasAccount);
    expect(result.configuration.runtime.execution).toEqual({ location: 'local', targetId: 'mac' });
    expect(mocks.resolve).toHaveBeenCalledWith('openai-enmaas', 'fixture-model');
    await expect(
      resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
        scope: 'telos',
        targetSupplied: false,
      }),
    ).resolves.toMatchObject({ blocker: null });
  });
  it('blocks, never silently accepts, an agent-supplied host that does not run the account engine', async () => {
    useEnMaas();
    for (const config of [
      claudeDefaultWithEnMaas,
      {
        ...claudeDefaultWithEnMaas,
        runtime: { ...claudeDefaultWithEnMaas.runtime, accountReference: enMaasAccount },
      },
    ]) {
      const result = await resolveSessionLaunchProposalRoute(config, {
        scope: 'session',
        targetSupplied: true,
      });
      expect(result.blocker).toBe(SESSION_LAUNCH_TARGET_MISMATCH);
      expect(result.configuration.runtime.execution.targetId).toBe('host-mac-vertex');
    }
    const matching = structuredClone(claudeDefaultWithEnMaas);
    matching.runtime.execution.targetId = 'mac';
    await expect(
      resolveSessionLaunchProposalRoute(matching, { scope: 'session', targetSupplied: true }),
    ).resolves.toMatchObject({ blocker: null });
  });
  it('names the reason when the account or its engine route cannot be resolved', async () => {
    mocks.resolve.mockImplementation(() => {
      throw Error('Unknown account');
    });
    await expect(
      resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
        scope: 'session',
        targetSupplied: false,
      }),
    ).resolves.toMatchObject({ blocker: SESSION_LAUNCH_ACCOUNT_UNRESOLVED });
    mocks.resolve.mockImplementation(() => mocks.binding);
    mocks.binding = { ...codexBinding, provider: 'google-vertex' } as never;
    await expect(
      resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
        scope: 'session',
        targetSupplied: false,
      }),
    ).resolves.toMatchObject({ blocker: SESSION_LAUNCH_UNSUPPORTED_ACCOUNT });
    useClaude();
    await expect(
      resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
        scope: 'telos',
        targetSupplied: false,
      }),
    ).resolves.toMatchObject({ blocker: TELOS_SESSION_CODEX_ONLY });
    // Configured but absent from the current Local Codex inventory.
    useEnMaas();
    mocks.runtime = { ...codexRuntime, account: { ...enMaasAccount, accountId: 'other' } } as never;
    const missing = await resolveSessionLaunchProposalRoute(claudeDefaultWithEnMaas, {
      scope: 'session',
      targetSupplied: false,
    });
    expect(missing.blocker).toBe(SESSION_LAUNCH_ROUTE_UNAVAILABLE);
    expect(missing.configuration.runtime.execution.targetId).toBe('host-mac-vertex');
  });
  it('keeps a reviewed saved account and host untouched when the agent changed neither', async () => {
    const result = await resolveSessionLaunchProposalRoute(configuration, {
      scope: 'session',
      targetSupplied: false,
    });
    expect(result).toEqual({ configuration, blocker: null });
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
it('starts a reviewed Claude child on a prepared repository session, as New chat does', async () => {
  useClaude();
  const prepared = vi.fn();
  await createSessionLaunchPort().start(claudeRecord, authority, prepared);
  expect(mocks.inventory).toHaveBeenCalledWith('local', 'claude-sdk');
  // The Claude SDK owner admits repository custody only; no ordinary workspace.
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.reserve).not.toHaveBeenCalled();
  expect(mocks.prepareSession).not.toHaveBeenCalled();
  expect(mocks.selectRepository).toHaveBeenCalledWith(
    mocks.binding,
    'primary',
    { runOn: 'local', runtime: { account: claudeAccount, harness: 'claude-sdk', targetId: 'mac' } },
    authority.signal,
    claudeWorkspaceId,
  );
  expect(mocks.prepareRepositorySession).toHaveBeenCalledWith(
    expect.objectContaining({
      allocationOperationId: 'allocation',
      id: claudeWorkspaceId,
      taskRoot: claudeTaskRoot,
      settings: claudeReceipt().settings,
    }),
    expect.anything(),
  );
  expect(prepared).toHaveBeenCalledWith('child', claudeWorkspaceId);
  const call = mocks.dispatch.mock.calls[0][0];
  expect(call).toMatchObject({
    commandId: 'command',
    preparationOperationId: 'allocation',
    workspaceKind: 'repository',
    operatorConnectionId: 'authenticated-operation',
    ownerConnectionId: 'authenticated-operation',
    ownerAuthSessionId: 'login',
    reservation: {
      id: claudeWorkspaceId,
      conversationId: 'child',
      taskRoot: claudeTaskRoot,
      runtimeBinding: mocks.runtime,
      commandFingerprint: 'repository-fingerprint',
    },
    command: {
      runtime: { account: claudeAccount, harness: 'claude-sdk', targetId: 'mac', mode: 'agent' },
      payload: { text: 'Reviewed handoff' },
      selection: { model: 'fixture-model', thinking: 'high' },
    },
  });
  expect(call.onSessionPrepared).toEqual(expect.any(Function));
});
it('recovers a Claude child on its original repository receipt without another selection', async () => {
  useClaude();
  const retained = { ...claudeRecord, childSessionId: 'child' } as RetainedSessionLaunch;
  mocks.repositoryPreparation.mockReturnValue(claudeReceipt());
  await createSessionLaunchPort().start(retained, authority, vi.fn());
  expect(mocks.selectRepository).not.toHaveBeenCalled();
  expect(mocks.prepareRepositorySession).not.toHaveBeenCalled();
  expect(mocks.dispatch).toHaveBeenCalledOnce();
  for (const changed of [
    { ...claudeReceipt(), workspaceId: 'other' },
    { ...claudeReceipt(), firstCommandId: 'other-command' },
    { ...claudeReceipt(), sessionId: 'other-child' },
  ]) {
    mocks.dispatch.mockClear();
    mocks.repositoryPreparation.mockReturnValue(changed);
    await expect(createSessionLaunchPort().start(retained, authority, vi.fn())).rejects.toThrow(
      /settings changed/,
    );
    expect(mocks.dispatch).not.toHaveBeenCalled();
  }
  // A retained child without its receipt never allocates a replacement.
  mocks.repositoryPreparation.mockReturnValue(undefined);
  await expect(createSessionLaunchPort().start(retained, authority, vi.fn())).rejects.toThrow(
    /cannot be allocated/,
  );
  expect(mocks.selectRepository).not.toHaveBeenCalled();
});
it('keeps the Codex dispatch owner unchanged', async () => {
  await createSessionLaunchPort().start(record, authority, vi.fn());
  expect(mocks.inventory).toHaveBeenCalledWith('local', 'codex');
  expect(mocks.dispatch.mock.calls[0][0]).not.toHaveProperty('ownerConnectionId');
});
it('reports a Claude child running only after its exact reviewed input entered the SDK', async () => {
  useClaude();
  const port = createSessionLaunchPort();
  const consumed = {
    state: 'consumed',
    selection: { model: 'fixture-model', thinking: 'high' },
  };
  mocks.sendCommand.mockReturnValue({ sessionId: 'child', payload: { text: 'Reviewed handoff' } });
  mocks.sdkAdmission.mockReturnValue(consumed);
  mocks.sdkCustody.mockReturnValue({ sessionId: 'child' });
  mocks.repositoryPreparation.mockReturnValue(claudeReceipt());
  // Consumed admission without an execution admission is not a started turn.
  expect(await port.inspect(claudeRecord, authority)).toMatchObject({
    accepted: false,
    uncertain: true,
    childSessionId: 'child',
  });
  mocks.executionAdmission.mockReturnValue({ token: { executionId: 'execution' } });
  expect(await port.inspect(claudeRecord, authority)).toMatchObject({ accepted: true });
  expect(mocks.executionAdmission).toHaveBeenLastCalledWith('child', 'command');
  expect(mocks.hasNative).not.toHaveBeenCalled();
  expect(mocks.preparation).not.toHaveBeenCalled();
  expect(await port.inspect(claudeRecord, authority)).toMatchObject({
    preparationId: claudeWorkspaceId,
  });
  for (const changed of [
    () => mocks.sdkAdmission.mockReturnValue({ ...consumed, state: 'uncertain' }),
    () => mocks.sdkAdmission.mockReturnValue({ ...consumed, selection: { model: 'other' } }),
    () => mocks.sdkCustody.mockReturnValue(undefined),
    () =>
      mocks.sendCommand.mockReturnValue({ sessionId: 'child', payload: { text: 'Unreviewed' } }),
    () =>
      mocks.sendCommand.mockReturnValue({
        sessionId: 'other',
        payload: { text: 'Reviewed handoff' },
      }),
  ]) {
    changed();
    expect(await port.inspect(claudeRecord, authority)).toMatchObject({ accepted: false });
    mocks.sdkAdmission.mockReturnValue(consumed);
    mocks.sdkCustody.mockReturnValue({ sessionId: 'child' });
    mocks.sendCommand.mockReturnValue({
      sessionId: 'child',
      payload: { text: 'Reviewed handoff' },
    });
  }
});
it('refuses replacement resume when the child already holds Claude SDK custody', async () => {
  const port = createSessionLaunchPort();
  mocks.repositoryPreparation.mockReturnValue(claudeReceipt());
  mocks.hasNative.mockReturnValue(false);
  mocks.sdkCustody.mockReturnValue({ sessionId: 'child' });
  await expect(port.canResume!(claudeRecord, authority)).rejects.toThrow(
    /native execution history/i,
  );
  expect(mocks.sdkCustody).toHaveBeenCalledWith('child');
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
it('starts with the coordinator tools exposed by the selected default profile', async () => {
  const selected = {
    ...record,
    configuration: {
      ...configuration,
      extraTools: ['AgentCommunication', 'TaskExecution', 'StartSession', 'SessionTimers'],
    },
  };
  await createSessionLaunchPort().start(selected, authority, vi.fn());
  expect(mocks.dispatch).toHaveBeenCalledOnce();
  expect(mocks.dispatch.mock.calls[0][0].command.selection.agent).toEqual(
    configuration.runtime.agentProfile,
  );
});
it.each([
  {
    ...configuration,
    runtime: {
      ...configuration.runtime,
      execution: { location: 'openshell' as const, targetId: 'shell' },
    },
  },
  { ...configuration, isolation: false },
  { ...configuration, repositoryWorkspaceId: 'parent-workspace' },
  { ...configuration, contextBlocks: ['private-context'] },
  { ...configuration, extraTools: ['tool'] },
  { ...configuration, extraTools: ['TelosStartSlice'] },
  { ...configuration, extraTools: ['TelosWorkControl'] },
  { ...configuration, extraTools: ['TelosCreateSession'] },
  { ...configuration, extraTools: ['TelosSaveArtifact', 'TelosReadArtifact'] },
  { ...configuration, runtime: { ...configuration.runtime, accountReference: null } },
])('rejects unsupported or changed selections before workspace effects', async (config) => {
  await expect(createSessionLaunchPort().validate(config, authority)).rejects.toThrow();
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
it('does not report running from allocation or consumed admission without a provider ACK', async () => {
  const port = createSessionLaunchPort();
  expect(await port.inspect(record, authority)).toMatchObject({
    accepted: false,
    childSessionId: 'child',
  });
  mocks.ack.mockReturnValue({ threadId: 'thread', turnId: 'turn' });
  expect(await port.inspect(record, authority)).toMatchObject({ accepted: true });
  expect(mocks.ack).toHaveBeenLastCalledWith('child', mocks.binding, 'command');
});
it('accepts an expanded skill prompt only when its raw reviewed intent and command identity match', async () => {
  const port = createSessionLaunchPort();
  mocks.commands.mockReturnValue([
    {
      id: 'command',
      prompt: 'Expanded skill instructions',
      intent: 'Reviewed handoff',
      model: 'fixture-model',
      reasoningEffort: 'high',
    },
  ]);
  mocks.ack.mockReturnValue({ threadId: 'thread', turnId: 'turn' });
  expect(await port.inspect(record, authority)).toMatchObject({ accepted: true });
  mocks.commands.mockReturnValue([
    {
      id: 'command',
      prompt: 'Expanded skill instructions',
      intent: 'Unreviewed handoff',
      model: 'fixture-model',
      reasoningEffort: 'high',
    },
  ]);
  expect(await port.inspect(record, authority)).toMatchObject({ accepted: false });
});
it('resumes the existing reservation without a replacement preparation, workspace or command identity', async () => {
  const port = createSessionLaunchPort();
  await port.start(record, authority, vi.fn());
  const saved = await mocks.reserve.mock.results[0].value;
  mocks.workspaceOperation.mockReturnValue(saved);
  mocks.hasNative.mockReturnValue(false);
  mocks.sendCommand.mockReturnValue(undefined);
  mocks.preparation.mockReturnValue(undefined);
  mocks.prepare.mockClear();
  mocks.reserve.mockClear();
  mocks.dispatch.mockClear();
  const onPrepared = vi.fn();
  await port.resume!(record, authority, onPrepared);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.reserve).not.toHaveBeenCalled();
  expect(mocks.revalidate).toHaveBeenCalledWith({
    id: 'workspace',
    conversationId: 'child',
    binding: mocks.binding,
    taskRoot: '/ordinary-root',
    signal: authority.signal,
  });
  expect(onPrepared).toHaveBeenCalledWith('child', 'preparation');
  expect(mocks.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ commandId: 'command', preparationOperationId: 'allocation' }),
  );
});
it('refuses explicit resume whenever native history or an admitted command exists', async () => {
  const port = createSessionLaunchPort();
  mocks.workspaceOperation.mockReturnValue({ conversationId: 'child' });
  await expect(port.canResume!(record, authority)).rejects.toThrow(/native execution history/i);
  mocks.hasNative.mockReturnValue(false);
  await expect(port.canResume!(record, authority)).rejects.toThrow(/admitted command/i);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.dispatch).not.toHaveBeenCalled();
});
it.each(['hidden', 'removing'])(
  'refuses %s child recovery before metadata or title writes',
  async (reason) => {
    const port = createSessionLaunchPort();
    mocks.workspaceOperation.mockReturnValue({ conversationId: 'child' });
    if (reason === 'hidden')
      mocks.sessionMeta.mockReturnValue({ accountBinding: mocks.binding, isHidden: true });
    else
      mocks.removalFence.mockImplementation(() => {
        throw Error('This chat is being removed');
      });
    await expect(
      port.resume!({ ...record, childSessionId: 'child' }, authority, vi.fn()),
    ).rejects.toThrow(/hidden|removed/);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.prepareSession).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  },
);
it.each(['metadata', 'child-link'])(
  'refuses replacement allocation after loss of original custody with a retained %s',
  async (source) => {
    const port = createSessionLaunchPort();
    mocks.workspaceOperation.mockReturnValue(undefined);
    mocks.hasNative.mockReturnValue(false);
    mocks.sendCommand.mockReturnValue(undefined);
    if (source === 'child-link') mocks.preparation.mockReturnValue(undefined);
    const retained = { ...record, childSessionId: source === 'child-link' ? 'child' : null };
    await expect(port.resume!(retained, authority, vi.fn())).rejects.toThrow(
      /ownership.*unavailable/i,
    );
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  },
);
