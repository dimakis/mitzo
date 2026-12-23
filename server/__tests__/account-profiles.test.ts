import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
beforeEach(resetOfflineUserEnvironment);
import {
  AccountProfiles,
  LEGACY_MODELS,
  modelAcceptsImagesForBinding,
  resolveAccountSelection,
  resolveEffectiveAccountSelection,
} from '../account-profiles.js';
import { V2SendMessage } from '@mitzo/protocol';

// Pass-through logger that records structured warnings, so diagnostics
// emitted by module-level loggers can be asserted.
const loggedWarnings = vi.hoisted(
  () => [] as { module: string; message: string; ctx?: Record<string, unknown> }[],
);
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return {
        ...logger,
        warn: (message: string, ctx?: Record<string, unknown>) => {
          loggedWarnings.push({ module, message, ctx });
          logger.warn(message, ctx);
        },
      };
    },
  };
});

const brokerDiscovery = vi.hoisted(() => ({
  ensure: vi.fn(),
  initialize: vi.fn(),
  request: vi.fn(),
  close: vi.fn(),
  runtimeConfig: vi.fn(),
  managerConfigs: [] as unknown[],
  launch: vi.fn(),
  hostLaunch: vi.fn(),
  pinnedHostLaunch: vi.fn(),
  hostObservation: vi.fn(),
  hostCurrent: vi.fn(),
}));

vi.mock('../ordinary-local-codex-host-runtime.js', async (original) => ({
  ...(await original<typeof import('../ordinary-local-codex-host-runtime.js')>()),
  OrdinaryLocalCodexHostRuntime: class {
    observe = brokerDiscovery.hostObservation;
    assertCurrentSync = brokerDiscovery.hostCurrent;
  },
}));

vi.mock('../openshell-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../openshell-runtime.js')>()),
  openShellRuntimeConfig: brokerDiscovery.runtimeConfig,
  OpenShellRuntimeManager: class {
    constructor(config: unknown) {
      brokerDiscovery.managerConfigs.push(config);
    }
    ensure = brokerDiscovery.ensure;
  },
}));
vi.mock('../codex-app-server-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-app-server-client.js')>()),
  CodexAppServerClient: {
    launchOpenShell: brokerDiscovery.launch,
    launch: brokerDiscovery.hostLaunch,
    launchPreflight: brokerDiscovery.pinnedHostLaunch,
  },
}));

const profile = {
  id: 'work',
  label: 'Work Vertex',
  provider: 'anthropic-vertex',
  projectId: 'work-project',
  region: 'us-east5',
  credentialRef: '/server/credentials/work-adc.json',
  models: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }],
};

describe('explicit account binding', () => {
  it('resolves and constructs the SDK environment from one supplied profile snapshot', () => {
    const profiles = new AccountProfiles([profile]);
    const binding = resolveAccountSelection(
      { accountId: 'work', model: 'claude-sonnet-4-6' },
      null,
      false,
      profiles,
    )!;
    expect(profiles.sdkEnv(binding, {}).ANTHROPIC_VERTEX_PROJECT_ID).toBe('work-project');
  });
  it('sends only account IDs through the mobile protocol', () => {
    expect(
      V2SendMessage.parse({
        type: 'send',
        sessionId: null,
        prompt: 'hello',
        clientMsgId: 'm1',
        accountId: 'work',
        model: 'claude-sonnet-4-6',
      }).accountId,
    ).toBe('work');
  });
  it('exposes a public catalog without credential references or project configuration', () => {
    const catalog = new AccountProfiles([profile]).catalog();
    expect(catalog[0]).toMatchObject({
      id: 'work',
      provider: 'anthropic-vertex',
      billing: 'google-cloud',
      models: profile.models,
    });
    expect(JSON.stringify(catalog)).not.toContain('/server/credentials');
    expect(JSON.stringify(catalog)).not.toContain('work-project');
  });
  it('binds private operator-qualified paid reasoning rates to exact model and profile revision', () => {
    const paidReasoningRates = { 'claude-sonnet-4-6': { inputPerMillion: 2, outputPerMillion: 8 } };
    const configured = new AccountProfiles([{ ...profile, paidReasoningRates }]);
    const binding = configured.resolve('work', 'claude-sonnet-4-6');
    expect(configured.paidReasoningRate(binding)).toEqual(paidReasoningRates['claude-sonnet-4-6']);
    expect(JSON.stringify(configured.catalog())).not.toContain('paidReasoningRates');
    expect(binding.profileRevision).not.toBe(
      new AccountProfiles([profile]).resolve('work', 'claude-sonnet-4-6').profileRevision,
    );
    const changed = new AccountProfiles([
      {
        ...profile,
        paidReasoningRates: { 'claude-sonnet-4-6': { inputPerMillion: 2, outputPerMillion: 9 } },
      },
    ]);
    expect(() => changed.paidReasoningRate(binding)).toThrow(/changed/i);
    expect(
      new AccountProfiles([profile]).paidReasoningRate(
        new AccountProfiles([profile]).resolve('work', 'claude-sonnet-4-6'),
      ),
    ).toBeUndefined();
    for (const rate of [
      { inputPerMillion: -1, outputPerMillion: 2 },
      { inputPerMillion: 0, outputPerMillion: 0 },
      { inputPerMillion: Infinity, outputPerMillion: 2 },
      { inputPerMillion: 2, outputPerMillion: 8, credential: 'secret' },
    ])
      expect(
        () =>
          new AccountProfiles([{ ...profile, paidReasoningRates: { 'claude-sonnet-4-6': rate } }]),
      ).toThrow();
  });
  it('validates account and model without fallback', () => {
    const profiles = new AccountProfiles([profile]);
    expect(() => profiles.resolve('personal', 'claude-sonnet-4-6')).toThrow(/account/i);
    expect(() => profiles.resolve('work', 'gpt-5')).toThrow(/model/i);
    expect(() => profiles.resolve('work')).toThrow(/model/i);
  });
  it('pins billing and credentials and rejects changed configuration on resume', () => {
    const profiles = new AccountProfiles([profile]);
    const binding = profiles.resolve('work', 'claude-sonnet-4-6');
    expect(binding).toMatchObject({
      accountId: 'work',
      provider: 'anthropic-vertex',
      model: 'claude-sonnet-4-6',
    });
    expect(profiles.resume(binding)).toEqual(binding);
    expect(() =>
      new AccountProfiles([{ ...profile, projectId: 'personal' }]).resume(binding),
    ).toThrow(/changed/i);
    expect(() =>
      new AccountProfiles([{ ...profile, credentialRef: '/other.json' }]).resume(binding),
    ).toThrow(/changed/i);
  });
  it('pins an explicit Vertex sandbox provider without exporting host ADC material', () => {
    const configured = {
      ...profile,
      sandboxProvider: 'vertex-work',
      sandboxProviderId: 'vertex-provider-id',
    };
    const profiles = new AccountProfiles([configured]);
    const binding = profiles.resolve('work', 'claude-sonnet-4-6');
    expect(profiles.vertexSandboxRoute(binding)).toEqual({
      provider: 'vertex-work',
      providerId: 'vertex-provider-id',
      projectId: 'work-project',
      region: 'us-east5',
      model: 'claude-sonnet-4-6',
    });
    expect(() => new AccountProfiles([profile]).vertexSandboxRoute(binding)).toThrow(/changed/i);
    expect(() =>
      new AccountProfiles([profile]).vertexSandboxRoute(
        new AccountProfiles([profile]).resolve('work', 'claude-sonnet-4-6'),
      ),
    ).toThrow(/sandbox provider/i);
    expect(JSON.stringify(profiles.catalog())).not.toContain('vertex-work');
    expect(JSON.stringify(profiles.vertexSandboxRoute(binding))).not.toContain('credentials');
    expect(() =>
      new AccountProfiles([{ ...configured, sandboxProviderId: 'rotated' }]).resume(binding),
    ).toThrow(/changed/i);
    expect(() => new AccountProfiles([{ ...profile, sandboxProvider: 'vertex-work' }])).toThrow();
  });
  it('constructs SDK environment with explicit credentials and removes alternate billing routes', () => {
    const profiles = new AccountProfiles([profile]);
    const binding = profiles.resolve('work', 'claude-sonnet-4-6');
    const env = profiles.sdkEnv(binding, {
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'secret',
      ANTHROPIC_AUTH_TOKEN: 'secret',
      ANTHROPIC_BASE_URL: 'http://proxy',
      CLAUDE_CODE_USE_BEDROCK: '1',
      OPENAI_API_KEY: 'personal',
      GOOGLE_APPLICATION_CREDENTIALS: '/wrong.json',
      GOOGLE_CLOUD_QUOTA_PROJECT: 'wrong-billing-project',
      GOOGLE_CLOUD_PROJECT: 'wrong-project',
      GCLOUD_PROJECT: 'wrong-project',
      GOOGLE_AUTH_TOKEN: 'unowned-token',
      GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'other.invalid',
      GH_TOKEN: 'controller-publisher',
      GITHUB_TOKEN: 'controller-publisher-fallback',
    });
    expect(env).toMatchObject({
      PATH: '/bin',
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_VERTEX_PROJECT_ID: 'work-project',
      CLOUD_ML_REGION: 'us-east5',
      GOOGLE_APPLICATION_CREDENTIALS: profile.credentialRef,
    });
    for (const key of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'OPENAI_API_KEY',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GOOGLE_CLOUD_QUOTA_PROJECT',
      'GOOGLE_CLOUD_PROJECT',
      'GCLOUD_PROJECT',
      'GOOGLE_AUTH_TOKEN',
      'GOOGLE_CLOUD_UNIVERSE_DOMAIN',
    ])
      expect(env[key]).toBeUndefined();
  });
  it('rejects duplicate IDs, inline secrets and unimplemented providers', () => {
    expect(() => new AccountProfiles([profile, profile])).toThrow();
    expect(() => new AccountProfiles([{ ...profile, apiKey: 'secret' }])).toThrow();
    expect(() => new AccountProfiles([{ ...profile, provider: 'openai' }])).toThrow();
  });
});

describe('saved selection policy', () => {
  it('resets omitted reasoning when an explicit startup selection changes model', () => {
    const binding = new AccountProfiles([profile]).resolve('work', 'claude-sonnet-4-6');
    expect(
      resolveEffectiveAccountSelection(
        { accountId: 'work', model: 'other' },
        { selectedModel: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        binding,
      ),
    ).toEqual({ model: 'other', reasoningEffort: null });
  });

  it('never upgrades a legacy session into a different billing account', async () => {
    const { resolveAccountSelection } = await import('../account-profiles.js');
    expect(() =>
      resolveAccountSelection({ accountId: 'work', model: 'sonnet' }, null, true),
    ).toThrow(/new task/i);
    expect(resolveAccountSelection({}, null, true)).toBeUndefined();
  });
  it('keeps the account bound while allowing a validated model switch', async () => {
    const { resolveAccountSelection } = await import('../account-profiles.js');
    const profiles = new AccountProfiles([
      { ...profile, models: [...profile.models, { id: 'other', label: 'Other' }] },
    ]);
    const binding = profiles.resolve('work', 'claude-sonnet-4-6');
    expect(() => resolveAccountSelection({ accountId: 'other' }, binding, true)).toThrow(
      /original account/i,
    );
    expect(
      resolveAccountSelection({ accountId: 'work', model: 'other' }, binding, true, profiles),
    ).toEqual(binding);
    expect(() =>
      resolveAccountSelection({ accountId: 'work', model: 'missing' }, binding, true, profiles),
    ).toThrow(/model/i);
  });
});

describe('work OpenAI API profile', () => {
  const api = {
    id: 'work-api',
    label: 'Work OpenAI',
    provider: 'openai',
    credentialRef: { provider: 'keychain', service: 'mitzo', account: 'work' },
    sandboxProvider: 'openai-work',
    models: [
      {
        id: 'test-model',
        label: 'Test model',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
      },
    ],
  };
  it('publishes API billing without exposing its secret-store reference', () => {
    const profiles = new AccountProfiles([api]);
    const binding = profiles.resolve('work-api', 'test-model');
    expect(profiles.apiCredential(binding)).toEqual(api.credentialRef);
    expect(profiles.catalog()[0]).toMatchObject({
      provider: 'openai',
      billing: 'openai-api',
      capabilities: { images: false },
      models: api.models,
    });
    expect(JSON.stringify(profiles.catalog())).not.toContain('keychain');
    expect(() => profiles.sdkEnv(binding, {})).toThrow('native');
    expect(() =>
      new AccountProfiles([
        { ...api, credentialRef: { ...api.credentialRef, account: 'other' } },
      ]).resume(binding),
    ).toThrow('changed');
    expect(() =>
      new AccountProfiles([{ ...api, sandboxProvider: 'openai-other' }]).resume(binding),
    ).toThrow('changed');
    const unbound: Record<string, unknown> = { ...api };
    delete unbound.sandboxProvider;
    expect(() => new AccountProfiles([unbound])).not.toThrow();
  });

  it('validates live native model and thinking changes against the bound catalog', () => {
    const profiles = new AccountProfiles([
      {
        ...api,
        models: [
          ...api.models,
          { id: 'other-model', label: 'Other model', reasoningEfforts: ['low'] },
        ],
      },
    ]);
    const binding = profiles.resolve('work-api', 'test-model');
    expect(() => profiles.validateModelSelection(binding, 'other-model', 'low')).not.toThrow();
    expect(() => profiles.validateModelSelection(binding, 'missing-model', 'low')).toThrow(
      /model/i,
    );
    expect(() => profiles.validateModelSelection(binding, 'other-model', 'high')).toThrow(
      /thinking/i,
    );
  });

  it('does not advertise or accept Nano while API sessions require tools', () => {
    const profiles = new AccountProfiles([
      {
        ...api,
        models: [
          { id: 'gpt-5.4-nano', label: 'GPT-5.4 Nano' },
          { id: 'gpt-5.4-nano-2026-09-01', label: 'GPT-5.4 Nano dated' },
          { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
        ],
      },
    ]);
    expect(profiles.catalog()[0].models.map((model) => model.id)).toEqual(['gpt-5.4-mini']);
    expect(() => profiles.resolve('work-api', 'gpt-5.4-nano')).toThrow(/model/i);
    const persisted = profiles.resolve('work-api', 'gpt-5.4-mini');
    expect(() => profiles.resume({ ...persisted, model: 'gpt-5.4-nano' })).toThrow(/model/i);
  });

  it('omits a Nano-only API profile without invalidating other accounts', () => {
    const profiles = new AccountProfiles([
      { ...api, models: [{ id: 'gpt-5.4-nano', label: 'GPT-5.4 Nano' }] },
      profile,
    ]);
    expect(profiles.catalog().map((account) => account.id)).toEqual(['work']);
  });
});

describe('brokered ChatGPT subscription profile', () => {
  const subscription = {
    id: 'personal',
    label: 'Personal ChatGPT',
    provider: 'openai-codex',
    email: 'person@example.test',
    planType: 'pro',
    sandboxProvider: 'personal-chatgpt',
    sandboxProviderType: 'openai-codex-oauth',
    sandboxProviderId: 'provider-object-1',
    sandboxGrantId: 'grant-generation-1',
    models: [{ id: 'gpt-test', label: 'GPT test' }],
  };

  const runtimeConfig = {
    cli: 'openshell',
    image: 'image',
    policy: '/policy',
    seed: '/seed',
    serviceProviders: ['github'],
    workspace: 'default',
    gateway: 'openshell',
    gatewayInsecure: false,
    createDetached: true,
    sandboxIdLength: 13,
    workdir: '/sandbox/workspaces/mgmt',
    webSearch: 'disabled' as const,
  };
  const discoveryPage = () => ({
    data: [
      {
        model: 'gpt-5.6-sol',
        displayName: 'Sol',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        defaultReasoningEffort: 'low',
      },
      {
        model: 'gpt-5.6-terra',
        displayName: 'Terra',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
        defaultReasoningEffort: 'medium',
      },
    ],
    nextCursor: null,
  });
  function prepareBrokeredTransport() {
    vi.clearAllMocks();
    brokerDiscovery.managerConfigs.length = 0;
    brokerDiscovery.initialize.mockResolvedValue(undefined);
    brokerDiscovery.runtimeConfig.mockReturnValue(runtimeConfig);
    brokerDiscovery.ensure.mockResolvedValue({
      sandboxName: 'model-discovery',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-subscription-app-server',
    });
    brokerDiscovery.launch.mockReturnValue({
      initialize: brokerDiscovery.initialize,
      request: brokerDiscovery.request,
      close: brokerDiscovery.close,
    });
  }

  it('preserves subscription billing and binds only opaque broker identities', () => {
    const profiles = new AccountProfiles([subscription], { codexEnabled: true });
    const binding = profiles.resolve('personal', 'gpt-test');
    expect(profiles.catalog()[0]).toMatchObject({
      provider: 'openai-codex',
      billing: 'chatgpt-subscription',
    });
    expect(profiles.codexProfile(binding)).toMatchObject({
      accountId: 'personal',
      planType: 'pro',
      sandboxProvider: 'personal-chatgpt',
      sandboxProviderType: 'openai-codex-oauth',
      sandboxProviderId: 'provider-object-1',
      sandboxGrantId: 'grant-generation-1',
    });
    expect(JSON.stringify(binding)).not.toContain('provider-object-1');
    expect(JSON.stringify(binding)).not.toContain('grant-generation-1');
  });

  it('requires a complete broker binding and rejects grant changes on resume', () => {
    for (const field of [
      'sandboxProvider',
      'sandboxProviderType',
      'sandboxProviderId',
      'sandboxGrantId',
    ]) {
      const incomplete: Record<string, unknown> = { ...subscription };
      delete incomplete[field];
      expect(() => new AccountProfiles([incomplete], { codexEnabled: true })).toThrow();
    }
    const profiles = new AccountProfiles([subscription], { codexEnabled: true });
    const binding = profiles.resolve('personal', 'gpt-test');
    expect(() =>
      new AccountProfiles([{ ...subscription, sandboxGrantId: 'another-grant' }], {
        codexEnabled: true,
      }).resume(binding),
    ).toThrow('changed');
  });

  it('rejects mixed host-login and brokered subscription routes', () => {
    expect(
      () =>
        new AccountProfiles([{ ...subscription, credentialRef: '/private/codex' }], {
          codexEnabled: true,
        }),
    ).toThrow('Invalid account profiles configuration');
  });

  it('discovers the brokered account catalog instead of treating the Sol seed as live', async () => {
    vi.clearAllMocks();
    brokerDiscovery.managerConfigs.length = 0;
    brokerDiscovery.initialize.mockResolvedValue(undefined);
    brokerDiscovery.runtimeConfig.mockReturnValue({
      cli: 'openshell',
      image: 'image',
      policy: '/policy',
      seed: '/seed',
      serviceProviders: ['github'],
      workspace: 'default',
      gateway: 'openshell',
      gatewayInsecure: false,
      createDetached: true,
      sandboxIdLength: 13,
      workdir: '/sandbox/workspaces/mgmt',
      webSearch: 'disabled',
    });
    brokerDiscovery.ensure.mockResolvedValue({
      sandboxName: 'model-discovery',
      workdir: '/sandbox/workspaces/mgmt',
      appServerCommand: '/sandbox/run-mitzo-subscription-app-server',
    });
    brokerDiscovery.launch.mockReturnValue({
      initialize: brokerDiscovery.initialize,
      request: brokerDiscovery.request,
      close: brokerDiscovery.close,
    });
    brokerDiscovery.request.mockImplementation(async (method: string) => {
      if (method === 'model/list')
        return {
          data: [
            {
              model: 'gpt-5.6-sol',
              displayName: 'Sol',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
              defaultReasoningEffort: 'low',
            },
            {
              model: 'gpt-5.6-terra',
              displayName: 'Terra',
              supportedReasoningEfforts: [
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
              ],
              defaultReasoningEffort: 'medium',
            },
          ],
          nextCursor: null,
        };
      throw new Error(`Unexpected request: ${method}`);
    });
    const seeded = {
      ...subscription,
      id: 'brokered-discovery',
      models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
    };
    const profiles = new AccountProfiles([seeded], { codexEnabled: true });

    await profiles.refresh(true);

    expect(profiles.catalog()[0]).toMatchObject({
      models: [
        { id: 'gpt-5.6-sol', reasoningEfforts: ['low'] },
        { id: 'gpt-5.6-terra', reasoningEfforts: ['medium', 'high'] },
      ],
      modelDiscovery: { stale: false },
    });
    expect(profiles.resolve(seeded.id, 'gpt-5.6-terra')).toMatchObject({ model: 'gpt-5.6-terra' });
    expect(brokerDiscovery.managerConfigs).toContainEqual(
      expect.objectContaining({
        serviceProviders: [],
        account: expect.objectContaining({
          kind: 'chatgpt-subscription',
          provider: subscription.sandboxProvider,
          providerId: subscription.sandboxProviderId,
          grantId: subscription.sandboxGrantId,
        }),
      }),
    );
    expect(brokerDiscovery.request).not.toHaveBeenCalledWith('account/read', expect.anything());
    expect(brokerDiscovery.close).toHaveBeenCalledTimes(1);
  });

  it('reuses discovery only for the same deployment runtime and account route', async () => {
    prepareBrokeredTransport();
    brokerDiscovery.request.mockResolvedValue(discoveryPage());
    const profiles = new AccountProfiles([{ ...subscription, id: 'runtime-bound-discovery' }], {
      codexEnabled: true,
    });
    await profiles.refresh(true);
    const original = brokerDiscovery.ensure.mock.calls[0][0];
    await profiles.refresh(true);
    expect(brokerDiscovery.ensure.mock.calls[1][0]).toBe(original);

    for (const change of [
      { image: 'upgraded-image' },
      { seedStackManifest: { runtime: { digest: 'sha256:new-runtime' } } },
      { gateway: 'another-gateway' },
      { workspace: 'another-workspace' },
    ]) {
      brokerDiscovery.runtimeConfig.mockReturnValue({ ...runtimeConfig, ...change });
      await profiles.refresh(true);
      expect(brokerDiscovery.ensure.mock.calls.at(-1)?.[0]).not.toBe(original);
    }

    brokerDiscovery.runtimeConfig.mockReturnValue(runtimeConfig);
    await profiles.refresh(true);
    expect(brokerDiscovery.ensure.mock.calls.at(-1)?.[0]).toBe(original);
  });

  it('keeps the configured seed as a stale fallback when broker discovery cannot start', async () => {
    vi.clearAllMocks();
    brokerDiscovery.managerConfigs.length = 0;
    brokerDiscovery.runtimeConfig.mockReturnValue(undefined);
    const seeded = {
      ...subscription,
      id: 'brokered-discovery-unavailable',
      models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
    };
    const profiles = new AccountProfiles([seeded], { codexEnabled: true });

    await profiles.refresh(true);

    expect(profiles.catalog()[0]).toMatchObject({
      models: seeded.models,
      modelDiscovery: { stale: true },
    });
    expect(brokerDiscovery.launch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'initialization fails',
      () => brokerDiscovery.initialize.mockRejectedValueOnce(new Error('offline')),
    ],
    [
      'model listing rejects',
      () => brokerDiscovery.request.mockRejectedValueOnce(new Error('offline')),
    ],
    [
      'model listing is malformed',
      () => brokerDiscovery.request.mockResolvedValueOnce({ data: [] }),
    ],
  ])(
    'retains a stale last-known-good catalog and closes the client when %s',
    async (_name, fail) => {
      prepareBrokeredTransport();
      brokerDiscovery.request.mockResolvedValue(discoveryPage());
      const seeded = {
        ...subscription,
        id: `brokered-failure-${_name.replaceAll(' ', '-')}`,
        models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
      };
      const profiles = new AccountProfiles([seeded], { codexEnabled: true });

      await profiles.refresh(true);
      fail();
      await profiles.refresh(true);

      expect(profiles.catalog()[0].models).toContainEqual(
        expect.objectContaining({ id: 'gpt-5.6-terra' }),
      );
      expect(profiles.catalog()[0].modelDiscovery).toMatchObject({ stale: true });
      expect(brokerDiscovery.close).toHaveBeenCalledTimes(2);
    },
  );

  it('does not launch a client when provider/grant validation fails and keeps stale data', async () => {
    prepareBrokeredTransport();
    brokerDiscovery.request.mockResolvedValue(discoveryPage());
    const seeded = {
      ...subscription,
      id: 'brokered-provider-validation',
      models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
    };
    const profiles = new AccountProfiles([seeded], { codexEnabled: true });

    await profiles.refresh(true);
    brokerDiscovery.ensure.mockRejectedValueOnce(new Error('provider grant mismatch'));
    await profiles.refresh(true);

    expect(brokerDiscovery.launch).toHaveBeenCalledTimes(1);
    expect(brokerDiscovery.close).toHaveBeenCalledTimes(1);
    expect(profiles.catalog()[0].models).toContainEqual(
      expect.objectContaining({ id: 'gpt-5.6-terra' }),
    );
    expect(profiles.catalog()[0].modelDiscovery).toMatchObject({ stale: true });
  });

  it('uses a route-specific discovery identity when a profile ID is rebound', async () => {
    prepareBrokeredTransport();
    brokerDiscovery.request.mockResolvedValue(discoveryPage());
    const first = {
      ...subscription,
      id: 'brokered-route-rebinding',
      models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
    };
    await new AccountProfiles([first], { codexEnabled: true }).refresh(true);
    const rebound = { ...first, sandboxProviderId: 'provider-object-2' };
    await new AccountProfiles([rebound], { codexEnabled: true }).refresh(true);

    expect(brokerDiscovery.ensure).toHaveBeenCalledTimes(2);
    expect(brokerDiscovery.ensure.mock.calls[0][0]).not.toBe(
      brokerDiscovery.ensure.mock.calls[1][0],
    );
  });

  it.each([false, true])(
    'never launches host model discovery in the custodian child (sandbox configured=%s)',
    async (configured) => {
      prepareBrokeredTransport();
      if (!configured) brokerDiscovery.runtimeConfig.mockReturnValue(undefined);
      vi.stubEnv('MITZO_SYMPOSIUM_CUSTODIAN_CONTROLLER', '1');
      const host = {
        id: `child-host-${configured}`,
        label: 'Host',
        provider: 'openai-codex',
        email: 'test@example.test',
        planType: 'plus',
        credentialRef: '/synthetic/never-read',
        models: [{ id: 'gpt-5.6-luna', label: 'Luna' }],
      };
      try {
        await new AccountProfiles([host], { codexEnabled: true }).refresh(true);
        expect(brokerDiscovery.hostLaunch).not.toHaveBeenCalled();
        expect(brokerDiscovery.launch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('keeps brokered child discovery in the existing sandbox owner', async () => {
    prepareBrokeredTransport();
    vi.stubEnv('MITZO_SYMPOSIUM_CUSTODIAN_CONTROLLER', '1');
    brokerDiscovery.request.mockImplementation(async (method) => {
      if (method === 'model/list') return discoveryPage();
      throw Error('Unexpected host account request');
    });
    try {
      await new AccountProfiles([{ ...subscription, id: 'child-brokered' }], {
        codexEnabled: true,
      }).refresh(true);
      expect(brokerDiscovery.ensure).toHaveBeenCalledOnce();
      expect(brokerDiscovery.launch).toHaveBeenCalledOnce();
      expect(brokerDiscovery.hostLaunch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps host-login discovery verification and cleanup intact', async () => {
    vi.clearAllMocks();
    brokerDiscovery.initialize.mockResolvedValue(undefined);
    const host = {
      id: 'host-discovery',
      label: subscription.label,
      provider: subscription.provider,
      email: subscription.email,
      planType: subscription.planType,
      models: subscription.models,
      credentialRef: '/private/codex',
    };
    const client = {
      initialize: brokerDiscovery.initialize,
      request: brokerDiscovery.request,
      close: brokerDiscovery.close,
    };
    brokerDiscovery.hostLaunch.mockReturnValue(client);
    brokerDiscovery.request.mockImplementation(async (method: string) => {
      if (method === 'account/read')
        return { account: { type: 'chatgpt', email: host.email, planType: host.planType } };
      if (method === 'model/list') return discoveryPage();
      throw new Error(`Unexpected request: ${method}`);
    });

    await new AccountProfiles([host], { codexEnabled: true }).refresh(true);

    expect(brokerDiscovery.hostLaunch).toHaveBeenCalledWith(host.credentialRef);
    expect(brokerDiscovery.request).toHaveBeenCalledWith('account/read', { refreshToken: false });
    expect(brokerDiscovery.close).toHaveBeenCalledTimes(1);
  });

  it('reuses the enrolled native executable for host metadata instead of the global CLI', async () => {
    vi.clearAllMocks();
    vi.stubEnv('MITZO_ORDINARY_LOCAL_CODEX_ENABLED', '1');
    const host = {
      id: 'pinned-host-discovery',
      label: 'Mac ChatGPT',
      provider: 'openai-codex',
      email: 'mac@example.test',
      planType: 'pro',
      models: subscription.models,
      credentialRef: '/private/existing-mac-login',
    };
    brokerDiscovery.hostObservation.mockResolvedValue({ executablePath: '/private/pinned/codex' });
    brokerDiscovery.pinnedHostLaunch.mockReturnValue({
      initialize: brokerDiscovery.initialize,
      request: brokerDiscovery.request,
      close: brokerDiscovery.close,
    });
    brokerDiscovery.request.mockImplementation(async (method: string) => {
      if (method === 'account/read')
        return { account: { type: 'chatgpt', email: host.email, planType: host.planType } };
      if (method === 'model/list') return discoveryPage();
      throw Error('Unexpected metadata request');
    });
    try {
      const profiles = new AccountProfiles([host], { codexEnabled: true });
      await profiles.refresh(true);
      expect(brokerDiscovery.pinnedHostLaunch).toHaveBeenCalledWith(
        host.credentialRef,
        '/private/pinned/codex',
      );
      expect(brokerDiscovery.hostLaunch).not.toHaveBeenCalled();
      expect(brokerDiscovery.hostCurrent).toHaveBeenCalledOnce();
      expect(brokerDiscovery.close).toHaveBeenCalledOnce();
      expect(profiles.catalog()[0].modelDiscovery.stale).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('enforces one total deadline through a pending model-list request', async () => {
    vi.useFakeTimers();
    try {
      prepareBrokeredTransport();
      brokerDiscovery.request.mockReturnValue(new Promise(() => {}));
      const seeded = {
        ...subscription,
        id: 'brokered-total-deadline',
        models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
      };
      const profiles = new AccountProfiles([seeded], {
        codexEnabled: true,
        modelDiscoveryTimeoutMs: 1,
      });
      const refresh = profiles.refresh(true);

      await vi.advanceTimersByTimeAsync(1);
      await refresh;

      expect(brokerDiscovery.close).toHaveBeenCalledTimes(1);
      expect(profiles.catalog()[0]).toMatchObject({ modelDiscovery: { stale: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start initialization after provisioning reaches the deadline', async () => {
    vi.useFakeTimers();
    try {
      prepareBrokeredTransport();
      brokerDiscovery.initialize.mockImplementationOnce(() =>
        Promise.reject(new Error('late initialization rejection')),
      );
      brokerDiscovery.ensure.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  sandboxName: 'model-discovery',
                  workdir: '/sandbox/workspaces/mgmt',
                  appServerCommand: '/sandbox/run-mitzo-subscription-app-server',
                }),
              1,
            );
          }),
      );
      const seeded = {
        ...subscription,
        id: 'brokered-deadline-boundary',
        models: [{ id: 'gpt-5.6-sol', label: 'Sol' }],
      };
      const profiles = new AccountProfiles([seeded], {
        codexEnabled: true,
        modelDiscoveryTimeoutMs: 1,
      });
      const refresh = profiles.refresh(true);

      await vi.advanceTimersByTimeAsync(1);
      await refresh;

      expect(brokerDiscovery.initialize).not.toHaveBeenCalled();
      expect(brokerDiscovery.close).toHaveBeenCalledTimes(1);
      expect(profiles.catalog()[0]).toMatchObject({ modelDiscovery: { stale: true } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('model image input support', () => {
  const ritsModel = 'rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4';
  const multimodal = new AccountProfiles([
    {
      ...profile,
      models: [
        { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
        { id: ritsModel, label: 'Muse Spark' },
        { id: 'mystery-local-model', label: 'Unknown modality' },
      ],
    },
  ]);

  it('answers image capability from the account catalog, conservatively', () => {
    expect(multimodal.modelAcceptsImages('work', 'claude-sonnet-4-6')).toBe(true);
    expect(multimodal.modelAcceptsImages('work', ritsModel)).toBe(false);
    // A model missing from the catalog is conservatively text-only.
    expect(multimodal.modelAcceptsImages('work', 'not-in-catalog')).toBe(false);
    expect(multimodal.modelAcceptsImages('unknown-account', 'claude-sonnet-4-6')).toBe(false);
    expect(multimodal.modelAcceptsImages('work', undefined)).toBe(false);
  });

  it('resolves a bound selection through the catalog when it can load', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-modality-profiles-'));
    const file = join(root, 'profiles.json');
    writeFileSync(
      file,
      JSON.stringify([{ ...profile, models: [{ id: ritsModel, label: 'Muse Spark' }] }]),
    );
    process.env.MITZO_ACCOUNT_PROFILES_FILE = file;
    try {
      expect(
        modelAcceptsImagesForBinding(
          { accountId: 'work', provider: 'anthropic-vertex' },
          ritsModel,
        ),
      ).toBe(false);
      // An account missing from the loaded catalog falls back to the reviewed
      // allowlist: a multimodal id resolves permissive with a structured
      // account-unresolved warning, and a text-only id stays conservative.
      loggedWarnings.length = 0;
      expect(
        modelAcceptsImagesForBinding(
          { accountId: 'absent', provider: 'anthropic-vertex' },
          'claude-sonnet-4-6',
        ),
      ).toBe(true);
      expect(loggedWarnings).toContainEqual(
        expect.objectContaining({
          ctx: expect.objectContaining({
            code: 'model_modality_account_unresolved',
            stage: 'model_selection',
            accountId: 'absent',
            provider: 'anthropic-vertex',
          }),
        }),
      );
      expect(
        modelAcceptsImagesForBinding(
          { accountId: 'absent', provider: 'anthropic-vertex' },
          ritsModel,
        ),
      ).toBe(false);
      // A missing model selection is permissive, matching the composer.
      expect(
        modelAcceptsImagesForBinding({ accountId: 'work', provider: 'anthropic-vertex' }),
      ).toBe(true);
      expect(modelAcceptsImagesForBinding(undefined, undefined)).toBe(true);
    } finally {
      delete process.env.MITZO_ACCOUNT_PROFILES_FILE;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to the reviewed allowlist when the catalog cannot load', () => {
    const root = mkdtempSync(join(tmpdir(), 'mitzo-modality-invalid-'));
    const file = join(root, 'profiles.json');
    writeFileSync(file, '{not json');
    process.env.MITZO_ACCOUNT_PROFILES_FILE = file;
    try {
      expect(
        modelAcceptsImagesForBinding(
          { accountId: 'work', provider: 'anthropic-vertex' },
          'claude-sonnet-4-6',
        ),
      ).toBe(true);
      expect(
        modelAcceptsImagesForBinding(
          { accountId: 'work', provider: 'anthropic-vertex' },
          ritsModel,
        ),
      ).toBe(false);
      // Without a binding the allowlist answers directly.
      expect(modelAcceptsImagesForBinding(undefined, 'claude-sonnet-4-6')).toBe(true);
      expect(modelAcceptsImagesForBinding(undefined, ritsModel)).toBe(false);
    } finally {
      delete process.env.MITZO_ACCOUNT_PROFILES_FILE;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('legacy model catalog', () => {
  it('uses only the allowlist matching the legacy Vertex route', () => {
    const profiles = new AccountProfiles([
      profile,
      {
        ...profile,
        id: 'other',
        projectId: 'other-project',
        models: [{ id: 'claude-sonnet-5', label: 'Sonnet 5' }],
      },
    ]);
    expect(profiles.legacyModels('work-project', 'us-east5', profile.credentialRef)).toEqual(
      profile.models,
    );
    expect(profiles.legacyModels('work-project', 'global', profile.credentialRef)).toBeUndefined();
    expect(profiles.legacyModels(undefined, 'us-east5', profile.credentialRef)).toBeUndefined();
  });
});

it('does not advertise unavailable newer models in the fallback Vertex catalog', () => {
  expect(LEGACY_MODELS.map((m) => m.id)).not.toContain('claude-sonnet-5');
  expect(LEGACY_MODELS.map((m) => m.id)).not.toContain('claude-opus-4-8');
});

it('never expands a Vertex project allowlist from SDK model discovery', async () => {
  const { refreshModels } = await import('../model-catalog.js');
  const restricted = { ...profile, id: 'restricted-discovery' };
  await refreshModels(JSON.stringify(restricted), async () => [
    ...profile.models,
    { id: 'claude-sonnet-5', label: 'Sonnet 5' },
    { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  ]);
  const profiles = new AccountProfiles([restricted]);
  // The catalog annotates each model's reviewed image capability; discovery
  // still cannot expand the profile's own model allowlist.
  expect(profiles.catalog()[0].models).toEqual([
    { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', inputImages: true },
  ]);
  expect(() => profiles.resolve(restricted.id, 'claude-sonnet-5')).toThrow(/unavailable/);
});

it('matches legacy credentials and rejects ambiguous route profiles', () => {
  const other = {
    ...profile,
    id: 'other-credentials',
    credentialRef: '/other/adc.json',
    models: [{ id: 'other-model', label: 'Other' }],
  };
  const profiles = new AccountProfiles([other, profile]);
  expect(profiles.legacyModels(profile.projectId, profile.region, profile.credentialRef)).toEqual(
    profile.models,
  );
  expect(
    profiles.legacyModels(profile.projectId, profile.region, '/missing/adc.json'),
  ).toBeUndefined();
  expect(profiles.legacyModels(profile.projectId, profile.region, undefined)).toBeUndefined();
  const ambiguous = new AccountProfiles([
    profile,
    { ...profile, id: 'duplicate-route', models: other.models },
  ]);
  expect(() =>
    ambiguous.legacyModels(profile.projectId, profile.region, profile.credentialRef),
  ).toThrow(/ambiguous/i);
});

it('binds Gemini to its explicit Google Vertex route without using the Claude SDK', () => {
  const google = {
    ...profile,
    id: 'google-work',
    provider: 'google-vertex',
    models: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }],
  };
  const profiles = new AccountProfiles([google]);
  const binding = profiles.resolve('google-work', 'gemini-3.8-flash');
  expect(profiles.googleProfile(binding)).toEqual({
    projectId: profile.projectId,
    region: profile.region,
    credentialRef: profile.credentialRef,
  });
  expect(profiles.catalog()[0]).toMatchObject({
    provider: 'google-vertex',
    billing: 'google-cloud',
    capabilities: { images: false, streaming: false },
  });
  expect(() => profiles.sdkEnv(binding, {})).toThrow(/native/);
  expect(
    profiles.legacyModels(profile.projectId, profile.region, profile.credentialRef),
  ).toBeUndefined();
});

it.each(['anthropic-vertex', 'google-vertex'])(
  'protects custom %s credential paths from native tools even after profile removal',
  async (provider) => {
    const { isPrivateCodexPath } = await import('../codex-private-path.js');
    const credentialRef = `/server/custom-${provider}/adc.json`;
    new AccountProfiles([{ ...profile, provider, credentialRef }]);
    expect(isPrivateCodexPath(credentialRef)).toBe(true);
    new AccountProfiles([]);
    expect(isPrivateCodexPath(credentialRef)).toBe(true);
  },
);

describe('native personal ChatGPT selection', () => {
  const native = {
    id: 'personal-native',
    label: 'Personal ChatGPT',
    provider: 'openai-codex',
    nativeAuth: 'sandbox-chatgpt',
    email: 'personal@example.test',
    planType: 'plus',
    sandboxProvider: 'codex-personal',
    sandboxProviderId: 'codex-object',
    sandboxProviderType: 'codex',
    models: [{ id: 'luna', label: 'Luna' }],
  };

  it('pins the selected personal account and model without exposing auth metadata', () => {
    const profiles = new AccountProfiles([native], { codexEnabled: true });
    const binding = profiles.resolve(native.id, 'luna');
    expect(binding).toMatchObject({
      accountId: native.id,
      provider: 'openai-codex',
      model: 'luna',
    });
    expect(profiles.codexProfile(binding)).toMatchObject({
      nativeAuth: 'sandbox-chatgpt',
      sandboxProviderType: 'codex',
      sandboxProviderId: 'codex-object',
    });
    expect(profiles.privateCodexRoots()).toEqual([]);
    const catalog = profiles.catalog();
    expect(catalog[0]).toMatchObject({ id: native.id, billing: 'chatgpt-subscription' });
    expect(JSON.stringify(catalog)).not.toContain('codex-object');
    expect(() => profiles.resolve('work', 'luna')).toThrow('Account is unavailable');
    expect(() => profiles.resolve(native.id, 'unknown')).toThrow('Model is unavailable');
    const rotated = new AccountProfiles([{ ...native, sandboxProviderId: 'rotated' }], {
      codexEnabled: true,
    });
    expect(() => rotated.resume(binding)).toThrow('configuration changed');
  });

  it('reports the bootstrap catalog stale until an owned native discovery revision is published', () => {
    const bootstrap = new AccountProfiles([native], { codexEnabled: true });
    expect(bootstrap.catalog()[0].modelDiscovery.stale).toBe(true);
    const discovered = new AccountProfiles([{ ...native, nativeCatalogRevision: 7 }], {
      codexEnabled: true,
    });
    expect(discovered.catalog()[0].modelDiscovery.stale).toBe(false);
  });

  it('marks a failed refresh stale without changing the authorized native selection', () => {
    const fresh = { ...native, nativeCatalogRevision: 7, nativeCatalogStale: false };
    const authorized = new AccountProfiles([fresh], { codexEnabled: true });
    const binding = authorized.resolve(native.id, 'luna');
    const failed = new AccountProfiles([{ ...fresh, nativeCatalogStale: true }], {
      codexEnabled: true,
    });
    expect(failed.catalog()[0].modelDiscovery.stale).toBe(true);
    expect(failed.catalog()[0].models).toEqual(authorized.catalog()[0].models);
    expect(failed.resolve(native.id, 'luna')).toEqual(binding);
    expect(failed.resume(binding)).toEqual(binding);
    const renewed = new AccountProfiles([{ ...fresh, nativeCatalogRevision: 8 }], {
      codexEnabled: true,
    });
    expect(renewed.catalog()[0].modelDiscovery.stale).toBe(false);
    expect(renewed.resolve(native.id, 'luna').profileRevision).not.toBe(binding.profileRevision);
  });

  it.each([
    { credentialRef: '/host/login' },
    { sandboxGrantId: 'compat-grant' },
    { workspaceId: 'work-org' },
    { planType: 'api' },
    { sandboxProviderType: 'openai-codex-oauth' },
    { sandboxProviderId: undefined },
    { nativeAuth: undefined },
  ])('rejects ambiguous or non-personal native routing %j', (change) => {
    expect(() => new AccountProfiles([{ ...native, ...change }], { codexEnabled: true })).toThrow(
      'Invalid account profiles',
    );
  });

  it('never performs host or compatibility discovery for a native seat', async () => {
    brokerDiscovery.hostLaunch.mockClear();
    brokerDiscovery.launch.mockClear();
    brokerDiscovery.ensure.mockClear();
    const profiles = new AccountProfiles([native], { codexEnabled: true });
    await profiles.refresh(true);
    expect(brokerDiscovery.hostLaunch).not.toHaveBeenCalled();
    expect(brokerDiscovery.launch).not.toHaveBeenCalled();
    expect(brokerDiscovery.ensure).not.toHaveBeenCalled();
    expect(profiles.catalog()[0].modelDiscovery.stale).toBe(true);
  });
});

it('allows direct Vertex accounts to receive GitHub publishing without sandbox credentials', () => {
  const profiles = new AccountProfiles([profile]);
  expect(profiles.connectionEligibleIds()).toEqual([]);
  expect(profiles.connectionEligibleIds('jira-readonly')).toEqual([]);
  expect(profiles.connectionEligibleIds('github-readonly')).toEqual(['work']);
});
