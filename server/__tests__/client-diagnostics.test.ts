import { describe, expect, it, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => log }));

import {
  CLIENT_BUILD_HEADER,
  clientBuildHeader,
  createClientDiagnosticsRouter,
  frontendBuildId,
} from '../client-diagnostics.js';

const build = { sha: 'a'.repeat(40), builtAt: '2026-11-30T10:00:00.000Z' };
const context = { build, platform: 'ios', route: 'chat', uptimeMs: 1830 };

function app(limit?: number) {
  const server = express();
  server.use((req, res, next) => {
    res.locals.authSession = { id: req.header('x-test-login') ?? 'login-a' };
    next();
  });
  server.use('/api/telemetry/client', createClientDiagnosticsRouter({ maxEventsPerMinute: limit }));
  return server;
}

beforeEach(() => vi.clearAllMocks());

describe('client boot milestones', () => {
  const milestones = {
    js_start: 210,
    auth: 640,
    chats: 1180,
    seats: 2950,
    needs_you: null,
    usable: 1240,
  };
  it('logs one cold boot with each milestone and its boot id', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({
        kind: 'boot_milestones',
        ...context,
        route: '',
        bootId: '0123456789abcdef',
        complete: true,
        startRoute: '',
        milestones,
      })
      .expect(204);
    expect(log.info).toHaveBeenCalledWith('Client boot milestones', {
      code: 'client_boot_milestones',
      complete: true,
      startRoute: '',
      jsStartMs: 210,
      authMs: 640,
      chatsMs: 1180,
      seatsMs: 2950,
      needsYouMs: null,
      usableMs: 1240,
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: '',
      uptimeMs: 1830,
      bootId: '0123456789abcdef',
    });
  });

  it('refuses unknown milestones, unbounded times, malformed boot ids and routes', async () => {
    for (const body of [
      { milestones: { ...milestones, extra: 1 } },
      { milestones: { ...milestones, auth: -1 } },
      { milestones: { ...milestones, auth: 4_000_000 } },
      { milestones, bootId: 'not-a-boot-id' },
      { milestones, startRoute: 'chat/abc-session' },
      { milestones, startRoute: undefined },
    ])
      await request(app())
        .post('/api/telemetry/client/events')
        .send({ kind: 'boot_milestones', ...context, complete: false, startRoute: 'chat', ...body })
        .expect(400);
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe('client diagnostics beacon', () => {
  it('logs each client boot with its build so a black screen can be tied to a bundle', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ kind: 'boot', ...context })
      .expect(204);
    expect(log.info).toHaveBeenCalledWith('Client booted', {
      code: 'client_boot',
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: 'chat',
      uptimeMs: 1830,
    });
  });

  it('logs a failed required read with its name, stage and structure, refusing identifiers', async () => {
    const event = {
      kind: 'read_failed',
      ...context,
      read: 'session_metadata',
      code: 'runtime_session_metadata_unavailable',
      stage: 'schema',
      errorName: 'ZodError',
      issues: [{ code: 'invalid_type', path: 'runtimeBinding.account' }],
    };
    await request(app()).post('/api/telemetry/client/events').send(event).expect(204);
    expect(log.warn).toHaveBeenCalledWith('Client could not complete a required read', {
      code: 'client_read_failed',
      readCode: 'runtime_session_metadata_unavailable',
      read: 'session_metadata',
      stage: 'schema',
      errorName: 'ZodError',
      issues: [{ code: 'invalid_type', path: 'runtimeBinding.account' }],
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: 'chat',
      uptimeMs: 1830,
    });
    // A read name carrying a path or identifier, or an unknown field, is refused.
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ ...event, read: 'sessions/169cb61c/meta' })
      .expect(400);
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ ...event, sessionId: 'private' })
      .expect(400);
  });

  it('logs client errors with a stable code and no message content or query strings', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({
        kind: 'error',
        ...context,
        source: 'unhandled_rejection',
        errorName: 'TypeError',
        message: 'private chat text',
        frames: ['at render (capacitor://localhost/assets/index-abc.js?token=secret:1:2345)'],
      })
      .expect(204);
    expect(log.warn).toHaveBeenCalledWith('Client error reported', {
      code: 'client_error_reported',
      source: 'unhandled_rejection',
      errorName: 'TypeError',
      frames: ['at render (capacitor://localhost/assets/index-abc.js:1:2345)'],
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: 'chat',
      uptimeMs: 1830,
    });
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/private chat text|secret/);
  });

  it('logs a replaced chat stream with its stable reason and nothing else', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({
        kind: 'transport_reset',
        ...context,
        reason: 'liveness_probe_timeout',
        watchedSessions: 2,
        sessionId: 'private-session',
      })
      .expect(204);
    expect(log.info).toHaveBeenCalledWith('Client chat stream reset', {
      code: 'client_transport_reset',
      reason: 'liveness_probe_timeout',
      watchedSessions: 2,
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: 'chat',
      uptimeMs: 1830,
    });
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('private-session');
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ kind: 'transport_reset', ...context, reason: 'free text', watchedSessions: 1 })
      .expect(400);
  });

  it('logs a native app that could not read its update status, with the reason only', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ kind: 'build_status_unavailable', ...context, reason: 'http', httpStatus: 503 })
      .expect(204);
    expect(log.warn).toHaveBeenCalledWith('Client could not read its app update status', {
      code: 'native_build_status_unavailable',
      reason: 'http',
      httpStatus: 503,
      clientBuild: build.sha,
      clientBuiltAt: build.builtAt,
      platform: 'ios',
      route: 'chat',
      uptimeMs: 1830,
    });
    await request(app())
      .post('/api/telemetry/client/events')
      .send({
        kind: 'build_status_unavailable',
        ...context,
        reason: 'http',
        httpStatus: 503,
        message: 'x',
      })
      .expect(400);
  });

  it('rejects malformed or oversized reports without logging them', async () => {
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ kind: 'error', ...context, source: 'window_error', errorName: 'x y <script>' })
      .expect(400);
    await request(app())
      .post('/api/telemetry/client/events')
      .send({ kind: 'boot', ...context, route: 'x'.repeat(40_000) })
      .expect(413);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('bounds a reporting loop instead of flooding the logs', async () => {
    const server = app(2);
    for (const status of [204, 204, 429, 429])
      await request(server)
        .post('/api/telemetry/client/events')
        .send({ kind: 'boot', ...context })
        .expect(status);
    expect(log.info).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('Client diagnostics rate limited', {
      code: 'client_diagnostics_rate_limited',
    });
    // Another device's boot evidence is not lost to one client's error loop.
    await request(server)
      .post('/api/telemetry/client/events')
      .set('x-test-login', 'login-b')
      .send({ kind: 'boot', ...context })
      .expect(204);
    expect(log.info).toHaveBeenCalledTimes(3);
  });

  const unreadable = {
    kind: 'response_invalid',
    ...context,
    apiRoute: '/api/session-collaborations/00000000-0000-4000-8000-000000000001/conversation',
    issues: [{ code: 'unrecognized_keys', path: '', keys: ['seatOrder'] }],
    clientBundle: 'index-OLD00000',
    serverBundle: 'index-NEW00000',
  };

  it('logs an unreadable server response with both bundles so release skew is visible', async () => {
    await request(app()).post('/api/telemetry/client/events').send(unreadable).expect(204);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Client could not read a server response',
      expect.objectContaining({
        code: 'client_response_invalid',
        apiRoute: unreadable.apiRoute,
        issues: unreadable.issues,
        clientBundle: 'index-OLD00000',
        serverBundle: 'index-NEW00000',
        bundleSkew: true,
        clientBuild: build.sha,
        platform: 'ios',
      }),
    );
  });

  it.each([
    ['unknown fields', { ...unreadable, payload: 'PRIVATE' }],
    ['non-API route', { ...unreadable, apiRoute: 'https://example.com/' }],
    ['query strings', { ...unreadable, apiRoute: '/api/example?token=secret' }],
    ['unbounded issues', { ...unreadable, issues: Array(11).fill(unreadable.issues[0]) }],
    ['issue values', { ...unreadable, issues: [{ ...unreadable.issues[0], received: 'PRIVATE' }] }],
  ])('rejects an unreadable-response report with %s without logging', async (_label, body) => {
    await request(app()).post('/api/telemetry/client/events').send(body).expect(400);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('served frontend bundle identity', () => {
  it('identifies the served frontend by its content-hashed entry chunk', () => {
    expect(
      frontendBuildId(
        '<head><script type="module" crossorigin src="/assets/index-BBpSwbV1.js"></script>' +
          '<link rel="modulepreload" crossorigin href="/assets/react-DbKWc82H.js"></head>',
      ),
    ).toBe('index-BBpSwbV1');
    // Unbuilt development HTML has no content-addressed entry to compare.
    expect(frontendBuildId('<script type="module" src="/src/main.tsx"></script>')).toBeNull();
  });

  it('labels responses with the served bundle only when one is built', async () => {
    const labelled = express();
    labelled.use(clientBuildHeader(() => 'index-BBpSwbV1'));
    labelled.get('/api/ping', (_req, res) => res.json({}));
    const response = await request(labelled).get('/api/ping');
    expect(response.headers[CLIENT_BUILD_HEADER.toLowerCase()]).toBe('index-BBpSwbV1');

    const unbuilt = express();
    unbuilt.use(clientBuildHeader(() => null));
    unbuilt.get('/api/ping', (_req, res) => res.json({}));
    expect((await request(unbuilt).get('/api/ping')).headers).not.toHaveProperty(
      CLIENT_BUILD_HEADER.toLowerCase(),
    );
  });
});
