import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConnectionStore } from '../connections-store.js';
import { RevisionConflictError } from '../connections-store.js';
import { ConnectionCreationFailed } from '../connections-service.js';
import { createConnectionsRouter } from '../connections-router.js';
vi.mock('../auth.js', () => ({ verifyPassphrase: (value: string) => value === 'correct' }));
const routerLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) =>
      module === 'connections-router' ? routerLog : actual.createLogger(module),
  };
});
describe('connections router', () => {
  it('requires an operator browser session and fresh reauthorization for advanced custom create and rotate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connections-router-'));
    const store = new ConnectionStore(join(dir, 'db'));
    const created = store.create({
      ownerId: 'operator',
      templateId: 'custom-rest-readonly',
      templateVersion: 1,
      label: 'Inventory API',
      endpoint: 'https://api.example.com',
      publicConfig: {
        endpoint: 'https://api.example.com',
        port: '443',
        protocol: 'rest',
        methods: ['GET'],
        paths: ['/v1/items'],
        credentialStyle: 'bearer-token',
        credentialLocation: 'header',
        credentialName: 'authorization',
        binaries: ['curl'],
        attachmentMode: 'on-demand',
        dnsPin: ['1.1.1.1'],
      },
      gatewayProviderName: 'mitzo-conn-12345678',
      desiredAccountIds: ['work'],
    });
    const connection = store.transition(
      created.id,
      created.revision,
      { status: 'active', gatewayProviderId: 'provider-1', verifiedAt: Date.now() },
      { operation: 'provision', outcome: 'success', actor: 'operator' },
    );
    const service = {
      createAndProvision: vi.fn().mockResolvedValue(connection),
      rotate: vi.fn().mockResolvedValue(connection),
      supportsTemplate: vi.fn(
        (templateId: string, version: number) =>
          templateId === 'custom-rest-readonly' && version === 1,
      ),
    };
    const app = express();
    app.use((req, res, next) => {
      if (req.header('x-browser') === 'yes')
        res.locals.authSession = {
          id: 'custom-operator-session',
          expiresAt: req.header('x-expired') === 'yes' ? Date.now() - 1 : Date.now() + 60_000,
        };
      next();
    });
    app.use(
      '/api/connections',
      createConnectionsRouter({
        store,
        service: service as never,
        eligibleAccounts: () => ['work'],
        gateway: 'openshell',
        workspace: 'default',
        legacyProviders: async () => [],
      }),
    );
    const body = {
      templateId: 'custom-rest-readonly',
      templateVersion: 1,
      label: 'Inventory API',
      fields: {
        endpoint: 'https://api.example.com',
        port: '443',
        protocol: 'rest',
        methods: ['GET'],
        paths: ['/v1/items'],
        credentialStyle: 'bearer-token',
        credentialLocation: 'header',
        credentialName: 'authorization',
        binaries: ['curl'],
        attachmentMode: 'on-demand',
      },
      credentials: { token: 'SENTINEL_CUSTOM_SECRET' },
      accountIds: ['work'],
    };
    expect((await request(app).post('/api/connections').send(body)).status).toBe(401);
    expect(
      (await request(app).post('/api/connections').set('x-browser', 'yes').send(body)).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/connections/${connection.id}/rotate`)
          .set('x-browser', 'yes')
          .send({
            csrf: 'x'.repeat(32),
            revision: connection.revision,
            credentials: { token: 'SENTINEL_ROTATE' },
          })
      ).status,
    ).toBe(403);
    expect(service.createAndProvision).not.toHaveBeenCalled();
    expect(service.rotate).not.toHaveBeenCalled();

    const reauthorized = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .send({ passphrase: 'correct' });
    const csrf = reauthorized.body.csrf;
    expect(
      (
        await request(app)
          .post('/api/connections')
          .set('x-browser', 'yes')
          .set('x-csrf-token', csrf)
          .send(body)
      ).status,
    ).toBe(201);
    expect(service.createAndProvision).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: 'custom-rest-readonly', fields: body.fields }),
      body.credentials,
      expect.anything(),
    );
    expect(
      (
        await request(app)
          .post(`/api/connections/${connection.id}/rotate`)
          .set('x-browser', 'yes')
          .send({ csrf, revision: connection.revision, credentials: { token: 'SENTINEL_ROTATE' } })
      ).status,
    ).toBe(200);
    expect(service.rotate).toHaveBeenCalledWith(
      connection.id,
      connection.revision,
      { token: 'SENTINEL_ROTATE' },
      expect.anything(),
    );
    const expired = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .set('x-expired', 'yes')
      .set('x-csrf-token', csrf)
      .send(body);
    expect(expired.status).toBe(401);
    expect(JSON.stringify(expired.body)).not.toContain('SENTINEL_CUSTOM_SECRET');
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('denies internal-only mutations and requires recent csrf reauthorization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connections-router-'));
    const store = new ConnectionStore(join(dir, 'db'));
    const service = { provision: vi.fn(), revoke: vi.fn(), supportsTemplate: vi.fn() };
    const app = express();
    app.use((req, res, next) => {
      if (req.header('x-browser') === 'yes')
        res.locals.authSession = { id: 'session', expiresAt: Date.now() + 1_000 };
      next();
    });
    app.use(
      '/api/connections',
      createConnectionsRouter({
        store,
        service: service as never,
        eligibleAccounts: () => ['work'],
        gateway: 'openshell',
        workspace: 'default',
        legacyProviders: async () => [],
      }),
    );
    const internal = await request(app)
      .post('/api/connections')
      .set('x-internal-token', 'token')
      .send({});
    expect(internal.status).toBe(401);
    const reauth = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .send({ passphrase: 'correct' });
    expect(reauth.headers['cache-control']).toBe('no-store');
    const rejected = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .send({ label: 'Jira', email: 'a@example.com', token: 'secret', accountIds: ['work'] });
    expect(rejected.status).toBe(403);
    expect(JSON.stringify(rejected.body)).not.toContain('secret');
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('enforces trusted JSON browser mutations and projects only safe owned connection fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connections-router-'));
    const store = new ConnectionStore(join(dir, 'db'));
    const connection = store.create({
      ownerId: 'operator',
      templateId: 'jira-readonly',
      templateVersion: 1,
      label: 'Work Jira',
      endpoint: 'https://redhat.atlassian.net',
      gatewayProviderName: 'mitzo-conn-12345678',
      desiredAccountIds: ['work'],
      submittedEmail: 'person@example.com',
    });
    const service = {
      createAndProvision: vi.fn(),
      retry: vi.fn(),
      test: vi.fn().mockResolvedValue(connection),
      rotate: vi.fn().mockResolvedValue(connection),
      setAssignments: vi.fn((_id, revision) => {
        if (revision !== connection.revision) throw new RevisionConflictError();
        return connection;
      }),
      revoke: vi.fn().mockResolvedValue(connection),
      archive: vi.fn().mockResolvedValue(undefined),
      supportsTemplate: vi.fn(
        (templateId: string, templateVersion: number) =>
          templateId === 'jira-readonly' && templateVersion === 1,
      ),
    };
    const app = express();
    app.use((req, res, next) => {
      if (req.header('x-browser') === 'yes')
        res.locals.authSession = {
          id: req.header('x-session') ?? 'session-two',
          expiresAt: req.header('x-expired') === 'yes' ? Date.now() - 1 : Date.now() + 60_000,
        };
      next();
    });
    app.use(
      '/api/connections',
      createConnectionsRouter({
        store,
        service: service as never,
        eligibleAccounts: () => ['work'],
        gateway: 'openshell',
        workspace: 'default',
        legacyProviders: async () => [],
      }),
    );

    expect((await request(app).get('/api/connections')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/connections/reauthorize')
          .set('x-browser', 'yes')
          .set('Origin', 'https://evil.example')
          .send({ passphrase: 'correct' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/connections/${connection.id}/test`)
          .set('x-browser', 'yes')
          .set('Content-Type', 'text/plain')
          .send('not-json')
      ).status,
    ).toBe(415);
    const malformed = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .set('Content-Type', 'application/json')
      .send('{"passphrase":"SENTINEL_MALFORMED"');
    expect(malformed.status).toBe(400);
    expect(malformed.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(malformed.body)).toEqual('{"error":"Invalid JSON"}');
    expect(JSON.stringify(malformed.body)).not.toContain('SENTINEL_MALFORMED');

    const authorization = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .send({ passphrase: 'correct' });
    const csrf = authorization.body.csrf;
    const removed = await request(app)
      .delete(`/api/connections/${connection.id}`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: connection.revision });
    expect(removed.status).toBe(204);
    expect(service.archive).toHaveBeenCalledWith(
      connection.id,
      connection.revision,
      'operator',
      expect.anything(),
    );
    service.archive.mockRejectedValueOnce(new Error('Connection revocation pending'));
    const pendingRemoval = await request(app)
      .delete(`/api/connections/${connection.id}`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: connection.revision });
    expect(pendingRemoval.status).toBe(422);
    expect(pendingRemoval.body).toEqual({ error: 'Removal is pending; retry later.' });
    const listed = await request(app).get('/api/connections').set('x-browser', 'yes');
    expect(listed.body.connections).toHaveLength(1);
    expect(listed.body.connections[0].credentialFields).toEqual([
      expect.objectContaining({ key: 'token', secret: true, required: true }),
    ]);
    expect(listed.body.connections[0].capabilityTemplates).toEqual([]);
    expect(JSON.stringify(listed.body)).not.toContain('SENTINEL_DO_NOT_LEAK');
    const templates = await request(app).get('/api/connections/templates').set('x-browser', 'yes');
    expect(templates.status).toBe(200);
    expect(templates.body.templates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'jira-readonly', version: 1, available: true }),
        expect.objectContaining({ id: 'github-readonly', version: 1, available: false }),
      ]),
    );
    const jiraTemplate = templates.body.templates.find(
      (template: { id: string; version: number }) =>
        template.id === 'jira-readonly' && template.version === 1,
    );
    expect(jiraTemplate).toMatchObject({
      capabilityTemplates: [],
      guidance: {
        body: 'Use a scoped token with Jira read permission.',
        href: 'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
        linkLabel: 'Atlassian token and scope guidance',
      },
    });
    expect(templates.body.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'github.publish-pr',
          version: 1,
          connectionTemplates: [{ id: 'github-readonly', version: 1 }],
        }),
      ]),
    );
    const failedCreate = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .set('x-csrf-token', csrf)
      .send({
        label: 'Jira',
        email: 'person@example.com',
        token: 'SENTINEL_DO_NOT_LEAK',
        accountIds: ['work'],
      });
    expect(failedCreate.status).toBe(422);
    expect(JSON.stringify(failedCreate.body)).not.toContain('SENTINEL_DO_NOT_LEAK');
    expect(failedCreate.body.savedConnectionId).toBeNull();
    service.createAndProvision.mockRejectedValue(
      new ConnectionCreationFailed(connection.id, new Error('SENTINEL_DO_NOT_LEAK')),
    );
    const savedFailure = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .set('x-csrf-token', csrf)
      .send({
        label: 'Jira',
        email: 'person@example.com',
        token: 'SENTINEL_DO_NOT_LEAK',
        accountIds: ['work'],
      });
    expect(savedFailure.status).toBe(422);
    expect(savedFailure.body.savedConnectionId).toBe(connection.id);
    expect(JSON.stringify(savedFailure.body)).not.toContain('SENTINEL_DO_NOT_LEAK');
    service.createAndProvision.mockResolvedValue(connection);
    const genericCreate = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .set('x-csrf-token', csrf)
      .send({
        templateId: 'jira-readonly',
        templateVersion: 1,
        label: 'Generic Jira',
        fields: { email: 'person@example.com' },
        credentials: { token: 'SENTINEL_GENERIC_CREATE' },
        accountIds: ['work'],
      });
    expect(genericCreate.status).toBe(201);
    expect(JSON.stringify(genericCreate.body)).not.toContain('SENTINEL_GENERIC_CREATE');
    expect(service.createAndProvision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateId: 'jira-readonly',
        templateVersion: 1,
        fields: { email: 'person@example.com' },
      }),
      { token: 'SENTINEL_GENERIC_CREATE' },
      expect.anything(),
    );
    const unassignedCreate = await request(app)
      .post('/api/connections')
      .set('x-browser', 'yes')
      .set('x-csrf-token', csrf)
      .send({
        templateId: 'jira-readonly',
        templateVersion: 1,
        label: 'Unassigned Jira',
        fields: { email: 'person@example.com' },
        credentials: { token: 'SENTINEL_UNASSIGNED_CREATE' },
        accountIds: [],
      });
    expect(unassignedCreate.status).toBe(201);
    expect(service.createAndProvision).toHaveBeenLastCalledWith(
      expect.objectContaining({ desiredAccountIds: [] }),
      { token: 'SENTINEL_UNASSIGNED_CREATE' },
      expect.anything(),
    );
    const tested = await request(app)
      .post(`/api/connections/${connection.id}/test`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: connection.revision });
    expect(tested.status).toBe(200);
    expect(tested.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(tested.body)).not.toContain('gatewayProviderName');
    expect(JSON.stringify(tested.body)).not.toContain('submittedEmail');
    expect(service.test).toHaveBeenCalledWith(
      connection.id,
      connection.revision,
      expect.anything(),
    );
    const rotated = await request(app)
      .post(`/api/connections/${connection.id}/rotate`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: connection.revision, token: 'SENTINEL_ROTATE' });
    expect(rotated.status).toBe(200);
    expect(JSON.stringify(rotated.body)).not.toContain('SENTINEL_ROTATE');
    expect(service.rotate).toHaveBeenCalledWith(
      connection.id,
      connection.revision,
      { token: 'SENTINEL_ROTATE' },
      expect.anything(),
    );
    const genericRotate = await request(app)
      .post(`/api/connections/${connection.id}/rotate`)
      .set('x-browser', 'yes')
      .send({
        csrf,
        revision: connection.revision,
        credentials: { token: 'SENTINEL_GENERIC_ROTATE' },
      });
    expect(genericRotate.status).toBe(200);
    expect(JSON.stringify(genericRotate.body)).not.toContain('SENTINEL_GENERIC_ROTATE');
    expect(service.rotate).toHaveBeenLastCalledWith(
      connection.id,
      connection.revision,
      { token: 'SENTINEL_GENERIC_ROTATE' },
      expect.anything(),
    );

    const stale = await request(app)
      .put(`/api/connections/${connection.id}/assignments`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: connection.revision + 1, accountIds: ['work'] });
    expect(stale.status).toBe(409);
    const retryable = store.transition(
      connection.id,
      connection.revision,
      { status: 'needs_attention', errorCode: 'PROVISION_FAILED' },
      { operation: 'provision', outcome: 'failed', actor: 'operator' },
    );
    service.retry.mockResolvedValue(retryable);
    const retried = await request(app)
      .post(`/api/connections/${connection.id}/retry`)
      .set('x-browser', 'yes')
      .send({ csrf, revision: retryable.revision, token: 'SENTINEL_RETRY' });
    expect(retried.status).toBe(200);
    expect(JSON.stringify(retried.body)).not.toContain('SENTINEL_RETRY');
    expect(service.retry).toHaveBeenCalledWith(
      connection.id,
      retryable.revision,
      { token: 'SENTINEL_RETRY' },
      expect.anything(),
    );
    const oversized = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .send({ passphrase: 'x'.repeat(3_000) });
    expect(oversized.status).toBe(413);
    const expired = await request(app)
      .post('/api/connections/reauthorize')
      .set('x-browser', 'yes')
      .set('x-expired', 'yes')
      .send({ passphrase: 'correct' });
    expect(expired.status).toBe(401);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports an operator-managed provider read failure as unavailable instead of an empty list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connections-router-'));
    const store = new ConnectionStore(join(dir, 'db'));
    let legacyRead: () => Promise<Array<{ name: string; type: string }>> = async () => [
      { name: 'github', type: 'github' },
    ];
    const app = express();
    app.use((_req, res, next) => {
      res.locals.authSession = { id: 'session', expiresAt: Date.now() + 60_000 };
      next();
    });
    app.use(
      '/api/connections',
      createConnectionsRouter({
        store,
        service: { supportsTemplate: vi.fn() } as never,
        eligibleAccounts: () => ['work'],
        gateway: 'openshell',
        workspace: 'default',
        legacyProviders: () => legacyRead(),
      }),
    );
    routerLog.warn.mockClear();

    const available = await request(app).get('/api/connections');
    expect(available.status).toBe(200);
    expect(available.body.legacy).toEqual([
      { id: 'github', label: 'github', type: 'github', management: 'operator-managed' },
    ]);
    expect(available.body).not.toHaveProperty('legacyUnavailable');
    expect(routerLog.warn).not.toHaveBeenCalled();

    legacyRead = async () => {
      throw new Error('gateway refused SENTINEL_GATEWAY_DETAIL');
    };
    const failed = await request(app).get('/api/connections');
    expect(failed.status).toBe(200);
    expect(failed.body.legacy).toEqual([]);
    expect(failed.body.legacyUnavailable).toBe(true);
    expect(failed.body.connections).toEqual([]);
    expect(routerLog.warn).toHaveBeenCalledTimes(1);
    expect(routerLog.warn).toHaveBeenCalledWith('Operator-managed providers unavailable', {
      stage: 'legacy_providers',
      code: 'LEGACY_PROVIDERS_UNAVAILABLE',
      errorType: 'Error',
    });
    expect(JSON.stringify(routerLog.warn.mock.calls)).not.toContain('SENTINEL_GATEWAY_DETAIL');
    expect(JSON.stringify(failed.body)).not.toContain('SENTINEL_GATEWAY_DETAIL');
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
