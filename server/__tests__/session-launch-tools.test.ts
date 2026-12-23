import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionLaunchTools } from '../session-launch-tools.js';
import { installSeatTermGuard } from '../seat-term-guard.js';
import { installReviewerAutoStart } from '../reviewer-auto-start.js';
import { PR_WATCH_AUTHOR, SeatStore } from '../seat-store.js';

vi.mock('../agent-library-transport.js', () => ({
  captureAgentLibraryAuthorization: () => ({ auth: { id: 'login' }, assertCurrent: vi.fn() }),
}));
vi.mock('../agent-tool-selection.js', () => ({ agentToolAllowed: () => true }));
// Host configuration: account profiles and the ordinary Local Mac inventory
// New chat uses. enMaas is an OpenAI-compatible API account on Local Codex.
const host = vi.hoisted(() => {
  const ref = (accountId: string, provider: string) => ({
    accountId,
    provider,
    profileRevision: '1',
  });
  const accounts: Record<string, ReturnType<typeof ref>> = {
    a: ref('a', 'openai-codex'),
    enmaas: ref('enmaas', 'openai'),
    claude: ref('claude', 'anthropic-claude'),
    gemini: ref('gemini', 'google-vertex'),
  };
  const modes = ['ask', 'agent', 'auto'];
  const routes = [
    { account: accounts.a, harness: 'codex', targetId: 'host', modes },
    { account: accounts.enmaas, harness: 'codex', targetId: 'host-mac-codex', modes },
    { account: accounts.claude, harness: 'claude-sdk', targetId: 'host-mac-vertex', modes },
  ];
  // Runs during route resolution (an await in production): a test seam for
  // seat policy changes that race a proposal.
  const inventoryRead = { hook: undefined as (() => void) | undefined };
  return { ref, accounts, routes, inventoryRead };
});
vi.mock('../account-profiles.js', () => ({
  loadAccountProfiles: () => ({
    resolve: (accountId: string) => {
      const account = host.accounts[accountId];
      if (!account) throw Error('Unknown account');
      return { ...account, accountLabel: accountId, model: 'm' };
    },
  }),
}));
vi.mock('../ordinary-local-codex-entry.js', () => ({
  ordinaryRepositoryRuntimeInventory: (location: string, harness: string) => {
    host.inventoryRead.hook?.();
    if (location !== 'local') throw Error('unavailable');
    return { result: { routes: host.routes.filter((route) => route.harness === harness) } };
  },
}));
const configuration = {
  version: 1,
  runtime: {
    version: 1,
    account: { accountId: 'a', model: 'sol', reasoningEffort: 'high' },
    accountReference: null,
    agentProfile: null,
    execution: { location: 'local', targetId: 'host' },
  },
  mode: 'agent',
  isolation: true,
  repositoryWorkspaceId: null,
  contextBlocks: [],
  extraTools: [],
};
const input = {
  requestId: '543bf396-4eb5-4d8f-a9e7-cfae371bac3a',
  title: 'New chat',
  prompt: 'Do the work',
  overrides: { mode: 'ask' },
};
function fixture(permissionPrefix?: string) {
  const session = {
    abortController: new AbortController(),
    ownerConnectionId: 'connection',
    activeSkillPolicy: undefined as Set<string> | undefined,
  };
  const store = {
    forRequest: vi.fn(),
    propose: vi.fn((value) => ({
      requestId: value.requestId,
      sourceSessionId: value.sourceSessionId,
      title: value.title,
      prompt: value.prompt,
      configuration: value.configuration,
      ...(value.telos ? { telos: value.telos } : {}),
      proposalId: '9fbe6c84-ebac-4223-9f48-617f3ab7075f',
      state: 'pending',
      revision: 1,
      childSessionId: null,
      createdAt: 1,
      updatedAt: 1,
      allocationId: null,
      commandId: null,
      preparationId: null,
    })),
  };
  const defaults = { get: vi.fn(() => ({ revision: 1, configuration })) };
  const telos = {
    propose: vi.fn(async () => ({
      telos: {
        version: 1,
        parentItemId: 'parent-feature',
        parentAssignmentRevision: 1,
        itemId: 'selected-slice',
        expectedRevision: 'a'.repeat(64),
        role: 'worker',
        sourceSnapshotIds: [],
        artifactRefs: [],
      },
    })),
  };
  const registry = {
    get: () => session,
    findBySessionId: vi.fn(() => ({ session, clientId: 'connection:source' })),
    isClosingOut: () => false,
    isUserClose: () => false,
  };
  const current = vi.fn();
  return {
    session,
    store,
    defaults,
    registry,
    current,
    telos,
    tools: sessionLaunchTools({
      sessionId: 'source',
      session,
      registry,
      permissionPrefix,
      assertCurrent: async () => {},
      assertCurrentSync: current,
      controller: () => ({ defaults, launches: { store }, telos, changed: vi.fn() }),
    } as never),
  };
}
beforeEach(() => vi.clearAllMocks());
describe('StartSession proposal tool', () => {
  it.each(['', 'mcp__mitzo-connections__'])(
    'refuses unqualified %s delegation and rechecks restrictions during proposal review',
    async (permissionPrefix) => {
      const f = fixture(permissionPrefix);
      f.session.activeSkillPolicy = new Set([permissionPrefix + 'TelosCreateSession']);
      const selected = { ...input, itemId: 'selected-slice', expectedRevision: 'a'.repeat(64) };
      const invoke = () =>
        f.tools.execute(
          selected,
          new AbortController().signal,
          { turnId: 'turn', callId: 'call' },
          'TelosCreateSession',
        );
      await expect(invoke()).rejects.toThrow(/skill tool restrictions/);
      expect(f.telos.propose).not.toHaveBeenCalled();
      expect(f.store.propose).not.toHaveBeenCalled();
      f.session.activeSkillPolicy = undefined;
      await expect(invoke()).resolves.toMatchObject({ state: 'pending', childSessionId: null });
      expect(f.store.propose).toHaveBeenCalledOnce();
      f.session.activeSkillPolicy = new Set(['Read']);
      await expect(invoke()).rejects.toThrow(/skill tool restrictions/);
      expect(f.store.propose).toHaveBeenCalledOnce();
      f.session.activeSkillPolicy = undefined;
      const previous = f.telos.propose.getMockImplementation()!;
      f.telos.propose.mockImplementation(async (...args) => {
        const result = await previous(...args);
        f.session.activeSkillPolicy = new Set(['Read']);
        return result;
      });
      await expect(invoke()).rejects.toThrow(/skill tool restrictions/);
      expect(f.store.propose).toHaveBeenCalledOnce();
    },
  );
  it('rejects changed operator custody during the awaited Telos proposal review', async () => {
    const f = fixture();
    const previous = f.telos.propose.getMockImplementation()!;
    f.telos.propose.mockImplementation(async (...args) => {
      const result = await previous(...args);
      f.session.ownerConnectionId = 'replacement-operator';
      return result;
    });
    await expect(
      f.tools.execute(
        { ...input, itemId: 'selected-slice', expectedRevision: 'a'.repeat(64) },
        new AbortController().signal,
        { turnId: 'turn', callId: 'call' },
        'TelosCreateSession',
      ),
    ).rejects.toThrow(/operator changed/i);
    expect(f.store.propose).not.toHaveBeenCalled();
  });
  it('uses the Telos-aware proposal owner and never drops selected work into an ordinary launch', async () => {
    const f = fixture();
    const selected = {
      ...input,
      itemId: 'selected-slice',
      expectedRevision: 'a'.repeat(64),
      sourceSnapshotIds: [],
      artifactRefs: [],
    };
    const result = await f.tools.execute(
      selected,
      new AbortController().signal,
      { turnId: 'turn', callId: 'call' },
      'TelosCreateSession',
    );
    expect(f.telos.propose).toHaveBeenCalledWith(
      'source',
      selected,
      expect.objectContaining({ authSessionId: 'login' }),
    );
    expect(result).toMatchObject({
      state: 'pending',
      telos: { itemId: selected.itemId, role: 'worker' },
    });
    expect(f.store.propose).toHaveBeenCalledTimes(1);
  });
  it('resolves the saved exact host plus overrides, without starting a provider', async () => {
    const f = fixture();
    const result = await f.tools.execute(input, new AbortController().signal, {
      turnId: 'turn',
      callId: 'call',
    });
    expect(result.state).toBe('pending');
    expect(result.handoverDownloadUrl).toBe(
      '/api/session-launch/requests/9fbe6c84-ebac-4223-9f48-617f3ab7075f/handover.md',
    );
    expect(f.store.propose).toHaveBeenCalledWith(
      expect.objectContaining({
        operatorId: 'user',
        sourceSessionId: 'source',
        requestId: input.requestId,
        configuration: expect.objectContaining({
          mode: 'ask',
          runtime: expect.objectContaining({ execution: { location: 'local', targetId: 'host' } }),
        }),
      }),
    );
  });
  it('proposes a saved Claude account without a startupBlocker and blocks an unsupported one', async () => {
    const proposeWith = async (provider: string) => {
      const f = fixture();
      const saved = structuredClone(configuration);
      saved.runtime.accountReference = {
        accountId: 'a',
        provider,
        profileRevision: '1',
      } as never;
      f.defaults.get.mockReturnValue({ revision: 1, configuration: saved });
      return f.tools.execute(input, new AbortController().signal, {
        turnId: 'turn',
        callId: 'call',
      });
    };
    const claude = await proposeWith('anthropic-claude');
    expect(claude).toMatchObject({ state: 'pending' });
    expect(claude.startupBlocker).toBeUndefined();
    expect(await proposeWith('google-vertex')).toMatchObject({
      state: 'pending',
      startupBlocker: expect.stringMatching(/Local Mac Codex or Claude account/),
    });
  });
  describe('enMaas account chosen by the proposing agent', () => {
    // The operator's saved default: a Claude account on the Claude SDK host.
    const claudeDefault = structuredClone(configuration);
    claudeDefault.runtime.account = { accountId: 'claude', model: 'opus', reasoningEffort: 'high' };
    claudeDefault.runtime.accountReference = host.accounts.claude as never;
    claudeDefault.runtime.execution = { location: 'local', targetId: 'host-mac-vertex' };
    const enMaas = { accountId: 'enmaas', model: 'rits/deepseek-ai/DeepSeek-V4.1-Flash-1017' };
    const propose = async (
      tool: 'StartSession' | 'TelosCreateSession',
      runtime: Record<string, unknown>,
    ) => {
      const f = fixture();
      f.defaults.get.mockReturnValue({ revision: 1, configuration: claudeDefault });
      const result = await f.tools.execute(
        {
          ...input,
          overrides: { runtime },
          ...(tool === 'TelosCreateSession'
            ? { itemId: 'selected-slice', expectedRevision: 'a'.repeat(64) }
            : {}),
        },
        new AbortController().signal,
        { turnId: 'turn', callId: 'call' },
        tool,
      );
      return { result, saved: f.store.propose.mock.calls[0][0].configuration };
    };
    it.each(['StartSession', 'TelosCreateSession'] as const)(
      '%s resolves an account-only override to the Local Codex host New chat uses',
      async (tool) => {
        const { result, saved } = await propose(tool, { account: enMaas });
        expect(saved.runtime.accountReference).toEqual(host.accounts.enmaas);
        expect(saved.runtime.execution).toEqual({ location: 'local', targetId: 'host-mac-codex' });
        expect(saved.runtime.account).toMatchObject(enMaas);
        expect(result.startupBlocker).toBeUndefined();
      },
    );
    // 17 Dec 2026: worker-proposed Codex reviewer cards (913039d9, 97b4e926)
    // passed accountReference as SessionAccounts lists it and kept the saved
    // Claude host, so they could not start until the operator edited them.
    it.each(['StartSession', 'TelosCreateSession'] as const)(
      '%s moves an account with its listed accountReference to that engine host',
      async (tool) => {
        const { result, saved } = await propose(tool, {
          account: enMaas,
          accountReference: host.accounts.enmaas,
        });
        expect(saved.runtime.execution).toEqual({ location: 'local', targetId: 'host-mac-codex' });
        expect(result.startupBlocker).toBeUndefined();
      },
    );
    it.each(['StartSession', 'TelosCreateSession'] as const)(
      '%s blocks an agent-supplied host that does not run the account engine',
      async (tool) => {
        const { result, saved } = await propose(tool, {
          account: enMaas,
          execution: { targetId: 'host-mac-vertex' },
        });
        expect(saved.runtime.execution.targetId).toBe('host-mac-vertex');
        expect(result.startupBlocker).toMatch(/requested host does not run this account's engine/);
      },
    );
    // A retry with the same requestId returns the retained proposal. It must keep
    // the retained configuration exactly and still report the route blocker.
    const retry = async (
      tool: 'StartSession' | 'TelosCreateSession',
      runtime: Record<string, unknown>,
      edit?: (config: typeof configuration) => void,
    ) => {
      const f = fixture();
      f.defaults.get.mockReturnValue({ revision: 1, configuration: claudeDefault });
      const call = {
        ...input,
        overrides: { runtime },
        ...(tool === 'TelosCreateSession'
          ? { itemId: 'selected-slice', expectedRevision: 'a'.repeat(64) }
          : {}),
      };
      const execute = () =>
        f.tools.execute(call, new AbortController().signal, { turnId: 't', callId: 'c' }, tool);
      const first = await execute();
      const retained = structuredClone(f.store.propose.mock.results[0].value);
      edit?.(retained.configuration);
      f.store.forRequest.mockReturnValue(retained);
      const second = await execute();
      return {
        first,
        second,
        retained: retained.configuration,
        saved: f.store.propose.mock.calls[1][0].configuration,
        telosProposals: f.telos.propose.mock.calls.length,
      };
    };
    it.each(['StartSession', 'TelosCreateSession'] as const)(
      '%s retry keeps a host mismatch blocker and the retained configuration',
      async (tool) => {
        const { first, second, retained, saved, telosProposals } = await retry(tool, {
          account: enMaas,
          execution: { targetId: 'host-mac-vertex' },
        });
        expect(first.startupBlocker).toMatch(/requested host does not run this account's engine/);
        expect(second.startupBlocker).toBe(first.startupBlocker);
        expect(saved).toEqual(retained);
        if (tool === 'TelosCreateSession') expect(telosProposals).toBe(1);
      },
    );
    it.each(['StartSession', 'TelosCreateSession'] as const)(
      '%s retry keeps an unresolved-account blocker',
      async (tool) => {
        const { first, second } = await retry(tool, {
          account: { accountId: 'missing', model: 'x' },
        });
        expect(first.startupBlocker).toMatch(/not configured on this Mac/);
        expect(second.startupBlocker).toBe(first.startupBlocker);
      },
    );
    it('a retry reports no blocker once review moved the proposal to a valid host', async () => {
      const { first, second, saved } = await retry(
        'StartSession',
        { account: enMaas, execution: { targetId: 'host-mac-vertex' } },
        (config) => {
          config.runtime.execution = { location: 'local', targetId: 'host-mac-codex' };
        },
      );
      expect(first.startupBlocker).toBeDefined();
      expect(saved.runtime.execution.targetId).toBe('host-mac-codex');
      expect(second.startupBlocker).toBeUndefined();
    });
    it('a retry of a valid resolved route stays unblocked', async () => {
      const { first, second, saved, retained } = await retry('StartSession', { account: enMaas });
      expect(first.startupBlocker).toBeUndefined();
      expect(second.startupBlocker).toBeUndefined();
      expect(saved).toEqual(retained);
    });
    it('still refuses accounts New chat cannot start locally, with a named reason', async () => {
      for (const tool of ['StartSession', 'TelosCreateSession'] as const)
        expect(
          (await propose(tool, { account: { accountId: 'gemini', model: 'g' } })).result
            .startupBlocker,
        ).toMatch(/Local Mac Codex/);
      expect(
        (await propose('TelosCreateSession', { account: { accountId: 'claude', model: 'opus' } }))
          .result.startupBlocker,
      ).toMatch(/Telos worker sessions currently start only on a Local Mac Codex account/);
      expect(
        (await propose('StartSession', { account: { accountId: 'missing', model: 'x' } })).result
          .startupBlocker,
      ).toMatch(/not configured on this Mac/);
      expect(
        (
          await propose('StartSession', {
            account: enMaas,
            execution: { location: 'openshell' },
          })
        ).result.startupBlocker,
      ).toMatch(/require Local Mac/);
    });
  });
  it('does not create proposals for a stale or unverified tool invocation', async () => {
    const f = fixture();
    await expect(f.tools.execute(input, new AbortController().signal, undefined)).rejects.toThrow();
    f.current.mockImplementation(() => {
      throw Error('revoked');
    });
    await expect(
      f.tools.execute(input, new AbortController().signal, { turnId: 'turn', callId: 'call' }),
    ).rejects.toThrow('revoked');
    expect(f.store.propose).not.toHaveBeenCalled();
  });
});

// Dimitri, 10 Dec 2026: "Every CoS should start every agent in auto mode."
describe('seat-proposed sessions default to Auto', () => {
  const isActiveMember = vi.fn<(chatId: string) => boolean>();
  beforeEach(() => {
    isActiveMember.mockReset();
    installSeatTermGuard({ isActiveMember } as never);
  });
  afterEach(() => installSeatTermGuard(undefined));
  const unset = { requestId: input.requestId, title: input.title, prompt: input.prompt };
  const call = { turnId: 'turn', callId: 'call' };
  const proposedMode = (f: ReturnType<typeof fixture>) =>
    f.store.propose.mock.calls.at(-1)![0].configuration.mode;

  it('defaults a seat member StartSession proposal without a mode to auto', async () => {
    isActiveMember.mockReturnValue(true);
    const f = fixture();
    await f.tools.execute(unset, new AbortController().signal, call);
    expect(isActiveMember).toHaveBeenCalledWith('source');
    expect(proposedMode(f)).toBe('auto');
  });

  it('defaults a seat member TelosCreateSession proposal without a mode to auto', async () => {
    isActiveMember.mockReturnValue(true);
    const f = fixture();
    await f.tools.execute(
      { ...unset, itemId: 'selected-slice', expectedRevision: 'a'.repeat(64) },
      new AbortController().signal,
      call,
      'TelosCreateSession',
    );
    expect(proposedMode(f)).toBe('auto');
  });

  it('keeps a mode the seat member chose', async () => {
    isActiveMember.mockReturnValue(true);
    const f = fixture();
    await f.tools.execute(
      { ...unset, overrides: { mode: 'agent' } },
      new AbortController().signal,
      call,
    );
    expect(proposedMode(f)).toBe('agent');
  });

  it('keeps the saved default for ordinary chats', async () => {
    isActiveMember.mockReturnValue(false);
    const f = fixture();
    await f.tools.execute(unset, new AbortController().signal, call);
    expect(proposedMode(f)).toBe('agent');
  });

  it('keeps the saved default when seat membership cannot be read', async () => {
    isActiveMember.mockImplementation(() => {
      throw Error('seat store closed');
    });
    const f = fixture();
    await f.tools.execute(unset, new AbortController().signal, call);
    expect(proposedMode(f)).toBe('agent');
  });
});

// Dimitri, 17 Dec 2026: read-only cross-family reviewers proposed by seat
// workers start without an approval card; everything else keeps the card.
describe('StartSession reviewer proposals', () => {
  const MIN = 60_000;
  const call = { turnId: 'turn', callId: 'call' };
  const review = { repository: 'dimakis/mitzo', pullRequest: 1650 };
  const policy = {
    account: {
      accountId: 'a',
      provider: 'openai-codex' as const,
      profileRevision: '1',
      model: 'gpt-review',
    },
    maxConcurrent: 3,
    idleMinutes: 20,
    cardLapseMinutes: 45,
  };
  let dir: string;
  let seats: SeatStore;
  const start = vi.fn(async (record: unknown) => record);
  const live: unknown[] = [];
  const author = { provider: 'anthropic-vertex' };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewer-proposal-'));
    seats = new SeatStore(join(dir, 'seats.db'));
    seats.createSeat({ id: 'mitzo', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
    seats.registerWorker({
      seatId: 'mitzo',
      chatId: 'source',
      role: 'PR',
      requestId: randomUUID(),
    });
    seats.append({
      seatId: 'mitzo',
      ledger: 'merge_queue',
      chatId: PR_WATCH_AUTHOR,
      system: PR_WATCH_AUTHOR,
      expectedRevision: seats.ledger('mitzo', 'merge_queue').revision,
      requestId: randomUUID(),
      source: 'PR Watch',
      entries: [
        {
          key: 'dimakis/mitzo#1650',
          data: {
            pr: { repo: 'dimakis/mitzo', number: 1650 },
            ownerChatId: 'source',
            authorChatId: 'source',
          },
        },
      ],
    });
    live.length = 0;
    author.provider = 'anthropic-vertex';
    start.mockClear();
    installReviewerAutoStart({
      eligibility: {
        seats,
        launches: { liveReviewers: () => live as never },
        provider: () => author.provider,
        codexProvider: (provider) => provider === 'openai-codex',
      },
      lifecycle: { start } as never,
      reviewerOf: () => undefined,
    });
  });
  afterEach(() => {
    installReviewerAutoStart(undefined);
    seats.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const caller = {
    requestId: input.requestId,
    title: 'Review #1650',
    prompt: 'Check the seat authority change.',
    // A caller's own runtime choices never reach an auto-started reviewer.
    overrides: { mode: 'ask', runtime: { account: { accountId: 'claude', model: 'opus' } } },
    review,
  };

  it('starts an eligible reviewer at once with the seat reviewer and read-only profile', async () => {
    seats.updateSeat('mitzo', { reviewerAutoStart: policy });
    const f = fixture();
    const result = (await f.tools.execute(
      caller,
      new AbortController().signal,
      call,
    )) as unknown as {
      autoStart: { started: boolean; seatId: string };
    };
    const proposed = f.store.propose.mock.calls.at(-1)![0];
    expect(proposed.configuration).toMatchObject({
      mode: 'auto',
      runtime: {
        account: { accountId: 'a', model: 'gpt-review' },
        accountReference: { accountId: 'a', provider: 'openai-codex', profileRevision: '1' },
        agentProfile: { kind: 'builtin', profileId: 'mitzo-readonly-reviewer', revision: 1 },
        execution: { location: 'local', targetId: 'host' },
      },
      extraTools: [],
    });
    expect(proposed.review).toEqual(review);
    expect(proposed.reviewerAutoStart).toMatchObject({ seatId: 'mitzo', idleMinutes: 20 });
    expect(proposed.reviewerAuthSessionId).toBe('login');
    expect(proposed.lapsesAt).toBeUndefined();
    expect(proposed.prompt).toMatch(
      /^Mitzo started you as a read-only reviewer of dimakis\/mitzo#1650/,
    );
    expect(proposed.prompt).toContain('recipientConversationId source');
    expect(proposed.prompt.endsWith(caller.prompt)).toBe(true);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: '9fbe6c84-ebac-4223-9f48-617f3ab7075f' }),
      { id: 'login' },
    );
    expect(result.autoStart).toMatchObject({ started: true, seatId: 'mitzo' });
  });

  it.each([
    ['auto_start_off', () => {}, 30],
    [
      'same_family',
      () => {
        // A Codex-authored PR with a Codex seat reviewer.
        author.provider = 'openai-codex';
        seats.updateSeat('mitzo', { reviewerAutoStart: policy });
      },
      45,
    ],
    [
      // Read-only enforcement is qualified only on Local Mac Codex.
      'reviewer_route_unqualified',
      () =>
        seats.updateSeat('mitzo', {
          reviewerAutoStart: {
            ...policy,
            account: { ...policy.account, accountId: 'claude', provider: 'anthropic-claude' },
          },
        }),
      45,
    ],
    [
      'pr_reviewer_live',
      () => {
        seats.updateSeat('mitzo', { reviewerAutoStart: policy });
        live.push({ review, state: 'running', reviewerAutoStart: { seatId: 'mitzo' } });
      },
      45,
    ],
  ])(
    'keeps an ineligible (%s) reviewer an ordinary card that lapses',
    async (reason, setup, minutes) => {
      setup();
      const f = fixture();
      const before = Date.now();
      const result = (await f.tools.execute(
        caller,
        new AbortController().signal,
        call,
      )) as unknown as {
        autoStart: { started: boolean; reason: string; lapsesInMinutes: number };
      };
      const proposed = f.store.propose.mock.calls.at(-1)![0];
      expect(proposed.configuration.mode).toBe('ask');
      expect(proposed.configuration.runtime.account.accountId).toBe('claude');
      expect(proposed.prompt).toBe(caller.prompt);
      expect(proposed.reviewerAutoStart).toBeUndefined();
      expect(proposed.review).toEqual(review);
      expect(proposed.lapsesAt).toBeGreaterThanOrEqual(before + minutes * MIN);
      expect(start).not.toHaveBeenCalled();
      expect(result.autoStart).toMatchObject({ started: false, reason, lapsesInMinutes: minutes });
    },
  );

  it('keeps a non-seat caller an ordinary card without a lapse', async () => {
    seats.updateSeat('mitzo', { reviewerAutoStart: policy });
    seats.removeWorker({ seatId: 'mitzo', chatId: 'source', requestId: randomUUID() });
    const f = fixture();
    const result = (await f.tools.execute(
      caller,
      new AbortController().signal,
      call,
    )) as unknown as {
      autoStart: { started: boolean; reason: string };
    };
    const proposed = f.store.propose.mock.calls.at(-1)![0];
    expect(proposed.lapsesAt).toBeUndefined();
    expect(proposed.reviewerAutoStart).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(result.autoStart).toMatchObject({ started: false, reason: 'not_seat_worker' });
  });

  // Codex review of b30cbeb4d, finding 2: the route is resolved across an await
  // from one policy; a policy replaced meanwhile must not start the old account.
  describe('a seat policy replaced while the route resolves', () => {
    afterEach(() => {
      host.inventoryRead.hook = undefined;
    });
    const replaceWith = (model: string) =>
      seats.updateSeat('mitzo', {
        reviewerAutoStart: { ...policy, account: { ...policy.account, model } },
      });

    it('resolves again and starts the replacement policy', async () => {
      seats.updateSeat('mitzo', { reviewerAutoStart: policy });
      host.inventoryRead.hook = () => {
        host.inventoryRead.hook = undefined;
        replaceWith('gpt-replacement');
      };
      const f = fixture();
      await f.tools.execute(caller, new AbortController().signal, call);
      const proposed = f.store.propose.mock.calls.at(-1)![0];
      expect(proposed.configuration.runtime.account.model).toBe('gpt-replacement');
      expect(start).toHaveBeenCalledTimes(1);
    });

    it('falls back to the card when the policy keeps changing', async () => {
      seats.updateSeat('mitzo', { reviewerAutoStart: policy });
      let model = 0;
      host.inventoryRead.hook = () => replaceWith(`gpt-${++model}`);
      const f = fixture();
      const result = (await f.tools.execute(
        caller,
        new AbortController().signal,
        call,
      )) as unknown as { autoStart: { started: boolean; reason: string } };
      const proposed = f.store.propose.mock.calls.at(-1)![0];
      expect(proposed.reviewerAutoStart).toBeUndefined();
      expect(proposed.configuration.runtime.account.accountId).toBe('claude');
      expect(start).not.toHaveBeenCalled();
      expect(result.autoStart).toMatchObject({ started: false, reason: 'policy_changed' });
    });
  });
});
