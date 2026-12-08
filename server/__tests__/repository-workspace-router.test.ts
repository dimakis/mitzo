import { RepositoryPreparationCapacityError } from '../repository-preparation-capacity.js';
import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createRepositoryWorkspaceRouter } from '../repository-workspace-router.js';
import type { AccountBinding } from '@mitzo/protocol';
import { RepositorySourceLimitError, RepositorySpaceError } from '../github-repository-source.js';
import { DiskSpaceFloorError } from '../disk-guard.js';

it.each([
  ['preview', 'source'],
  ['prepare', 'source'],
  ['preview', 'space'],
  ['prepare', 'space'],
  ['prepare', 'capacity'],
] as const)(
  'reports a useful preparation error for %s (%s) without exposing arbitrary failures',
  async (operation, kind) => {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
      res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
      next();
    });
    const effect = vi.fn(async () => {
      throw kind === 'space'
        ? new RepositorySpaceError()
        : kind === 'capacity'
          ? new RepositoryPreparationCapacityError()
          : new RepositorySourceLimitError();
    });
    app.use(
      '/repositories',
      createRepositoryWorkspaceRouter({
        resolveBinding: () =>
          ({ accountId: 'account', model: 'model', provider: 'openai' }) as AccountBinding,
        catalog: vi.fn(),
        preview: effect,
        prepare: effect,
      }),
    );
    const path =
      operation === 'preview'
        ? '/repositories/preview'
        : '/repositories/8ca30b0d-3e65-4eeb-8244-f6277350818f/prepare';
    const body = {
      accountId: 'account',
      model: 'model',
      ...(operation === 'preview'
        ? { connectionId: 'connection', repository: 'example/repo' }
        : {}),
    };
    const response = await request(app).post(path).send(body);
    expect(response.status).toBe(kind === 'space' ? 507 : kind === 'capacity' ? 409 : 413);
    expect(response.body).toMatchObject({
      code:
        kind === 'space'
          ? 'repository_space'
          : kind === 'capacity'
            ? 'repository_preparation_capacity'
            : 'repository_source_limit',
      error: expect.stringContaining(
        kind === 'space' ? 'free space' : kind === 'capacity' ? 'eight' : '512 MiB',
      ),
    });
    expect(response.body.error).toContain(
      kind === 'space'
        ? '3 GiB'
        : kind === 'capacity'
          ? 'Retire an unused preparation'
          : 'smaller repository',
    );
    effect.mockImplementationOnce(async () => {
      throw Error('private credential and path');
    });
    const unknown = await request(app).post(path).send(body);
    expect(unknown.status).toBe(409);
    expect(JSON.stringify(unknown.body)).not.toContain('private credential');
  },
);
it.each(['preview', 'prepare', 'local'] as const)(
  'names a free-space floor refusal for %s instead of the generic fallback',
  async (operation) => {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
      res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
      next();
    });
    const refuse = vi.fn(async () => {
      throw new DiskSpaceFloorError('workspace', 15 * 1024 ** 3, 20 * 1024 ** 3);
    });
    app.use(
      '/repositories',
      createRepositoryWorkspaceRouter({
        resolveBinding: () =>
          ({ accountId: 'work', model: 'model', provider: 'openai' }) as AccountBinding,
        catalog: vi.fn(),
        preview: refuse,
        prepare: refuse,
        selectLocal: refuse,
      }),
    );
    const [path, body] =
      operation === 'preview'
        ? [
            '/repositories/preview',
            { accountId: 'work', model: 'model', connectionId: 'c', repository: 'example/repo' },
          ]
        : operation === 'prepare'
          ? [
              '/repositories/8ca30b0d-3e65-4eeb-8244-f6277350818f/prepare',
              { accountId: 'work', model: 'model' },
            ]
          : [
              '/repositories/local',
              {
                accountId: 'work',
                model: 'model',
                repositoryId: 'primary',
                ordinaryRuntime: {
                  runOn: 'local',
                  runtime: {
                    account: { accountId: 'work', provider: 'openai', profileRevision: 'rev' },
                    harness: 'responses',
                    targetId: 'mac',
                  },
                },
                requestId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
              },
            ];
    const response = await request(app).post(path).send(body);
    expect(refuse).toHaveBeenCalled();
    expect(response.status).toBe(507);
    expect(response.body).toEqual({
      code: 'disk_space_below_floor',
      error: expect.stringContaining('15.0 GB free, below the 20.0 GB floor'),
    });
  },
);
it('selects a configured Mac repository without preview/import and refuses paths or sandbox selection', async () => {
  const binding = {
    accountId: 'work',
    model: 'model',
    provider: 'openai',
    profileRevision: 'rev',
  } as AccountBinding;
  const selectLocal = vi.fn(async () => ({ state: 'ready' }));
  const catalog = vi.fn(() => ({ available: true, repositories: [] }));
  const preview = vi.fn(),
    prepare = vi.fn();
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  app.use(
    '/repositories',
    createRepositoryWorkspaceRouter({
      resolveBinding: () => binding,
      catalog,
      preview,
      prepare,
      selectLocal,
    }),
  );
  const ordinaryRuntime = {
    runOn: 'local',
    runtime: {
      account: { accountId: 'work', provider: 'openai', profileRevision: 'rev' },
      harness: 'responses',
      targetId: 'mac',
    },
  };
  const body = {
    accountId: 'work',
    model: 'model',
    repositoryId: 'primary',
    ordinaryRuntime,
    requestId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
  };
  expect(
    (await request(app).get('/repositories/catalog?accountId=work&model=model&runOn=local')).status,
  ).toBe(200);
  expect(catalog).toHaveBeenCalledWith(binding, 'local');
  expect((await request(app).post('/repositories/local').send(body)).status).toBe(200);
  expect(selectLocal).toHaveBeenCalledWith(
    binding,
    'primary',
    ordinaryRuntime,
    expect.any(AbortSignal),
    body.requestId,
  );
  expect(
    (
      await request(app)
        .post('/repositories/local')
        .send({ ...body, directory: '/anywhere' })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(app)
        .post('/repositories/local')
        .send({ ...body, ordinaryRuntime: { ...ordinaryRuntime, runOn: 'openshell' } })
    ).status,
  ).toBe(400);
  expect(preview).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});
it('requires an authenticated same-origin operator and resolves account binding on the server', async () => {
  const binding = { accountId: 'account', model: 'model', provider: 'openai' } as AccountBinding;
  const preview = vi.fn(async () => ({ id: 'prepared', repository: 'example/repo' }));
  const prepare = vi.fn(async () => ({ id: 'prepared', state: 'ready' }));
  let authenticated = false;
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    if (authenticated) res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  app.use(
    '/repositories',
    createRepositoryWorkspaceRouter({
      resolveBinding: (id, model) => {
        if (id !== 'account' || model !== 'model') throw Error('unavailable');
        return binding;
      },
      catalog: () => ({ available: true, repositories: [] }),
      preview,
      prepare,
    }),
  );
  const body = {
    accountId: 'account',
    model: 'model',
    connectionId: 'connection',
    repository: 'example/repo',
  };
  expect((await request(app).post('/repositories/preview').send(body)).status).toBe(401);
  authenticated = true;
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .set('Origin', 'https://evil.invalid')
        .send(body)
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, binding })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, accountId: 'other' })
    ).status,
  ).toBe(409);
  expect(preview).not.toHaveBeenCalled();
  expect((await request(app).post('/repositories/preview').send(body)).status).toBe(200);
  expect(preview).toHaveBeenCalledWith(
    binding,
    'connection',
    'example/repo',
    expect.any(AbortSignal),
  );
  expect(
    (
      await request(app)
        .post('/repositories/8ca30b0d-3e65-4eeb-8244-f6277350818f/prepare')
        .send({ accountId: 'account', model: 'model', directory: '/arbitrary' })
    ).status,
  ).toBe(400);
  expect(prepare).not.toHaveBeenCalled();
  const ordinaryRuntime = {
    runOn: 'local',
    runtime: {
      account: { accountId: 'account', provider: 'openai', profileRevision: 'revision' },
      harness: 'responses',
      targetId: 'mac',
    },
  };
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, ordinaryRuntime })
    ).status,
  ).toBe(200);
  expect(preview).toHaveBeenLastCalledWith(
    binding,
    'connection',
    'example/repo',
    expect.any(AbortSignal),
    ordinaryRuntime,
  );
  const requestId = '8ca30b0d-3e65-4eeb-8244-f6277350818f';
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, requestId })
    ).status,
  ).toBe(200);
  expect(preview).toHaveBeenLastCalledWith(
    binding,
    'connection',
    'example/repo',
    expect.any(AbortSignal),
    undefined,
    requestId,
  );
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, ordinaryRuntime, requestId })
    ).status,
  ).toBe(200);
  expect(preview).toHaveBeenLastCalledWith(
    binding,
    'connection',
    'example/repo',
    expect.any(AbortSignal),
    ordinaryRuntime,
    requestId,
  );
  for (const extra of [
    { requestId: '../bad' },
    { requestId, previewIntentFingerprint: 'a'.repeat(64) },
  ]) {
    expect(
      (
        await request(app)
          .post('/repositories/preview')
          .send({ ...body, ...extra })
      ).status,
    ).toBe(400);
  }
  expect(
    (
      await request(app)
        .post('/repositories/preview')
        .send({ ...body, ordinaryRuntime: { ...ordinaryRuntime, modelEditable: true } })
    ).status,
  ).toBe(400);
});

it('loads a durable chat draft through operator authentication without accepting another account selection', async () => {
  const id = '8ca30b0d-3e65-4eeb-8244-f6277350818f';
  const chatPreparation = vi.fn(() => ({
    repositoryChat: { id, accountId: 'bound-account', model: 'bound-model', prompt: 'Fix parser' },
  }));
  let authenticated = false;
  const app = express();
  app.use((_req, res, next) => {
    if (authenticated) res.locals.authSession = { id: 'operator', expiresAt: Date.now() + 60000 };
    next();
  });
  app.use(
    '/repositories',
    createRepositoryWorkspaceRouter({
      resolveBinding: vi.fn(),
      catalog: vi.fn(),
      preview: vi.fn(),
      prepare: vi.fn(),
      chatPreparation,
    }),
  );
  expect((await request(app).get(`/repositories/${id}/chat-preparation`)).status).toBe(401);
  authenticated = true;
  const response = await request(app).get(`/repositories/${id}/chat-preparation`);
  expect(response.status).toBe(200);
  expect(response.body.repositoryChat.accountId).toBe('bound-account');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(chatPreparation).toHaveBeenCalledWith(id);
  expect(
    (await request(app).get(`/repositories/${id}/chat-preparation?accountId=other`)).status,
  ).toBe(400);
  expect((await request(app).get('/repositories/not-an-id/chat-preparation')).status).toBe(400);
  chatPreparation.mockImplementationOnce(() => {
    throw Error('unavailable');
  });
  expect((await request(app).get(`/repositories/${id}/chat-preparation`)).status).toBe(404);
});

it('routes explicit task retirement/restoration through fresh operator authority and a stopped-task gate', async () => {
  const app = express();
  app.use(express.json());
  const auth = { id: 'operator', expiresAt: Date.now() + 60000 };
  app.use((_req, res, next) => {
    res.locals.authSession = auth;
    next();
  });
  const binding = {
    accountId: 'account',
    model: 'model',
    provider: 'openai',
    profileRevision: 'revision',
  } as AccountBinding;
  const record = {
    id: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
  } as import('../repository-workspaces.js').RepositoryWorkspace;
  const stopped = vi.fn();
  const effect = vi.fn(
    async (
      _id,
      _binding,
      authority: import('../repository-workspaces.js').RepositoryRetirementAuthorization,
    ) => {
      await authority.assertCurrent(record);
      authority.assertTaskStopped!(record);
    },
  );
  app.use(
    '/repositories',
    createRepositoryWorkspaceRouter({
      resolveBinding: () => binding,
      catalog: vi.fn(),
      preview: vi.fn(),
      prepare: vi.fn(),
      retireTask: effect,
      restoreTask: effect,
      assertTaskStopped: stopped,
    }),
  );
  for (const action of ['retire', 'restore']) {
    const response = await request(app)
      .post(`/repositories/${record.id}/${action}`)
      .send({ accountId: 'account', model: 'model' });
    expect(response.status).toBe(200);
  }
  expect(effect).toHaveBeenCalledTimes(2);
  expect(stopped).toHaveBeenCalledTimes(2);
  effect.mockImplementationOnce(async (_id, _binding, authority) => {
    auth.expiresAt = Date.now() - 1;
    await authority.assertCurrent(record);
  });
  const refused = await request(app)
    .post(`/repositories/${record.id}/retire`)
    .send({ accountId: 'account', model: 'model' });
  expect(refused.status).toBe(409);
});
