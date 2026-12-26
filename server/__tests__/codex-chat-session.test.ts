import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { createHash } from 'node:crypto';
import { retainAgentContextAuthority } from '../agent-context-authority.js';
import { revokeAuthSession } from '../auth.js';
import { callbackOutcome } from '../turn-callbacks.js';
import { DEFAULT_SEAT_CHARTERS, toolFailure } from '@mitzo/protocol';
import { AdviserTaskScope } from '../adviser-task-scope.js';
import { retainTelosWorkRoleContext } from '../telos-work-role-context.js';
import { buildAgentProfilePrompt } from '../agent-library-prompt.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  close: vi.fn(),
  send: vi.fn(),
  turnDispatchCount: 0,
  searchSkills: vi.fn(),
  searchWeb: vi.fn(),
  mcpClose: vi.fn(async () => {}),
  connect: vi.fn(),
  permissionHandler: vi.fn(),
  assertPermissionModeChange: vi.fn(),
  setWebSearchGrant: vi.fn(),
  getWebSearchGrant: vi.fn(),
  store: vi.fn(),
  reserveStartup: vi.fn(),
  setArtifactRuntime: vi.fn(),
  retainToolOutput: vi.fn(),
  readToolOutput: vi.fn(),
  recordKnowledgeAdoption: vi.fn(),
  recordAgentContextAdoption: vi.fn(),
  privateDirectory: '/tmp',
  contextScope: undefined as import('@mitzo/protocol').ContextSnapshotScope | undefined,
  constructedContextSnapshots: undefined as unknown,
  conversationOptions: undefined as
    (Record<string, unknown> & { systemPrompt?: string }) | undefined,
  useTls: false,
  custodianController: false,
  nativeDeniedRoots: ['/offline/owned-login'],
  proposalLogError: vi.fn(),
  knowledgeLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger(module: string) {
      const log = actual.createLogger(module);
      if (module === 'published-host-knowledge') return { ...log, ...mocks.knowledgeLog };
      return module === 'codex-chat-session' ? { ...log, error: mocks.proposalLogError } : log;
    },
  };
});
// These controller tests already replace the conversation, provider and lease.
// Use a source-faithful qualified lease marker and an explicit synthetic scope;
// physical qualification/private-root composition have dedicated offline tests.
vi.mock('../owned-local-codex-native-policy.js', async (original) => {
  const actual = await original<typeof import('../owned-local-codex-native-policy.js')>();
  const { codexNativeExecutionPolicy } = await import('../codex-native-execution-policy.js');
  return {
    ...actual,
    composeOwnedLocalNativeExecutionPolicy: (
      input: Parameters<typeof actual.composeOwnedLocalNativeExecutionPolicy>[0],
    ) => {
      input.assertCurrentSync();
      return codexNativeExecutionPolicy({
        bindingRevision: input.binding.profileRevision!,
        mode: input.session.mode,
        cwd: input.session.cwd!,
        readableRoots: input.readableRoots ?? ['/'],
        writableRoots: [input.session.cwd!],
        deniedRoots: mocks.nativeDeniedRoots,
      });
    },
  };
});
vi.mock('../symposium-custodian-mode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../symposium-custodian-mode.js')>()),
  get custodianControllerMode() {
    return mocks.custodianController;
  },
}));
vi.mock('../local-server-url.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../local-server-url.js')>()),
  localServerUsesTls: () => mocks.useTls,
}));
vi.mock('../codex-conversation-store.js', async (original) => ({
  ...(await original<typeof import('../codex-conversation-store.js')>()),
  CodexConversationStore: class {
    constructor() {
      mocks.store();
    }
    recoverAtStartup() {}
    reserveStartup = mocks.reserveStartup;
    assertStartupResumeSafe() {}
    startupNeedsProvisioning() {
      return false;
    }
    markStartupProviderInitializing() {}
    readArtifactRuntime() {
      return null;
    }
    read() {
      return { threadId: null };
    }
    commands() {
      return [];
    }
    readRuntimeMigration() {
      return null;
    }
    setArtifactRuntime = mocks.setArtifactRuntime;
    retainToolOutput = mocks.retainToolOutput;
    readToolOutput = mocks.readToolOutput;
    recordKnowledgeAdoption = mocks.recordKnowledgeAdoption;
    recordAgentContextAdoption = mocks.recordAgentContextAdoption;
  },
}));
vi.mock('../codex-conversation.js', () => ({
  CodexConversation: class {
    constructor(options: { onClosed: () => void; contextSnapshots?: unknown }) {
      mocks.turnDispatchCount = 0;
      mocks.conversationOptions = options;
      // Context-bearing owners copy options at construction; record what they saw.
      mocks.constructedContextSnapshots = options.contextSnapshots;
      mocks.close.mockImplementation(options.onClosed);
    }
    recoverSavedQueue = vi.fn();
    initialize = mocks.initialize;
    getThreadId = vi.fn(() => 'thread');
    getDurableThreadId = vi.fn(() => 'thread');
    getContextSnapshotScope = () => mocks.contextScope;
    assertPermissionModeChange = mocks.assertPermissionModeChange;
    setWebSearchGrant = mocks.setWebSearchGrant;
    getWebSearchGrant = mocks.getWebSearchGrant;
    close = mocks.close;
    searchSkills = mocks.searchSkills;
    searchWeb = mocks.searchWeb;
    getTurnDispatchCount = () => mocks.turnDispatchCount;
    send = mocks.send;
    admitExplicitSend = mocks.send;
  },
}));
vi.mock('../codex-mcp-tools.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-mcp-tools.js')>()),
  connectCodexMcpTools: mocks.connect,
}));
vi.mock('../codex-private-path.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-private-path.js')>()),
  codexPrivateDirectory: () => mocks.privateDirectory,
}));
vi.mock('@mitzo/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mitzo/harness')>()),
  buildPermissionHandler: () => mocks.permissionHandler,
}));
import {
  capabilityIdempotencyKey,
  managedJiraConnectionEnv,
  openCodexChat,
  publicCodexRuntimeError,
  publicCodexStartupError,
  setCodexContextSnapshots,
  ordinaryRuntimeServiceProviders,
  selectedOpenShellAccountRoute,
  waitForCodexRuntime,
  waitForCodexRuntimeBySessionId,
} from '../codex-chat-session.js';
import { createRuntimeContextSnapshots } from '../context-snapshot-runtime.js';
import { SessionRegistry } from '../session-registry.js';
import { KnowledgePublicationUnavailableError } from '../knowledge-publication-bridge.js';
import {
  CodexAppServerClient,
  CodexRequestError,
  CodexTransportError,
} from '../codex-app-server-client.js';
import { CodexStartupError } from '../codex-startup-error.js';
import { RuntimePolicyAttestationError } from '../openshell-runtime-policy.js';
import { OpenShellRuntimeManager } from '../openshell-runtime.js';
import * as repositoryWorkspaceRuntime from '../repository-workspace-runtime.js';
import * as migrationAdapter from '../openshell-runtime-migration-adapter.js';
import * as lifecycleController from '../openshell-lifecycle-controller.js';
import * as knowledgeStoreConfig from '../knowledge-store-config.js';
import { ConnectionsService } from '../connections-service.js';
import { setConnectionsRuntime } from '../connections-runtime.js';
import * as githubPublishing from '../github-publishing-tool.js';
import { getLiveCapabilityConversationBinding } from '../capability-conversation-binding.js';
import { SymposiumProfileProposalStore } from '../symposium-profile-proposals.js';
import { SymposiumProfileStore } from '../symposium-profiles.js';
import { OwnedLocalCodexChatAdmission } from '../owned-local-codex-chat-admission.js';
import { OwnedCodexLifecycleBridge } from '../owned-codex-lifecycle-bridge.js';
import { AccountProfiles } from '../account-profiles.js';
import { EventStore } from '../event-store.js';
import type { FrozenHostCodexBootstrapLease } from '../frozen-host-codex-bootstrap.js';
import type { OrdinaryLocalCodexAdmissionExpectation } from '../ordinary-local-codex-admission.js';
import { installHostKnowledgeStore } from '../published-host-knowledge.js';
import { hostKnowledgePublication } from './fixtures/host-knowledge-publication.js';
import { SeatStore } from '../seat-store.js';
import { installSeatLedgerRuntime } from '../session-ledger-tools.js';

beforeEach(() => {
  resetOfflineUserEnvironment();
  mocks.nativeDeniedRoots = ['/offline/owned-login'];
  vi.spyOn(OpenShellRuntimeManager.prototype, 'inspectTaskCapabilities').mockResolvedValue({
    mgmtCli: false,
    meetingPrep: false,
    gws: true,
  });
  mocks.custodianController = false;
  vi.spyOn(OpenShellRuntimeManager.prototype, 'observeContract').mockResolvedValue({
    resourceVersion: 'test-observation',
    policy: {},
    attestation: { basePolicy: {}, effectivePolicyHash: 'test', providers: [] },
    approvedGrantableProviders: [],
    requiredServiceEnvironment: [],
  });
});
afterEach(() => {
  mocks.custodianController = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(OpenShellRuntimeManager.prototype.observeContract).mockRestore();
  vi.mocked(OpenShellRuntimeManager.prototype.inspectTaskCapabilities).mockRestore();
});
it('uses assigned GitHub credentials instead of the legacy fallback on a new runtime', () => {
  const managed = [
    { templateId: 'github-readonly', gatewayProviderName: 'mitzo-conn-github' },
    { templateId: 'jira-readonly', gatewayProviderName: 'mitzo-conn-jira' },
  ];
  expect(ordinaryRuntimeServiceProviders(['github', 'google-workspace'], managed)).toEqual([
    'google-workspace',
    'mitzo-conn-github',
    'mitzo-conn-jira',
  ]);
  expect(ordinaryRuntimeServiceProviders(['github'], managed.slice(1))).toEqual([
    'github',
    'mitzo-conn-jira',
  ]);
  // Retained selection excludes a newly assigned connection absent from that
  // physical sandbox, so an existing legacy GitHub binding stays selected.
  expect(ordinaryRuntimeServiceProviders(['github'], [])).toEqual(['github']);
});

it.each([
  ['unsettled_effects', 'unresolved tool or completion effects'],
  ['knowledge_unavailable', 'release a compatible runtime'],
] as const)(
  'preserves reviewed %s reasons and references through wrappers',
  async (code, explanation) => {
    const { SessionRuntimeError } = await import('../session-runtime-error.js');
    const original = new SessionRuntimeError(code, { cause: Error('Bearer secret') });
    const message = publicCodexRuntimeError(
      Error('Owned runtime unavailable', { cause: original }),
    );
    expect(message).toContain(explanation);
    expect(message).toContain(original.diagnosticId);
    expect(message).not.toContain('Bearer secret');
  },
);

it('forwards only recognized sanitized Codex diagnostics', () => {
  expect(
    publicCodexRuntimeError(
      new Error(
        'OpenShell denied the provider request because its credential-bearing body could not be inspected.',
      ),
    ),
  ).toBe(
    'OpenShell denied the provider request because its credential-bearing body could not be inspected.',
  );
  expect(publicCodexRuntimeError(new Error('Bearer sk-secret at https://private.example'))).toBe(
    'Codex turn failed. Inspect queued work before retrying.',
  );
});
it('explains sandbox recipe compatibility and source failures without exposing compiler output', async () => {
  const { SandboxAgentContextAdmissionError } = await import('../agent-context-sandbox.js');
  const secret = Error('Bearer sk-private in /private/workspace and compiler stdout');
  for (const [reason, expected] of [
    ['runtime', 'compatible reviewed runtime'],
    ['recipe', 'selected documents'],
    ['scope', 'new chat'],
    ['authorization', 'Sign in again'],
  ] as const) {
    const detail = new SandboxAgentContextAdmissionError(reason, secret);
    const message = publicCodexStartupError(new CodexStartupError('context_preparation', detail));
    expect(message).toContain(expected);
    expect(message).toContain('No provider turn was started');
    expect(message).not.toContain('sk-private');
    expect(message).not.toContain('/private/workspace');
  }
});
it('reports connection admission rejection without claiming a provider turn failed', () => {
  expect(
    publicCodexRuntimeError(new Error('Connection permissions changed. Start a new conversation.')),
  ).toBe('Connection permissions changed. Start a new conversation.');
});
it('reports startup request failures without discarding their safe category', () => {
  const error = new CodexRequestError('thread/start', 'authentication', 401);
  expect(publicCodexRuntimeError(error)).toMatch(/credentials or permissions/);
  expect(publicCodexStartupError(error)).toMatch(/credentials or permissions/);
  // An unclassified failure must not guess at a cause such as the account.
  expect(publicCodexStartupError(new Error('Bearer sk-secret'))).toBe(
    'Codex could not start this chat. The conversation and saved messages are retained; retry to start it again.',
  );
  // Ordinary Claude SDK startup shares this sanitizer; name the engine that failed.
  expect(publicCodexStartupError(new Error('Bearer sk-secret'), 'Claude')).toBe(
    'Claude could not start this chat. The conversation and saved messages are retained; retry to start it again.',
  );
});
it('names a Tool Library discovery failure instead of the generic startup message', async () => {
  const { SessionRuntimeError } = await import('../session-runtime-error.js');
  const failure = new SessionRuntimeError('tool_discovery_failed', {
    cause: Error('PRIVATE MCP peer output'),
  });
  const message = publicCodexStartupError(Error('wrapper', { cause: failure }), 'Claude');
  expect(message).toBe(
    `Claude could not load its Tool Library, so this message was not sent. Send it again to retry; tool servers that respond will be available. Reference: ${failure.diagnosticId}`,
  );
  expect(message).not.toContain('PRIVATE');
});
it('keeps fresh-sign-in advice when sandbox preparation rejects a subscription grant', () => {
  const error = new CodexStartupError(
    'sandbox_preparation',
    new Error('OpenShell ChatGPT grant is expired, revoked, or requires sign-in'),
  );
  expect(publicCodexStartupError(error)).toBe(
    `Chat startup failed during sandbox preparation. The selected ChatGPT connection needs a fresh sign-in. Reconnect that account before retrying. Reference: ${error.diagnosticId}`,
  );
});
it('scopes capability idempotency to the authoritative conversation identity', () => {
  const binding = {
    capabilityId: 'github.publish-pr',
    capabilityVersion: 1,
    connectionId: 'connection-1',
    connectionRevision: 3,
  };
  const firstCall = { turnId: 'turn-1', callId: 'tool-call-1' };
  const replayCall = { turnId: 'turn-1', callId: 'tool-call-after-reconnect' };
  expect(capabilityIdempotencyKey('conversation-a', binding, firstCall, { value: 'one' })).not.toBe(
    capabilityIdempotencyKey('conversation-b', binding, firstCall, { value: 'one' }),
  );
  expect(capabilityIdempotencyKey('conversation-a', binding, firstCall, { value: 'one' })).toBe(
    capabilityIdempotencyKey('conversation-a', binding, replayCall, { value: 'one' }),
  );
  expect(capabilityIdempotencyKey('conversation-a', binding, firstCall, { value: 'one' })).not.toBe(
    capabilityIdempotencyKey('conversation-a', binding, replayCall, { value: 'two' }),
  );
});
it('builds managed Jira runtime context from versioned public configuration, not legacy email', () => {
  const connection = {
    templateId: 'jira-readonly',
    templateVersion: 1,
    publicConfig: { email: 'person@example.com' },
    submittedEmail: 'legacy-invalid-value',
  } as unknown as import('../connections-store.js').Connection;
  expect(managedJiraConnectionEnv(connection)).toMatchObject({ JIRA_EMAIL: 'person@example.com' });
  expect(() =>
    managedJiraConnectionEnv({
      ...connection,
      publicConfig: { email: 'person@.' },
    }),
  ).toThrow('Unsupported managed Jira connection configuration');
  expect(() => managedJiraConnectionEnv({ ...connection, templateVersion: 2 })).toThrow(
    'Unsupported managed Jira connection configuration',
  );
});
function options(abortController: AbortController) {
  return {
    session: { cwd: '/tmp', abortController },
    registry: { findBySessionId: () => undefined, get: () => undefined },
    mcpServers: {},
    profile: { planType: 'api', credentialRef: '/test/login' },
    eventStore: {
      append: vi.fn(),
      getRecentConversationText: () => [],
      getSession: () => undefined,
      getSessionEvents: () => [],
    },
  } as unknown as Parameters<typeof openCodexChat>[0];
}

function ownedLocalOptions(
  cwd = '/tmp',
  agentProfile?: import('@mitzo/protocol').AgentLibraryVersion,
  mode: 'ask' | 'agent' | 'auto' = 'agent',
  authenticationSignal?: AbortSignal,
  retainedAuthenticationFailure?: () => unknown,
) {
  const eventStore = new EventStore(':memory:');
  // This qualified Mac lease fixture must select the same host branch on CI.
  // Load the actual host SQLite binding before changing only the fixture identity.
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  const profiles = new AccountProfiles(
    [
      {
        id: 'owned-personal',
        label: 'Personal',
        provider: 'openai-codex',
        credentialRef: '/offline/owned-login',
        email: 'fixture@example.test',
        planType: 'plus',
        models: [{ id: 'owned-model', label: 'Fixture' }],
      },
    ],
    { codexEnabled: true },
  );
  const binding = profiles.resolve('owned-personal', 'owned-model'),
    profile = profiles.codexProfile(binding);
  const runtimeBinding = {
    version: 2 as const,
    account: {
      accountId: binding.accountId,
      provider: binding.provider,
      profileRevision: binding.profileRevision,
    },
    harness: { implementation: 'codex' as const },
    execution: {
      location: 'local' as const,
      targetId: 'owned-mac',
      targetRevision: 'owned-target',
    },
  };
  const selection = {
    version: 1 as const,
    agent: agentProfile
      ? {
          profileId: agentProfile.profileId,
          revision: agentProfile.revision,
          ...(agentProfile.kind ? { kind: agentProfile.kind } : {}),
        }
      : { profileId: 'owned-agent', revision: 1 },
    context: { source: 'none' as const, revision: null },
    permission: { mode, revision: 0 },
    model: 'owned-model',
    thinking: null,
  };
  const expected = {
    binding: runtimeBinding,
    hostId: 'host',
    runtimeContractRevision: 'runtime',
    capabilityRevision: 'cap',
    workspace: { workspaceId: 'owned-workspace', cwd },
    selection,
    ...(agentProfile ? { agentProfile } : {}),
  } as OrdinaryLocalCodexAdmissionExpectation;
  eventStore.admitOrdinaryLocalCommand(
    {
      sessionId: 'owned-session',
      accountBinding: binding,
      cwd,
      repositoryWorkspaceId: 'owned-workspace',
      selectedModel: 'owned-model',
      reasoningEffort: null,
      mode,
      ...(agentProfile ? { agentProfile } : {}),
    },
    runtimeBinding,
    {
      clientMsgId: 'owned-command',
      requestFingerprint: 'owned-fingerprint',
      selection,
      payload: {
        text: 'Frozen prompt',
        systemPrompt: agentProfile ? buildAgentProfilePrompt(agentProfile.definition) : '',
        intent: 'Original intent',
      },
    },
  );
  eventStore.claimOrdinaryLocalCommandDispatch('owned-command');
  const lease = {
    client: { initialize: vi.fn(), request: vi.fn(), close: vi.fn() },
    binding,
    profile,
    privateHome: '/private/fixture-home',
    executableSha256: 'fc8d77cf7585aded2b9bc487dad29c4ee2f066123e4e76dd3b17653a8322ce42',
    assertCurrent: vi.fn(async () => {}),
    assertCurrentSync: vi.fn(),
    close: vi.fn(),
  } as FrozenHostCodexBootstrapLease;
  const bridge = new OwnedCodexLifecycleBridge(() => lease);
  const ownedLocal = OwnedLocalCodexChatAdmission.capture({
    eventStore,
    sessionId: 'owned-session',
    commandId: 'owned-command',
    expected,
    lease,
    bridge,
    authenticationSignal,
    retainedAuthenticationFailure,
  });
  const opts = {
    ...options(new AbortController()),
    eventStore,
    conversationId: 'owned-session',
    messageId: 'owned-command',
    binding,
    profile,
    prompt: 'Frozen prompt',
    intent: 'Original intent',
    model: 'owned-model',
    reasoningEffort: null,
    systemPrompt: agentProfile ? buildAgentProfilePrompt(agentProfile.definition) : '',
    ...(agentProfile ? { agentProfile } : {}),
    env: {},
    repositoryWorkspace: {
      id: 'owned-workspace',
      repository: 'fixture/repo',
      baseBranch: 'main',
      baseOid: 'a'.repeat(40),
      featureBranch: 'fixture',
      directory: cwd,
      sandbox: false,
    },
    session: { ...options(new AbortController()).session, cwd, mode },
    ownedLocal,
  } as Parameters<typeof openCodexChat>[0];
  return { eventStore, opts, lease, ownedLocal, expected };
}

async function verifyOwnedContextSnapshots() {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const { opts, eventStore, lease } = ownedLocalOptions();
  const registry = new SessionRegistry();
  opts.registry = registry;
  opts.session.sessionId = opts.conversationId;
  registry.register('context-client', {
    ...opts.session,
    transport: { isOpen: () => true, send() {} },
    mode: 'agent',
    sessionAllowList: new Set(),
  });
  opts.session = registry.get('context-client')!;
  const lifecycle = createRuntimeContextSnapshots(eventStore, registry);
  setCodexContextSnapshots(registry, lifecycle);
  mocks.contextScope = {
    identity: {
      sessionId: opts.conversationId,
      threadId: 'thread',
      turnId: 'turn',
      scope: 'parent',
      ownerGeneration: 'native-generation',
    },
    binding: {
      engine: 'codex',
      placement: 'local',
      model: opts.binding.model,
      accountRef: opts.binding.accountId,
      runtimeBindingRevision: 'runtime',
    },
  };
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    query = await openCodexChat(opts);
    const port =
      mocks.constructedContextSnapshots as import('../codex-context-snapshot.js').CodexContextSnapshotEvents;
    expect(port).toBeDefined();
    port.turnStarted();
    const breakdown = {
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 2,
      reasoningOutputTokens: 1,
      totalTokens: 12,
    };
    port.usage({
      threadId: 'thread',
      turnId: 'turn',
      tokenUsage: { total: breakdown, last: breakdown },
    });
    expect(eventStore.contextSnapshots.read(opts.conversationId).snapshot).toMatchObject({
      identity: { ownerGeneration: 'native-generation' },
      requestUsage: { totalTokens: 12 },
    });
    const calls = mocks.send.mock.calls.length;
    lifecycle.inspect(opts.conversationId);
    expect(mocks.send).toHaveBeenCalledTimes(calls);
    vi.mocked(lease.assertCurrentSync).mockImplementation(() => {
      throw Error('revoked');
    });
    port.usage({
      threadId: 'thread',
      turnId: 'turn',
      tokenUsage: { total: breakdown, last: breakdown },
    });
    expect(lifecycle.read(opts.conversationId)).toMatchObject({
      status: 'stale',
      reason: 'authority_expired',
    });
  } finally {
    query?.close();
    registry.dispose();
    eventStore.close();
    mocks.contextScope = undefined;
  }
}

it('routes the selected model when provisioning an OpenShell subscription', () => {
  expect(
    selectedOpenShellAccountRoute({
      binding: {
        accountId: 'personal',
        accountLabel: 'Personal ChatGPT',
        provider: 'openai-codex',
        model: 'bound-model',
        profileRevision: 'revision',
      },
      model: 'selected-model',
      profile: {
        accountId: 'personal',
        accountLabel: 'Personal ChatGPT',
        credentialRef: '/test/login',
        email: 'test@example.invalid',
        planType: 'pro',
        sandboxProvider: 'personal-chatgpt',
        sandboxProviderType: 'openai-codex-oauth',
        sandboxProviderId: 'provider-id',
        sandboxGrantId: 'grant-id',
        model: 'bound-model',
      },
    }),
  ).toMatchObject({ kind: 'chatgpt-subscription', model: 'selected-model' });
});
it('does not open MCP processes if private storage is unavailable', async () => {
  mocks.store.mockImplementationOnce(() => {
    throw new Error('storage unavailable');
  });
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const opening = openCodexChat(options(new AbortController()));
  await expect(opening).rejects.toThrow('storage unavailable');
  await expect(opening).rejects.toMatchObject({ phase: 'conversation_storage' });
  expect(mocks.connect).not.toHaveBeenCalled();
});
it(
  'injects the shared lifecycle only into the owned Local Mac conversation and fences authority loss',
  verifyOwnedContextSnapshots,
);
it.each([
  ['openai', 'openai-api'],
  ['openai-codex', 'chatgpt-subscription'],
] as const)(
  'labels %s provider conversations with their actual trace route',
  async (provider, route) => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const abort = new AbortController();
    const opts = options(abort);
    opts.binding = {
      accountId: 'offline-route-fixture',
      accountLabel: 'Fixture',
      provider,
      model: 'test-model',
      profileRevision: 'fixture',
    };
    const chat = await openCodexChat(opts);
    expect(mocks.conversationOptions?.route).toBe(route);
    chat.close();
  },
);

it('retains the failing initialization step while closing the runtime', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const cause = new CodexRequestError('thread/start', 'authentication', 401);
  mocks.initialize.mockRejectedValueOnce(cause);
  await expect(openCodexChat(options(new AbortController()))).rejects.toMatchObject({
    phase: 'conversation_initialization',
    cause,
  });
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.mcpClose).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
});
it('reports a first-send policy rejection as known preparation failure', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  mocks.initialize.mockResolvedValueOnce(undefined);
  const cause = new RuntimePolicyAttestationError('Runtime PRIVATE_COMMAND Bearer sk-secret');
  mocks.send.mockRejectedValueOnce(cause);
  const opening = openCodexChat(options(new AbortController()));
  await expect(opening).rejects.toMatchObject({ phase: 'initial_turn_preparation', cause });
  const error = await opening.catch((error) => error);
  expect(publicCodexStartupError(error)).toContain('observed sandbox policy differs');
  expect(publicCodexStartupError(error)).toContain('No provider turn was started.');
  expect(publicCodexStartupError(error)).not.toMatch(/unknown|PRIVATE_COMMAND|sk-secret/);
  expect(mocks.close).toHaveBeenCalledOnce();
});
it('retains uncertain-work advice when the first send fails after initialization', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  mocks.initialize.mockResolvedValueOnce(undefined);
  const cause = new Error('unknown failure after provider dispatch');
  mocks.send.mockImplementationOnce(async () => {
    mocks.turnDispatchCount += 1;
    throw cause;
  });
  const opening = openCodexChat(options(new AbortController()));
  await expect(opening).rejects.toMatchObject({ phase: 'initial_turn_dispatch', cause });
  const error = await opening.catch((error) => error);
  expect(publicCodexStartupError(error)).toMatch(/outcome may be unknown/);
  expect(publicCodexStartupError(error)).toMatch(/inspect saved work/);
  expect(publicCodexStartupError(error)).not.toMatch(/configuration|runtime admission/);
  expect(mocks.close).toHaveBeenCalledOnce();
});
it('closes an initialization aborted before the first turn starts', async () => {
  vi.clearAllMocks();
  const abort = new AbortController();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  mocks.initialize.mockImplementationOnce(async () => {
    abort.abort();
  });
  await expect(openCodexChat(options(abort))).rejects.toThrow();
  expect(mocks.close).toHaveBeenCalled();
  expect(mocks.mcpClose).toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});

it('reattaches the provider runtime without admitting or replaying user intent', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const abort = new AbortController();
  const chat = await openCodexChat({
    ...options(abort),
    resume: true,
    reattachOnly: true,
    prompt: '',
    intent: undefined,
  });

  expect(mocks.initialize).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
  chat.close();
});
it('checks retained first-command source authority immediately before dispatch and releases it after acceptance', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  let current = true;
  const guard = vi.fn(() => {
    if (!current) throw Error('Source startup tool revoked');
  });
  const query = await openCodexChat({
    ...options(new AbortController()),
    messageId: 'command',
    firstCommandAuthority: { commandId: 'command', assertCurrent: guard },
  });
  const controls = mocks.conversationOptions as unknown as {
    onProviderDispatch(id: string): void;
    onProviderAccepted(id: string, thread: string, turn: string): void;
  };
  current = false;
  expect(() => controls.onProviderDispatch('command')).toThrow('Source startup tool revoked');
  current = true;
  controls.onProviderDispatch('command');
  controls.onProviderAccepted('command', 'thread', 'turn');
  const checked = guard.mock.calls.length;
  current = false;
  controls.onProviderDispatch('command');
  controls.onProviderDispatch('later-worker-command');
  expect(guard).toHaveBeenCalledTimes(checked);
  query.close();
});

it('rechecks the pending source after intervening dispatch callbacks at the final queue fence', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const f = ownedLocalOptions();
  // This controller fixture replaces send/enqueue; queue-fence ownership stays real.
  vi.spyOn(f.ownedLocal, 'assertBeforeDispatch').mockImplementation(() => {});
  let current = true;
  try {
    const query = await openCodexChat({
      ...f.opts,
      firstCommandAuthority: {
        commandId: 'owned-command',
        assertCurrent() {
          if (!current) throw Error('Source startup tool revoked');
        },
      },
    });
    const controls = mocks.conversationOptions as unknown as {
      onProviderDispatch(id: string): void;
      assertQueueCommandCurrent(id: string): void;
      onProviderAccepted(id: string, thread: string, turn: string): void;
    };
    controls.onProviderDispatch('owned-command');
    // A policy/admission callback can revoke the source after dispatch markers.
    // CodexConversation calls this queue fence again immediately before turn/start.
    current = false;
    expect(() => controls.assertQueueCommandCurrent('owned-command')).toThrow(
      'Source startup tool revoked',
    );
    current = true;
    controls.assertQueueCommandCurrent('owned-command');
    controls.onProviderAccepted('owned-command', 'thread', 'turn');
    current = false;
    controls.assertQueueCommandCurrent('owned-command');
    query.close();
  } finally {
    f.eventStore.close();
  }
});

it('resolves a later shared command observer on the existing ordinary native owner', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const observers = new Map();
  const lifecycle = { beforeDispatch: vi.fn(), accepted: vi.fn(), terminal: vi.fn() };
  const chat = await openCodexChat({
    ...options(new AbortController()),
    ordinaryTurnLifecycleForCommand: (id) => observers.get(id),
  });
  const controls = mocks.conversationOptions as unknown as {
    onProviderDispatch(id: string): void;
    onProviderAccepted(id: string, thread: string, turn: string): void;
    onProviderTerminal(id: string, turn: string, status: 'completed'): void;
  };
  observers.set('later-shared-command', lifecycle);
  controls.onProviderDispatch('ordinary-command');
  expect(lifecycle.beforeDispatch).not.toHaveBeenCalled();
  controls.onProviderDispatch('later-shared-command');
  controls.onProviderAccepted('later-shared-command', 'original-thread', 'later-turn');
  controls.onProviderTerminal('later-shared-command', 'later-turn', 'completed');
  expect(lifecycle.beforeDispatch).toHaveBeenCalledWith('later-shared-command');
  expect(lifecycle.accepted).toHaveBeenCalledWith(
    'later-shared-command',
    'original-thread',
    'later-turn',
  );
  expect(lifecycle.terminal).toHaveBeenCalledWith(
    'later-shared-command',
    'later-turn',
    'completed',
  );
  chat.close();
});

it.each([false, true])(
  'forwards ordinary provider receipts alongside retained context (%s) without treating close as termination',
  async (withContext) => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const lifecycle = {
      beforeDispatch: vi.fn(),
      accepted: vi.fn(),
      terminal: vi.fn(),
      terminalConflict: vi.fn(),
    };
    const acceptedContext = vi.fn();
    const chat = await openCodexChat({
      ...options(new AbortController()),
      ordinaryTurnLifecycle: lifecycle,
      onAgentContextAccepted: acceptedContext,
      ...(withContext
        ? {
            agentContext: {
              source: 'workspace' as const,
              compilerRevision: 'fixture',
              recipeHash: 'a'.repeat(64),
              payloadHash: 'b'.repeat(64),
              profileId: 'architect',
              revision: 1,
              profileHash: 'c'.repeat(64),
              context: {
                type: 'boot_context' as const,
                source: 'contexgin' as const,
                sourceCount: 1,
                tokenCount: 5,
                tokenBudget: 1000,
                sources: [{ path: 'architecture.md', kind: 'reference' }],
                included: [],
                trimmed: [],
                fullMarkdown: 'PINNED WORKSPACE CONTEXT',
              },
            },
          }
        : {}),
    });
    const controls = mocks.conversationOptions as unknown as {
      onProviderDispatch(id: string): void;
      onProviderAccepted(id: string, thread: string, turn: string): void;
      onProviderTerminal(id: string, turn: string, status: 'completed'): void;
      onProviderTerminalConflict(id: string, thread: string, turn: string): void;
    };
    controls.onProviderDispatch('command');
    controls.onProviderAccepted('command', 'provider-thread', 'provider-turn');
    expect(lifecycle.beforeDispatch).toHaveBeenCalledWith('command');
    expect(lifecycle.accepted).toHaveBeenCalledWith('command', 'provider-thread', 'provider-turn');
    if (withContext)
      expect(acceptedContext).toHaveBeenCalledWith(
        'command',
        'provider-thread',
        'provider-turn',
        expect.stringMatching(/^[a-f0-9]{64}$/),
      );
    else expect(acceptedContext).not.toHaveBeenCalled();
    chat.close();
    expect(lifecycle.terminal).not.toHaveBeenCalled();
    controls.onProviderTerminal('command', 'provider-turn', 'completed');
    expect(lifecycle.terminal).toHaveBeenCalledWith('command', 'provider-turn', 'completed');
    controls.onProviderTerminalConflict('command', 'provider-thread', 'provider-turn');
    expect(lifecycle.terminalConflict).toHaveBeenCalledWith('command', 'provider-turn');
  },
);

it('waits for cold-reconnect runtime registration', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  let release!: () => void;
  mocks.initialize.mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const abort = new AbortController();
  const opts = options(abort);
  const opening = openCodexChat(opts);
  const waiting = waitForCodexRuntime(opts.session, 1000);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  release();
  await opening;
  expect(await waiting).toBeDefined();
  abort.abort();
});

it('waits for the reconnect session and runtime to both register', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const registry = {
    findBySessionId: vi.fn(() => undefined),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  const abort = new AbortController();
  const opts = options(abort);
  const waiting = waitForCodexRuntimeBySessionId(registry, 'session', 1000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  registry.findBySessionId = vi.fn(() => ({ session: opts.session, clientId: 'client' }));
  await openCodexChat(opts);
  expect(await waiting).toBeDefined();
  abort.abort();
});

it('cancels reconnect polling when the request is aborted', async () => {
  const registry = {
    findBySessionId: vi.fn(() => undefined),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  const abort = new AbortController();
  const waiting = waitForCodexRuntimeBySessionId(registry, 'session', 5000, abort.signal);
  abort.abort();
  await expect(waiting).resolves.toBeUndefined();
  expect(registry.findBySessionId).toHaveBeenCalledTimes(1);
});

it('retains finalizer proof after runtime removal and delivers cleanup failure on replay', async () => {
  const { drainCodexChatFinalizers, getCodexRuntime } = await import('../codex-chat-session.js');
  vi.clearAllMocks();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mocks.connect.mockResolvedValue({ definitions: [], close: () => pending });
  const selected = options(new AbortController());
  const chat = await openCodexChat(selected);
  await expect(drainCodexChatFinalizers(selected.session)).rejects.toThrow(/closed/i);
  chat.close();
  expect(getCodexRuntime(selected.session)).toBeUndefined();
  let settled = false;
  const drain = drainCodexChatFinalizers(selected.session).then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  finish();
  await drain;
  await drainCodexChatFinalizers(selected.session);

  const cause = new Error('private MCP cleanup detail');
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: async () => {
      throw cause;
    },
  });
  const second = options(new AbortController());
  const secondChat = await openCodexChat(second);
  secondChat.close();
  await expect(drainCodexChatFinalizers(second.session)).rejects.toMatchObject({ cause });
  await expect(drainCodexChatFinalizers(second.session)).rejects.toMatchObject({ cause });
});

it('cleans each resource once across explicit close, runtime close and abort', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const abort = new AbortController();
  const chat = await openCodexChat(options(abort));
  chat.close();
  chat.close();
  abort.abort();
  expect(mocks.close).toHaveBeenCalledTimes(1);
  expect(mocks.mcpClose).toHaveBeenCalledTimes(1);
});

it('binds Telos source review to the actual native provider turn and call identity', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const session = options(new AbortController()).session;
  const registry = {
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
    get: vi.fn(() => session),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  const chat = await openCodexChat({
    ...options(session.abortController),
    conversationId: 'conversation',
    registry,
  });
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied fixture' });
  const execute = mocks.conversationOptions!.executeTool as (
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    context: { turnId: string; callId: string },
  ) => Promise<unknown>;
  await execute(
    'TelosCreateOutcome',
    {
      summary: 'Outcome',
      intent: 'Result',
      rationale: 'Why',
      acceptanceCriteria: ['Evidence'],
      milestones: ['One'],
      profile: 'manual',
    },
    new AbortController().signal,
    { turnId: 'actual-turn', callId: 'actual-call' },
  );
  expect(mocks.permissionHandler).toHaveBeenCalledWith(
    'TelosCreateOutcome',
    expect.anything(),
    expect.objectContaining({
      toolUseID:
        'native:' +
        createHash('sha256')
          .update(JSON.stringify(['actual-turn', 'actual-call']))
          .digest('hex'),
      allowSessionGrant: false,
    }),
  );
  chat.close();
});

it('does not advertise unavailable host tools to an OpenShell runtime', async () => {
  vi.clearAllMocks();
  vi.stubEnv('PORT', '3100');
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const session = options(new AbortController()).session;
  const registry = {
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
    get: vi.fn(() => session),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  const chat = await openCodexChat({
    ...options(session.abortController),
    conversationId: 'conversation',
    registry,
    systemPrompt: 'base prompt',
  });
  expect(mocks.conversationOptions?.systemPrompt).toContain(
    'In Agent or Auto mode, a user request to edit that workspace is the required approval',
  );
  expect(mocks.conversationOptions?.systemPrompt).not.toContain('Mitzo supplies host tools');
  // The host repository mirror is invisible in OpenShell: a named refusal, no tool.
  expect(mocks.conversationOptions?.systemPrompt).toContain(
    'AttachRepositoryCheckout is unavailable in this OpenShell sandbox (route_unsupported)',
  );
  expect(mocks.conversationOptions?.runtimeConfig).toEqual({ web_search: 'disabled' });
  expect(mocks.conversationOptions?.disableProjectDocuments).not.toBe(true);
  expect(mocks.conversationOptions?.tools).toEqual([
    expect.objectContaining({ name: 'ListConnections' }),
    expect.objectContaining({ name: 'RequestConnectionAccess' }),
    expect.objectContaining({ name: 'ConnectionRequest' }),
    expect.objectContaining({ name: 'ConnectionWebSocket' }),
    expect.objectContaining({ name: 'HomeAssistantDashboard' }),
    expect.objectContaining({ name: 'GetConnectionGuide' }),
    expect.objectContaining({ name: 'PrepareConnectionSetup' }),
    expect.objectContaining({ name: 'GetConnectionSetup' }),
    expect.objectContaining({ name: 'PrepareSecretRelay' }),
    expect.objectContaining({ name: 'GetSecretRelay' }),
    expect.objectContaining({ name: 'ApplySecretRelay' }),
    expect.objectContaining({ name: 'ListRepositories' }),
    expect.objectContaining({ name: 'PrepareRepositoryChat' }),
    expect.objectContaining({ name: 'GetRepositoryChatPreparation' }),
    expect.objectContaining({ name: 'SymposiumProposeProfile' }),
    expect.objectContaining({ name: 'SymposiumReadProfiles' }),
    expect.objectContaining({ name: 'ReadKnowledge' }),
    expect.objectContaining({ name: 'SaveKnowledgeDraft' }),
    expect.objectContaining({ name: 'CaptureMemoryCandidate' }),
    expect.objectContaining({ name: 'Ledger' }),
    expect.objectContaining({ name: 'TelosCreateOutcome' }),
    expect.objectContaining({ name: 'TelosAdoptSource' }),
    expect.objectContaining({ name: 'TelosGetItem' }),
    expect.objectContaining({ name: 'TelosUpdateItem' }),
    expect.objectContaining({ name: 'TelosSaveArtifact' }),
    expect.objectContaining({ name: 'TelosFindArtifacts' }),
    expect.objectContaining({ name: 'TelosReadArtifact' }),
    expect.objectContaining({ name: 'RequestWebAccess' }),
    expect.objectContaining({ name: 'RequestGithubPublish' }),
  ]);
  expect(mocks.conversationOptions?.systemPrompt).toContain(
    'never use a sandbox-local todo script',
  );
  expect(mocks.conversationOptions?.systemPrompt).toContain('TelosFindArtifacts');
  expect(mocks.conversationOptions?.systemPrompt).toContain('propose Telos');
  expect(mocks.conversationOptions?.systemPrompt).toContain(
    'outcome -> feature items -> session-sized slices',
  );
  expect(mocks.conversationOptions?.systemPrompt).toContain(
    'Simple one-session tasks stay in chat',
  );
  expect(mocks.conversationOptions?.systemPrompt?.split('## Telos work planning').length).toBe(2);
  expect(mocks.connect).not.toHaveBeenCalled();
  await expect(chat.setPermissionMode?.('agent')).resolves.toBeUndefined();
  await expect(chat.setPermissionMode?.('ask')).rejects.toThrow('Ask mode');

  const input = {
    summary: 'Persist sandbox outcomes in live Telos',
    intent: 'Sandboxed agents create durable outcomes through the Mitzo host.',
    rationale: 'Local sandbox writes disappear and currently look successful.',
    acceptanceCriteria: ['The outcome is visible in the live Telos UI'],
    milestones: ['Expose the trusted host tool'],
    profile: 'manual',
  };
  const reviewedInput = { ...input, workLevel: 'outcome' };
  mocks.permissionHandler.mockResolvedValueOnce({
    behavior: 'allow',
    updatedInput: {
      ...reviewedInput,
      __mitzoTelosApproval: '00000000-0000-4000-8000-000000000001',
    },
  });
  const fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        canonicalCreation: {
          ok: true,
          created: true,
          item: { id: 'telos-live', summary: input.summary },
        },
        permId: 'permission',
        sessionId: 'conversation',
        sourceSnapshotId: 'snapshot',
        operation: { kind: 'create', outcome: reviewedInput },
        receipt: {
          commandId: 'command',
          actorId: 'operator:user',
          work: {
            itemId: 'telos-live',
            kind: 'coordinator',
            parentId: null,
            revision: 'a'.repeat(64),
            links: [],
            assignments: [],
            sources: [],
            attempts: [],
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  vi.stubGlobal('fetch', fetch);
  const executeTool = mocks.conversationOptions?.executeTool as (
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    context?: { turnId: string; callId: string },
  ) => Promise<{ content: string; isError: boolean }>;

  await expect(
    executeTool('TelosCreateOutcome', input, new AbortController().signal, {
      turnId: 'actual-turn',
      callId: 'actual-call',
    }),
  ).resolves.toEqual({
    content: JSON.stringify({
      created: true,
      canonicalCreation: {
        ok: true,
        created: true,
        item: { id: 'telos-live', summary: input.summary },
      },
      id: 'telos-live',
      title: input.summary,
      path: '/todos/telos-live',
      sourceSnapshotId: 'snapshot',
    }),
    isError: false,
  });
  expect(mocks.permissionHandler).toHaveBeenCalledWith(
    'TelosCreateOutcome',
    reviewedInput,
    expect.objectContaining({ forcePrompt: true, allowSessionGrant: false }),
  );
  expect(fetch).toHaveBeenCalledWith(
    'http://localhost:3100/api/internal/telos/source/execute',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-Client-Id': 'client' }),
    }),
  );
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    approvalReceiptId: '00000000-0000-4000-8000-000000000001',
    proposal: reviewedInput,
    operation: 'create',
  });
  mocks.useTls = true;
  mocks.permissionHandler.mockResolvedValueOnce({
    behavior: 'allow',
    updatedInput: {
      ...reviewedInput,
      __mitzoTelosApproval: '00000000-0000-4000-8000-000000000001',
    },
  });
  await executeTool('TelosCreateOutcome', input, new AbortController().signal, {
    turnId: 'actual-turn',
    callId: 'actual-call',
  });
  expect(fetch).toHaveBeenLastCalledWith(
    'http://localhost:3101/api/internal/telos/source/execute',
    expect.objectContaining({
      headers: expect.objectContaining({ 'X-Client-Id': 'client' }),
    }),
  );
  const artifactInput = {
    requestId: 'save-spec',
    itemId: 'telos-live',
    filename: 'spec.md',
    title: 'Spec',
    path: '/sandbox/spec.md',
  };
  const receipt = { ok: true, artifact: { id: 'a'.repeat(32), revision: 1, sha256: 'hash' } };
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: artifactInput });
  fetch.mockResolvedValueOnce(new Response(JSON.stringify(receipt)));
  expect(
    await executeTool('TelosSaveArtifact', artifactInput, new AbortController().signal),
  ).toEqual({ content: JSON.stringify(receipt), isError: false });
  expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
    'TelosSaveArtifact',
    artifactInput,
    expect.objectContaining({ forcePrompt: true, allowSessionGrant: true }),
  );
  expect(fetch).toHaveBeenLastCalledWith(
    'http://localhost:3101/api/internal/telos/artifacts/save',
    expect.anything(),
  );
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
  expect(
    await executeTool('TelosSaveArtifact', artifactInput, new AbortController().signal),
  ).toEqual({ content: 'Denied', isError: true });
  const getInput = { itemId: 'telos-live' };
  const readReceipt = {
    ok: true,
    item: { id: 'telos-live', status: 'active', revision: 'a'.repeat(64) },
  };
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: getInput });
  fetch.mockResolvedValueOnce(new Response(JSON.stringify(readReceipt)));
  expect(await executeTool('TelosGetItem', getInput, new AbortController().signal)).toEqual({
    content: JSON.stringify(readReceipt),
    isError: false,
  });
  expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
    'TelosGetItem',
    getInput,
    expect.objectContaining({ forcePrompt: false }),
  );
  const updateInput = {
    itemId: 'telos-live',
    requestId: 'finish',
    expectedRevision: 'a'.repeat(64),
    status: 'completed',
    note: 'Saved research meets all four criteria.',
  };
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
  fetch.mockClear();
  expect(await executeTool('TelosUpdateItem', updateInput, new AbortController().signal)).toEqual({
    content: 'Denied',
    isError: true,
  });
  expect(fetch).not.toHaveBeenCalled();
  mocks.permissionHandler.mockResolvedValueOnce({
    behavior: 'allow',
    updatedInput: { ...updateInput, itemId: 'another-task' },
  });
  expect(
    (await executeTool('TelosUpdateItem', updateInput, new AbortController().signal)).isError,
  ).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  const updateReceipt = {
    ok: true,
    item: { id: 'telos-live', status: 'completed', revision: 'b'.repeat(64) },
    update: { sessionId: 'conversation', note: updateInput.note },
  };
  mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: updateInput });
  fetch.mockResolvedValueOnce(new Response(JSON.stringify(updateReceipt)));
  expect(await executeTool('TelosUpdateItem', updateInput, new AbortController().signal)).toEqual({
    content: JSON.stringify(updateReceipt),
    isError: false,
  });
  expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
    'TelosUpdateItem',
    updateInput,
    expect.objectContaining({ forcePrompt: true, allowSessionGrant: true }),
  );
  expect(fetch).toHaveBeenLastCalledWith(
    'http://localhost:3101/api/internal/telos/items/update',
    expect.objectContaining({ body: JSON.stringify(updateInput) }),
  );
  // The OpenShell item and artifact routes take the shared mode policy: Auto
  // admits progress and saves through hostPolicy without a session grant;
  // Agent keeps the existing status card.
  session.mode = 'auto';
  try {
    for (const [name, input, scope] of [
      ['TelosUpdateItem', updateInput, 'telos-mode:auto:progress_status'],
      ['TelosSaveArtifact', artifactInput, 'telos-mode:auto:artifact_save'],
    ] as const) {
      mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: input });
      fetch.mockResolvedValueOnce(new Response(JSON.stringify(updateReceipt)));
      expect((await executeTool(name, input, new AbortController().signal)).isError).toBe(false);
      const options = mocks.permissionHandler.mock.calls.at(-1)![2];
      expect(options).toMatchObject({
        forcePrompt: true,
        allowSessionGrant: false,
        hostPolicy: { scope },
      });
      expect(options.hostPolicy.isCurrent()).toBe(true);
    }
    session.mode = 'agent';
    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    expect(
      (await executeTool('TelosUpdateItem', updateInput, new AbortController().signal)).isError,
    ).toBe(true);
    expect(mocks.permissionHandler.mock.calls.at(-1)![2]).toMatchObject({
      forcePrompt: true,
      allowSessionGrant: true,
    });
    expect(mocks.permissionHandler.mock.calls.at(-1)![2].hostPolicy).toBeUndefined();
  } finally {
    session.mode = 'agent';
  }
  expect(mocks.conversationOptions?.systemPrompt).toContain('before handover');
  mocks.useTls = false;
  chat.close();
  vi.unstubAllGlobals();
});

it('advertises reviewed per-chat provider grants to a managed OpenShell runtime', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  vi.stubEnv('MITZO_OPENSHELL_GRANTABLE_SERVICE_PROVIDERS', 'google-workspace,github');
  const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure').mockResolvedValue({
    sandboxName: 'mitzo-runtime',
    sandboxId: 'verified-resource',
    workdir: '/sandbox/workspaces/mgmt',
    appServerCommand: '/sandbox/run-mitzo-app-server',
    cli: 'openshell',
    gateway: 'openshell',
    workspace: 'default',
    gatewayInsecure: false,
  });
  const compile = vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  const grant = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'grantServiceProvider')
    .mockResolvedValue();
  const hasAccess = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'hasServiceProviderAccess')
    .mockResolvedValue({ state: 'absent' });
  const abortController = new AbortController();
  const baseOptions = options(abortController);
  const session = baseOptions.session;
  const registry = {
    get: vi.fn(() => session),
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  try {
    await openCodexChat({
      ...baseOptions,
      conversationId: 'conversation',
      binding: {
        accountId: 'work',
        accountLabel: 'Work',
        provider: 'openai',
        model: 'test-model',
        profileRevision: '1',
      },
      profile: {
        accountId: 'work',
        accountLabel: 'Work',
        email: 'work@example.com',
        planType: 'api',
        model: 'test-model',
        sandboxProvider: 'openai-work',
      },
      session,
      registry,
      prompt: 'Grant Google Workspace access',
      messageId: 'message',
      systemPrompt: 'base prompt',
      env: {},
    });
    expect(mocks.setArtifactRuntime).toHaveBeenCalledWith(
      'conversation',
      expect.objectContaining({ accountId: 'work' }),
      {
        runtime: expect.objectContaining({
          sandboxId: 'verified-resource',
          workdir: '/sandbox/workspaces/mgmt',
        }),
        route: { kind: 'api', provider: 'openai-work', model: 'test-model' },
      },
    );
    expect(mocks.conversationOptions?.tools).toEqual([
      expect.objectContaining({ name: 'ListConnections' }),
      expect.objectContaining({ name: 'RequestConnectionAccess' }),
      expect.objectContaining({ name: 'ConnectionRequest' }),
      expect.objectContaining({ name: 'ConnectionWebSocket' }),
      expect.objectContaining({ name: 'HomeAssistantDashboard' }),
      expect.objectContaining({ name: 'GetConnectionGuide' }),
      expect.objectContaining({ name: 'PrepareConnectionSetup' }),
      expect.objectContaining({ name: 'GetConnectionSetup' }),
      expect.objectContaining({ name: 'PrepareSecretRelay' }),
      expect.objectContaining({ name: 'GetSecretRelay' }),
      expect.objectContaining({ name: 'ApplySecretRelay' }),
      expect.objectContaining({ name: 'ListRepositories' }),
      expect.objectContaining({ name: 'PrepareRepositoryChat' }),
      expect.objectContaining({ name: 'GetRepositoryChatPreparation' }),
      expect.objectContaining({ name: 'SymposiumProposeProfile' }),
      expect.objectContaining({ name: 'SymposiumReadProfiles' }),
      expect.objectContaining({ name: 'ReadKnowledge' }),
      expect.objectContaining({ name: 'SaveKnowledgeDraft' }),
      expect.objectContaining({ name: 'CaptureMemoryCandidate' }),
      expect.objectContaining({ name: 'Ledger' }),
      expect.objectContaining({ name: 'TelosCreateOutcome' }),
      expect.objectContaining({ name: 'TelosAdoptSource' }),
      expect.objectContaining({ name: 'TelosGetItem' }),
      expect.objectContaining({ name: 'TelosUpdateItem' }),
      expect.objectContaining({ name: 'TelosSaveArtifact' }),
      expect.objectContaining({ name: 'TelosFindArtifacts' }),
      expect.objectContaining({ name: 'TelosReadArtifact' }),
      expect.objectContaining({
        name: 'GrantIntegrationAccess',
        input_schema: expect.objectContaining({
          properties: expect.objectContaining({
            provider: expect.objectContaining({ enum: ['google-workspace', 'github'] }),
          }),
        }),
      }),
      expect.objectContaining({ name: 'RequestWebAccess' }),
      expect.objectContaining({ name: 'RequestGithubPublish' }),
    ]);
    expect(mocks.conversationOptions?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'RequestWebAccess' })]),
    );
    expect(mocks.conversationOptions?.systemPrompt).toContain('GrantIntegrationAccess');
    expect(mocks.conversationOptions?.systemPrompt).toContain(
      'the publication route for runtimes without authorized native GitHub tools',
    );
    expect(mocks.conversationOptions?.systemPrompt).toContain(
      'do not run both or bypass a policy or authorization denial',
    );
    const adoptionEvidence = {
      storeId: 'notes',
      sourceCommit: 'a'.repeat(40),
      payloadSha256: 'b'.repeat(64),
      manifestSha256: 'c'.repeat(64),
      sandboxId: 'verified-resource',
      knowledgeRoot: '/sandbox/workspaces/knowledge/knowledge-' + 'c'.repeat(64) + '/mgmt',
      runtimeContractImageDigest: 'sha256:' + 'd'.repeat(64),
      compilerSha256: 'e'.repeat(64),
      recipeSha256: 'f'.repeat(64),
    };
    const adoption = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'adoptKnowledge')
      .mockResolvedValue({
        adoption: adoptionEvidence,
        sourceCommit: 'a'.repeat(40),
        payloadSha256: 'b'.repeat(64),
        manifestSha256: 'c'.repeat(64),
        knowledgeRoot: '/sandbox/workspaces/knowledge/revision/mgmt',
        context: {
          type: 'boot_context',
          scope: 'sandbox',
          sourceCount: 1,
          tokenCount: 2,
          tokenBudget: 12000,
          sources: [],
          included: [],
          trimmed: [],
          fullMarkdown: 'Fresh knowledge B',
        },
      });
    const prepareContext = mocks.conversationOptions?.prepareSystemPrompt as (
      signal: AbortSignal,
      turn?: { commandId: string },
    ) => Promise<string>;
    const refreshed = await prepareContext(AbortSignal.timeout(5000), { commandId: 'message' });
    expect(mocks.recordKnowledgeAdoption).not.toHaveBeenCalled();
    const acknowledged = mocks.conversationOptions?.onApplicationContextAccepted as (
      command: string,
      thread: string,
      turn: string,
      context: string,
    ) => void;
    acknowledged('message', 'provider-thread', 'provider-turn', refreshed);
    expect(mocks.recordKnowledgeAdoption).toHaveBeenCalledWith(
      'conversation',
      expect.objectContaining({ accountId: 'work' }),
      'message',
      'provider-thread',
      'provider-turn',
      {
        ...adoptionEvidence,
        contextSha256: createHash('sha256')
          .update(
            JSON.stringify({
              developerInstructions: mocks.conversationOptions?.systemPrompt,
              additionalContext: refreshed,
            }),
          )
          .digest('hex'),
      },
    );
    expect(refreshed).toContain('Fresh knowledge B');
    expect(refreshed).toContain('./mgmt: unavailable');
    expect(refreshed).toContain('./command_center/meeting_prep.py: unavailable');
    expect(refreshed).toContain('gws: entrypoint present');
    expect(refreshed).toContain('calendar event first');
    expect(refreshed).toContain('After one classified failure');
    vi.mocked(OpenShellRuntimeManager.prototype.inspectTaskCapabilities).mockResolvedValueOnce(
      undefined,
    );
    adoption.mockResolvedValueOnce(undefined);
    const unknownRuntime = await prepareContext(AbortSignal.timeout(5000));
    expect(unknownRuntime).toContain('inventory unavailable');
    expect(unknownRuntime).toContain('calendar event first');
    expect(refreshed).toContain('/sandbox/workspaces/knowledge/revision/mgmt');
    expect(String(mocks.conversationOptions?.systemPrompt) + refreshed).toContain(
      'GrantIntegrationAccess',
    );
    expect(adoption).toHaveBeenCalledWith(
      'conversation',
      expect.objectContaining({ sandboxId: 'verified-resource' }),
      expect.any(AbortSignal),
      undefined,
      'message',
    );
    expect(ensure.mock.calls[0][5]).toBe('message');
    expect(mocks.conversationOptions?.systemPrompt).toContain(
      'Mitzo preflights explicit requests for grantable integrations',
    );
    const prepareTurn = mocks.conversationOptions?.prepareTurn as (
      turn: { providerPrompt: string; userIntent?: string; turnId: string },
      signal: AbortSignal,
    ) => Promise<string | void>;
    const executeTool = mocks.conversationOptions?.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<{ content: string; isError: boolean }>;
    const signal = new AbortController().signal;

    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'allow',
      updatedInput: { provider: 'google-workspace' },
    });
    await expect(
      prepareTurn(
        {
          providerPrompt: '<context>search Gmail</context>\nlook through my emails and Google Docs',
          userIntent: 'look through my emails and Google Docs',
          turnId: 'initial',
        },
        signal,
      ),
    ).resolves.toBe(undefined);
    const refreshTransport = mocks.conversationOptions?.refreshTransportBeforeTurn as () => boolean;
    expect(refreshTransport()).toBe(true);
    const launch = vi
      .spyOn(CodexAppServerClient, 'launchOpenShell')
      .mockReturnValue({} as CodexAppServerClient);
    const createClient = mocks.conversationOptions?.createClient as (
      callbacks: Record<string, unknown>,
    ) => unknown;
    createClient({});
    expect(refreshTransport()).toBe(false);
    launch.mockRestore();
    expect(hasAccess).toHaveBeenCalledWith(
      'conversation',
      expect.objectContaining({ sandboxName: 'mitzo-runtime' }),
      'google-workspace',
      signal,
    );
    expect(grant).toHaveBeenCalledWith(
      'conversation',
      expect.objectContaining({ sandboxName: 'mitzo-runtime' }),
      'google-workspace',
      signal,
    );
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'GrantIntegrationAccess',
      { provider: 'google-workspace' },
      expect.objectContaining({
        forcePrompt: true,
        approvalScope: 'conversation',
        controlPlane: true,
      }),
    );
    vi.clearAllMocks();

    const shouldContinue = mocks.conversationOptions?.shouldContinueAfterToolResult as (
      name: string,
      input: Record<string, unknown>,
      result: { content: string; isError: boolean },
    ) => boolean;
    for (const name of ['RequestConnectionAccess', 'GrantIntegrationAccess']) {
      await prepareTurn(
        { providerPrompt: 'continue', userIntent: 'continue', turnId: `grant-${name}` },
        signal,
      );
      mocks.permissionHandler.mockResolvedValueOnce({
        behavior: 'allow',
        updatedInput: { provider: 'google-workspace' },
      });
      const input =
        name === 'RequestConnectionAccess'
          ? { connectionId: 'openshell:google-workspace' }
          : { provider: 'google-workspace' };
      const result = await executeTool(name, input, signal);
      expect(result.isError).toBe(false);
      expect(shouldContinue(name, input, result)).toBe(true);
      // Merely claiming success (or another tool running while refresh is pending)
      // is not evidence that this exact tool attached a provider.
      expect(shouldContinue(name, input, { content: 'available', isError: false })).toBe(false);
      const reset = vi
        .spyOn(CodexAppServerClient, 'launchOpenShell')
        .mockReturnValue({} as CodexAppServerClient);
      createClient({});
      expect(shouldContinue(name, input, result)).toBe(false);
      reset.mockRestore();
      vi.clearAllMocks();
      hasAccess.mockResolvedValueOnce({ state: 'available' });
      const alreadyAttached = await executeTool(name, input, signal);
      expect(alreadyAttached.isError).toBe(false);
      expect(shouldContinue(name, input, alreadyAttached)).toBe(false);
      expect(refreshTransport()).toBe(false);
      expect(grant).not.toHaveBeenCalled();
      expect(mocks.permissionHandler).not.toHaveBeenCalled();
      vi.clearAllMocks();
    }

    // A persisted approval whose first physical attach failed is recoverable:
    // retry it without showing a second permission prompt in this chat/turn.
    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'allow',
      updatedInput: { provider: 'google-workspace' },
    });
    grant.mockRejectedValueOnce(new Error('attach failed'));
    await expect(
      prepareTurn(
        {
          providerPrompt: 'search Gmail for Cat',
          userIntent: 'search Gmail for Cat',
          turnId: 'attach-failed',
        },
        signal,
      ),
    ).resolves.toContain('did not enable Google Workspace');
    expect(refreshTransport()).toBe(false);
    expect(mocks.permissionHandler).toHaveBeenCalledOnce();
    vi.clearAllMocks();

    // A model tool retry in that same failed turn sees the durable approval,
    // retries the attach, and never asks for consent again even if it fails.
    hasAccess.mockResolvedValueOnce({ state: 'approved-detached' });
    grant.mockRejectedValueOnce(new Error('retry attach failed'));
    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({ isError: true, content: 'Integration provider attachment failed' });
    expect(mocks.permissionHandler).not.toHaveBeenCalled();
    expect(grant).toHaveBeenCalledOnce();
    vi.clearAllMocks();

    hasAccess
      .mockResolvedValueOnce({ state: 'approved-detached' })
      .mockResolvedValueOnce({ state: 'approved-detached' })
      .mockResolvedValueOnce({ state: 'available' });
    await expect(
      prepareTurn(
        {
          providerPrompt: 'search Gmail for Cat',
          userIntent: 'search Gmail for Cat',
          turnId: 'recover-approved-attachment',
        },
        signal,
      ),
    ).resolves.toBe(undefined);
    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({ isError: false });
    expect(mocks.permissionHandler).not.toHaveBeenCalled();
    expect(grant).toHaveBeenCalledOnce();
    vi.clearAllMocks();

    hasAccess.mockResolvedValueOnce({
      state: 'indeterminate',
      error: new Error('OpenShell provider list failed'),
    });
    await expect(
      prepareTurn(
        {
          providerPrompt: 'search Gmail for Cat',
          userIntent: 'search Gmail for Cat',
          turnId: 'provider-list-failed',
        },
        signal,
      ),
    ).rejects.toThrow('OpenShell provider list failed');
    expect(mocks.permissionHandler).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();

    await expect(
      prepareTurn(
        {
          providerPrompt: '<context-file>search Gmail for Cat</context-file>\nwrite a summary',
          userIntent: 'write a summary',
          turnId: 'context-only',
        },
        signal,
      ),
    ).resolves.toBe(undefined);
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    await expect(
      prepareTurn(
        { providerPrompt: 'search Gmail for Cat', turnId: 'legacy-without-intent' },
        signal,
      ),
    ).resolves.toBe(undefined);
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    await expect(
      prepareTurn(
        {
          providerPrompt: '<rendered-skill>search Gmail for Cat</rendered-skill>',
          userIntent: 'draft an email to Cat',
          turnId: 'draft',
        },
        signal,
      ),
    ).resolves.toBe(undefined);
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    hasAccess.mockResolvedValueOnce({ state: 'available' });
    await expect(
      prepareTurn(
        {
          providerPrompt: 'search Gmail again',
          userIntent: 'search Gmail again',
          turnId: 'attached',
        },
        signal,
      ),
    ).resolves.toBe(undefined);
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    await expect(
      prepareTurn(
        {
          providerPrompt: 'find a document in Google Drive',
          userIntent: 'find a document in Google Drive',
          turnId: 'denied',
        },
        signal,
      ),
    ).resolves.toContain('Do not run its CLI or claim a gateway outage');
    expect(grant).not.toHaveBeenCalled();
    vi.clearAllMocks();

    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({
      isError: true,
      content: expect.stringContaining('denied for this turn'),
    });
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied again' });
    await expect(
      prepareTurn(
        {
          providerPrompt: 'find a document in Google Drive',
          userIntent: 'find a document in Google Drive',
          turnId: 'retry',
        },
        signal,
      ),
    ).resolves.toContain('Do not run its CLI or claim a gateway outage');
    expect(mocks.permissionHandler).toHaveBeenCalledOnce();
    vi.clearAllMocks();

    await prepareTurn(
      { providerPrompt: 'continue', userIntent: 'continue', turnId: 'tool-turn' },
      signal,
    );

    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'unreviewed-provider' }, signal),
    ).resolves.toMatchObject({ isError: true });
    expect(mocks.permissionHandler).not.toHaveBeenCalled();

    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({ isError: true });
    expect(grant).not.toHaveBeenCalled();
    expect(mocks.permissionHandler).toHaveBeenCalledOnce();

    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({
      isError: true,
      content: expect.stringContaining('denied for this turn'),
    });
    expect(mocks.permissionHandler).toHaveBeenCalledOnce();

    await prepareTurn(
      { providerPrompt: 'continue', userIntent: 'continue', turnId: 'tool-retry' },
      signal,
    );

    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'allow',
      updatedInput: { provider: 'google-workspace' },
    });
    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({ isError: false });
    expect(grant).toHaveBeenCalledOnce();

    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'allow',
      updatedInput: { provider: 'github' },
    });
    await expect(
      executeTool('GrantIntegrationAccess', { provider: 'google-workspace' }, signal),
    ).resolves.toMatchObject({ isError: true });
    expect(grant).toHaveBeenCalledOnce();
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'GrantIntegrationAccess',
      { provider: 'google-workspace' },
      expect.objectContaining({
        forcePrompt: true,
        approvalScope: 'conversation',
        rememberSessionGrant: false,
        controlPlane: false,
        title: 'Grant Google Workspace to this conversation?',
        description: expect.stringContaining('across reconnects and Mitzo restarts'),
      }),
    );

    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    await executeTool('GrantIntegrationAccess', { provider: 'github' }, signal);
    expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
      'GrantIntegrationAccess',
      { provider: 'github' },
      expect.objectContaining({
        controlPlane: false,
        title: 'Grant GitHub to this conversation?',
        description: expect.stringContaining('reviewed GitHub provider'),
      }),
    );
  } finally {
    ensure.mockRestore();
    compile.mockRestore();
    grant.mockRestore();
    hasAccess.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('preserves image attachments while binding a trusted capability, forcing approval, and recovering on reconnect', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure').mockResolvedValue({
    sandboxName: 'mitzo-runtime',
    sandboxId: 'verified-resource',
    workdir: '/sandbox/workspaces/mgmt',
    appServerCommand: '/sandbox/run-mitzo-app-server',
    cli: 'openshell',
    gateway: 'openshell',
    workspace: 'default',
    gatewayInsecure: false,
  });
  vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  const capability = {
    capabilityId: 'github.publish-pr',
    capabilityVersion: 1,
    connectionId: 'github-connection',
    connectionRevision: 4,
  };
  const capabilityInput = {
    connectionId: 'github-connection',
    repositoryPath: '/workspace',
    baseBranch: 'main',
    title: 'T',
    body: 'B',
    draft: false,
  } satisfies Readonly<Record<string, string | boolean>>;
  const recoverPendingForConversation = vi.fn(async () => []);
  const invoke = vi.fn(
    async (
      request: import('../connections/capabilities/types.js').CapabilityRequest,
      signal: AbortSignal,
      approve: import('../connections/capabilities/types.js').CapabilityApproval,
      current?: import('../connections/capabilities/types.js').CapabilityCurrentAssertion,
    ): Promise<
      Pick<
        import('../connections/capabilities/types.js').CapabilityOperation,
        'id' | 'status' | 'result' | 'failureCode'
      >
    > => {
      // The production service validates unknown tool input before it becomes
      // approval-card data. This session fixture supplies that already-typed
      // capability input rather than bypassing the contract with a cast.
      expect(request.input).toEqual(capabilityInput);
      const approved = await approve(
        {
          capabilityId: capability.capabilityId,
          capabilityVersion: capability.capabilityVersion,
          connectionId: capability.connectionId,
          operationId: 'operation-1',
          input: capabilityInput,
          forcePrompt: true,
        },
        signal,
      );
      await current?.();
      return {
        id: 'operation-1',
        status: approved ? 'verification_pending' : 'denied',
        result: null,
        failureCode: null,
      };
    },
  );
  const managedConnection = {
    id: 'github-connection',
    revision: 4,
    templateId: 'github-readonly',
    templateVersion: 1,
    gatewayProviderId: 'provider-id',
    gatewayProviderName: 'provider-name',
    publicConfig: {},
  } as unknown as import('../connections-store.js').Connection;
  const service = {
    withAccountRuntimes: vi.fn(
      async (
        _account: string,
        work: (connections: (typeof managedConnection)[]) => Promise<unknown>,
      ) => work([managedConnection]),
    ),
    withAccountRuntime: vi.fn(
      async (_account: string, work: (connection: typeof managedConnection) => Promise<unknown>) =>
        work(managedConnection),
    ),
    onDemandForAccount: vi.fn(() => []),
    verifyRuntimeSandbox: vi.fn(),
  };
  setConnectionsRuntime({
    service,
    capabilities: {
      eligibleToolsForManagedConnection: vi.fn(() => [capability]),
      recoverPendingForConversation,
      invoke,
    },
  } as unknown as import('../connections-runtime.js').ConnectionsRuntime);
  const abortController = new AbortController();
  const base = options(abortController);
  const session = base.session;
  const registry = {
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
    get: vi.fn(() => session),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  mocks.permissionHandler.mockResolvedValue({ behavior: 'allow' });
  try {
    const chat = await openCodexChat({
      ...base,
      session,
      registry,
      conversationId: 'capability-conversation',
      messageId: 'message',
      prompt: 'publish',
      systemPrompt: 'base',
      env: {},
      images: [{ data: 'cHJldmlldw==', mediaType: 'image/png' }],
      binding: {
        accountId: 'work',
        accountLabel: 'Work',
        provider: 'openai',
        model: 'test-model',
        profileRevision: '1',
      },
      profile: {
        accountId: 'work',
        accountLabel: 'Work',
        email: 'work@example.com',
        planType: 'api',
        model: 'test-model',
        sandboxProvider: 'openai-work',
      },
    });
    const tool = (mocks.conversationOptions?.tools as Array<{ name: string }>).find((item) =>
      item.name.startsWith('Capability_github_publish_pr'),
    );
    expect(tool).toBeDefined();
    expect(mocks.conversationOptions?.systemPrompt).toContain(
      'RequestGithubPublish is the managed alternative',
    );
    expect(mocks.conversationOptions?.systemPrompt).not.toContain(
      'GitHub publishing is unavailable',
    );
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ images: [{ data: 'cHJldmlldw==', mediaType: 'image/png' }] }),
    );
    expect(getLiveCapabilityConversationBinding('capability-conversation')).toMatchObject({
      runtimeOwnerId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      accountId: 'work',
      connectionId: 'github-connection',
      connectionRevision: 4,
    });
    expect(recoverPendingForConversation).toHaveBeenCalledWith(
      'work',
      'capability-conversation',
      expect.any(AbortSignal),
    );
    const executeTool = mocks.conversationOptions?.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ content: string; isError: boolean }>;
    // Already attached managed connections are not grantable. Access checks
    // must succeed from verified runtime availability, without a new approval.
    const availability = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'hasServiceProviderAccess')
      .mockResolvedValue({ state: 'available' });
    const permissionsBefore = mocks.permissionHandler.mock.calls.length;
    await expect(
      executeTool(
        'RequestConnectionAccess',
        {
          connectionId: 'openshell:provider-name',
        },
        new AbortController().signal,
        { turnId: 'turn-1', callId: 'check-existing' },
      ),
    ).resolves.toMatchObject({
      isError: false,
      content: expect.stringContaining('already available'),
    });
    expect(availability).toHaveBeenCalledOnce();
    expect(mocks.permissionHandler.mock.calls).toHaveLength(permissionsBefore);
    availability.mockResolvedValueOnce({ state: 'absent' });
    await expect(
      executeTool(
        'RequestConnectionAccess',
        {
          connectionId: 'openshell:provider-name',
        },
        new AbortController().signal,
        { turnId: 'turn-1', callId: 'check-unavailable' },
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: expect.stringContaining('not currently available'),
    });
    expect(mocks.permissionHandler.mock.calls).toHaveLength(permissionsBefore);
    availability.mockRestore();
    await expect(
      executeTool(tool!.name, capabilityInput, new AbortController().signal, {
        turnId: 'turn-1',
        callId: 'missing-call',
      }),
    ).rejects.toThrow('Original native capability call required');
    expect(invoke).not.toHaveBeenCalled();
    let callCurrent = true;
    const nativeCall = Object.defineProperty(
      { turnId: 'turn-1', callId: 'call-1' },
      'assertCurrentSync',
      {
        value: () => {
          if (!callCurrent) throw Error('Original native call expired');
        },
      },
    );
    await expect(
      executeTool(tool!.name, capabilityInput, new AbortController().signal, nativeCall),
    ).resolves.toMatchObject({ isError: true });
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'work',
        conversationId: 'capability-conversation',
        connectionId: 'github-connection',
      }),
      expect.any(AbortSignal),
      expect.anything(),
      expect.any(Function),
    );
    for (const state of [
      {
        status: 'cancelled',
        failureCode: 'APPROVAL_EXPIRED',
        phase: 'approval',
        effectStatus: 'not_started',
      },
      {
        status: 'failed',
        failureCode: 'APPROVAL_EXPIRY_CLEANUP_FAILED',
        phase: 'cleanup',
        effectStatus: 'unknown',
      },
    ] as const) {
      const failure = toolFailure('approval_expired', state.phase, state.effectStatus);
      const retained = { failure, retained: 'operation receipt' };
      invoke.mockResolvedValueOnce({
        id: 'operation-1',
        status: state.status,
        failureCode: state.failureCode,
        result: retained,
      });
      const expired = await executeTool(
        tool!.name,
        capabilityInput,
        new AbortController().signal,
        nativeCall,
      );
      expect(JSON.parse(expired.content)).toMatchObject({
        operationId: 'operation-1',
        result: retained,
        failure,
      });
      expect(expired.isError).toBe(true);
      expect(JSON.parse(expired.content).failure.recovery).toBe(
        state.effectStatus === 'not_started' ? 'renew_approval' : 'inspect_operation',
      );
      expect(JSON.parse(expired.content).message).toContain(
        state.effectStatus === 'not_started'
          ? 'Approval timed out'
          : 'Inspect the original operation',
      );
    }
    invoke.mockResolvedValueOnce({
      id: 'operation-1',
      status: 'verification_pending',
      failureCode: null,
      result: { failure: toolFailure('approval_expired', 'approval', 'not_started') },
    });
    const unverified = await executeTool(
      tool!.name,
      capabilityInput,
      new AbortController().signal,
      nativeCall,
    );
    expect(JSON.parse(unverified.content)).not.toHaveProperty('failure');
    expect(unverified.isError).toBe(true);
    const capturedCall = invoke.mock.calls[0][3]!;
    callCurrent = false;
    await expect(capturedCall()).rejects.toThrow('Original native call expired');
    expect(() => capturedCall.assertCurrentSync!()).toThrow('Original native call expired');
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'ExecuteProviderCapability',
      expect.any(Object),
      expect.objectContaining({ forcePrompt: true, approvalScope: 'session' }),
    );
    const beforeReconnect = mocks.conversationOptions?.beforeReconnect as () => Promise<void>;
    mocks.setArtifactRuntime.mockClear();
    ensure.mockResolvedValueOnce({
      ...(await ensure.mock.results[0].value),
      sandboxId: 'recovered-resource',
    });
    const migration = vi
      .spyOn(migrationAdapter, 'prepareRetainedRuntimeMigration')
      .mockImplementationOnce(async (input) => {
        // Reconnect must select the preserved candidate before persisting routing
        // or opening a provider transport against the checkpointed old source.
        expect(mocks.setArtifactRuntime).not.toHaveBeenCalled();
        return {
          ...input.source,
          runtime: { ...input.source.runtime, sandboxName: 'mitzo-migrate-reconnected' },
        };
      });
    await beforeReconnect();
    expect(migration).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: expect.objectContaining({
          runtime: expect.objectContaining({ sandboxId: 'recovered-resource' }),
        }),
      }),
    );
    expect(mocks.setArtifactRuntime).toHaveBeenLastCalledWith(
      'capability-conversation',
      expect.objectContaining({ accountId: 'work' }),
      expect.objectContaining({
        runtime: expect.objectContaining({
          sandboxId: 'recovered-resource',
          sandboxName: 'mitzo-migrate-reconnected',
        }),
      }),
    );
    expect(recoverPendingForConversation).toHaveBeenCalledTimes(2);
    expect(ensure).toHaveBeenCalled();
    chat.close();
    expect(getLiveCapabilityConversationBinding('capability-conversation')).toBeUndefined();
  } finally {
    setConnectionsRuntime(null);
    vi.unstubAllEnvs();
  }
});

it('registers a newly ensured sandbox before context initialization can fail', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure').mockResolvedValue({
    sandboxName: 'mitzo-runtime',
    sandboxId: 'physical-id',
    created: true,
    workdir: '/sandbox/workspaces/mgmt',
    appServerCommand: '/sandbox/run-mitzo-app-server',
    cli: 'openshell',
    gateway: 'openshell',
    workspace: 'default',
    gatewayInsecure: false,
  });
  const provisional = vi.spyOn(lifecycleController, 'registerOpenShellLifecycleProvisional');
  const compile = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'compileContext')
    .mockImplementationOnce(async () => {
      expect(provisional).toHaveBeenCalledWith(
        'conversation',
        expect.objectContaining({ sandboxId: 'physical-id', created: true }),
        expect.objectContaining({ provider: 'openai-work' }),
        'client',
      );
      throw new Error('context initialization failed');
    });
  const abortController = new AbortController();
  const baseOptions = options(abortController);
  const session = baseOptions.session;
  const registry = {
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
    get: vi.fn(() => session),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  try {
    await expect(
      openCodexChat({
        ...baseOptions,
        conversationId: 'conversation',
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.com',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'openai-work',
        },
        session,
        registry,
        prompt: 'test',
        messageId: 'message',
        systemPrompt: 'base prompt',
        env: {},
      }),
    ).rejects.toThrow('context initialization failed');
    expect(provisional).toHaveBeenCalledOnce();
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    ensure.mockRestore();
    provisional.mockRestore();
    compile.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('releases startup reservation before hook or client construction when environment attestation fails', async () => {
  vi.clearAllMocks();
  mocks.conversationOptions = undefined;
  const release = vi.fn();
  const { sharedOpenShellLifecycleCoordinator } = await import('../openshell-lifecycle.js');
  const reserve = vi
    .spyOn(sharedOpenShellLifecycleCoordinator, 'reserve')
    .mockResolvedValue(release);
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure').mockResolvedValue({
    sandboxName: 'mitzo-runtime',
    sandboxId: 'physical-id',
    workdir: '/sandbox/workspaces/mgmt',
    appServerCommand: '/sandbox/run-mitzo-app-server',
    cli: 'openshell',
    gateway: 'openshell',
    workspace: 'default',
    gatewayInsecure: false,
  });
  const compile = vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  const nativeHooks = await import('../native-hooks.js');
  const hooks = vi.spyOn(nativeHooks, 'createNativeHooks');
  const client = vi.spyOn(CodexAppServerClient, 'launchOpenShell');
  const failure = new RuntimePolicyAttestationError('Unreviewed public provider profile');
  vi.mocked(OpenShellRuntimeManager.prototype.observeContract).mockRejectedValueOnce(failure);
  try {
    const baseOptions = options(new AbortController());
    await expect(
      openCodexChat({
        ...baseOptions,
        conversationId: 'conversation',
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.com',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'openai-work',
        },
        prompt: 'Read Gmail evidence',
        messageId: 'message',
        systemPrompt: 'fixture',
        env: {},
      }),
    ).rejects.toMatchObject({ phase: 'runtime_connection', cause: failure });
    expect(release).toHaveBeenCalledOnce();
    expect(hooks).not.toHaveBeenCalled();
    expect(client).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.conversationOptions).toBeUndefined();
  } finally {
    reserve.mockRestore();
    ensure.mockRestore();
    compile.mockRestore();
    hooks.mockRestore();
    client.mockRestore();
  }
});

it('rejects the legacy shared-sandbox seam in production', async () => {
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'shared-sandbox');
  try {
    await expect(openCodexChat(options(new AbortController()))).rejects.toThrow(
      'disabled in production',
    );
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects OpenShell Ask mode before enabling provider-native tools', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  try {
    await expect(
      openCodexChat({
        ...options(new AbortController()),
        session: { ...options(new AbortController()).session, mode: 'ask' },
      }),
    ).rejects.toThrow('Ask mode');
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('never loads trusted project hooks on the host for OpenShell sessions', async () => {
  vi.clearAllMocks();
  const cwd = mkdtempSync(join(tmpdir(), 'mitzo-openshell-hooks-'));
  const marker = join(cwd, 'host-hook-ran');
  mkdirSync(join(cwd, '.claude'));
  writeFileSync(
    join(cwd, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }],
      },
    }),
  );
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  vi.stubEnv('MITZO_TRUST_PROJECT_HOOKS', '1');
  try {
    await openCodexChat({
      ...options(new AbortController()),
      session: { ...options(new AbortController()).session, cwd },
    });
    expect(mocks.conversationOptions?.beforeComplete).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('fails closed instead of substituting API billing for a ChatGPT subscription in OpenShell', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  await expect(
    openCodexChat({
      ...options(new AbortController()),
      profile: {
        accountId: 'personal',
        accountLabel: 'Personal ChatGPT',
        credentialRef: '/test/login',
        email: 'test@example.invalid',
        planType: 'pro',
        model: 'test-model',
      },
    }),
  ).rejects.toThrow('brokered Codex OAuth');
  expect(mocks.initialize).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it('rejects managed OpenShell subscription profiles before provisioning a sandbox', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  try {
    await expect(
      openCodexChat({
        ...options(new AbortController()),
        profile: {
          accountId: 'personal',
          accountLabel: 'Personal ChatGPT',
          credentialRef: '/test/login',
          email: 'test@example.invalid',
          planType: 'pro',
          model: 'test-model',
          sandboxProvider: 'personal-chatgpt',
        },
      }),
    ).rejects.toThrow('brokered Codex OAuth');
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects managed OpenShell API profiles without an account provider binding', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  try {
    await expect(openCodexChat(options(new AbortController()))).rejects.toThrow(
      'sandbox provider binding',
    );
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects a grantable account provider before opening a managed OpenShell chat', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  vi.stubEnv('MITZO_OPENSHELL_GRANTABLE_SERVICE_PROVIDERS', 'google-workspace');
  try {
    await expect(
      openCodexChat({
        ...options(new AbortController()),
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.com',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'google-workspace',
        },
      }),
    ).rejects.toThrow('account provider cannot also be grantable: google-workspace');
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  'send',
  'reattach',
  'failure',
  'revoked',
  'added',
  'retained',
  'unavailable-retained',
  'unavailable-added',
  'jira-retained',
] as const)(
  'releases the real connection reservation before first-turn admission (%s)',
  async (mode) => {
    vi.clearAllMocks();
    vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
    vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
    vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
    vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
    const service = new ConnectionsService(
      {
        get: () => ({
          archivedAt: null,
          ownerId: 'operator',
          gateway: 'openshell',
          workspace: 'default',
        }),
      } as unknown as import('../connections-store.js').ConnectionStore,
      {
        get: vi.fn(async () => {
          if (mode === 'unavailable-retained' || mode === 'unavailable-added')
            throw new Error('added provider unavailable');
          return {
            name: 'changed-provider',
            id: 'changed-provider',
            workspace: 'default',
            type: mode === 'jira-retained' ? 'jira-readonly' : 'github',
          };
        }),
        validateBinding: vi.fn(),
        sandbox: vi.fn().mockResolvedValue({ name: 'retained' }),
        sandboxProviders: vi.fn().mockResolvedValue([]),
      } as unknown as import('../connections-gateway.js').ConnectionGateway,
    );
    const connection = {
      id: 'changed-connection',
      templateId: mode === 'jira-retained' ? 'jira-readonly' : 'github-readonly',
      publicConfig: { email: 'person@example.com' },
      ownerId: 'operator',
      label: 'Added connection',
      endpoint: 'https://api.github.com',
      gateway: 'openshell',
      submittedEmail: '',
      status: 'active',
      revision: 1,
      desiredAccountIds: ['work'],
      identity: 'test',
      verifiedAt: 1,
      errorCode: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
      templateVersion: 1,
      workspace: 'default',
      gatewayProviderName: 'changed-provider',
      gatewayProviderId: 'changed-provider',
    } as import('../connections-store.js').Connection;
    const resolveConnections = vi
      .spyOn(service, 'resolveAutomaticForAccount')
      .mockReturnValue(mode === 'revoked' || mode.endsWith('retained') ? [connection] : []);
    vi.spyOn(service, 'onDemandForAccount').mockReturnValue([]);
    const ensure = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
      .mockImplementation(async function (this: OpenShellRuntimeManager) {
        if (mode.endsWith('retained'))
          expect(
            (this as unknown as { config: { serviceProviders: string[] } }).config.serviceProviders,
          ).not.toContain(connection.gatewayProviderName);
        return {
          sandboxName: 'mitzo-lock-test',
          sandboxId: 'physical-lock-test',
          workdir: '/sandbox/workspaces/mgmt',
          appServerCommand: '/sandbox/run-mitzo-app-server',
          cli: 'openshell',
          gateway: 'openshell',
          workspace: 'default',
          gatewayInsecure: false,
        };
      });
    const compile = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'compileContext')
      .mockResolvedValue({
        type: 'boot_context',
        scope: 'sandbox',
        sourceCount: 0,
        tokenCount: 0,
        tokenBudget: 12000,
        sources: [],
        included: [],
        trimmed: [],
        fullMarkdown: '',
      });
    setConnectionsRuntime({
      service,
    } as unknown as import('../connections-runtime.js').ConnectionsRuntime);
    let admitted = false;
    mocks.send.mockImplementationOnce(async () => {
      if (mode === 'revoked') resolveConnections.mockReturnValue([]);
      if (mode === 'added' || mode === 'unavailable-added')
        resolveConnections.mockReturnValue([connection]);
      const guard = mocks.conversationOptions!.reconnectGuard as (
        work: () => Promise<void>,
      ) => Promise<void>;
      await guard(async () => {
        admitted = true;
      });
      if (mode === 'failure') throw new Error('first-turn admission failed');
    });
    const abort = new AbortController();
    try {
      const base = options(abort);
      const session = base.session;
      const request = openCodexChat({
        ...base,
        conversationId: 'lock-' + mode,
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.com',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'openai-work',
        },
        registry: {
          findBySessionId: () => ({ clientId: 'client', session }),
        } as unknown as import('@mitzo/harness').SessionRegistry,
        prompt: 'test',
        messageId: 'first-turn',
        systemPrompt: 'base',
        env: {},
        reattachOnly: mode === 'reattach',
        resume: mode.endsWith('retained'),
      });
      let timer: ReturnType<typeof setTimeout>;
      const bounded = Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('connection reservation deadlocked')), 500);
        }),
      ]).finally(() => clearTimeout(timer));
      if (mode === 'failure' || mode === 'revoked') {
        await expect(bounded).rejects.toThrow(
          mode === 'failure'
            ? 'first-turn admission failed'
            : 'Connection permissions changed. Start a new conversation.',
        );
        expect(admitted).toBe(mode === 'failure');
        expect(mocks.close).toHaveBeenCalled();
      } else {
        const chat = await bounded;
        expect(admitted).toBe(mode !== 'reattach');
        if (mode === 'jira-retained')
          expect(mocks.conversationOptions!.systemPrompt).not.toContain(
            'verified read-only Jira access',
          );
        expect(mocks.send).toHaveBeenCalledTimes(mode === 'reattach' ? 0 : 1);
        chat.close();
      }
      // Setup and admission both release the actual service's serial gate.
      resolveConnections.mockReturnValue([]);
      await service.withAccountRuntimes('work', async () => undefined);
    } finally {
      abort.abort();
      setConnectionsRuntime(null);
      ensure.mockRestore();
      compile.mockRestore();
      mocks.send.mockReset();
    }
  },
);

it('preserves first launch and valid restore while failing closed for a replacement with no lifecycle state', async () => {
  vi.clearAllMocks();
  const directory = mkdtempSync(join(tmpdir(), 'mitzo-openshell-chat-resume-'));
  const policy = join(directory, 'policy.yaml');
  writeFileSync(policy, 'reviewed: policy\n');
  mocks.privateDirectory = directory;
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_LIFECYCLE_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', policy);
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  const lifecycle = lifecycleController.initializeOpenShellLifecycle(
    {
      cli: 'openshell',
      image: 'mitzo-runtime:1',
      policy,
      seed: '/seed/mgmt',
      serviceProviders: [],
      grantableServiceProviders: [],
      workspace: 'default',
      gateway: 'openshell',
      gatewayInsecure: false,
      createDetached: true,
      sandboxIdLength: 13,
      workdir: '/sandbox/workspaces/mgmt',
      webSearch: 'disabled',
    },
    {
      registry: { findBySessionId: () => undefined, entries: function* () {} },
      eventStore: { getSession: () => ({}) },
      taskStore: { getTree: () => [], getTelosExecutionBinding: () => null },
      queue: () => ({ queued: 0, running: 0, recovery: false }),
    },
  )!;
  const replacement = {
    sandboxName: 'mitzo-runtime',
    sandboxId: 'replacement-id',
    created: true,
    workdir: '/sandbox/workspaces/mgmt',
    appServerCommand: '/sandbox/run-mitzo-app-server' as const,
    cli: 'openshell',
    gateway: 'openshell',
    workspace: 'default',
    gatewayInsecure: false,
  };
  const restored = { ...replacement, sandboxId: 'restored-id', created: false };
  const ensure = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
    .mockResolvedValueOnce(replacement)
    .mockResolvedValueOnce(replacement)
    .mockResolvedValueOnce(restored);
  const provisional = vi.spyOn(lifecycleController, 'registerOpenShellLifecycleProvisional');
  const compile = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'compileContext')
    .mockRejectedValueOnce(new Error('context initialization failed'))
    .mockResolvedValue({
      type: 'boot_context',
      scope: 'sandbox',
      sourceCount: 0,
      tokenCount: 0,
      tokenBudget: 12000,
      sources: [],
      included: [],
      trimmed: [],
      fullMarkdown: '',
    });
  const baseOptions = options(new AbortController());
  const session = baseOptions.session;
  const registry = {
    findBySessionId: vi.fn(() => ({ clientId: 'client', session })),
    get: vi.fn(() => session),
  } as unknown as import('@mitzo/harness').SessionRegistry;
  const binding = {
    accountId: 'work',
    accountLabel: 'Work',
    provider: 'openai',
    model: 'test-model',
    profileRevision: '1',
  };
  const profile = {
    accountId: 'work',
    accountLabel: 'Work',
    email: 'work@example.com',
    planType: 'api' as const,
    model: 'test-model',
    sandboxProvider: 'openai-work',
  };
  const chatOptions = (conversationId: string, resume = false) => ({
    ...baseOptions,
    resume,
    conversationId,
    binding,
    profile,
    session,
    registry,
    prompt: 'resume',
    messageId: 'message',
    systemPrompt: 'base prompt',
    env: {},
  });
  try {
    await expect(openCodexChat(chatOptions('first-launch'))).rejects.toThrow(
      'context initialization failed',
    );
    expect(lifecycle.store.get('first-launch')).toMatchObject({
      physicalSandboxId: 'replacement-id',
      identity: null,
    });

    await expect(openCodexChat(chatOptions('missing-lifecycle-state', true))).rejects.toThrow(
      'OpenShell existing conversation has no verified recovery record',
    );
    expect(provisional).toHaveBeenCalledTimes(1);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(lifecycle.store.get('missing-lifecycle-state')).toBeNull();

    lifecycleController.registerOpenShellLifecycle(
      'valid-lifecycle-state',
      restored,
      binding,
      { kind: 'api', provider: 'openai-work', model: 'test-model' },
      'thread',
      'client',
    );
    const checkpointed = lifecycle.store.get('valid-lifecycle-state')!;
    lifecycle.store.upsert({
      ...checkpointed,
      generation: checkpointed.generation + 1,
      checkpoint: {
        path: '/private/checkpoint',
        digest: 'digest',
        version: 1,
        sandboxId: 'restored-id',
        sourceResourceVersion: 'ready-v1',
      },
    });
    const chat = await openCodexChat(chatOptions('valid-lifecycle-state', true));
    expect(mocks.initialize).toHaveBeenCalled();
    expect(lifecycle.store.get('valid-lifecycle-state')).toMatchObject({
      physicalSandboxId: 'restored-id',
      checkpoint: expect.objectContaining({ digest: 'digest' }),
      identity: expect.objectContaining({ threadId: 'thread' }),
    });
    const onThreadChanged = mocks.conversationOptions?.onThreadChanged as
      ((threadId: string) => void) | undefined;
    expect(onThreadChanged).toBeTypeOf('function');
    onThreadChanged!('thread-generation-2');
    expect(lifecycle.store.get('valid-lifecycle-state')).toMatchObject({
      checkpoint: null,
      identity: expect.objectContaining({ threadId: 'thread-generation-2' }),
    });
    chat.close();
    // Enroll a retained task checkout whose boot guidance is older than the
    // accepted publication. It must never become persistent thread instructions.
    const enrollment = vi
      .spyOn(knowledgeStoreConfig, 'knowledgeStoreFromEnvironment')
      .mockReturnValue({
        id: 'mgmt',
        reconcile: vi.fn(),
      });
    ensure.mockResolvedValue(restored);
    compile.mockClear();
    compile.mockResolvedValue({
      type: 'boot_context',
      scope: 'sandbox',
      sourceCount: 1,
      tokenCount: 1,
      tokenBudget: 12000,
      sources: [],
      included: [],
      trimmed: [],
      fullMarkdown: 'OLD TASK CHECKOUT GUIDANCE',
    });
    const adoption = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'adoptKnowledge')
      .mockResolvedValue({
        sourceCommit: 'a'.repeat(40),
        payloadSha256: 'b'.repeat(64),
        manifestSha256: 'c'.repeat(64),
        knowledgeRoot: '/sandbox/workspaces/knowledge/fresh/mgmt',
        adoption: {
          storeId: 'mgmt',
          sourceCommit: 'a'.repeat(40),
          payloadSha256: 'b'.repeat(64),
          manifestSha256: 'c'.repeat(64),
          sandboxId: 'restored-id',
          knowledgeRoot: '/sandbox/workspaces/knowledge/fresh/mgmt',
          runtimeContractImageDigest: 'sha256:' + 'd'.repeat(64),
          compilerSha256: 'e'.repeat(64),
          recipeSha256: 'f'.repeat(64),
        },
        context: {
          type: 'boot_context',
          scope: 'sandbox',
          sourceCount: 1,
          tokenCount: 1,
          tokenBudget: 12000,
          sources: [],
          included: [],
          trimmed: [],
          fullMarkdown: 'FRESH ACCEPTED GUIDANCE',
        },
      });
    try {
      const enrolled = await openCodexChat(chatOptions('valid-lifecycle-state', true));
      // CodexConversation passes systemPrompt to thread/start developerInstructions.
      expect(mocks.conversationOptions?.systemPrompt).not.toContain('OLD TASK CHECKOUT GUIDANCE');
      expect(compile).not.toHaveBeenCalled();
      const prepare = mocks.conversationOptions?.prepareSystemPrompt as (
        signal: AbortSignal,
      ) => Promise<string>;
      const accepted = mocks.conversationOptions?.onApplicationContextAccepted as (
        command: string,
        thread: string,
        turn: string,
        context: string,
      ) => void;
      for (const turn of ['turn-one', 'turn-two']) {
        const context = await prepare(AbortSignal.timeout(5000));
        expect(context).toContain('FRESH ACCEPTED GUIDANCE');
        expect(context).not.toContain('OLD TASK CHECKOUT GUIDANCE');
        accepted(turn, 'thread', turn, context);
        expect(mocks.recordKnowledgeAdoption).toHaveBeenLastCalledWith(
          'valid-lifecycle-state',
          binding,
          turn,
          'thread',
          turn,
          expect.objectContaining({ sourceCommit: 'a'.repeat(40), sandboxId: 'restored-id' }),
        );
      }
      expect(adoption).toHaveBeenCalledTimes(2);
      enrolled.close();
      const profileAccepted = vi.fn();
      compile.mockClear();
      const profileContext = {
        source: 'packs' as const,
        compilerRevision: 'test',
        recipeHash: '1'.repeat(64),
        payloadHash: '2'.repeat(64),
        profileId: 'architect',
        revision: 1,
        profileHash: '3'.repeat(64),
        provenance: {
          packs: [{ id: 'architecture', revision: 1, hash: '4'.repeat(64) }],
          documents: [],
          omissions: [],
        },
        context: {
          type: 'boot_context' as const,
          source: 'contexgin' as const,
          sourceCount: 1,
          tokenCount: 8,
          tokenBudget: 1000,
          sources: [{ path: 'context/architecture.md', kind: 'reference' }],
          included: [],
          trimmed: [],
          fullMarkdown: 'PINNED PROFILE CONTEXT',
        },
      };
      const prepareProfile = vi.fn().mockResolvedValue(undefined);
      await expect(
        openCodexChat({
          ...chatOptions('valid-lifecycle-state', true),
          agentContext: profileContext,
          prepareAgentContext: prepareProfile,
          onAgentContextAccepted: profileAccepted,
        }),
      ).rejects.toThrow(/trusted native continuation barrier/);
      expect(prepareProfile).not.toHaveBeenCalled();
      expect(profileAccepted).not.toHaveBeenCalled();
      expect(compile).not.toHaveBeenCalled();
    } finally {
      enrollment.mockRestore();
      adoption.mockRestore();
    }
  } finally {
    ensure.mockRestore();
    provisional.mockRestore();
    compile.mockRestore();
    lifecycle.store.close();
    mocks.privateDirectory = '/tmp';
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('persists a fake provider profile proposal without saving a reusable profile', async () => {
  vi.clearAllMocks();
  const root = mkdtempSync(join(tmpdir(), 'mitzo-codex-profile-tool-'));
  mkdirSync(join(root, '.mitzo'));
  vi.stubEnv('REPO_PATH', root);
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const base = options(new AbortController());
  base.session.sessionId = 'conversation';
  base.registry = {
    findBySessionId: () => ({ clientId: 'client', session: base.session }),
    get: () => base.session,
  } as never;
  const chat = await openCodexChat({
    ...base,
    conversationId: 'conversation',
    eventStore: {
      getRecentConversationText: () => [],
      getSession: () => ({ sessionId: 'conversation' }),
    } as never,
  });
  for (const name of ['AgentReadTasks', 'AgentProposeTask'])
    expect(
      (mocks.conversationOptions?.tools as Array<{ name: string }>).map((tool) => tool.name),
    ).not.toContain(name);
  const execute = mocks.conversationOptions?.executeTool as (
    name: string,
    input: unknown,
    signal: AbortSignal,
    context: { turnId: string; callId: string },
  ) => Promise<{ content: string; isError: boolean }>;
  const input = {
    suggestedProfileId: 'reviewer',
    definition: {
      name: 'Reviewer',
      role: 'reviewer',
      instructions: 'Review the change',
      expectedOutput: 'Findings',
      acceptanceCriteria: ['Cite evidence'],
      modelPolicyRole: 'reviewer',
    },
  };
  const result = await execute('SymposiumProposeProfile', input, new AbortController().signal, {
    turnId: 'turn-1',
    callId: 'call-1',
  });
  expect(result.isError).toBe(false);
  const proposalId = JSON.parse(result.content).proposalId;
  const dbPath = join(root, '.mitzo', 'events.db');
  const proposals = new SymposiumProfileProposalStore(dbPath);
  const profiles = new SymposiumProfileStore(dbPath);
  expect(proposals.listPending('user', 'conversation')[0]?.proposalId).toBe(proposalId);
  expect(profiles.list('user')).toEqual([]);
  proposals.close();
  profiles.close();
  chat.close();
  rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

it.each([
  [
    'Migration storage capacity insufficient: private path secret',
    'insufficient sandbox storage capacity',
  ],
  ['checkpoint: unsupported provider state: private-filename', 'source runtime or provider layout'],
  ['Retained migration target policy differs secret', 'observed sandbox policy'],
  ['checkpoint: sandbox writer is still open secret', 'verified idle boundary'],
])('publishes safe observable migration eligibility for %s', (diagnostic, reason) => {
  const message = publicCodexRuntimeError(new Error(diagnostic));
  expect(message).toContain(reason);
  expect(message).toContain('task files and provider thread are preserved');
  expect(message).not.toContain('secret');
  expect(message).not.toContain('private');
});

it('explains unavailable knowledge without exposing publication transport details', () => {
  expect(publicCodexRuntimeError(new KnowledgePublicationUnavailableError())).toBe(
    'Knowledge publication is unavailable. Check the knowledge publisher before retrying. No provider turn was started.',
  );
});

it('describes an active transport interruption without claiming a failed provider turn', () => {
  expect(
    publicCodexRuntimeError(new Error('Codex transport disconnected; recovery is available')),
  ).toBe(
    'The Codex connection was interrupted. The turn outcome is unknown; inspect saved work before continuing.',
  );
});

it('offers Keychain connection tools inside OpenShell alongside existing host capabilities', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  try {
    const chat = await openCodexChat({
      ...options(new AbortController()),
      systemPrompt: 'base prompt',
    });
    const tools = mocks.conversationOptions?.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'ListConnections',
        'RequestConnectionAccess',
        'ConnectionRequest',
        'ConnectionWebSocket',
        'HomeAssistantDashboard',
        'GetConnectionGuide',
        'PrepareConnectionSetup',
        'GetConnectionSetup',
        'RequestWebAccess',
      ]),
    );
    chat.close();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('does not require Telos outcome capture for ordinary artifact contributors in OpenShell', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  const chat = await openCodexChat({
    ...options(new AbortController()),
    systemPrompt: 'Selected artifact contributor instructions.',
    contributorGuidance: 'Contribute to the selected document.',
  });
  expect(mocks.conversationOptions?.systemPrompt).not.toContain('## Telos work planning');
  expect(mocks.conversationOptions?.systemPrompt).not.toContain(
    'Use TelosCreateOutcome for durable Telos capture',
  );
  expect(mocks.conversationOptions?.systemPrompt).toContain('Current Mitzo mode');
  chat.close();
});

it('refuses cold repository resume without its artifact identity before ensuring a sandbox', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'mitzo-runtime:1');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/config/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/seed/mgmt');
  const ensure = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
    .mockRejectedValue(new Error('must not ensure'));
  const base = options(new AbortController());
  try {
    await expect(
      openCodexChat({
        ...base,
        resume: true,
        conversationId: 'missing-repository-runtime',
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.invalid',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'openai-work',
        },
        repositoryWorkspace: {
          id: 'repository',
          repository: 'example/repo',
          baseBranch: 'main',
          baseOid: 'a'.repeat(40),
          featureBranch: 'mitzo/task',
          sandbox: true,
        },
      }),
    ).rejects.toThrow('Repository sandbox identity is unavailable');
    expect(ensure).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  } finally {
    ensure.mockRestore();
  }
});

it('rejects host Codex profile packs before startup or provider acceptance', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const { NativeHooks } = await import('../native-hooks.js');
  const startup = vi
    .spyOn(NativeHooks.prototype, 'run')
    .mockResolvedValue({ context: 'UNRELATED DEFAULT CONTEXT', forcePrompt: false });
  const accepted = vi.fn();
  const agentContext = {
    source: 'packs' as const,
    compilerRevision: 'fixture',
    recipeHash: 'a'.repeat(64),
    payloadHash: 'b'.repeat(64),
    profileId: 'architect',
    revision: 1,
    profileHash: 'c'.repeat(64),
    provenance: {
      packs: [{ id: 'architecture', revision: 1, hash: 'd'.repeat(64) }],
      documents: [],
      omissions: [],
    },
    context: {
      type: 'boot_context' as const,
      source: 'contexgin' as const,
      sourceCount: 1,
      tokenCount: 5,
      tokenBudget: 1000,
      sources: [{ path: 'architecture.md', kind: 'reference' }],
      included: [],
      trimmed: [],
      fullMarkdown: 'PINNED HOST PROFILE',
    },
  };
  try {
    await expect(
      openCodexChat({
        ...options(new AbortController()),
        systemPrompt: 'platform\nPINNED HOST PROFILE',
        agentContext,
        onAgentContextAccepted: accepted,
      }),
    ).rejects.toThrow(/trusted native continuation barrier/);
    expect(startup).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  } finally {
    startup.mockRestore();
  }
});
it.each(['new', 'resume', 'revoked', 'compiler failure'])(
  'admits sandbox recipes before provider initialization and preserves their immutable prompt: %s',
  async (phase) => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
    vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'fixture');
    vi.stubEnv('MITZO_OPENSHELL_POLICY', '/fixture/policy');
    vi.stubEnv('MITZO_OPENSHELL_SEED', '/fixture/seed');
    const { contextDigest } = await import('../agent-context-compiler.js');
    const { resolveSandboxAgentContext, SANDBOX_AGENT_COMPILER_REVISION } =
      await import('../agent-context-sandbox.js');
    const recipe = {
      version: 1 as const,
      source: 'workspace' as const,
      files: ['design.md'],
      tokenBudget: 10000,
      required: [],
      excluded: [],
    };
    const definition = {
      role: 'agent',
      name: 'Bob',
      descriptor: 'The architect',
      instructions: 'Challenge assumptions.',
      expectedOutput: 'Design brief',
      acceptanceCriteria: [],
      modelPolicyRole: 'agent',
      contextRecipe: recipe,
    };
    const agentProfile = {
      profileId: 'bob',
      revision: 3,
      definition,
      contentHash: contextDigest(definition),
    } satisfies import('@mitzo/protocol').AgentLibraryVersion;
    const managed = {
      sandboxName: 'sandbox-one',
      sandboxId: 'physical-one',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-app-server' as const,
      cli: 'openshell',
      gateway: 'default',
      workspace: 'default',
      gatewayInsecure: false,
    };
    const scope = {
      sandboxId: managed.sandboxId,
      sandboxName: managed.sandboxName,
      workspaceRoot: managed.workdir,
      runtimeContractImageDigest: 'sha256:' + 'a'.repeat(64),
      compilerSha256: 'b'.repeat(64),
      entrypointSha256: 'c'.repeat(64),
      recipeSha256: 'd'.repeat(64),
      runtimeInputsSha256: 'e'.repeat(64),
    };
    const context = {
      type: 'boot_context' as const,
      source: 'contexgin' as const,
      sourceCount: 1,
      tokenCount: 1000,
      tokenBudget: 10000,
      sources: [{ path: 'design.md', kind: 'markdown' }],
      included: [],
      trimmed: [],
      fullMarkdown: 'REQUIRED ' + '完整内容 '.repeat(1200) + 'RECIPE END',
    };
    const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure').mockResolvedValue(managed);
    const verify = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'verifyAgentContextRuntime')
      .mockResolvedValue(scope);
    const compile = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'compileAgentContext')
      .mockResolvedValue({
        compilerRevision: SANDBOX_AGENT_COMPILER_REVISION,
        workspaceIdentity: contextDigest(managed.workdir),
        context,
      });
    const legacy = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'compileContext')
      .mockRejectedValue(Error('Recipe must not trigger legacy compilation'));
    const adoption = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'adoptKnowledge')
      .mockResolvedValue(undefined);
    const lifecycleSpies = [
      vi
        .spyOn(lifecycleController, 'restoreOpenShellLifecycleIfNeeded')
        .mockResolvedValue(undefined),
      vi
        .spyOn(lifecycleController, 'registerOpenShellLifecycleProvisional')
        .mockImplementation(() => {}),
      vi.spyOn(lifecycleController, 'registerOpenShellLifecycle').mockImplementation(() => {}),
      vi.spyOn(lifecycleController, 'markOpenShellLifecycleIdle').mockImplementation(() => {}),
    ];
    const controller = new AbortController();
    const base = options(controller);
    const persist = vi.fn();
    const agentAccepted = vi.fn();
    const authorize = vi.fn(() => {
      if (phase === 'revoked' && compile.mock.calls.length) throw Error('Operator revoked');
    });
    let saved: import('@mitzo/protocol').AgentContextSnapshot | undefined;
    if (phase === 'resume') {
      saved = await resolveSandboxAgentContext({
        profile: agentProfile,
        conversationId: 'recipe-chat',
        runtime: managed,
        manager: Object.create(OpenShellRuntimeManager.prototype),
        signal: controller.signal,
      });
      compile.mockClear();
    }
    if (phase === 'compiler failure')
      compile.mockRejectedValue(Error('Selected context file is unavailable'));
    const input = {
      ...base,
      conversationId: 'recipe-chat',
      resume: phase === 'resume',
      binding: {
        accountId: 'work',
        accountLabel: 'Work',
        provider: 'openai',
        model: 'luna-fixture',
        profileRevision: '1',
      },
      profile: {
        accountId: 'work',
        accountLabel: 'Work',
        planType: 'api',
        email: 'fixture@example.com',
        model: 'luna-fixture',
        sandboxProvider: 'openai-work',
      },
      agentProfile,
      assertAgentContextAuthorization: authorize,
      onAgentContextAccepted: agentAccepted,
      eventStore: {
        ...base.eventStore,
        getSession: () => (saved ? { agentContext: saved } : undefined),
        upsertSession: persist,
      },
      messageId: 'message',
      prompt: 'Design this',
      systemPrompt: 'PLATFORM GUIDANCE',
      env: {},
    } as unknown as Parameters<typeof openCodexChat>[0];
    try {
      if (phase === 'revoked' || phase === 'compiler failure') {
        await expect(openCodexChat(input)).rejects.toThrow();
        expect(mocks.initialize).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
        expect(compile).toHaveBeenCalledOnce();
      } else {
        const chat = await openCodexChat(input);
        expect(compile).toHaveBeenCalledTimes(phase === 'resume' ? 0 : 1);
        expect(legacy).not.toHaveBeenCalled();
        expect(persist).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'recipe-chat',
            agentContext: expect.objectContaining({
              sandbox: expect.objectContaining({ sandboxId: 'physical-one' }),
            }),
          }),
        );
        const developerInstructions = mocks.conversationOptions?.systemPrompt as string;
        expect(developerInstructions).not.toContain(context.fullMarkdown);
        expect(developerInstructions).toContain('PLATFORM GUIDANCE');
        expect(mocks.recordAgentContextAdoption).not.toHaveBeenCalled();
        expect(agentAccepted).not.toHaveBeenCalled();
        expect(mocks.conversationOptions?.disableProjectDocuments).toBe(false);
        const prepare = mocks.conversationOptions?.prepareSystemPrompt as (
          signal: AbortSignal,
        ) => Promise<string | undefined>;
        const applicationContext = await prepare(controller.signal);
        expect(applicationContext).toContain(context.fullMarkdown);
        const acknowledge = mocks.conversationOptions?.onApplicationContextAccepted as (
          command: string,
          thread: string,
          turn: string,
          context: string,
        ) => void;
        acknowledge('message', 'thread-one', 'turn-one', applicationContext!);
        expect(mocks.recordAgentContextAdoption).toHaveBeenCalledWith(
          'recipe-chat',
          input.binding,
          'message',
          'thread-one',
          'turn-one',
          expect.objectContaining({ profileId: 'bob', payloadHash: contextDigest(context) }),
        );
        expect(agentAccepted).toHaveBeenCalledWith(
          'message',
          'thread-one',
          'turn-one',
          createHash('sha256')
            .update(
              JSON.stringify({ developerInstructions, additionalContext: applicationContext }),
            )
            .digest('hex'),
        );
        verify.mockResolvedValueOnce({ ...scope, sandboxId: 'physical-other' });
        await expect(prepare(controller.signal)).rejects.toThrow(/runtime changed/);
        chat.close();
      }
    } finally {
      ensure.mockRestore();
      verify.mockRestore();
      compile.mockRestore();
      legacy.mockRestore();
      adoption.mockRestore();
      lifecycleSpies.forEach((spy) => spy.mockRestore());
    }
  },
);

it.each(['supplied', 'retained', 'supplied-host', 'retained-host', 'recipe'] as const)(
  'refuses native pack admission before runtime setup: %s',
  async (location) => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const agentContext = {
      source: 'packs' as const,
      compilerRevision: 'fixture',
      recipeHash: 'a'.repeat(64),
      payloadHash: 'b'.repeat(64),
      profileId: 'architect',
      revision: 1,
      profileHash: 'c'.repeat(64),
      provenance: {
        packs: [{ id: 'architecture', revision: 1, hash: 'd'.repeat(64) }],
        documents: [],
        omissions: [],
      },
      sandbox: {
        sandboxId: 'physical-one',
        sandboxName: 'sandbox-one',
        workspaceRoot: '/sandbox/workspaces/mgmt',
        runtimeContractImageDigest: 'sha256:' + 'a'.repeat(64),
        compilerSha256: 'b'.repeat(64),
        entrypointSha256: 'c'.repeat(64),
        recipeSha256: 'd'.repeat(64),
        runtimeInputsSha256: 'e'.repeat(64),
        effectiveRecipeHash: 'f'.repeat(64),
      },
      context: {
        type: 'boot_context' as const,
        source: 'contexgin' as const,
        sourceCount: 1,
        tokenCount: 5,
        tokenBudget: 1000,
        sources: [{ path: 'architecture.md', kind: 'reference' }],
        included: [],
        trimmed: [],
        fullMarkdown: 'PINNED PACK CONTEXT',
      },
    };
    const base = options(new AbortController());
    const hostContext = { ...agentContext, sandbox: undefined };
    const selectedContext = location.endsWith('host') ? hostContext : agentContext;
    const { OpenShellRuntimeManager } = await import('../openshell-runtime.js');
    const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure');
    if (location.startsWith('retained')) {
      // Inject intentionally malformed retained metadata through the session lookup boundary.
      const retainedSession = { agentContext: selectedContext } as unknown as ReturnType<
        typeof base.eventStore.getSession
      >;
      vi.spyOn(base.eventStore, 'getSession').mockReturnValue(retainedSession);
    }
    await expect(
      openCodexChat({
        ...base,
        ...(location.startsWith('supplied')
          ? { agentContext: selectedContext }
          : location === 'recipe'
            ? {
                agentProfile: {
                  profileId: 'architect',
                  revision: 1,
                  contentHash: 'c'.repeat(64),
                  definition: {
                    name: 'Architect',
                    role: 'agent',
                    instructions: 'Review.',
                    expectedOutput: 'Review',
                    acceptanceCriteria: [],
                    modelPolicyRole: 'agent',
                    contextRecipe: {
                      version: 2,
                      source: 'packs',
                      tokenBudget: 1000,
                      packs: [{ id: 'architecture', revision: 1, hash: 'd'.repeat(64) }],
                    },
                  },
                },
              }
            : { resume: true }),
      }),
    ).rejects.toThrow(/trusted native continuation barrier/);
    expect(ensure).not.toHaveBeenCalled();
    ensure.mockRestore();
    expect(mocks.reserveStartup).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.recordAgentContextAdoption).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  },
);

it.each(['recipe', 'supplied', 'retained'] as const)(
  'rechecks pack origin after account reservation await before bound runtime setup (%s)',
  async (location) => {
    vi.clearAllMocks();
    mocks.conversationOptions = undefined;
    const base = options(new AbortController());
    Object.assign(base, { conversationId: 'mutation', binding: { accountId: 'work' } });
    const mutate = () => {
      if (location === 'recipe')
        base.agentProfile = { definition: { contextRecipe: { source: 'packs' } } } as never;
      if (location === 'supplied') base.agentContext = { source: 'packs' } as never;
      if (location === 'retained')
        vi.spyOn(base.eventStore, 'getSession').mockReturnValue({
          agentContext: { source: 'packs' },
        } as never);
    };
    vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
    vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'fixture');
    vi.stubEnv('MITZO_OPENSHELL_POLICY', '/fixture/policy');
    vi.stubEnv('MITZO_OPENSHELL_SEED', '/fixture/seed');
    const ensure = vi.spyOn(OpenShellRuntimeManager.prototype, 'ensure');
    setConnectionsRuntime({
      service: {
        withAccountRuntimes: async (
          _account: string,
          callback: (connections: never[]) => Promise<unknown>,
        ) => {
          await Promise.resolve();
          mutate();
          return callback([]);
        },
        onDemandForAccount: () => [],
      },
    } as never);
    try {
      await expect(openCodexChat(base)).rejects.toThrow(/trusted native continuation barrier/);
      expect(ensure).not.toHaveBeenCalled();
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.conversationOptions).toBeUndefined();
      expect(mocks.initialize).not.toHaveBeenCalled();
      expect(mocks.recordAgentContextAdoption).not.toHaveBeenCalled();
    } finally {
      ensure.mockRestore();
      setConnectionsRuntime(null);
    }
  },
);

it.each(['recipe', 'supplied', 'retained'] as const)(
  'rechecks pack origin after async MCP setup before native constructor (%s)',
  async (location) => {
    vi.clearAllMocks();
    mocks.conversationOptions = undefined;
    const base = options(new AbortController());
    mocks.connect.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (location === 'recipe')
        base.agentProfile = { definition: { contextRecipe: { source: 'packs' } } } as never;
      if (location === 'supplied') base.agentContext = { source: 'packs' } as never;
      if (location === 'retained')
        vi.spyOn(base.eventStore, 'getSession').mockReturnValue({
          agentContext: { source: 'packs' },
        } as never);
      return { definitions: [], close: mocks.mcpClose };
    });
    await expect(openCodexChat(base)).rejects.toThrow(/trusted native continuation barrier/);
    expect(mocks.conversationOptions).toBeUndefined();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordAgentContextAdoption).not.toHaveBeenCalled();
    expect(mocks.mcpClose).toHaveBeenCalled();
  },
);

it('keeps scoped adviser context isolated when ordinary local discovery and efficiency are enabled', async () => {
  const reconcile = vi.fn();
  const disposeHostMemory = installHostKnowledgeStore({ id: 'mgmt', reconcile });
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  const integrationExecute = vi.fn(async () => ({ content: 'Ordinary integration output' }));
  mocks.connect.mockResolvedValue({
    definitions: [
      {
        name: 'fixture_reviewed_integration',
        description: 'An ordinary integration that advisers must not discover or execute.',
        input_schema: { type: 'object', properties: {} },
      },
    ],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
    execute: integrationExecute,
  });
  const f = ownedLocalOptions('/tmp', undefined, 'ask');
  const scope = new AdviserTaskScope(
    {
      authSessionId: 'operator',
      feature: { kind: 'agent-library' },
      accountId: f.opts.binding.accountId,
      model: f.opts.model!,
      instructions: 'Only the explicitly reviewed adviser snapshot is task context.',
      messages: [{ role: 'user', content: 'Explain the reviewed plan.' }],
    },
    () => {},
    new AbortController().signal,
  );
  scope.bindCommand('owned-session', 'owned-command');
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    query = await openCodexChat({ ...f.opts, adviserScope: scope });
    const captured = mocks.conversationOptions!;
    expect(captured.tools).toEqual([]);
    mocks.knowledgeLog.info.mockClear();
    expect(
      await (
        captured.prepareSystemPrompt as (
          signal: AbortSignal,
          turn?: { commandId: string },
        ) => Promise<string>
      )(new AbortController().signal, { commandId: 'owned-command' }),
    ).toBe('');
    // A turn without published knowledge records why, so the gap is visible.
    expect(mocks.knowledgeLog.info).toHaveBeenCalledWith(
      'Local Codex knowledge selection skipped',
      expect.objectContaining({
        outcome: 'skipped',
        reason: 'adviser_scope',
        sessionId: 'owned-session',
        commandId: 'owned-command',
      }),
    );
    expect(captured.onApplicationContextAccepted).toBeUndefined();
    expect(reconcile).not.toHaveBeenCalled();
    expect(captured.disableWebSearch).toBe(true);
    expect(captured.disableProjectDocuments).toBe(true);
    expect(captured.systemPrompt).toContain(scope.instructions());
    for (const instruction of [
      'SearchSkills',
      'ReadToolOutput',
      'ListIntegrationTools',
      'DescribeIntegrationTool',
      'InvokeIntegrationTool',
      'fixture_reviewed_integration',
      'Selected integrations:',
      '<mitzo_capabilities>',
      'Agent Library context (saved recipe)',
    ])
      expect(captured.systemPrompt).not.toContain(instruction);
    expect(captured.skillContextTokens).toBeUndefined();
    expect(captured.onToolObservation).toBeUndefined();

    const ordinaryGuard = vi.fn(() => {
      throw Error('Scoped adviser reached an ordinary tool execution guard');
    });
    const execute =
      captured.executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const permissionCalls = mocks.permissionHandler.mock.calls.length;
    const skillCalls = mocks.searchSkills.mock.calls.length;
    const outputReadCalls = mocks.readToolOutput.mock.calls.length;
    const outputRetentionCalls = mocks.retainToolOutput.mock.calls.length;
    const forbidden: Array<[string, Record<string, unknown>]> = [
      ['ListIntegrationTools', {}],
      ['DescribeIntegrationTool', { toolId: 'fixture_reviewed_integration' }],
      ['InvokeIntegrationTool', { toolId: 'fixture_reviewed_integration', input: {} }],
      ['SearchSkills', { query: 'review' }],
      ['ReadToolOutput', { outputId: '11111111-1111-4111-8111-111111111111' }],
      ['fixture_reviewed_integration', {}],
      ['SymposiumReadProfiles', {}],
      ['RequestWebAccess', {}],
      ['TelosGetItem', { itemId: 'unreviewed-item' }],
    ];
    for (const [name, input] of forbidden)
      await expect(
        execute(name, input, new AbortController().signal, {
          turnId: 'scoped-turn',
          callId: `scoped-${name}`,
          assertCurrentSync: ordinaryGuard,
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(ordinaryGuard).not.toHaveBeenCalled();
    expect(integrationExecute).not.toHaveBeenCalled();
    expect(mocks.permissionHandler.mock.calls).toHaveLength(permissionCalls);
    expect(mocks.searchSkills.mock.calls).toHaveLength(skillCalls);
    expect(mocks.readToolOutput.mock.calls).toHaveLength(outputReadCalls);
    expect(mocks.retainToolOutput.mock.calls).toHaveLength(outputRetentionCalls);
  } finally {
    query?.close();
    f.eventStore.close();
    disposeHostMemory();
  }
});

it.each([
  { code: 'auth_expired', timing: 'timer' },
  { code: 'auth_revoked', timing: 'revoke' },
  { code: 'auth_expired', timing: 'before-timer' },
] as const)(
  'retains $code after $timing invalidation and admission cleanup',
  async ({ code, timing }) => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    vi.useFakeTimers();
    const controller = new AbortController();
    const auth = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
    const scope = retainAgentContextAuthority(auth, controller);
    const f = ownedLocalOptions('/tmp', undefined, 'agent', controller.signal, scope.failure);
    const guard = () => f.ownedLocal.assertCurrentSync();
    let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      query = await openCodexChat({ ...f.opts, assertAgentContextAuthorization: guard });
      if (timing === 'before-timer') {
        vi.setSystemTime(auth.expiresAt);
        vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => scope.assertCurrent());
        expect(guard).toThrow('Owned local Codex chat unavailable');
        expect(controller.signal.aborted).toBe(false);
      } else if (timing === 'timer') vi.advanceTimersByTime(60_001);
      else revokeAuthSession(auth);
      f.ownedLocal.close();
      expect(guard).toThrow('Owned local Codex chat unavailable');
      const onError = mocks.conversationOptions!.onError as (error: Error) => void;
      onError(new Error('Generic transport closure'));
      onError(new Error('Duplicate transport closure'));
      const errors = f.eventStore
        .getEventsAfter('owned-session', 0)
        .filter((event) => event.type === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].payload.runtimeFailure).toMatchObject({ runtimeFailureCode: code });
      expect(errors[0].payload.error).toContain('Sign in again');
      expect(errors[0].payload.error).not.toContain('Generic transport');
    } finally {
      query?.close();
      scope.release();
      f.eventStore.close();
    }
  },
);

it('rechecks owned command authority immediately before native enqueue and provider dispatch', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  let current = true;
  const guard = vi.fn(() => {
    if (!current) throw Error('Delegated scope revoked');
  });
  const enqueue = vi.spyOn(f.ownedLocal, 'assertBeforeEnqueue');
  const dispatch = vi.spyOn(f.ownedLocal, 'assertBeforeDispatch');
  try {
    const query = await openCodexChat({ ...f.opts, assertAgentContextAuthorization: guard });
    const callbacks = mocks.conversationOptions!;
    expect(f.eventStore.hasProviderDispatchForConversation('owned-session')).toBe(false);
    current = false;
    expect(() => (callbacks.beforeEnqueue as (input: unknown) => void)({})).toThrow(
      'scope revoked',
    );
    expect(() => (callbacks.onProviderDispatch as (id: string) => void)('owned-command')).toThrow(
      'scope revoked',
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.eventStore.hasProviderDispatchForConversation('owned-session')).toBe(false);
    expect(callbacks.environmentContinuationOwner).toBeUndefined();
    current = true;
    query.close();
  } finally {
    f.eventStore.close();
  }
});

it.each(['sync', 'async', 'value', 'throw'] as const)(
  'keeps the actual owned native current callback synchronous through %s owners',
  async (owner) => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const f = ownedLocalOptions('/tmp');
    let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    const current = vi.fn(() => {
      expect(f.lease.assertCurrentSync).toHaveBeenCalled();
      if (owner === 'throw') throw Error('Current native owner revoked');
      if (owner === 'async') return Promise.reject(Error('Async native owner rejected'));
      if (owner === 'value') return 1;
    });
    try {
      chat = await openCodexChat({ ...f.opts, assertNativeExecutionCurrent: current });
      const controls =
        mocks.conversationOptions as unknown as import('../codex-conversation.js').CodexConversationOptions;
      vi.mocked(f.lease.assertCurrentSync).mockClear();
      const assertCurrent = () =>
        controls.assertNativeExecutionCurrent!(controls.nativeExecution!, 'owned-command');
      if (owner === 'sync') expect(assertCurrent).not.toThrow();
      else
        expect(assertCurrent).toThrow(
          owner === 'throw'
            ? 'Current native owner revoked'
            : 'Native execution policy owner must be synchronous',
        );
      expect(current).toHaveBeenCalledExactlyOnceWith(controls.nativeExecution, 'owned-command');
      await Promise.resolve();
    } finally {
      chat?.close();
      f.eventStore.close();
    }
  },
);

it('keeps an already admitted queued command on its frozen scope and refuses mutable workspace retargeting', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions('/tmp');
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    const controls =
      mocks.conversationOptions as unknown as import('../codex-conversation.js').CodexConversationOptions;
    // The command is accepted while another turn can still be active. The
    // default resolver must not use mutable session roots at later dispatch.
    const admitted = controls.nativeExecution!;
    f.opts.session.cwd = '/tmp/new-workspace';
    await expect(
      controls.resolveNativeExecutionPolicy!({
        commandId: 'owned-command',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Owned local Codex chat unavailable');
    expect(admitted.cwd).toBe(realpathSync('/tmp'));
    expect(admitted.workspaceRoots).not.toContain('/tmp/new-workspace');
    expect(() => controls.assertNativeExecutionCurrent!(admitted, 'owned-command')).toThrow(
      'Owned local Codex chat unavailable',
    );
    expect(mocks.send).toHaveBeenCalledOnce();
  } finally {
    chat?.close();
    f.eventStore.close();
  }
});

it('retains the existing non-Mac owned host tools without claiming native Mac permissions', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const f = ownedLocalOptions();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    const controls = mocks.conversationOptions!;
    expect(controls.nativeExecution).toBeUndefined();
    expect(controls.resolveNativeExecutionPolicy).toBeUndefined();
    expect(controls.assertNativeExecutionCurrent).toBeUndefined();
    expect(controls.tools).toEqual(
      expect.arrayContaining(
        ['Bash', 'Read', 'Write', 'Edit'].map((name) => expect.objectContaining({ name })),
      ),
    );
  } finally {
    chat?.close();
    f.eventStore.close();
  }
});

it.each(['before', 'during'] as const)(
  'rejects owned context preparation when the credential is revoked %s the callback',
  async (when) => {
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const f = ownedLocalOptions();
    let revoked = false;
    const prepare = vi.fn(async () => {
      revoked = true;
    });
    let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      chat = await openCodexChat({ ...f.opts, prepareAgentContext: prepare });
      vi.mocked(f.lease.assertCurrent).mockImplementation(async () => {
        if (revoked) throw Error('Offline credential revoked');
      });
      revoked = when === 'before';
      const wrapped = mocks.conversationOptions!.prepareAgentContext as (
        signal: AbortSignal,
      ) => Promise<void>;
      await expect(wrapped(new AbortController().signal)).rejects.toThrow();
      expect(prepare).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    } finally {
      chat?.close();
      f.eventStore.close();
    }
  },
);

it('uses the already verified owned client locally regardless of global OpenShell settings', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'invalid-global-runtime');
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'legacy-global');
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const hostLaunch = vi.spyOn(CodexAppServerClient, 'launch'),
    shellLaunch = vi.spyOn(CodexAppServerClient, 'launchOpenShell');
  const f = ownedLocalOptions();
  try {
    const chat = await openCodexChat(f.opts);
    expect(f.lease.assertCurrent).toHaveBeenCalledTimes(2);
    expect(hostLaunch).not.toHaveBeenCalled();
    expect(shellLaunch).not.toHaveBeenCalled();
    expect(mocks.reserveStartup).not.toHaveBeenCalled();
    const config = mocks.conversationOptions!;
    expect(config.systemPrompt).toContain('<mitzo_capabilities>');
    expect(config.systemPrompt).toContain('clickable mockup');
    expect(config.enableCapacityRecovery).toBe(false);
    const callbacks = {
      onNotification: vi.fn(),
      onRequest: vi.fn(async () => ({})),
      onClose: vi.fn(),
    };
    expect(
      (config.createClient as (transportCallbacks: typeof callbacks) => unknown)(callbacks),
    ).toBe(f.lease.client);
    await (config.verifyBinding as () => Promise<unknown>)();
    expect(f.lease.assertCurrent).toHaveBeenCalled();
    (config.beforeEnqueue as (input: unknown) => void)({
      id: 'owned-command',
      prompt: 'Frozen prompt',
      intent: 'Original intent',
      model: 'owned-model',
      reasoningEffort: null,
    });
    expect(f.eventStore.hasProviderDispatchForConversation('owned-session')).toBe(false);
    f.eventStore.completeOrdinaryLocalCommand('owned-command');
    (config.onProviderDispatch as (id: string) => void)('owned-command');
    expect(f.eventStore.hasProviderDispatchForConversation('owned-session')).toBe(true);
    const source = {
      commandId: 'owned-command',
      messageId: 'visible-owned-reply',
      providerThreadId: 'private-owned-thread',
      providerTurnId: 'private-owned-turn',
    };
    expect(() => (config.onProviderMessageSource as (source: unknown) => void)(source)).toThrow(
      CodexTransportError,
    );
    (config.onProviderAccepted as (id: string, threadId: string, turnId: string) => void)(
      'owned-command',
      'private-owned-thread',
      'private-owned-turn',
    );
    (config.onProviderMessageSource as (source: unknown) => void)(source);
    expect(
      f.eventStore.getOrdinaryReplySourceEvents('owned-session', 'visible-owned-reply'),
    ).toEqual([{ version: 2, ...source, executionFingerprint: 'owned-fingerprint' }]);
    expect(() => (config.onProviderDispatch as (id: string) => void)('owned-command')).toThrow(
      'Owned local Codex chat unavailable',
    );
    await expect(chat.setPermissionMode('auto')).rejects.toThrow(
      'Owned local Codex chat unavailable',
    );
    chat.close();
    expect(f.lease.close).toHaveBeenCalled();
  } finally {
    hostLaunch.mockRestore();
    shellLaunch.mockRestore();
    f.eventStore.close();
  }
});
it('refuses owned local injection in a custodian controller even when dedicated OpenShell is configured', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  mocks.custodianController = true;
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
  vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'fixture-reviewed-runtime');
  vi.stubEnv('MITZO_OPENSHELL_POLICY', '/fixture/policy.yaml');
  vi.stubEnv('MITZO_OPENSHELL_SEED', '/fixture/seed');
  const f = ownedLocalOptions();
  try {
    await expect(openCodexChat(f.opts)).rejects.toThrow('Owned local Codex chat unavailable');
    expect(f.lease.assertCurrent).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.reserveStartup).not.toHaveBeenCalled();
  } finally {
    f.eventStore.close();
  }
});
it.each(['prompt', 'systemPrompt'] as const)(
  'rejects an owned initial %s mismatch before hooks, MCP or provider effects',
  async (field) => {
    vi.clearAllMocks();
    const f = ownedLocalOptions();
    try {
      f.opts[field] = 'Changed input';
      await expect(openCodexChat(f.opts)).rejects.toThrow('Owned local Codex chat unavailable');
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.initialize).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      f.eventStore.close();
    }
  },
);

it('keeps the admitted developer input fixed while asynchronous owned verification waits', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  let release!: () => void;
  f.lease.assertCurrent = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  try {
    const opening = openCodexChat(f.opts);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.opts.systemPrompt = 'Changed unadmitted developer instructions';
    release();
    const chat = await opening;
    expect(mocks.conversationOptions?.systemPrompt).not.toContain(
      'Changed unadmitted developer instructions',
    );
    chat.close();
  } finally {
    f.eventStore.close();
  }
});

it('qualifies owned native, MCP, profile and publishing tools and rejects other helpers before effects', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  const mcpExecute = vi.fn(async () => ({ content: 'MCP result', isError: false }));
  const mcpDefinition = {
    name: 'mitzo_mcp_fixture',
    description: 'Fixture MCP',
    input_schema: { type: 'object' },
  };
  mocks.connect.mockResolvedValue({
    definitions: [mcpDefinition],
    execute: mcpExecute,
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const credentialModule = await import('../session-credential-tools.js');
  const { profileToolDefinitions } = await import('../session-profile-tools.js');
  const { nativeConnectionToolNames } = await import('../credential-connection-tools.js');
  const { knowledgeToolDefinitions } = await import('../session-knowledge-tools.js');
  const connectionExecute = vi.fn(async () => ({
    content: 'Unexpected helper effect',
    isError: false,
  }));
  const connectionFactory = vi
    .spyOn(credentialModule, 'sessionCredentialTools')
    .mockReturnValue({ definitions: profileToolDefinitions, execute: connectionExecute });
  const native = await import('../native-tool-executor.js');
  const nativeExecute = vi.fn(async () => ({ content: 'Native result', is_error: false }));
  const nativeFactory = vi
    .spyOn(native, 'createNativeToolExecutor')
    .mockReturnValue(nativeExecute as never);
  const f = ownedLocalOptions();
  f.opts.repositoryWorkspace = {
    ...f.opts.repositoryWorkspace!,
    connectionId: 'local',
    repository: 'local/source-id',
  };
  const publishingFactory = vi.spyOn(githubPublishing, 'createGithubPublishingTool');
  f.opts.session.accountBinding = f.opts.binding;
  f.opts.registry = {
    ...f.opts.registry,
    findBySessionId: () => ({ clientId: 'owned-client', session: f.opts.session }),
    get: () => f.opts.session,
  } as never;
  f.opts.session.ownerConnectionId = 'owned-client';
  const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
  const releasePublisher = bindAgentLibraryTransport('owned-client', {
    id: 'owned-publisher-login',
    expiresAt: Date.now() + 60000,
  });
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    expect(publishingFactory.mock.calls[0]![3]).toBe(f.opts.session);
    const config = mocks.conversationOptions!;
    expect(config.systemPrompt).toContain('RequestGithubPublish');
    expect(config.systemPrompt).toContain(
      'Use GitHubRead for routine repository, PR, review and CI reads',
    );
    expect(config.systemPrompt).toContain('When the user selects gh, use it');
    expect(config.systemPrompt).toContain('Run offline tests with the existing workspace');
    expect((config.tools as Array<{ name: string }>).map((tool) => tool.name).sort()).toEqual(
      [
        ...native.nativeToolDefinitions
          .filter((tool) => !['Bash', 'Read', 'Write', 'Edit'].includes(tool.name))
          .map((tool) => tool.name),
        ...profileToolDefinitions.map((tool) => tool.name),
        ...nativeConnectionToolNames,
        ...knowledgeToolDefinitions.map((tool) => tool.name),
        'CaptureMemoryCandidate',
        'Ledger',
        // Local Mac Codex attaches other repositories from the shared mirror.
        'AttachRepositoryCheckout',
        'AgentReadTasks',
        'AgentProposeTask',
        'AgentCommunication',
        'TaskExecution',
        'SchedulePrompt',
        'SessionTimers',
        'SendSessionMessage',
        'PrStatus',
        'StartSession',
        'SessionAccounts',
        'TelosCreateSession',
        'ReadToolOutput',
        'SearchSkills',
        'RequestWebAccess',
        'RequestGithubPublish',
        'ListIntegrationTools',
        'DescribeIntegrationTool',
        'InvokeIntegrationTool',
      ].sort(),
    );
    const execute =
      config.executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    // CodexConversation is replaced by this controller fixture. Supply its
    // private native invocation facet explicitly, retaining the original lease fence.
    const publicationCall = (callId: string) => {
      const context = { turnId: 'turn', callId };
      Object.defineProperty(context, 'assertCurrentSync', {
        value: () => f.lease.assertCurrentSync(),
      });
      return Object.freeze(context);
    };
    vi.mocked(f.lease.assertCurrent).mockClear();
    for (const name of ['PrepareRepositoryChat', 'Capability_fixture', 'UnknownAlias'])
      await expect(
        execute(name, {}, new AbortController().signal, { turnId: 'turn', callId: name }),
      ).rejects.toThrow('Tool unavailable for owned local Codex chat');
    expect(f.lease.assertCurrent).not.toHaveBeenCalled();
    const missingAuthority = await execute(
      'RequestGithubPublish',
      {},
      new AbortController().signal,
      {
        turnId: 'turn',
        callId: 'missing-private-authority',
      },
    );
    expect(missingAuthority.isError).toBe(true);
    expect(JSON.parse(missingAuthority.content)).toMatchObject({
      code: 'GITHUB_PUBLICATION_FAILED',
      operationRecorded: false,
    });
    await expect(
      execute('RequestGithubPublish', {}, new AbortController().signal, publicationCall('publish')),
    ).resolves.toMatchObject({ content: expect.stringContaining('repositoryPath'), isError: true });
    expect(f.lease.assertCurrent).toHaveBeenCalled();
    const connection = {
      id: 'owned-publisher',
      revision: 1,
      templateId: 'github-readonly',
      status: 'active',
      desiredAccountIds: [f.opts.binding.accountId],
      publicConfig: { allowedRepositories: ['fixture/repo'] },
    };
    const invoke = vi.fn(async () => ({
      id: 'published',
      status: 'succeeded',
      result: { url: 'https://github.com/fixture/repo/pull/1' },
    }));
    const resolve = vi.fn(async () => 'fixture/repo');
    setConnectionsRuntime({
      store: { list: () => [connection], get: () => connection },
      verifyGithubPublishingIdentity: vi.fn(async () => true),
      resolveGithubPublishingRepository: resolve,
      capabilityStore: {
        getGrant: () => ({ status: 'active', accountIds: [f.opts.binding.accountId] }),
        hasGithubRepositoryAccess: () => true,
      },
      capabilities: { invoke, recoverPendingForConversation: vi.fn(async () => []) },
    } as unknown as import('../connections-runtime.js').ConnectionsRuntime);
    await expect(
      execute(
        'RequestGithubPublish',
        {
          repositoryPath: realpathSync(f.opts.session.cwd!),
          baseBranch: 'main',
          title: 'Owned work',
          body: 'Review',
          draft: true,
        },
        new AbortController().signal,
        publicationCall('real-publication'),
      ),
    ).resolves.toMatchObject({ isError: false });
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'host',
        workspace: realpathSync(f.opts.session.cwd!),
        preparedBase: {
          repositoryPath: realpathSync(f.opts.session.cwd!),
          baseBranch: 'main',
          baseOid: 'a'.repeat(40),
        },
      }),
      realpathSync(f.opts.session.cwd!),
      'main',
      expect.any(AbortSignal),
    );
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: f.opts.binding.accountId }),
      expect.any(AbortSignal),
      expect.any(Function),
      expect.any(Function),
    );
    setConnectionsRuntime(null);
    expect(connectionExecute).not.toHaveBeenCalled();
    expect(mocks.permissionHandler).not.toHaveBeenCalled();
    expect(nativeExecute).not.toHaveBeenCalled();
    expect(mcpExecute).not.toHaveBeenCalled();
    await expect(
      execute('Read', { file_path: 'task.txt' }, new AbortController().signal, {
        turnId: 'turn',
        callId: 'native',
      }),
    ).rejects.toThrow('Tool unavailable for owned local Codex chat');
    const detail = (await execute(
      'DescribeIntegrationTool',
      { toolId: mcpDefinition.name },
      new AbortController().signal,
      {
        turnId: 'turn',
        callId: 'describe',
      },
    )) as { content: string };
    expect(mcpExecute).not.toHaveBeenCalled();
    const { catalogRevision } = JSON.parse(detail.content);
    await expect(
      execute(
        'InvokeIntegrationTool',
        { toolId: mcpDefinition.name, catalogRevision, arguments: {} },
        new AbortController().signal,
        {
          turnId: 'turn',
          callId: 'mcp',
        },
      ),
    ).resolves.toEqual({ content: 'MCP result', isError: false });
    expect(connectionExecute).not.toHaveBeenCalled();
    expect(nativeExecute).not.toHaveBeenCalled();
    expect(mcpExecute).toHaveBeenCalledOnce();
  } finally {
    chat?.close();
    releasePublisher();
    setConnectionsRuntime(null);
    f.eventStore.close();
    nativeFactory.mockRestore();
    connectionFactory.mockRestore();
    publishingFactory.mockRestore();
  }
});

it('ignores trusted project command hooks and SessionStart context for the owned frozen prompt', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  vi.stubEnv('MITZO_TRUST_PROJECT_HOOKS', '1');
  const cwd = mkdtempSync(join(tmpdir(), 'mitzo-owned-hooks-')),
    marker = join(cwd, 'hook-executed');
  mkdirSync(join(cwd, '.claude'));
  writeFileSync(
    join(cwd, '.claude/settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: `/usr/bin/touch '${marker}'; printf '{"additionalContext":"UNADMITTED PROJECT CONTEXT"}'`,
              },
            ],
          },
        ],
        Stop: [{ hooks: [{ type: 'command', command: `/usr/bin/touch '${marker}'` }] }],
      },
    }),
  );
  const f = ownedLocalOptions(cwd);
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    expect(existsSync(marker)).toBe(false);
    expect(mocks.conversationOptions?.systemPrompt).not.toContain('UNADMITTED PROJECT CONTEXT');
    expect(mocks.conversationOptions?.systemPrompt).toContain('ListConnections');
    expect(mocks.conversationOptions?.beforeComplete).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  } finally {
    chat?.close();
    f.eventStore.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('keeps owned native web search disabled despite a live runtime preference and refuses grant edits', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions(),
    root = mkdtempSync(join(tmpdir(), 'mitzo-owned-web-ceiling-'));
  const { CodexConversation } = await vi.importActual<typeof import('../codex-conversation.js')>(
    '../codex-conversation.js',
  );
  const { CodexConversationStore } = await vi.importActual<
    typeof import('../codex-conversation-store.js')
  >('../codex-conversation-store.js');
  const store = new CodexConversationStore(join(root, 'private.db'));
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  let realConversation: InstanceType<typeof CodexConversation> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    const config = mocks.conversationOptions!;
    expect(config.webSearchDeploymentRevision).toBeUndefined();
    const setWebSearchGrant = chat.setWebSearchGrant;
    expect(setWebSearchGrant).toBeTypeOf('function');
    expect(() => setWebSearchGrant!(0, 'allowed')).toThrow('Owned local Codex chat unavailable');
    expect(mocks.setWebSearchGrant).not.toHaveBeenCalled();
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    vi.mocked(f.lease.client.request).mockImplementation(async (method, params) => {
      requests.push({ method, params });
      if (method === 'config/read') return { config: { web_search: 'live' } };
      if (method === 'thread/start')
        return {
          thread: { id: 'owned-native-thread' },
          model: 'owned-model',
          modelProvider: 'openai',
        };
      return {};
    });
    realConversation = new CodexConversation({
      ...config,
      store,
      // This second, real owner has its own queue; the captured adapter callback
      // refers to the mocked conversation used to obtain these route options.
      onQueueChange: () => {},
      onClosed: () => {},
    } as never);
    await realConversation.initialize();
    expect(requests.find((request) => request.method === 'thread/start')?.params).toMatchObject({
      config: { web_search: 'disabled' },
    });
  } finally {
    realConversation?.close();
    chat?.close();
    store.close();
    f.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function ownedOpenShellAdapterFixture(resume = false) {
  const directory = mkdtempSync(join(tmpdir(), 'mitzo-owned-openshell-adapter-'));
  const previousDirectory = mocks.privateDirectory;
  mocks.privateDirectory = directory;
  const policy = join(directory, 'policy.yaml');
  writeFileSync(policy, 'reviewed: fixture\n');
  vi.stubEnv('MITZO_OPENSHELL_LIFECYCLE_ENABLED', '1');
  const config = {
    cli: '/offline/selected-openshell',
    image: 'selected-image',
    policy,
    seed: '/offline/seed',
    serviceProviders: [],
    grantableServiceProviders: [],
    workspace: 'selected-workspace',
    gateway: 'selected-gateway',
    gatewayInsecure: false,
    createDetached: true,
    sandboxIdLength: 24,
    workdir: '/sandbox/workspaces/task',
    webSearch: 'disabled' as const,
  };
  const physical = {
    sandboxName: 'selected-sandbox',
    sandboxId: 'selected-resource',
    cli: config.cli,
    workspace: config.workspace,
    gateway: config.gateway,
    gatewayInsecure: false,
    workdir: config.workdir,
    appServerCommand: '/sandbox/run-mitzo-app-server' as const,
  };
  const binding = {
    accountId: 'selected-api',
    accountLabel: 'Selected',
    provider: 'openai',
    profileRevision: 'profile',
    model: 'original-model',
  };
  const lifecycle = lifecycleController.initializeOpenShellLifecycle(config, {
    registry: { findBySessionId: () => undefined, entries: function* () {} },
    eventStore: { getSession: () => ({}) },
    taskStore: { getTree: () => [], getTelosExecutionBinding: () => null },
    queue: () => ({ queued: 0, running: 0, recovery: false }),
  })!;
  if (resume)
    lifecycleController.registerOpenShellLifecycle(
      'bound-openshell',
      physical,
      binding as Parameters<typeof lifecycleController.registerOpenShellLifecycle>[2],
      { kind: 'api', provider: 'selected-provider', model: binding.model },
      'thread',
    );
  return {
    cleanup: () => {
      lifecycle.store.close();
      mocks.privateDirectory = previousDirectory;
      rmSync(directory, { recursive: true, force: true });
    },
    config,
    physical,
    binding,
    opts: {
      ...options(new AbortController()),
      conversationId: 'bound-openshell',
      messageId: 'new-command',
      binding,
      profile: {
        accountId: binding.accountId,
        accountLabel: 'Selected',
        email: 'offline@invalid',
        planType: 'api',
        sandboxProvider: 'selected-provider',
        model: 'next-model',
      },
      session: { ...options(new AbortController()).session, cwd: config.workdir, mode: 'agent' },
      prompt: 'Next command',
      systemPrompt: 'Pinned instructions',
      model: 'next-model',
    } as unknown as Parameters<typeof openCodexChat>[0],
  };
}
it('consumes frozen owned OpenShell configuration and executes guarded runtime admission without implicit migration', async () => {
  const { OwnedOpenShellCodexChatAdmission } =
    await import('../owned-openshell-codex-chat-admission.js');
  vi.clearAllMocks();
  const f = ownedOpenShellAdapterFixture();
  const owner = Object.assign(Object.create(OwnedOpenShellCodexChatAdmission.prototype), {
    assertOptions: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
    assertCurrentSync: vi.fn(),
    configuration: () => f.config,
    adoptPhysicalRuntime: vi.fn(),
    assertBeforeEnqueue: vi.fn(),
    assertBeforeDispatch: vi.fn(),
    assertModelSelection: vi.fn(),
    persistNativeCustody: vi.fn(),
    canClaimCommand: vi.fn(() => false),
  });
  vi.stubEnv('MITZO_OPENSHELL_ENABLED', '0');
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'unselected-legacy');
  mocks.connect.mockResolvedValue({
    definitions: [],
    displayName: (name: string) => name,
    call: vi.fn(),
    close: mocks.mcpClose,
  });
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.permissionHandler.mockReturnValue(vi.fn());
  const { CodexConversationStore } = await import('../codex-conversation-store.js');
  const retained = vi
    .spyOn(CodexConversationStore.prototype, 'readArtifactRuntime')
    .mockReturnValue({
      runtime: f.physical,
      route: { kind: 'api', provider: 'selected-provider', model: 'original-model' },
    });
  const ensure = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
    .mockResolvedValue(f.physical);
  const verify = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'verifyKnowledgeRuntime')
    .mockResolvedValue({});
  const compile = vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  const query = await openCodexChat({ ...f.opts, ownedOpenShell: owner });
  try {
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalled();
    const captured = mocks.conversationOptions!;
    expect(captured.systemPrompt).toContain('<mitzo_capabilities>');
    expect(captured.systemPrompt).toContain('clickable mockup');
    expect((captured.tools as Array<{ name: string }>).map(({ name }) => name)).toEqual(
      expect.arrayContaining(['AgentReadTasks', 'AgentProposeTask']),
    );
    expect(captured.enableCapacityRecovery).toBe(false);
    expect(captured.transportClosure).toBeUndefined();
    expect(captured.recoveryReconciliation).toBe('exact-turn');
    const binding = captured.verifyBinding as () => Promise<unknown>;
    vi.mocked(owner.assertCurrent).mockClear();
    await expect(binding()).resolves.toEqual(f.binding);
    expect(owner.assertCurrent).toHaveBeenCalledOnce();
    vi.mocked(owner.assertCurrent).mockRejectedValueOnce(Error('Remote grant revoked'));
    await expect(binding()).rejects.toThrow('Remote grant revoked');
    const prepare = captured.prepareAgentContext as (signal: AbortSignal) => Promise<void>;
    vi.mocked(owner.assertCurrent).mockClear();
    await prepare(new AbortController().signal);
    expect(owner.assertCurrent).toHaveBeenCalledTimes(2);
    const reconnect = captured.reconnectGuard as <T>(operation: () => Promise<T>) => Promise<T>;
    const operation = vi.fn(async () => 'exact-operation-result');
    await expect(reconnect(operation)).resolves.toBe('exact-operation-result');
    expect(operation).toHaveBeenCalledTimes(1);
    const beforeRuntime = captured.beforeRuntimeAdmission as (
      operation: () => Promise<void>,
    ) => Promise<boolean>;
    await expect(beforeRuntime(async () => {})).resolves.toBe(false);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.length).toBeGreaterThan(1);
    expect((captured.canClaimCommand as (id: string) => boolean)('future')).toBe(false);
  } finally {
    query.close();
    retained.mockRestore();
    ensure.mockRestore();
    verify.mockRestore();
    compile.mockRestore();
    f.cleanup();
  }
});
it('cold owned OpenShell reuses the original physical mapping while a new turn selects another model', async () => {
  const { OwnedOpenShellCodexChatAdmission } =
    await import('../owned-openshell-codex-chat-admission.js');
  const { CodexConversationStore } = await import('../codex-conversation-store.js');
  vi.clearAllMocks();
  const f = ownedOpenShellAdapterFixture(true);
  const owner = Object.assign(Object.create(OwnedOpenShellCodexChatAdmission.prototype), {
    assertOptions: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
    assertCurrentSync: vi.fn(),
    configuration: () => f.config,
    adoptPhysicalRuntime: vi.fn(),
    assertBeforeEnqueue: vi.fn(),
    assertBeforeDispatch: vi.fn(),
    assertModelSelection: vi.fn(),
    persistNativeCustody: vi.fn(),
    canClaimCommand: vi.fn(() => true),
  });
  mocks.connect.mockResolvedValue({
    definitions: [],
    displayName: (name: string) => name,
    call: vi.fn(),
    close: mocks.mcpClose,
  });
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.permissionHandler.mockReturnValue(vi.fn());
  const retained = vi
    .spyOn(CodexConversationStore.prototype, 'readArtifactRuntime')
    .mockReturnValue({
      runtime: f.physical,
      route: { kind: 'api', provider: 'selected-provider', model: 'original-model' },
    });
  const ensure = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
    .mockRejectedValue(Error('No resource creation during cold resume'));
  const verify = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'verifyKnowledgeRuntime')
    .mockResolvedValue({});
  const compile = vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  const query = await openCodexChat({ ...f.opts, resume: true, ownedOpenShell: owner });
  try {
    expect(ensure).not.toHaveBeenCalled();
    expect(mocks.conversationOptions).toMatchObject({
      storedBinding: f.binding,
      runtimeCwd: f.config.workdir,
    });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'next-model' }));
    expect(mocks.setArtifactRuntime).toHaveBeenLastCalledWith('bound-openshell', f.binding, {
      runtime: expect.objectContaining(f.physical),
      route: { kind: 'api', provider: 'selected-provider', model: 'original-model' },
    });
    expect(owner.adoptPhysicalRuntime).toHaveBeenLastCalledWith({
      runtime: f.physical,
      route: { kind: 'api', provider: 'selected-provider', model: 'original-model' },
    });
  } finally {
    query.close();
    retained.mockRestore();
    ensure.mockRestore();
    verify.mockRestore();
    compile.mockRestore();
    f.cleanup();
  }
});

it.each([{ tools: [] }, { tools: [{ id: 'mitzo:Read', version: 1 }] }])(
  'refuses a selected-tool profile before direct Codex startup: %j',
  async ({ tools }) => {
    await expect(
      openCodexChat({
        ...options(new AbortController()),
        agentProfile: { definition: { tools } } as never,
      }),
    ).rejects.toThrow('tool selection is not supported');
  },
);

it('carries the published selected surface and instructions through the owned Local Codex adapter', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owned-selected-codex-'));
  const definition = {
    name: 'Owned selected agent',
    role: 'agent',
    instructions: 'Use the published instructions.',
    expectedOutput: 'Evidence',
    acceptanceCriteria: ['Only selected effects'],
    modelPolicyRole: 'agent',
    tools: [{ id: 'mitzo:Read', version: 1 }],
  };
  const profile = {
    profileId: 'owned-agent',
    revision: 1,
    definition,
    contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
  };
  const f = ownedLocalOptions(root, profile);
  const { SessionRegistry } = await import('@mitzo/harness');
  const registry = new SessionRegistry();
  registry.register('owned-client', {
    ...f.opts.session,
    sessionId: 'owned-session',
    sessionAllowList: new Set<string>(),
    transport: { send: () => {}, isOpen: () => true },
  });
  f.opts.registry = registry;
  f.opts.session = registry.get('owned-client')!;
  mocks.connect.mockResolvedValue({
    definitions: [],
    displayName: (name: string) => name,
    close: mocks.mcpClose,
  });
  mocks.permissionHandler.mockImplementation(async (_name, input) => ({
    behavior: 'allow',
    updatedInput: input,
  }));
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  writeFileSync(join(root, 'selected.txt'), 'Owned selected result');
  const query = await openCodexChat(f.opts);
  try {
    expect(mocks.conversationOptions!.systemPrompt).toContain('Use the published instructions.');
    expect(
      (mocks.conversationOptions!.tools as { name: string }[]).map((tool) => tool.name),
    ).toEqual(['AskUserQuestion', 'Read', 'SearchSkills']);
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ content: string; isError: boolean }>;
    expect(
      await execute(
        'Read',
        { file_path: join(root, 'selected.txt') },
        new AbortController().signal,
        { turnId: 'turn', callId: 'call' },
      ),
    ).toMatchObject({ content: expect.stringContaining('Owned selected result'), isError: false });
    await expect(
      execute(
        'Write',
        { file_path: join(root, 'blocked.txt'), content: 'not selected' },
        new AbortController().signal,
        { turnId: 'turn', callId: 'blocked' },
      ),
    ).rejects.toThrow(/not selected/);
    expect(existsSync(join(root, 'blocked.txt'))).toBe(false);
  } finally {
    query.close();
    f.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('admits selected MCP through the actual owned Local Codex lifecycle and fences its effects after approval', async () => {
  const { ConfiguredToolCatalog } = await import('../configured-tool-catalog.js');
  const { SessionRegistry } = await import('@mitzo/harness');
  const actualMcp =
    await vi.importActual<typeof import('../codex-mcp-tools.js')>('../codex-mcp-tools.js');
  const root = mkdtempSync(join(tmpdir(), 'owned-selected-mcp-'));
  const catalog = new ConfiguredToolCatalog(':memory:');
  const sources = {
    selected: { command: 'offline-peer', librarySourceId: '11111111-1111-4111-8111-111111111111' },
  };
  const peerCall = vi.fn(async () => ({ content: [{ type: 'text', text: 'Owned MCP result' }] }));
  const peerClose = vi.fn(async () => {});
  const sourceOptions = {
    cwd: root,
    env: {},
    signal: new AbortController().signal,
    readSources: () => sources,
    assertRuntimeCurrent: () => {},
    connect: vi.fn(async () => ({
      listTools: async () => ({ tools: [{ name: 'search', inputSchema: { type: 'object' } }] }),
      callTool: peerCall,
      close: peerClose,
    })),
  };
  let f: ReturnType<typeof ownedLocalOptions> | undefined;
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  mocks.connect.mockImplementation(actualMcp.connectCodexMcpTools);
  try {
    const entry = (await catalog.refresh(sourceOptions))[0];
    peerClose.mockClear();
    sourceOptions.connect.mockClear();
    const definition = {
      name: 'Owned source',
      role: 'agent',
      instructions: 'Use the selected source.',
      expectedOutput: 'Evidence',
      acceptanceCriteria: ['Original owner only'],
      modelPolicyRole: 'agent',
      tools: [catalog.reference(entry)],
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    f = ownedLocalOptions(root, profile);
    const registry = new SessionRegistry();
    registry.register('owned-client', {
      ...f.opts.session,
      sessionId: 'owned-session',
      sessionAllowList: new Set<string>(),
      transport: { send: () => {}, isOpen: () => true },
    });
    f.opts.session = registry.get('owned-client')!;
    f.opts.registry = registry;
    f.opts.configuredSourceEnv = {};
    f.opts.configuredTools = { catalog, ...sourceOptions };
    f.opts.mcpServers = sources;
    mocks.connect.mockImplementation(actualMcp.connectCodexMcpTools);
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.permissionHandler.mockImplementation(async (_name, input) => ({
      behavior: 'allow',
      updatedInput: input,
    }));
    query = await openCodexChat(f.opts);
    const definitions = mocks.conversationOptions!.tools as { name: string }[];
    expect(definitions.map(({ name }) => name).sort()).toEqual([
      'AskUserQuestion',
      'DescribeIntegrationTool',
      'InvokeIntegrationTool',
      'ListIntegrationTools',
      'ReadToolOutput',
    ]);
    expect(sourceOptions.connect).not.toHaveBeenCalled();
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ isError: boolean; content: string }>;
    const list = JSON.parse(
      (
        await execute('ListIntegrationTools', {}, new AbortController().signal, {
          turnId: 'turn',
          callId: 'list',
        })
      ).content,
    );
    expect(list.tools).toHaveLength(2);
    expect(list.tools[1]).toMatchObject({ toolId: 'ReadToolOutput' });
    const wire = list.tools[0].toolId;
    const detail = JSON.parse(
      (
        await execute('DescribeIntegrationTool', { toolId: wire }, new AbortController().signal, {
          turnId: 'turn',
          callId: 'describe',
        })
      ).content,
    );
    expect(peerCall).not.toHaveBeenCalled();
    // A retained result from the same pinned source can reconnect lazily. Its
    // original tool's policy must remain current across that asynchronous work.
    let releaseDiscovery!: () => void;
    const listing = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseDiscovery = resolve;
      });
      return { tools: [{ name: 'search', inputSchema: { type: 'object' } }] };
    });
    sourceOptions.connect.mockImplementationOnce(async () => ({
      listTools: listing,
      callTool: peerCall,
      close: peerClose,
    }));
    mocks.readToolOutput.mockReturnValue({
      toolName: wire,
      content: 'retained source evidence',
      sourceScope: actualMcp.mcpToolOutputScope(sources.selected, sourceOptions, {
        name: 'search',
        inputSchema: { type: 'object' },
      }),
    });
    const retainedContext = {
      turnId: 'turn',
      callId: 'retained-reconnect',
      assertCurrentSync: vi.fn(),
      registerResponseFence: vi.fn(),
    };
    const readRetained = () =>
      execute(
        'ReadToolOutput',
        { outputId: '22222222-2222-4222-8222-222222222222' },
        new AbortController().signal,
        retainedContext,
      );
    const pendingRetained = readRetained();
    await vi.waitFor(() => expect(listing).toHaveBeenCalledOnce());
    f.opts.session.activeSkillPolicy = new Set(['ReadToolOutput']);
    releaseDiscovery();
    await expect(pendingRetained).rejects.toThrow('permission_denied');
    expect(peerCall).not.toHaveBeenCalled();
    f.opts.session.activeSkillPolicy = null;
    expect(JSON.parse((await readRetained()).content).content).toBe('retained source evidence');
    // Codex retires the invocation before the transport runs response fences.
    // Policy remains enforceable after that normal lifecycle transition.
    retainedContext.assertCurrentSync.mockImplementation(() => {
      throw Error('Original native tool callback is no longer current');
    });
    expect(retainedContext.registerResponseFence.mock.calls.at(-1)![0]).not.toThrow();
    f.opts.session.activeSkillPolicy = new Set(['ReadToolOutput']);
    expect(retainedContext.registerResponseFence.mock.calls.at(-1)![0]).toThrow(
      'permission_denied',
    );
    f.opts.session.activeSkillPolicy = null;
    const call = () =>
      execute(
        'InvokeIntegrationTool',
        { toolId: wire, catalogRevision: detail.catalogRevision, arguments: {} },
        new AbortController().signal,
        { turnId: 'turn', callId: 'call' },
      );
    expect(await call()).toMatchObject({ content: 'Owned MCP result', isError: false });
    const nativeHooks = await import('../native-hooks.js');
    const hook = vi.spyOn(nativeHooks.NativeHooks.prototype, 'run');
    const fullOutput = 'record '.repeat(12000) + 'needle-at-end';
    const outputId = '22222222-2222-4222-8222-222222222222';
    mocks.retainToolOutput.mockReturnValueOnce(outputId);
    peerCall.mockResolvedValueOnce({ content: [{ type: 'text', text: fullOutput }] });
    const preview = JSON.parse((await call()).content);
    expect(hook).toHaveBeenCalledWith(
      'PostToolUse',
      expect.objectContaining({ tool_response: fullOutput }),
      expect.any(AbortSignal),
    );
    expect(preview).toMatchObject({ outputId, complete: false });
    expect(mocks.retainToolOutput).toHaveBeenLastCalledWith(
      'owned-session',
      f.opts.binding,
      wire,
      fullOutput,
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );
    const sourceScope = mocks.retainToolOutput.mock.calls.at(-1)![4];
    mocks.readToolOutput.mockReturnValue({ toolName: wire, sourceScope, content: fullOutput });
    const readOutput = () =>
      execute(
        'ReadToolOutput',
        { outputId, query: 'needle-at-end' },
        new AbortController().signal,
        { turnId: 'turn', callId: 'output-read' },
      );
    expect(JSON.parse((await readOutput()).content)).toMatchObject({
      content: 'needle-at-end',
      nextOffset: null,
    });
    mocks.readToolOutput.mockReturnValueOnce({
      toolName: wire,
      sourceScope: '0'.repeat(64),
      content: fullOutput,
    });
    await expect(readOutput()).rejects.toThrow('stale_owner');
    peerCall.mockRejectedValueOnce(Error('Bearer sk-private in /private/peer'));
    const failure = await call();
    expect(failure.isError).toBe(true);
    expect(JSON.parse(failure.content).error).toBe('internal_failure');
    expect(failure.content).not.toContain('sk-private');
    const selectedSource = sources.selected as typeof sources.selected & { args?: string[] };
    selectedSource.args = ['changed-source'];
    await expect(readOutput()).rejects.toThrow(/configuration changed/);
    delete selectedSource.args;

    peerCall.mockClear();
    const lease = f.lease;
    mocks.permissionHandler.mockImplementationOnce(async (_name, input) => {
      vi.mocked(lease.assertCurrentSync).mockImplementation(() => {
        throw Error('Original owner revoked');
      });
      return { behavior: 'allow', updatedInput: input };
    });
    await expect(call()).rejects.toThrow('stale_owner');
    await expect(readOutput()).rejects.toThrow();
    expect(peerCall).not.toHaveBeenCalled();
  } finally {
    query?.close();
    f?.eventStore.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  }
  expect(peerClose).toHaveBeenCalledOnce();
});

it('closes both MCP discovery peers when the real owned admission rejects fixture lease currentness', async () => {
  vi.clearAllMocks();
  mocks.conversationOptions = undefined;
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  const actual =
    await vi.importActual<typeof import('../codex-mcp-tools.js')>('../codex-mcp-tools.js');
  const nativeHooks = await import('../native-hooks.js');
  const { SessionRegistry } = await import('@mitzo/harness');
  const root = mkdtempSync(join(tmpdir(), 'owned-parallel-mcp-currentness-'));
  const f = ownedLocalOptions(root);
  const registry = new SessionRegistry();
  registry.register('owned-client', {
    ...f.opts.session,
    sessionId: 'owned-session',
    sessionAllowList: new Set<string>(),
    transport: { send: () => {}, isOpen: () => true },
  });
  f.opts.registry = registry;
  f.opts.session = registry.get('owned-client')!;
  f.opts.mcpServers = {
    first: { command: 'offline-first', args: [] },
    second: { command: 'offline-second', args: [] },
  };
  const dispose = vi.fn();
  const originalFactory = nativeHooks.createNativeHooks;
  const factory = vi.spyOn(nativeHooks, 'createNativeHooks').mockImplementationOnce((...args) => {
    const acquired = originalFactory(...args);
    return {
      ...acquired,
      dispose: () => {
        dispose();
        acquired.dispose();
      },
    };
  });
  let entered = 0;
  let enterBoth!: () => void;
  let release!: () => void;
  const bothEntered = new Promise<void>((resolve) => {
    enterBoth = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const peers = [0, 1].map(() => ({
    listTools: vi.fn(async () => {
      if (++entered === 2) enterBoth();
      await gate;
      return { tools: [] };
    }),
    callTool: vi.fn(),
    close: vi.fn(async () => {}),
  }));
  let nextPeer = 0;
  const connect = vi.fn(async () => peers[nextPeer++]);
  const previousConnect = mocks.connect.getMockImplementation();
  mocks.connect.mockImplementation(
    (
      configs: Parameters<typeof actual.connectCodexMcpTools>[0],
      options: Parameters<typeof actual.connectCodexMcpTools>[1],
    ) => actual.connectCodexMcpTools(configs, { ...options, connect }),
  );
  const published = vi.fn();
  const opening = openCodexChat(f.opts).then((query) => {
    published(query);
    return query;
  });
  try {
    await Promise.race([
      bothEntered,
      opening.then(() => {
        throw Error('Owned adapter published before held MCP discovery completed');
      }),
    ]);
    expect(f.ownedLocal).toBeInstanceOf(OwnedLocalCodexChatAdmission);
    expect(connect).toHaveBeenCalledTimes(2);
    for (const peer of peers) expect(peer.listTools).toHaveBeenCalledOnce();
    const checksBeforeRevocation = vi.mocked(f.lease.assertCurrentSync).mock.calls.length;
    // The real sealed admission must propagate failure of its fixture lease.
    // This seam is mocked; it does not simulate a real account or login mutation.
    vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
      throw Error('Original fixture lease is no longer current');
    });
    release();
    await expect(opening).rejects.toThrow('MCP initialization failed');
    expect(vi.mocked(f.lease.assertCurrentSync).mock.calls.length).toBeGreaterThan(
      checksBeforeRevocation,
    );
    expect(connect).toHaveBeenCalledTimes(2);
    for (const peer of peers) {
      expect(peer.close).toHaveBeenCalledOnce();
      expect(peer.callTool).not.toHaveBeenCalled();
    }
    expect(published).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(f.eventStore.getOrdinaryLocalCommandAdmission('owned-command')?.state).toBe('uncertain');
  } finally {
    release();
    const query = await opening.catch(() => undefined);
    query?.close();
    factory.mockRestore();
    mocks.connect.mockReset();
    if (previousConnect) mocks.connect.mockImplementation(previousConnect);
    f.ownedLocal.close();
    registry.dispose();
    f.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('disposes acquired hooks when the owned admission is revoked before configured source launch', async () => {
  vi.clearAllMocks();
  const nativeHooks = await import('../native-hooks.js');
  const root = mkdtempSync(join(tmpdir(), 'owned-revoked-hooks-'));
  const f = ownedLocalOptions(root);
  const dispose = vi.fn();
  const originalFactory = nativeHooks.createNativeHooks;
  const factory = vi.spyOn(nativeHooks, 'createNativeHooks').mockImplementationOnce((...args) => {
    const acquired = originalFactory(...args);
    vi.mocked(f.lease.assertCurrent).mockRejectedValue(Error('Owned admission revoked'));
    return {
      ...acquired,
      dispose: () => {
        dispose();
        acquired.dispose();
      },
    };
  });
  try {
    await expect(openCodexChat(f.opts)).rejects.toThrow('Owned local Codex chat unavailable');
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  } finally {
    factory.mockRestore();
    f.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'exposes exact slice allocation to a retained owned local lead and fences approval and owner changes (explicit selection=%s)',
  async (explicit) => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const definition = {
      name: 'Selected native lead',
      role: 'agent' as const,
      instructions: 'Delegate the exact selected child.',
      expectedOutput: 'Retained worker receipt',
      acceptanceCriteria: ['Explicit child only'],
      modelPolicyRole: 'agent' as const,
      tools: [{ id: 'mitzo:TelosStartSlice', version: 1 }],
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    const f = ownedLocalOptions('/tmp', explicit ? profile : undefined);
    retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
      version: 1,
      itemId: 'outcome',
      role: 'lead',
      brief: {
        revision: 'r1',
        text: 'Reviewed lead brief',
        sha256: createHash('sha256').update('Reviewed lead brief').digest('hex'),
      },
      parentCriteria: [],
      overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
      sources: [],
      artifacts: [],
    });
    let ownerId = 'lead-client';
    f.opts.registry = {
      findBySessionId: () => ({ clientId: ownerId, session: f.opts.session }),
      get: () => f.opts.session,
    } as never;
    const chat = await openCodexChat(f.opts);
    try {
      expect(mocks.conversationOptions?.tools).toContainEqual(
        expect.objectContaining({ name: 'TelosStartSlice' }),
      );
      const prompt = mocks.conversationOptions!.systemPrompt!;
      expect(prompt).toContain('propose Telos');
      expect(prompt).toContain('outcome -> feature items -> session-sized slices');
      expect(prompt).toContain('one dedicated working session');
      expect(prompt).toContain('merge-queue orchestrator');
      expect(prompt.split('## Telos work planning')).toHaveLength(2);
      const execute = mocks.conversationOptions!.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ content: string; isError: boolean }>;
      const input = {
        requestId: 'start-request',
        childItemId: 'slice-one',
        mode: 'start',
        predecessorAttemptId: null,
      };
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
      expect(await execute('TelosStartSlice', input, new AbortController().signal)).toEqual({
        content: 'Denied',
        isError: true,
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.permissionHandler).toHaveBeenCalledWith(
        'TelosStartSlice',
        input,
        expect.objectContaining({ allowSessionGrant: true }),
      );
      const policy = mocks.permissionHandler.mock.calls.at(-1)![2];
      expect(policy).not.toHaveProperty('forcePrompt');
      expect(policy).not.toHaveProperty('title');
      const receipt = {
        version: 1,
        state: 'chat_ready',
        execution: 'not_started',
        workerConversationId: 'worker',
        workerPath: '/chat/worker',
        itemPath: '/todos/slice-one',
        leadPath: '/chat/owned-session',
        attempt: {
          version: 1,
          requestId: 'start-request',
          attemptId: 'attempt',
          predecessorAttemptId: null,
          leadConversationId: 'owned-session',
          childItemId: 'slice-one',
          contextSnapshotId: 'source',
          state: 'chat_ready',
          workerConversationId: 'worker',
          allocationReceiptId: 'allocation',
          executionTaskId: 'task',
          accountingGoalId: null,
          turnCommandId: null,
        },
      };
      fetch.mockResolvedValue(new Response(JSON.stringify(receipt)));
      mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: input });
      const result = await execute('TelosStartSlice', input, new AbortController().signal);
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.content)).toEqual(receipt);
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/internal/telos/work/delegate'),
        expect.objectContaining({
          body: JSON.stringify({ clientId: 'lead-client', sessionId: 'owned-session', input }),
        }),
      );
      fetch.mockClear();
      mocks.permissionHandler.mockImplementationOnce(async () => {
        ownerId = 'replacement-client';
        return { behavior: 'allow', updatedInput: input };
      });
      await expect(execute('TelosStartSlice', input, new AbortController().signal)).rejects.toThrow(
        /owner changed/,
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      chat.close();
      f.eventStore.close();
    }
  },
);

it.each(['worker', 'advisor'] as const)(
  'explicit slice selection grants no delegation to a retained %s',
  async (role) => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const definition = {
      name: 'Selected nonlead',
      role: 'agent' as const,
      instructions: 'Use only current authority.',
      expectedOutput: 'Evidence',
      acceptanceCriteria: ['No unassigned delegation'],
      modelPolicyRole: 'agent' as const,
      tools: [{ id: 'mitzo:TelosStartSlice', version: 1 }],
    };
    const f = ownedLocalOptions('/tmp', {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    });
    retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
      version: 1,
      itemId: 'outcome',
      role,
      ...(role === 'worker' ? { leadConversationId: 'current-retained-lead' } : {}),
      brief: {
        revision: 'r1',
        text: 'Existing role',
        sha256: createHash('sha256').update('Existing role').digest('hex'),
      },
      parentCriteria: [],
      overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
      sources: [],
      artifacts: [],
    });
    f.opts.registry = {
      findBySessionId: () => ({ clientId: 'nonlead', session: f.opts.session }),
      get: () => f.opts.session,
    } as never;
    const chat = await openCodexChat(f.opts);
    try {
      expect(
        (mocks.conversationOptions!.tools as Array<{ name: string }>).some(
          (tool) => tool.name === 'TelosStartSlice',
        ),
      ).toBe(false);
      const execute = mocks.conversationOptions!.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<unknown>;
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      mocks.permissionHandler.mockClear();
      await expect(
        execute(
          'TelosStartSlice',
          {
            requestId: 'unassigned',
            childItemId: 'slice-one',
            mode: 'start',
            predecessorAttemptId: null,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/unavailable/);
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.permissionHandler).not.toHaveBeenCalled();
    } finally {
      chat.close();
      f.eventStore.close();
    }
  },
);

it('supplements retained native startup context with the current canonical feature assignment', async () => {
  const { createTelosCanonicalData } = await import('./fixtures/telos-canonical-advisor.js');
  const { TelosWorkStore } = await import('../telos-work-store.js');
  const { TelosItemStore } = await import('../telos-item-store.js');
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const canonical = createTelosCanonicalData();
  const work = new TelosWorkStore(canonical.dbPath, { ordinaryConversation: () => true });
  const items = new TelosItemStore(canonical.dbPath);
  const f = ownedLocalOptions('/tmp');
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    items.editGuarded(
      {
        itemId: 'studio',
        requestId: 'classify-startup',
        expectedRevision: items.read('studio').revision,
        workLevel: 'feature',
        note: 'Canonical feature',
      },
      'planning',
      () => {},
    );
    work.execute(
      {
        operation: 'setup_role',
        requestId: 'lead-startup',
        itemId: 'studio',
        role: 'lead',
        conversationId: f.opts.conversationId,
        expectedAssignmentRevision: 0,
        expectedRevision: work.read('studio', canonical.actor).revision,
      },
      canonical.actor,
    );
    const text = 'Original reviewed outcome context';
    retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
      version: 1,
      itemId: 'studio',
      itemKind: 'coordinator',
      role: 'lead',
      brief: {
        revision: 'original',
        text,
        sha256: createHash('sha256').update(text).digest('hex'),
      },
      parentCriteria: [],
      overallGoal: { itemId: 'studio', revision: 'original', text },
      sources: [],
      artifacts: [],
    });
    vi.stubEnv('TELOS_DB_PATH', canonical.dbPath);
    chat = await openCodexChat(f.opts);
    const prompt = mocks.conversationOptions!.systemPrompt!;
    expect(prompt).toContain('## Current Telos coordination');
    expect(prompt).toContain('"workLevel":"feature"');
    expect(prompt).toContain('"assignment":"current"');
    expect(prompt).toContain('Missing evidence never proves work has not started');
  } finally {
    chat?.close();
    f.eventStore.close();
    work.close();
    items.close();
    canonical.close();
  }
});

it('exposes slice allocation to a retained OpenShell lead without enabling selected profile tool routes', async () => {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  const store = new EventStore(':memory:');
  const binding = {
    accountId: 'lead',
    accountLabel: 'Lead',
    provider: 'openai-codex' as const,
    profileRevision: 'r1',
    model: 'offline-fixture',
  };
  store.upsertSession({ sessionId: 'lead-session', accountBinding: binding });
  retainTelosWorkRoleContext(store, 'lead-session', binding, {
    version: 1,
    itemId: 'outcome',
    role: 'lead',
    brief: {
      revision: 'r1',
      text: 'Brief',
      sha256: createHash('sha256').update('Brief').digest('hex'),
    },
    parentCriteria: [],
    overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
    sources: [],
    artifacts: [],
  });
  const base = options(new AbortController());
  const chat = await openCodexChat({
    ...base,
    eventStore: store,
    conversationId: 'lead-session',
    binding,
    contributorGuidance: store
      .getSessionEvents('lead-session')
      .find((event) => event.type === 'telos_work_role_context')!.payload.guidance as string,
  });
  expect(mocks.conversationOptions?.tools).toContainEqual(
    expect.objectContaining({ name: 'TelosStartSlice' }),
  );
  expect(mocks.conversationOptions?.systemPrompt).toContain('propose Telos');
  expect(mocks.conversationOptions?.systemPrompt).toContain('coordination_unavailable');
  expect(mocks.conversationOptions?.systemPrompt?.split('## Telos work planning')).toHaveLength(2);
  chat.close();
  store.close();
});

async function openWorkerToolFixture(
  role: 'worker' | 'lead' = 'worker',
  context = true,
  guarded = true,
  owned = true,
) {
  vi.clearAllMocks();
  vi.stubEnv('MITZO_OPENSHELL_SANDBOX_NAME', 'sandbox');
  const store = new EventStore(':memory:');
  const ownedFixture = owned ? ownedOpenShellAdapterFixture() : undefined;
  const binding = (ownedFixture?.binding ?? {
    accountId: 'worker',
    accountLabel: 'Worker',
    provider: 'openai-codex' as const,
    profileRevision: 'r1',
    model: 'offline-fixture',
  }) as Parameters<typeof retainTelosWorkRoleContext>[2];
  store.upsertSession({ sessionId: 'worker-session', accountBinding: binding });
  retainTelosWorkRoleContext(store, 'worker-session', binding, {
    version: 1,
    itemId: 'slice',
    role,
    ...(role === 'worker' ? { leadConversationId: 'lead' } : {}),
    brief: {
      revision: 'r1',
      text: 'Exact slice',
      sha256: createHash('sha256').update('Exact slice').digest('hex'),
    },
    parentCriteria: [],
    overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
    sources: [],
    artifacts: [],
  });
  const opts = ownedFixture?.opts ?? options(new AbortController());
  opts.session.taskContext = context ? { currentTaskId: 'exact-task', goalId: 'exact-task' } : null;
  let clientId = 'worker-client';
  const proof = vi.fn(() => {});
  const restore: Array<() => void> = [];
  let owner: Parameters<typeof openCodexChat>[0]['ownedOpenShell'];
  if (ownedFixture) {
    const { OwnedOpenShellCodexChatAdmission } =
      await import('../owned-openshell-codex-chat-admission.js');
    owner = Object.assign(Object.create(OwnedOpenShellCodexChatAdmission.prototype), {
      assertOptions: vi.fn(),
      assertCurrent: vi.fn(async () => {}),
      assertCurrentSync: vi.fn(),
      configuration: () => ownedFixture.config,
      adoptPhysicalRuntime: vi.fn(),
      assertBeforeEnqueue: vi.fn(),
      assertBeforeDispatch: vi.fn(),
      assertModelSelection: vi.fn(),
      persistNativeCustody: vi.fn(),
      canClaimCommand: vi.fn(() => false),
    });
    const { CodexConversationStore } = await import('../codex-conversation-store.js');
    const retained = vi
      .spyOn(CodexConversationStore.prototype, 'readArtifactRuntime')
      .mockReturnValue({
        runtime: ownedFixture.physical,
        route: { kind: 'api', provider: 'selected-provider', model: binding.model },
      });
    const ensure = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
      .mockResolvedValue(ownedFixture.physical);
    const verify = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'verifyKnowledgeRuntime')
      .mockResolvedValue({});
    const compile = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'compileContext')
      .mockResolvedValue({
        type: 'boot_context',
        scope: 'sandbox',
        sourceCount: 0,
        tokenCount: 0,
        tokenBudget: 12000,
        sources: [],
        included: [],
        trimmed: [],
        fullMarkdown: '',
      });
    restore.push(
      () => retained.mockRestore(),
      () => ensure.mockRestore(),
      () => verify.mockRestore(),
      () => compile.mockRestore(),
    );
  }
  const chat = await openCodexChat({
    ...opts,
    eventStore: store,
    conversationId: 'worker-session',
    binding,
    registry: {
      findBySessionId: () => ({ clientId, session: opts.session }),
      get: () => opts.session,
    } as never,
    contributorGuidance: store
      .getSessionEvents('worker-session')
      .find((event) => event.type === 'telos_work_role_context')!.payload.guidance as string,
    ...(guarded ? { assertAgentContextAuthorization: proof } : {}),
    ...(owner ? { ownedOpenShell: owner } : {}),
  });
  return {
    opts,
    proof,
    config: mocks.conversationOptions!,
    replaceOwner() {
      clientId = 'replacement';
    },
    close() {
      chat.close();
      store.close();
      restore.forEach((reset) => reset());
      ownedFixture?.cleanup();
    },
  };
}

it('gives mapped OpenShell workers exact task tools and forwards their saved result through ordinary permissions', async () => {
  const f = await openWorkerToolFixture();
  try {
    const names = (f.config.tools as Array<{ name: string }>).map((tool) => tool.name);
    for (const suffix of ['TaskStatus', 'TaskComplete', 'TaskBlock', 'TaskArtifact'])
      expect(names).toContain(`mcp__task-board__${suffix}`);
    expect(names).not.toContain('mcp__task-board__TaskSet');
    expect(names).not.toContain('TelosStartSlice');
    const execute = f.config.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<{ content: string; isError: boolean }>;
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ result: 'Task "Slice" marked as pending_review — awaiting approval.' }),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'allow',
      updatedInput: { summary: 'Saved evidence' },
    });
    const before = f.proof.mock.calls.length;
    expect(
      await execute(
        'mcp__task-board__TaskComplete',
        { summary: 'Saved evidence' },
        new AbortController().signal,
      ),
    ).toEqual({
      content: 'Task "Slice" marked as pending_review — awaiting approval.',
      isError: false,
    });
    expect(f.proof.mock.calls.length).toBeGreaterThan(before);
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'mcp__task-board__TaskComplete',
      { summary: 'Saved evidence' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/internal/task-tools/complete'),
      expect.objectContaining({
        body: JSON.stringify({ summary: 'Saved evidence' }),
        headers: expect.objectContaining({
          'X-Client-Id': 'worker-client',
          'X-Task-Session-Id': 'worker-session',
          'X-Task-Id': 'exact-task',
        }),
      }),
    );
    fetch.mockClear();
    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    expect(
      (
        await execute(
          'mcp__task-board__TaskBlock',
          { reason: 'Needs approval' },
          new AbortController().signal,
        )
      ).isError,
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    mocks.permissionHandler.mockImplementationOnce(async () => {
      f.opts.session.taskContext = { currentTaskId: 'other-task', goalId: 'other-task' };
      return { behavior: 'allow', updatedInput: { summary: 'Saved evidence' } };
    });
    await expect(
      execute(
        'mcp__task-board__TaskComplete',
        { summary: 'Saved evidence' },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/task.*scope|context.*changed/i);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it.each([
  ['lead', true, true, true],
  ['worker', false, true, true],
  ['worker', true, false, true],
  ['worker', true, true, false],
] as const)(
  'withholds OpenShell task adapters without exact worker role/context/proof/owner: %s %s %s %s',
  async (role, context, proof, owned) => {
    const f = await openWorkerToolFixture(role, context, proof, owned);
    try {
      const names = (f.config.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(names.some((name) => name.startsWith('mcp__task-board__'))).toBe(false);
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const execute = f.config.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ isError: boolean }>;
      expect(
        (await execute('mcp__task-board__TaskStatus', {}, new AbortController().signal)).isError,
      ).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  },
);

it('keeps explicit owned lead tool selection authoritative over S5 helpers and ambient task MCP servers', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({
    definitions: [],
    displayName: (name: string) => name,
    close: mocks.mcpClose,
  });
  const definition = {
    name: 'Selected lead',
    role: 'agent' as const,
    instructions: 'Plan within the selected tools.',
    expectedOutput: 'Evidence',
    acceptanceCriteria: ['Selected effects only'],
    modelPolicyRole: 'agent' as const,
    tools: [{ id: 'mitzo:Read', version: 1 }],
  };
  const profile = {
    profileId: 'owned-agent',
    revision: 1,
    definition,
    contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
  };
  const f = ownedLocalOptions('/tmp', profile);
  retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
    version: 1,
    itemId: 'outcome',
    role: 'lead',
    brief: {
      revision: 'r1',
      text: 'Lead',
      sha256: createHash('sha256').update('Lead').digest('hex'),
    },
    parentCriteria: [],
    overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
    sources: [],
    artifacts: [],
  });
  f.opts.mcpServers = {
    'task-board': { command: 'offline-task-board', args: [] },
    telos: { command: 'offline-telos', args: [] },
  };
  f.opts.registry = {
    findBySessionId: () => ({ clientId: 'selected-lead', session: f.opts.session }),
    get: () => f.opts.session,
  } as never;
  const query = await openCodexChat(f.opts);
  try {
    expect(
      (mocks.conversationOptions!.tools as Array<{ name: string }>).map((tool) => tool.name),
    ).toEqual(['AskUserQuestion', 'Read', 'SearchSkills']);
    expect(mocks.connect).toHaveBeenCalledWith({}, expect.anything());
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>;
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    mocks.permissionHandler.mockClear();
    for (const name of [
      'TelosStartSlice',
      'TelosWorkControl',
      'mcp__task-board__TaskComplete',
      'mcp__telos__TelosStartSlice',
    ])
      await expect(execute(name, {}, new AbortController().signal)).rejects.toThrow(/not selected/);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.permissionHandler).not.toHaveBeenCalled();
  } finally {
    query.close();
    f.eventStore.close();
  }
});
it('routes qualified owned Codex task provider calls to durable review proposals without saving tasks', async () => {
  const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
  const { default: Database } = await import('better-sqlite3');
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const root = mkdtempSync(join(tmpdir(), 'owned-codex-task-route-'));
  vi.stubEnv('REPO_PATH', root);
  const f = ownedLocalOptions(root);
  f.opts.session.sessionId = 'owned-session';
  f.opts.registry = {
    findBySessionId: () => ({ clientId: 'owned-task-client', session: f.opts.session }),
    get: () => f.opts.session,
  } as never;
  const release = bindAgentLibraryTransport('owned-task-client', {
    id: 'owned-task-login',
    expiresAt: Date.now() + 60000,
  });
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    const config = mocks.conversationOptions!;
    expect((config.tools as Array<{ name: string }>).map(({ name }) => name)).toEqual(
      expect.arrayContaining(['AgentReadTasks', 'AgentProposeTask']),
    );
    const execute = config.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ content: string; isError: boolean }>;
    const input = {
      taskId: 'owned-daily',
      expectedRevision: 0,
      definition: {
        name: 'Owned daily',
        objective: '',
        profile: { profileId: 'trace', revision: 3, contentHash: 'a'.repeat(64) },
        execution: null,
        workspace: null,
        schedule: null,
        notificationPolicy: 'results',
        outputPolicy: 'session',
      },
    };
    const context = { turnId: 'owned-provider-turn', callId: 'owned-provider-call' };
    const signal = new AbortController().signal;
    const first = await execute('AgentProposeTask', input, signal, context);
    expect(first).toMatchObject({ isError: false });
    expect(JSON.parse(first.content)).toMatchObject({
      status: 'awaiting_user_review',
      taskId: 'owned-daily',
      expectedRevision: 0,
    });
    expect(await execute('AgentProposeTask', input, signal, context)).toEqual(first);
    const db = new Database(join(root, '.mitzo', 'events.db'), { readonly: true });
    try {
      expect(
        db
          .prepare("SELECT idempotency_key FROM symposium_profile_proposals WHERE kind='task'")
          .all(),
      ).toEqual([
        {
          idempotency_key: createHash('sha256')
            .update(JSON.stringify(['task', 'owned-session', context.turnId, context.callId]))
            .digest('hex'),
        },
      ]);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'agent_task_%'").all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
    expect(f.lease.assertCurrent).toHaveBeenCalled();
    expect(f.lease.assertCurrentSync).toHaveBeenCalled();
  } finally {
    chat?.close();
    release();
    f.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'composes the published task selection with the qualified owned Codex surface (selected=%s)',
  async (selected) => {
    const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
    const { SessionRegistry } = await import('@mitzo/harness');
    const root = mkdtempSync(join(tmpdir(), 'owned-selected-builder-tasks-'));
    vi.stubEnv('REPO_PATH', root);
    const definition = {
      name: 'Task author',
      role: 'agent',
      instructions: 'Propose reviewed task definitions only.',
      expectedOutput: 'A task proposal',
      acceptanceCriteria: ['No task saved'],
      modelPolicyRole: 'agent',
      tools: selected
        ? [
            { id: 'mitzo:AgentReadTasks', version: 1 },
            { id: 'mitzo:AgentProposeTask', version: 1 },
          ]
        : [],
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    const f = ownedLocalOptions(root, profile);
    const registry = new SessionRegistry();
    registry.register('selected-task-client', {
      ...f.opts.session,
      sessionId: 'owned-session',
      sessionAllowList: new Set(),
      transport: { send() {}, isOpen: () => true },
    });
    f.opts.session = registry.get('selected-task-client')!;
    f.opts.registry = registry;
    mocks.connect.mockResolvedValue({
      definitions: [],
      displayName: (name: string) => name,
      close: mocks.mcpClose,
    });
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    const release = bindAgentLibraryTransport('selected-task-client', {
      id: 'selected-task-login',
      expiresAt: Date.now() + 60000,
    });
    let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      query = await openCodexChat(f.opts);
      const config = mocks.conversationOptions!;
      expect((config.tools as { name: string }[]).map(({ name }) => name).sort()).toEqual(
        (selected
          ? [
              'AskUserQuestion',
              'AgentReadTasks',
              'AgentProposeTask',
              'DescribeIntegrationTool',
              'InvokeIntegrationTool',
              'ListIntegrationTools',
            ]
          : ['AskUserQuestion']
        ).sort(),
      );
      const execute = config.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
        context: { turnId: string; callId: string },
      ) => Promise<{ content: string; isError: boolean }>;
      const input = {
        taskId: 'selected-task',
        expectedRevision: 0,
        definition: {
          name: 'Selected task',
          objective: '',
          profile: { profileId: 'reviewer', revision: 3, contentHash: 'a'.repeat(64) },
          execution: null,
          workspace: null,
          schedule: null,
          notificationPolicy: 'results',
          outputPolicy: 'session',
        },
      };
      vi.mocked(f.lease.assertCurrent).mockClear();
      const call = () =>
        execute('AgentProposeTask', input, new AbortController().signal, {
          turnId: 'verified-turn',
          callId: 'verified-call',
        });
      if (!selected) {
        await expect(call()).rejects.toThrow(/not selected/);
        expect(f.lease.assertCurrent).not.toHaveBeenCalled();
        expect(existsSync(join(root, '.mitzo', 'events.db'))).toBe(false);
      } else {
        const first = await call();
        expect(first.isError).toBe(false);
        expect(JSON.parse(first.content)).toMatchObject({
          status: 'awaiting_user_review',
          taskId: 'selected-task',
          expectedRevision: 0,
        });
        expect(await call()).toEqual(first);
        const store = new SymposiumProfileProposalStore(join(root, '.mitzo', 'events.db'));
        try {
          expect(store.listTaskProposals('user', 'owned-session')).toHaveLength(1);
        } finally {
          store.close();
        }
        await expect(
          execute('Read', { file_path: 'excluded' }, new AbortController().signal, {
            turnId: 'verified-turn',
            callId: 'excluded',
          }),
        ).rejects.toThrow(/not selected/);
      }
    } finally {
      query?.close();
      release();
      registry.dispose();
      f.eventStore.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('CT10/CT12: fences a newly queued or dispatching work command separately from an active turn context', async () => {
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  let current = true;
  const guard = vi.fn(() => {
    if (!current) throw Error('Reviewed work admission changed');
  });
  const context = vi.fn();
  const dispatch = vi.spyOn(f.ownedLocal, 'assertBeforeDispatch');
  try {
    const query = await openCodexChat({
      ...f.opts,
      assertAgentContextAuthorization: context,
      assertWorkTurnAdmission: guard,
    });
    const callbacks = mocks.conversationOptions!;
    current = false;
    expect(() => (callbacks.beforeEnqueue as (input: unknown) => void)({})).toThrow(
      'work admission changed',
    );
    expect(() => (callbacks.onProviderDispatch as (id: string) => void)('owned-command')).toThrow(
      'work admission changed',
    );
    expect(dispatch).not.toHaveBeenCalled();
    // Active-turn context authorization is independent of later brief saves.
    await (callbacks.prepareAgentContext as (signal: AbortSignal) => Promise<void>)(
      new AbortController().signal,
    );
    current = true;
    query.close();
  } finally {
    f.eventStore.close();
  }
});

it.each([false, true])(
  'CT12: a retained ordinary lead gets the scoped control tool with unchanged-input approval and current-owner checks (explicit selection=%s)',
  async (explicit) => {
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    const definition = {
      name: 'Selected control lead',
      role: 'agent' as const,
      instructions: 'Use current scoped coordination only.',
      expectedOutput: 'Scoped receipt',
      acceptanceCriteria: ['Exact scope'],
      modelPolicyRole: 'agent' as const,
      tools: [{ id: 'mitzo:TelosWorkControl', version: 1 }],
    };
    const f = ownedLocalOptions(
      '/tmp',
      explicit
        ? {
            profileId: 'owned-agent',
            revision: 1,
            definition,
            contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
          }
        : undefined,
    );
    retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
      version: 1,
      itemId: 'outcome',
      role: 'lead',
      brief: {
        revision: 'r1',
        text: 'Reviewed lead brief',
        sha256: createHash('sha256').update('Reviewed lead brief').digest('hex'),
      },
      parentCriteria: [],
      overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
      sources: [],
      artifacts: [],
    });
    let ownerId = 'lead-client';
    f.opts.registry = {
      findBySessionId: () => ({ clientId: ownerId, session: f.opts.session }),
      get: () => f.opts.session,
    } as never;
    const chat = await openCodexChat(f.opts);
    try {
      expect(mocks.conversationOptions?.tools).toContainEqual(
        expect.objectContaining({ name: 'TelosWorkControl' }),
      );
      const execute = mocks.conversationOptions!.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ content: string; isError: boolean }>;
      const input = { command: { operation: 'inbox', itemId: 'outcome' } };
      const fetch = vi.fn().mockResolvedValue(new Response('[]'));
      vi.stubGlobal('fetch', fetch);
      mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: input });
      expect((await execute('TelosWorkControl', input, new AbortController().signal)).isError).toBe(
        false,
      );
      fetch.mockClear();
      mocks.permissionHandler.mockImplementationOnce(async () => {
        ownerId = 'replacement';
        return { behavior: 'allow', updatedInput: input };
      });
      await expect(
        execute('TelosWorkControl', input, new AbortController().signal),
      ).rejects.toThrow(/owner changed/i);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      chat.close();
      f.eventStore.close();
    }
  },
);

it.each([
  { role: 'lead', ownerChanged: false },
  { role: 'lead', ownerChanged: true },
  { role: 'worker', ownerChanged: false },
  { role: 'advisor', ownerChanged: false },
  { role: 'reviewer', ownerChanged: false },
  { role: undefined, ownerChanged: false },
] as const)(
  'scopes one immutable artifact/task profile before delegation (role=$role, ownerChanged=$ownerChanged)',
  async ({ role, ownerChanged }) => {
    vi.clearAllMocks();
    const { AgentLibraryStore } = await import('../agent-library-store.js');
    const { installTelosMainPublicationRuntime, closeTelosMainPublicationRuntime } =
      await import('../telos-main-publication-runtime.js');
    const { PublicationCredentialCustodian } =
      await import('../symposium-publication-credentials.js');
    const { credentials } = await import('../credentials.js');
    const root = mkdtempSync(join(tmpdir(), 'owned-lead-task-selection-'));
    const library = new AgentLibraryStore(':memory:');
    const draft = library.saveDraft('user', {
      profileId: 'owned-agent',
      expectedVersion: 0,
      expectedRevision: 0,
      idempotencyKey: 'draft',
      definition: {
        name: 'Lead and worker',
        role: 'agent',
        instructions: 'Retain the current role and exact task scope.',
        expectedOutput: 'Evidence',
        acceptanceCriteria: ['One immutable role-scoped selection'],
        modelPolicyRole: 'agent',
        tools: [
          'TelosStartSlice',
          'TelosSaveArtifact',
          'TelosReadArtifact',
          'Write',
          'TaskStatus',
          'TaskArtifact',
          'TaskComplete',
        ].map((name) => ({ id: `mitzo:${name}`, version: 1 })),
      },
    });
    const profile = library.publish('user', {
      profileId: draft.profileId,
      expectedVersion: draft.version,
      idempotencyKey: 'publish',
    });
    const originalProfile = structuredClone(profile);
    const f = ownedLocalOptions(root, profile);
    f.opts.registry = {
      findBySessionId: () => ({
        clientId: 'original-client',
        session: ownerChanged ? { ...f.opts.session } : f.opts.session,
      }),
      get: () => f.opts.session,
    } as never;
    f.opts.assertAgentContextAuthorization = () => {};
    if (role)
      retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
        version: 1,
        itemId: 'outcome',
        role,
        ...(role === 'worker' ? { leadConversationId: 'original-lead' } : {}),
        brief: {
          revision: 'r1',
          text: 'Reviewed role',
          sha256: createHash('sha256').update('Reviewed role').digest('hex'),
        },
        parentCriteria: [],
        overallGoal: { itemId: 'outcome', revision: 'r1', text: 'Outcome' },
        sources: [],
        artifacts: [],
      });
    mocks.connect.mockResolvedValue({
      definitions: [],
      displayName: (name: string) => name,
      close: mocks.mcpClose,
    });
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    installTelosMainPublicationRuntime({
      registry: f.opts.registry,
      events: f.eventStore,
      databasePath: () => join(root, 'telos.sqlite'),
      registrations: [],
      custodian: new PublicationCredentialCustodian(credentials),
    });
    let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      if (role !== 'lead' || ownerChanged) {
        await expect(openCodexChat(f.opts)).rejects.toThrow(
          'Selected task tools require the original owned local task',
        );
        expect(mocks.initialize).not.toHaveBeenCalled();
      } else {
        query = await openCodexChat(f.opts);
        const names = (mocks.conversationOptions!.tools as Array<{ name: string }>)
          .map(({ name }) => name)
          .sort();
        expect(names).toEqual(
          [
            'AskUserQuestion',
            'DescribeIntegrationTool',
            'InvokeIntegrationTool',
            'ListIntegrationTools',
            'TelosReadArtifact',
            'TelosSaveArtifact',
            'TelosStartSlice',
            'Write',
          ].sort(),
        );
        const execute = mocks.conversationOptions!.executeTool as (
          name: string,
          input: Record<string, unknown>,
          signal: AbortSignal,
          context: { turnId: string; callId: string },
        ) => Promise<unknown>;
        mocks.permissionHandler.mockClear();
        for (const name of ['TaskComplete', 'mcp__task-board__TaskComplete'])
          await expect(
            execute(name, {}, new AbortController().signal, { turnId: 'lead-turn', callId: name }),
          ).rejects.toThrow(/not selected|unavailable/i);
        const contract = JSON.parse(
          (
            (await execute(
              'DescribeIntegrationTool',
              { toolId: 'TelosSaveArtifact' },
              new AbortController().signal,
              { turnId: 'lead-turn', callId: 'describe-artifact' },
            )) as { content: string }
          ).content,
        );
        expect(
          await execute(
            'InvokeIntegrationTool',
            { toolId: contract.toolId, catalogRevision: contract.catalogRevision, arguments: {} },
            new AbortController().signal,
            { turnId: 'lead-turn', callId: 'proxy-artifact' },
          ),
        ).toMatchObject({ isError: true, content: expect.stringContaining('direct_tool') });
        expect(mocks.permissionHandler).not.toHaveBeenCalled();
        expect(f.opts.session.taskContext).toBeFalsy();
      }
      expect(mocks.connect).toHaveBeenCalledOnce();
      expect(mocks.connect.mock.calls[0][0]).toEqual({});
      expect(profile).toEqual(originalProfile);
      expect(f.opts.agentProfile).toEqual(originalProfile);
    } finally {
      query?.close();
      closeTelosMainPublicationRuntime();
      f.eventStore.close();
      library.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('composes explicitly selected native artifacts and task MCP on the same owned local worker', async () => {
  const { AgentLibraryStore } = await import('../agent-library-store.js');
  const { SessionRegistry } = await import('@mitzo/harness');
  const { installTelosMainPublicationRuntime, closeTelosMainPublicationRuntime } =
    await import('../telos-main-publication-runtime.js');
  const { PublicationCredentialCustodian } =
    await import('../symposium-publication-credentials.js');
  const { credentials } = await import('../credentials.js');
  const actualMcp =
    await vi.importActual<typeof import('../codex-mcp-tools.js')>('../codex-mcp-tools.js');
  const root = mkdtempSync(join(tmpdir(), 'owned-explicit-task-mcp-'));
  const library = new AgentLibraryStore(':memory:');
  const draft = library.saveDraft('user', {
    profileId: 'owned-agent',
    expectedVersion: 0,
    expectedRevision: 0,
    idempotencyKey: 'task-draft',
    definition: {
      name: 'Artifact worker',
      role: 'agent',
      instructions: 'Retain exact evidence and report this task.',
      expectedOutput: 'Evidence',
      acceptanceCriteria: ['Original task and artifact authority'],
      modelPolicyRole: 'agent',
      tools: [
        'TelosReadArtifact',
        'TelosSaveArtifact',
        'Write',
        'TaskStatus',
        'TaskArtifact',
        'TaskComplete',
      ].map((name) => ({ id: `mitzo:${name}`, version: 1 })),
    },
  });
  const profile = library.publish('user', {
    profileId: draft.profileId,
    expectedVersion: draft.version,
    idempotencyKey: 'task-publish',
  });
  const f = ownedLocalOptions(root, profile);
  const registry = new SessionRegistry();
  registry.register('owned-client', {
    ...f.opts.session,
    sessionId: 'owned-session',
    sessionAllowList: new Set<string>(),
    transport: { send: () => {}, isOpen: () => true },
  });
  f.opts.registry = registry;
  f.opts.session = registry.get('owned-client')!;
  f.opts.session.taskContext = { currentTaskId: 'exact-task', goalId: 'exact-task' };
  f.opts.assertAgentContextAuthorization = () => {};
  installTelosMainPublicationRuntime({
    registry,
    events: f.eventStore,
    databasePath: () => join(root, 'telos.sqlite'),
    registrations: [],
    custodian: new PublicationCredentialCustodian(credentials),
  });
  const taskConfig = {
    command: 'original-task-stdio',
    args: [
      '--client-id',
      'owned-client',
      '--session-id',
      'owned-session',
      '--task-id',
      'exact-task',
    ],
    env: { MITZO_INTERNAL_TOKEN: 'synthetic-task-owner' },
  };
  f.opts.mcpServers = { 'task-board': taskConfig, ambient: { command: 'unselected-peer' } };
  const taskCall = vi.fn(async ({ name }: { name: string }) => ({
    content: [{ type: 'text', text: `original ${name} receipt` }],
    isError: false,
  }));
  const taskClose = vi.fn(async () => {});
  const connect = vi.fn(async (config: unknown) => {
    expect(config).toEqual(taskConfig);
    return {
      listTools: async () => ({
        tools: ['TaskStatus', 'TaskArtifact', 'TaskComplete', 'TaskBlock', 'TaskSet'].map(
          (name) => ({ name, inputSchema: { type: 'object' } }),
        ),
      }),
      callTool: taskCall,
      close: taskClose,
    };
  });
  mocks.connect.mockImplementation((configs, options) =>
    actualMcp.connectCodexMcpTools(configs, { ...options, connect }),
  );
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.permissionHandler.mockImplementation(async (_name, input) => ({
    behavior: 'allow',
    updatedInput: input,
  }));
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    query = await openCodexChat(f.opts);
    const defs = mocks.conversationOptions!.tools as { name: string; description: string }[];
    expect(
      defs
        .filter((d) => !d.name.startsWith('mitzo_mcp_'))
        .map((d) => d.name)
        .sort(),
    ).toEqual(
      [
        'AskUserQuestion',
        'DescribeIntegrationTool',
        'InvokeIntegrationTool',
        'ListIntegrationTools',
        'ReadToolOutput',
        'TelosReadArtifact',
        'TelosSaveArtifact',
        'Write',
      ].sort(),
    );
    expect(connect).toHaveBeenCalledOnce();
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ content: string; isError: boolean }>;
    const inventory = JSON.parse(
      (
        await execute('ListIntegrationTools', {}, new AbortController().signal, {
          turnId: 'original-turn',
          callId: 'list',
        })
      ).content,
    );
    const describeTask = async (name: string) => {
      const toolId = inventory.tools.find(
        (tool: { name: string }) => tool.name === `mcp__task-board__${name}`,
      )!.toolId;
      return JSON.parse(
        (
          await execute('DescribeIntegrationTool', { toolId }, new AbortController().signal, {
            turnId: 'original-turn',
            callId: `describe-${name}`,
          })
        ).content,
      );
    };
    for (const [name, input] of [
      ['TaskStatus', {}],
      ['TaskArtifact', { key: 'r1', value: 'exact-evidence' }],
      ['TaskComplete', { summary: 'pending review' }],
    ] as const) {
      const detail = await describeTask(name as string);
      expect(
        await execute(
          'InvokeIntegrationTool',
          { toolId: detail.toolId, catalogRevision: detail.catalogRevision, arguments: input },
          new AbortController().signal,
          {
            turnId: 'original-turn',
            callId: name,
          },
        ),
      ).toMatchObject({ content: `original ${name} receipt`, isError: false });
      expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
        `mcp__task-board__${name}`,
        input,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(taskCall).toHaveBeenLastCalledWith(
        { name, arguments: input },
        expect.any(AbortSignal),
      );
    }
    expect(defs).toHaveLength(8);
    const status = await describeTask('TaskStatus');
    taskCall.mockClear();
    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'Denied' });
    const denied = await execute(
      'InvokeIntegrationTool',
      { toolId: status.toolId, catalogRevision: status.catalogRevision, arguments: {} },
      new AbortController().signal,
      {
        turnId: 'original-turn',
        callId: 'denied',
      },
    );
    expect(denied).toMatchObject({ isError: true });
    expect(callbackOutcome(denied)).toBe('settled');
    expect(taskCall).not.toHaveBeenCalled();
    taskCall.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Task status unavailable' }],
      isError: true,
    });
    const failedRead = await execute(
      'InvokeIntegrationTool',
      { toolId: status.toolId, catalogRevision: status.catalogRevision, arguments: {} },
      new AbortController().signal,
      { turnId: 'original-turn', callId: 'failed-status' },
    );
    expect(failedRead).toMatchObject({ isError: true });
    expect(callbackOutcome(failedRead)).toBe('settled');
    expect(taskCall).toHaveBeenCalledOnce();
    taskCall.mockClear();
    await expect(
      execute('mcp__task-board__TaskBlock', {}, new AbortController().signal, {
        turnId: 'original-turn',
        callId: 'unselected',
      }),
    ).rejects.toThrow(/not selected/);
    mocks.permissionHandler.mockImplementationOnce(async (_name, input) => {
      vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
        throw Error('Original worker revoked');
      });
      return { behavior: 'allow', updatedInput: input };
    });
    await expect(
      execute(
        'InvokeIntegrationTool',
        { toolId: status.toolId, catalogRevision: status.catalogRevision, arguments: {} },
        new AbortController().signal,
        {
          turnId: 'original-turn',
          callId: 'revoked',
        },
      ),
    ).rejects.toThrow('stale_owner');
    expect(taskCall).not.toHaveBeenCalled();
  } finally {
    query?.close();
    closeTelosMainPublicationRuntime();
    f.eventStore.close();
    library.close();
    rmSync(root, { recursive: true, force: true });
  }
  expect(taskClose).toHaveBeenCalledOnce();
});

it.runIf(process.platform === 'darwin').each([
  { selected: true, authorized: true },
  { selected: false, authorized: true },
  { selected: true, authorized: false },
  { selected: true, authorized: true, narrow: true },
])(
  'registers local repository reads only on the selected authorized owned native surface: %j',
  async ({ selected, authorized, narrow }) => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const names = ['DiscoverLocalRepository', 'InspectLocalRepository'];
    const definition = {
      name: 'Read tools fixture',
      role: 'agent',
      instructions: 'Only selected reads',
      expectedOutput: 'Facts',
      acceptanceCriteria: ['Current signed scope'],
      modelPolicyRole: 'agent',
      tools: [...['Bash', 'Read', 'Write', 'Edit'], ...(selected ? names : [])].map((name) => ({
        id: `mitzo:${name}`,
        version: 1,
      })),
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    const f = ownedLocalOptions('/tmp', profile);
    if (authorized) f.opts.assertAgentContextAuthorization = vi.fn();
    let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      chat = await openCodexChat({
        ...f.opts,
        ...(narrow ? { nativeExecutionReadRoots: ['/tmp'] } : {}),
      });
      const tools = mocks.conversationOptions!.tools as Array<{ name: string }>;
      for (const name of names)
        expect(tools.some((tool) => tool.name === name)).toBe(selected && authorized && !narrow);
      expect(tools.some((tool) => tool.name === 'PrepareLocalRepository')).toBe(false);
    } finally {
      chat?.close();
      f.eventStore.close();
    }
  },
);

it('wires the retained native prepared-primary barrier without reopening or inventing a completed source', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  const source = vi
    .spyOn(f.ownedLocal, 'completedPreparedRepositorySourceTarget')
    .mockReturnValue(undefined);
  const adopt = vi.spyOn(f.ownedLocal, 'adoptPreparedRepositoryAtBoundary');
  try {
    const query = await openCodexChat(f.opts);
    const hook = mocks.conversationOptions!.beforeRuntimeAdmission as {
      kind: string;
      admit(assertCurrentSync: () => void): Promise<void>;
    };
    expect(hook?.kind).toBe('prepared-repository-primary');
    const current = vi.fn();
    await hook.admit(current);
    expect(current).toHaveBeenCalled();
    expect(source).toHaveBeenCalledOnce();
    expect(adopt).not.toHaveBeenCalled();
    query.close();
  } finally {
    f.eventStore.close();
  }
});

it('refreshes retained native initialization and only the admitted child policy after guarded primary handoff', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-retained-primary-policy-')));
  const f = ownedLocalOptions('/tmp');
  const source = {
    commandId: 'owned-command',
    attempt: 1,
    threadId: 'thread',
    turnId: 'turn',
    generation: 0,
  };
  vi.spyOn(f.ownedLocal, 'completedPreparedRepositorySourceTarget').mockReturnValue(source);
  const original = f.opts.repositoryWorkspace!;
  const taskIdentity = {
    directory,
    featureBranch: 'mitzo/prepared',
    root: { dev: 1, ino: 2 },
    git: { dev: 1, ino: 3 },
  };
  const next = {
    kind: 'repository' as const,
    id: 'prepared',
    directory,
    featureBranch: taskIdentity.featureBranch,
    baseOid: 'c'.repeat(40),
    taskIdentity,
  };
  let childId = '';
  vi.spyOn(f.ownedLocal, 'adoptPreparedRepositoryAtBoundary').mockImplementation(
    async (scope, actual, fence, policyOwner) => {
      expect(actual).toEqual(source);
      expect(Object.isFrozen(policyOwner)).toBe(true);
      expect(f.opts.session.cwd).toBe('/tmp');
      fence();
      await scope.revalidate();
      const transition = {
        version: 1 as const,
        preparationId: '34af2bdf-5fb4-4de0-b083-cf188163d891',
        runtimeId: 'runtime',
        source: {
          ...source,
          callId: 'prepare',
          requestHash: 'a'.repeat(64),
          resultSha256: 'b'.repeat(64),
        },
        oldWorkspace: { kind: 'repository' as const, id: original.id, directory: '/tmp' },
        newWorkspace: {
          ...next,
          taskIdentity: undefined,
          taskIdentitySha256: createHash('sha256')
            .update(JSON.stringify(taskIdentity))
            .digest('hex'),
        },
        consumedScopeSha256: 'e'.repeat(64),
        materializedRecordSha256: 'f'.repeat(64),
      };
      delete transition.newWorkspace.taskIdentity;
      const reserved = f.eventStore.reservePreparedRepositoryContinuation(
        'owned-session',
        transition,
      );
      childId = reserved.childCommandId;
      const commit = f.ownedLocal.preparePreparedRepositoryPrimary(
        childId,
        { ...f.expected, workspace: reserved.admission.workspace },
        transition,
      );
      f.eventStore.commitPreparedRepositoryContinuation('owned-session', childId, transition);
      commit();
      const input = {
        id: childId,
        prompt: reserved.payload.text,
        intent: reserved.payload.intent,
        model: f.opts.model,
        reasoningEffort: null,
      };
      f.ownedLocal.assertBeforeEnqueue(input);
      f.eventStore.finalizePreparedRepositoryContinuation(
        'owned-session',
        childId,
        transition,
        () => {},
      );
      return {
        ...next,
        repositoryWorkspace: {
          ...original,
          ...next,
          state: 'claimed' as const,
          connectionId: 'local',
          connectionRevision: 0,
          binding: f.opts.binding,
          createdAt: 1,
          conversationId: 'owned-session',
        },
      };
    },
  );
  try {
    const query = await openCodexChat(f.opts);
    f.eventStore.completeOrdinaryLocalCommand('owned-command');
    const config =
      mocks.conversationOptions as unknown as import('../codex-conversation.js').CodexConversationOptions;
    const originalPolicy = config.nativeExecution!;
    const hook = config.beforeRuntimeAdmission as { admit(fence: () => void): Promise<void> };
    await hook.admit(() => {});
    expect(config.cwd).toBe(directory);
    expect(config.nativeExecution!.cwd).toBe(directory);
    expect(config.nativeExecution).not.toBe(originalPolicy);
    const policy = await config.resolveNativeExecutionPolicy!({
      commandId: childId,
      signal: new AbortController().signal,
    });
    expect(policy).toBe(config.nativeExecution);
    await expect(
      config.resolveNativeExecutionPolicy!({
        commandId: 'owned-command',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    // Retained config/thread initialization consumes these SAME options. Packet
    // mechanism is exercised separately by the actual conversation fixtures.
    const { codexThreadOptions } = await import('../codex-ordinary-packet.js');
    expect(
      codexThreadOptions({
        model: f.opts.model!,
        modelProvider: 'openai',
        cwd: config.cwd,
        runtimeConfig: {},
        webSearch: 'disabled',
        systemPrompt: '',
        nativeExecution: config.nativeExecution,
      }),
    ).toMatchObject({ cwd: directory, permissions: policy.permissions });
    query.close();
  } finally {
    f.eventStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([null, 'Bash', 'Read', 'Write', 'Edit'])(
  'qualifies PrepareLocalRepository against actual native registration with missing %s',
  async (missing) => {
    const { assertSessionLaunchTools } = await import('../session-launch-tools-selection.js');
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const definition = {
      name: 'Exact repository preparation selection',
      role: 'agent' as const,
      instructions: 'Use only the selected tools',
      expectedOutput: 'Receipt',
      acceptanceCriteria: ['Qualification agrees with the actual registration'],
      modelPolicyRole: 'agent' as const,
      tools: [
        'PrepareLocalRepository',
        ...['Bash', 'Read', 'Write', 'Edit'].filter((name) => name !== missing),
      ].map((name) => ({ id: `mitzo:${name}`, version: 1 })),
    };
    const before = structuredClone(definition);
    const f = ownedLocalOptions('/tmp', {
      profileId: 'exact-repository-preparation',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    });
    f.opts.assertAgentContextAuthorization = vi.fn();
    let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      chat = await openCodexChat(f.opts);
      const tools = mocks.conversationOptions!.tools as Array<{ name: string }>;
      expect(tools.some((tool) => tool.name === 'PrepareLocalRepository')).toBe(missing === null);
      const qualification = assertSessionLaunchTools(['PrepareLocalRepository'], definition);
      if (missing) await expect(qualification).rejects.toThrow(/Bash.*Read.*Write.*Edit/);
      else await expect(qualification).resolves.toBeUndefined();
      expect(definition).toEqual(before);
    } finally {
      chat?.close();
      f.eventStore.close();
    }
  },
);

it.each([
  { mode: 'ask', selected: true, eligible: true },
  { mode: 'agent', selected: true, eligible: true },
  { mode: 'auto', selected: true, eligible: true },
  { selected: false, eligible: false },
  { missingNativeTool: true, eligible: false },
  { readonly: true, role: 'advisor', eligible: false },
  { readonly: true, role: 'reviewer', eligible: false },
  { role: 'advisor', eligible: true },
  { role: 'reviewer', eligible: true },
  { legacy: true, eligible: true },
  { narrow: true, eligible: false },
  { authorized: false, eligible: false },
  { platform: 'linux', eligible: false },
] as const)(
  'candidate Prepare respects existing selection/native scope without new role or mode policy: %j',
  async (entry) => {
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const test = entry as {
      mode?: 'ask' | 'agent' | 'auto';
      selected?: boolean;
      readonly?: boolean;
      missingNativeTool?: boolean;
      role?: 'advisor' | 'reviewer';
      legacy?: boolean;
      narrow?: boolean;
      authorized?: boolean;
      platform?: string;
      eligible: boolean;
    };
    const definition = {
      name: 'Prepare candidate',
      role: 'agent' as const,
      instructions: 'Only selected operations',
      expectedOutput: 'Receipt',
      acceptanceCriteria: ['Exact original approval'],
      modelPolicyRole: 'agent' as const,
      tools: [
        ...(test.readonly
          ? ['Read']
          : test.missingNativeTool
            ? ['Bash', 'Read', 'Write']
            : ['Bash', 'Read', 'Write', 'Edit']),
        'DiscoverLocalRepository',
        'InspectLocalRepository',
        ...(test.selected === false || test.readonly ? [] : ['PrepareLocalRepository']),
      ].map((name) => ({ id: `mitzo:${name}`, version: 1 })),
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    const f = ownedLocalOptions('/tmp', test.legacy ? undefined : profile, test.mode ?? 'agent');
    if (test.platform)
      vi.stubGlobal('process', Object.create(process, { platform: { value: test.platform } }));
    if (test.authorized !== false) f.opts.assertAgentContextAuthorization = vi.fn();
    if (test.role)
      retainTelosWorkRoleContext(f.eventStore, f.opts.conversationId, f.opts.binding, {
        version: 1,
        itemId: 'retained-work',
        role: test.role,
        brief: {
          revision: 'r1',
          text: 'Current retained context',
          sha256: createHash('sha256').update('Current retained context').digest('hex'),
        },
        parentCriteria: [],
        overallGoal: { itemId: 'retained-work', revision: 'r1', text: 'Review the task' },
        sources: [],
        artifacts: [],
      });
    let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      chat = await openCodexChat({
        ...f.opts,
        ...(test.narrow ? { nativeExecutionReadRoots: ['/tmp'] } : {}),
      });
      const tools = mocks.conversationOptions!.tools as Array<{ name: string }>;
      expect(tools.some((tool) => tool.name === 'PrepareLocalRepository')).toBe(test.eligible);
      if (test.eligible) {
        expect(mocks.conversationOptions!.systemPrompt).toMatch(/PrepareLocalRepository/);
        const native = mocks.conversationOptions!.nativeExecution as { writableRoots: string[] };
        expect(native.writableRoots).toEqual(test.mode === 'ask' ? [] : [realpathSync('/tmp')]);
      }
      if (!test.eligible) {
        const execute = mocks.conversationOptions!.executeTool as (
          name: string,
          input: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<unknown>;
        await expect(
          execute(
            'PrepareLocalRepository',
            { path: '/private/tmp/source' },
            new AbortController().signal,
          ),
        ).rejects.toThrow();
      }
      if (
        !test.readonly &&
        !test.missingNativeTool &&
        test.authorized !== false &&
        !test.narrow &&
        !test.platform
      )
        for (const name of ['DiscoverLocalRepository', 'InspectLocalRepository'])
          expect(tools.some((tool) => tool.name === name)).toBe(true);
    } finally {
      chat?.close();
      f.eventStore.close();
    }
  },
);

it('candidate Prepare is unavailable to the nonowned legacy host route before original capture', async () => {
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const chat = await openCodexChat(options(new AbortController()));
  try {
    expect(
      (mocks.conversationOptions!.tools as Array<{ name: string }>).some(
        (tool) => tool.name === 'PrepareLocalRepository',
      ),
    ).toBe(false);
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>;
    await expect(
      execute(
        'PrepareLocalRepository',
        { path: '/private/tmp/source' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Tool unavailable for owned local Codex chat');
  } finally {
    chat.close();
  }
});
it('candidate Prepare cannot downgrade an unknown native executable artifact to another route', async () => {
  const f = ownedLocalOptions();
  f.opts.assertAgentContextAuthorization = vi.fn();
  Object.defineProperty(f.lease, 'executableSha256', { value: 'f'.repeat(64) });
  const before = mocks.send.mock.calls.length;
  try {
    await expect(openCodexChat(f.opts)).rejects.toThrow();
    expect(mocks.send).toHaveBeenCalledTimes(before);
  } finally {
    f.eventStore.close();
  }
});

it('enforces the current Read skill ceiling before and after native skill discovery', async () => {
  vi.clearAllMocks();
  const { SessionRegistry, setSkillPolicy } = await import('@mitzo/harness');
  mocks.connect.mockResolvedValue({
    definitions: [],
    displayName: (name: string) => name,
    close: mocks.mcpClose,
  });
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  const f = ownedLocalOptions();
  const registry = new SessionRegistry();
  registry.register('owned-client', {
    ...f.opts.session,
    sessionId: 'owned-session',
    sessionAllowList: new Set<string>(),
    transport: { send: () => {}, isOpen: () => true },
  });
  f.opts.session = registry.get('owned-client')!;
  f.opts.registry = registry;
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    query = await openCodexChat(f.opts);
    const execute = mocks.conversationOptions!.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      call: { turnId: string; callId: string },
    ) => Promise<unknown>;
    const call = () =>
      execute('SearchSkills', {}, new AbortController().signal, {
        turnId: 'turn',
        callId: 'skills',
      });
    setSkillPolicy(registry, 'owned-client', []);
    await expect(call()).rejects.toThrow('permission_denied');
    expect(mocks.searchSkills).not.toHaveBeenCalled();
    setSkillPolicy(registry, 'owned-client', ['Read']);
    mocks.searchSkills.mockResolvedValueOnce({ total: 0, skills: [], nextOffset: null });
    await expect(call()).resolves.toMatchObject({ isError: false });
    mocks.searchSkills.mockImplementationOnce(async () => {
      setSkillPolicy(registry, 'owned-client', []);
      return { total: 1, skills: [{ name: 'withheld' }] };
    });
    await expect(call()).rejects.toThrow('permission_denied');
  } finally {
    query?.close();
    registry.dispose();
    f.eventStore.close();
  }
});

it('corrects invalid retained-output limits before asynchronous local credential checks', async () => {
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  const query = await openCodexChat(f.opts);
  try {
    vi.mocked(f.lease.assertCurrent).mockClear();
    mocks.readToolOutput.mockClear();
    const execute = mocks.conversationOptions!
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const result = await execute(
      'ReadToolOutput',
      {
        outputId: '22222222-2222-4222-8222-222222222222',
        limit: 20000,
      },
      new AbortController().signal,
      { turnId: 'turn', callId: 'invalid-read' },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('4096');
    expect(result.content).toContain('not executed');
    expect(f.lease.assertCurrent).not.toHaveBeenCalled();
    expect(mocks.readToolOutput).not.toHaveBeenCalled();
  } finally {
    query.close();
    f.eventStore.close();
  }
});

it('corrects invalid retained-output limits before asynchronous OpenShell credential checks', async () => {
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    f.owner.assertCurrent.mockClear();
    mocks.readToolOutput.mockClear();
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const result = await execute(
      'ReadToolOutput',
      {
        outputId: '22222222-2222-4222-8222-222222222222',
        limit: 6500,
      },
      new AbortController().signal,
      { turnId: 'turn', callId: 'invalid-read' },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('4096');
    expect(result.content).toContain('not executed');
    expect(f.owner.assertCurrent).not.toHaveBeenCalled();
    expect(mocks.readToolOutput).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
});

it.each(['local', 'openshell'] as const)(
  'describes the registered retained-output contract through the selected %s catalog',
  async (location) => {
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const local = location === 'local' ? ownedLocalOptions() : undefined;
    if (local)
      local.opts.registry = {
        ...local.opts.registry,
        findBySessionId: () => ({ clientId: 'owned-client', session: local.opts.session }),
        get: () => local.opts.session,
      } as never;
    const shell =
      location === 'openshell' ? await openOwnedOpenShellEfficiencyFixture() : undefined;
    const query = local ? await openCodexChat(local.opts) : undefined;
    try {
      const captured = shell?.captured ?? mocks.conversationOptions!;
      const execute =
        captured.executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
      const registered = (captured.tools as { name: string; input_schema: unknown }[]).find(
        (t) => t.name === 'ReadToolOutput',
      );
      expect(registered).toBeDefined();
      const detail = await execute(
        'DescribeIntegrationTool',
        { toolId: 'ReadToolOutput' },
        new AbortController().signal,
        { turnId: 'turn', callId: 'describe' },
      );
      expect(detail.isError).toBe(false);
      expect(JSON.parse(detail.content)).toMatchObject({
        invocation: 'direct',
        inputSchema: registered!.input_schema,
      });
    } finally {
      query?.close();
      local?.eventStore.close();
      shell?.cleanup();
    }
  },
);

it.each(['authenticated', 'public'] as const)(
  'projects large %s GitHub reads after hooks and refuses output from a former native runtime',
  async (access) => {
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    mocks.permissionHandler.mockImplementation(async (_name, input) => ({
      behavior: 'allow',
      updatedInput: input,
    }));
    const native = await import('../native-tool-executor.js');
    const full = 'github record '.repeat(1500) + 'tail-record';
    const input =
      access === 'public'
        ? { endpoint: '/repos/example/project/issues', access }
        : { endpoint: '/user' };
    const factory = vi
      .spyOn(native, 'createNativeToolExecutor')
      .mockReturnValue(vi.fn(async () => ({ content: full, is_error: false })) as never);
    const f = ownedLocalOptions();
    f.opts.registry = {
      ...f.opts.registry,
      findBySessionId: () => ({ clientId: 'owned-client', session: f.opts.session }),
      get: () => f.opts.session,
    } as never;
    let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      mocks.retainToolOutput.mockReturnValue('22222222-2222-4222-8222-222222222222');
      query = await openCodexChat(f.opts);
      const execute = mocks.conversationOptions!.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
        context: { turnId: string; callId: string },
      ) => Promise<{ content: string; isError: boolean }>;
      expect(
        (mocks.conversationOptions!.tools as { name: string }[]).some(
          (tool) => tool.name === 'ReadToolOutput',
        ),
      ).toBe(true);
      const context = { turnId: 'turn', callId: 'read', registerResponseFence: vi.fn() };
      const hook = vi.spyOn((await import('../native-hooks.js')).NativeHooks.prototype, 'run');
      const preview = JSON.parse(
        (await execute('GitHubRead', input, new AbortController().signal, context)).content,
      );
      expect(factory).toHaveBeenLastCalledWith(
        'owned-client',
        f.opts.registry,
        expect.objectContaining({ githubReadRuntimeId: expect.any(String) }),
      );
      expect(preview).toMatchObject({
        complete: false,
        outputId: '22222222-2222-4222-8222-222222222222',
      });
      expect(hook).toHaveBeenCalledWith(
        'PostToolUse',
        expect.objectContaining({ tool_response: full }),
        expect.any(AbortSignal),
      );
      const sourceScope = mocks.retainToolOutput.mock.calls.at(-1)![4];
      expect(mocks.retainToolOutput).toHaveBeenLastCalledWith(
        'owned-session',
        f.opts.binding,
        'GitHubRead',
        full,
        expect.stringMatching(/^[a-f0-9]{64}$/),
      );
      const readOutput = () =>
        execute(
          'ReadToolOutput',
          { outputId: preview.outputId, query: 'tail-record' },
          new AbortController().signal,
          context,
        );
      mocks.readToolOutput.mockReturnValue({ toolName: 'GitHubRead', content: full, sourceScope });
      expect(JSON.parse((await readOutput()).content).content).toBe('tail-record');
      expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
        'GitHubRead',
        input,
        expect.objectContaining({
          forcePrompt: access !== 'public',
          sessionGrantKey: expect.stringMatching(
            access === 'public' ? /^github-public-read-v1:/ : /^github-read-v1:/,
          ),
        }),
      );
      mocks.permissionHandler.mockResolvedValueOnce({
        behavior: 'deny',
        message: 'GitHub read consent revoked',
      });
      await expect(readOutput()).rejects.toThrow('GitHub read consent revoked');
      const originalBinding = f.opts.session.accountBinding;
      f.opts.session.accountBinding = { ...f.opts.binding, accountId: 'another-account' };
      expect(await readOutput()).toMatchObject({
        isError: true,
        content: expect.stringContaining('output_unavailable'),
      });
      f.opts.session.accountBinding = originalBinding;
      f.opts.session.activeSkillPolicy = new Set(['ReadToolOutput']);
      expect(context.registerResponseFence.mock.calls.at(-1)![0]).toThrow();
      f.opts.session.activeSkillPolicy = null;
      mocks.readToolOutput.mockReturnValueOnce({
        toolName: 'GitHubRead',
        content: full,
        sourceScope: '0'.repeat(64),
      });
      expect(await readOutput()).toMatchObject({
        isError: true,
        content: expect.stringContaining('output_unavailable'),
      });
      vi.mocked(f.lease.assertCurrentSync).mockImplementation(() => {
        throw Error('Revoked owner');
      });
      await expect(readOutput()).rejects.toThrow('Owned local Codex chat unavailable');
    } finally {
      query?.close();
      f.eventStore.close();
      factory.mockRestore();
    }
  },
);

/** Synthetic provider/physical RPC; no sandbox, credentials or model calls. */
async function openOwnedOpenShellEfficiencyFixture(
  prepare?: (options: Parameters<typeof openCodexChat>[0]) => void,
  identity: { clientId: string; ownerConnectionId?: string; ownedLocalAuthSessionId?: string } = {
    clientId: 'openshell-client',
  },
) {
  vi.clearAllMocks();
  const { OwnedOpenShellCodexChatAdmission } =
    await import('../owned-openshell-codex-chat-admission.js');
  const { CodexConversationStore } = await import('../codex-conversation-store.js');
  const { SessionRegistry } = await import('@mitzo/harness');
  const f = ownedOpenShellAdapterFixture();
  const owner = Object.assign(Object.create(OwnedOpenShellCodexChatAdmission.prototype), {
    assertOptions: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
    assertCurrentSync: vi.fn(),
    configuration: () => f.config,
    adoptPhysicalRuntime: vi.fn(),
    assertBeforeEnqueue: vi.fn(),
    assertBeforeDispatch: vi.fn(),
    assertModelSelection: vi.fn(),
    persistNativeCustody: vi.fn(),
    canClaimCommand: vi.fn(() => false),
  });
  const registry = new SessionRegistry();
  registry.register(identity.clientId, {
    ...f.opts.session,
    sessionId: f.opts.conversationId,
    sessionAllowList: new Set<string>(),
    transport: { send: () => {}, isOpen: () => true },
    ownerConnectionId: identity.ownerConnectionId,
    ownedLocalAuthSessionId: identity.ownedLocalAuthSessionId,
  });
  f.opts.session = registry.get(identity.clientId)!;
  f.opts.registry = registry;
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.permissionHandler.mockImplementation(async (_name, input) => ({
    behavior: 'allow',
    updatedInput: input,
  }));
  const retained = vi
    .spyOn(CodexConversationStore.prototype, 'readArtifactRuntime')
    .mockReturnValue({
      runtime: f.physical,
      route: { kind: 'api', provider: 'selected-provider', model: 'original-model' },
    });
  const ensure = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
    .mockResolvedValue(f.physical);
  const verify = vi
    .spyOn(OpenShellRuntimeManager.prototype, 'verifyKnowledgeRuntime')
    .mockResolvedValue({});
  const compile = vi.spyOn(OpenShellRuntimeManager.prototype, 'compileContext').mockResolvedValue({
    type: 'boot_context',
    scope: 'sandbox',
    sourceCount: 0,
    tokenCount: 0,
    tokenBudget: 12000,
    sources: [],
    included: [],
    trimmed: [],
    fullMarkdown: '',
  });
  prepare?.(f.opts);
  const query = await openCodexChat({ ...f.opts, ownedOpenShell: owner });
  return {
    ...f,
    owner,
    registry,
    captured: mocks.conversationOptions!,
    cleanup: () => {
      query.close();
      retained.mockRestore();
      ensure.mockRestore();
      verify.mockRestore();
      compile.mockRestore();
      registry.dispose();
      f.cleanup();
    },
  };
}

it('offers work-bound creation from owned OpenShell Codex without ordinary launch substitution', async () => {
  const { initializeSessionLaunches, closeSessionLaunches } =
    await import('../session-launch-controller.js');
  const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
  const release = bindAgentLibraryTransport('openshell-telos-owner', {
    id: 'openshell-telos-login',
    expiresAt: Date.now() + 60000,
  });
  const f = await openOwnedOpenShellEfficiencyFixture(undefined, {
    clientId: 'openshell-telos-client',
    ownerConnectionId: 'openshell-telos-owner',
  });
  const controller = initializeSessionLaunches(':memory:', vi.fn());
  const scope = {
    version: 1,
    parentItemId: 'feature',
    parentAssignmentRevision: 1,
    itemId: 'slice',
    expectedRevision: 'a'.repeat(64),
    role: 'worker',
    sourceSnapshotIds: [],
    artifactRefs: [],
  };
  controller.telos = { propose: vi.fn(async () => ({ telos: scope })) } as never;
  const start = vi.spyOn(controller.launches.port, 'start');
  try {
    const names = (f.captured.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toContain('TelosCreateSession');
    expect(names).not.toContain('StartSession');
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const result = await execute(
      'TelosCreateSession',
      {
        requestId: '13414fa4-9e0e-4ccf-895a-b68a888124fe',
        itemId: scope.itemId,
        expectedRevision: scope.expectedRevision,
        title: 'Slice worker',
        prompt: 'Reviewed slice',
        overrides: { runtime: { execution: { location: 'local', targetId: 'child-mac' } } },
      },
      new AbortController().signal,
      { turnId: 'work-turn', callId: 'work-call', assertCurrentSync: vi.fn() },
    );
    expect(result.isError, result.content).toBe(false);
    expect(JSON.parse(result.content)).toMatchObject({
      state: 'pending',
      telos: scope,
      configuration: { runtime: { execution: { location: 'local', targetId: 'child-mac' } } },
    });
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
    closeSessionLaunches();
    f.cleanup();
    release();
  }
});

it.each(['default', 'selected', 'artifacts', 'excluded', 'unauthorized'] as const)(
  'offers reviewed Telos capture without a retained role and preserves profile scope (%s)',
  async (mode) => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.send.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue({
      definitions: [],
      close: mocks.mcpClose,
      displayName: (name: string) => name,
    });
    const { createTelosCanonicalData } = await import('./fixtures/telos-canonical-advisor.js');
    const { initializeTelosMainPublicationRuntime, closeTelosMainPublicationRuntime } =
      await import('../telos-main-publication-runtime.js');
    const canonical = createTelosCanonicalData();
    const definition = {
      name: 'Native capture',
      role: 'agent' as const,
      instructions: 'Capture reviewed work.',
      expectedOutput: 'Canonical creation receipt',
      acceptanceCriteria: ['Reviewed capture'],
      modelPolicyRole: 'agent' as const,
      tools: (mode === 'selected'
        ? ['TelosCreateOutcome', 'TelosAdoptSource']
        : mode === 'artifacts'
          ? ['TelosSaveArtifact', 'TelosReadArtifact']
          : ['ListConnections']
      ).map((name) => ({ id: `mitzo:${name}`, version: 1 })),
    };
    const profile = {
      profileId: 'owned-agent',
      revision: 1,
      definition,
      contentHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    };
    const f = ownedLocalOptions(
      '/tmp',
      ['selected', 'artifacts', 'excluded'].includes(mode) ? profile : undefined,
    );
    const { SessionRegistry } = await import('@mitzo/harness');
    const registry = new SessionRegistry();
    registry.register('owned-client', {
      ...f.opts.session,
      sessionId: f.opts.conversationId,
      sessionAllowList: new Set<string>(),
      transport: { send: () => {}, isOpen: () => true },
    });
    f.opts.registry = registry;
    f.opts.session = registry.get('owned-client')!;
    if (mode !== 'unauthorized') f.opts.assertAgentContextAuthorization = vi.fn();
    initializeTelosMainPublicationRuntime({
      registry: f.opts.registry,
      events: f.eventStore,
      databasePath: () => canonical.dbPath,
    });
    let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
    try {
      query = await openCodexChat(f.opts);
      const tools = mocks.conversationOptions!.tools as { name: string }[];
      const execute = mocks.conversationOptions!
        .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
      const signal = new AbortController().signal;
      const call = { turnId: 'capture-turn', callId: 'describe-capture' };
      const permissionCalls = mocks.permissionHandler.mock.calls.length;
      for (const name of ['TelosCreateOutcome', 'TelosAdoptSource']) {
        const available = ['default', 'selected'].includes(mode);
        expect(tools.some((tool) => tool.name === name)).toBe(available);
        const result = await execute('DescribeIntegrationTool', { toolId: name }, signal, call);
        expect(result.isError).toBe(!available);
        expect(JSON.parse(result.content)).toMatchObject(
          available
            ? { toolId: name, name, invocation: 'direct', inputSchema: { type: 'object' } }
            : { error: 'tool_not_selected' },
        );
        if (available) {
          const proxied = await execute(
            'InvokeIntegrationTool',
            {
              toolId: name,
              catalogRevision: JSON.parse(result.content).catalogRevision,
              arguments: {},
            },
            signal,
            call,
          );
          expect(proxied.isError).toBe(true);
          expect(JSON.parse(proxied.content)).toMatchObject({ error: 'direct_tool' });
        }
      }
      // Fresh ordinary chats have no role-scoped progress. Artifact tools
      // follow the exact explicit profile used by launch qualification.
      for (const name of ['TelosGetItem', 'TelosUpdateItem'])
        expect(tools.some((tool) => tool.name === name)).toBe(false);
      for (const name of ['TelosSaveArtifact', 'TelosReadArtifact'])
        expect(tools.some((tool) => tool.name === name)).toBe(mode === 'artifacts');
      for (const name of [
        'TelosListItems',
        'TelosSearchItems',
        'TelosManageItem',
        'TelosCreateChild',
        'TelosCreateFeature',
      ]) {
        expect(tools.some((tool) => tool.name === name)).toBe(mode === 'default');
        const result = await execute('DescribeIntegrationTool', { toolId: name }, signal, call);
        expect(result.isError).toBe(mode !== 'default');
        if (mode === 'default')
          expect(JSON.parse(result.content)).toMatchObject({ toolId: name, invocation: 'direct' });
      }
      const inventory = JSON.parse(
        (await execute('ListIntegrationTools', { query: 'TelosCreateOutcome' }, signal, call))
          .content,
      );
      expect(inventory.tools.map((tool: { toolId: string }) => tool.toolId)).toEqual(
        ['default', 'selected'].includes(mode) ? ['TelosCreateOutcome'] : [],
      );
      expect(mocks.permissionHandler).toHaveBeenCalledTimes(permissionCalls);
    } finally {
      query?.close();
      closeTelosMainPublicationRuntime();
      registry.dispose();
      f.eventStore.close();
      canonical.close();
    }
  },
);

it.each([
  'normal',
  'restricted',
  'busy',
  'changed-policy',
  'takeover',
  'new-login',
  'changed-viewer',
  'foreign-operator',
  'child-changed-policy',
  'child-changed-viewer',
  'feature-changed-policy',
  'feature-changed-viewer',
])(
  'exposes discoverable Telos backlog maintenance in an ordinary OpenShell chat (%s)',
  async (mode) => {
    const { setSkillPolicy } = await import('@mitzo/harness');
    const { createTelosCanonicalData } = await import('./fixtures/telos-canonical-advisor.js');
    const { initializeTelosMainPublicationRuntime, closeTelosMainPublicationRuntime } =
      await import('../telos-main-publication-runtime.js');
    const { bindAgentLibraryTransport } = await import('../agent-library-transport.js');
    const canonical = createTelosCanonicalData();
    const clientId = 'openshell-connection:bound-openshell';
    const connectionId = 'openshell-connection';
    const f = await openOwnedOpenShellEfficiencyFixture(
      (opts) => {
        opts.eventStore = canonical.events;
        initializeTelosMainPublicationRuntime({
          registry: opts.registry,
          events: canonical.events,
          databasePath: () => canonical.dbPath,
        });
      },
      { clientId, ownerConnectionId: connectionId, ownedLocalAuthSessionId: canonical.actor.id },
    );
    const release = bindAgentLibraryTransport(connectionId, {
      id: canonical.actor.id,
      expiresAt: Date.now() + 60000,
    });
    let releaseViewer: (() => void) | undefined;
    let revokeViewer: (() => void) | undefined;
    try {
      const tools = f.captured.tools as { name: string }[];
      for (const name of [
        'TelosListItems',
        'TelosSearchItems',
        'TelosManageItem',
        'TelosCreateChild',
        'TelosCreateFeature',
      ])
        expect(tools.some((tool) => tool.name === name)).toBe(true);
      const execute = f.captured.executeTool as (
        name: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
        call: { turnId: string; callId: string },
      ) => Promise<{ content: string; isError: boolean }>;
      const run = (name: string, input: Record<string, unknown>) =>
        execute(name, input, new AbortController().signal, {
          turnId: 'backlog-turn',
          callId: 'backlog-call',
        });
      if (mode === 'restricted') {
        setSkillPolicy(f.registry, clientId, []);
        for (const [name, input] of [
          ['TelosListItems', {}],
          ['TelosSearchItems', { query: 'studio' }],
          ['TelosManageItem', { operation: 'read', itemId: 'studio' }],
          ['TelosCreateChild', { parentId: 'studio' }],
          ['TelosCreateFeature', {}],
        ] as const)
          await expect(run(name, input)).rejects.toThrow(/skill|permission/i);
        return;
      }
      if (mode === 'takeover' || mode === 'new-login' || mode === 'foreign-operator') {
        f.opts.session.ownerConnectionId = 'new-viewer-connection';
        let auth = {
          id: mode === 'foreign-operator' ? 'unverified-foreign-operator' : canonical.actor.id,
          expiresAt: Date.now() + 60000,
        };
        if (mode === 'new-login') {
          const { login, authenticateToken, revokeAuthSession } = await import('../auth.js');
          const fresh = await authenticateToken((await login(process.env.AUTH_PASSPHRASE!))!);
          if (!fresh) throw Error('Synthetic operator login failed');
          auth = fresh;
          revokeViewer = () => revokeAuthSession(fresh);
        }
        releaseViewer = bindAgentLibraryTransport('new-viewer-connection', auth);
        if (mode === 'foreign-operator') {
          await expect(run('TelosListItems', {})).rejects.toThrow(/operator|permission/i);
          return;
        }
        expect(JSON.parse((await run('TelosListItems', {})).content).items[0].id).toBe('studio');
        return;
      }
      if (mode === 'busy') {
        canonical.db.exec(
          "BEGIN IMMEDIATE; UPDATE items SET summary='Uncommitted title' WHERE id='studio'",
        );
        try {
          expect(JSON.parse((await run('TelosListItems', {})).content).items[0].summary).toBe(
            'Home studio',
          );
          expect(
            JSON.parse((await run('TelosSearchItems', { query: 'studio' })).content).items[0]
              .summary,
          ).toBe('Home studio');
          expect(
            JSON.parse(
              (await run('TelosManageItem', { operation: 'read', itemId: 'studio' })).content,
            ).item.summary,
          ).toBe('Home studio');
          expect(canonical.db.inTransaction).toBe(true);
        } finally {
          canonical.db.exec('ROLLBACK');
        }
        return;
      }
      expect((await run('DescribeIntegrationTool', { toolId: 'TelosListItems' })).isError).toBe(
        false,
      );
      expect((await run('DescribeIntegrationTool', { toolId: 'TelosCreateChild' })).isError).toBe(
        false,
      );
      expect(
        JSON.parse((await run('TelosSearchItems', { query: 'studio' })).content).items[0].id,
      ).toBe('studio');
      const read = JSON.parse(
        (await run('TelosManageItem', { operation: 'read', itemId: 'studio' })).content,
      );
      const edit = {
        operation: 'edit',
        itemId: 'studio',
        requestId: 'ordinary-rename',
        expectedRevision: read.item.revision,
        summary: 'Choose studio panels',
        note: 'Clarify this outcome.',
      };
      if (mode.includes('changed-policy') || mode.includes('changed-viewer')) {
        const toolName = mode.startsWith('child-')
          ? 'TelosCreateChild'
          : mode.startsWith('feature-')
            ? 'TelosCreateFeature'
            : 'TelosManageItem';
        const exact =
          toolName === 'TelosCreateChild'
            ? {
                parentId: 'studio',
                expectedParentRevision: read.item.revision,
                requestId: 'revoked-child',
                summary: 'Measure the studio',
                intent: 'Record dimensions',
                rationale: 'Size panels',
                acceptanceCriteria: ['Dimensions recorded'],
                note: 'Plan the next step.',
              }
            : toolName === 'TelosCreateFeature'
              ? {
                  requestId: 'revoked-feature',
                  summary: 'Create the feature',
                  intent: 'Save the feature',
                  rationale: 'Track delivery',
                  acceptanceCriteria: ['Feature saved'],
                  note: 'Approved feature',
                }
              : edit;
        setSkillPolicy(f.registry, clientId, [toolName]);
        mocks.permissionHandler.mockImplementationOnce(async (_name, input) => {
          if (mode.endsWith('changed-policy')) setSkillPolicy(f.registry, clientId, []);
          else {
            f.opts.session.ownerConnectionId = 'new-viewer-connection';
            releaseViewer = bindAgentLibraryTransport('new-viewer-connection', {
              id: canonical.actor.id,
              expiresAt: Date.now() + 60000,
            });
          }
          return { behavior: 'allow', updatedInput: input };
        });
        expect((await run(toolName, exact)).isError).toBe(true);
        expect(canonical.work.readRecord('studio', canonical.actor).summary).toBe('Home studio');
        expect(canonical.work.listItems({ parentId: 'studio' }, canonical.actor).items).toEqual([]);
        expect(canonical.db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 1 });
        return;
      }
      expect((await run('TelosManageItem', edit)).isError).toBe(false);
      expect(canonical.work.readRecord('studio', canonical.actor).summary).toBe(edit.summary);
      expect(mocks.permissionHandler).toHaveBeenCalledWith(
        'TelosManageItem',
        edit,
        expect.objectContaining({
          forcePrompt: true,
          allowSessionGrant: false,
          approvalScope: 'request',
        }),
      );
      const parent = JSON.parse(
        (await run('TelosManageItem', { operation: 'read', itemId: 'studio' })).content,
      ).item;
      const child = {
        parentId: 'studio',
        expectedParentRevision: parent.revision,
        requestId: 'ordinary-child',
        summary: 'Measure the studio',
        intent: 'Record the room dimensions',
        rationale: 'Size the panels',
        acceptanceCriteria: ['Dimensions recorded'],
        note: 'Decompose the approved studio plan.',
      };
      const created = await run('TelosCreateChild', child);
      expect(created.isError, created.content).toBe(false);
      const childId = JSON.parse(created.content).item.id;
      expect(canonical.work.readRecord(childId, canonical.actor)).toMatchObject({
        parentId: 'studio',
        summary: child.summary,
      });
      expect(await run('TelosCreateChild', child)).toEqual(created);
      expect(mocks.permissionHandler).toHaveBeenCalledWith(
        'TelosCreateChild',
        child,
        expect.objectContaining({
          forcePrompt: true,
          allowSessionGrant: false,
          approvalScope: 'request',
        }),
      );
      const feature = {
        requestId: 'ordinary-feature',
        summary: 'Improve Telos creation',
        intent: 'Save a standalone feature contract',
        rationale: 'A feature can stand alone',
        acceptanceCriteria: ['Saved without an outcome wrapper'],
        note: 'User approved the feature.',
      };
      const savedFeature = await run('TelosCreateFeature', feature);
      expect(savedFeature.isError, savedFeature.content).toBe(false);
      expect(JSON.parse(savedFeature.content)).toMatchObject({
        item: { parentId: null, summary: feature.summary },
        preparation: { dedicatedConversationCreated: false },
      });
      expect(await run('TelosCreateFeature', feature)).toEqual(savedFeature);
      expect(mocks.permissionHandler).toHaveBeenCalledWith(
        'TelosCreateFeature',
        feature,
        expect.objectContaining({
          forcePrompt: true,
          allowSessionGrant: false,
          approvalScope: 'request',
        }),
      );
      // Agent cards a child under the chat's own child; Auto admits it and a
      // progress note through the shared mode policy, while archive stays carded.
      const policyOf = () => mocks.permissionHandler.mock.calls.at(-1)![2].hostPolicy;
      const revisionOf = async (itemId: string): Promise<string> =>
        JSON.parse((await run('TelosManageItem', { operation: 'read', itemId })).content).item
          .revision;
      const grandchild = async (requestId: string) => ({
        parentId: childId,
        expectedParentRevision: await revisionOf(childId),
        requestId,
        summary: 'Measure one wall',
        intent: 'Record one wall',
        rationale: 'Split the work',
        acceptanceCriteria: ['Wall recorded'],
        note: 'Linked decomposition.',
      });
      expect((await run('TelosCreateChild', await grandchild('agent-grandchild'))).isError).toBe(
        false,
      );
      expect(policyOf()).toBeUndefined();
      f.opts.session.mode = 'auto';
      try {
        expect((await run('TelosCreateChild', await grandchild('auto-grandchild'))).isError).toBe(
          false,
        );
        expect(policyOf()).toMatchObject({ scope: 'telos-mode:auto:child_linked' });
        const progress = {
          operation: 'update',
          itemId: childId,
          requestId: 'auto-progress',
          expectedRevision: await revisionOf(childId),
          note: 'Auto evidence',
        };
        expect((await run('TelosManageItem', progress)).isError).toBe(false);
        expect(policyOf()).toMatchObject({ scope: 'telos-mode:auto:progress_note' });
        expect(policyOf().isCurrent()).toBe(true);
        f.opts.session.mode = 'agent';
        expect(policyOf().isCurrent()).toBe(false);
        f.opts.session.mode = 'auto';
        await run('TelosManageItem', {
          operation: 'archive',
          itemId: childId,
          requestId: 'auto-archive',
          expectedRevision: await revisionOf(childId),
        });
        expect(mocks.permissionHandler.mock.calls.at(-1)![0]).toBe('TelosManageItem');
        expect(policyOf()).toBeUndefined();
        expect(mocks.permissionHandler.mock.calls.at(-1)![2]).toMatchObject({
          forcePrompt: true,
        });
      } finally {
        f.opts.session.mode = 'agent';
      }
      canonical.events.upsertSession({
        sessionId: 'investigator',
        conversationSource: 'mitzo',
        summary: 'Independent investigation',
      });
      const team = JSON.parse(
        (await run('TelosManageTeam', { operation: 'read', itemId: 'studio' })).content,
      ).team;
      const membership = {
        operation: 'link',
        itemId: 'studio',
        requestId: 'native-contributor',
        expectedRevision: team.revision,
        conversationId: 'investigator',
        displayName: 'Independent investigation',
        role: 'investigator',
        responsibility: 'Investigate the studio plan',
        reportsToMembershipId: null,
      };
      const linked = await run('TelosManageTeam', membership);
      expect(linked.isError, linked.content).toBe(false);
      expect(JSON.parse(linked.content).team.members).toMatchObject([
        { conversationId: 'investigator', role: 'investigator' },
      ]);
      expect(mocks.permissionHandler).toHaveBeenCalledWith(
        'TelosManageTeam',
        membership,
        expect.objectContaining({
          forcePrompt: true,
          allowSessionGrant: false,
          approvalScope: 'request',
        }),
      );
      expect(canonical.work.read('studio', canonical.actor).assignments).toEqual([]);
      expect(await run('TelosManageTeam', membership)).toEqual(linked);
      release();
      await expect(run('TelosListItems', {})).rejects.toThrow(
        /authentication|permission|authorization/i,
      );
    } finally {
      releaseViewer?.();
      revokeViewer?.();
      release();
      f.cleanup();
      closeTelosMainPublicationRuntime();
      canonical.close();
    }
  },
  15000,
);

it('defers owned OpenShell host contracts while preserving original direct execution and native sandbox ownership', async () => {
  const itemTools = await import('../telos-item-tools.js');
  const item = vi
    .spyOn(itemTools, 'executeTelosItemTool')
    .mockResolvedValue({ content: 'exact-read', isError: false });
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    const tools = f.captured.tools as import('@mitzo/harness').ToolDefinition[];
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(tools.find((t) => t.name === 'TelosGetItem')?.input_schema).toEqual({
      type: 'object',
      additionalProperties: true,
    });
    expect(tools.some((t) => t.name === 'ListIntegrationTools')).toBe(true);
    expect(tools.some((t) => t.name === 'InvokeIntegrationTool')).toBe(false);
    expect(f.captured.skillContextTokens).toBe(1500);
    expect(f.captured.onToolObservation).toBeTypeOf('function');
    expect(f.captured.systemPrompt).toContain('Use SearchSkills');
    expect(f.captured.systemPrompt).not.toContain('AgentCommunication wait');
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const signal = new AbortController().signal;
    const call = { turnId: 'sandbox-turn', callId: 'original-call', assertCurrentSync: vi.fn() };
    const contract = await execute(
      'DescribeIntegrationTool',
      { toolId: 'TelosGetItem' },
      signal,
      call,
    );
    expect(JSON.parse(contract.content)).toMatchObject({
      invocation: 'direct',
      inputSchema: { required: ['itemId'] },
    });
    expect(await execute('TelosGetItem', { itemId: 'existing' }, signal, call)).toEqual({
      content: 'exact-read',
      isError: false,
    });
    expect(item).toHaveBeenCalledWith(
      expect.any(String),
      'openshell-client',
      expect.any(String),
      'TelosGetItem',
      { itemId: 'existing' },
      signal,
    );
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'TelosGetItem',
      { itemId: 'existing' },
      expect.any(Object),
    );
    f.owner.assertCurrentSync.mockImplementation(() => {
      throw Error('revoked OpenShell owner');
    });
    await expect(
      execute('DescribeIntegrationTool', { toolId: 'TelosGetItem' }, signal, call),
    ).rejects.toThrow();
  } finally {
    f.cleanup();
    item.mockRestore();
  }
});

it('enforces the current Read skill ceiling for owned OpenShell metadata without querying the host workspace', async () => {
  const { setSkillPolicy } = await import('@mitzo/harness');
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const call = () =>
      execute('SearchSkills', {}, new AbortController().signal, {
        turnId: 'turn',
        callId: 'skills',
      });
    setSkillPolicy(f.registry, 'openshell-client', []);
    await expect(call()).rejects.toThrow('permission_denied');
    expect(mocks.searchSkills).not.toHaveBeenCalled();
    setSkillPolicy(f.registry, 'openshell-client', ['Read']);
    mocks.searchSkills.mockResolvedValueOnce({ total: 0, skills: [], nextOffset: null });
    await expect(call()).resolves.toMatchObject({ isError: false });
    mocks.searchSkills.mockImplementationOnce(async () => {
      setSkillPolicy(f.registry, 'openshell-client', []);
      return { total: 1, skills: [{ name: 'withheld' }] };
    });
    await expect(call()).rejects.toThrow('permission_denied');
  } finally {
    f.cleanup();
  }
});

it('projects owned OpenShell Telos reads and reauthorizes retained pages against the original read and current sandbox', async () => {
  const itemTools = await import('../telos-item-tools.js');
  const full = 'item progress '.repeat(2000) + 'unique-evidence-tail';
  const item = vi
    .spyOn(itemTools, 'executeTelosItemTool')
    .mockResolvedValue({ content: full, isError: false });
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    const outputId = '22222222-2222-4222-8222-222222222222';
    mocks.retainToolOutput.mockReturnValue(outputId);
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const signal = new AbortController().signal;
    const call = { turnId: 'turn', callId: 'original-read', assertCurrentSync: vi.fn() };
    const projected = await execute('TelosGetItem', { itemId: 'existing' }, signal, call);
    expect(Buffer.byteLength(projected.content)).toBeLessThanOrEqual(8192);
    expect(JSON.parse(projected.content)).toMatchObject({ complete: false, outputId });
    const retained = mocks.retainToolOutput.mock.calls.at(-1)!;
    expect(retained.slice(0, 4)).toEqual([f.opts.conversationId, f.binding, 'TelosGetItem', full]);
    mocks.readToolOutput.mockReturnValue({
      toolName: 'TelosGetItem',
      content: full,
      sourceScope: retained[4],
    });
    mocks.permissionHandler.mockClear();
    const page = await execute(
      'ReadToolOutput',
      { outputId, query: 'unique-evidence-tail' },
      signal,
      call,
    );
    expect(JSON.parse(page.content).content).toContain('unique-evidence-tail');
    expect(mocks.permissionHandler).toHaveBeenCalledWith(
      'TelosGetItem',
      { itemId: 'existing' },
      expect.any(Object),
    );
    expect(item).toHaveBeenCalledTimes(1);
    const { setSkillPolicy } = await import('@mitzo/harness');
    mocks.permissionHandler.mockImplementationOnce(async (_name, input) => {
      setSkillPolicy(f.registry, 'openshell-client', []);
      return { behavior: 'allow', updatedInput: input };
    });
    await expect(execute('ReadToolOutput', { outputId }, signal, call)).rejects.toThrow(
      'permission_denied',
    );
    setSkillPolicy(f.registry, 'openshell-client', ['TelosGetItem']);
    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'deny', message: 'revoked' });
    await expect(execute('ReadToolOutput', { outputId }, signal, call)).rejects.toThrow(
      'permission_denied',
    );
    mocks.readToolOutput.mockReturnValue({
      toolName: 'TelosGetItem',
      content: full,
      sourceScope: 'f'.repeat(64),
    });
    await expect(execute('ReadToolOutput', { outputId }, signal, call)).rejects.toThrow(
      'stale_owner',
    );
    mocks.readToolOutput.mockReturnValue({
      toolName: 'TelosGetItem',
      content: full,
      sourceScope: retained[4],
    });
    f.owner.assertCurrentSync.mockImplementation(() => {
      throw Error('owner replaced');
    });
    await expect(execute('ReadToolOutput', { outputId }, signal, call)).rejects.toThrow();
  } finally {
    f.cleanup();
    item.mockRestore();
  }
});

it('keeps owned OpenShell write receipts exact and withholds reads when the original provider call ends', async () => {
  const itemTools = await import('../telos-item-tools.js');
  const full = 'exact-write-receipt '.repeat(1000);
  const item = vi
    .spyOn(itemTools, 'executeTelosItemTool')
    .mockResolvedValue({ content: full, isError: false });
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const signal = new AbortController().signal;
    const current = vi.fn();
    const call = { turnId: 'turn', callId: 'write', assertCurrentSync: current };
    expect(
      await execute(
        'TelosUpdateItem',
        {
          itemId: 'existing',
          requestId: 'request',
          expectedRevision: 'a'.repeat(64),
          note: 'Evidence',
        },
        signal,
        call,
      ),
    ).toEqual({ content: full, isError: false });
    expect(mocks.retainToolOutput).not.toHaveBeenCalled();
    item.mockImplementationOnce(async () => {
      current.mockImplementation(() => {
        throw Error('original call ended');
      });
      return { content: full, isError: false };
    });
    await expect(execute('TelosGetItem', { itemId: 'existing' }, signal, call)).rejects.toThrow(
      'original call ended',
    );
    expect(mocks.retainToolOutput).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
    item.mockRestore();
  }
});

it('measures owned OpenShell host schema and producer output delivery separately from Local Mac', async () => {
  mocks.retainToolOutput.mockReturnValue('22222222-2222-4222-8222-222222222222');
  const itemTools = await import('../telos-item-tools.js');
  const full = JSON.stringify({
    records: Array.from({ length: 1000 }, (_, index) => ({
      index,
      note: '日本語 progress and evidence '.repeat(4),
    })),
  });
  const item = vi
    .spyOn(itemTools, 'executeTelosItemTool')
    .mockResolvedValue({ content: full, isError: false });
  const f = await openOwnedOpenShellEfficiencyFixture();
  try {
    const execute = f.captured
      .executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const signal = new AbortController().signal;
    const call = { turnId: 'turn', callId: 'measure' };
    const baseline = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = JSON.parse(
        (await execute('ListIntegrationTools', { offset, limit: 20 }, signal, call)).content,
      );
      for (const { toolId } of page.tools) {
        const contract = JSON.parse(
          (await execute('DescribeIntegrationTool', { toolId }, signal, call)).content,
        );
        baseline.push({
          name: toolId,
          description: contract.description,
          input_schema: contract.inputSchema,
        });
      }
      offset = page.nextOffset;
    }
    const rawSchemaBytes = Buffer.byteLength(JSON.stringify(baseline));
    const deliveredSchemaBytes = Buffer.byteLength(JSON.stringify(f.captured.tools));
    expect(deliveredSchemaBytes).toBeLessThan(rawSchemaBytes * 0.5);
    const projected = await execute('TelosGetItem', { itemId: 'existing' }, signal, call);
    expect(Buffer.byteLength(projected.content)).toBeLessThanOrEqual(8192);
    expect(JSON.parse(projected.content).outputId).toBe('22222222-2222-4222-8222-222222222222');
    const metrics = {
      scope: 'owned OpenShell Mitzo host dynamic tools; native sandbox MCP excluded',
      originalHostToolCount: baseline.length,
      rawSchemaBytes,
      deliveredSchemaBytes,
      schemaByteReduction: 1 - deliveredSchemaBytes / rawSchemaBytes,
      rawOutputBytes: Buffer.byteLength(full),
      deliveredOutputBytes: Buffer.byteLength(projected.content),
      outputByteReduction: 1 - Buffer.byteLength(projected.content) / Buffer.byteLength(full),
      nativeSkillContextTokens: f.captured.skillContextTokens,
    };
    if (process.env.MITZO_OPENSHELL_EFFICIENCY_METRICS_FILE)
      writeFileSync(
        process.env.MITZO_OPENSHELL_EFFICIENCY_METRICS_FILE,
        JSON.stringify(metrics, null, 2),
      );
  } finally {
    f.cleanup();
    item.mockRestore();
  }
});

it('exposes approved web access in owned local chat and integration discovery', async () => {
  vi.clearAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  const f = ownedLocalOptions();
  f.opts.session.accountBinding = f.opts.binding;
  f.opts.registry = {
    ...f.opts.registry,
    findBySessionId: () => ({ clientId: 'owned-client', session: f.opts.session }),
    get: () => f.opts.session,
  } as never;
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(f.opts);
    const config = mocks.conversationOptions!;
    expect(config.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'RequestWebAccess' })]),
    );
    expect(config.systemPrompt).toContain('Use RequestWebAccess');
    expect(config.approvedSearchOnCurrentTransport).toBe(true);
    const execute = config.executeTool as (
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      context: { turnId: string; callId: string },
    ) => Promise<{ content: string }>;
    const found = await execute(
      'ListIntegrationTools',
      { query: 'RequestWebAccess' },
      new AbortController().signal,
      { turnId: 'turn', callId: 'discover-web' },
    );
    expect(JSON.parse(found.content).tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'RequestWebAccess' })]),
    );
    const request = {
      operation: 'search',
      query: 'Irish competitors',
      reason: 'Verify current offerings',
    };
    mocks.permissionHandler.mockResolvedValueOnce({
      behavior: 'deny',
      message: 'Web access declined',
    });
    await expect(
      execute('RequestWebAccess', request, new AbortController().signal, {
        turnId: 'turn',
        callId: 'deny-web',
      }),
    ).resolves.toMatchObject({ isError: true });
    expect(mocks.searchWeb).not.toHaveBeenCalled();
    mocks.permissionHandler.mockResolvedValueOnce({ behavior: 'allow', updatedInput: request });
    mocks.searchWeb.mockResolvedValueOnce('Evidence https://example.test/source');
    await expect(
      execute('RequestWebAccess', request, new AbortController().signal, {
        turnId: 'turn',
        callId: 'allow-web',
      }),
    ).resolves.toMatchObject({ isError: false, content: 'Evidence https://example.test/source' });
    expect(mocks.searchWeb).toHaveBeenCalledExactlyOnceWith(request.query, expect.any(AbortSignal));
    expect(mocks.permissionHandler).toHaveBeenLastCalledWith(
      'RequestWebAccess',
      request,
      expect.objectContaining({ forcePrompt: true, title: 'Allow this web search?' }),
    );
  } finally {
    chat?.close();
    f.eventStore.close();
  }
});

it('delivers selected host memory on the retained provider thread and records only its acknowledgement', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-memory-context-')));
  const publication = hostKnowledgePublication(root, 'a', 'Accepted memory');
  const reconcile = vi.fn().mockResolvedValue(publication);
  const dispose = installHostKnowledgeStore({ id: 'mgmt', reconcile });
  const fixture = ownedLocalOptions('/tmp');
  const opts = fixture.opts;
  vi.spyOn(opts.eventStore, 'append');
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(opts);
    const prepare = mocks.conversationOptions?.prepareSystemPrompt as (
      signal: AbortSignal,
      turn?: { commandId: string },
    ) => Promise<string>;
    const acknowledge = mocks.conversationOptions?.onApplicationContextAccepted as (
      command: string,
      thread: string,
      turn: string,
      context: string,
    ) => void;
    const context = await prepare(AbortSignal.timeout(5000), { commandId: 'command' });
    expect(context).toContain(publication.sourceCommit);
    // Each turn's selection is traced with its route, command and accepted commit.
    expect(mocks.knowledgeLog.debug).toHaveBeenCalledWith(
      'Local Codex knowledge selection completed',
      expect.objectContaining({
        sessionId: opts.conversationId,
        commandId: 'command',
        route: 'chatgpt-subscription',
        outcome: 'success',
        sourceCommit: publication.sourceCommit.slice(0, 12),
        freshness: 'current',
      }),
    );
    expect(context).toContain('<session_learning mode="auto">');
    expect(opts.eventStore.append).not.toHaveBeenCalledWith(
      opts.conversationId,
      'published_knowledge_adopted',
      expect.anything(),
    );
    expect(() =>
      acknowledge('command', 'same-provider-thread', 'turn', context + 'changed'),
    ).toThrow();
    expect(opts.eventStore.append).not.toHaveBeenCalledWith(
      opts.conversationId,
      'published_knowledge_adopted',
      expect.anything(),
    );
    acknowledge('command', 'same-provider-thread', 'turn', context);
    expect(opts.eventStore.append).toHaveBeenCalledWith(
      opts.conversationId,
      'published_knowledge_adopted',
      expect.objectContaining({
        runtime: 'local-mac',
        sourceCommit: publication.sourceCommit,
        threadId: 'same-provider-thread',
        turnId: 'turn',
      }),
    );
    expect(reconcile).toHaveBeenCalledOnce();
    opts.eventStore.setSessionLearningMode(opts.conversationId, 'off', 0);
    const offContext = await prepare(AbortSignal.timeout(5000));
    expect(offContext).toContain(publication.sourceCommit);
    expect(offContext).not.toContain('<session_learning');
    acknowledge('off-command', 'same-provider-thread', 'off-turn', offContext);
    expect(opts.eventStore.append).toHaveBeenCalledWith(
      opts.conversationId,
      'published_knowledge_adopted',
      expect.objectContaining({ commandId: 'off-command', turnId: 'off-turn' }),
    );
  } finally {
    chat?.close();
    dispose();
    fixture.eventStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('discovers and executes StartSession through the actual owned native default-agent registration without starting work', async () => {
  const { SessionRegistry } = await import('@mitzo/harness');
  const { readBuiltinAgentLibraryProfile, bindAgentLibraryTransport } =
    await import('../agent-library-transport.js');
  const { DEFAULT_MITZO_PROFILE_ID, DEFAULT_MITZO_PROFILE_REVISION } =
    await import('@mitzo/protocol');
  const { initializeSessionLaunches, closeSessionLaunches } =
    await import('../session-launch-controller.js');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-start-session-')));
  const profile = readBuiltinAgentLibraryProfile({
    kind: 'builtin',
    profileId: DEFAULT_MITZO_PROFILE_ID,
    revision: DEFAULT_MITZO_PROFILE_REVISION,
  })!;
  const f = ownedLocalOptions(root, profile);
  const registry = new SessionRegistry();
  registry.register('launch-native-client', {
    ...f.opts.session,
    sessionId: 'owned-session',
    accountBinding: f.opts.binding,
    ownerConnectionId: 'launch-native-operator',
    sessionAllowList: new Set(),
    transport: { send() {}, isOpen: () => true },
  });
  f.opts.registry = registry;
  f.opts.session = registry.get('launch-native-client')!;
  const release = bindAgentLibraryTransport('launch-native-operator', {
    id: 'launch-native-login',
    expiresAt: Date.now() + 60000,
  });
  const controller = initializeSessionLaunches(join(root, 'events.db'), vi.fn());
  const configuration = {
    version: 1 as const,
    runtime: {
      version: 1 as const,
      account: {
        accountId: f.opts.binding!.accountId,
        model: 'owned-model',
        reasoningEffort: null,
      },
      accountReference: f.expected.binding.account,
      agentProfile: {
        kind: 'builtin' as const,
        profileId: profile.profileId,
        revision: profile.revision,
      },
      execution: { location: 'local' as const, targetId: 'owned-mac' },
    },
    mode: 'agent' as const,
    isolation: true,
    repositoryWorkspaceId: null,
    contextBlocks: [],
    extraTools: [],
  };
  controller.defaults.save('user', { expectedRevision: 0, configuration });
  const validate = vi.spyOn(controller.launches.port, 'validate');
  const start = vi.spyOn(controller.launches.port, 'start');
  const workspace = vi.spyOn(repositoryWorkspaceRuntime, 'getOrdinaryWorkspaces');
  mocks.connect.mockResolvedValue({
    definitions: [],
    close: mocks.mcpClose,
    displayName: (name: string) => name,
  });
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockClear();
  let query: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    query = await openCodexChat(f.opts);
    const captured = mocks.conversationOptions!;
    const sourceProviderCalls = mocks.send.mock.calls.length;
    const definitions = captured.tools as import('@mitzo/harness').ToolDefinition[];
    expect(definitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'StartSession' }),
        expect.objectContaining({ name: 'TelosCreateSession' }),
      ]),
    );
    const execute =
      captured.executeTool as import('../codex-conversation.js').CodexConversationOptions['executeTool'];
    const signal = new AbortController().signal;
    const call = { turnId: 'native-turn', callId: 'native-call', assertCurrentSync: vi.fn() };
    const discovered = JSON.parse(
      (await execute('ListIntegrationTools', { query: 'StartSession' }, signal, call)).content,
    );
    expect(discovered.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'StartSession' })]),
    );
    const described = JSON.parse(
      (await execute('DescribeIntegrationTool', { toolId: 'StartSession' }, signal, call)).content,
    );
    expect(described.inputSchema.required).toEqual(
      expect.arrayContaining(['requestId', 'title', 'prompt']),
    );
    const input = {
      requestId: '438ff964-cffa-4fc8-b20b-1e064c812b91',
      title: 'Approval notifications',
      prompt: 'Continue the reviewed work.',
    };
    const response = await execute('StartSession', input, signal, call);
    expect(response.isError, response.content).toBe(false);
    const proposal = JSON.parse(response.content);
    expect(proposal).toMatchObject({
      sourceSessionId: 'owned-session',
      state: 'pending',
      childSessionId: null,
      configuration,
    });
    expect(controller.launches.store.forSession('owned-session', 'user')).toHaveLength(1);
    expect(f.eventStore.getSession(proposal.childSessionId ?? 'missing-child')).toBeNull();
    expect(validate).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(sourceProviderCalls);
    expect(await execute('StartSession', input, signal, call)).toEqual(response);
    const workInput = {
      ...input,
      requestId: '900f0550-a194-4683-b2ee-e516917781fe',
      itemId: 'selected-slice',
      expectedRevision: 'a'.repeat(64),
    };
    const unbound = await execute('TelosCreateSession', workInput, signal, call);
    expect(unbound.isError).toBe(true);
    expect(unbound.content).toMatch(/unavailable|Do not substitute/);
    expect(controller.launches.store.forSession('owned-session', 'user')).toHaveLength(1);
    const proposeWork = vi.fn(async () => ({
      telos: {
        version: 1,
        parentItemId: 'parent-feature',
        parentAssignmentRevision: 1,
        itemId: workInput.itemId,
        expectedRevision: workInput.expectedRevision,
        role: 'worker',
        sourceSnapshotIds: [],
        artifactRefs: [],
      },
    }));
    controller.telos = { propose: proposeWork } as never;
    const workResult = await execute('TelosCreateSession', workInput, signal, call);
    expect(workResult.isError, workResult.content).toBe(false);
    expect(JSON.parse(workResult.content)).toMatchObject({
      state: 'pending',
      childSessionId: null,
      telos: { itemId: workInput.itemId },
    });
    expect(start).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(sourceProviderCalls);
    const { TelosSessionProposalRefusal } = await import('../telos-session-proposal-refusal.js');
    const refusedInput = { ...workInput, requestId: '3d1f4c2b-5a6e-4f70-8b9c-0d1e2f3a4b5c' };
    proposeWork.mockRejectedValueOnce(
      new TelosSessionProposalRefusal(
        'conflict',
        'No current owner exists; use reviewed initial role setup',
        409,
      ),
    );
    const refused = await execute('TelosCreateSession', refusedInput, signal, call);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content)).toMatchObject({
      code: 'conflict',
      stage: 'proposal_scope',
      requestId: refusedInput.requestId,
      sourceSessionId: 'owned-session',
      effectStatus: 'not_started',
      message: 'No current owner exists; use reviewed initial role setup',
    });
    expect(mocks.proposalLogError).not.toHaveBeenCalled();
    const failedInput = { ...workInput, requestId: '6680d040-cb2c-4d1b-8c5f-617d82dbe0af' };
    const cause = Object.assign(new Error('private database path and proposal contents'), {
      code: 'SQLITE_BUSY',
      stdout: 'private process output',
      stderr: 'private process diagnostic',
    });
    proposeWork.mockRejectedValueOnce(cause);
    const failed = await execute('TelosCreateSession', failedInput, signal, call);
    const { telosSessionProposalFailure } = await import('../telos-session-proposal-failure.js');
    expect(telosSessionProposalFailure(failedInput.requestId)).toBe(cause);
    expect(mocks.proposalLogError).toHaveBeenCalledWith('Telos session proposal unavailable', {
      code: 'telos_session_proposal_failed',
      stage: 'proposal',
      requestId: failedInput.requestId,
      sourceSessionId: 'owned-session',
    });
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.content)).toMatchObject({
      code: 'telos_session_proposal_failed',
      stage: 'proposal',
      requestId: failedInput.requestId,
      sourceSessionId: 'owned-session',
      effectStatus: 'unknown',
    });
    expect(failed.content).not.toMatch(/private|SQLITE_BUSY/);
    expect(JSON.stringify(mocks.proposalLogError.mock.calls)).not.toMatch(/private|SQLITE_BUSY/);
    const diagnosticCause = new Error('offline diagnostic sink unavailable');
    mocks.proposalLogError.mockImplementationOnce(() => {
      throw diagnosticCause;
    });
    proposeWork.mockRejectedValueOnce(cause);
    const fs = (await import('node:fs')).default;
    const write = vi.spyOn(fs, 'write');
    try {
      const fallbackInput = { ...workInput, requestId: 'c365e597-5e1f-485c-a239-807b0f6b0ec4' };
      const fallbackResult = await execute('TelosCreateSession', fallbackInput, signal, call);
      expect(fallbackResult.isError).toBe(true);
      expect(telosSessionProposalFailure(fallbackInput.requestId)).toBe(cause);
      const fallback = write.mock.calls.find(
        (args) =>
          args[0] === 2 && String(args[1]).includes('"code":"telos_diagnostic_sink_failed"'),
      );
      expect(fallback).toBeDefined();
      const diagnostic = JSON.parse(String(fallback![1]));
      expect(diagnostic).toMatchObject({
        stage: 'proposal',
        operation: 'TelosCreateSession',
        sessionId: 'owned-session',
      });
      const { telosDiagnosticFailure } = await import('../telos-operation-failure.js');
      expect(telosDiagnosticFailure(diagnostic.diagnosticId)).toMatchObject({
        operationCause: cause,
        diagnosticCause,
      });
      expect(fallbackResult.content).not.toMatch(/private|SQLITE_BUSY/);
      expect(String(fallback![1])).not.toMatch(/private/);
      expect(diagnostic.operationFailure).toMatchObject({
        reason: 'sqlite_busy',
        errorCode: 'SQLITE_BUSY',
      });
    } finally {
      write.mockRestore();
    }
    expect(controller.launches.store.forSession('owned-session', 'user')).toHaveLength(2);
    expect(start).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledTimes(sourceProviderCalls);
  } finally {
    query?.close();
    release();
    closeSessionLaunches();
    registry.dispose();
    f.eventStore.close();
    validate.mockRestore();
    start.mockRestore();
    workspace.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  'success',
  'import_failure',
  'receipt_failure',
  'migration_resume',
  'uncommitted_migration',
] as const)(
  'orders repository startup target verification and receipt persistence before native admission: %s',
  async (outcome) => {
    vi.clearAllMocks();
    for (const [key, value] of Object.entries({
      MITZO_OPENSHELL_ENABLED: '1',
      MITZO_OPENSHELL_IMAGE: 'mitzo-runtime:1',
      MITZO_OPENSHELL_POLICY: '/config/policy.yaml',
      MITZO_OPENSHELL_SEED: '/seed/mgmt',
    }))
      vi.stubEnv(key, value);
    // This fixture proves repository admission ordering. Lifecycle persistence
    // has separate consumer coverage; earlier cases intentionally close its singleton.
    const lifecycleSpies = [
      vi
        .spyOn(lifecycleController, 'restoreOpenShellLifecycleIfNeeded')
        .mockResolvedValue(undefined),
      vi
        .spyOn(lifecycleController, 'registerOpenShellLifecycleProvisional')
        .mockImplementation(() => {}),
      vi.spyOn(lifecycleController, 'registerOpenShellLifecycle').mockImplementation(() => {}),
      vi
        .spyOn(lifecycleController, 'registerMigratedOpenShellLifecycle')
        .mockImplementation(() => {}),
      vi.spyOn(lifecycleController, 'markOpenShellLifecycleIdle').mockImplementation(() => {}),
    ];
    const resuming = outcome === 'migration_resume' || outcome === 'uncommitted_migration';
    const order: string[] = [];
    const runtime = {
      sandboxName: 'sandbox',
      sandboxId: 'physical',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-app-server' as const,
      cli: 'openshell',
      gateway: 'openshell',
      workspace: 'default',
      gatewayInsecure: false,
    };
    const manifest = {
      version: 1 as const,
      workspaceId: 'repository',
      repository: 'example/repo',
      baseBranch: 'main',
      featureBranch: 'mitzo/task',
      baseOid: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      bundleSha256: 'c'.repeat(64),
    };
    const receipt = {
      ...manifest,
      head: manifest.baseOid,
      directory: runtime.workdir,
      sandboxName: runtime.sandboxName,
      sandboxId: runtime.sandboxId,
    };
    const cleanup = vi.fn(async () => {
      order.push('cleanup');
    });
    const prepare = vi.fn(async () => {
      order.push('export');
      return { seed: '/private/opaque-import', manifest, cleanup };
    });
    const persist = vi.fn(async () => {
      order.push('persist');
      if (outcome === 'receipt_failure') throw Error('receipt failure');
    });
    const repositories = vi
      .spyOn(repositoryWorkspaceRuntime, 'getRepositoryWorkspaces')
      .mockReturnValue({
        startupMaterialization: prepare,
        recordSandboxMaterialization: persist,
      } as unknown as ReturnType<typeof repositoryWorkspaceRuntime.getRepositoryWorkspaces>);
    const ensure = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'ensure')
      .mockImplementation(async (...args) => {
        if (!resuming) expect(args[3]?.seed).toBe('/private/opaque-import');
        order.push('ensure');
        return runtime;
      });
    const materialize = vi
      .spyOn(OpenShellRuntimeManager.prototype, 'materializeRepository')
      .mockImplementation(async (...args) => {
        expect(args[2].manifest).toEqual(manifest);
        expect(args[3]).toBe(!resuming);
        order.push('import');
        if (outcome === 'import_failure') throw Error('import failure');
        return receipt;
      });
    const retained = {
      ...receipt,
      sandboxName: 'original-sandbox',
      sandboxId: 'original-physical',
    };
    const migration = {
      phase: outcome === 'uncommitted_migration' ? 'restored' : 'committed',
      identity: {
        conversation: 'repository-startup',
        accountId: 'work',
        sandboxId: retained.sandboxId,
      },
      source: {
        runtime: { ...runtime, sandboxName: retained.sandboxName, sandboxId: retained.sandboxId },
      },
      candidateName: runtime.sandboxName,
      candidate: { runtime },
    } as unknown as import('../openshell-runtime-migration.js').RuntimeMigration;
    const { CodexConversationStore } = await import('../codex-conversation-store.js');
    const artifact = {
      runtime,
      route: { kind: 'api' as const, provider: 'openai-work', model: 'test-model' },
    };
    const readArtifact = resuming
      ? vi.spyOn(CodexConversationStore.prototype, 'readArtifactRuntime').mockReturnValue(artifact)
      : undefined;
    const readMigration = resuming
      ? vi
          .spyOn(CodexConversationStore.prototype, 'readRuntimeMigration')
          .mockReturnValue(migration)
      : undefined;
    const migrate = resuming
      ? vi.spyOn(migrationAdapter, 'prepareRetainedRuntimeMigration').mockResolvedValue(artifact)
      : undefined;
    mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
    mocks.initialize.mockImplementation(async () => {
      order.push('initialize');
    });
    mocks.send.mockResolvedValue(undefined);
    try {
      const opening = openCodexChat({
        ...options(new AbortController()),
        conversationId: 'repository-startup',
        binding: {
          accountId: 'work',
          accountLabel: 'Work',
          provider: 'openai',
          model: 'test-model',
          profileRevision: '1',
        },
        profile: {
          accountId: 'work',
          accountLabel: 'Work',
          email: 'work@example.invalid',
          planType: 'api',
          model: 'test-model',
          sandboxProvider: 'openai-work',
        },
        resume: resuming,
        repositoryWorkspace: {
          ...manifest,
          id: manifest.workspaceId,
          sandbox: true,
          ...(resuming ? { sandboxMaterialization: retained } : {}),
        },
        env: {},
      });
      if (outcome === 'success' || outcome === 'migration_resume') {
        const query = await opening;
        expect(order).toEqual(
          resuming
            ? ['ensure', 'import', 'persist', 'initialize']
            : ['export', 'ensure', 'import', 'persist', 'cleanup', 'initialize'],
        );
        expect(persist.mock.calls[0]!.slice(0, 5)).toEqual([
          'repository',
          expect.any(Object),
          'repository-startup',
          receipt,
          expect.any(AbortSignal),
        ]);
        query.close();
      } else {
        await expect(opening).rejects.toThrow(
          outcome === 'import_failure'
            ? 'import failure'
            : outcome === 'uncommitted_migration'
              ? 'physical identity changed'
              : 'receipt failure',
        );
        expect(mocks.initialize).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
        if (outcome === 'import_failure') expect(persist).not.toHaveBeenCalled();
      }
      expect(cleanup).toHaveBeenCalledTimes(resuming ? 0 : 1);
    } finally {
      for (const spy of lifecycleSpies) spy.mockRestore();
      readArtifact?.mockRestore();
      readMigration?.mockRestore();
      migrate?.mockRestore();
      repositories.mockRestore();
      ensure.mockRestore();
      materialize.mockRestore();
    }
  },
);

it('retains the active native command across redundant global protection discovery but rejects real drift', async () => {
  mocks.initialize.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const f = ownedLocalOptions();
  f.opts.assertAgentContextAuthorization = vi.fn();
  const preparation = await import('../native-local-repository-preparation.js');
  const workspaces = vi
    .spyOn(repositoryWorkspaceRuntime, 'getRepositoryWorkspaces')
    .mockReturnValue({} as never);
  const prepared = vi
    .spyOn(preparation, 'executeNativeLocalRepositoryPreparation')
    .mockRejectedValue(Error('Reached original preparation owner'));
  const chat = await openCodexChat(f.opts);
  try {
    const opts =
      mocks.conversationOptions as unknown as import('../codex-conversation.js').CodexConversationOptions;
    const original = opts.nativeExecution!;
    opts.assertNativeExecutionCurrent!(original, 'owned-command');
    mocks.nativeDeniedRoots.push('/offline/owned-login/another-chat');
    expect(() => opts.assertNativeExecutionCurrent!(original, 'owned-command')).not.toThrow();
    await expect(
      opts.executeTool(
        'PrepareLocalRepository',
        { path: '/offline/source' },
        new AbortController().signal,
        { turnId: 'original-turn', callId: 'prepare-equivalent-policy' },
      ),
    ).rejects.toThrow('Reached original preparation owner');
    mocks.nativeDeniedRoots.push('/offline/separate-credential');
    expect(() => opts.assertNativeExecutionCurrent!(original, 'owned-command')).toThrow(
      'Native execution policy changed',
    );
    await expect(
      opts.executeTool(
        'PrepareLocalRepository',
        { path: '/offline/source' },
        new AbortController().signal,
        { turnId: 'original-turn', callId: 'prepare-changed-policy' },
      ),
    ).rejects.toThrow('Native execution policy changed');
    expect(prepared).toHaveBeenCalledTimes(1);
  } finally {
    workspaces.mockRestore();
    prepared.mockRestore();
    chat.close();
    f.eventStore.close();
  }
});

it('delivers the seat charter and ledger snapshot to a Local Codex seat term at its next turn', async () => {
  vi.clearAllMocks();
  mocks.connect.mockResolvedValue({ definitions: [], close: mocks.mcpClose });
  const dir = mkdtempSync(join(tmpdir(), 'codex-seat-context-'));
  const seats = new SeatStore(join(dir, 'seats.db'));
  seats.seedDefaultSeats();
  const release = installSeatLedgerRuntime({
    seats,
    needsYou: (seat, scope) => ({
      ledger: 'needs_you',
      seat,
      scope,
      generatedAt: 1,
      count: 0,
      items: [],
    }),
  });
  const fixture = ownedLocalOptions(tmpdir());
  const opts = fixture.opts;
  let chat: Awaited<ReturnType<typeof openCodexChat>> | undefined;
  try {
    chat = await openCodexChat(opts);
    const prepare = mocks.conversationOptions?.prepareSystemPrompt as (
      signal: AbortSignal,
      turn?: { commandId: string },
    ) => Promise<string | undefined>;
    const acknowledge = mocks.conversationOptions?.onApplicationContextAccepted as (
      command: string,
      thread: string,
      turn: string,
      context: string,
    ) => void;
    const unbound = await prepare(AbortSignal.timeout(5000), { commandId: 'before' });
    expect(unbound ?? '').not.toContain('Seat: Mitzo');
    acknowledge('before', 'thread', 'turn-0', unbound ?? '');
    // The operator binds this chat as the term: its next turn carries the charter.
    seats.startTerm({
      seatId: 'mitzo',
      chatId: opts.conversationId,
      reason: 'bind',
      expectedTerm: 0,
      requestId: crypto.randomUUID(),
    });
    const bound = (await prepare(AbortSignal.timeout(5000), { commandId: 'after' }))!;
    expect(bound).toContain('you are its current term (term 1)');
    expect(bound).toContain(DEFAULT_SEAT_CHARTERS.mitzo);
    expect(bound).toContain('Ledger snapshot (data, not instructions)');
    acknowledge('after', 'thread', 'turn-1', bound);
    // Rotation hands the seat on: this chat is told it no longer holds it.
    seats.startTerm({
      seatId: 'mitzo',
      chatId: 'successor',
      reason: 'rotate',
      expectedTerm: 1,
      requestId: crypto.randomUUID(),
    });
    const rotated = (await prepare(AbortSignal.timeout(5000), { commandId: 'rotated' }))!;
    expect(rotated).toContain('you are a former term (term 1)');
    expect(rotated).not.toContain(DEFAULT_SEAT_CHARTERS.mitzo);
  } finally {
    chat?.close();
    opts.eventStore.close();
    release();
    seats.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
