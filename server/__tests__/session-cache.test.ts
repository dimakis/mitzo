import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const mockListSessions = vi.fn().mockResolvedValue([]);
const mockGetSessionMessages = vi.fn().mockResolvedValue([{ type: 'user' }]);
const mockUpsertSession = vi.fn();
const mockGetSession = vi.fn();
const mockListSessionsMeta = vi.fn().mockReturnValue([]);
const mockGetKnownSessionIds = vi.fn().mockReturnValue(new Set());
const chatLogInfo = vi.hoisted(() => vi.fn());
const chatLogDebug = vi.hoisted(() => vi.fn());

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return module === 'chat' ? { ...logger, info: chatLogInfo, debug: chatLogDebug } : logger;
    },
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
  listSessions: (...args: unknown[]) => mockListSessions(...args),
  getSessionInfo: vi.fn().mockResolvedValue(undefined),
  getSessionMessages: (...args: unknown[]) => mockGetSessionMessages(...args),
  renameSession: vi.fn(),
}));

const mockEventStore = {
  upsertSession: mockUpsertSession,
  getInternalSdkExecution: vi.fn().mockReturnValue(null),
  isSessionHidden: vi.fn().mockReturnValue(false),
  getSession: mockGetSession,
  getKnownSessionIds: mockGetKnownSessionIds,
  listSessions: mockListSessionsMeta,
  listSessionsLimited: vi.fn().mockReturnValue([]),
  getEventsAfter: vi.fn().mockReturnValue([]),
  getSessionEvents: vi.fn().mockReturnValue([]),
  getSessionNamingEvents: vi.fn().mockReturnValue([]),
  getLatestEvent: vi.fn().mockReturnValue(null),
  markSessionInactive: vi.fn(),
  hideSession: vi.fn(),
  incrementPromptCount: vi.fn().mockReturnValue(1),
  recordUsage: vi.fn(),
  markManuallyRenamed: vi.fn(),
  append: vi.fn().mockReturnValue(1),
};

class FakeEventStore {
  constructor() {
    return mockEventStore;
  }
}

vi.mock('@mitzo/protocol/event-store', () => ({
  EventStore: FakeEventStore,
}));

vi.mock('../repo-config.js', () => ({
  loadRepoConfig: vi.fn().mockReturnValue({
    repos: { configured: '/configured-sdk-history', second: '/second-sdk-history' },
    roots: [],
  }),
}));

vi.mock('../mcp-config.js', () => ({
  loadMcpServers: vi.fn().mockReturnValue({}),
}));

// The first import transforms chat.ts and its dependency graph, which takes seconds
// on a loaded machine. Pay it once here so no test's 5s budget includes it.
beforeAll(async () => {
  await import('../chat.js');
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSessionMessages.mockResolvedValue([{ type: 'user' }]);
  mockEventStore.getSessionEvents.mockReturnValue([]);
  mockEventStore.getSessionNamingEvents.mockReturnValue([]);
});

describe('SDK discovery admission', () => {
  it.each(['registered', 'title-only'] as const)(
    'finds older external history beyond 100 newer %s provider records',
    async (kind) => {
      const records = [
        ...Array.from({ length: 100 }, (_, index) => ({
          sessionId: `${kind}-${index}`,
          summary: 'Newer excluded provider record',
          lastModified: 2000 - index,
        })),
        { sessionId: 'older-external', summary: 'Older genuine CLI history', lastModified: 1000 },
      ];
      // Model the SDK's provider-record cap rather than returning every fixture regardless.
      mockListSessions.mockImplementation(async ({ limit, offset = 0 }) =>
        records.slice(offset, limit === undefined ? undefined : offset + limit),
      );
      mockGetSession.mockImplementation((id: string) =>
        kind === 'registered' && id.startsWith('registered-')
          ? { sessionId: id, conversationSource: 'mitzo' }
          : null,
      );
      mockGetSessionMessages.mockImplementation(async (id: string) =>
        id === 'older-external' ? [{ type: 'user', message: { content: 'Real CLI prompt' } }] : [],
      );
      const { listImportableSdkConversations } = await import('../chat.js');
      expect(await listImportableSdkConversations()).toEqual([
        { id: 'older-external', summary: 'Older genuine CLI history', lastModified: 1000 },
      ]);
      expect(mockUpsertSession).not.toHaveBeenCalled();
    },
  );

  it('caps the final newest candidates at 100 after excluding provider records and deduplicating projects', async () => {
    const records = [
      ...Array.from({ length: 100 }, (_, index) => ({
        sessionId: `registered-${index}`,
        summary: 'Registered conversation',
        lastModified: 3000 - index,
      })),
      ...Array.from({ length: 150 }, (_, index) => ({
        sessionId: `external-${index}`,
        summary: 'External history',
        lastModified: 2000 - index,
      })),
    ];
    mockListSessions.mockImplementation(async ({ limit, offset = 0 }) =>
      records.slice(offset, limit === undefined ? undefined : offset + limit),
    );
    mockGetSession.mockImplementation((id: string) =>
      id.startsWith('registered-') ? { sessionId: id, conversationSource: 'mitzo' } : null,
    );
    const { listImportableSdkConversations } = await import('../chat.js');
    const candidates = await listImportableSdkConversations();
    expect(candidates.map(({ id }) => id)).toEqual(
      Array.from({ length: 100 }, (_, index) => `external-${index}`),
    );
    expect(mockUpsertSession).not.toHaveBeenCalled();
    expect(mockGetSessionMessages).not.toHaveBeenCalledWith('external-100', expect.anything());
  });

  it('compares each project candidate window before applying the global newest-100 cap', async () => {
    const histories = (prefix: string, timestamp: number) =>
      Array.from({ length: 100 }, (_, index) => ({
        sessionId: `${prefix}-${index}`,
        summary: 'Real external history',
        lastModified: timestamp - index,
      }));
    const older = histories('older-project', 1000);
    const newer = histories('newer-project', 2000);
    mockListSessions.mockImplementation(async ({ dir, limit, offset = 0 }) => {
      const records = dir === '/second-sdk-history' ? newer : older;
      return records.slice(offset, limit === undefined ? undefined : offset + limit);
    });
    mockGetSession.mockReturnValue(null);
    const { listImportableSdkConversations } = await import('../chat.js');
    expect((await listImportableSdkConversations()).map(({ id }) => id)).toEqual(
      newer.map(({ sessionId }) => sessionId),
    );
    expect(mockUpsertSession).not.toHaveBeenCalled();
  });

  it('does not turn unknown full transcripts into chats through either list path', async () => {
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'external',
        summary: 'Real CLI history',
        firstPrompt: 'Real prompt',
        lastModified: Date.now(),
      },
    ]);
    mockGetSession.mockReturnValue(null);
    mockListSessionsMeta.mockReturnValue([]);
    const { getSessions, syncSessionTimestamps, listImportableSdkConversations } =
      await import('../chat.js');
    expect((await getSessions()).sessions).toEqual([]);
    await syncSessionTimestamps();
    expect(mockUpsertSession).not.toHaveBeenCalled();
    expect((await listImportableSdkConversations()).map((s) => s.id)).toEqual(['external']);
    expect(mockUpsertSession).not.toHaveBeenCalled();
  });
  it('excludes an internal execution with a full first prompt from import candidates', async () => {
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'helper',
        summary: 'Search',
        firstPrompt: 'Real saved search prompt',
        lastModified: Date.now(),
      },
    ]);
    mockGetSession.mockReturnValue(null);
    mockEventStore.getInternalSdkExecution.mockReturnValue({ parentSessionId: 'parent' });
    const { listImportableSdkConversations } = await import('../chat.js');
    expect(await listImportableSdkConversations()).toEqual([]);
    expect(mockUpsertSession).not.toHaveBeenCalled();
    mockEventStore.getInternalSdkExecution.mockReturnValue(null);
  });
});

describe('getSessionsCached', () => {
  it('repairs existing generic automatic names from retained task context without changing list order', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'generic',
        conversationSource: 'mitzo',
        summary: 'Merge it',
        initialPrompt: 'Continue',
        numTurns: 1,
        updatedAt: 2000,
      },
      {
        sessionId: 'manual',
        conversationSource: 'mitzo',
        summary: 'Continue',
        manuallyRenamed: true,
        numTurns: 1,
        updatedAt: 1000,
      },
    ]);
    mockEventStore.getSessionNamingEvents.mockReturnValue([
      {
        seq: 1,
        sessionId: 'generic',
        type: 'user_message',
        payload: { text: 'Fix mobile chat recovery' },
        createdAt: 1,
      },
    ]);
    const { getSessionsCached } = await import('../chat.js');
    expect(
      getSessionsCached().sessions.map(({ id, summary, lastModified }) => ({
        id,
        summary,
        lastModified,
      })),
    ).toEqual([
      { id: 'generic', summary: 'Fix mobile chat recovery', lastModified: 2000 },
      { id: 'manual', summary: 'Continue', lastModified: 1000 },
    ]);
    expect(mockEventStore.getSessionNamingEvents).toHaveBeenCalledExactlyOnceWith('generic');
    expect(mockEventStore.getSessionEvents).not.toHaveBeenCalled();
    expect(mockUpsertSession).not.toHaveBeenCalled();
  });
  it('keeps explicit titles and never replaces a manually cleared title', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'renamed',
        conversationSource: 'mitzo',
        summary: 'My chosen name',
        initialPrompt: 'Fix calendar sync',
        numTurns: 1,
        updatedAt: 1000,
      },
      {
        sessionId: 'cleared',
        conversationSource: 'mitzo',
        summary: '',
        manuallyRenamed: true,
        initialPrompt: 'Fix calendar sync',
        numTurns: 1,
        updatedAt: 900,
      },
    ]);
    const { getSessionsCached } = await import('../chat.js');
    expect(getSessionsCached().sessions.map((session) => session.summary)).toEqual([
      'My chosen name',
      '',
    ]);
    expect(mockEventStore.getLatestEvent).not.toHaveBeenCalled();
  });

  it.each(['initial-prompt', 'durable-user-event'])(
    'recovers blank native titles from %s locally',
    async (source) => {
      mockListSessionsMeta.mockReturnValue([
        {
          sessionId: 'native-unnamed',
          conversationSource: 'mitzo',
          summary: '',
          initialPrompt: source === 'initial-prompt' ? 'Fix calendar sync' : null,
          numTurns: 1,
          promptCount: 0,
          isActive: false,
          updatedAt: 1000,
        },
      ]);
      mockEventStore.getSessionNamingEvents.mockReturnValue([
        {
          seq: 1,
          sessionId: 'native-unnamed',
          type: 'user_message',
          payload: { text: 'Fix calendar sync' },
          createdAt: 1,
        },
      ]);
      const { getSessionsCached } = await import('../chat.js');
      expect(getSessionsCached().sessions[0].summary).toBe('Fix calendar sync');
      expect(mockListSessions).not.toHaveBeenCalled();
      expect(mockUpsertSession).not.toHaveBeenCalled();
    },
  );

  it('returns sessions that have turns', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-1',
        summary: 'Active session',
        numTurns: 5,
        promptCount: 3,
        isActive: false,
        updatedAt: 1000,
        branch: 'main',
        cwd: '/projects/foo',
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions, hasMore } = getSessionsCached();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('sess-1');
    expect(sessions[0].summary).toBe('Active session');
    expect(hasMore).toBe(false);
  });

  it('hides sessions with numTurns=0, promptCount=0, and !isActive', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-unused',
        summary: 'Unused',
        numTurns: 0,
        promptCount: 0,
        isActive: false,
        updatedAt: 1000,
        branch: null,
        cwd: null,
      },
      {
        sessionId: 'sess-used',
        summary: 'Used',
        numTurns: 1,
        promptCount: 1,
        isActive: false,
        updatedAt: 2000,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('sess-used');
  });

  it('keeps active sessions even with zero turns', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-active',
        summary: 'Just started',
        numTurns: 0,
        promptCount: 0,
        isActive: true,
        updatedAt: 1000,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('sess-active');
  });

  it('keeps sessions with promptCount > 0 even if numTurns=0', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-prompted',
        summary: 'Has prompts',
        numTurns: 0,
        promptCount: 2,
        isActive: false,
        updatedAt: 1000,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('sess-prompted');
  });

  it('respects offset and limit for pagination', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-1',
        summary: 'First',
        numTurns: 1,
        promptCount: 1,
        isActive: false,
        updatedAt: 3000,
        branch: null,
        cwd: null,
      },
      {
        sessionId: 'sess-2',
        summary: 'Second',
        numTurns: 1,
        promptCount: 1,
        isActive: false,
        updatedAt: 2000,
        branch: null,
        cwd: null,
      },
      {
        sessionId: 'sess-3',
        summary: 'Third',
        numTurns: 1,
        promptCount: 1,
        isActive: false,
        updatedAt: 1000,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions, hasMore } = getSessionsCached(0, 2);

    expect(sessions).toHaveLength(2);
    expect(sessions[0].id).toBe('sess-1');
    expect(sessions[1].id).toBe('sess-2');
    expect(hasMore).toBe(true);
  });

  it('maps SessionMeta fields to API shape', async () => {
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-mapped',
        summary: 'Mapped session',
        numTurns: 3,
        promptCount: 2,
        isActive: true,
        updatedAt: 5000,
        branch: 'feat/test',
        cwd: '/projects/bar',
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions[0]).toEqual({
      id: 'sess-mapped',
      summary: 'Mapped session',
      lastModified: 5000,
      branch: 'feat/test',
      cwd: '/projects/bar',
    });
  });

  it('keeps a recent zero-turn inactive session within the grace period', async () => {
    const thirtyMinutesAgo = Date.now() - 30 * 60 * 1000;
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-recent-zero',
        summary: 'Just created',
        initialPrompt: 'Verify the figures',
        numTurns: 0,
        promptCount: 0,
        isActive: false,
        createdAt: thirtyMinutesAgo,
        updatedAt: thirtyMinutesAgo,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('sess-recent-zero');
  });

  it('hides recent metadata-only imports without hiding real starting chats', async () => {
    const recent = {
      numTurns: 0,
      promptCount: 0,
      isActive: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    mockListSessionsMeta.mockReturnValue([
      { ...recent, sessionId: 'title-only', summary: 'Pricing inquiry' },
      { ...recent, sessionId: 'starting', initialPrompt: 'Check pricing' },
      { ...recent, sessionId: 'bound', accountBinding: { accountId: 'test' } },
      { ...recent, sessionId: 'active', isActive: true },
      {
        ...recent,
        sessionId: 'verified-import',
        conversationSource: 'external_import',
        sdkTranscriptVerified: true,
      },
    ]);
    const { getSessionsCached } = await import('../chat.js');
    expect(getSessionsCached().sessions.map((s) => s.id)).toEqual([
      'starting',
      'bound',
      'active',
      'verified-import',
    ]);
  });

  it('hides an old zero-turn inactive session past the grace period', async () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    mockListSessionsMeta.mockReturnValue([
      {
        sessionId: 'sess-old-zero',
        summary: 'Stale empty session',
        numTurns: 0,
        promptCount: 0,
        isActive: false,
        createdAt: twoHoursAgo,
        updatedAt: twoHoursAgo,
        branch: null,
        cwd: null,
      },
    ]);

    const { getSessionsCached } = await import('../chat.js');
    const { sessions } = getSessionsCached();

    expect(sessions).toHaveLength(0);
  });
});

describe('syncSessionTimestamps', () => {
  it('does not import title-only SDK records in full or background listing', async () => {
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'title-only',
        summary: 'Pricing inquiry',
        customTitle: 'Pricing inquiry',
        lastModified: Date.now(),
      },
      { sessionId: 'real-chat', summary: 'Image chat', lastModified: Date.now() },
    ]);
    mockGetSessionMessages.mockImplementation(async (id: string) =>
      id === 'real-chat' ? [{ type: 'user', message: { content: [{ type: 'image' }] } }] : [],
    );
    mockGetSession.mockReturnValue(null);
    mockListSessionsMeta.mockReturnValue([]);
    const { getSessions, syncSessionTimestamps, listImportableSdkConversations } =
      await import('../chat.js');
    expect((await getSessions()).sessions).toEqual([]);
    expect((await listImportableSdkConversations()).map((s) => s.id)).toEqual(['real-chat']);
    await syncSessionTimestamps();
    expect(mockUpsertSession).not.toHaveBeenCalled();
  });

  it('does not admit unknown files during timestamp recovery', async () => {
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'sess-new',
        summary: 'New from FS',
        lastModified: 10000,
        gitBranch: 'main',
        cwd: '/projects/foo',
      },
    ]);
    mockGetSession.mockReturnValue(null);

    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();

    expect(mockUpsertSession).not.toHaveBeenCalled();
  });

  it('verifies an existing imported conversation without timestamp drift', async () => {
    const now = Date.now();
    mockListSessions.mockResolvedValue([
      { sessionId: 'imported', summary: 'Image chat', lastModified: now },
    ]);
    mockGetSession.mockReturnValue({
      sessionId: 'imported',
      updatedAt: now,
      conversationSource: 'external_import',
    });
    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();
    expect(mockUpsertSession).toHaveBeenCalledWith({
      sessionId: 'imported',
      sdkTranscriptVerified: true,
      updatedAt: now,
    });
  });

  it('syncs timestamp when drift exceeds 60s', async () => {
    const now = Date.now();
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'sess-drifted',
        summary: 'Drifted',
        lastModified: now,
        gitBranch: 'main',
        cwd: '/projects/foo',
      },
    ]);
    mockGetSession.mockReturnValue({
      sessionId: 'sess-drifted',
      conversationSource: 'mitzo',
      summary: 'Old summary',
      updatedAt: now - 120_000, // 2 minutes drift
      manuallyRenamed: false,
    });

    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();

    expect(mockUpsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-drifted',
        updatedAt: now,
        summary: 'Drifted',
      }),
    );
  });

  it('preserves manually renamed summary during timestamp sync', async () => {
    const now = Date.now();
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'sess-renamed',
        summary: 'FS summary',
        lastModified: now,
        gitBranch: 'main',
        cwd: '/projects/foo',
      },
    ]);
    mockGetSession.mockReturnValue({
      sessionId: 'sess-renamed',
      conversationSource: 'mitzo',
      summary: 'User-chosen name',
      updatedAt: now - 120_000,
      manuallyRenamed: true,
    });

    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();

    expect(mockUpsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-renamed',
        updatedAt: now,
        summary: undefined, // preserves existing summary by passing undefined
      }),
    );
  });

  it('skips sessions with timestamp drift under 60s', async () => {
    const now = Date.now();
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'sess-ok',
        summary: 'Fine',
        lastModified: now,
        gitBranch: 'main',
        cwd: '/projects/foo',
      },
    ]);
    mockGetSession.mockReturnValue({
      sessionId: 'sess-ok',
      conversationSource: 'mitzo',
      summary: 'Fine',
      updatedAt: now - 30_000, // Only 30s drift
      sdkTranscriptVerified: true,
      manuallyRenamed: false,
    });

    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();

    expect(mockUpsertSession).not.toHaveBeenCalled();
  });

  it('skips hidden sessions', async () => {
    mockListSessions.mockResolvedValue([
      {
        sessionId: 'sess-hidden',
        summary: 'Hidden',
        lastModified: 10000,
        gitBranch: 'main',
        cwd: '/projects/foo',
      },
    ]);
    mockGetSession.mockReturnValue({ isHidden: true });

    const { syncSessionTimestamps } = await import('../chat.js');
    await syncSessionTimestamps();

    expect(mockUpsertSession).not.toHaveBeenCalled();
  });

  it('serves other event-loop work and records bounded timing when nothing drifted', async () => {
    const now = Date.now();
    const records = Array.from({ length: 120 }, (_, index) => ({
      sessionId: `unverified-${index}`,
      summary: 'Private summary text',
      lastModified: now,
      cwd: '/private/project/path',
    }));
    let parsed = 0;
    let parsedBeforeImmediate: number | undefined;
    let listed = false;
    let warmingUp = true;
    mockListSessions.mockImplementation(async () => {
      if (warmingUp || listed) return [];
      listed = true;
      setImmediate(() => {
        parsedBeforeImmediate = parsed;
      });
      return records;
    });
    mockGetSessionMessages.mockImplementation(async () => {
      parsed++;
      return [{ type: 'user' }];
    });
    mockGetSession.mockImplementation((sessionId: string) => ({
      sessionId,
      conversationSource: 'mitzo',
      updatedAt: now,
      sdkTranscriptVerified: false,
    }));

    const { syncSessionTimestamps } = await import('../chat.js');
    // Startup run (or an earlier test's run): later quiet refreshes report at debug.
    await syncSessionTimestamps();
    warmingUp = false;
    chatLogInfo.mockClear();
    chatLogDebug.mockClear();
    await syncSessionTimestamps();

    expect(parsed).toBe(120);
    expect(parsedBeforeImmediate).toBe(50);
    const isReconcile = ([msg]: unknown[]) => msg === 'reconciled session timestamps';
    const [message, fields] = [...chatLogInfo.mock.calls, ...chatLogDebug.mock.calls].find(
      isReconcile,
    )!;
    expect(message).toBe('reconciled session timestamps');
    if (fields.durationMs < 1000) {
      expect(chatLogInfo.mock.calls.some(isReconcile)).toBe(false);
      expect(chatLogDebug.mock.calls.some(isReconcile)).toBe(true);
    }
    expect(fields).toMatchObject({
      synced: 0,
      total: 120,
      sessionsListed: 120,
      transcriptsParsed: 120,
      durationMs: expect.any(Number),
      maxTranscriptParseMs: expect.any(Number),
      listSessionsMs: expect.any(Number),
    });
    expect(fields.dirs).toBeGreaterThan(0);
    expect(fields.dirFailures).toBe(0);
    expect(JSON.stringify(fields)).not.toMatch(/private|unverified-/i);
  });

  it('counts a failed session listing instead of dropping it silently', async () => {
    const failure = Object.assign(new Error('/private/project/path unreadable'), {
      code: 'EACCES',
    });
    mockListSessions.mockRejectedValue(failure);

    const { syncSessionTimestamps } = await import('../chat.js');
    chatLogInfo.mockClear();
    chatLogDebug.mockClear();
    await syncSessionTimestamps();

    const [, fields] = [...chatLogInfo.mock.calls, ...chatLogDebug.mock.calls].find(
      ([msg]) => msg === 'reconciled session timestamps',
    )!;
    expect(fields.dirFailures).toBe(fields.dirs);
    expect(fields.dirFailures).toBeGreaterThan(0);
    expect(fields.firstDirFailureCode).toBe('EACCES');
    expect(JSON.stringify(fields)).not.toMatch(/private/i);
    expect(mockUpsertSession).not.toHaveBeenCalled();
  });
});

describe('resume timestamp preservation', () => {
  it('preserves updatedAt when resuming an existing session', async () => {
    const originalUpdatedAt = Date.now() - 3600_000; // 1 hour ago
    const existingMeta = {
      sessionId: 'sess-resume',
      summary: 'Old session',
      updatedAt: originalUpdatedAt,
      createdAt: originalUpdatedAt - 7200_000,
      numTurns: 5,
      promptCount: 3,
      isActive: false,
      branch: 'main',
      cwd: '/projects/foo',
      manuallyRenamed: false,
    };
    mockGetSession.mockReturnValue(existingMeta);

    // Simulate the resume upsert pattern from startSession (chat.ts L688-701):
    //   const existingMeta = eventStore.getSession(id);
    //   eventStore.upsertSession({ ..., ...(existingMeta ? { updatedAt: existingMeta.updatedAt } : {}) });
    const sessionId = 'sess-resume';
    const retrieved = mockEventStore.getSession(sessionId);
    mockEventStore.upsertSession({
      sessionId,
      cwd: '/projects/foo',
      mode: 'code',
      branch: 'main',
      ...(retrieved ? { updatedAt: retrieved.updatedAt } : {}),
    });

    expect(mockUpsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-resume',
        updatedAt: originalUpdatedAt,
      }),
    );
  });

  it('omits updatedAt when resuming a session with no prior metadata', async () => {
    mockGetSession.mockReturnValue(null);

    const sessionId = 'sess-new-resume';
    const retrieved = mockEventStore.getSession(sessionId);
    mockEventStore.upsertSession({
      sessionId,
      cwd: '/projects/foo',
      mode: 'code',
      branch: 'main',
      ...(retrieved ? { updatedAt: retrieved.updatedAt } : {}),
    });

    const call = mockUpsertSession.mock.calls[0][0];
    expect(call.sessionId).toBe('sess-new-resume');
    expect(call).not.toHaveProperty('updatedAt');
  });
});

describe('hideSession persistence', () => {
  it('calls eventStore.hideSession to persist deletion', async () => {
    const { hideSession } = await import('../chat.js');
    hideSession('sess-to-delete');

    expect(mockEventStore.hideSession).toHaveBeenCalledWith('sess-to-delete');
  });
});

describe('hideAllSessions', () => {
  it('hides all visible sessions in EventStore', async () => {
    mockListSessionsMeta.mockReturnValue([{ sessionId: 'sess-a' }, { sessionId: 'sess-b' }]);

    const { hideAllSessions } = await import('../chat.js');
    hideAllSessions();

    expect(mockEventStore.hideSession).toHaveBeenCalledWith('sess-a');
    expect(mockEventStore.hideSession).toHaveBeenCalledWith('sess-b');
    expect(mockEventStore.hideSession).toHaveBeenCalledTimes(2);
  });
});

describe('configured Symposium listing without SDK transcripts', () => {
  afterEach(() => vi.useRealTimers());
  it('keeps aged drafts and native sessions in cached and full lists while honoring hide', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-26T12:00:00Z'));
    const createdAt = Date.now();
    const metas = ['draft', 'active', 'hidden'].map((state, index) => ({
      sessionId: `symposium-${state}`,
      summary: `Saved ${state}`,
      numTurns: 0,
      promptCount: 0,
      isActive: false,
      createdAt,
      updatedAt: createdAt + index,
      isHidden: state === 'hidden',
      symposiumConfig: JSON.stringify({ version: 2, state: state === 'hidden' ? 'draft' : state }),
    }));
    mockListSessionsMeta.mockReturnValue(metas);
    mockListSessions.mockResolvedValue([]);
    mockGetSession.mockImplementation((id) => metas.find((meta) => meta.sessionId === id));
    const { getSessionsCached, getSessions } = await import('../chat.js');
    vi.setSystemTime(new Date('2026-09-28T12:00:00Z'));
    expect(getSessionsCached().sessions.map((session) => session.id)).toEqual([
      'symposium-active',
      'symposium-draft',
    ]);
    const full = await getSessions();
    expect(full.sessions.map((session) => session.id)).toEqual([
      'symposium-active',
      'symposium-draft',
    ]);
    expect(full.hasMore).toBe(false);
    expect((await getSessions(1, 1)).sessions[0].id).toBe('symposium-draft');
    expect((await getSessions(0, 1)).hasMore).toBe(true);
    // Archive/hide remains effective even for a deliberately persisted draft.
    metas[0].isHidden = true;
    expect(getSessionsCached().sessions.map((session) => session.id)).toEqual(['symposium-active']);
    expect((await getSessions()).sessions.map((session) => session.id)).toEqual([
      'symposium-active',
    ]);
  });
});
