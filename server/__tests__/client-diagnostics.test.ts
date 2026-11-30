import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  CLIENT_BUILD_HEADER,
  clientBuildHeader,
  createClientDiagnosticsRouter,
  frontendBuildId,
} from '../client-diagnostics.js';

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

it('labels API responses with the served build and exposes it to native clients', async () => {
  const app = express();
  app.use(clientBuildHeader(() => 'index-BBpSwbV1'));
  app.get('/api/ping', (_req, res) => res.json({}));
  const response = await request(app).get('/api/ping');
  expect(response.headers[CLIENT_BUILD_HEADER.toLowerCase()]).toBe('index-BBpSwbV1');

  const unbuilt = express();
  unbuilt.use(clientBuildHeader(() => null));
  unbuilt.get('/api/ping', (_req, res) => res.json({}));
  expect((await request(unbuilt).get('/api/ping')).headers).not.toHaveProperty(
    CLIENT_BUILD_HEADER.toLowerCase(),
  );
});

const report = {
  code: 'response_validation_failed',
  stage: 'response_parse',
  route: '/api/session-collaborations/00000000-0000-4000-8000-000000000001/conversation',
  issues: [{ code: 'unrecognized_keys', path: '', keys: ['seatOrder'] }],
  clientBuild: 'index-OLD00000',
  serverBuild: 'index-NEW00000',
  platform: 'ios',
};

function app() {
  const log = { warn: vi.fn() };
  const server = express();
  server.use(express.json());
  server.use('/api/client-diagnostics', createClientDiagnosticsRouter(log));
  return { server, log };
}

it('records a structured client response failure in the server log', async () => {
  const { server, log } = app();
  await request(server).post('/api/client-diagnostics').send(report).expect(204);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(
    'Client could not read a server response',
    expect.objectContaining({ ...report, buildSkew: true }),
  );
});

it.each([
  ['unknown fields', { ...report, payload: 'PRIVATE' }],
  ['non-API route', { ...report, route: 'https://example.com/' }],
  ['unbounded issues', { ...report, issues: Array(11).fill(report.issues[0]) }],
  ['issue values', { ...report, issues: [{ ...report.issues[0], received: 'PRIVATE' }] }],
])('rejects %s without logging', async (_label, body) => {
  const { server, log } = app();
  await request(server).post('/api/client-diagnostics').send(body).expect(400);
  expect(log.warn).not.toHaveBeenCalled();
});
