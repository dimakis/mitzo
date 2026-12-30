import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrdinaryFreshPermission } from '@mitzo/protocol';
import { EventStore } from '../event-store.js';
import { SeatStore } from '../seat-store.js';
import { handoverSeat, type SeatSnapshotSink } from '../seat-snapshot.js';
import { fakeSeatTelosItems } from './seat-telos-items-fixture.js';
import { derivedUuid, SeatRotationService, type SeatTermLaunch } from '../seat-rotation.js';
import { createSeatTermLauncher } from '../seat-rotation-runtime.js';
import type { SessionLaunchPort } from '../session-launch-service.js';

/**
 * The launcher against the reviewed StartSession owner's real retained-state
 * reads: `createSessionLaunchPort().inspect` and `canResume` over a real event
 * store. Only the owner's chat module (event store and live registry) and the
 * Codex conversation store are supplied; start/resume (provider dispatch) are
 * replaced, since they need an account and a model.
 */
const host = vi.hoisted(() => ({
  events: undefined as unknown as EventStore,
  live: new Set<string>(),
}));
vi.mock('../chat.js', () => ({
  get eventStore() {
    return host.events;
  },
  registry: {
    findBySessionId: (id: string) =>
      host.live.has(id) ? { session: {}, clientId: 'c' } : undefined,
  },
  BASE_REPO: '/nonexistent',
}));
vi.mock('../codex-chat-session.js', () => ({
  getCodexConversationStore: () => ({ hasConversation: () => false }),
}));

const HOUR = 3_600_000;
const cleanup: Array<() => void> = [];
let root: string;
beforeEach(() => {
  // The real port checks free disk; only the disk tests set a floor.
  vi.stubEnv('MITZO_DISK_FLOOR_GB', '0');
  root = mkdtempSync(join(tmpdir(), 'seat-launcher-'));
  host.events = new EventStore(join(root, 'events.db'));
  host.live.clear();
  cleanup.push(() => host.events.close());
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
});

const config = {
  version: 1,
  runtime: {
    version: 1,
    account: { accountId: 'personal', model: 'claude-opus', reasoningEffort: null },
    accountReference: { accountId: 'personal', provider: 'anthropic-claude', profileRevision: '1' },
    agentProfile: { profileId: 'default-mitzo', revision: 1 },
    execution: { location: 'local', targetId: 'mac' },
  },
  mode: 'agent',
  isolation: true,
  repositoryWorkspaceId: null,
  contextBlocks: [],
  extraTools: [],
};
const auth = { id: 'login', expiresAt: Date.now() + 24 * HOUR };

/** The preparation receipt the real Claude startup writes before onPrepared. */
async function prepare(rotationId: string, child: string) {
  const { sessionLaunchRepositoryWorkspaceId } = await import('../session-launch-runtime.js');
  const allocationId = derivedUuid(`seat-rotation:${rotationId}:allocation`);
  const workspaceId = sessionLaunchRepositoryWorkspaceId(allocationId);
  const selection = {
    version: 1 as const,
    agent: { profileId: 'default-mitzo', revision: 1 },
    context: { source: 'none' as const, revision: null },
    permission: createOrdinaryFreshPermission('agent'),
    model: 'claude-opus',
    thinking: null,
  };
  host.events.prepareOrdinarySession(
    {
      sessionId: child,
      repositoryWorkspaceId: workspaceId,
      cwd: join(root, 'task'),
      accountBinding: {
        accountId: 'personal',
        accountLabel: 'Personal',
        provider: 'anthropic-claude',
        model: 'claude-opus',
        profileRevision: '1',
      },
      selectedModel: 'claude-opus',
      reasoningEffort: null,
      mode: 'agent',
    },
    {
      allocationOperationId: allocationId,
      preparationFingerprint: 'a'.repeat(64),
      settings: {
        binding: {
          version: 2,
          account: { accountId: 'personal', provider: 'anthropic-claude', profileRevision: '1' },
          harness: { implementation: 'claude-sdk' },
          execution: { location: 'local', targetId: 'mac', targetRevision: '1' },
        },
        selection,
        repositoryWorkspaceId: workspaceId,
      },
    },
  );
}
/** The first command the real owner records before any dispatch effect. */
function admit(rotationId: string, child: string) {
  host.events.insertSendCommand(derivedUuid(`seat-rotation:${rotationId}:command`), child, {
    text: 'handover',
  });
}

async function realPort(overrides: Partial<SessionLaunchPort> = {}): Promise<SessionLaunchPort> {
  const { createSessionLaunchPort } = await import('../session-launch-runtime.js');
  return { ...createSessionLaunchPort(), ...overrides };
}
function launcher(port: SessionLaunchPort) {
  const real = createSeatTermLauncher({
    events: host.events,
    isLive: (id) => host.live.has(id),
    port: async () => port,
    bindOperator: () => () => undefined,
    isLoginCurrent: () => true,
  });
  // The old term's account settings are not part of this contract.
  return { ...real, configure: () => config };
}
const launch = (rotationId: string, childSessionId: string | null = null): SeatTermLaunch => ({
  rotationId,
  childSessionId,
  config,
  prompt: 'Term 2 started automatically',
  title: 'Seat · Term 2',
  auth,
  onPrepared: () => undefined,
});

describe('createSeatTermLauncher.inspect with the real launch owner', () => {
  it('reads a dead attempt with nothing prepared as resumable (the owner calls a "starting" record uncertain)', async () => {
    const port = await realPort();
    const id = randomUUID();
    const retained = {
      proposalId: randomUUID(),
      requestId: randomUUID(),
      sourceSessionId: 'x',
      title: 't',
      prompt: 'p',
      configuration: config as never,
      revision: 1,
      state: 'starting' as const,
      childSessionId: null,
      createdAt: 1,
      updatedAt: 1,
      allocationId: derivedUuid(`seat-rotation:${id}:allocation`),
      commandId: derivedUuid(`seat-rotation:${id}:command`),
      preparationId: null,
    };
    const authority = {
      operatorConnectionId: 'c',
      authSessionId: auth.id,
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
    };
    // Root cause of the reviewed defect: inspect alone says "uncertain".
    expect(await port.inspect(retained, authority)).toEqual({ accepted: false, uncertain: true });
    expect(await launcher(port).inspect(launch(id))).toEqual({
      childSessionId: null,
      state: 'resumable',
    });
  });

  it('reads a prepared chat with no command as resumable, and as in flight while it is live', async () => {
    const id = randomUUID();
    await prepare(id, 'term-chat');
    const l = launcher(await realPort());
    expect(await l.inspect(launch(id))).toEqual({
      childSessionId: 'term-chat',
      state: 'resumable',
    });
    host.live.add('term-chat');
    expect(await l.inspect(launch(id))).toEqual({
      childSessionId: 'term-chat',
      state: 'in_flight',
    });
  });

  it('reads an admitted handover command as admitted (the owner itself refuses to resume it)', async () => {
    const id = randomUUID();
    await prepare(id, 'term-chat');
    admit(id, 'term-chat');
    const port = await realPort();
    const authority = {
      operatorConnectionId: 'c',
      authSessionId: auth.id,
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
    };
    await expect(
      port.canResume!(
        {
          proposalId: randomUUID(),
          requestId: randomUUID(),
          sourceSessionId: 'x',
          title: 't',
          prompt: 'p',
          configuration: config as never,
          revision: 1,
          state: 'failed',
          childSessionId: null,
          createdAt: 1,
          updatedAt: 1,
          allocationId: derivedUuid(`seat-rotation:${id}:allocation`),
          commandId: derivedUuid(`seat-rotation:${id}:command`),
          preparationId: null,
        },
        authority,
      ),
    ).rejects.toThrow('An admitted command already exists');
    expect(await launcher(port).inspect(launch(id))).toEqual({
      childSessionId: 'term-chat',
      state: 'admitted',
    });
  });

  it('reports the owner refusal as blocked with its reason', async () => {
    const id = randomUUID();
    const l = launcher(await realPort());
    // A known child without its preparation receipt cannot be proven ours.
    expect(await l.inspect(launch(id, 'orphan-chat'))).toEqual({
      childSessionId: 'orphan-chat',
      state: 'blocked',
      reason: expect.stringContaining('Original workspace ownership is unavailable'),
    });
  });
});

describe('rotation with the real launch owner', () => {
  function service(port: SessionLaunchPort, clock: { value: number }) {
    const seats = new SeatStore(join(root, 'seats.db'), () => clock.value);
    const saved: unknown[] = [];
    const sink: SeatSnapshotSink = (input) => {
      saved.push(input);
      return {
        id: 'a'.repeat(32),
        revision: saved.length,
        sha256: createHash('sha256').update(input.bytes).digest('hex'),
      };
    };
    const rotation = new SeatRotationService({
      seats,
      launcher: launcher(port),
      observe: () => ({ context: 0.8, compacted: false, busy: false, stuckSince: null }),
      authority: () => auth,
      handover: (input) => handoverSeat({ seats, sink, items: fakeSeatTelosItems(), ...input }),
      moveCheckIns: () => ({ timers: [], queuedMessages: 0, detached: [] }),
      movePrWatch: () => ({ moved: [], autoFixRevoked: [], skipped: [], pending: false }),
      now: () => clock.value,
    });
    const close = () => {
      rotation.close();
      seats.close();
    };
    cleanup.push(close);
    return { seats, rotation, close };
  }
  function bind(seats: SeatStore) {
    seats.createSeat({ id: 'cos', title: 'PR train', telosItemId: 'item0001' });
    seats.startTerm({
      seatId: 'cos',
      chatId: 'chat-a',
      reason: 'bound',
      expectedTerm: 0,
      requestId: randomUUID(),
    });
  }

  it('retries a failed launch through resume and completes (never stuck as uncertain)', async () => {
    const clock = { value: Date.now() };
    const resume = vi.fn<NonNullable<SessionLaunchPort['resume']>>(
      async (record, _a, onPrepared) => {
        const rotationId = record.sourceSessionId.replace('seat-rotation:', '');
        await prepare(rotationId, 'term-chat');
        onPrepared('term-chat', 'ws');
        admit(rotationId, 'term-chat');
      },
    );
    const port = await realPort({
      start: vi.fn(async () => {
        throw new Error('workspace preparation failed');
      }),
      resume,
    });
    const { seats, rotation } = service(port, clock);
    bind(seats);
    clock.value += 3 * HOUR;
    await rotation.tick();
    const open = seats.openRotation('cos')!;
    expect(open).toMatchObject({ state: 'launching', lastError: { code: 'launch_failed' } });
    expect(seats.ledger('cos', 'incidents').entries[0]!.data.status).toBe('open');

    clock.value += 60_000;
    await rotation.tick();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(seats.seat('cos').currentTerm).toMatchObject({ term: 2, chatId: 'term-chat' });
    expect(seats.rotationReceipts('cos')[0]).toMatchObject({ handover: 'admitted' });
    expect(seats.ledger('cos', 'incidents').entries[0]!.data.status).toBe('resolved');
  });

  it('keeps the current term while disk is below the floor, then rotates once there is space', async () => {
    const clock = { value: Date.now() };
    const launched = vi.fn<NonNullable<SessionLaunchPort['resume']>>(
      async (record, _a, onPrepared) => {
        const rotationId = record.sourceSessionId.replace('seat-rotation:', '');
        await prepare(rotationId, 'term-chat');
        onPrepared('term-chat', 'ws');
        admit(rotationId, 'term-chat');
      },
    );
    const { seats, rotation } = service(
      await realPort({ start: launched, resume: launched }),
      clock,
    );
    bind(seats);
    clock.value += 3 * HOUR;
    vi.stubEnv('MITZO_DISK_FLOOR_GB', '99999999');
    // The first launch and its retry: neither prepares a chat.
    await rotation.tick();
    clock.value += HOUR;
    await rotation.tick();
    expect(launched).not.toHaveBeenCalled();
    expect(seats.seat('cos').currentTerm).toMatchObject({ term: 1, chatId: 'chat-a' });
    expect(seats.openRotation('cos')!.lastError).toMatchObject({
      code: 'launch_no_space',
      message: expect.stringMatching(
        /^Not enough disk: .* need 99999999 GB\. Nothing was started\./,
      ),
    });
    expect(seats.ledger('cos', 'incidents').entries[0]!.data.status).toBe('open');

    vi.stubEnv('MITZO_DISK_FLOOR_GB', '0');
    clock.value += HOUR;
    await rotation.tick();
    expect(launched).toHaveBeenCalledTimes(1);
    expect(seats.seat('cos').currentTerm).toMatchObject({ term: 2, chatId: 'term-chat' });
    expect(seats.rotationReceipts('cos')[0]).toMatchObject({ handover: 'admitted' });
    expect(seats.ledger('cos', 'incidents').entries[0]!.data.status).toBe('resolved');
  });

  it('records a failed handover when the new chat stopped before running it', async () => {
    const clock = { value: Date.now() };
    const port = await realPort({
      start: vi.fn(async (record, _a, onPrepared) => {
        const rotationId = record.sourceSessionId.replace('seat-rotation:', '');
        await prepare(rotationId, 'term-chat');
        onPrepared('term-chat', 'ws');
        admit(rotationId, 'term-chat');
        throw new Error('workspace claim refused');
      }),
      stoppedBeforeWork: vi.fn(async () => true),
    });
    const { seats, rotation } = service(port, clock);
    bind(seats);
    clock.value += 3 * HOUR;
    await rotation.tick();
    clock.value += HOUR;
    await rotation.tick();
    // Never reported as a handover that reached the term.
    const receipt = seats.rotationReceipts('cos')[0]!;
    expect(receipt).toMatchObject({ handover: 'failed', toChatId: 'term-chat' });
    const row = seats
      .ledger('cos', 'incidents')
      .entries.find((entry) => entry.key === `seat-handover-${receipt.handoverId}`)!;
    expect(row.data).toMatchObject({ status: 'open' });
    expect(String(row.data.action)).toContain('start a new term from Seat info');
  });

  it('resumes after a restart between preparation and dispatch, with one chat and one new term', async () => {
    const clock = { value: Date.now() };
    let rotationId = '';
    const first = service(
      await realPort({
        start: vi.fn(async (record, _a, onPrepared) => {
          rotationId = record.sourceSessionId.replace('seat-rotation:', '');
          await prepare(rotationId, 'term-chat');
          onPrepared('term-chat', 'ws');
          return new Promise<void>(() => undefined); // process dies before dispatch
        }),
      }),
      clock,
    );
    bind(first.seats);
    clock.value += 3 * HOUR;
    void first.rotation.tick();
    await vi.waitFor(() => expect(first.seats.seat('cos').currentTerm!.term).toBe(2));
    first.close();

    const resume = vi.fn<NonNullable<SessionLaunchPort['resume']>>(
      async (record, _a, onPrepared) => {
        expect(record.allocationId).toBe(derivedUuid(`seat-rotation:${rotationId}:allocation`));
        onPrepared('term-chat', 'ws');
        admit(rotationId, 'term-chat');
      },
    );
    const start = vi.fn();
    const second = service(await realPort({ start, resume }), clock);
    await second.rotation.tick();
    expect(start).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(second.seats.terms('cos').map((t) => t.chatId)).toEqual(['chat-a', 'term-chat']);
    expect(second.seats.openRotation('cos')).toBeNull();
  });

  it('completes after a restart once the handover command was admitted, without resuming', async () => {
    const clock = { value: Date.now() };
    let rotationId = '';
    const first = service(
      await realPort({
        start: vi.fn(async (record, _a, onPrepared) => {
          rotationId = record.sourceSessionId.replace('seat-rotation:', '');
          await prepare(rotationId, 'term-chat');
          onPrepared('term-chat', 'ws');
          admit(rotationId, 'term-chat');
          return new Promise<void>(() => undefined); // dies while the turn runs
        }),
      }),
      clock,
    );
    bind(first.seats);
    clock.value += 3 * HOUR;
    void first.rotation.tick();
    await vi.waitFor(() => expect(first.seats.seat('cos').currentTerm!.term).toBe(2));
    first.close();

    const resume = vi.fn();
    const second = service(await realPort({ start: vi.fn(), resume }), clock);
    await second.rotation.tick();
    expect(resume).not.toHaveBeenCalled();
    expect(second.seats.rotationReceipts('cos')[0]).toMatchObject({
      handover: 'admitted',
      toChatId: 'term-chat',
    });
    expect(second.seats.terms('cos')).toHaveLength(2);
  });
});
