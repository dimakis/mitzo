import './fixtures/offline-user-home.js';
import { afterEach, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  ClaudeSubscriptionCustody,
  ClaudeSubscriptionSignInError,
} from '../claude-subscription-custody.js';
import { discoverClaudeModels, claudeModelLabel } from '../claude-model-discovery.js';
import { AccountProfiles } from '../account-profiles.js';
const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('../credential-sdk-boundary.js', () => ({ credentialSdkBoundary: () => undefined }));
afterEach(() => vi.restoreAllMocks());
function fixture() {
  const env = {
    CLAUDE_CONFIG_DIR: '/private/tmp/test-claude',
    MITZO_CLAUDE_EXPECTED_EMAIL: 'person@example.test',
    MITZO_CLAUDE_EXPECTED_PLAN: 'max',
  };
  const verify = vi.fn(async () => {});
  const assertCurrent = vi.fn();
  vi.spyOn(ClaudeSubscriptionCustody, 'capture').mockReturnValue({
    verify,
    assertCurrent,
    snapshot: () => ({ executable: { path: '/fixture/claude' } }),
  } as never);
  const supportedModels = vi.fn(async () => [
    {
      value: 'opus',
      displayName: 'Claude Opus',
      description: '',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'high', 'max'],
    },
    { value: 'haiku', displayName: 'Claude Haiku', description: '', supportsEffort: false },
  ]);
  const accountInfo = vi.fn(async () => ({
    apiProvider: 'firstParty',
    email: env.MITZO_CLAUDE_EXPECTED_EMAIL,
    subscriptionType: 'Claude Max',
    apiKeySource: 'none',
  }));
  const close = vi.fn();
  vi.mocked(query).mockReturnValue({ supportedModels, accountInfo, close } as never);
  return { env, verify, assertCurrent, supportedModels, accountInfo, close };
}
it('reports failed Check sign-in when the native status passes but the SDK account is unavailable', async () => {
  const f = fixture();
  f.accountInfo.mockResolvedValueOnce({ apiProvider: 'firstParty' } as never);
  const profiles = new AccountProfiles([
    {
      id: 'sdk-sign-in-check',
      label: 'Personal Claude',
      provider: 'anthropic-claude',
      credentialRef: f.env.CLAUDE_CONFIG_DIR,
      email: f.env.MITZO_CLAUDE_EXPECTED_EMAIL,
      planType: 'max',
      models: [{ id: 'sonnet', label: 'Sonnet' }],
    },
  ]);
  await profiles.checkSignIn(new AbortController().signal);
  expect(profiles.catalog()[0].signIn?.status).toBe('failed');
  expect(f.accountInfo).toHaveBeenCalledOnce();
});
it.each(['max', 'ultra', 'max-with-ultra-label'])(
  'reads native %s model capabilities without a prompt and closes its isolated metadata query',
  async (plan) => {
    const f = fixture();
    f.env.MITZO_CLAUDE_EXPECTED_PLAN = plan === 'max-with-ultra-label' ? 'max' : plan;
    f.accountInfo.mockResolvedValueOnce({
      apiProvider: 'firstParty',
      email: f.env.MITZO_CLAUDE_EXPECTED_EMAIL,
      subscriptionType: plan === 'max' ? 'Claude Max' : 'Claude Ultra',
      apiKeySource: 'none',
    });
    const result = await discoverClaudeModels(f.env, new AbortController().signal);
    expect(result).toEqual([
      { id: 'opus', label: 'Claude Opus', reasoningEfforts: ['low', 'high', 'max'] },
      { id: 'haiku', label: 'Claude Haiku' },
    ]);
    const request = vi.mocked(query).mock.calls.at(-1)![0];
    expect(request.options).toMatchObject({
      env: f.env,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      settings: { disableAllHooks: true },
    });
    expect(typeof request.prompt).not.toBe('string');
    const messages = [];
    for await (const message of request.prompt as AsyncIterable<unknown>) messages.push(message);
    expect(messages).toEqual([]);
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledOnce();
    expect(existsSync(request.options!.cwd!)).toBe(false);
  },
);
it.each(['identity', 'custody', 'cancelled'])(
  'rejects %s changes and closes the metadata query',
  async (failure) => {
    const f = fixture();
    const controller = new AbortController();
    if (failure === 'identity')
      f.accountInfo.mockResolvedValueOnce({
        apiProvider: 'firstParty',
        email: 'wrong@example.test',
        subscriptionType: 'Claude Max',
        apiKeySource: 'none',
      });
    if (failure === 'custody') f.verify.mockRejectedValueOnce(new Error('custody changed'));
    if (failure === 'cancelled')
      f.supportedModels.mockImplementationOnce(async () => {
        controller.abort();
        return [];
      });
    await expect(discoverClaudeModels(f.env, controller.signal)).rejects.toThrow();
    if (failure !== 'custody') expect(f.close).toHaveBeenCalledOnce();
  },
);
it('publishes discovered choices consistently, scopes refresh, and retains stale metadata on failure', async () => {
  const f = fixture();
  const profile = {
    id: 'discovery-claude',
    label: 'Personal Claude',
    provider: 'anthropic-claude',
    credentialRef: f.env.CLAUDE_CONFIG_DIR,
    email: f.env.MITZO_CLAUDE_EXPECTED_EMAIL,
    planType: 'max',
    models: [{ id: 'sonnet', label: 'Sonnet' }],
  };
  const profiles = new AccountProfiles([profile, { ...profile, id: 'other-claude' }]);
  await profiles.refresh(true, { accountId: profile.id });
  expect(f.supportedModels).toHaveBeenCalledOnce();
  const model = profiles.catalog()[0].models[0];
  expect(model).toMatchObject({ id: 'opus', reasoningEfforts: ['low', 'high', 'max'] });
  expect(profiles.ordinaryLocalVertexInventory()[0].models[0]).toEqual(model);
  const binding = profiles.resolve(profile.id, 'opus');
  expect(() => profiles.validateModelSelection(binding, 'opus', 'high')).not.toThrow();
  expect(() => profiles.validateModelSelection(binding, 'haiku', 'high')).toThrow('Thinking');
  f.supportedModels.mockRejectedValueOnce(new Error('private provider response'));
  await profiles.refresh(true, { accountId: profile.id });
  expect(profiles.catalog()[0].modelDiscovery.stale).toBe(true);
  expect(profiles.catalog()[0].models[0]).toEqual(model);
  expect(warn).toHaveBeenCalledWith(
    'Claude model discovery failed',
    expect.objectContaining({
      accountId: profile.id,
      code: 'claude_model_discovery_failed',
      errorType: 'Error',
    }),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private provider response');
  const failure = new ClaudeSubscriptionSignInError('identity_mismatch');
  f.verify.mockRejectedValueOnce(failure);
  await profiles.refresh(true, { accountId: profile.id });
  expect(profiles.catalog()[0].models[0]).toEqual(model);
  expect(profiles.catalog()[0].modelDiscovery.stale).toBe(true);
  expect(warn).toHaveBeenLastCalledWith(
    'Claude model discovery failed',
    expect.objectContaining({ signIn: failure.telemetry() }),
  );
  expect(profiles.catalog()[0].modelDiscovery.failure).toEqual({
    code: 'claude_sign_in_unavailable',
    diagnosticId: failure.diagnosticId,
  });
  expect(profiles.ordinaryLocalVertexInventory()[0].modelDiscovery.failure).toEqual(
    profiles.catalog()[0].modelDiscovery.failure,
  );
  f.accountInfo.mockResolvedValueOnce({
    apiProvider: 'firstParty',
    email: 'private-other@example.test',
    subscriptionType: 'Claude Max',
    apiKeySource: 'none',
  });
  await profiles.refresh(true, { accountId: profile.id });
  expect(profiles.catalog()[0].models[0]).toEqual(model);
  expect(profiles.catalog()[0].modelDiscovery.stale).toBe(true);
  expect(warn).toHaveBeenLastCalledWith(
    'Claude model discovery failed',
    expect.objectContaining({
      signIn: expect.objectContaining({
        identitySource: 'sdk_account',
        mismatches: ['email'],
        reason: 'identity_mismatch',
      }),
    }),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private-other@example.test');
});

it('bounds a stalled native model read and retains an explicit stale fallback', async () => {
  const f = fixture();
  let stalled!: () => void;
  const reachedStall = new Promise<void>((resolve) => (stalled = resolve));
  f.supportedModels.mockImplementationOnce(() => {
    stalled();
    return new Promise(() => {});
  });
  const profiles = new AccountProfiles(
    [
      {
        id: 'timeout-claude',
        label: 'Claude',
        provider: 'anthropic-claude',
        credentialRef: f.env.CLAUDE_CONFIG_DIR,
        email: f.env.MITZO_CLAUDE_EXPECTED_EMAIL,
        planType: 'max',
        models: [{ id: 'sonnet', label: 'Sonnet' }],
      },
    ],
    { modelDiscoveryTimeoutMs: 10 },
  );
  // The deadline starts before custody, workspace and SDK setup. On a real clock a
  // slow setup could expire it before the read stalls, leaving no query to close.
  vi.useFakeTimers();
  try {
    const refreshed = profiles.refresh(true);
    await reachedStall;
    await vi.advanceTimersByTimeAsync(9);
    expect(f.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await refreshed;
  } finally {
    vi.useRealTimers();
  }
  expect(f.close).toHaveBeenCalledOnce();
  expect(profiles.catalog()[0]).toMatchObject({
    models: [{ id: 'sonnet' }],
    modelDiscovery: { stale: true },
  });
});

it('keeps configured model order and supported thinking defaults when native metadata refreshes', async () => {
  const f = fixture();
  const profiles = new AccountProfiles([
    {
      id: 'configured-claude',
      label: 'Claude',
      provider: 'anthropic-claude',
      credentialRef: f.env.CLAUDE_CONFIG_DIR,
      email: f.env.MITZO_CLAUDE_EXPECTED_EMAIL,
      planType: 'max',
      models: [
        { id: 'haiku', label: 'Haiku', defaultReasoningEffort: 'high' },
        { id: 'opus', label: 'Opus', defaultReasoningEffort: 'high' },
      ],
    },
  ]);
  await profiles.refresh(true);
  expect(profiles.catalog()[0].models).toEqual([
    { id: 'haiku', label: 'Claude Haiku', inputImages: true },
    {
      id: 'opus',
      label: 'Claude Opus',
      reasoningEfforts: ['low', 'high', 'max'],
      defaultReasoningEffort: 'high',
      inputImages: true,
    },
  ]);
});

it.each([
  [
    { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Most capable for complex work' },
    'Claude Opus 5.5',
  ],
  [
    { value: 'opus[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 · Long context' },
    'Claude Opus 5.5 (1M context)',
  ],
  [
    { value: 'claude-sonnet-4-6-20260101', displayName: 'Claude Sonnet', description: '' },
    'Claude Sonnet 4.6',
  ],
  [
    {
      value: 'default',
      displayName: 'Default (recommended)',
      description: 'Sonnet 4.6 · Recommended',
    },
    'Claude Sonnet 4.6 · Default (recommended)',
  ],
  [{ value: 'opus', displayName: 'Claude Opus 5.5', description: '' }, 'Claude Opus 5.5'],
  [
    { value: 'opus', displayName: 'Claude Opus', description: 'Fast alternative to Sonnet 4.6' },
    'Claude Opus',
  ],
  // Agent SDK 0.3.354 (Claude Code 2.1.354) supportedModels(), recorded offline.
  [
    {
      value: 'default',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Default (recommended)',
      description: 'Use the default model (currently Opus 5.6) · $4/$20 per Mtok',
    },
    'Claude Opus 5.6 · Default (recommended)',
  ],
  [
    {
      value: 'opus',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Opus',
      description: 'Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok',
    },
    'Claude Opus 5.6',
  ],
  [
    {
      value: 'sonnet',
      resolvedModel: 'claude-sonnet-5-6',
      displayName: 'Sonnet',
      description: 'Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok',
    },
    'Claude Sonnet 5.6',
  ],
  // A resolved model from another family is not trusted for an alias label.
  [
    { value: 'opus', resolvedModel: 'claude-sonnet-5-6', displayName: 'Opus', description: '' },
    'Opus',
  ],
])(
  'shows versions reported by native metadata without guessing alias mappings: %j',
  (model, expected) => {
    expect(claudeModelLabel(model)).toBe(expected);
  },
);
