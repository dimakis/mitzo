import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequestListener, Server } from 'node:http';
import request from 'supertest';
import { z } from 'zod';
import { TelosItemStore } from '../telos-item-store.js';
import {
  WORK_ITEMS_MAX_ANSWER_BYTES,
  WORK_ITEMS_MAX_RANGE_BYTES,
  createWorkItemsApp,
  startWorkItemsGateway,
} from '../work-items-gateway.js';
import { createTelosCanonicalData } from './fixtures/telos-canonical-advisor.js';
import { closeTestServer, listenOnLoopback } from './loopback-test-server.js';

const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => logs }));

const CREDENTIAL = randomBytes(32).toString('hex');
const INTERNAL = randomBytes(32).toString('hex');

// The shapes in mitzo-core's apps/client/src/data/work/types.ts, exactly: an
// extra or missing key fails.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const update = z.strictObject({
  sessionId: z.string(),
  requestId: z.string(),
  note: z.string(),
  oldStatus: z.string(),
  status: z.string(),
  createdAt: z.string(),
});
const item = z.strictObject({
  id: z.string(),
  workLevel: z.enum(['outcome', 'feature', 'slice']).nullable(),
  summary: z.string(),
  status: z.string(),
  parentId: z.string().nullable(),
  intent: z.string(),
  rationale: z.string(),
  acceptanceCriteria: z.array(z.string()),
  updatedAt: z.string(),
  revision: hash,
  children: z.array(z.strictObject({ id: z.string(), summary: z.string(), status: z.string() })),
  updates: z.array(update),
});
const meta = {
  id: z.string(),
  itemId: z.string(),
  filename: z.string(),
  title: z.string(),
  revision: z.number(),
  sha256: hash,
  size: z.number(),
  createdAt: z.string(),
};
const ok = z.literal(true);
const answers = {
  'items/list': z.strictObject({
    ok,
    items: z.array(
      z.strictObject({
        id: z.string(),
        summary: z.string(),
        summaryTruncated: z.boolean(),
        status: z.string(),
        parentId: z.string().nullable(),
        updatedAt: z.string().nullable(),
        effectiveDisposition: z.enum(['active', 'archived', 'trashed']),
        workLevel: z.enum(['outcome', 'feature', 'slice']).nullable(),
        childCount: z.number(),
      }),
    ),
    nextCursor: z.string().nullable(),
  }),
  'items/get': z.strictObject({ ok, item }),
  'items/edit': z.strictObject({ ok, item, update }),
  'items/update': z.strictObject({ ok, item, update }),
  'artifacts/find': z.strictObject({ ok, artifacts: z.array(z.strictObject(meta)) }),
  'artifacts/read': z.strictObject({
    ok,
    artifact: z.strictObject({
      ...meta,
      encoding: z.enum(['utf8', 'base64']),
      content: z.string(),
      offset: z.number(),
      nextOffset: z.number().nullable(),
    }),
  }),
};
type Op = keyof typeof answers;
type Range = z.output<(typeof answers)['artifacts/read']>;

let fixture: ReturnType<typeof createTelosCanonicalData>;
const servers: Server[] = [];
beforeEach(() => {
  Object.values(logs).forEach((mock) => mock.mockReset());
  fixture = createTelosCanonicalData('fresh');
  const insert = fixture.db.prepare(
    `INSERT INTO items(id,parent_id,summary,intent,rationale,acceptance_criteria,profile,priority,first_seen,last_seen,created_at,updated_at)
     VALUES(?,?,?,'Compare sources','Inform decision','["Review evidence"]','manual',5,?,?,?,?)`,
  );
  const s = fixture.stamp;
  insert.run('build', 'studio', 'Build the booth', s, s, s, s);
  insert.run('shed', null, 'Garden shed', s, s, s, s);
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeTestServer));
  fixture.close();
});

async function serve(listener?: RequestListener, dbPath = fixture.dbPath) {
  const app = createWorkItemsApp({ credential: CREDENTIAL, dbPath: () => dbPath });
  const server = await listenOnLoopback(listener ?? app);
  servers.push(server);
  return server;
}
const post = (server: Server, op: string, body: object, token: string | undefined = CREDENTIAL) => {
  const call = request(server).post(`/work-items/${op}`);
  if (token) call.set('X-Internal-Token', token);
  return call.send(body);
};
/** A successful answer, held to the contract's exact shape. */
async function answer<O extends Op>(server: Server, op: O, body: object) {
  const res = await post(server, op, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  return answers[op].parse(res.body) as z.output<(typeof answers)[O]>;
}
const refused = (res: request.Response) => ({ status: res.status, body: res.body });

describe('the six operations', () => {
  it('lists the top level and a parent, searches, and pages', async () => {
    const server = await serve();
    const ids = async (body: object) => {
      const page = await answer(server, 'items/list', body);
      return [page.items.map((row) => row.id), page.nextCursor];
    };
    expect(await ids({ parentId: null, limit: 100 })).toEqual([['shed', 'studio'], null]);
    expect(await ids({ parentId: 'studio' })).toEqual([['build'], null]);
    expect(await ids({ query: 'garden' })).toEqual([['shed'], null]);
    expect(await ids({ limit: 1 })).toEqual([['build'], 'build']);
    expect(await ids({ limit: 1, cursor: 'build' })).toEqual([['shed'], 'shed']);
    expect(await ids({ status: 'completed' })).toEqual([[], null]);
  });

  it('gives each row the level its read gives, and its number of children', async () => {
    fixture.db
      .prepare('INSERT INTO telos_work_kinds(item_id,kind) VALUES(?,?)')
      .run('shed', 'coordinator');
    const server = await serve();
    const { items } = await answer(server, 'items/list', {});
    expect(items.map((row) => [row.id, row.childCount])).toEqual([
      ['build', 0],
      ['shed', 0],
      ['studio', 1],
    ]);
    expect(items.find((row) => row.id === 'shed')?.workLevel).toBe('outcome');
    for (const row of items) {
      const read = await answer(server, 'items/get', { itemId: row.id });
      expect(row.workLevel, row.id).toBe(read.item.workLevel);
    }
  });

  it('reads an item, edits its brief, and records updates on it', async () => {
    const server = await serve();
    const { item: before } = await answer(server, 'items/get', { itemId: 'studio' });
    expect(before).toMatchObject({
      summary: 'Home studio',
      acceptanceCriteria: ['Approved plan'],
      children: [{ id: 'build', summary: 'Build the booth', status: 'active' }],
      updates: [],
    });
    const edited = await answer(server, 'items/edit', {
      itemId: 'studio',
      requestId: randomUUID(),
      expectedRevision: before.revision,
      note: 'Clearer title',
      summary: 'Home recording studio',
      acceptanceCriteria: ['Approved plan', 'One finished track'],
    });
    expect(edited.item).toMatchObject({
      summary: 'Home recording studio',
      intent: before.intent,
      acceptanceCriteria: ['Approved plan', 'One finished track'],
    });
    const updated = await answer(server, 'items/update', {
      itemId: 'studio',
      requestId: randomUUID(),
      expectedRevision: edited.item.revision,
      status: 'acknowledged',
      note: 'Seen',
    });
    expect(updated.update).toMatchObject({ oldStatus: 'active', status: 'acknowledged' });
    expect((await answer(server, 'items/get', { itemId: 'studio' })).item).toEqual(updated.item);
  });

  it('lists the documents of an item without their origin on this machine', async () => {
    const server = await serve();
    const { artifacts } = await answer(server, 'artifacts/find', { itemId: 'studio', limit: 100 });
    expect(artifacts.map((a) => [a.filename, a.size])).toEqual([['acoustic-plan.md', 26]]);
    expect(await answer(server, 'artifacts/find', { itemId: 'shed' })).toEqual({
      ok: true,
      artifacts: [],
    });
    expect(refused(await post(server, 'artifacts/find', { itemId: 'gone' }))).toEqual({
      status: 404,
      body: { ok: false, error: 'Telos item not found' },
    });
  });
});

describe('a ranged read', () => {
  const save = (filename: string, bytes: Buffer, sessionId = 'planning') =>
    fixture.artifacts.save({ itemId: 'studio', filename, title: filename, bytes, sessionId });

  it('joins to the original when a character crosses a range boundary', async () => {
    // Three-byte characters after one byte: 64 KB boundaries fall inside them.
    const original = Buffer.from('a' + '€'.repeat(60_000));
    const saved = save('long.md', original);
    const server = await serve();
    const pieces: Buffer[] = [];
    const encodings = new Set<string>();
    let offset: number | null = 0;
    while (offset !== null) {
      const { artifact }: Range = await answer(server, 'artifacts/read', {
        id: saved.id,
        revision: saved.revision,
        offset,
        limit: 64 * 1024,
      });
      expect(artifact.offset).toBe(offset);
      encodings.add(artifact.encoding);
      pieces.push(Buffer.from(artifact.content, artifact.encoding));
      offset = artifact.nextOffset;
    }
    expect(pieces).toHaveLength(3);
    expect(encodings).toContain('base64');
    const joined = Buffer.concat(pieces);
    expect(joined.equals(original)).toBe(true);
    expect(createHash('sha256').update(joined).digest('hex')).toBe(saved.sha256);
  });

  it('keeps the largest answer within the gateway limit and continues from it', async () => {
    // A control byte is six bytes in JSON, the worst case.
    const saved = save('control.txt', Buffer.alloc(WORK_ITEMS_MAX_RANGE_BYTES + 5, 1));
    const server = await serve();
    const res = await post(server, 'artifacts/read', { id: saved.id });
    expect(Buffer.byteLength(res.text)).toBeLessThan(WORK_ITEMS_MAX_ANSWER_BYTES);
    expect(res.body.artifact.nextOffset).toBe(WORK_ITEMS_MAX_RANGE_BYTES);
    const rest = await answer(server, 'artifacts/read', {
      id: saved.id,
      offset: WORK_ITEMS_MAX_RANGE_BYTES,
    });
    expect(rest.artifact).toMatchObject({ content: '\u0001'.repeat(5), nextOffset: null });
  });

  it('reads the revision named, and refuses one that is not there', async () => {
    const first = save('plan.txt', Buffer.from('one'));
    save('plan.txt', Buffer.from('two'));
    const source = save('packet.md', Buffer.from('reviewed'), 'source-capture:private');
    const server = await serve();
    const read = async (body: object) =>
      (await answer(server, 'artifacts/read', { id: first.id, ...body })).artifact.content;
    expect(await read({ revision: 1 })).toBe('one');
    expect(await read({})).toBe('two');
    expect(await read({ offset: 3 })).toBe('');
    for (const [body, status] of [
      [{ id: first.id, offset: 4 }, 400],
      [{ id: first.id, limit: 0 }, 400],
      [{ id: first.id, revision: 9 }, 404],
      [{ id: source.id }, 404],
    ] as const)
      expect((await post(server, 'artifacts/read', body)).status, JSON.stringify(body)).toBe(
        status,
      );
  });
});

describe('writes', () => {
  const ledger = () =>
    fixture.db
      .prepare('SELECT * FROM items ORDER BY id')
      .all()
      .concat(fixture.db.prepare('SELECT * FROM history ORDER BY id').all());

  it.each([
    ['items/edit', { summary: 'Mine' }],
    ['items/update', { status: 'acknowledged' }],
  ] as const)('%s writes nothing against a stale revision', async (op, change) => {
    const server = await serve();
    const { item: seen } = await answer(server, 'items/get', { itemId: 'studio' });
    // Today's app, or an agent, changes the item in between.
    const other = new TelosItemStore(fixture.dbPath);
    other.update(
      { itemId: 'studio', requestId: 'other', expectedRevision: seen.revision, note: 'Elsewhere' },
      'planning',
    );
    other.close();
    const before = ledger();
    const res = await post(server, op, {
      itemId: 'studio',
      requestId: randomUUID(),
      expectedRevision: seen.revision,
      note: 'Late',
      ...change,
    });
    expect(refused(res)).toEqual({
      status: 409,
      body: { ok: false, error: 'Telos item changed; read it again before updating' },
    });
    expect(ledger()).toEqual(before);
    const { item: after } = await answer(server, 'items/get', { itemId: 'studio' });
    expect(after.updates.map((u) => u.note)).toEqual(['Elsewhere']);
  });

  it.each([
    ['items/edit', { summary: 'Renamed' }],
    ['items/update', { status: 'acknowledged' }],
  ] as const)('%s applies a repeated request once', async (op, change) => {
    const server = await serve();
    const { item: seen } = await answer(server, 'items/get', { itemId: 'studio' });
    const input = {
      itemId: 'studio',
      requestId: randomUUID(),
      expectedRevision: seen.revision,
      note: 'Once',
      ...change,
    };
    const first = await answer(server, op, input);
    expect(await answer(server, op, input)).toEqual(first);
    const { item: after } = await answer(server, 'items/get', { itemId: 'studio' });
    expect(after.updates).toHaveLength(1);
    expect(refused(await post(server, op, { ...input, note: 'Different' }))).toEqual({
      status: 409,
      body: { ok: false, error: 'Update request identity reused with different input' },
    });
  });

  it('completes children before their parent, and leaves archived work alone', async () => {
    const server = await serve();
    const change = async (itemId: string, status: string) => {
      const { item: seen } = await answer(server, 'items/get', { itemId });
      return post(server, 'items/update', {
        itemId,
        requestId: randomUUID(),
        expectedRevision: seen.revision,
        status,
        note: 'Done',
      });
    };
    expect(refused(await change('studio', 'completed'))).toEqual({
      status: 409,
      body: { ok: false, error: 'Unfinished milestones; complete them before the parent' },
    });
    expect((await change('build', 'completed')).status).toBe(200);
    expect((await change('studio', 'completed')).status).toBe(200);
    fixture.work.executeLifecycle(
      {
        operation: 'archive',
        itemId: 'shed',
        requestId: randomUUID(),
        expectedRevision: fixture.work.readLifecycle('shed', fixture.actor).revision,
      },
      fixture.actor,
    );
    // Not a 403: the new application reads that as its credential refused.
    expect((await change('shed', 'completed')).status).toBe(409);
  });
});

describe('refusals', () => {
  it('refuses input the operation does not take', async () => {
    const server = await serve();
    const { item: seen } = await answer(server, 'items/get', { itemId: 'studio' });
    const write = {
      itemId: 'studio',
      requestId: 'r',
      expectedRevision: seen.revision,
      note: 'n',
    };
    for (const [op, body] of [
      ['items/list', { limit: 101 }],
      ['items/get', {}],
      ['items/get', { itemId: 'studio', view: 'full' }],
      ['items/edit', write],
      ['items/edit', { ...write, workLevel: 'feature' }],
      ['items/update', { ...write, status: 'snoozed' }],
      ['items/update', { ...write, sessionId: 'chosen' }],
      ['artifacts/find', {}],
    ] as const) {
      const res = await post(server, op, body);
      expect(res.status, `${op} ${JSON.stringify(body)}`).toBe(400);
      expect(res.body).toEqual({ ok: false, error: expect.stringMatching(/^Invalid /) });
    }
    const broken = await request(server)
      .post('/work-items/items/get')
      .set('X-Internal-Token', CREDENTIAL)
      .type('json')
      .send('{"itemId":');
    expect(refused(broken)).toEqual({
      status: 400,
      body: { ok: false, error: 'Invalid Telos item input' },
    });
    expect((await post(server, 'items/get', { itemId: 'gone' })).status).toBe(404);
  });

  it('refuses a caller without the gateway’s own credential', async () => {
    const server = await serve();
    for (const token of [undefined, 'wrong', INTERNAL, `${CREDENTIAL}0`]) {
      const call = request(server).post('/work-items/items/list');
      if (token) call.set('X-Internal-Token', token);
      expect(refused(await call.send({}))).toEqual({
        status: 401,
        body: { ok: false, error: 'Internal token required' },
      });
    }
    // A sign-in to today's app is no credential here either.
    const signedIn = await request(server)
      .post('/work-items/items/list')
      .set('Cookie', 'cc_auth=token')
      .set('Authorization', `Bearer ${CREDENTIAL}`)
      .send({});
    expect(signedIn.status).toBe(401);
  });

  it('refuses a caller from another address, directly or through a proxy', async () => {
    const app = createWorkItemsApp({ credential: CREDENTIAL, dbPath: () => fixture.dbPath });
    const remote = await serve((req, res) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '100.64.0.7' });
      app(req, res);
    });
    expect(refused(await post(remote, 'items/list', {}))).toEqual({
      status: 403,
      body: { ok: false, error: 'Loopback callers only' },
    });
    const relayed = post(await serve(), 'items/list', {});
    expect((await relayed.set('X-Forwarded-For', '100.64.0.7')).status).toBe(403);
  });

  it('answers only the six operations, by POST', async () => {
    const server = await serve();
    for (const op of ['items/create', 'items/archive', 'artifacts/save', 'items/constructor'])
      expect(refused(await post(server, op, {}))).toEqual({
        status: 404,
        body: { ok: false, error: 'Not found' },
      });
    const get = await request(server)
      .get('/work-items/items/list')
      .set('X-Internal-Token', CREDENTIAL);
    expect(get.status).toBe(404);
    const malformed = await post(server, 'items/%E0%A4%A', {});
    expect(refused(malformed)).toEqual({
      status: 400,
      body: { ok: false, error: 'Invalid Telos item input' },
    });
  });

  it('reports a store it cannot use as unavailable, never as an empty list', async () => {
    const server = await serve(undefined, join(fixture.dbPath, 'missing.db'));
    for (const [op, body] of [
      ['items/list', {}],
      ['items/get', { itemId: 'studio' }],
      ['artifacts/find', { itemId: 'studio' }],
    ] as const) {
      expect(refused(await post(server, op, body))).toEqual({
        status: 503,
        body: { ok: false, error: 'Telos item service unavailable' },
      });
      expect(logs.warn).toHaveBeenLastCalledWith(
        'Work-item operation failed',
        expect.objectContaining({ code: 'work_items_store_unavailable', operation: op }),
      );
    }
  });

  it('reports an answer longer than the gateway takes, and no content in the log', async () => {
    const secret = 'private-brief-';
    fixture.db
      .prepare('UPDATE items SET intent=? WHERE id=?')
      .run(secret.repeat(WORK_ITEMS_MAX_ANSWER_BYTES / secret.length + 1), 'shed');
    const server = await serve();
    expect((await post(server, 'items/get', { itemId: 'shed' })).status).toBe(503);
    await post(server, 'items/get', { itemId: 'shed' }, 'wrong');
    const logged = JSON.stringify(Object.values(logs).map((mock) => mock.mock.calls));
    expect(logged).toContain('work_items_answer_too_large');
    expect(logged).toContain('work_items_credential_refused');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain(CREDENTIAL);
  });
});

describe('start-up', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-items-credential-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (content: string, mode = 0o600) => {
    const path = join(dir, 'token');
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  };
  const start = (credentialFile: string | undefined, port = '0') =>
    startWorkItemsGateway({
      credentialFile,
      port,
      reservedPorts: [3100, 3101],
      dbPath: () => fixture.dbPath,
      isOtherCredential: (candidate) => candidate === INTERNAL,
    });

  it('is off, and silent, with no credential file configured', async () => {
    expect(await start(undefined)).toBeUndefined();
    expect(await start('')).toBeUndefined();
    expect(logs.error).not.toHaveBeenCalled();
  });

  it('listens on loopback only, with the credential in the file', async () => {
    const server = await start(file(`${CREDENTIAL}\n`));
    if (!server) throw new Error('The route did not start');
    servers.push(server);
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
    await answer(server, 'items/get', { itemId: 'studio' });
    // The port is taken now: a second start stays off and says why.
    const taken = String((server.address() as AddressInfo).port);
    expect(await start(file(CREDENTIAL), taken)).toBeUndefined();
    expect(logs.error).toHaveBeenLastCalledWith(expect.any(String), {
      code: 'work_items_route_not_started',
      reason: 'port_in_use',
    });
  });

  it.each([
    ['credential_file_open_to_others', () => file(CREDENTIAL, 0o640), '0'],
    ['credential_file_unreadable', () => join(dir, 'absent'), '0'],
    ['credential_not_a_file', () => dir, '0'],
    ['credential_path_not_absolute', () => 'token', '0'],
    ['credential_invalid', () => file('short'), '0'],
    ['credential_not_its_own', () => file(INTERNAL), '0'],
    ['port_invalid', () => file(CREDENTIAL), '3100'],
    ['port_invalid', () => file(CREDENTIAL), 'many'],
  ])('stays off and logs %s', async (reason, credentialFile, port) => {
    expect(await start(credentialFile(), port)).toBeUndefined();
    expect(logs.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      code: 'work_items_route_not_started',
      reason,
    });
  });
});
