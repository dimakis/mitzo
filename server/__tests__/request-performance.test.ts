import { EventEmitter } from 'node:events';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
const span = vi.hoisted(() => ({ setAttribute: vi.fn(), setStatus: vi.fn(), end: vi.fn() }));
const startSpan = vi.hoisted(() => vi.fn());
vi.mock('../tracing.js', () => ({ tracer: { startSpan } }));
import {
  clientAttribution,
  requestPerformance,
  mountObservedRouter,
} from '../request-performance.js';
import {
  invalidateWorkspaceChecks,
  reuseWorkspaceCheck,
  withWorkspaceCheckScope,
} from '../workspace-check-scope.js';
import { tallyPhysicalWorkspaceCheck } from '../workspace-check-tally.js';

describe('workspace checks per request', () => {
  const slowClock = () => {
    let t = 0;
    return () => (t += 1000);
  };
  it('logs physical and reused workspace checks made while serving a slow request', async () => {
    vi.clearAllMocks();
    startSpan.mockReturnValue(span);
    const warn = vi.fn();
    const app = express();
    app.use(requestPerformance(warn, slowClock()));
    app.use(express.json());
    const owner = {};
    const physical = () => tallyPhysicalWorkspaceCheck(async () => {});
    app.post('/api/telos/work/roles/ordinary/setup-reviewed', async (_req, res) => {
      const signal = new AbortController().signal;
      await physical();
      // Outside any request scope a reusable check is never reused.
      await reuseWorkspaceCheck(owner, '/work', { id: 1 }, signal, physical);
      await withWorkspaceCheckScope(async () => {
        // One physical check, then one reuse.
        await reuseWorkspaceCheck(owner, '/work', { id: 1 }, signal, physical);
        await reuseWorkspaceCheck(owner, '/work', { id: 1 }, signal, physical);
        // An invalidation voids reuse: the same target is checked again.
        invalidateWorkspaceChecks();
        await reuseWorkspaceCheck(owner, '/work', { id: 1 }, signal, physical);
      });
      res.json({ ok: true });
    });
    await request(app)
      .post('/api/telos/work/roles/ordinary/setup-reviewed')
      .send({ private: 'body' })
      .expect(200);
    expect(warn).toHaveBeenCalledWith(
      'Slow API request',
      expect.objectContaining({
        route: '/api/telos/work/roles/ordinary/setup-reviewed',
        workspaceChecks: 4,
        workspaceCheckMs: expect.any(Number),
        workspaceCheckWallMs: expect.any(Number),
        workspaceChecksReused: 1,
        workspaceChecksUnscoped: 1,
        workspaceChecksVoided: 1,
      }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.workspaceChecks', 4);
  });
  it('adds no workspace-check fields when a request made no checks, and isolates requests', async () => {
    vi.clearAllMocks();
    startSpan.mockReturnValue(span);
    const warn = vi.fn();
    const app = express();
    app.use(requestPerformance(warn, slowClock()));
    app.get('/api/checked', async (_req, res) => {
      await tallyPhysicalWorkspaceCheck(async () => {});
      res.sendStatus(200);
    });
    app.get('/api/unchecked', (_req, res) => {
      res.sendStatus(200);
    });
    await Promise.all([
      request(app).get('/api/checked').expect(200),
      request(app).get('/api/unchecked').expect(200),
    ]);
    const fields = (route: string) =>
      warn.mock.calls.find(([, f]) => f.route === route)![1] as Record<string, unknown>;
    expect(fields('/api/checked')).toMatchObject({ workspaceChecks: 1, workspaceChecksReused: 0 });
    expect(fields('/api/unchecked')).not.toHaveProperty('workspaceChecks');
  });
});

function setup(path = '/api/sessions/private-id/messages?token=secret') {
  vi.clearAllMocks();
  startSpan.mockReturnValue(span);
  let now = 0;
  const warn = vi.fn();
  const req = {
    path,
    method: 'GET',
    headers: {},
    route: { path: '/api/sessions/:id/messages' },
  } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableFinished: true,
    getHeader: vi.fn(),
  }) as unknown as Response;
  const next = vi.fn();
  requestPerformance(warn, () => now)(req, res, next);
  return {
    req,
    res,
    next,
    warn,
    advance: (ms: number) => {
      now = ms;
    },
  };
}

describe('shared API performance evidence', () => {
  it('records handler lifetime with normalized route, no session ids or query values', () => {
    const { res, warn, next, advance } = setup();
    expect(next).toHaveBeenCalledOnce();
    advance(1500);
    res.emit('finish');
    res.emit('close');
    expect(span.end).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      'Slow API request',
      expect.objectContaining({
        durationMs: 1500,
        route: '/api/sessions/:id/messages',
        status: 200,
      }),
    );
    expect(
      JSON.stringify([startSpan.mock.calls, span.setAttribute.mock.calls, warn.mock.calls]),
    ).not.toMatch(/private-id|secret/);
  });
  it('records fast server errors and aborted requests', () => {
    const { res, warn } = setup();
    res.statusCode = 503;
    res.emit('finish');
    expect(warn).toHaveBeenCalledWith(
      'API request failed',
      expect.objectContaining({ status: 503 }),
    );
    expect(span.setStatus).toHaveBeenCalled();
  });
  it('does not recursively trace telemetry exports', () => {
    const { next, res } = setup('/api/telemetry/v1/traces');
    res.emit('finish');
    expect(next).toHaveBeenCalledOnce();
    expect(startSpan).not.toHaveBeenCalled();
  });
  it('does not label long-lived SSE as a slow request', () => {
    const { res, advance, warn } = setup('/api/notifications/events');
    vi.mocked(res.getHeader).mockReturnValue('text/event-stream');
    advance(120000);
    res.emit('close');
    expect(warn).not.toHaveBeenCalled();
    expect(span.end).toHaveBeenCalledOnce();
  });
});

it('attributes mounted handlers to declared templates without exposing URL parameters', async () => {
  vi.clearAllMocks();
  startSpan.mockReturnValue(span);
  const app = express();
  app.use(requestPerformance(vi.fn()));
  const router = express.Router();
  router.get('/', async (_req, res) => {
    await Promise.resolve();
    res.json({ ok: true });
  });
  mountObservedRouter(app, '/api/accounts/:account/sessions', router);
  await request(app).get('/api/accounts/private-account/sessions?token=secret').expect(200);
  expect(span.setAttribute).toHaveBeenCalledWith('http.route', '/');
  expect(span.setAttribute).toHaveBeenCalledWith(
    'http.router.mount',
    '/api/accounts/:account/sessions',
  );
  expect(JSON.stringify([startSpan.mock.calls, span.setAttribute.mock.calls])).not.toMatch(
    /private-account|secret/,
  );
});
it('preserves authentication ordering and clears mount labels on router fallthrough', async () => {
  vi.clearAllMocks();
  startSpan.mockReturnValue(span);
  const app = express();
  app.use(requestPerformance(vi.fn()));
  const handler = vi.fn((_req: Request, res: Response) => {
    res.sendStatus(200);
  });
  mountObservedRouter(
    app,
    '/api/protected',
    (_req, res) => {
      res.sendStatus(401);
    },
    handler,
  );
  await request(app).get('/api/protected').expect(401);
  expect(handler).not.toHaveBeenCalled();
  expect(span.setAttribute).toHaveBeenCalledWith('http.router.mount', '/api/protected');
  span.setAttribute.mockClear();
  mountObservedRouter(app, '/api/empty', express.Router());
  app.get('/api/empty/fallback', (_req, res) => {
    res.sendStatus(200);
  });
  await request(app).get('/api/empty/fallback').expect(200);
  expect(span.setAttribute).not.toHaveBeenCalledWith('http.router.mount', expect.anything());
});

describe('client attribution on request spans', () => {
  const boot = '0123456789abcdef';
  it('reads platform, build and boot id from the client header, else a native origin', () => {
    expect(clientAttribution(`ios;6c34e38e19f0;${boot}`, 'capacitor://localhost')).toEqual({
      platform: 'ios',
      platformSource: 'header',
      build: '6c34e38e19f0',
      bootId: boot,
    });
    expect(clientAttribution(`web;unknown;${boot}`, undefined)).toMatchObject({
      platform: 'web',
      build: 'unknown',
    });
    // An older native bundle sends no header: its WebView origin still says iOS.
    expect(clientAttribution(undefined, 'capacitor://localhost')).toEqual({
      platform: 'ios',
      platformSource: 'origin',
    });
    expect(clientAttribution(undefined, 'https://localhost')?.platform).toBe('android');
    for (const header of [
      'ios;6c34e38e19f0',
      `desktop;6c34e38e19f0;${boot}`,
      `ios;NOT-A-SHA;${boot}`,
      'ios;6c34e38e19f0;0123',
      `ios;6c34e38e19f0;${boot};extra`,
    ])
      expect(clientAttribution(header, undefined)).toBeNull();
    for (const origin of ['https://evil.example.com', 'constructor', '__proto__', 'toString'])
      expect(clientAttribution(undefined, origin)).toBeNull();
  });

  it('labels the span and a slow-request warning with the client and the full route', async () => {
    vi.clearAllMocks();
    startSpan.mockReturnValue(span);
    const warn = vi.fn();
    const app = express();
    let t = 0;
    app.use(requestPerformance(warn, () => (t += 1000)));
    const seats = express.Router();
    seats.get('/:id/needs-you', (_req, res) => {
      res.json({});
    });
    mountObservedRouter(app, '/api/seats', seats);
    await request(app)
      .get('/api/seats/mitzo/needs-you?scope=all')
      .set('X-Mitzo-Client', `ios;6c34e38e19f0;${boot}`)
      .expect(200);
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.client.platform', 'ios');
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.client.platform_source', 'header');
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.client.build', '6c34e38e19f0');
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.client.boot_id', boot);
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.route', '/api/seats/:id/needs-you');
    expect(warn).toHaveBeenCalledWith(
      'Slow API request',
      expect.objectContaining({
        route: '/:id/needs-you',
        fullRoute: '/api/seats/:id/needs-you',
        platform: 'ios',
        platformSource: 'header',
        clientBuild: '6c34e38e19f0',
        bootId: boot,
      }),
    );
    // Neither the seat id nor the query value is recorded.
    expect(JSON.stringify([span.setAttribute.mock.calls, warn.mock.calls])).not.toMatch(
      /mitzo\/needs|scope=all/,
    );
  });

  it('adds no client fields for an unattributed same-origin request', async () => {
    vi.clearAllMocks();
    startSpan.mockReturnValue(span);
    const app = express();
    app.use(requestPerformance(vi.fn()));
    app.get('/api/version', (_req, res) => {
      res.json({});
    });
    await request(app).get('/api/version').set('X-Mitzo-Client', 'free text').expect(200);
    const names = span.setAttribute.mock.calls.map(([name]) => name);
    expect(names.filter((name) => String(name).startsWith('mitzo.client.'))).toEqual([]);
    expect(span.setAttribute).toHaveBeenCalledWith('mitzo.route', '/api/version');
  });
});
