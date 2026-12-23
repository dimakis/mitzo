import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MitzoApiClient } from '../src/api-client.js';
import type { ApiFetch } from '../src/api-client.js';

function mockFetch(data: unknown = {}, text?: string): ApiFetch {
  return vi.fn().mockResolvedValue({
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(text ?? JSON.stringify(data)),
    ok: true,
  });
}

describe('MitzoApiClient', () => {
  let fetchFn: ReturnType<typeof vi.fn>;
  let client: MitzoApiClient;

  beforeEach(() => {
    fetchFn = mockFetch() as ReturnType<typeof vi.fn>;
    client = new MitzoApiClient(fetchFn);
  });

  // ── Auth ─────────────────────────────────────────────────────────────────

  it('checkAuth calls /api/auth/check', async () => {
    await client.checkAuth();
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/auth/check',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('login sends passphrase', async () => {
    await client.login('secret');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/auth/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ passphrase: 'secret' }),
      }),
    );
  });

  // ── Sessions ─────────────────────────────────────────────────────────────

  it('listSessions without offset', async () => {
    await client.listSessions();
    expect(fetchFn).toHaveBeenCalledWith('/api/sessions', expect.any(Object));
  });

  it('listSessions with offset', async () => {
    await client.listSessions(10);
    expect(fetchFn).toHaveBeenCalledWith('/api/sessions?offset=10', expect.any(Object));
  });

  it('getSessionMessages with abort signal', async () => {
    const controller = new AbortController();
    await client.getSessionMessages('sid-1', controller.signal);
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/sessions/sid-1/messages',
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it('accepts transcript currents with colliding provider IDs in distinct seats', async () => {
    const provenance = (seatId: string) => ({
      seatId,
      membershipGeneration: 1,
      configRevision: 1,
      accountProfileRevision: 'account-1',
      seatProfileRevision: 'profile-1',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'domain-1',
      isolationDomainRevision: 1,
    });
    const body = {
      cursor: 2,
      messages: [],
      current: null,
      currents: ['architect', 'reviewer'].map((seatId) => ({
        messageId: 'same-provider-id',
        blocks: [],
        symposiumProvenance: provenance(seatId),
      })),
    };
    const api = new MitzoApiClient(mockFetch(body));
    await expect(api.getSessionTranscript('session')).resolves.toMatchObject(body);
  });

  it('deleteSession sends DELETE', async () => {
    await client.deleteSession('sid-1');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/sessions/sid-1',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('renameSession sends PUT with title', async () => {
    await client.renameSession('sid-1', 'New Name');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/sessions/sid-1/rename',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ title: 'New Name' }),
      }),
    );
  });

  // ── Tasks ────────────────────────────────────────────────────────────────

  it('createTask sends POST with body', async () => {
    await client.createTask({ title: 'Test task' });
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/tasks',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ title: 'Test task' }),
      }),
    );
  });

  it('updateTask sends PATCH', async () => {
    await client.updateTask('t1', { title: 'Updated' });
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/tasks/t1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ title: 'Updated' }),
      }),
    );
  });

  it('approveTask sends POST', async () => {
    await client.approveTask('t1');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/tasks/t1/approve',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('rejectTask sends feedback', async () => {
    await client.rejectTask('t1', 'Not good enough');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/tasks/t1/reject',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ feedback: 'Not good enough' }),
      }),
    );
  });

  it('startLoop sends goalId and specMode', async () => {
    await client.startLoop('g1', true);
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/loop/start',
      expect.objectContaining({
        body: JSON.stringify({ goalId: 'g1', specMode: true }),
      }),
    );
  });

  it('startLoop sends an explicitly selected chat session', async () => {
    await client.startLoop('g1', true, 'selected-session');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/loop/start',
      expect.objectContaining({
        body: JSON.stringify({ goalId: 'g1', specMode: true, sessionId: 'selected-session' }),
      }),
    );
  });

  // ── Todos ────────────────────────────────────────────────────────────────

  it('getTodos without profile', async () => {
    await client.getTodos();
    expect(fetchFn).toHaveBeenCalledWith('/api/todos', expect.any(Object));
  });

  it('getTodos with profile', async () => {
    await client.getTodos('work');
    expect(fetchFn).toHaveBeenCalledWith('/api/todos?profile=work', expect.any(Object));
  });

  it('createTodo sends summary, profile, parentId', async () => {
    await client.createTodo('Fix bug', 'work', 'parent-1');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/todos',
      expect.objectContaining({
        body: JSON.stringify({ summary: 'Fix bug', profile: 'work', parentId: 'parent-1' }),
      }),
    );
  });

  it('createTodoOutcome sends the structured contract', async () => {
    const input = {
      summary: 'Ship searchable outcomes',
      intent: 'People understand durable work in ten seconds.',
      rationale: 'Progress logs currently obscure intent.',
      acceptanceCriteria: ['Search matches outcome and context'],
      milestones: ['Add the structured contract'],
      profile: 'work',
      idempotencyKey: 'session-1:message-7',
    };
    await client.createTodoOutcome(input);
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/todos/outcomes',
      expect.objectContaining({ body: JSON.stringify(input) }),
    );
  });

  it('todoAction sends action and optional days', async () => {
    await client.todoAction('td-1', 'snooze', 3);
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/todos/td-1/action',
      expect.objectContaining({
        body: JSON.stringify({ action: 'snooze', days: 3 }),
      }),
    );
  });

  // ── Calendar ─────────────────────────────────────────────────────────────

  it('getCalendar passes date and days params', async () => {
    await client.getCalendar('2026-04-16', 7);
    expect(fetchFn).toHaveBeenCalledWith(
      expect.stringContaining('/api/calendar?'),
      expect.any(Object),
    );
    const url = fetchFn.mock.calls[0][0] as string;
    expect(url).toContain('date=2026-04-16');
    expect(url).toContain('days=7');
  });

  // ── Inbox ────────────────────────────────────────────────────────────────

  it('getInbox calls /api/inbox', async () => {
    await client.getInbox();
    expect(fetchFn).toHaveBeenCalledWith('/api/inbox', expect.any(Object));
  });

  it('approveInboxItem sends POST', async () => {
    await client.approveInboxItem('item.md');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/inbox/item.md/approve',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('deleteInboxItem sends DELETE', async () => {
    await client.deleteInboxItem('item.md');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/inbox/item.md',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  // ── Skills ───────────────────────────────────────────────────────────────

  it('getSkills without cwd', async () => {
    await client.getSkills();
    expect(fetchFn).toHaveBeenCalledWith('/api/skills', expect.any(Object));
  });

  it('getSkills with cwd', async () => {
    await client.getSkills('/tmp/project');
    expect(fetchFn).toHaveBeenCalledWith('/api/skills?cwd=%2Ftmp%2Fproject', expect.any(Object));
  });

  // ── Files ────────────────────────────────────────────────────────────────

  it('listDirectory with root param', async () => {
    await client.listDirectory('/src', '/project');
    const url = fetchFn.mock.calls[0][0] as string;
    expect(url).toContain('dir=%2Fsrc');
    expect(url).toContain('root=%2Fproject');
  });

  it('writeFile sends path and content', async () => {
    await client.writeFile('/tmp/test.ts', 'console.log("hi")', 'original');
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/files/write',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          path: '/tmp/test.ts',
          content: 'console.log("hi")',
          expectedContent: 'original',
        }),
      }),
    );
  });

  // ── Error handling ──────────────────────────────────────────────────────

  it('throws on non-ok response', async () => {
    const errorFetch: ApiFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: () => Promise.resolve('Session not found'),
      json: () => Promise.resolve({ error: 'Session not found' }),
    });
    const errorClient = new MitzoApiClient(errorFetch);
    await expect(errorClient.getSessionMessages('bad-id')).rejects.toThrow(
      'API 404: Session not found',
    );
  });

  it('throws on 500 with empty body', async () => {
    const errorFetch: ApiFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: () => Promise.resolve(''),
      json: () => Promise.resolve({}),
    });
    const errorClient = new MitzoApiClient(errorFetch);
    await expect(errorClient.checkAuth()).rejects.toThrow('API 500: Internal Server Error');
  });
});

describe('transcript read deadlines', () => {
  it.each(['open', 'reconnect'] as const)(
    'bounds a stalled %s response body even when abort is ignored',
    async (kind) => {
      vi.useFakeTimers();
      try {
        let receivedSignal: AbortSignal | undefined;
        const fetch = vi.fn((_url: string, init?: RequestInit) => {
          receivedSignal = init?.signal ?? undefined;
          return Promise.resolve({
            ok: true,
            json: () => new Promise(() => {}),
          } as unknown as Response);
        });
        const api = new MitzoApiClient(fetch);
        let failure: unknown;
        const read =
          kind === 'open' ? api.getSessionTranscript('s') : api.getReconnectTranscript('s', 9);
        void read.catch((error) => {
          failure = error;
        });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain('timed out');
        expect(receivedSignal?.aborted).toBe(true);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('settles caller cancellation even when the transport ignores abort', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(() => new Promise<Response>(() => {}));
      const api = new MitzoApiClient(fetch);
      const controller = new AbortController();
      let failure: unknown;
      void api.getSessionTranscript('s', controller.signal).catch((error) => {
        failure = error;
      });
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect((failure as Error)?.name).toBe('AbortError');
      expect(vi.getTimerCount()).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up the deadline and caller listener after a successful read', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      let receivedSignal: AbortSignal | undefined;
      const api = new MitzoApiClient(
        vi.fn(async (_url: string, init?: RequestInit) => {
          receivedSignal = init?.signal ?? undefined;
          return Response.json({ messages: [], current: null, cursor: 9 });
        }),
      );
      await expect(api.getSessionTranscript('s', controller.signal)).resolves.toMatchObject({
        cursor: 9,
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      controller.abort();
      expect(receivedSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Tool Library status', () => {
  const missing = {
    live: true,
    retrying: false,
    unavailable: [{ server: 'jira', stage: 'connect', reason: 'timeout' }],
  };

  it('reads a chat’s status and drops malformed sources', async () => {
    const fetchFn = mockFetch({
      ...missing,
      unavailable: [...missing.unavailable, { server: 'x', stage: 'exec', reason: 'timeout' }],
    });
    await expect(new MitzoApiClient(fetchFn).getToolLibraryStatus('chat/one')).resolves.toEqual(
      missing,
    );
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/sessions/chat%2Fone/tool-library',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('rejects an invalid status instead of reporting a healthy chat', async () => {
    await expect(
      new MitzoApiClient(mockFetch({ unavailable: [] })).getToolLibraryStatus('chat'),
    ).rejects.toThrow('Invalid Tool Library status');
  });

  it('retries only through POST and keeps a refusal’s status and explanation', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({
          code: 'tool_library_retry_failed',
          error: 'The missing tools could not be loaded.',
          status: missing,
        }),
    });
    await expect(new MitzoApiClient(fetchFn).retryToolLibrary('chat')).resolves.toEqual({
      ok: false,
      status: missing,
      error: 'The missing tools could not be loaded.',
    });
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/sessions/chat/tool-library/retry',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });
});
