import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionRegistry, type ManagedSession } from '@mitzo/harness';
import { bindAgentLibraryTransport } from '../agent-library-transport.js';
import { sessionCredentialTools } from '../session-credential-tools.js';
import { installSeatLedgerRuntime, ledgerToolDefinitions } from '../session-ledger-tools.js';
import {
  SEAT_LEDGER_ENTRY_EXAMPLES,
  STORED_SEAT_LEDGERS,
  describeSeatLedgerEntry,
} from '@mitzo/protocol';
import { credentialSdkPermission } from '../credential-sdk-tools.js';
import { ordinarySdkConnectionHelperTools } from '../ordinary-sdk-helper-registration.js';
import { agentToolCatalog } from '../agent-tool-catalog.js';
import { isReadOnlyBuiltinToolCall } from '../builtin-tool-behavior.js';
import { SeatStore } from '../seat-store.js';

let dir: string;
let seats: SeatStore;
let registry: SessionRegistry;
let release: () => void;
let unbind: () => void;
let changes: string[];
const sessions: Record<string, ManagedSession> = {};

function register(chatId: string) {
  registry.register(`client-${chatId}`, {
    sessionId: chatId,
    cwd: '/offline',
    mode: 'auto',
    abortController: new AbortController(),
    sessionAllowList: new Set(),
    ownerConnectionId: 'operator',
    transport: { send: () => {}, isOpen: () => true },
  });
  sessions[chatId] = registry.get(`client-${chatId}`)!;
}
async function ledger(chatId: string, input: Record<string, unknown>) {
  const session = sessions[chatId];
  const result = await sessionCredentialTools(chatId, session, registry).execute(
    'Ledger',
    input,
    session.abortController.signal,
  );
  return { isError: result?.isError, body: JSON.parse(String(result?.content)) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ledger-tool-'));
  seats = new SeatStore(join(dir, 'seats.db'));
  seats.createSeat({ id: 'cos', title: 'Chief of Staff', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  registry = new SessionRegistry();
  for (const chat of ['term-1', 'worker-a', 'stranger']) register(chat);
  unbind = bindAgentLibraryTransport('operator', { id: 'login', expiresAt: Date.now() + 60000 });
  changes = [];
  release = installSeatLedgerRuntime({
    seats,
    needsYou: (seat, scope) => ({
      ledger: 'needs_you',
      seat,
      scope,
      generatedAt: 1,
      count: 0,
      items: [],
    }),
    changed: (seat) => changes.push(seat),
  });
});
afterEach(() => {
  release();
  unbind();
  registry.dispose();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

it('is registered as an ordinary helper, in the catalog and as a read-only call only for read', () => {
  expect(ordinarySdkConnectionHelperTools).toContain('mcp__mitzo-connections__Ledger');
  expect(agentToolCatalog().find((tool) => tool.name === 'Ledger')).toMatchObject({
    source: 'Chief of Staff seat',
    behavior: 'mixed',
  });
  expect(isReadOnlyBuiltinToolCall('Ledger', { action: 'read' })).toBe(true);
  expect(isReadOnlyBuiltinToolCall('Ledger', { action: 'append' })).toBe(false);
});

it('lets the seat term append with attribution and read every ledger plus Needs you', async () => {
  const append = await ledger('term-1', {
    action: 'append',
    ledger: 'workers',
    expectedRevision: 0,
    requestId: '11111111-1111-4111-8111-111111111111',
    source: 'roster',
    entries: [{ key: 'worker-a', data: { chatId: 'worker-a', role: 'slice 2', state: 'busy' } }],
  });
  expect(append).toEqual({
    isError: false,
    body: expect.objectContaining({
      status: 'appended',
      seat: 'cos',
      ledger: 'workers',
      revision: 1,
      updatedBy: 'term-1',
      term: 1,
    }),
  });
  expect(changes).toEqual(['cos']);
  const read = await ledger('term-1', { action: 'read' });
  expect(read.isError).toBe(false);
  expect(read.body.role).toBe('term');
  expect(Object.keys(read.body.ledgers)).toEqual([
    'merge_queue',
    'workers',
    'decisions',
    'incidents',
  ]);
  expect(read.body.ledgers.workers.entries[0]).toMatchObject({
    key: 'worker-a',
    updatedBy: 'term-1',
    source: 'roster',
  });
  expect(read.body.needsYou).toMatchObject({ ledger: 'needs_you', count: 0, scope: 'seat' });
  const all = await ledger('term-1', { action: 'read', ledger: 'needs_you', scope: 'all' });
  expect(all.body.needsYou.scope).toBe('all');
  // Workers never receive other chats' pending requests.
  const workerRead = await ledger('worker-a', { action: 'read' });
  expect(workerRead.body.role).toBe('worker');
  expect(workerRead.body.needsYou).toBeUndefined();
  const workerNeeds = await ledger('worker-a', { action: 'read', ledger: 'needs_you' });
  expect(workerNeeds.body).toMatchObject({ code: 'ledger_reader_unauthorized', role: 'worker' });
  const history = await ledger('term-1', {
    action: 'read',
    ledger: 'workers',
    historyAfterRevision: 0,
  });
  expect(history.body.history.writes).toHaveLength(1);
});

it('describes every ledger entry schema and refuses an invalid entry with its fields and an example', async () => {
  const description = ledgerToolDefinitions[0].description;
  for (const ledgerName of STORED_SEAT_LEDGERS) {
    expect(description).toContain(`${ledgerName} data ${describeSeatLedgerEntry(ledgerName)}`);
    expect(description).toContain(JSON.stringify(SEAT_LEDGER_ENTRY_EXAMPLES[ledgerName].data));
  }
  // The first live term's three refusals: pr shape, decision time and source.
  const mergeQueue = await ledger('term-1', {
    action: 'append',
    ledger: 'merge_queue',
    expectedRevision: 0,
    requestId: '44444444-4444-4444-8444-444444444441',
    source: 'PR Watch',
    entries: [{ key: 'dimakis/mitzo#1', data: { pr: 'dimakis/mitzo#1' } }],
  });
  expect(mergeQueue).toEqual({
    isError: true,
    body: expect.objectContaining({
      code: 'ledger_entry_invalid',
      path: 'pr',
      expected: describeSeatLedgerEntry('merge_queue'),
      example: SEAT_LEDGER_ENTRY_EXAMPLES.merge_queue,
    }),
  });
  const decision = await ledger('term-1', {
    action: 'append',
    ledger: 'decisions',
    expectedRevision: 0,
    requestId: '44444444-4444-4444-8444-444444444442',
    source: 'chat',
    entries: [{ key: 'd1', data: { decision: 'Ship it', by: 'Dimitri', at: 'today' } }],
  });
  expect(decision.body.issues.map((issue: { path: string }) => issue.path)).toEqual([
    'at',
    'source',
  ]);
  expect(decision.body.example).toEqual(SEAT_LEDGER_ENTRY_EXAMPLES.decisions);
});

it('returns the structured conflict and authorization diagnostics', async () => {
  await ledger('term-1', {
    action: 'append',
    ledger: 'workers',
    expectedRevision: 0,
    requestId: '22222222-2222-4222-8222-222222222222',
    source: 'roster',
    entries: [{ key: 'worker-a', data: { chatId: 'worker-a', role: 'slice 2', state: 'busy' } }],
  });
  const stale = await ledger('term-1', {
    action: 'append',
    ledger: 'workers',
    expectedRevision: 0,
    requestId: '33333333-3333-4333-8333-333333333333',
    source: 'stale',
    entries: [{ key: 'worker-a', op: 'close' }],
  });
  expect(stale).toEqual({
    isError: true,
    body: expect.objectContaining({
      status: 'refused',
      code: 'ledger_revision_conflict',
      currentRevision: 1,
    }),
  });
  const own = await ledger('worker-a', {
    action: 'append',
    ledger: 'workers',
    expectedRevision: 1,
    requestId: '44444444-4444-4444-8444-444444444444',
    source: 'worker report',
    entries: [
      {
        key: 'worker-a',
        data: { chatId: 'worker-a', role: 'slice 2', state: 'idle', lastReport: 'PR #1 open' },
      },
    ],
  });
  expect(own.body).toMatchObject({ status: 'appended', updatedBy: 'worker-a', revision: 2 });
  const foreign = await ledger('worker-a', {
    action: 'append',
    ledger: 'decisions',
    expectedRevision: 0,
    requestId: '55555555-5555-4555-8555-555555555555',
    source: 'x',
    entries: [
      {
        key: 'd',
        data: { decision: 'x', by: 'me', at: '2026-11-30T10:00:00Z', source: { chatId: 'c' } },
      },
    ],
  });
  expect(foreign.body).toMatchObject({
    status: 'refused',
    code: 'ledger_writer_unauthorized',
    role: 'worker',
  });
  const stranger = await ledger('stranger', { action: 'read' });
  expect(stranger).toEqual({
    isError: true,
    body: expect.objectContaining({
      status: 'refused',
      code: 'seat_membership_missing',
      chatId: 'stranger',
    }),
  });
  const derived = await ledger('term-1', {
    action: 'append',
    ledger: 'needs_you',
    expectedRevision: 0,
    requestId: '66666666-6666-4666-8666-666666666666',
    source: 'x',
    entries: [{ key: 'x' }],
  });
  expect(derived.body).toMatchObject({ code: 'ledger_input_invalid' });
});

it('keeps Ask mode read-only at SDK admission and inside the handler', async () => {
  const session = sessions['term-1'];
  session.mode = 'ask';
  const permission = (input: Record<string, unknown>) =>
    credentialSdkPermission(
      'mcp__mitzo-connections__Ledger',
      input,
      'client-term-1',
      registry,
      session,
    );
  const append = {
    action: 'append',
    ledger: 'incidents',
    expectedRevision: 0,
    requestId: '77777777-7777-4777-8777-777777777777',
    source: 'x',
    entries: [{ key: 'disk', data: { incident: 'Disk full', status: 'open' } }],
  };
  expect(permission({ action: 'read' })?.behavior).toBe('allow');
  expect(permission(append)?.behavior).toBe('deny');
  const result = await ledger('term-1', append);
  expect(result.body).toMatchObject({ status: 'failed', code: 'ledger_read_only' });
  expect(seats.ledger('cos', 'incidents').revision).toBe(0);
});

it('lets a non-member ask to bind, raising one operator approval and changing nothing', async () => {
  release();
  const requested: string[] = [];
  release = installSeatLedgerRuntime({
    seats,
    needsYou: (seat, scope) => ({
      ledger: 'needs_you',
      seat,
      scope,
      generatedAt: 1,
      count: 0,
      items: [],
    }),
    bindingRequested: (request) => requested.push(`${request.seat}:${request.role}`),
  });
  const ask = {
    action: 'request_binding',
    seatId: 'cos',
    role: 'worker',
    workerRole: 'PR worker',
    reason: 'Owns the Symposium PRs',
    requestId: '88888888-8888-4888-8888-888888888888',
  };
  const first = await ledger('stranger', ask);
  expect(first).toMatchObject({
    isError: false,
    body: { status: 'pending', replayed: false, request: { chatId: 'stranger', role: 'worker' } },
  });
  expect(requested).toEqual(['cos:worker']);
  expect(seats.memberships('stranger')).toEqual([]);
  // The exact retry reports status and raises no second approval.
  expect((await ledger('stranger', ask)).body).toMatchObject({ status: 'pending', replayed: true });
  expect(requested).toHaveLength(1);
  // Still not a member: reading is refused.
  expect((await ledger('stranger', { action: 'read' })).body).toMatchObject({
    code: 'seat_membership_missing',
  });
  // Ask mode keeps request_binding out, like append.
  sessions.stranger.mode = 'ask';
  const denied = credentialSdkPermission(
    'mcp__mitzo-connections__Ledger',
    ask,
    'client-stranger',
    registry,
    sessions.stranger,
  );
  expect(denied?.behavior).toBe('deny');
  sessions.stranger.mode = 'auto';
  expect(
    (await ledger('stranger', { action: 'request_binding', seatId: 'cos', role: 'term' })).body,
  ).toMatchObject({ code: 'ledger_input_invalid' });
});

it('lets the term register a chat that asked to join, settling its card on the first call and on a retry', async () => {
  release();
  const decided: string[] = [];
  release = installSeatLedgerRuntime({
    seats,
    needsYou: (seat, scope) => ({
      ledger: 'needs_you',
      seat,
      scope,
      generatedAt: 1,
      count: 0,
      items: [],
    }),
    bindingRequested: () => {},
    bindingDecided: (request) => decided.push(`${request.id}:${request.status}`),
  });
  const askId = '99999999-9999-4999-8999-999999999999';
  await ledger('stranger', {
    action: 'request_binding',
    seatId: 'cos',
    role: 'worker',
    workerRole: 'PR worker',
    reason: 'Owns #1600',
    requestId: askId,
  });
  const register = {
    action: 'append',
    ledger: 'workers',
    expectedRevision: 0,
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    source: 'join request',
    entries: [{ key: 'stranger', data: { chatId: 'stranger', role: 'PR worker', state: 'busy' } }],
  };
  const appended = await ledger('term-1', register);
  expect(appended.body).toMatchObject({ status: 'appended', approvedBindings: [askId] });
  expect(decided).toEqual([`${askId}:approved`]);
  // The requester's own retry now reports the approval.
  expect(
    (
      await ledger('stranger', {
        action: 'request_binding',
        seatId: 'cos',
        role: 'worker',
        workerRole: 'PR worker',
        reason: 'Owns #1600',
        requestId: askId,
      })
    ).body,
  ).toMatchObject({ status: 'approved', request: { result: { workersRevision: 1 } } });
  // An exact retry of the term's write settles the card again (idempotent).
  const replayed = await ledger('term-1', register);
  expect(replayed.body).toMatchObject({ status: 'replayed', approvedBindings: [askId] });
  expect(decided).toEqual([`${askId}:approved`, `${askId}:approved`]);
});

it('reports an unavailable store rather than an empty ledger', async () => {
  release();
  const result = await ledger('term-1', { action: 'read' });
  expect(result).toEqual({
    isError: true,
    body: expect.objectContaining({ status: 'failed', code: 'seat_store_unavailable' }),
  });
  release = () => {};
});

it('works with any number of seats: lists them on an unknown id and follows the label policy', async () => {
  // Eight seats besides cos; term-1 holds cos only, so it resolves without a seatId.
  for (let index = 0; index < 8; index += 1)
    seats.createSeat({ title: `Seat ${index}`, seatClass: index % 2 ? 'personal' : 'work' });
  expect((await ledger('term-1', { action: 'read', ledger: 'incidents' })).body).toMatchObject({
    seat: { id: 'cos', readableLabels: ['work', 'personal'] },
  });
  const unknown = await ledger('stranger', {
    action: 'request_binding',
    seatId: 'work-cos',
    role: 'term',
    reason: 'old id',
    requestId: '22222222-2222-4222-8222-222222222222',
  });
  expect(unknown.isError).toBe(true);
  expect(unknown.body.code).toBe('seat_not_found');
  // A chat in no seat learns no seat titles; the operator gives it the id.
  expect(unknown.body.seats).toBeUndefined();
  expect(unknown.body.hint).toMatch(/Seat info/);
  // A work chat sees only work seats, never personal seat titles; and the reverse.
  const fromWork = await ledger('term-1', {
    action: 'request_binding',
    seatId: 'work-cos',
    role: 'worker',
    reason: 'old id',
    requestId: '55555555-5555-4555-8555-555555555555',
  });
  expect(fromWork.body.seats.map((seat: { id: string }) => seat.id)).toEqual([
    'cos',
    'seat-0',
    'seat-2',
    'seat-4',
    'seat-6',
  ]);
  seats.startTerm({
    seatId: 'seat-1',
    chatId: 'stranger',
    reason: 'personal term',
    expectedTerm: 0,
    requestId: crypto.randomUUID(),
  });
  const fromPersonal = await ledger('stranger', {
    action: 'read',
    seatId: 'work-cos',
  });
  expect(fromPersonal.body.seats).toEqual([
    { id: 'seat-1', title: 'Seat 1', seatClass: 'personal' },
    { id: 'seat-3', title: 'Seat 3', seatClass: 'personal' },
    { id: 'seat-5', title: 'Seat 5', seatClass: 'personal' },
    { id: 'seat-7', title: 'Seat 7', seatClass: 'personal' },
  ]);
  // Rows written before the operator narrows the policy stay out of reads.
  await ledger('term-1', {
    action: 'append',
    ledger: 'incidents',
    expectedRevision: 0,
    requestId: '33333333-3333-4333-8333-333333333333',
    source: 's',
    entries: [
      { key: 'disk', data: { incident: 'Disk', status: 'open' } },
      { key: 'kids', label: 'personal', data: { incident: 'School run', status: 'open' } },
    ],
  });
  seats.updateSeat('cos', { readableLabels: ['work'] });
  const read = await ledger('term-1', {
    action: 'read',
    ledger: 'incidents',
    historyAfterRevision: 0,
  });
  expect(read.body.ledgers.incidents.entries.map((entry: { key: string }) => entry.key)).toEqual([
    'disk',
  ]);
  expect(read.body.history.writes[0].entries.map((entry: { key: string }) => entry.key)).toEqual([
    'disk',
  ]);
  // Archived: history stays readable to the former term; writes are refused.
  seats.archiveSeat('cos');
  expect((await ledger('term-1', { action: 'read', ledger: 'incidents' })).body).toMatchObject({
    role: 'former_term',
    seat: { id: 'cos', archivedAt: expect.any(Number) },
  });
  expect(
    (
      await ledger('term-1', {
        action: 'append',
        ledger: 'incidents',
        expectedRevision: 1,
        requestId: '44444444-4444-4444-8444-444444444444',
        source: 's',
        entries: [{ key: 'late', data: { incident: 'Late', status: 'open' } }],
      })
    ).body,
  ).toMatchObject({ code: 'seat_archived' });
});
