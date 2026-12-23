import { resetOfflineUserEnvironment } from './fixtures/offline-user-home.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { Server } from 'node:http';
import { listenOnLoopback, closeTestServer } from './loopback-test-server.js';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir, homedir } from 'os';
import { AccountAliases } from '../account-aliases.js';
import { EventStore as AuthEventStore } from '../event-store.js';
import { codexPrivateDirectory, protectCodexProfileRoots } from '../codex-private-path.js';
import { registerWorkspaceRuntimeAuthorityPaths } from '../workspace-runtime-private-paths.js';
import { InboxScanner } from '../inbox-scanner.js';

// Individual cases restore environment stubs; keep subsequent reads synthetic too.
beforeEach(resetOfflineUserEnvironment);

const mockRemoteArtifactRead = vi.hoisted(() => vi.fn());
const mockRemoteArtifactFactory = vi.hoisted(() => vi.fn());
vi.mock('../session-artifact-reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-artifact-reader.js')>();
  return {
    ...actual,
    createSessionArtifactReader: (
      deps: import('../session-artifact-reader.js').SessionArtifactReaderDependencies,
    ) => {
      mockRemoteArtifactFactory(deps);
      return mockRemoteArtifactRead;
    },
  };
});

const TEST_REPO = join(tmpdir(), `mitzo-test-repo-${process.pid}`);
const SESSION_ARTIFACT_ROOT = join(`${TEST_REPO}-sessions`, 'artifact-session');

vi.mock('../chat.js', async () => {
  const { createRoutesRuntimeLedgerFixture } = await import('./fixtures/routes-runtime-ledger.js');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: pjoin } = require('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: ptmpdir } = require('os');
  const repo = pjoin(ptmpdir(), `mitzo-test-repo-${process.pid}`);
  return {
    broadcastDurableSymposiumEvent: vi.fn(),
    getSessions: vi.fn().mockResolvedValue({
      sessions: [{ id: 's1', summary: 'Test', lastModified: 1 }],
      hasMore: false,
    }),
    getSessionsCached: vi.fn().mockReturnValue({
      sessions: [{ id: 's1', summary: 'Test', lastModified: 1 }],
      hasMore: false,
    }),
    reconcileSessionsBackground: vi.fn(),
    getMessages: vi.fn().mockResolvedValue([{ messageId: 'm1', role: 'assistant', blocks: [] }]),
    getReconnectTranscript: vi.fn().mockReturnValue({ messages: [], current: null }),
    getSessionTranscript: vi.fn().mockResolvedValue({
      messages: [],
      current: null,
      currents: [{ messageId: 'seat-active', blocks: [], symposiumProvenance: { seatId: 'a' } }],
      cursor: 7,
    }),
    renameSessionById: vi.fn().mockResolvedValue(undefined),
    hideSession: vi.fn(),
    hideAllSessions: vi.fn(),
    startChat: vi.fn(),
    BASE_REPO: repo,
    getRepoConfig: vi.fn(() => ({
      quickActions: [],
      allowedPaths: ['/sandbox/host-repository'],
      roots: [
        { label: 'Main', path: repo },
        { label: 'Tools', path: '/some/tools' },
      ],
      resolvedVenvPaths: [],
      toolTierOverrides: {},
      inboxPath: 'mgmt_lib/inbox',
      resolvedInboxPath: pjoin(repo, 'mgmt_lib/inbox'),
      repos: {},
      contextBlocks: {},
    })),
    getMcpServerNames: vi.fn().mockReturnValue(['test-mcp']),
    AVAILABLE_MODELS: [{ id: 'test-model', label: 'Test', desc: 'Test model' }],
    registry: {
      get: vi.fn(),
      getActiveSessions: vi.fn().mockReturnValue([
        {
          clientId: 'client-1',
          sessionId: 's1',
          mode: 'agent',
          cwd: '/tmp/repo',
          attached: true,
          cumulativeSessionTokens: 1000,
          cumulativeCostUsd: 0.05,
          hasSnapshot: false,
          taskContext: null,
          observerCount: 0,
        },
      ]),
      findBySessionId: vi.fn().mockImplementation((id: string) => {
        if (id === 's1') return { clientId: 'conn-abc:s1', session: {} };
        return null;
      }),
      suspend: vi.fn(),
    },
    setTaskStore: vi.fn(),
    eventStore: {
      ...createRoutesRuntimeLedgerFixture(),
      removals: { read: vi.fn(), assertArchivable: vi.fn() },
      setSessionState: vi.fn(),
      append: vi.fn(),
      getLatestEvent: vi.fn().mockReturnValue(null),
      getSessionEventCursor: vi.fn().mockReturnValue(0),
      getEventsAfter: vi.fn().mockReturnValue([]),
      getSessionEvents: vi.fn().mockReturnValue([]),
      getEventsOfType: vi.fn().mockReturnValue([]),
      getLatestWorktreePath: vi.fn().mockReturnValue(null),
      searchSessionsAsync: vi.fn().mockResolvedValue([
        {
          sessionId: 's1',
          summary: 'Test',
          snippet: '...matched text...',
          matchedAt: 1000,
          updatedAt: 2000,
        },
      ]),
      getSession: vi.fn().mockImplementation((id: string) => {
        if (id === 'artifact-session') {
          return {
            sessionId: id,
            cwd: pjoin(`${repo}-sessions`, 'artifact-session'),
          };
        }
        if (id === 'remote-api-session' || id === 'remote-subscription-session') {
          return {
            sessionId: id,
            cwd: '/sandbox/workspaces/mgmt',
            accountBinding: { provider: id === 'remote-api-session' ? 'openai' : 'openai-codex' },
          };
        }
        if (/^(unresolved|relative|host)-(api|subscription)-session$/.test(id)) {
          return {
            sessionId: id,
            cwd: id.startsWith('host-')
              ? repo
              : id.startsWith('relative-')
                ? 'relative/workspace'
                : null,
            accountBinding: { provider: id.includes('-api-') ? 'openai' : 'openai-codex' },
          };
        }
        if (
          id === 'sandbox-prefix-host-api-session' ||
          id === 'sandbox-prefix-host-subscription-session'
        ) {
          return {
            sessionId: id,
            cwd: '/sandbox/host-repository',
            accountBinding: { provider: id.includes('-api-') ? 'openai' : 'openai-codex' },
          };
        }
        if (id === 'unbound-sandbox-session') {
          return { sessionId: id, cwd: '/sandbox/unknown-workspace' };
        }
        if (id === 'untrusted-artifact-session') {
          return { sessionId: id, cwd: '/etc' };
        }
        if (id === 's1') {
          return {
            sessionId: 's1',
            summary: 'Test',
            branch: 'main',
            cwd: '/tmp/repo',
            mode: 'agent',
            wtId: null,
            isActive: true,
            isHidden: false,
            promptCount: 0,
            manuallyRenamed: false,
            initialPrompt: null,
            inputTokens: 5000,
            outputTokens: 3000,
            cacheReadTokens: 1000,
            cacheCreationTokens: 500,
            totalCostUsd: 0.05,
            numTurns: 3,
            durationMs: 10000,
            durationApiMs: 8000,
            goalId: null,
            createdAt: 1000,
            updatedAt: 2000,
          };
        }
        return null;
      }),
    },
  };
});

vi.mock('../codex-chat-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codex-chat-session.js')>();
  return { ...actual, readCodexQueue: vi.fn(actual.readCodexQueue) };
});

vi.mock('../permissions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions.js')>()),
  resolvePending: vi.fn().mockReturnValue(true),
}));

vi.mock('../worktree.js', () => ({
  listWorktrees: vi.fn().mockReturnValue([]),
  cleanupStaleWorktrees: vi.fn(),
}));

vi.mock('../git-version.js', () => ({
  getLocalCommit: vi.fn().mockReturnValue('abc1234'),
  isUpdateAvailable: vi.fn().mockReturnValue(false),
  clientBuildStatus: vi.fn(async (client: string, server: string | null) =>
    client === '6c34e38e' && server === 'abc1234' ? 'behind' : 'unknown',
  ),
}));

import { hideSession, hideAllSessions, renameSessionById, eventStore } from '../chat.js';
import { readCodexQueue } from '../codex-chat-session.js';
import { resolvePending } from '../permissions.js';

const overviewBroadcast = vi.fn();
let app: Server;
let authCookie: string;
let authSessionId: string;
let authRevocations: AuthEventStore;
let setOpenShellLifecycleService: typeof import('../app.js').setOpenShellLifecycleService;

async function getAuthCookie(agent: request.Agent): Promise<string> {
  const res = await agent.post('/api/auth/login').send({ passphrase: process.env.AUTH_PASSPHRASE });
  const setCookie = res.headers['set-cookie'];
  if (!setCookie) throw new Error('No cookie returned from login');
  const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
  return cookies[0].split(';')[0];
}

const INBOX_DIR = join(TEST_REPO, 'mgmt_lib', 'inbox');
const BRIEFINGS_DIR = join(TEST_REPO, 'command_center', 'briefings');
const SAMPLE_INBOX_ITEM = `---
agent: troubadour
timestamp: 2026-04-03T15:41:49
status: pending
tags: [cross-spoke, okrs]
---

# Connection: okrs/ → team_home/

Some body text here.
`;

beforeAll(async () => {
  mockRemoteArtifactRead.mockRejectedValue(new Error('Workspace receipt unavailable'));
  mkdirSync(TEST_REPO, { recursive: true });
  writeFileSync(join(TEST_REPO, 'test.txt'), 'hello world');
  writeFileSync(join(TEST_REPO, 'oversized.txt'), Buffer.alloc(5 * 1024 * 1024 + 1, 'x'));
  mkdirSync(join(TEST_REPO, 'subdir'), { recursive: true });
  writeFileSync(join(TEST_REPO, 'subdir', 'nested.txt'), 'nested content');
  mkdirSync(SESSION_ARTIFACT_ROOT, { recursive: true });
  writeFileSync(join(SESSION_ARTIFACT_ROOT, 'session-report.md'), '# Session report');
  symlinkSync('/etc', join(SESSION_ARTIFACT_ROOT, 'outside'));
  mkdirSync(join(INBOX_DIR, 'archive'), { recursive: true });
  mkdirSync(BRIEFINGS_DIR, { recursive: true });
  writeFileSync(join(INBOX_DIR, '20260403_154149_01_troubadour.md'), SAMPLE_INBOX_ITEM);
  writeFileSync(join(BRIEFINGS_DIR, 'morning_2026-09-10_0830.md'), '# Morning briefing');

  process.env.NTFY_AUTH_TOKEN = 'test-ntfy-token';

  const mod = await import('../app.js');
  authRevocations = new AuthEventStore(':memory:');
  (await import('../auth.js')).setAuthRevocationStore(authRevocations);
  app = await listenOnLoopback(mod.app);
  setOpenShellLifecycleService = mod.setOpenShellLifecycleService;
  mod.setOverviewEmitter({
    scheduleBroadcast: overviewBroadcast,
  } as unknown as import('../session-overview.js').SessionOverviewEmitter);

  const agent = request(app);
  authCookie = await getAuthCookie(agent);
});

afterAll(async () => {
  if (app) await closeTestServer(app);
  const { releaseTransportConnection } = await import('../transport-auth-ownership.js');
  releaseTransportConnection('conn-abc', authSessionId);
  releaseTransportConnection('conn-other', authSessionId);
  authRevocations?.close();
});

beforeEach(async () => {
  overviewBroadcast.mockClear();
  vi.mocked(hideSession).mockClear();
  vi.mocked(hideAllSessions).mockClear();

  const [{ authenticateToken, COOKIE_NAME }, { claimTransportConnection }] = await Promise.all([
    import('../auth.js'),
    import('../transport-auth-ownership.js'),
  ]);
  const token = authCookie.match(new RegExp(`${COOKIE_NAME}=([^;]+)`))?.[1];
  const authSession = token ? await authenticateToken(token) : null;
  if (!authSession) throw new Error('test login did not produce a valid auth session');
  authSessionId = authSession.id;
  claimTransportConnection('conn-abc', authSessionId);
  claimTransportConnection('conn-other', authSessionId);
});

// --- Auth Routes ---

it('stores Symposium host grants in the repository event database', () => {
  const db = new Database(join(TEST_REPO, '.mitzo', 'events.db'), { readonly: true });
  try {
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'symposium_host_grants'",
        )
        .get(),
    ).toEqual({ name: 'symposium_host_grants' });
  } finally {
    db.close();
  }
});

describe('auth routes', () => {
  it('POST /api/auth/login — correct passphrase returns 200 + cookie', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ passphrase: process.env.AUTH_PASSPHRASE });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.token).toBeDefined();
    expect(res.headers['set-cookie']).toBeDefined();
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(cookie).toContain('cc_auth=');
  });

  it('POST /api/auth/login — wrong passphrase returns 401', async () => {
    const res = await request(app).post('/api/auth/login').send({ passphrase: 'wrong' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid passphrase');
  });

  it('POST /api/auth/login — failed attempt does not clear an existing session cookie', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Cookie', authCookie)
      .send({ passphrase: 'wrong' });

    expect(res.status).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('POST /api/auth/logout — clears cookie', async () => {
    const res = await request(app).post('/api/auth/logout').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const { login } = await import('../auth.js');
    authCookie = `cc_auth=${await login(process.env.AUTH_PASSPHRASE!)}`;
  });

  it('POST /api/auth/logout — revokes the presented bearer token', async () => {
    const { login } = await import('../auth.js');
    const token = (await login(process.env.AUTH_PASSPHRASE!))!;

    expect(
      (await request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(200);
    expect(
      (await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(401);
  });

  it('POST /api/auth/logout — clears and revokes a valid cookie despite an invalid bearer', async () => {
    const token = authCookie.slice('cc_auth='.length);
    const response = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer expired')
      .set('Cookie', authCookie);

    expect(response.status).toBe(200);
    expect(response.headers['set-cookie']?.[0]).toContain('cc_auth=;');
    expect(
      (await request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(401);
    const { login } = await import('../auth.js');
    authCookie = `cc_auth=${await login(process.env.AUTH_PASSPHRASE!)}`;
  });

  it('GET /api/auth/check — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/auth/check');
    expect(res.status).toBe(401);
  });

  it('GET /api/auth/check — authenticated returns 200', async () => {
    const res = await request(app).get('/api/auth/check').set('Cookie', authCookie);
    const { authenticateToken } = await import('../auth.js');
    const session = await authenticateToken(authCookie.slice('cc_auth='.length));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, authSessionId: session!.id });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(res.body)).not.toContain(authCookie.slice('cc_auth='.length));
  });

  it('GET /api/auth/check — internal callers receive no interactive recovery identity', async () => {
    const { INTERNAL_TOKEN } = await import('../internal-token.js');
    const res = await request(app).get('/api/auth/check').set('x-internal-token', INTERNAL_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

// --- Bearer Token Auth ---

describe('bearer token auth', () => {
  let bearerToken: string;

  beforeAll(async () => {
    mockRemoteArtifactRead.mockRejectedValue(new Error('Workspace receipt unavailable'));
    // Get a JWT from login response
    const res = await request(app)
      .post('/api/auth/login')
      .send({ passphrase: process.env.AUTH_PASSPHRASE });
    bearerToken = res.body.token;
    const { verifyToken } = await import('../auth.js');
    expect(await verifyToken(bearerToken)).toBe(true);
  });

  it('GET /api/auth/check — accepts Authorization: Bearer header', async () => {
    const res = await request(app)
      .get('/api/auth/check')
      .set('Authorization', `Bearer ${bearerToken}`);
    expect(res.status).toBe(200);
    const { authenticateToken } = await import('../auth.js');
    const session = await authenticateToken(bearerToken);
    expect(res.body).toEqual({ ok: true, authSessionId: session!.id });
    expect(JSON.stringify(res.body)).not.toContain(bearerToken);
  });

  it('GET /api/sessions — works with Bearer token instead of cookie', async () => {
    const res = await request(app)
      .get('/api/sessions')
      .set('Authorization', `Bearer ${bearerToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.sessions)).toBe(true);
  });

  it('rejects invalid Bearer token', async () => {
    const res = await request(app)
      .get('/api/auth/check')
      .set('Authorization', 'Bearer invalid-token');
    expect(res.status).toBe(401);
  });

  it('rejects malformed Authorization header', async () => {
    const res = await request(app).get('/api/auth/check').set('Authorization', 'Basic abc123');
    expect(res.status).toBe(401);
  });
});

describe('OpenShell lifecycle destructive authorization', () => {
  afterEach(() => setOpenShellLifecycleService(null));

  function lifecycleService() {
    return {
      preview: vi.fn().mockResolvedValue({ action: 'stop' }),
      confirm: vi.fn().mockResolvedValue('stopped'),
      setRetentionConsent: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../openshell-lifecycle-service.js').OpenShellLifecycleService;
  }

  it('rejects internal-token-only destructive lifecycle requests but preserves preview access', async () => {
    const lifecycle = lifecycleService();
    setOpenShellLifecycleService(lifecycle);
    const { INTERNAL_TOKEN } = await import('../internal-token.js');

    expect(
      (
        await request(app)
          .get('/api/openshell/lifecycle/conversation/preview')
          .set('x-internal-token', INTERNAL_TOKEN)
      ).status,
    ).toBe(200);
    expect(lifecycle.preview).toHaveBeenCalledOnce();

    expect(
      (
        await request(app)
          .post('/api/openshell/lifecycle/confirm')
          .set('x-internal-token', INTERNAL_TOKEN)
          .send({ token: 'preview-token' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/openshell/lifecycle/conversation/retention-consent')
          .set('x-internal-token', INTERNAL_TOKEN)
          .send({ enabled: true })
      ).status,
    ).toBe(403);
    expect(lifecycle.confirm).not.toHaveBeenCalled();
    expect(lifecycle.setRetentionConsent).not.toHaveBeenCalled();
  });

  it('accepts an interactive operator session for all destructive lifecycle mutations', async () => {
    const lifecycle = lifecycleService();
    setOpenShellLifecycleService(lifecycle);

    const confirm = await request(app)
      .post('/api/openshell/lifecycle/confirm')
      .set('Cookie', authCookie)
      .send({ token: 'preview-token' });
    expect(confirm.status).toBe(200);
    expect(lifecycle.confirm).toHaveBeenCalledWith('preview-token', expect.any(AbortSignal));

    const consent = await request(app)
      .post('/api/openshell/lifecycle/conversation/retention-consent')
      .set('Cookie', authCookie)
      .send({ enabled: true });
    expect(consent.status).toBe(200);
    expect(lifecycle.setRetentionConsent).toHaveBeenCalledWith('conversation', true);
  });
});

// --- Security: CSP Headers ---

describe('security headers', () => {
  it('responses include CSP with img-src allowing data: URIs', async () => {
    const res = await request(app).get('/api/version');
    const csp = res.headers['content-security-policy'];
    expect(csp).toBeDefined();
    expect(csp).toContain("img-src 'self' data:");
  });

  it('responses include X-Content-Type-Options', async () => {
    const res = await request(app).get('/api/version');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

// --- Security: Login Rate Limiting ---

describe('login rate limiting', () => {
  it('returns 429 after exceeding login attempts', async () => {
    const agent = request(app);
    const attempts = [];
    for (let i = 0; i < 10; i++) {
      attempts.push(agent.post('/api/auth/login').send({ passphrase: 'wrong' }));
    }
    const results = await Promise.all(attempts);
    const got429 = results.some((r) => r.status === 429);
    expect(got429).toBe(true);

    const last429 = results.filter((r) => r.status === 429);
    expect(last429[0].body.error).toContain('Too many login attempts');
  });
});

// --- Permission Route ---

describe('permission route', () => {
  it('POST /api/permission/:permId/respond — valid token + decision', async () => {
    const res = await request(app)
      .post('/api/permission/p1/respond')
      .query({ token: 'test-ntfy-token', decision: 'once' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, decision: 'once' });
  });

  it('POST /api/permission/:permId/respond — invalid token returns 401', async () => {
    const res = await request(app)
      .post('/api/permission/p1/respond')
      .query({ token: 'bad-token', decision: 'once' });
    expect(res.status).toBe(401);
  });

  it('POST /api/permission/:permId/respond — bad decision returns 400', async () => {
    const res = await request(app)
      .post('/api/permission/p1/respond')
      .query({ token: 'test-ntfy-token', decision: 'invalid' });
    expect(res.status).toBe(400);
  });

  it('POST /api/permission/:permId/respond — unknown permId returns 404', async () => {
    vi.mocked(resolvePending).mockReturnValueOnce(false);
    const res = await request(app)
      .post('/api/permission/unknown/respond')
      .query({ token: 'test-ntfy-token', decision: 'once' });
    expect(res.status).toBe(404);
  });
});

// --- Session Routes ---

describe('session routes', () => {
  it('GET /api/sessions/active — returns active sessions from registry', async () => {
    const res = await request(app).get('/api/sessions/active').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      clientId: 'client-1',
      sessionId: 's1',
      mode: 'agent',
      attached: true,
    });
  });

  it('GET /api/sessions/active — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/sessions/active');
    expect(res.status).toBe(401);
  });

  it('GET /api/sessions — annotates sessions with active status and token data', async () => {
    const res = await request(app).get('/api/sessions').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    const s1 = res.body.sessions.find((s: { id: string }) => s.id === 's1');
    expect(s1).toBeDefined();
    expect(s1.isActive).toBe(true);
    expect(s1.isAttached).toBe(true);
    expect(s1.totalTokens).toBe(9500); // 5000 + 3000 + 1000 + 500
    expect(s1.numTurns).toBe(3);
  });

  it('GET /api/sessions — exposes the recorded context observation independently of cumulative tokens', async () => {
    const { eventStore } = await import('../chat.js');
    vi.mocked(eventStore.getLatestEvent).mockReturnValueOnce({
      sessionId: 's1',
      seq: 1,
      type: 'token_update',
      createdAt: 123,
      payload: {
        agentContext: 48000,
        tokenLimits: { model: 'example', source: 'runtime', contextWindow: 200000 },
      },
    });
    const res = await request(app).get('/api/sessions').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.sessions[0].contextUsage).toMatchObject({
      used: 48000,
      measuredAt: 123,
      limits: { contextWindow: 200000 },
    });
    expect(res.body.sessions[0].totalTokens).not.toBe(48000);
  });

  it('GET /api/sessions — authenticated returns paginated shape', async () => {
    const res = await request(app).get('/api/sessions').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.sessions)).toBe(true);
    expect(typeof res.body.hasMore).toBe('boolean');
  });

  it('GET /api/sessions — uses cached path by default', async () => {
    const { getSessionsCached } = await import('../chat.js');
    await request(app).get('/api/sessions?offset=5&limit=10').set('Cookie', authCookie);
    expect(getSessionsCached).toHaveBeenCalledWith(5, 10);
  });

  it.each(['', '?full=1'])(
    'GET /api/sessions%s retains canonical shared identity through annotation',
    async (query) => {
      const { getSessions, getSessionsCached } = await import('../chat.js');
      const sharedConversation = {
        collaborationId: 'discussion',
        sourceConversationId: 's1',
        membershipRevision: 4,
        participantSessionIds: ['s1', 'peer'],
        unavailableParticipantSessionIds: ['peer'],
      };
      const page = {
        sessions: [{ id: 's1', summary: 'Test', lastModified: 1, sharedConversation }],
        hasMore: false,
      };
      if (query) vi.mocked(getSessions).mockResolvedValueOnce(page);
      else vi.mocked(getSessionsCached).mockReturnValueOnce(page);
      const res = await request(app).get(`/api/sessions${query}`).set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body.sessions[0].sharedConversation).toEqual(sharedConversation);
      expect(res.body.sessions[0].id).toBe('s1');
    },
  );

  it('GET /api/sessions — clamps invalid offset and limit', async () => {
    const { getSessionsCached } = await import('../chat.js');
    await request(app).get('/api/sessions?offset=-1&limit=999').set('Cookie', authCookie);
    expect(getSessionsCached).toHaveBeenCalledWith(0, 100);
  });

  it('GET /api/sessions — uses defaults when no params', async () => {
    const { getSessionsCached } = await import('../chat.js');
    await request(app).get('/api/sessions').set('Cookie', authCookie);
    expect(getSessionsCached).toHaveBeenCalledWith(0, 20);
  });

  it('GET /api/sessions?full=1 — uses filesystem scan', async () => {
    const { getSessions } = await import('../chat.js');
    await request(app).get('/api/sessions?full=1').set('Cookie', authCookie);
    expect(getSessions).toHaveBeenCalledWith(0, 20);
  });

  it('GET /api/sessions — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/sessions');
    expect(res.status).toBe(401);
  });

  it('GET /api/sessions/:id/messages — returns messages', async () => {
    const res = await request(app).get('/api/sessions/s1/messages').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('GET /api/sessions/:id/symposium — requires operator auth and shows unconfigured session', async () => {
    const denied = await request(app).get('/api/sessions/s1/symposium');
    expect(denied.status).toBe(401);
    const response = await request(app).get('/api/sessions/s1/symposium').set('Cookie', authCookie);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ sessionId: 's1', config: null, seats: [] });
  });

  it('does not activate or mint grants from OpenShell environment configuration alone', async () => {
    const { eventStore } = await import('../chat.js');
    const { SymposiumHostGrants } = await import('../symposium-host-grants.js');
    const getSession = vi.mocked(eventStore.getSession);
    const originalGetSession = getSession.getMockImplementation();
    const activate = vi.spyOn(SymposiumHostGrants.prototype, 'activate');
    vi.stubEnv('MITZO_OPENSHELL_ENABLED', '1');
    vi.stubEnv('MITZO_OPENSHELL_IMAGE', 'test-image');
    vi.stubEnv('MITZO_OPENSHELL_POLICY', '/test/policy.yaml');
    vi.stubEnv('MITZO_OPENSHELL_SEED', '/test/seed');
    getSession.mockReturnValue({
      sessionId: 's1',
      sessionType: 'symposium',
      symposiumConfig: JSON.stringify({
        version: 2,
        revision: 1,
        state: 'draft',
        anchorSeatId: 'builder',
        activeSeatCap: 1,
        seats: [
          {
            id: 'builder',
            name: 'Builder',
            role: 'implementer',
            model: 'gpt-test',
            systemPrompt: 'Build the requested patch.',
            color: '#224466',
          },
        ],
        turnRules: { mode: 'directed', maxTurns: 4 },
        interceptMode: 'manual',
      }),
    } as ReturnType<typeof eventStore.getSession>);
    try {
      const response = await request(app)
        .post('/api/sessions/s1/symposium/activate')
        .set('Cookie', authCookie)
        .send({ expectedRevision: 1, sharedBoundaryAcknowledged: true });
      expect(response.status).toBe(503);
      expect(response.body.error).toBe('Symposium provider runtime is unavailable');
      expect(activate).not.toHaveBeenCalled();
    } finally {
      activate.mockRestore();
      getSession.mockImplementation(originalGetSession!);
      vi.unstubAllEnvs();
    }
  });

  it('GET /api/sessions/:id/messages — bounds restore by a valid cursor', async () => {
    const { getReconnectTranscript } = await import('../chat.js');
    const bounded = await request(app)
      .get('/api/sessions/s1/messages?throughSeq=42')
      .set('Cookie', authCookie);
    expect(bounded.status).toBe(200);
    expect(bounded.body).toEqual({ messages: [], current: null });
    expect(getReconnectTranscript).toHaveBeenCalledWith('s1', 42);

    const invalid = await request(app)
      .get('/api/sessions/s1/messages?throughSeq=9007199254740993')
      .set('Cookie', authCookie);
    expect(invalid.status).toBe(400);
  });

  it('GET /api/sessions/:id/messages?transcript=1 preserves active seat turns', async () => {
    const { getSessionTranscript } = await import('../chat.js');
    const response = await request(app)
      .get('/api/sessions/s1/messages?transcript=1')
      .set('Cookie', authCookie);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ cursor: 7, currents: [{ messageId: 'seat-active' }] });
    expect(getSessionTranscript).toHaveBeenCalledWith('s1');
  });

  it('DELETE /api/sessions/:id?archive=1 — archives session explicitly', async () => {
    const res = await request(app)
      .delete('/api/sessions/s1?archive=1')
      .set('Cookie', authCookie)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(hideSession).toHaveBeenCalledWith('s1');
    expect(overviewBroadcast).toHaveBeenCalledOnce();
  });

  it('keeps Symposium deletion under its own custody and offers archive instead', async () => {
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'symposium',
      sessionType: 'symposium',
      cwd: '/host/workspace',
    } as ReturnType<typeof eventStore.getSession>);
    const res = await request(app)
      .post('/api/sessions/symposium/prepare-deletion')
      .set('Cookie', authCookie)
      .send({});
    expect(res.status).toBe(409);
    expect(hideSession).not.toHaveBeenCalled();
    await request(app)
      .delete('/api/sessions/symposium?archive=1')
      .set('Cookie', authCookie)
      .send({})
      .expect(200);
  });

  it('DELETE /api/sessions — hides all sessions', async () => {
    const res = await request(app).delete('/api/sessions').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(hideAllSessions).toHaveBeenCalled();
    expect(overviewBroadcast).toHaveBeenCalledOnce();
  });

  it('PUT /api/sessions/:id/rename — renames session', async () => {
    const res = await request(app)
      .put('/api/sessions/s1/rename')
      .set('Cookie', authCookie)
      .send({ title: 'New Name' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(renameSessionById).toHaveBeenCalledWith('s1', 'New Name');
  });

  it('PUT /api/sessions/:id/rename — empty body returns 400', async () => {
    const res = await request(app)
      .put('/api/sessions/s1/rename')
      .set('Cookie', authCookie)
      .send({});
    expect(res.status).toBe(400);
  });

  it('PUT /api/sessions/:id/rename — not found returns 404', async () => {
    vi.mocked(renameSessionById).mockRejectedValueOnce(new Error('Session not found'));
    const res = await request(app)
      .put('/api/sessions/bad/rename')
      .set('Cookie', authCookie)
      .send({ title: 'Name' });
    expect(res.status).toBe(404);
  });

  it('PUT /api/sessions/:id/rename — unauthenticated returns 401', async () => {
    const res = await request(app).put('/api/sessions/s1/rename').send({ title: 'Name' });
    expect(res.status).toBe(401);
  });

  it('does not expose raw events for an unregistered conversation', async () => {
    const { eventStore } = await import('../chat.js');
    const reader = vi.mocked(eventStore.getEventsAfter);
    reader.mockClear();
    const res = await request(app)
      .get('/api/sessions/unregistered/events?after=0')
      .set('Cookie', authCookie);
    expect(res.status).toBe(404);
    expect(reader).not.toHaveBeenCalled();
  });

  it('GET session events redacts private reply provenance without dropping its sequence', async () => {
    const { eventStore } = await import('../chat.js');
    vi.mocked(eventStore.getEventsAfter).mockReturnValueOnce([
      {
        seq: 7,
        sessionId: 's1',
        type: 'ordinary_reply_source',
        createdAt: 1,
        payload: {
          version: 1,
          commandId: 'command',
          messageId: 'message',
          providerThreadId: 'private-thread',
          providerTurnId: 'private-turn',
          futurePrivateValue: 'private-future',
        },
      },
      {
        seq: 9,
        sessionId: 's1',
        type: 'message_end',
        createdAt: 2,
        payload: { messageId: 'message' },
      },
    ]);
    const res = await request(app).get('/api/sessions/s1/events?after=3').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        type: 'ordinary_reply_source',
        sessionId: 's1',
        seq: 7,
        messageId: 'message',
        replyToMessageId: 'command',
      },
      { type: 'message_end', sessionId: 's1', seq: 9, messageId: 'message' },
    ]);
    expect(eventStore.getEventsAfter).toHaveBeenLastCalledWith('s1', 3);
  });

  it('GET /api/sessions/:id/meta — returns session metadata', async () => {
    const res = await request(app).get('/api/sessions/s1/meta').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      sessionId: 's1',
      createdAt: 1000,
      branch: 'main',
      wtId: null,
      cwd: '/tmp/repo',
      mode: 'agent',
      isActive: true,
      isHidden: false,
      totalTokens: 9500,
      totalCostUsd: 0.05,
      numTurns: 3,
    });
  });

  it.each([
    'valid',
    'wrong-id',
    'wrong-conversation',
    'wrong-account',
    'wrong-revision',
    'wrong-model',
    'unclaimed',
    'private-path',
    'read-error',
    'no-workspace',
  ])(
    'GET /api/sessions/:id/meta — repository presentation uses only the exact claimed owner: %s',
    async (scenario) => {
      const runtime = await import('../repository-workspace-runtime.js');
      const accounts = await import('../account-profiles.js');
      const catalog = vi
        .spyOn(accounts, 'loadAccountProfiles')
        .mockReturnValue({ refresh: async () => {}, catalog: () => [] } as unknown as ReturnType<
          typeof accounts.loadAccountProfiles
        >);
      const { eventStore } = await import('../chat.js');
      const original = vi.mocked(eventStore.getSession).getMockImplementation()!;
      const binding = {
        accountId: 'work',
        provider: 'anthropic-vertex',
        profileRevision: 'revision',
        model: 'sonnet',
      };
      const workspaceId = '11111111-1111-4111-8111-111111111111';
      const record = {
        id: workspaceId,
        conversationId: 's1',
        state: 'claimed',
        repository: 'example/owned-repository',
        binding,
        directory: '/private/controller/task',
        connectionId: 'private-connection',
      };
      if (scenario === 'wrong-id') record.id = 'other-workspace';
      if (scenario === 'wrong-conversation') record.conversationId = 'other-chat';
      if (scenario === 'wrong-account') record.binding = { ...binding, accountId: 'other-account' };
      if (scenario === 'wrong-revision')
        record.binding = { ...binding, profileRevision: 'other-revision' };
      if (scenario === 'wrong-model') record.binding = { ...binding, model: 'other-model' };
      if (scenario === 'unclaimed') record.state = 'ready';
      if (scenario === 'private-path') record.repository = '/private/controller/task';
      const get = vi.fn(() => {
        if (scenario === 'read-error') throw Error('Private ledger diagnostic');
        return record;
      });
      const owner = vi
        .spyOn(runtime, 'getRepositoryWorkspaces')
        .mockReturnValue({ get } as unknown as ReturnType<typeof runtime.getRepositoryWorkspaces>);
      vi.mocked(eventStore.getSession).mockImplementation((id) =>
        id === 's1'
          ? ({
              ...original(id),
              sessionId: id,
              accountBinding: binding,
              ...(scenario === 'no-workspace' ? {} : { repositoryWorkspaceId: workspaceId }),
            } as ReturnType<typeof eventStore.getSession>)
          : original(id),
      );
      try {
        const response = await request(app).get('/api/sessions/s1/meta').set('Cookie', authCookie);
        expect(response.status).toBe(200);
        expect(response.body.sessionId).toBe('s1');
        if (scenario === 'valid') {
          expect(response.body.repositoryContext).toEqual({
            workspaceId,
            repository: 'example/owned-repository',
          });
          expect(owner).toHaveBeenCalledWith(true);
          expect(get).toHaveBeenCalledWith(workspaceId);
        } else expect(response.body).not.toHaveProperty('repositoryContext');
        if (scenario === 'no-workspace') expect(owner).not.toHaveBeenCalled();
        expect(JSON.stringify(response.body)).not.toMatch(
          /private-connection|private\/controller|Private ledger/,
        );
      } finally {
        catalog.mockRestore();
        owner.mockRestore();
        vi.mocked(eventStore.getSession).mockImplementation(original);
      }
    },
  );

  it('GET /api/sessions/:id/meta — role context read unavailable returns an explicit refusal', async () => {
    const { eventStore } = await import('../chat.js');
    vi.mocked(eventStore.getSessionEvents).mockImplementationOnce(() => {
      throw new Error('Private retained context read failed');
    });
    const res = await request(app)
      .get('/api/sessions/s1/meta')
      .set('Cookie', authCookie)
      .timeout({ response: 1000, deadline: 2000 });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Work conversation context unavailable' });
    expect(JSON.stringify(res.body)).not.toContain('Private');
  });

  it('GET /api/sessions/:id/meta — unknown session returns 404', async () => {
    const res = await request(app).get('/api/sessions/unknown/meta').set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('GET /api/sessions/:id/meta — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/sessions/s1/meta');
    expect(res.status).toBe(401);
  });
});

// --- Session Search Routes ---

describe('session search routes', () => {
  beforeEach(() =>
    vi.stubEnv('MITZO_CODEX_PRIVATE_DIR', join(tmpdir(), `mitzo-search-route-${process.pid}`)),
  );
  afterEach(() => vi.unstubAllEnvs());
  it('returns saved model and aliased account for inactive search hits outside the recent page', async () => {
    const original = vi.mocked(eventStore.getSession).getMockImplementation()!;
    const aliases = new AccountAliases(join(TEST_REPO, '.mitzo', 'account-aliases.json'));
    aliases.set('search-account', 'Home');
    vi.mocked(eventStore.getSession).mockImplementation((id) =>
      id === 'off-page-chat'
        ? ({
            ...original('s1'),
            sessionId: id,
            isActive: false,
            selectedModel: 'gpt-6.1-sol',
            accountBinding: {
              accountId: 'search-account',
              accountLabel: 'Personal',
              provider: 'openai-codex',
              model: 'gpt-6-sol',
              profileRevision: 'r1',
            },
          } as ReturnType<typeof eventStore.getSession>)
        : original(id),
    );
    vi.mocked(eventStore.searchSessionsAsync).mockResolvedValueOnce(
      ['off-page-chat', 'unrecorded-chat'].map((sessionId) => ({
        sessionId,
        summary: 'Older matching conversation',
        snippet: 'matched history',
        matchedAt: 1000,
        updatedAt: 2000,
      })),
    );
    try {
      const recent = await request(app).get('/api/sessions?limit=20').set('Cookie', authCookie);
      expect(recent.body.sessions.map((session: { id: string }) => session.id)).toEqual(['s1']);
      const response = await request(app)
        .get('/api/sessions/search?q=matched')
        .set('Cookie', authCookie);
      expect(response.status).toBe(200);
      expect(response.body.results[0]).toMatchObject({
        sessionId: 'off-page-chat',
        model: 'gpt-6.1-sol',
        accountLabel: 'Home',
      });
      expect(response.body.results[1]).not.toHaveProperty('model');
      expect(response.body.results[1]).not.toHaveProperty('accountLabel');
    } finally {
      vi.mocked(eventStore.getSession).mockImplementation(original);
      aliases.set('search-account', '');
    }
  });

  it('GET /api/sessions/search?q=text — returns matching results', async () => {
    const res = await request(app).get('/api/sessions/search?q=matched').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].sessionId).toBe('s1');
    expect(res.body.results[0].snippet).toBe('...matched text...');
    expect(vi.mocked(eventStore.searchSessionsAsync)).toHaveBeenCalledWith(
      'matched',
      20,
      expect.any(AbortSignal),
      codexPrivateDirectory(),
    );
  });

  it('GET /api/sessions/search — empty query returns empty results', async () => {
    const res = await request(app).get('/api/sessions/search?q=').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
  });

  it('GET /api/sessions/search — missing q param returns empty results', async () => {
    const res = await request(app).get('/api/sessions/search').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
  });

  it('GET /api/sessions/search — clamps limit to 50', async () => {
    await request(app).get('/api/sessions/search?q=test&limit=999').set('Cookie', authCookie);
    expect(vi.mocked(eventStore.searchSessionsAsync)).toHaveBeenCalledWith(
      'test',
      50,
      expect.any(AbortSignal),
      codexPrivateDirectory(),
    );
  });

  it('GET /api/sessions/search — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/sessions/search?q=test');
    expect(res.status).toBe(401);
  });
});

// --- Config Routes ---

describe('config routes', () => {
  it('GET /api/version — returns version info without auth', async () => {
    const res = await request(app).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('commit');
    expect(res.body).toHaveProperty('updateAvailable');
  });

  it('GET /api/version/client — signed in only; the build against the release commit', async () => {
    await request(app).get('/api/version/client?sha=6c34e38e').expect(401);
    const behind = await request(app)
      .get('/api/version/client?sha=6c34e38e')
      .set('Cookie', authCookie)
      .expect(200);
    // The exact shape MitzoApiClient.getClientBuildStatus validates.
    expect(behind.body).toEqual({ status: 'behind', server: 'abc1234' });
    // A missing or repeated (array) query is not a commit.
    for (const query of ['', '?sha=a&sha=b'])
      expect(
        (await request(app).get(`/api/version/client${query}`).set('Cookie', authCookie)).body,
      ).toEqual({ status: 'unknown', server: 'abc1234' });
  });

  it('GET /api/models — returns model list', async () => {
    const res = await request(app).get('/api/models').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body[0]).toHaveProperty('id');
  });

  it('GET /api/config — returns config with contextBlocks', async () => {
    const res = await request(app).get('/api/config').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('repoPath');
    expect(res.body).toHaveProperty('mcpServers');
    expect(res.body).toHaveProperty('quickActions');
    expect(res.body).toHaveProperty('contextBlocks');
    expect(typeof res.body.contextBlocks).toBe('object');
  });

  it('GET /api/config — includes fileViewerRoots from repoConfig.roots', async () => {
    const res = await request(app).get('/api/config').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('fileViewerRoots');
    expect(res.body.fileViewerRoots).toEqual([
      { label: 'Main', path: TEST_REPO },
      { label: 'Tools', path: '/some/tools' },
    ]);
  });

  it('GET /api/worktrees — returns worktree list', async () => {
    const res = await request(app).get('/api/worktrees').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
});

// --- File Routes ---

describe('file routes', () => {
  it('GET /api/files — lists directory entries', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ dir: TEST_REPO })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('dir');
    expect(res.body).toHaveProperty('entries');
    const names = res.body.entries.map((e: { name: string }) => e.name);
    expect(names).toContain('test.txt');
    expect(names).toContain('subdir');
  });

  it('GET /api/files — path traversal returns 403', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ dir: '/etc' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(403);
  });

  it('GET /api/files — nonexistent directory returns 404', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ dir: join(TEST_REPO, 'nope') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('GET /api/files/read — expands a home path before enforcing workspace access', async () => {
    const path = `~/${relative(homedir(), join(TEST_REPO, 'test.txt'))}`;
    const res = await request(app).get('/api/files/read').query({ path }).set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('hello world');
    const denied = await request(app)
      .get('/api/files/read')
      .query({ path: '~/private.md' })
      .set('Cookie', authCookie);
    expect(denied.status).toBe(403);
  });

  it('GET /api/files/read — reads file content', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: join(TEST_REPO, 'test.txt') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('hello world');
    expect(res.body.ext).toBe('.txt');
  });

  it('GET /api/files/read — rejects content beyond the bounded preview read', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: join(TEST_REPO, 'oversized.txt') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(413);
    expect(res.body.error).toContain('5 MB maximum');
  });

  it('GET /api/files/read — disallowed path returns 403', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: '/etc/passwd' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(403);
  });

  it('GET /api/files/read — missing file returns 404', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: join(TEST_REPO, 'gone.txt') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('GET /api/files/read — reads a relative artifact from the originating session workspace', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: 'session-report.md', sessionId: 'artifact-session' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(200);
    expect(res.body.path).toBe(join(SESSION_ARTIFACT_ROOT, 'session-report.md'));
    expect(res.body.content).toBe('# Session report');
  });

  it('GET /api/files — browses the originating session workspace by default', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ sessionId: 'artifact-session' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(200);
    expect(res.body.dir).toBe(SESSION_ARTIFACT_ROOT);
    expect(res.body.root).toBe(SESSION_ARTIFACT_ROOT);
    expect(res.body.entries).toContainEqual({ name: 'session-report.md', isDir: false });
  });

  it('GET /api/files/read — does not trust an unconfigured cwd from session metadata', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: '/etc/passwd', sessionId: 'untrusted-artifact-session' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(403);
  });

  it('GET /api/files/read — rejects symlinks that escape the session workspace', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .query({ path: 'outside/hosts', sessionId: 'artifact-session' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(403);
  });

  it('PUT /api/files/write — writes file', async () => {
    const filePath = join(TEST_REPO, 'test.txt');
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({
        path: filePath,
        content: 'updated content',
        expectedContent: readFileSync(filePath, 'utf8'),
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, path: filePath });
  });

  it('PUT /api/files/write — missing body fields returns 400', async () => {
    const res = await request(app).put('/api/files/write').set('Cookie', authCookie).send({});
    expect(res.status).toBe(400);
  });

  it('GET /api/files/list — returns entries and currentDir', async () => {
    const res = await request(app)
      .get('/api/files/list')
      .query({ dir: TEST_REPO })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('currentDir', TEST_REPO);
    expect(res.body).toHaveProperty('entries');
    const names = res.body.entries.map((e: { name: string }) => e.name);
    expect(names).toContain('test.txt');
  });

  it('GET /api/files/list — path traversal returns 403', async () => {
    const res = await request(app)
      .get('/api/files/list')
      .query({ dir: '/etc' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(403);
  });

  it('GET /api/files/roots — returns configured roots', async () => {
    const res = await request(app).get('/api/files/roots').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { label: 'Main', path: TEST_REPO },
      { label: 'Tools', path: '/some/tools' },
    ]);
  });

  it('PUT /api/files/write — disallowed path returns 403', async () => {
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({ path: '/tmp/outside/file.txt', content: 'nope', expectedContent: '' });
    expect(res.status).toBe(403);
  });

  it('GET /api/files/download — downloads file with Content-Disposition', async () => {
    const dlFile = join(TEST_REPO, 'download-test.txt');
    writeFileSync(dlFile, 'download me');
    const res = await request(app)
      .get('/api/files/download')
      .query({ path: dlFile })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('download-test.txt');
    expect(res.text).toBe('download me');
  });

  it('GET /api/files/download — disallowed path returns 403', async () => {
    const res = await request(app)
      .get('/api/files/download')
      .query({ path: '/etc/passwd' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(403);
  });

  it('GET /api/files/download — missing file returns 404', async () => {
    const res = await request(app)
      .get('/api/files/download')
      .query({ path: join(TEST_REPO, 'gone.txt') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('GET /api/files/download — directory returns 400', async () => {
    const res = await request(app)
      .get('/api/files/download')
      .query({ path: join(TEST_REPO, 'subdir') })
      .set('Cookie', authCookie);
    expect(res.status).toBe(400);
  });
});

// --- Inbox Routes ---

describe('briefing routes', () => {
  it('GET /api/briefings/latest returns today’s saved morning briefing', async () => {
    const res = await request(app)
      .get('/api/briefings/latest')
      .query({ date: '2026-09-10' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      filename: 'morning_2026-09-10_0830.md',
      date: '2026-09-10',
      path: join(BRIEFINGS_DIR, 'morning_2026-09-10_0830.md'),
    });
  });

  it('GET /api/briefings/latest rejects an invalid date', async () => {
    const res = await request(app)
      .get('/api/briefings/latest')
      .query({ date: 'today' })
      .set('Cookie', authCookie);

    expect(res.status).toBe(400);
  });
});

describe('inbox routes', () => {
  it.each(['delete', 'approve'] as const)(
    'retains internal-token inbox %s access after reconciliation',
    async (operation) => {
      const { INTERNAL_TOKEN } = await import('../internal-token.js');
      const filename = `internal-${operation}.md`;
      writeFileSync(join(INBOX_DIR, filename), SAMPLE_INBOX_ITEM);
      const action =
        operation === 'delete'
          ? request(app).delete('/api/inbox/' + filename)
          : request(app).post('/api/inbox/' + filename + '/approve');
      expect((await action.set('x-internal-token', INTERNAL_TOKEN)).status).toBe(200);
    },
  );
  it.each(['delete', 'approve'] as const)(
    'revalidates inbox %s after logout during reconciliation',
    async (operation) => {
      const { notificationCenter } = await import('../app.js');
      const { login } = await import('../auth.js');
      const token = (await login(process.env.AUTH_PASSPHRASE!))!;
      const filename = `authority-${operation}-logout.md`;
      const source = join(INBOX_DIR, filename);
      const destination = join(INBOX_DIR, 'archive', filename);
      writeFileSync(source, SAMPLE_INBOX_ITEM);
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const scan = vi
        .spyOn(notificationCenter, 'reconcileAsync')
        .mockImplementationOnce(async () => {
          entered();
          await waiting;
        });
      const action =
        operation === 'delete'
          ? request(app).delete('/api/inbox/' + filename)
          : request(app).post('/api/inbox/' + filename + '/approve');
      const pending = action.set('Authorization', 'Bearer ' + token).then((response) => response);
      try {
        await reached;
        expect(
          (
            await request(app)
              .post('/api/auth/logout')
              .set('Authorization', 'Bearer ' + token)
          ).status,
        ).toBe(200);
        release();
        expect((await pending).status).toBe(401);
        expect(readFileSync(source, 'utf8')).toBe(SAMPLE_INBOX_ITEM);
        expect(existsSync(destination)).toBe(false);
      } finally {
        release();
        await pending;
        scan.mockRestore();
      }
    },
  );
  it.each(
    (['approve', 'delete'] as const).flatMap((action) =>
      (['private', 'authority'] as const).flatMap((kind) =>
        (['source', 'destination'] as const).map((target) => ({ action, kind, target })),
      ),
    ),
  )(
    'rejects $action when $kind $target enrollment changes during a scan',
    async ({ action, kind, target }) => {
      const { notificationCenter } = await import('../app.js');
      const filename = `authorization-race-${action}-${kind}-${target}.md`;
      const source = join(INBOX_DIR, filename);
      const destination = join(INBOX_DIR, 'archive', filename);
      writeFileSync(source, SAMPLE_INBOX_ITEM);
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const scan = vi.spyOn(notificationCenter, 'reconcileAsync').mockImplementationOnce(() => {
        entered();
        return waiting;
      });
      const operation =
        action === 'approve'
          ? request(app).post(`/api/inbox/${filename}/approve`)
          : request(app).delete(`/api/inbox/${filename}`);
      const pending = operation.set('Cookie', authCookie).then((response) => response);
      try {
        // Reaching the awaited scan proves middleware already authorized the file.
        await reached;
        const path = target === 'source' ? source : destination;
        if (kind === 'private') protectCodexProfileRoots([path]);
        else registerWorkspaceRuntimeAuthorityPaths([path]);
        release();
        const response = await pending;
        expect(response.status).toBe(403);
        expect(response.body).toEqual({ error: 'Path not allowed' });
        expect(readFileSync(source, 'utf8')).toBe(SAMPLE_INBOX_ITEM);
        expect(existsSync(destination)).toBe(false);
      } finally {
        release();
        await pending;
        scan.mockRestore();
      }
    },
  );
  it('DELETE drains an older source scan before removing an unindexed item', async () => {
    const { notificationCenter } = await import('../app.js');
    const filename = 'delete-scan-race.md';
    writeFileSync(join(INBOX_DIR, filename), SAMPLE_INBOX_ITEM);
    let release!: () => void;
    let captured!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      captured = resolve;
    });
    const original = InboxScanner.prototype.scan;
    let blocked = false;
    const scan = vi.spyOn(InboxScanner.prototype, 'scan').mockImplementation(async function (
      this: InboxScanner,
      directory,
    ) {
      if (directory === join(INBOX_DIR, 'archive') && !blocked) {
        blocked = true;
        captured();
        await waiting;
      }
      return original.call(this, directory);
    });
    const pending = notificationCenter.reconcileAsync();
    await reached;
    let entered!: () => void;
    const received = new Promise<void>((resolve) => {
      entered = resolve;
    });
    app.prependOnceListener('request', () => entered());
    const deleting = request(app)
      .delete('/api/inbox/' + filename)
      .set('Cookie', authCookie)
      .then((response) => response);
    try {
      await received;
      release();
      const response = await deleting;
      await pending;
      expect(response.status).toBe(200);
      const record = notificationCenter.store.get('inbox:' + filename);
      expect(record).toBeDefined();
      expect(record!.archivedAt).not.toBeNull();
    } finally {
      release();
      await pending;
      scan.mockRestore();
    }
  });
  it('GET /api/inbox — returns inbox items', async () => {
    const res = await request(app).get('/api/inbox').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body[0]).toHaveProperty('filename');
    expect(res.body[0]).toHaveProperty('agent');
    expect(res.body[0]).toHaveProperty('title');
  });

  it('GET /api/inbox — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/inbox');
    expect(res.status).toBe(401);
  });

  it('GET /api/inbox/:filename — returns full item content', async () => {
    const res = await request(app)
      .get('/api/inbox/20260403_154149_01_troubadour.md')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('content');
    expect(res.body.content).toContain('Connection: okrs/');
  });

  it('GET /api/inbox/:filename — nonexistent returns 404', async () => {
    const res = await request(app).get('/api/inbox/nonexistent.md').set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('POST /api/inbox/:filename/approve — moves to archive', async () => {
    // Create a fresh item for this test
    writeFileSync(join(INBOX_DIR, '20260401_000000_01_test.md'), SAMPLE_INBOX_ITEM);
    const { notificationCenter } = await import('../app.js');
    await notificationCenter.reconcileAsync();
    const id = 'inbox:20260401_000000_01_test.md';
    expect(notificationCenter.store.get(id)?.archivedAt).toBeNull();
    const changed = vi.spyOn(notificationCenter, 'changed');
    const res = await request(app)
      .post('/api/inbox/20260401_000000_01_test.md/approve')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(notificationCenter.store.get(id)?.archivedAt).not.toBeNull();
    expect(changed).toHaveBeenCalled();
    changed.mockRestore();
  });

  it('POST /api/inbox/:filename/approve — nonexistent returns 404', async () => {
    const res = await request(app)
      .post('/api/inbox/nonexistent.md/approve')
      .set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });

  it('DELETE /api/inbox/:filename — discards item', async () => {
    writeFileSync(join(INBOX_DIR, '20260402_000000_01_discard.md'), SAMPLE_INBOX_ITEM);
    const res = await request(app)
      .delete('/api/inbox/20260402_000000_01_discard.md')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('DELETE /api/inbox/:filename — nonexistent returns 404', async () => {
    const res = await request(app).delete('/api/inbox/nonexistent.md').set('Cookie', authCookie);
    expect(res.status).toBe(404);
  });
});

// --- Skills Routes ---

describe('skills routes', () => {
  it('GET /api/skills — returns array of skills', async () => {
    const res = await request(app).get('/api/skills').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
  it('GET /api/commands lists only recognized app commands behind operator authentication', async () => {
    expect((await request(app).get('/api/commands')).status).toBe(401);
    const response = await request(app).get('/api/commands').set('Cookie', authCookie);
    expect(response.status).toBe(200);
    expect(response.body.map((entry: { name: string }) => entry.name).sort()).toEqual([
      'deliberate',
      'fuse',
      'models',
      'skills',
    ]);
    expect(response.body.every((entry: { scope: string }) => entry.scope === 'native')).toBe(true);
  });
  it('GET /api/sessions/:id/compactions requires authentication and projects only the selected session history', async () => {
    expect((await request(app).get('/api/sessions/s1/compactions')).status).toBe(401);
    const response = await request(app)
      .get('/api/sessions/artifact-session/compactions')
      .set('Cookie', authCookie);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ records: [], truncated: false });
    expect(eventStore.getEventsOfType).toHaveBeenCalledWith(
      'artifact-session',
      'context_compaction',
      513,
    );
    expect(
      (await request(app).get('/api/sessions/missing/compactions').set('Cookie', authCookie))
        .status,
    ).toBe(404);
  });

  it('GET /api/skills — defaults to BASE_REPO when cwd omitted', async () => {
    const res = await request(app).get('/api/skills').set('Cookie', authCookie);
    expect(res.status).toBe(200);
  });

  it('GET /api/skills — rejects cwd outside allowed paths', async () => {
    const res = await request(app)
      .get('/api/skills')
      .query({ cwd: '/etc' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(403);
  });

  it('GET /api/skills — accepts valid cwd', async () => {
    const res = await request(app)
      .get('/api/skills')
      .query({ cwd: TEST_REPO })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('GET /api/skills — unauthenticated returns 401', async () => {
    const res = await request(app).get('/api/skills');
    expect(res.status).toBe(401);
  });

  it('GET /api/skills — skill entries have expected shape', async () => {
    // Invalidate the cached registry so newly written skills are discovered
    const { invalidateSkillRegistries } = await import('../app.js');
    invalidateSkillRegistries();

    // Create a skill in the test repo
    const skillsDir = join(TEST_REPO, '.mitzo', 'skills', 'test-skill');
    mkdirSync(skillsDir, { recursive: true });
    writeFileSync(
      join(skillsDir, 'SKILL.md'),
      '---\ndescription: "A test skill"\nallowed-tools:\n  - Read\n  - Glob\n---\n\nDo the thing with $ARGUMENTS',
    );

    const res = await request(app)
      .get('/api/skills')
      .query({ cwd: TEST_REPO })
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    const skill = res.body.find((s: { name: string }) => s.name === 'test-skill');
    expect(skill).toBeDefined();
    expect(skill.description).toBe('A test skill');
    expect(skill.scope).toBe('repo');
    expect(skill.allowedTools).toEqual(['Read', 'Glob']);
    expect(skill.unavailableReason).toMatch(/tool restrictions/);
    // filePath should NOT be exposed to the client
    expect(skill.filePath).toBeUndefined();
  });

  describe('POST /api/sessions/suspend', () => {
    it('returns 204 and calls registry.suspend for valid request', async () => {
      const res = await request(app)
        .post('/api/sessions/suspend')
        .set('Cookie', authCookie)
        .send({ connectionId: 'conn-abc', sessions: [{ sessionId: 's1', lastSeq: 5 }] });
      expect(res.status).toBe(204);

      const { registry } = (await import('../chat.js')) as unknown as {
        registry: { suspend: ReturnType<typeof vi.fn> };
      };
      expect(registry.suspend).toHaveBeenCalledWith('conn-abc:s1', 5);
    });

    it('returns 400 when connectionId is missing', async () => {
      const res = await request(app)
        .post('/api/sessions/suspend')
        .set('Cookie', authCookie)
        .send({ sessions: [{ sessionId: 's1', lastSeq: 0 }] });
      expect(res.status).toBe(400);
    });

    it('returns 400 when sessions array is empty', async () => {
      const res = await request(app)
        .post('/api/sessions/suspend')
        .set('Cookie', authCookie)
        .send({ connectionId: 'conn-abc', sessions: [] });
      expect(res.status).toBe(400);
    });

    it('skips sessions not owned by the connectionId', async () => {
      const { registry } = (await import('../chat.js')) as unknown as {
        registry: { suspend: ReturnType<typeof vi.fn> };
      };
      registry.suspend.mockClear();

      const res = await request(app)
        .post('/api/sessions/suspend')
        .set('Cookie', authCookie)
        .send({ connectionId: 'conn-other', sessions: [{ sessionId: 's1', lastSeq: 0 }] });
      expect(res.status).toBe(204);
      expect(registry.suspend).not.toHaveBeenCalled();
    });

    it('authenticates via cookie (sendBeacon sends cookies automatically)', async () => {
      const res = await request(app)
        .post('/api/sessions/suspend')
        .set('Cookie', authCookie)
        .send({ connectionId: 'conn-abc', sessions: [{ sessionId: 's1', lastSeq: 0 }] });
      expect(res.status).toBe(204);
    });
  });
});

describe('account catalog routes', () => {
  beforeEach(() => {
    // Each case owns its provider environment, independent of the developer's login.
    for (const key of Object.keys(process.env)) {
      if (
        /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_|VERTEX_REGION_)/.test(key) ||
        [
          'GOOGLE_API_KEY',
          'GOOGLE_APPLICATION_CREDENTIALS',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'MITZO_ACCOUNT_PROFILES_FILE',
          'CLOUD_ML_REGION',
        ].includes(key)
      )
        vi.stubEnv(key, undefined);
    }
  });
  afterEach(() => vi.unstubAllEnvs());
  it('requires authentication', async () => {
    expect((await request(app).get('/api/accounts')).status).toBe(401);
  });
  it('exposes configured accounts without server credential references', async () => {
    vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'test-project');
    vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '1');
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', '');
    try {
      const res = await request(app).get('/api/accounts').set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body[0]).toMatchObject({ id: 'vertex-default', provider: 'anthropic-vertex' });
      expect(JSON.stringify(res.body)).not.toContain('credentialRef');
      expect(JSON.stringify(res.body)).not.toContain('test-project');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('uses the configured Vertex allowlist for the legacy selector too', async () => {
    const file = join(TEST_REPO, 'model-profiles.json');
    const models = [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }];
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'work',
          label: 'Work',
          provider: 'anthropic-vertex',
          projectId: 'test-project',
          region: 'global',
          credentialRef: '/credentials/adc.json',
          models,
        },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'test-project');
    vi.stubEnv('CLOUD_ML_REGION', 'global');
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/credentials/adc.json');
    // Unrelated tool credentials and default model preferences do not reroute explicit model IDs.
    vi.stubEnv('OPENAI_API_KEY', 'test-tool-key');
    vi.stubEnv('ANTHROPIC_DEFAULT_HAIKU_MODEL', 'claude-haiku-4-5');
    try {
      const res = await request(app).get('/api/models').set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(models);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('keeps the conservative legacy fallback when the profile file has only OpenAI accounts', async () => {
    const file = join(TEST_REPO, 'openai-only-profiles.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'api',
          label: 'API',
          provider: 'openai',
          credentialRef: { provider: 'keychain', service: 'test', account: 'test' },
          sandboxProvider: 'openai-test',
          models: [{ id: 'gpt-test', label: 'GPT' }],
        },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'legacy-project');
    try {
      const res = await request(app).get('/api/models').set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ id: 'test-model', label: 'Test', desc: 'Test model' }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('returns an explicit error for ambiguous legacy profiles instead of a broader fallback', async () => {
    const file = join(TEST_REPO, 'ambiguous-profiles.json');
    const profile = {
      label: 'Work',
      provider: 'anthropic-vertex',
      projectId: 'test-project',
      region: 'global',
      credentialRef: '/credentials/adc.json',
      models: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }],
    };
    writeFileSync(
      file,
      JSON.stringify([
        { ...profile, id: 'one' },
        { ...profile, id: 'two' },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'test-project');
    vi.stubEnv('CLOUD_ML_REGION', 'global');
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/credentials/adc.json');
    try {
      const res = await request(app).get('/api/models').set('Cookie', authCookie);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/configuration unavailable/i);
      expect(JSON.stringify(res.body)).not.toContain('/credentials/');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    ['CLAUDE_CODE_USE_VERTEX', '0'],
    ['VERTEX_REGION_CLAUDE_4_6_OPUS', 'us-east5'],
    ['CLAUDE_CODE_USE_BEDROCK', '1'],
    ['CLAUDE_CODE_USE_FOUNDRY', '1'],
    ['CLAUDE_CODE_SKIP_VERTEX_AUTH', '1'],
    ['ANTHROPIC_AUTH_TOKEN', 'test-token'],
    ['GOOGLE_API_KEY', 'test-key'],
    ['CLAUDE_CODE_OAUTH_TOKEN', 'test-token'],
  ])('does not use a Vertex profile with inherited %s=%s', async (key, value) => {
    const file = join(TEST_REPO, 'override-profiles.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'work',
          label: 'Work',
          provider: 'anthropic-vertex',
          projectId: 'test-project',
          region: 'global',
          credentialRef: '/credentials/adc.json',
          models: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }],
        },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.stubEnv('ANTHROPIC_VERTEX_PROJECT_ID', 'test-project');
    vi.stubEnv('CLOUD_ML_REGION', 'global');
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/credentials/adc.json');
    vi.stubEnv(key, value);
    try {
      const res = await request(app).get('/api/models').set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ id: 'test-model', label: 'Test', desc: 'Test model' }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('still rejects invalid profile configuration when legacy routing is overridden', async () => {
    const file = join(TEST_REPO, 'invalid-override-profiles.json');
    writeFileSync(file, '{invalid');
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '0');
    try {
      const res = await request(app).get('/api/models').set('Cookie', authCookie);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/configuration unavailable/i);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('returns a persisted binding with session metadata', async () => {
    const binding = {
      accountId: 'work',
      accountLabel: 'Work',
      provider: 'anthropic-vertex',
      model: 'sonnet',
      profileRevision: 'revision',
    };
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'bound',
      accountBinding: binding,
    } as ReturnType<typeof eventStore.getSession>);
    const res = await request(app).get('/api/sessions/bound/meta').set('Cookie', authCookie);
    expect(res.body.accountBinding).toEqual(binding);
  });
  it('serves retained conversation settings without waiting for unrelated model discovery', async () => {
    const accounts = await import('../account-profiles.js');
    let finish!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const load = vi.spyOn(accounts, 'loadAccountProfiles').mockReturnValue({
      refresh,
      catalog: () => [],
    } as unknown as ReturnType<typeof accounts.loadAccountProfiles>);
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'retained-settings',
      accountBinding: {
        accountId: 'work',
        accountLabel: 'Work',
        provider: 'anthropic-vertex',
        model: 'retained-model',
        profileRevision: 'revision',
      },
      selectedModel: 'retained-model',
      reasoningEffort: 'high',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    } as ReturnType<typeof eventStore.getSession>);
    try {
      const res = await request(app)
        .get('/api/sessions/retained-settings/meta')
        .set('Cookie', authCookie)
        .timeout({ deadline: 500 });
      expect(res.status).toBe(200);
      expect(res.body.modelSelection).toMatchObject({
        model: 'retained-model',
        reasoningEffort: 'high',
      });
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      finish?.();
      load.mockRestore();
    }
  });

  it('serves Symposium metadata without ordinary account discovery or queue recovery', async () => {
    const accounts = await import('../account-profiles.js');
    const load = vi.spyOn(accounts, 'loadAccountProfiles').mockImplementation(() => {
      throw new Error('ordinary catalog must not load');
    });
    const refresh = vi.spyOn(accounts.AccountProfiles.prototype, 'refresh');
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'symposium',
      symposiumConfig: '{}',
      sessionType: 'symposium',
      accountBinding: {
        accountId: 'personal',
        accountLabel: 'Personal',
        provider: 'openai-codex',
        model: 'gpt-5.6-luna',
        profileRevision: 'owned-revision',
      },
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    } as ReturnType<typeof eventStore.getSession>);
    try {
      const res = await request(app)
        .get('/api/sessions/symposium/meta?refresh=1')
        .set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(res.body.sessionType).toBe('symposium');
      expect(res.body.modelSelection).toBeUndefined();
      expect(res.body.codexQueue).toBeUndefined();
      expect(load).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      refresh.mockRestore();
    }
  });
  it('restores a persisted picker selection for every configured account provider', async () => {
    const file = join(TEST_REPO, 'picker-profiles.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'work',
          label: 'Work',
          provider: 'anthropic-vertex',
          projectId: 'test-project',
          region: 'global',
          credentialRef: '/credentials/adc.json',
          models: [{ id: 'sonnet', label: 'Sonnet' }],
        },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'bound',
      accountBinding: {
        accountId: 'work',
        accountLabel: 'Work',
        provider: 'anthropic-vertex',
        model: 'sonnet',
        profileRevision: 'revision',
      },
      selectedModel: 'sonnet',
      reasoningEffort: 'high',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    } as ReturnType<typeof eventStore.getSession>);
    try {
      const res = await request(app).get('/api/sessions/bound/meta').set('Cookie', authCookie);
      expect(res.body.modelSettingsReadOnlyReason).toContain('older Agent SDK chat');
      expect(res.body.modelSelection).toEqual({
        model: 'sonnet',
        reasoningEffort: 'high',
        // The catalog publishes the resolved image-input capability beside
        // the id; the sonnet alias is image-capable through the allowlist.
        models: [{ id: 'sonnet', label: 'Sonnet', inputImages: true }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('hydrates legacy Codex reasoning from the queue while preserving an explicit reset', async () => {
    const file = join(TEST_REPO, 'legacy-codex-picker-profiles.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'work-api',
          label: 'Work API',
          provider: 'openai',
          credentialRef: { provider: 'keychain', service: 'test', account: 'test' },
          sandboxProvider: 'openai-test',
          models: [{ id: 'gpt-test', label: 'GPT', reasoningEfforts: ['high'] }],
        },
      ]),
    );
    vi.stubEnv('MITZO_ACCOUNT_PROFILES_FILE', file);
    const binding = {
      accountId: 'work-api',
      accountLabel: 'Work API',
      provider: 'openai' as const,
      model: 'gpt-test',
      profileRevision: 'revision',
    };
    const meta = {
      sessionId: 'legacy-codex-picker',
      isHidden: false,
      cwd: '/sandbox/workspaces/mgmt',
      accountBinding: binding,
      selectedModel: null,
      reasoningEffort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    } as ReturnType<typeof eventStore.getSession>;
    const getSession = vi.mocked(eventStore.getSession);
    const originalGetSession = getSession.getMockImplementation();
    const originalQueueReader = vi.mocked(readCodexQueue).getMockImplementation();
    // Metadata may reread the row after asynchronous catalog discovery. Model
    // changes belong to the queue fixture, not a one-shot session lookup.
    getSession.mockImplementation((id) =>
      id === 'legacy-codex-picker' ? meta : (originalGetSession?.(id) ?? null),
    );
    vi.mocked(readCodexQueue)
      .mockReturnValueOnce({
        model: 'gpt-test',
        reasoningEffort: 'high',
        paused: true,
        connected: false,
        recovering: false,
        recoveryPhase: undefined,
        queued: 0,
        interrupted: 0,
        failed: 0,
        retryAvailableAt: undefined,
        retryable: undefined,
        requiresRetryConfirmation: undefined,
      })
      .mockReturnValueOnce({
        model: 'gpt-test',
        reasoningEffort: null,
        paused: true,
        connected: false,
        recovering: false,
        recoveryPhase: undefined,
        queued: 0,
        interrupted: 0,
        failed: 0,
        retryAvailableAt: undefined,
        retryable: undefined,
        requiresRetryConfirmation: undefined,
      });
    try {
      const legacy = await request(app)
        .get('/api/sessions/legacy-codex-picker/meta')
        .set('Cookie', authCookie);
      expect(legacy.status).toBe(200);
      expect(legacy.body.isHidden).toBe(false);
      expect(legacy.body.modelSelection.reasoningEffort).toBe('high');

      const reset = await request(app)
        .get('/api/sessions/legacy-codex-picker/meta')
        .set('Cookie', authCookie);
      expect(reset.status).toBe(200);
      expect(reset.body.isHidden).toBe(false);
      expect(reset.body.modelSelection.reasoningEffort).toBeNull();
    } finally {
      getSession.mockImplementation(originalGetSession!);
      // Restore the ordinary reader even if an assertion stopped this test
      // before consuming both queued model selections.
      vi.mocked(readCodexQueue).mockReset().mockImplementation(originalQueueReader!);
      vi.unstubAllEnvs();
    }
  });
  it('exposes Codex queue recovery metadata for OpenShell API sessions', async () => {
    const binding = {
      accountId: 'work-api',
      accountLabel: 'Work API',
      provider: 'openai',
      model: 'gpt-test',
      profileRevision: 'revision',
    };
    vi.mocked(eventStore.getSession).mockReturnValueOnce({
      sessionId: 'openshell-api',
      cwd: '/sandbox/workspaces/mgmt',
      accountBinding: binding,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    } as ReturnType<typeof eventStore.getSession>);
    const res = await request(app)
      .get('/api/sessions/openshell-api/meta')
      .set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body.codexQueue).toEqual({
      paused: true,
      connected: false,
      recovering: false,
      queued: 0,
      interrupted: 0,
      failed: 0,
    });
  });
});

describe('mounted personal device login ownership', () => {
  it('binds instructions and cancellation to the authenticated operator session', async () => {
    const { installSymposiumProductionHost } = await import('../app.js');
    const row = { id: 'personal_test', label: 'Test', revision: 1, state: 'disconnected' };
    const personalConnections = {
      list: vi.fn(() => [row]),
      create: vi.fn(() => row),
      disconnect: vi.fn(async () => ({ ...row, revision: 2 })),
      recoverDiscovery: vi.fn(async () => ({ status: 'reconciled', inference: false })),
      diagnoseRouting: vi.fn(async () => ({
        status: 'failed' as const,
        inference: false as const,
        catalogPublication: false as const,
      })),
      discoverModels: vi.fn(async () => ({
        status: 'complete',
        inference: false,
        models: [{ id: 'luna', label: 'Luna' }],
      })),
    };
    const cancel = vi.fn(async () => {});
    installSymposiumProductionHost({
      personalConnections,
      beginDeviceLogin: async () => ({
        verificationUrl: 'https://auth.openai.com/codex/device',
        userCode: 'ABCD-1234',
        expiresAt: Date.now() + 60000,
        completed: new Promise(() => {}),
        cancel,
      }),
    } as never);
    const { login } = await import('../auth.js');
    const first = `cc_auth=${await login(process.env.AUTH_PASSPHRASE!)}`;
    const second = `cc_auth=${await login(process.env.AUTH_PASSPHRASE!)}`;
    const started = await request(app)
      .post('/api/symposium/personal/login')
      .set('Cookie', first)
      .send({ method: 'device-code', connectionId: row.id, expectedRevision: row.revision });
    expect(started.status).toBe(200);
    const foreign = await request(app)
      .get('/api/symposium/personal/login/status')
      .set('Cookie', second);
    expect(foreign.body).toEqual({ state: 'unknown' });
    const rejected = await request(app)
      .post('/api/symposium/personal/login/cancel')
      .set('Cookie', second)
      .send({ attemptId: started.body.attemptId });
    expect(rejected.body).toEqual({ state: 'unknown' });
    expect(cancel).not.toHaveBeenCalled();
    expect(
      (await request(app).get('/api/symposium/personal/login/status').set('Cookie', first)).body
        .userCode,
    ).toBe('ABCD-1234');
    expect(
      (
        await request(app)
          .post('/api/symposium/personal/login/cancel')
          .set('Cookie', first)
          .send({ attemptId: started.body.attemptId })
      ).body.state,
    ).toBe('cancelled');
    expect(cancel).toHaveBeenCalledOnce();
    expect((await request(app).get('/api/symposium/personal/connections')).status).toBe(401);
    expect(
      (await request(app).get('/api/symposium/personal/connections').set('Cookie', authCookie))
        .body,
    ).toEqual({ connections: [row] });
    expect(
      (
        await request(app)
          .post('/api/symposium/personal/connections')
          .set('Cookie', authCookie)
          .send({ label: 'Test' })
      ).status,
    ).toBe(201);
    expect(personalConnections.create).toHaveBeenCalledWith('Test');
    expect(
      (
        await request(app)
          .post('/api/symposium/personal/connections/personal_test/disconnect')
          .set('Cookie', authCookie)
          .send({ expectedRevision: 1 })
      ).status,
    ).toBe(200);
    expect(personalConnections.disconnect).toHaveBeenCalledWith('personal_test', 1);
    const routingEndpoint = '/api/symposium/personal/connections/personal_test/routing-diagnostic';
    const routed = await request(app)
      .post(routingEndpoint)
      .set('Cookie', first)
      .send({ expectedRevision: 1 });
    expect(routed.status).toBe(422);
    expect(routed.body).toEqual({ status: 'failed', inference: false, catalogPublication: false });
    expect(personalConnections.diagnoseRouting).toHaveBeenCalledWith(
      'personal_test',
      1,
      expect.any(Function),
    );
    const endpoint = '/api/symposium/personal/connections/personal_test/models/refresh';
    expect((await request(app).post(endpoint).send({ expectedRevision: 1 })).status).toBe(401);
    expect((await request(app).post(endpoint).set('Cookie', first).send({})).status).toBe(400);
    expect(personalConnections.discoverModels).not.toHaveBeenCalled();
    const discovered = await request(app)
      .post(endpoint)
      .set('Cookie', first)
      .send({ expectedRevision: 1 });
    expect(discovered.status).toBe(200);
    expect(discovered.headers['cache-control']).toBe('no-store');
    expect(personalConnections.discoverModels).toHaveBeenCalledWith(
      'personal_test',
      1,
      expect.any(Function),
    );
    const recoveryEndpoint = endpoint.replace('/refresh', '/recover');
    expect((await request(app).post(recoveryEndpoint).send({ expectedRevision: 1 })).status).toBe(
      401,
    );
    expect((await request(app).post(recoveryEndpoint).set('Cookie', first).send({})).status).toBe(
      400,
    );
    const recovered = await request(app)
      .post(recoveryEndpoint)
      .set('Cookie', first)
      .send({ expectedRevision: 1 });
    expect(recovered.status).toBe(200);
    expect(recovered.headers['cache-control']).toBe('no-store');
    expect(personalConnections.recoverDiscovery).toHaveBeenCalledWith(
      'personal_test',
      1,
      expect.any(Function),
    );
    for (const [status, code] of [
      ['failed', 422],
      ['reconciliation_required', 409],
    ] as const) {
      personalConnections.discoverModels.mockResolvedValueOnce({
        status,
        inference: false,
        models: [],
      });
      const failedDiscovery = await request(app)
        .post(endpoint)
        .set('Cookie', first)
        .send({ expectedRevision: 1 });
      expect(failedDiscovery.status).toBe(code);
      expect(failedDiscovery.body).toMatchObject({ status, inference: false });
      expect(failedDiscovery.headers['cache-control']).toBe('no-store');
    }
    personalConnections.discoverModels.mockRejectedValueOnce(new Error('private token'));
    const rejectedDiscovery = await request(app)
      .post(endpoint)
      .set('Cookie', first)
      .send({ expectedRevision: 1 });
    expect(rejectedDiscovery.status).toBe(409);
    expect(JSON.stringify(rejectedDiscovery.body)).not.toContain('private token');
  });
});

describe('remote artifact fail closed', () => {
  it.each(['remote-api-session', 'remote-subscription-session'])(
    'never serves a same-named host file for %s',
    async (sessionId) => {
      for (const endpoint of ['read', 'download']) {
        const res = await request(app)
          .get(`/api/files/${endpoint}`)
          .query({ path: 'test.txt', sessionId })
          .set('Cookie', authCookie);
        expect(res.status).toBe(409);
        expect(res.body.error).toContain('workspace');
        expect(JSON.stringify(res.body)).not.toContain('hello world');
      }
    },
  );
});

it.each(['remote-api-session', 'remote-subscription-session'])(
  'serves persisted remote Markdown bytes for %s on read and download',
  async (sessionId) => {
    for (const endpoint of ['read', 'download']) {
      mockRemoteArtifactRead.mockResolvedValueOnce({
        path: '/sandbox/workspaces/mgmt/report.md',
        bytes: Buffer.from('# Remote report'),
      });
      const res = await request(app)
        .get(`/api/files/${endpoint}`)
        .query({ path: 'report.md', sessionId })
        .set('Cookie', authCookie);
      expect(res.status).toBe(200);
      if (endpoint === 'read')
        expect(res.body).toMatchObject({ content: '# Remote report', ext: '.md' });
      else {
        expect(res.headers['content-disposition']).toContain('report.md');
        expect(res.body.toString()).toBe('# Remote report');
      }
      expect(mockRemoteArtifactRead).toHaveBeenLastCalledWith(
        sessionId,
        expect.objectContaining({
          provider: sessionId === 'remote-api-session' ? 'openai' : 'openai-codex',
        }),
        '/sandbox/workspaces/mgmt',
        'report.md',
      );
    }
  },
);

it.each(['remote-api-session', 'remote-subscription-session'])(
  'blocks host directory browsing and editing for %s',
  async (sessionId) => {
    for (const endpoint of ['/api/files', '/api/files/list']) {
      const res = await request(app).get(endpoint).query({ sessionId }).set('Cookie', authCookie);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('workspace');
      expect(res.body.entries).toBeUndefined();
    }
    const file = join(TEST_REPO, 'test.txt');
    const original = readFileSync(file, 'utf8');
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({ path: 'test.txt', content: 'remote editing must not hit host', sessionId });
    expect(res.status).toBe(409);
    expect(readFileSync(file, 'utf8')).toBe(original);
  },
);

it('refuses stale host edits and preserves the agent version', async () => {
  const path = join(TEST_REPO, 'conflict.md');
  writeFileSync(path, 'agent version');
  const res = await request(app)
    .put('/api/files/write')
    .set('Cookie', authCookie)
    .send({ path, content: 'my edit', expectedContent: 'original' });
  expect(res.status).toBe(409);
  expect(readFileSync(path, 'utf8')).toBe('agent version');
});
it.each(['remote-api-session', 'remote-subscription-session'])(
  'saves a guarded edit in %s without touching host files',
  async (sessionId) => {
    mockRemoteArtifactRead.mockResolvedValueOnce({
      path: '/sandbox/workspaces/mgmt/report.md',
      bytes: Buffer.alloc(0),
    });
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({ path: 'report.md', content: 'my edit', expectedContent: 'original', sessionId });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, path: '/sandbox/workspaces/mgmt/report.md' });
  },
);

it.each([
  'unresolved-api-session',
  'unresolved-subscription-session',
  'relative-api-session',
  'relative-subscription-session',
])('rejects all filesystem actions for unresolved OpenAI origin %s', async (sessionId) => {
  for (const endpoint of [
    '/api/files/read',
    '/api/files/download',
    '/api/files',
    '/api/files/list',
  ]) {
    const res = await request(app)
      .get(endpoint)
      .query({ path: 'test.txt', sessionId })
      .set('Cookie', authCookie);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('workspace');
    expect(res.body.entries).toBeUndefined();
  }
  const file = join(TEST_REPO, 'test.txt');
  const original = readFileSync(file, 'utf8');
  const res = await request(app)
    .put('/api/files/write')
    .set('Cookie', authCookie)
    .send({ path: 'test.txt', content: 'must not overwrite host', sessionId });
  expect(res.status).toBe(409);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it.each(['host-api-session', 'host-subscription-session'])(
  'preserves configured absolute host workspace access for %s',
  async (sessionId) => {
    for (const endpoint of [
      '/api/files/read',
      '/api/files/download',
      '/api/files',
      '/api/files/list',
    ]) {
      const res = await request(app)
        .get(endpoint)
        .query({ path: 'test.txt', sessionId })
        .set('Cookie', authCookie);
      expect(res.status).toBe(200);
    }
    const original = readFileSync(join(TEST_REPO, 'test.txt'), 'utf8');
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({ path: 'test.txt', content: original, expectedContent: original, sessionId });
    expect(res.status).toBe(200);
  },
);

it('refuses host writes without a baseline and preserves the file', async () => {
  const path = join(TEST_REPO, 'unguarded.md');
  writeFileSync(path, 'agent version');
  const res = await request(app)
    .put('/api/files/write')
    .set('Cookie', authCookie)
    .send({ path, content: 'legacy edit' });
  expect(res.status).toBe(409);
  expect(readFileSync(path, 'utf8')).toBe('agent version');
});
it('accepts two full-size documents including JSON control-character escaping', async () => {
  const path = join(TEST_REPO, 'full-size.md');
  const expectedContent = '\u0000'.repeat(5 * 1024 * 1024);
  writeFileSync(path, expectedContent);
  const content = '\u0001'.repeat(5 * 1024 * 1024);
  const res = await request(app)
    .put('/api/files/write')
    .set('Cookie', authCookie)
    .send({ path, content, expectedContent });
  expect(res.status).toBe(200);
  expect(readFileSync(path, 'utf8') === content).toBe(true);
}, 15_000);
it('refuses an unbound unconfigured sandbox origin without reading the host fallback', async () => {
  for (const endpoint of [
    '/api/files/read',
    '/api/files/download',
    '/api/files',
    '/api/files/list',
  ]) {
    const res = await request(app)
      .get(endpoint)
      .query({ path: 'test.txt', sessionId: 'unbound-sandbox-session' })
      .set('Cookie', authCookie);
    expect(res.status).toBe(409);
  }
  const file = join(TEST_REPO, 'test.txt');
  const original = readFileSync(file, 'utf8');
  const res = await request(app).put('/api/files/write').set('Cookie', authCookie).send({
    path: 'test.txt',
    content: 'wrong origin',
    expectedContent: original,
    sessionId: 'unbound-sandbox-session',
  });
  expect(res.status).toBe(409);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it.each(['sandbox-prefix-host-api-session', 'sandbox-prefix-host-subscription-session'])(
  'honors configured host origin despite sandbox prefix for %s',
  async (sessionId) => {
    const file = join(TEST_REPO, 'test.txt');
    for (const endpoint of ['/api/files/read', '/api/files/download']) {
      const res = await request(app)
        .get(endpoint)
        .query({ path: file, sessionId })
        .set('Cookie', authCookie);
      expect(res.status).toBe(200);
    }
    for (const endpoint of ['/api/files/read', '/api/files', '/api/files/list']) {
      const res = await request(app)
        .get(endpoint)
        .query({ path: 'missing.md', sessionId })
        .set('Cookie', authCookie);
      expect(res.status).toBe(404);
    }
    const original = readFileSync(file, 'utf8');
    const res = await request(app)
      .put('/api/files/write')
      .set('Cookie', authCookie)
      .send({ path: file, content: original, expectedContent: original, sessionId });
    expect(res.status).toBe(200);
  },
);

it.each(['openai', 'openai-codex'] as const)(
  'uses the recorded model override for remote reads and guarded writes with %s',
  async (provider) => {
    const accounts = await import('../account-profiles.js');
    const profiles = new accounts.AccountProfiles([]);
    const load = vi.spyOn(accounts, 'loadAccountProfiles').mockReturnValue(profiles);
    vi.spyOn(profiles, 'apiProfile').mockReturnValue({
      credentialRef: { provider: 'keychain', service: 'test', account: 'test' },
      sandboxProvider: 'test-provider',
      sandboxProviderId: 'test-provider-id',
    });
    vi.spyOn(profiles, 'codexProfile').mockReturnValue({
      accountId: 'test',
      accountLabel: 'Test',
      email: 'test@example.com',
      planType: 'plus',
      sandboxProvider: 'test-provider',
      sandboxProviderType: 'openai-codex-oauth',
      sandboxProviderId: 'test-provider-id',
      sandboxGrantId: 'test-grant',
      model: 'default-model',
    });
    const binding = {
      provider,
      accountId: 'test',
      accountLabel: 'Test',
      model: 'default-model',
      profileRevision: 'test',
    };
    const original = vi.mocked(eventStore.getSession).getMockImplementation();
    vi.mocked(eventStore.getSession).mockImplementation(
      () =>
        ({
          sessionId: 'override-session',
          cwd: '/sandbox/workspaces/mgmt',
          accountBinding: binding,
          selectedModel: 'selected-model',
        }) as ReturnType<typeof eventStore.getSession>,
    );
    try {
      for (const endpoint of ['read', 'download', 'write']) {
        mockRemoteArtifactRead.mockResolvedValueOnce({
          path: '/sandbox/workspaces/mgmt/report.md',
          bytes: Buffer.from('# Remote'),
        });
        const res =
          endpoint === 'write'
            ? await request(app).put('/api/files/write').set('Cookie', authCookie).send({
                sessionId: 'override-session',
                path: 'report.md',
                expectedContent: '# Remote',
                content: '# Edited',
              })
            : await request(app)
                .get(`/api/files/${endpoint}`)
                .set('Cookie', authCookie)
                .query({ sessionId: 'override-session', path: 'report.md' });
        expect(res.status).toBe(200);
        const deps = mockRemoteArtifactFactory.mock
          .lastCall![0] as import('../session-artifact-reader.js').SessionArtifactReaderDependencies;
        expect(deps.currentRoute(binding)).toMatchObject({
          model: 'selected-model',
          provider: 'test-provider',
        });
      }
    } finally {
      load.mockRestore();
      vi.mocked(eventStore.getSession).mockImplementation(original!);
    }
  },
);

describe('repository links to session worktree artifacts', () => {
  const worktree = join(TEST_REPO, '.claude', 'worktrees', 'posted-artifact');
  const relativeFile = 'architecture/discussions/platform/openshell-redteam-ci-budget.md';
  const postedPath = join(TEST_REPO, relativeFile);
  const actualPath = join(worktree, relativeFile);
  let original: typeof eventStore.getSession | undefined;
  beforeAll(() => {
    mkdirSync(join(worktree, 'architecture/discussions/platform'), { recursive: true });
    writeFileSync(actualPath, '# Worktree document');
    symlinkSync('/etc', join(worktree, 'outside'));
  });
  beforeEach(() => {
    original = vi.mocked(eventStore.getSession).getMockImplementation();
    vi.mocked(eventStore.getSession).mockImplementation((id) =>
      id === 'posted-artifact'
        ? ({ sessionId: id, cwd: worktree, wtId: 'posted-artifact' } as ReturnType<
            typeof eventStore.getSession
          >)
        : original!(id),
    );
  });
  afterEach(() => vi.mocked(eventStore.getSession).mockImplementation(original!));
  it('opens and downloads a missing main-repository link from its originating worktree', async () => {
    for (const endpoint of ['read', 'download']) {
      const res = await request(app)
        .get(`/api/files/${endpoint}`)
        .set('Cookie', authCookie)
        .query({ path: postedPath, sessionId: 'posted-artifact' });
      expect(res.status).toBe(200);
      if (endpoint === 'read')
        expect(res.body).toMatchObject({ path: actualPath, content: '# Worktree document' });
      else expect(res.text).toBe('# Worktree document');
    }
  });
  it('saves the resolved worktree file with the original-content guard', async () => {
    const res = await request(app).put('/api/files/write').set('Cookie', authCookie).send({
      path: postedPath,
      sessionId: 'posted-artifact',
      expectedContent: '# Worktree document',
      content: '# Updated worktree',
    });
    expect(res.status).toBe(200);
    expect(res.body.path).toBe(actualPath);
    expect(readFileSync(actualPath, 'utf8')).toBe('# Updated worktree');
    writeFileSync(actualPath, '# Worktree document');
  });
  it('resolves a configured secondary repository through the recorded worktree ID', async () => {
    const chat = await import('../chat.js');
    const getConfig = vi.mocked(chat.getRepoConfig);
    const originalConfig = getConfig.getMockImplementation()!;
    const secondary = join(TEST_REPO, 'secondary-repo');
    const secondaryWorktree = join(secondary, '.cursor', 'worktrees', 'posted-artifact');
    mkdirSync(join(secondaryWorktree, 'outputs'), { recursive: true });
    writeFileSync(join(secondaryWorktree, 'outputs/report.md'), '# Secondary artifact');
    getConfig.mockImplementation(() => ({ ...originalConfig(), repos: { secondary } }));
    try {
      const res = await request(app)
        .get('/api/files/read')
        .set('Cookie', authCookie)
        .query({ path: join(secondary, 'outputs/report.md'), sessionId: 'posted-artifact' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        path: join(secondaryWorktree, 'outputs/report.md'),
        content: '# Secondary artifact',
      });
      for (const dir of [join(secondaryWorktree, 'outputs'), secondaryWorktree]) {
        const listing = await request(app)
          .get('/api/files')
          .set('Cookie', authCookie)
          .query({ dir, sessionId: 'posted-artifact' });
        expect(listing.status).toBe(200);
        expect(listing.body).toMatchObject({ dir, root: secondaryWorktree });
      }
    } finally {
      getConfig.mockImplementation(originalConfig);
    }
  });
  it.each(['active', 'restarted'])(
    'resolves the recorded secondary worktree after resume (%s)',
    async (state) => {
      const chat = await import('../chat.js');
      const getConfig = vi.mocked(chat.getRepoConfig);
      const originalConfig = getConfig.getMockImplementation()!;
      const secondary = join(TEST_REPO, 'resumed-secondary');
      const target = join(secondary, '.claude', 'worktrees', 'resumed-id');
      mkdirSync(join(target, 'outputs'), { recursive: true });
      writeFileSync(join(target, 'outputs/report.md'), '# Resumed artifact');
      getConfig.mockImplementation(() => ({ ...originalConfig(), repos: { secondary } }));
      const findSession = vi.mocked(chat.registry.findBySessionId);
      const originalFind = findSession.getMockImplementation()!;
      const events = vi.mocked(eventStore.getLatestWorktreePath);
      const originalEvents = events.getMockImplementation();
      if (state === 'active')
        findSession.mockReturnValue({
          session: {
            worktreePaths: new Map([['secondary', { path: target, wtId: 'resumed-id' }]]),
          },
        } as ReturnType<typeof chat.registry.findBySessionId>);
      else events.mockReturnValue(target);
      try {
        const res = await request(app)
          .get('/api/files/read')
          .set('Cookie', authCookie)
          .query({ path: join(secondary, 'outputs/report.md'), sessionId: 'posted-artifact' });
        expect(res.status).toBe(200);
        expect(res.body.path).toBe(join(target, 'outputs/report.md'));
      } finally {
        getConfig.mockImplementation(originalConfig);
        findSession.mockImplementation(originalFind);
        if (originalEvents) events.mockImplementation(originalEvents);
        else events.mockReturnValue(null);
      }
    },
  );
  it('does not guess a worktree without conversation identity', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .set('Cookie', authCookie)
      .query({ path: postedPath });
    expect(res.status).toBe(404);
  });
  it('preserves an existing explicit repository file', async () => {
    writeFileSync(join(TEST_REPO, 'existing-main.md'), 'explicit main file');
    writeFileSync(join(worktree, 'existing-main.md'), 'other worktree bytes');
    const res = await request(app)
      .get('/api/files/read')
      .set('Cookie', authCookie)
      .query({ path: join(TEST_REPO, 'existing-main.md'), sessionId: 'posted-artifact' });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('explicit main file');
  });
  it('refuses a candidate escaping the worktree through a symlink', async () => {
    const res = await request(app)
      .get('/api/files/read')
      .set('Cookie', authCookie)
      .query({ path: join(TEST_REPO, 'outside/passwd'), sessionId: 'posted-artifact' });
    expect(res.status).toBe(404);
  });
});

it.each(['responses', 'claude-sdk', 'gemini', 'codex'])(
  'does not require Codex-only output attribution after cancelling a %s command',
  async (harness) => {
    const [queueAuthority, responsesQueue, vertexQueue, codex, responses] = await Promise.all([
      import('../owned-codex-queue-control.js'),
      import('../ordinary-local-responses-queue.js'),
      import('../ordinary-local-vertex-queue.js'),
      import('../codex-chat-session.js'),
      import('../responses-chat-session.js'),
    ]);
    const spies = [
      vi.spyOn(queueAuthority, 'assertOwnedCodexQueueControl').mockImplementation(() => {}),
      vi.spyOn(responsesQueue, 'cancelOwnedResponsesQueuedCommand').mockReturnValue('cancelled'),
      vi.spyOn(vertexQueue, 'cancelOwnedVertexQueuedCommand').mockReturnValue('cancelled'),
      vi.spyOn(codex, 'cancelCodexQueuedCommand').mockReturnValue('cancelled'),
      vi.spyOn(responses, 'getNativeResponsesStore').mockReturnValue({} as never),
      vi
        .spyOn(eventStore, 'getSessionRuntimeBinding')
        .mockReturnValue({ harness: { implementation: harness } } as never),
      vi.spyOn(eventStore, 'getSession').mockReturnValue({
        sessionId: 's1',
        accountBinding: { provider: harness === 'codex' ? 'openai-codex' : 'openai' },
      } as never),
    ];
    vi.mocked(eventStore.append).mockClear();
    try {
      await request(app)
        .post('/api/sessions/s1/codex-queue/waiting/cancel')
        .set('Cookie', authCookie)
        .expect(200);
      // Codex and Claude SDK rows can show "queued", so a cancelled one must say so.
      if (harness === 'codex' || harness === 'claude-sdk')
        expect(eventStore.append).toHaveBeenCalledWith('s1', 'ordinary_command_state', {
          messageId: 'waiting',
          commandState: 'cancelled',
        });
      else
        expect(eventStore.append).not.toHaveBeenCalledWith(
          's1',
          'ordinary_command_state',
          expect.anything(),
        );
    } finally {
      for (const spy of spies.reverse()) spy.mockRestore();
    }
  },
);
