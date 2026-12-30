import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, onTestFinished } from 'vitest';
import type { ManagedSession } from '@mitzo/harness';

// This unit fixture needs no host MCP configuration or executable integrations.
vi.mock('../mcp-config.js', () => ({
  loadMcpServers: () => ({}),
  getMcpConfigPaths: () => [],
  loadFromFile: () => ({}),
}));

vi.mock('../worktree.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    removeWorktree: vi.fn(),
    hasUncommittedWork: vi.fn().mockReturnValue(null),
    createWorktreeAsync: vi.fn(actual.createWorktreeAsync as (...args: unknown[]) => unknown),
  };
});

vi.mock('../repo-config.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadRepoConfig: vi.fn(actual.loadRepoConfig as (...args: unknown[]) => unknown),
  };
});

describe('chat module exports', () => {
  // The first import transforms the whole chat module graph; keep that one-off
  // cost out of the first test's duration budget.
  beforeAll(async () => {
    await import('../chat.js');
  }, 30_000);

  it('exports expected functions', async () => {
    const chat = await import('../chat.js');
    expect(typeof chat.startChat).toBe('function');
    expect(typeof chat.stopChat).toBe('function');
    expect(typeof chat.isActive).toBe('function');
    expect(typeof chat.getSessions).toBe('function');
    expect(typeof chat.getMessages).toBe('function');
    expect(typeof chat.detachChat).toBe('function');
    expect(typeof chat.reattachChat).toBe('function');
    expect(typeof chat.hideSession).toBe('function');
    expect(typeof chat.hideAllSessions).toBe('function');
  });

  it('isActive returns false for unknown client', async () => {
    const { isActive } = await import('../chat.js');
    expect(isActive('nonexistent-client')).toBe(false);
  });

  it('marks a user interrupt, and clears the mark when the interrupt fails', async () => {
    const { interruptByUser } = await import('../chat.js');
    const session = {} as ManagedSession;
    await interruptByUser(session, { interrupt: async () => {} });
    expect(session.userInterruptRequested).toBe(true);

    const failure = new Error('interrupt failed');
    session.userInterruptRequested = undefined;
    await expect(
      interruptByUser(session, {
        interrupt: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    // The turn may still end in a genuine failure, which must be shown.
    expect(session.userInterruptRequested).toBe(false);
  });

  it('stopChat is safe to call for unknown client', async () => {
    const { stopChat } = await import('../chat.js');
    expect(() => stopChat('nonexistent-client')).not.toThrow();
  });
});

describe('OpenShell workspace prompt', () => {
  it('exposes only the sandbox path to the runtime', async () => {
    const { buildOpenShellWorkspaceSystemPrompt } = await import('../chat.js');
    const prompt = buildOpenShellWorkspaceSystemPrompt('/sandbox/workspaces/mgmt', 'task-1');
    expect(prompt).toContain('/sandbox/workspaces/mgmt');
    expect(prompt).toContain('task-1');
    expect(prompt).not.toContain('/private/tmp');
    expect(prompt).toContain('Host worktree paths');
  });

  it('does not advertise host-only task tools inside OpenShell', async () => {
    const { supportsHostTaskTools } = await import('../chat.js');
    expect(supportsHostTaskTools(true)).toBe(false);
    expect(supportsHostTaskTools(false)).toBe(true);
  });
});

describe('getSessions', () => {
  it('returns an array', async () => {
    const { getSessions } = await import('../chat.js');
    const result = await getSessions();
    expect(Array.isArray(result.sessions)).toBe(true);
    expect(typeof result.hasMore).toBe('boolean');
  });

  it('session objects have expected shape', async () => {
    const { getSessions } = await import('../chat.js');
    const { sessions } = await getSessions();
    for (const s of sessions) {
      expect(s).toHaveProperty('id');
      expect(s).toHaveProperty('summary');
      expect(s).toHaveProperty('lastModified');
    }
  });
});

describe('resolveResumeCwd', () => {
  it('falls back to BASE_REPO when stored CWD no longer exists', async () => {
    const chat = await import('../chat.js');

    const result = chat.resolveResumeCwd(
      { resume: 'sess-test' },
      {
        getSession: () => ({ cwd: '/tmp/deleted-worktree' }),
        pathExists: () => false,
      },
    );

    expect(result).toBe(chat.BASE_REPO);
  });

  it('uses stored CWD when it still exists', async () => {
    const chat = await import('../chat.js');

    const result = chat.resolveResumeCwd(
      { resume: 'sess-test' },
      {
        getSession: () => ({ cwd: '/existing/path' }),
        pathExists: () => true,
      },
    );

    expect(result).toBe('/existing/path');
  });

  it('returns explicit cwd when provided (ignores resume)', async () => {
    const chat = await import('../chat.js');
    const result = chat.resolveResumeCwd({ cwd: '/explicit', resume: 'sess-test' });
    expect(result).toBe('/explicit');
  });

  it('returns BASE_REPO when no resume or cwd', async () => {
    const chat = await import('../chat.js');
    const result = chat.resolveResumeCwd({});
    expect(result).toBe(chat.BASE_REPO);
  });
});

describe('generateWtId', () => {
  it('produces unique IDs across 100 calls', async () => {
    const { generateWtId } = await import('../chat.js');
    const ids = new Set(Array.from({ length: 100 }, () => generateWtId()));
    expect(ids.size).toBe(100);
  });

  it('matches YYYY-MM-DD-<12 hex chars> format', async () => {
    const { generateWtId } = await import('../chat.js');
    const id = generateWtId();
    expect(id).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/);
  });
});

describe('getMessages', () => {
  it('returns an array for unknown session', async () => {
    const { getMessages } = await import('../chat.js');
    const messages = await getMessages('nonexistent-session-id');
    expect(Array.isArray(messages)).toBe(true);
    expect(messages.length).toBe(0);
  });
});

it('blocks ordinary send, interrupt and cold start while the contributor owner has an unsettled claim', async () => {
  const chat = await import('../chat.js');
  const childId = 'owned-contributor-child';
  chat.eventStore.upsertSession({ sessionId: childId });
  chat.eventStore.append(childId, 'contributor_execution', {
    childSessionId: childId,
    coordinatorSessionId: 'coordinator',
    deliveryId: 'delivery',
    seatId: 'contributor',
    claimToken: 'claim',
    idempotencyKey: 'recipient',
  });
  const claims = vi
    .spyOn(chat.eventStore, 'getUnsettledSymposiumSeatExecutions')
    .mockReturnValue([{ attemptId: 1, claimToken: 'claim', idempotencyKey: 'recipient' }]);
  const transport = { send: vi.fn(), isOpen: () => true };
  const push = vi.fn();
  chat.registry.register('owned-child-client', {
    transport,
    abortController: new AbortController(),
    mode: 'agent',
    sessionAllowList: new Set(),
    sessionId: childId,
  });
  chat.registry.get('owned-child-client')!.inputQueue = { push, close: () => {} };
  try {
    await expect(chat.sendToChat('owned-child-client', 'new input')).rejects.toThrow(
      /directed messages/,
    );
    await expect(chat.interruptChat('owned-child-client', 'interrupt input')).rejects.toThrow(
      /directed messages/,
    );
    await expect(
      chat.startChat(transport, 'cold-child-client', 'resume input', { resume: childId }),
    ).rejects.toThrow(/directed messages/);
    await expect(
      chat.startChat(transport, 'private-contributor-client', 'coordinator input', {
        resume: childId,
        contributorExecution: {
          coordinatorSessionId: 'coordinator',
          deliveryId: 'delivery',
          seatId: 'contributor',
          claimToken: 'claim',
          idempotencyKey: 'recipient',
        },
      }),
    ).rejects.toThrow(/already has a live/);
    expect(chat.registry.findBySessionId(childId)?.clientId).toBe('owned-child-client');
    expect(push).not.toHaveBeenCalled();
  } finally {
    claims.mockRestore();
    chat.registry.abort('owned-child-client');
  }
}, 15000);

it('preserves trusted driver cleanup of its owned query while the durable cleanup fence remains unsettled', async () => {
  const chat = await import('../chat.js');
  const childId = 'trusted-contributor-cleanup-child';
  chat.eventStore.upsertSession({ sessionId: childId });
  chat.eventStore.append(childId, 'contributor_execution', {
    childSessionId: childId,
    coordinatorSessionId: 'coordinator',
    deliveryId: 'delivery',
    seatId: 'contributor',
    claimToken: 'claim',
    idempotencyKey: 'recipient',
  });
  const claims = vi
    .spyOn(chat.eventStore, 'getUnsettledSymposiumSeatExecutions')
    .mockReturnValue([{ attemptId: 1, claimToken: 'claim', idempotencyKey: 'recipient' }]);
  const close = vi.fn();
  const abortController = new AbortController();
  chat.registry.register('trusted-contributor-driver', {
    transport: { send: vi.fn(), isOpen: () => true },
    abortController,
    mode: 'agent',
    sessionAllowList: new Set(),
    sessionId: childId,
  });
  chat.registry.get('trusted-contributor-driver')!.queryInstance = {
    close,
  } as unknown as ManagedSession['queryInstance'];
  try {
    expect(() => chat.stopChat('trusted-contributor-driver')).not.toThrow();
    expect(close).toHaveBeenCalledOnce();
    expect(abortController.signal.aborted).toBe(true);
    expect(
      chat.eventStore.getUnsettledSymposiumSeatExecutions('coordinator', 'contributor'),
    ).toHaveLength(1);
  } finally {
    claims.mockRestore();
    chat.registry.abort('trusted-contributor-driver');
  }
});

describe('cleanupSessionWorktrees', () => {
  it.each(['clean', 'dirty', 'unknown'])(
    'retains all resumable SDK worktree mappings on stop (%s)',
    async (status) => {
      const worktree = await import('../worktree.js');
      const remove = worktree.removeWorktree as ReturnType<typeof vi.fn>;
      remove.mockClear();
      (worktree.hasUncommittedWork as ReturnType<typeof vi.fn>).mockReturnValue(
        status === 'clean' ? null : status === 'dirty' ? 'M file' : '[git status failed: timeout]',
      );
      const { cleanupSessionWorktrees } = await import('../chat.js');
      const paths = new Map([
        ['primary', { path: '/repo/.claude/worktrees/abc', wtId: 'abc' }],
        ['mitzo', { path: '/tools/mitzo/.claude/worktrees/abc', wtId: 'abc' }],
      ]);
      const session = { worktreePaths: paths } as unknown as ManagedSession;
      cleanupSessionWorktrees(session);
      expect(session.worktreePaths).toEqual(paths);
      expect(session.worktreePaths.size).toBe(2);
      expect(remove).not.toHaveBeenCalled();
    },
  );
});

describe('createSessionWorktrees — lazy secondary creation', () => {
  let createWorktreeMock: ReturnType<typeof vi.fn>;
  let realNow: () => number;

  beforeEach(async () => {
    const worktreeMod = await import('../worktree.js');
    createWorktreeMock = worktreeMod.createWorktreeAsync as ReturnType<typeof vi.fn>;
    createWorktreeMock.mockReset();
    createWorktreeMock.mockResolvedValue('/repo/.claude/worktrees/test-id');

    const { loadRepoConfig } = await import('../repo-config.js');
    (loadRepoConfig as ReturnType<typeof vi.fn>).mockReturnValue({
      repos: { mitzo: '/tools/mitzo', centaur: '/projects/centaur' },
      isolation: true,
      resolvedVenvPaths: [],
      toolTierOverrides: {},
      runtimeSymlinks: [],
    });

    realNow = Date.now;
    Date.now = () => realNow() + 10_000;
  });

  afterEach(() => {
    Date.now = realNow;
    vi.restoreAllMocks();
  });

  it('creates only primary worktree (no secondary repos)', async () => {
    const { createSessionWorktrees } = await import('../chat.js');
    // Vitest always sets REPO_PATH (BASE_REPO) to a per-run directory and the
    // repo config enables isolation, so the primary worktree is created. Give
    // it a real (fake) directory for its session marker; secondaries are lazy.
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const primary = mkdtempSync(join(tmpdir(), 'chat-primary-worktree-'));
    onTestFinished(() => rmSync(primary, { recursive: true, force: true }));
    createWorktreeMock.mockResolvedValue(primary);
    const mockTransport = { send: vi.fn(), isOpen: () => true };
    const result = await createSessionWorktrees(mockTransport as never, '/repo', 'test-id', {});

    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(createWorktreeMock.mock.calls[0][0]).toBe('test-id');
    expect([...result.repoWorktrees.keys()]).toEqual(['primary']);
    expect(result.cwd).toBe(primary);
  });
});

describe('startChat finally block does NOT clean up worktrees', () => {
  it('cleanupSessionWorktrees is not called unconditionally after query loop', async () => {
    // Phase 2e: worktrees survive until explicit close or stale GC.
    // Verify by reading the source: the finally block should not call
    // cleanupSessionWorktrees. This is a structural test — we grep the
    // actual source to ensure the pattern is absent.
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');

    // The finally block should NOT contain cleanupSessionWorktrees
    const finallyMatch = chatSource.match(/\} finally \{([^}]*)\}/s);
    expect(finallyMatch).not.toBeNull();
    expect(finallyMatch![1]).not.toContain('cleanupSessionWorktrees');
  });
});

// Structural tests: startChat requires the full Agent SDK query() pipeline,
// making behavioral mocking impractical. Source-code assertions lock in the
// key invariant (store + echo + broadcast before runQueryLoop) with minimal
// coupling to the SDK internals.
describe('startChat stores user message for resumed sessions', () => {
  let chatSource: string;

  beforeAll(async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');
  });

  it('appends user_message to eventStore before runQueryLoop', () => {
    const appendIdx = chatSource.indexOf(
      'storeAndEchoIfNew(',
      chatSource.indexOf('session.queryInstance = q'),
    );
    const queryLoopIdx = chatSource.indexOf('await runQueryLoop(');
    expect(appendIdx).toBeGreaterThan(-1);
    expect(queryLoopIdx).toBeGreaterThan(-1);
    expect(appendIdx).toBeLessThan(queryLoopIdx);
  });

  it('echoes user_message to transport and broadcasts to observers', () => {
    // Region between the resume guard and runQueryLoop — bounds the block
    // without fragile brace-matching or magic byte offsets.
    const start = chatSource.indexOf(
      '// For resumed sessions the prompt is sent to the SDK',
      chatSource.indexOf('session.queryInstance = q'),
    );
    const end = chatSource.indexOf('await runQueryLoop(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const region = chatSource.slice(start, end);
    expect(region).toContain('storeAndEchoIfNew(');
    expect(region).toContain('session.observers');
    const helper = chatSource.slice(
      chatSource.indexOf('function storeAndEchoIfNew('),
      chatSource.indexOf('/** Push a follow-up'),
    );
    expect(helper).toContain("eventStore.append(sessionId, 'user_message'");
    expect(helper).toContain('send(transport, echo)');
    expect(helper).toContain('broadcastToObservers(observers, echo)');
  });

  it('uses clientMsgId with resume fallback for messageId', () => {
    const start = chatSource.indexOf(
      '// For resumed sessions the prompt is sent to the SDK',
      chatSource.indexOf('session.queryInstance = q'),
    );
    const end = chatSource.indexOf('await runQueryLoop(', start);
    const region = chatSource.slice(start, end);
    expect(region).toContain('options.clientMsgId');
    expect(region).toMatch(/umsg-.*-resume/);
  });
});

// Structural tests: resume resolution requires the Agent SDK query() pipeline,
// so we assert against the source rather than invoking startChat() directly.
describe('resume resolves SDK session ID', () => {
  let chatSource: string;

  beforeAll(async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');
  });

  it('calls getSessionSdkId before passing resume to query()', () => {
    expect(chatSource).toContain('getSessionSdkId(BASE_REPO, options.resume)');
  });

  it('guards BASE_REPO with ternary to avoid empty-string falsy bug', () => {
    // Must use ternary (BASE_REPO ? ...) not && (which returns '' for empty string)
    expect(chatSource).toContain('BASE_REPO ? getSessionSdkId(BASE_REPO');
  });

  it('falls back to raw options.resume when lookup returns undefined', () => {
    expect(chatSource).toContain('?? options.resume');
  });

  it('resolvedResume is computed before the query() call', () => {
    const resolveIdx = chatSource.indexOf('let resolvedResume');
    const queryIdx = chatSource.indexOf('createSdkTurnQuery({');
    expect(resolveIdx).toBeGreaterThan(-1);
    expect(queryIdx).toBeGreaterThan(resolveIdx);
    // A fresh start for a missing agent conversation keeps the same SDK identity.
    expect(chatSource.slice(queryIdx)).toContain(
      'sdkSessionId: resolvedResume ?? freshAgentSessionId ?? newSdkSessionId!',
    );
  });

  it('warns when REPO_PATH is unset during resume', () => {
    expect(chatSource).toContain(
      'REPO_PATH unset — resume will use raw worktree ID, SDK may reject it',
    );
  });
});

// Structural tests: image-block recovery from a saved SDK transcript requires
// the full Agent SDK query() pipeline, so we assert the wiring against the
// source. The repair itself is covered by model-input-history.test.ts and the
// per-turn hook invocation by the query-factory suites.
describe('resumed history image repair wiring', () => {
  let chatSource: string;

  beforeAll(async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');
  });

  it('repairs the cold-resume path before the first query reads the transcript', () => {
    const gate = 'if (resolvedResume && !modelImageSupport(options.model))';
    const gateIdx = chatSource.indexOf(gate);
    expect(gateIdx).toBeGreaterThan(-1);
    const repairIdx = chatSource.indexOf('await repairSdkSessionHistory({', gateIdx);
    expect(repairIdx).toBeGreaterThan(gateIdx);
    expect(chatSource.slice(repairIdx, repairIdx + 300)).toContain('sdkSessionId: resolvedResume');
  });

  it('repairs every later turn of the legacy turn-query path with the session SDK id', () => {
    const hookIdx = chatSource.indexOf('repairHistoryBeforeResume: createSdkHistoryImageRepair({');
    expect(hookIdx).toBeGreaterThan(-1);
    expect(chatSource.slice(hookIdx, hookIdx + 700)).toContain(
      'sdkSessionId: () => resolvedResume ?? freshAgentSessionId ?? newSdkSessionId!',
    );
    // The repair is not gated on a cold resume: a fresh session's own history
    // is repaired too.
    expect(chatSource.slice(hookIdx, hookIdx + 700)).toContain(
      'modelImageSupport: () => modelImageSupport(options.model)',
    );
  });

  it('repairs every later turn of the owned-runtime path with its own SDK id', () => {
    const hookIdx = chatSource.indexOf('repairHistoryBeforeResume: (selection) =>');
    expect(hookIdx).toBeGreaterThan(-1);
    expect(chatSource.slice(hookIdx, hookIdx + 900)).toContain(
      'options.ordinarySdkAuthority!.sdkSessionId()',
    );
    // The owned runtime repairs the turn's own selection, falling back to the
    // session model when the selection carries none.
    expect(chatSource.slice(hookIdx, hookIdx + 900)).toContain(
      'modelImageSupport: (model) => modelImageSupport(model ?? options.model)',
    );
  });
});

describe('model input Read denial wiring', () => {
  let chatSource: string;

  beforeAll(async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');
  });

  it('denies image-extension Reads for a text-only model with a notebook-specific hint', () => {
    const gateIdx = chatSource.indexOf('MODEL_READ_IMAGE_EXTENSIONS.has(extension)');
    expect(gateIdx).toBeGreaterThan(-1);
    const block = chatSource.slice(gateIdx, gateIdx + 700);
    // The reviewed message function (behaviorally tested in
    // model-input-modality.test.ts) carries the notebook hint.
    expect(block).toContain('modelImageReadDeniedMessage({');
    expect(block).toContain('filePath: input.file_path');
    expect(block).toContain("code: 'model_input_image_read_denied'");
  });

  it('guards against the account default model when no model was selected', () => {
    const wrapperIdx = chatSource.indexOf('const modelImageSupport = (model?: string): boolean =>');
    expect(wrapperIdx).toBeGreaterThan(-1);
    // Every repair and Read-denial gate goes through this wrapper, so a send
    // without an explicit model still resolves the bound default's modality.
    expect(chatSource.slice(wrapperIdx, wrapperIdx + 300)).toContain(
      'model ?? accountBinding?.model',
    );
  });
});

describe('isIsolationEnabled', () => {
  let originalEnv: string | undefined;

  let realNow: () => number;

  beforeEach(async () => {
    originalEnv = process.env.WORKTREE_ENABLED;
    realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    const { loadRepoConfig } = await import('../repo-config.js');
    (loadRepoConfig as ReturnType<typeof vi.fn>).mockReturnValue({
      isolation: true,
      repos: {},
      resolvedVenvPaths: [],
      toolTierOverrides: {},
    });
  });

  afterEach(() => {
    Date.now = realNow;
    if (originalEnv === undefined) {
      delete process.env.WORKTREE_ENABLED;
    } else {
      process.env.WORKTREE_ENABLED = originalEnv;
    }
    vi.restoreAllMocks();
  });

  it('defaults to true with no overrides', async () => {
    delete process.env.WORKTREE_ENABLED;
    const { isIsolationEnabled, getRepoConfig } = await import('../chat.js');
    getRepoConfig(); // prime cache with mock
    expect(isIsolationEnabled()).toBe(true);
  });

  it('WORKTREE_ENABLED=false is an absolute ceiling', async () => {
    process.env.WORKTREE_ENABLED = 'false';
    const { isIsolationEnabled } = await import('../chat.js');
    // Even with per-session true, env var wins
    expect(isIsolationEnabled(true)).toBe(false);
  });

  it('per-session false overrides config true', async () => {
    delete process.env.WORKTREE_ENABLED;
    const { isIsolationEnabled } = await import('../chat.js');
    expect(isIsolationEnabled(false)).toBe(false);
  });

  it('per-session true enables isolation', async () => {
    delete process.env.WORKTREE_ENABLED;
    const { isIsolationEnabled } = await import('../chat.js');
    expect(isIsolationEnabled(true)).toBe(true);
  });

  it('undefined per-session falls through to config', async () => {
    delete process.env.WORKTREE_ENABLED;
    const { isIsolationEnabled, getRepoConfig } = await import('../chat.js');
    getRepoConfig(); // prime cache with mock
    expect(isIsolationEnabled(undefined)).toBe(true);
  });
});

describe('discoverSessionWorktrees integration', () => {
  it('finds worktrees created by the worktree module', async () => {
    const { discoverSessionWorktrees } = await import('../worktree.js');
    const { mkdtempSync, mkdirSync, rmSync } = await import('fs');
    const { join } = await import('path');
    const { tmpdir } = await import('os');

    const primary = mkdtempSync(join(tmpdir(), 'mitzo-discover-chat-'));
    const secondary = mkdtempSync(join(tmpdir(), 'mitzo-discover-chat2-'));
    const wtId = '2026-04-20-abc123def456';

    try {
      mkdirSync(join(primary, '.claude', 'worktrees', wtId), { recursive: true });
      mkdirSync(join(secondary, '.claude', 'worktrees', wtId), { recursive: true });

      const result = discoverSessionWorktrees(wtId, primary, { secondary });

      expect(result.size).toBe(2);
      expect(result.has('primary')).toBe(true);
      expect(result.has('secondary')).toBe(true);
    } finally {
      rmSync(primary, { recursive: true, force: true });
      rmSync(secondary, { recursive: true, force: true });
    }
  });
});

// The unselected POST /api/sessions headless branch no longer exists.
// Its source-text resume assertion is superseded by actual HTTP rejection and
// registration coverage in session-create-runtime-selection.test.ts.

describe('validateResumable', () => {
  it('returns valid for a CWD that passes git check', async () => {
    const { validateResumable } = await import('../chat.js');
    const result = await validateResumable('/some/cwd', 'sess-1', {
      isGitDir: () => true,
      recreateWorktree: () => '',
    });
    expect(result).toEqual({ valid: true });
  });

  it('returns valid with recreated flag when worktree is rebuilt', async () => {
    const { validateResumable } = await import('../chat.js');
    const result = await validateResumable('/repo/.claude/worktrees/2026-04-22-abc123', 'sess-1', {
      isGitDir: () => false,
      recreateWorktree: () => '/repo/.claude/worktrees/2026-04-22-abc123',
    });
    expect(result).toEqual({ valid: true, recreated: true });
  });

  it('returns invalid when CWD is not a git dir and not a worktree path', async () => {
    const { validateResumable } = await import('../chat.js');
    const result = await validateResumable('/some/random/path', 'sess-1', {
      isGitDir: () => false,
      recreateWorktree: () => '',
    });
    expect(result).toEqual({ valid: false });
  });

  it('returns invalid when worktree recreation fails', async () => {
    const { validateResumable } = await import('../chat.js');
    const result = await validateResumable('/repo/.claude/worktrees/2026-04-22-abc123', 'sess-1', {
      isGitDir: () => false,
      recreateWorktree: () => {
        throw new Error('git failed');
      },
    });
    expect(result).toEqual({ valid: false });
  });
});

describe('resolveSshAuthSock', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns trimmed socket path on macOS', async () => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, platform: () => 'darwin' };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        execFile: vi.fn((_p, _a, _o, cb) =>
          cb(null, '  /private/tmp/com.apple.launchd.xxx/Listeners  \n'),
        ),
      };
    });
    const { resolveSshAuthSock } = await import('../chat.js');
    expect(await resolveSshAuthSock()).toBe('/private/tmp/com.apple.launchd.xxx/Listeners');
  });

  it('returns null when launchctl returns empty string', async () => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, platform: () => 'darwin' };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, execFile: vi.fn((_p, _a, _o, cb) => cb(null, '  \n')) };
    });
    const { resolveSshAuthSock } = await import('../chat.js');
    expect(await resolveSshAuthSock()).toBeNull();
  });

  it('returns null when launchctl fails', async () => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, platform: () => 'darwin' };
    });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        execFile: vi.fn().mockImplementation((_p, _a, _o, cb) => {
          cb(new Error('launchctl not found'), '');
        }),
      };
    });
    const { resolveSshAuthSock } = await import('../chat.js');
    expect(await resolveSshAuthSock()).toBeNull();
  });

  it('returns null on non-macOS platforms', async () => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, platform: () => 'linux' };
    });
    const { resolveSshAuthSock } = await import('../chat.js');
    expect(await resolveSshAuthSock()).toBeNull();
  });
});

describe('agent definition wiring', () => {
  it('loadAgentDef result is assignable to ManagedSession fields', async () => {
    // Verify the fire-and-forget contract: loadAgentDef returns a shape
    // that chat.ts can assign directly to session.agentDefinition and
    // session.agentDefinitionSource without casts.
    const { DEFAULT_AGENT_DEFINITION } = await import('../constants.js');
    const loaded = {
      definition: structuredClone(DEFAULT_AGENT_DEFINITION),
      source: 'fallback' as const,
    };

    // Simulate what chat.ts does in the fire-and-forget block
    const session: Partial<ManagedSession> = {};
    session.agentDefinition = loaded.definition;
    session.agentDefinitionSource = loaded.source;

    expect(session.agentDefinition).toBeDefined();
    expect(session.agentDefinition!.identity).toBeDefined();
    expect(session.agentDefinition!.identity.description).toBeTruthy();
    expect(session.agentDefinition!.provider.default).toBeTruthy();
    expect(['contexgin', 'local', 'fallback']).toContain(session.agentDefinitionSource);
  });
});

describe('closeout prompts echo to frontend', () => {
  let chatSource: string;

  beforeAll(async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    chatSource = readFileSync(join(import.meta.dirname, '..', 'chat.ts'), 'utf-8');
  });

  it('queueCloseoutPrompt durably admits provider work before echoing it', () => {
    const fnStart = chatSource.indexOf('function queueCloseoutPrompt(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = chatSource.indexOf('\n}', fnStart);
    const fnBody = chatSource.slice(fnStart, fnEnd);
    expect(fnBody.indexOf('admitCloseout({')).toBeLessThan(fnBody.indexOf('storeAndEchoIfNew('));
    expect(fnBody).toContain('if (admission.duplicate) return');
    expect(fnBody).toContain('storeAndEchoIfNew(');
    expect(fnBody).toContain("log.warn('skipping closeout admission — session not yet resolved'");
  });

  it('auto-closeout uses the provider-aware closeout queue', () => {
    const fnStart = chatSource.indexOf('function _closeoutSessionInner(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = chatSource.indexOf('\n}', fnStart);
    const fnBody = chatSource.slice(fnStart, fnEnd);
    expect(fnBody).toContain('queueCloseoutPrompt(session, clientId, CLOSEOUT_PROMPT, episode)');
  });

  it('user-closeout uses the provider-aware closeout queue', () => {
    const fnStart = chatSource.indexOf('export function closeSessionByUser(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = chatSource.indexOf('\nexport function', fnStart + 1);
    const fnBody = chatSource.slice(fnStart, fnEnd > -1 ? fnEnd : undefined);
    expect(fnBody).toContain(
      'queueCloseoutPrompt(session, clientId, USER_CLOSEOUT_PROMPT, episode)',
    );
    expect(fnBody).toContain('user close overlaps active automatic closeout');
  });

  it('only completes fallback closeout after its own echoed input and final SDK result', () => {
    const fallbackStart = chatSource.indexOf('const fallbackCloseoutAttempts');
    const mainStart = chatSource.indexOf('export async function startChat(');
    const fallback = chatSource.slice(fallbackStart, mainStart);
    const queryStart = chatSource.indexOf('await runQueryLoop(');
    const queryEnd = chatSource.indexOf('\n    );', queryStart);
    const queryOptions = chatSource.slice(queryStart, queryEnd);

    expect(fallback).toContain('inputUuid: string');
    expect(fallback).toContain('inputObserved');
    expect(fallback).toContain('markFallbackCloseoutInputObserved');
    expect(queryOptions).toContain('onUserInput: (cId, inputUuid)');
    expect(queryOptions).toContain('onResult: async (cId, result, inputUuid, evidence)');
    expect(queryOptions).toContain("result.is_error === true ? 'failed' : 'completed',");
    expect(fallback).toContain('inputUuid !== tracked.inputUuid');
    const onTurnEnd = queryOptions.slice(
      queryOptions.indexOf('onTurnEnd:'),
      queryOptions.indexOf('onResult:'),
    );
    expect(onTurnEnd).not.toContain('finishFallbackCloseout');
  });

  it('marks a hard-aborted fallback closeout ambiguous without claiming cancellation', () => {
    const fallbackStart = chatSource.indexOf('const fallbackCloseoutAttempts');
    const mainStart = chatSource.indexOf('export async function startChat(');
    const fallback = chatSource.slice(fallbackStart, mainStart);

    expect(fallback).toContain('function markFallbackCloseoutAmbiguous(');
    expect(fallback).toContain("'TERMINAL', 'ambiguous'");
    expect(fallback).toContain("'TERMINAL', 'failed'");
    expect(chatSource).toContain('() => markFallbackCloseoutAmbiguous(session)');
    expect(chatSource).not.toContain("() => finishFallbackCloseout(session, 'interrupted')");
  });
});
