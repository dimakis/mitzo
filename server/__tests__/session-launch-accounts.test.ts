import { afterEach, expect, it, vi } from 'vitest';

const inventories = vi.hoisted(() => ({
  byHarness: {} as Record<string, unknown>,
  calls: [] as string[],
  disabled: new Set<string>(),
}));
const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => logs }));
vi.mock('../ordinary-local-codex-entry.js', () => ({
  ordinaryLocalEngineEnabled: (harness: string) => !inventories.disabled.has(harness),
  ordinaryRepositoryRuntimeInventory: (location: string, harness: string) => {
    inventories.calls.push(`${location}:${harness}`);
    const result = inventories.byHarness[harness];
    if (!result) throw Error(`no ${harness} inventory`);
    return { result };
  },
}));

const { listSessionLaunchAccounts, sessionLaunchDefinitions, SessionAccountsInputSchema } =
  await Promise.all([
    import('../session-launch-runtime.js'),
    import('../session-launch-tools.js'),
  ]).then(([runtime, tools]) => ({ ...runtime, ...tools }));

const codexAccount = { accountId: 'enmaas', provider: 'openai', profileRevision: 'r-enmaas' };
const chatgpt = { accountId: 'personal', provider: 'openai-codex', profileRevision: 'r-personal' };
const claude = {
  accountId: 'claude-max',
  provider: 'anthropic-claude',
  profileRevision: 'r-claude',
};

function inventory(
  accounts: { account: typeof codexAccount; label: string; [extra: string]: unknown }[],
  routes: { account: typeof codexAccount; targetId: string; harness: string; modes: string[] }[],
) {
  return {
    accounts: accounts.map((a) => ({
      modelDiscovery: { source: 'configured', stale: false },
      models: [
        {
          id: `${a.account.accountId}-model`,
          label: 'Model',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
          // Anything beyond the public model projection must not leak.
          endpoint: 'https://secret.example/v1',
        },
      ],
      ...a,
    })),
    routes: routes.map((r) => ({ location: 'local', capabilityRevision: 'c', ...r })),
    targets: [{ targetId: 'mac', label: 'This Mac', location: 'local' }],
  };
}

afterEach(() => {
  inventories.byHarness = {};
  inventories.calls = [];
  inventories.disabled.clear();
  vi.clearAllMocks();
});

it('lists each launchable account with its StartSession reference, engine, hosts and models', async () => {
  inventories.byHarness.codex = inventory(
    [
      { account: codexAccount, label: 'EnMaaS Codex' },
      { account: chatgpt, label: 'Personal ChatGPT' },
    ],
    [
      { account: codexAccount, targetId: 'mac', harness: 'codex', modes: ['ask', 'agent'] },
      { account: chatgpt, targetId: 'mac', harness: 'codex', modes: ['agent'] },
    ],
  );
  inventories.byHarness['claude-sdk'] = inventory(
    [{ account: claude, label: 'Claude Max' }],
    [{ account: claude, targetId: 'mac', harness: 'claude-sdk', modes: ['ask', 'agent', 'auto'] }],
  );
  const result = await listSessionLaunchAccounts();
  expect(inventories.calls.sort()).toEqual(['local:claude-sdk', 'local:codex']);
  expect(result.accounts).toEqual([
    {
      accountId: 'claude-max',
      label: 'Claude Max',
      engine: 'claude-sdk',
      accountReference: claude,
      hosts: ['mac'],
      modes: ['ask', 'agent', 'auto'],
      models: [
        {
          id: 'claude-max-model',
          label: 'Model',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
        },
      ],
      eligible: true,
    },
    {
      accountId: 'enmaas',
      label: 'EnMaaS Codex',
      engine: 'codex',
      accountReference: codexAccount,
      hosts: ['mac'],
      modes: ['ask', 'agent'],
      models: [
        {
          id: 'enmaas-model',
          label: 'Model',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
        },
      ],
      eligible: true,
    },
    expect.objectContaining({ accountId: 'personal', engine: 'codex', eligible: true }),
  ]);
  // Public identity only: no endpoints, credentials or other inventory fields.
  expect(JSON.stringify(result)).not.toMatch(/secret|endpoint|token|password|apiKey/i);
});

it('marks an account without a Local Mac host as not eligible, with the reason', async () => {
  inventories.byHarness.codex = inventory([{ account: codexAccount, label: 'EnMaaS Codex' }], []);
  inventories.byHarness['claude-sdk'] = inventory([], []);
  const [entry] = (await listSessionLaunchAccounts()).accounts;
  expect(entry).toMatchObject({
    accountId: 'enmaas',
    eligible: false,
    hosts: [],
    reason: expect.stringContaining('No Local Mac host'),
  });
});

it('reports an enabled engine whose inventory cannot be read, and logs it', async () => {
  inventories.byHarness.codex = inventory(
    [{ account: codexAccount, label: 'EnMaaS Codex' }],
    [{ account: codexAccount, targetId: 'mac', harness: 'codex', modes: ['agent'] }],
  );
  const result = await listSessionLaunchAccounts();
  expect(result.accounts.map((a) => a.accountId)).toEqual(['enmaas']);
  expect(result.unavailableEngines).toEqual([
    { engine: 'claude-sdk', reason: 'inventory_unavailable' },
  ]);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      code: 'session_launch_accounts_inventory_failed',
      harness: 'claude-sdk',
    }),
  );
});

it('reports an engine turned off on this host as disabled without logging or reading it', async () => {
  inventories.disabled.add('claude-sdk');
  inventories.byHarness.codex = inventory(
    [{ account: codexAccount, label: 'EnMaaS Codex' }],
    [{ account: codexAccount, targetId: 'mac', harness: 'codex', modes: ['agent'] }],
  );
  for (let call = 0; call < 3; call++)
    expect((await listSessionLaunchAccounts()).unavailableEngines).toEqual([
      { engine: 'claude-sdk', reason: 'engine_disabled' },
    ]);
  expect(inventories.calls).not.toContain('local:claude-sdk');
  expect(logs.warn).not.toHaveBeenCalled();
});

it('exposes SessionAccounts as a read-only tool beside StartSession with no inputs', () => {
  const definition = sessionLaunchDefinitions.find((d) => d.name === 'SessionAccounts');
  expect(definition?.description).toMatch(/runtime\.accountReference/);
  expect(SessionAccountsInputSchema.parse({})).toEqual({});
  expect(() => SessionAccountsInputSchema.parse({ accountId: 'x' })).toThrow();
  const start = sessionLaunchDefinitions.find((d) => d.name === 'StartSession');
  expect(start?.description).toMatch(/SessionAccounts/);
});
