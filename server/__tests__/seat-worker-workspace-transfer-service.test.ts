import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SeatStore } from '../seat-store.js';
import {
  derivedUuid,
  SeatRotationService,
  type SeatRotationPorts,
  type SeatTermLaunch,
  type SeatTermLaunchInspection,
  type SeatWorkerFlushState,
  type SeatWorkerWorkspaceDecision,
  type SeatWorkerWorkspacePorts,
} from '../seat-rotation.js';
import type { AuthSession } from '../interactive-auth-core.js';
import { WorkspaceTransferError } from '../workspace-transfer.js';
import type { WorkerGitState } from '../worker-workspace-git.js';

// Worker rotation part B2 (docs/features/worker-rotation.md, "Workspace
// transfer"): the rotation's workspace step, its fallback, give-back and
// restarts, with a fake custody owner over a real SeatStore.
const MIN = 60_000;
const HOUR = 60 * MIN;
const auth = { id: 'login-1', expiresAt: Number.MAX_SAFE_INTEGER } as AuthSession;
const GIT: WorkerGitState = {
  branch: 'feat/landing',
  head: 'abcdef0123456789abcdef0123456789abcdef01',
  upstream: 'origin/feat/landing',
  ahead: 2,
  behind: 0,
  dirty: 1,
  dirtyPaths: ['server/app.ts'],
  untracked: 0,
  untrackedPaths: [],
  stashes: 1,
  stashEntries: ['stash@{0}: On feat/landing: wip'],
};

/** In-memory custody: who holds workspace `ws-1` (a chat, or a rotation holder). */
class FakeCustody {
  owner: { kind: 'chat' | 'rotation'; id: string } = { kind: 'chat', id: 'w1' };
  releases = 0;
  adoptions = 0;
  returns = 0;
  refusal: SeatWorkerWorkspaceDecision | null = null;
  /** The custody record's `returnPending` (a refused child not proven stopped). */
  pending: {
    rotationId: string;
    workspaceId: string;
    holder: string;
    since: number;
    escalatedAt: number | null;
  } | null = null;
  /** What the port does when the child's proof fails: record returnPending, then refuse. */
  refuseReturn(holder: string, now: number) {
    this.pending ??= {
      rotationId: holder,
      workspaceId: 'ws-1',
      holder,
      since: now,
      escalatedAt: null,
    };
    throw new WorkspaceTransferError('owner_running', 'not stopped', {
      cause: new Error('uncertain command'),
    });
  }
  /** The port: transfer is idempotent per holder, like releaseForRotation. */
  readonly port: SeatWorkerWorkspacePorts = {
    transfer: vi.fn(async ({ holder, chatId }) => {
      if (this.refusal) return this.refusal;
      if (this.owner.kind === 'rotation' && this.owner.id === holder)
        return { mode: 'transferred', workspaceId: 'ws-1' } as const;
      if (this.owner.kind !== 'chat' || this.owner.id !== chatId)
        return { mode: 'fresh', workspaceId: 'ws-1', reason: 'another_owner' } as const;
      this.owner = { kind: 'rotation', id: holder };
      this.releases++;
      return { mode: 'transferred', workspaceId: 'ws-1' } as const;
    }),
    gitState: vi.fn(async () => GIT),
    pendingReturns: vi.fn(() => (this.pending ? [this.pending] : [])),
    markReturnEscalated: vi.fn(({ at }: { at: number }) => {
      if (!this.pending || this.pending.escalatedAt !== null) return false;
      this.pending.escalatedAt = at;
      return true;
    }),
    giveBack: vi.fn(({ holder }) => {
      if (this.owner.kind === 'chat' && this.owner.id === 'w1') return;
      if (this.owner.kind === 'rotation' && this.owner.id !== holder) throw Error('not ours');
      this.owner = { kind: 'chat', id: 'w1' };
      this.returns++;
    }),
  };
  /** What the Claude launch path does before onPrepared. */
  adopt(launch: SeatTermLaunch, child: string) {
    if (!launch.workspace) return;
    if (this.owner.kind === 'chat' && this.owner.id === child) return;
    if (this.owner.kind !== 'rotation' || this.owner.id !== launch.workspace.holder)
      throw new WorkspaceTransferError('workspace_locked', 'This rotation does not hold it');
    this.owner = { kind: 'chat', id: child };
    this.adoptions++;
  }
}

let dir: string;
let seats: SeatStore;
let clock: { value: number };
let flushStates: Map<string, SeatWorkerFlushState>;
let custody: FakeCustody;
let start: ReturnType<typeof vi.fn<(launch: SeatTermLaunch) => Promise<void>>>;
let inspect: ReturnType<
  typeof vi.fn<(launch: SeatTermLaunch) => Promise<SeatTermLaunchInspection>>
>;
let resume: ReturnType<typeof vi.fn<(launch: SeatTermLaunch) => Promise<void>>>;
let closeChat: ReturnType<typeof vi.fn<(chatId: string, reason: string) => void>>;
let stopChat: ReturnType<typeof vi.fn<(chatId: string) => void>>;
let ports: SeatRotationPorts;
let service: SeatRotationService;
const SUCCESSOR = 'w1-next';
/** The real launcher's order: adopt, then onPrepared (which commits), then dispatch. */
const prepares = async (launch: SeatTermLaunch) => {
  custody.adopt(launch, SUCCESSOR);
  launch.onPrepared(SUCCESSOR);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-worker-workspace-'));
  clock = { value: 1_000_000 };
  seats = new SeatStore(join(dir, 'seats.db'), () => clock.value);
  seats.createSeat({ id: 'cos', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  seats.startTerm({
    seatId: 'cos',
    chatId: 'term-1',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  seats.registerWorker({
    seatId: 'cos',
    chatId: 'w1',
    role: 'Land #1518',
    requestId: randomUUID(),
  });
  flushStates = new Map();
  custody = new FakeCustody();
  start = vi.fn(prepares);
  inspect = vi.fn();
  resume = vi.fn(prepares);
  closeChat = vi.fn();
  stopChat = vi.fn();
  ports = {
    seats,
    launcher: { configure: vi.fn(() => ({ account: 'same' })), start, inspect, resume },
    observe: (chatId) => ({
      context: chatId === 'w1' ? 0.9 : 0.2,
      compacted: false,
      busy: false,
      stuckSince: null,
    }),
    authority: () => auth,
    handover: () => {
      throw new Error('no term rotation in these tests');
    },
    moveCheckIns: vi.fn(() => ({ timers: [], queuedMessages: 0, detached: [] })),
    movePrWatch: vi.fn(() => ({ moved: [], autoFixRevoked: [], skipped: [], pending: false })),
    workers: {
      facts: () => ({ chatExists: true, prWatch: 1, liveTimers: 0, lastTurnAt: null }),
      deliverFlush: vi.fn((input) => {
        flushStates.set(input.deliveryId, 'pending');
      }),
      flushState: (id) => flushStates.get(id) ?? 'absent',
      cancelFlush: vi.fn(),
      closeChat,
      stopChat,
      workspace: custody.port,
    },
    now: () => clock.value,
  };
  service = new SeatRotationService(ports);
  clock.value += HOUR;
});
afterEach(() => {
  service.close();
  seats.close();
  rmSync(dir, { recursive: true, force: true });
});

const report = (chatId: string) =>
  seats.append({
    seatId: 'cos',
    ledger: 'workers',
    chatId,
    expectedRevision: seats.ledger('cos', 'workers').revision,
    requestId: randomUUID(),
    source: 'report',
    entries: [{ key: chatId, data: { chatId, role: 'Land #1518', state: 'busy' } }],
  });
const rotationOf = () => seats.latestWorkerRotation('w1')!;
const workspaceIncidents = () =>
  seats.ledger('cos', 'incidents').entries.filter((row) => row.key.startsWith('worker-workspace-'));
const incidentWrites = () => seats.history('cos', 'incidents').writes.length;
/** Flush with a fresh row write; the next tick runs the workspace step and launches. */
const flushed = async (attempt = 1) => {
  await service.tick();
  const rotation = rotationOf();
  report('w1');
  flushStates.set(derivedUuid(`${rotation.id}:flush:${attempt}`), 'settled');
  return rotation;
};
/** A new service over the same store: what a server restart resumes from. */
const restart = () => {
  service.close();
  service = new SeatRotationService(ports);
};

describe('the workspace step', () => {
  it('hands the successor its predecessor’s workspace, with its git state in the handover', async () => {
    const rotation = await flushed();
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect({ releases: custody.releases, adoptions: custody.adoptions }).toEqual({
      releases: 1,
      adoptions: 1,
    });
    const launch = start.mock.calls[0]![0];
    expect(launch.workspace).toEqual({ workspaceId: 'ws-1', holder: rotation.id });
    expect(launch.prompt).toContain(
      'You continue in your predecessor’s repository task workspace `ws-1`',
    );
    expect(launch.prompt).toContain('nothing was cleaned, reset, checked out or stashed');
    expect(launch.prompt).toContain('"feat/landing" at abcdef012345');
    expect(launch.prompt).toContain('Uncommitted changes: 1 ("server/app.ts")');
    expect(launch.prompt).toContain('Stashes: 1 ("stash@{0}: On feat/landing: wip")');
    expect(seats.rotation(rotation.id).receipt?.workspace).toEqual({
      mode: 'transferred',
      workspaceId: 'ws-1',
    });
    expect(workspaceIncidents()).toEqual([]);
  });

  it('falls back to a fresh workspace with the reason, one Incident, and no adoption', async () => {
    custody.refusal = { mode: 'fresh', workspaceId: 'ws-1', reason: 'owner_running' };
    const rotation = await flushed();
    await service.tick();
    const launch = start.mock.calls[0]![0];
    expect(launch.workspace).toBeUndefined();
    expect(launch.prompt).toContain('A fresh workspace (reason: `owner_running`)');
    expect(seats.rotation(rotation.id).receipt?.workspace).toEqual({
      mode: 'fresh',
      workspaceId: 'ws-1',
      reason: 'owner_running',
    });
    expect(workspaceIncidents()).toHaveLength(1);
    expect(workspaceIncidents()[0]!.data.incident).toContain('owner_running');
  });

  it('falls back explicitly for a Codex successor (runtime_not_supported), never silently', async () => {
    custody.refusal = { mode: 'fresh', workspaceId: 'ws-1', reason: 'runtime_not_supported' };
    const rotation = await flushed();
    await service.tick();
    expect(seats.rotation(rotation.id).receipt?.workspace).toMatchObject({
      mode: 'fresh',
      reason: 'runtime_not_supported',
    });
    expect(String(workspaceIncidents()[0]!.data.incident)).toContain('runtime_not_supported');
  });

  it('writes at most one workspace Incident per rotation; repeats write nothing', async () => {
    custody.refusal = { mode: 'fresh', workspaceId: null, reason: 'no_workspace' };
    seats.registerWorker({
      seatId: 'cos',
      chatId: 'w2',
      role: 'Land #1519',
      requestId: randomUUID(),
    });
    ports.observe = (chatId) => ({
      context: chatId.startsWith('w') ? 0.9 : 0.2,
      compacted: false,
      busy: false,
      stuckSince: null,
    });
    // The step runs, then the freeze fails, so the next ticks repeat the step.
    vi.spyOn(seats, 'updateRotationPlan').mockImplementation(() => {
      throw new Error('disk full');
    });
    clock.value += HOUR;
    await service.tick();
    for (const chatId of ['w1', 'w2']) {
      const rotation = seats.latestWorkerRotation(chatId);
      expect(rotation, chatId).not.toBeNull();
      if (!rotation) return;
      report(chatId);
      flushStates.set(derivedUuid(`${rotation.id}:flush:1`), 'settled');
    }
    await service.tick();
    expect(workspaceIncidents()).toHaveLength(2);
    const writes = incidentWrites();
    for (let i = 0; i < 3; i++) {
      clock.value += 15 * MIN;
      await service.tick();
    }
    expect(workspaceIncidents()).toHaveLength(2);
    expect(
      seats
        .history('cos', 'incidents')
        .writes.slice(writes)
        .filter((write) =>
          write.entries.some((entry) => entry.key.startsWith('worker-workspace-')),
        ),
    ).toEqual([]);
  });
});

describe('giving the workspace back', () => {
  it('returns custody to the predecessor when the rotation is cancelled before its commit', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async () => {
      throw new Error('launch failed');
    });
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'rotation', id: rotation.id });
    service.cancelWorkerRotation('cos', 'w1');
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'returned' });
  });

  it('returns custody on deferral, and the next attempt transfers again under its own identity', async () => {
    const rotation = await flushed();
    start.mockImplementation(async () => {
      throw new Error('launch failed');
    });
    inspect.mockResolvedValue({ childSessionId: null, state: 'resumable' });
    await service.tick();
    clock.value += 31 * MIN;
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('deferred');
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(custody.returns).toBe(1);
    // The next attempt re-flushes, then transfers under `<id>:attempt-2`.
    start.mockImplementation(prepares);
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    report('w1');
    flushStates.set(derivedUuid(`${rotation.id}:flush:2`), 'settled');
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(start.mock.calls.at(-1)![0].workspace).toEqual({
      workspaceId: 'ws-1',
      holder: `${rotation.id}:attempt-2`,
    });
    expect(seats.rotation(rotation.id).receipt?.workspace).toMatchObject({ mode: 'transferred' });
  });

  it('releases the worker at once when the successor refuses the adoption, and starts the next one fresh', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async () => {
      throw new WorkspaceTransferError('runtime_not_supported', 'Codex cannot adopt yet');
    });
    await service.tick();
    expect(seats.rotation(rotation.id)).toMatchObject({
      state: 'deferred',
      lastError: { code: 'workspace_adoption_refused' },
    });
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    report('w1');
    flushStates.set(derivedUuid(`${rotation.id}:flush:2`), 'settled');
    await service.tick();
    expect(start.mock.calls.at(-1)![0].workspace).toBeUndefined();
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(seats.rotation(rotation.id).receipt?.workspace).toEqual({
      mode: 'fresh',
      workspaceId: 'ws-1',
      reason: 'runtime_not_supported',
    });
    expect(workspaceIncidents()).toHaveLength(1);
  });
});

describe('a give-back that fails or is interrupted', () => {
  it('is retried every tick after a cancel until custody is back, never forgotten', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async () => {
      throw new Error('launch failed');
    });
    await service.tick();
    vi.mocked(custody.port.giveBack).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    service.cancelWorkerRotation('cos', 'w1');
    expect(seats.rotation(rotation.id).state).toBe('superseded');
    expect(custody.owner).toEqual({ kind: 'rotation', id: rotation.id });
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'recorded' });
    expect(workspaceIncidents()).toHaveLength(1);
    // A restart (or the next tick) repairs it.
    restart();
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'returned' });
    await service.tick();
    expect(custody.port.giveBack).toHaveBeenCalledTimes(2);
  });

  it('is completed before a deferred rotation transfers again under its next identity', async () => {
    const rotation = await flushed();
    start.mockImplementation(async () => {
      throw new Error('launch failed');
    });
    inspect.mockResolvedValue({ childSessionId: null, state: 'resumable' });
    await service.tick();
    clock.value += 31 * MIN;
    // The process stops inside the give-back of the deferral.
    vi.mocked(custody.port.giveBack).mockImplementationOnce(() => {
      throw new Error('process died');
    });
    await service.tick();
    expect(seats.rotation(rotation.id).state).toBe('deferred');
    expect(custody.owner).toEqual({ kind: 'rotation', id: rotation.id });
    start.mockImplementation(prepares);
    clock.value = seats.rotation(rotation.id).nextAttemptAt!;
    await service.tick();
    report('w1');
    flushStates.set(derivedUuid(`${rotation.id}:flush:2`), 'settled');
    await service.tick();
    expect(custody.returns).toBe(1);
    expect(custody.releases).toBe(2);
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(start.mock.calls.at(-1)![0].workspace?.holder).toBe(`${rotation.id}:attempt-2`);
  });
});

describe('a child that adopted the workspace, then was refused before the commit', () => {
  /** The launch adopts; then the term removes the worker, so the commit
   * refuses (worker_rotation_conflict) and the rotation is superseded. */
  const adoptedThenRefused = async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async (launch) => {
      custody.adopt(launch, SUCCESSOR);
      seats.append({
        seatId: 'cos',
        ledger: 'workers',
        chatId: 'term-1',
        expectedRevision: seats.ledger('cos', 'workers').revision,
        requestId: randomUUID(),
        source: 'term removes the worker',
        entries: [{ key: 'w1', op: 'close' }],
      });
      launch.onPrepared(SUCCESSOR);
    });
    await service.tick();
    return rotation;
  };

  it('stops the child, gives the tree back, and only then closes the child', async () => {
    const rotation = await adoptedThenRefused();
    expect(seats.rotation(rotation.id).state).toBe('superseded');
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'returned' });
    const stop = stopChat.mock.invocationCallOrder.at(-1)!;
    const giveBack = vi.mocked(custody.port.giveBack).mock.invocationCallOrder.at(-1)!;
    const close = closeChat.mock.invocationCallOrder.at(-1)!;
    expect(stopChat).toHaveBeenCalledWith(SUCCESSOR);
    expect(closeChat).toHaveBeenCalledWith(SUCCESSOR, expect.any(String));
    expect(stop).toBeLessThan(giveBack);
    expect(giveBack).toBeLessThan(close);
  });

  it('keeps the tree with the unclosed child while the proof fails (returnPending), then completes', async () => {
    vi.mocked(custody.port.giveBack).mockImplementation(({ holder }) =>
      custody.refuseReturn(holder, clock.value),
    );
    const rotation = await adoptedThenRefused();
    const since = custody.pending!.since;
    await service.tick();
    await service.tick();
    // Custody stays with the child; the child is not closed; one Incident names both.
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(closeChat).not.toHaveBeenCalled();
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({
      step: 'recorded',
      pendingChild: SUCCESSOR,
    });
    const incidents = workspaceIncidents();
    expect(incidents).toHaveLength(1);
    expect(String(incidents[0]!.data.incident)).toContain(SUCCESSOR);
    expect(String(incidents[0]!.data.incident)).toContain('uncertain command');
    expect(String(incidents[0]!.data.action)).toContain('w1');
    // The Incident names the concrete remedy, not an action that does not exist.
    expect(String(incidents[0]!.data.action)).toContain(
      `stop the successor chat /chat/${SUCCESSOR}`,
    );
    // Each tick retakes the proof; once it holds, steps 3-4 complete.
    expect(vi.mocked(custody.port.giveBack).mock.calls.length).toBeGreaterThanOrEqual(3);
    // The clock is returnPending.at: just before 30 min, nothing escalates...
    clock.value = since + 30 * MIN - 1;
    await service.tick();
    expect(custody.pending!.escalatedAt).toBeNull();
    const before = incidentWrites();
    // ...at 30 min the Incident is updated exactly once and escalatedAt recorded.
    clock.value = since + 30 * MIN;
    await service.tick();
    expect(incidentWrites()).toBe(before + 1);
    expect(custody.pending!.escalatedAt).toBe(since + 30 * MIN);
    expect(custody.port.markReturnEscalated).toHaveBeenCalledTimes(1);
    const escalated = workspaceIncidents();
    expect(escalated).toHaveLength(1);
    expect(String(escalated[0]!.data.incident)).toMatch(/no writer for over 30 min/);
    expect(String(escalated[0]!.data.action)).toContain('Operator needed');
    // Later ticks, and a restart, write nothing more.
    const writes = incidentWrites();
    await service.tick();
    restart();
    clock.value += 10 * MIN;
    await service.tick();
    expect(incidentWrites()).toBe(writes);
    expect(
      vi.mocked(custody.port.markReturnEscalated).mock.results.filter((r) => r.value),
    ).toHaveLength(1);
    vi.mocked(custody.port.giveBack).mockImplementation(({ holder }) => {
      if (holder !== rotation.id) throw Error('not ours');
      custody.owner = { kind: 'chat', id: 'w1' };
    });
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(closeChat).toHaveBeenCalledWith(SUCCESSOR, expect.any(String));
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'returned' });
  });

  it('reconciles every pending return the custody owner lists, whatever the rotation state', async () => {
    vi.mocked(custody.port.giveBack).mockImplementation(({ holder }) =>
      custody.refuseReturn(holder, clock.value),
    );
    const rotation = await adoptedThenRefused();
    // Only the custody owner's scan names it (no rotation-side sweep).
    vi.spyOn(seats, 'workerRotationsAwaitingGiveBack').mockReturnValue([]);
    expect(custody.port.pendingReturns()).toMatchObject([{ rotationId: rotation.id }]);
    vi.mocked(custody.port.giveBack).mockImplementation(() => {
      custody.owner = { kind: 'chat', id: 'w1' };
    });
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(closeChat).toHaveBeenCalledWith(SUCCESSOR, expect.any(String));
    // No rotation retry: nothing launched or flushed again.
    expect(start).toHaveBeenCalledTimes(1);
    expect(seats.rotation(rotation.id).state).toBe('superseded');
  });

  it('adopted → refused: a restart before the give-back completes it through the rotation', async () => {
    vi.mocked(custody.port.giveBack).mockImplementationOnce(() => {
      throw new Error('process died');
    });
    const rotation = await adoptedThenRefused();
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(closeChat).not.toHaveBeenCalled();
    restart();
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: 'w1' });
    expect(closeChat).toHaveBeenCalledTimes(1);
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'returned' });
  });
});

describe('a restart between steps resumes through the rotation only', () => {
  it('released → recorded: the git state is recorded after the restart, without a second release', async () => {
    const rotation = await flushed();
    // The process stops after the release was recorded, before the git state is.
    const record = seats.recordWorkerWorkspace.bind(seats);
    const write = vi.spyOn(seats, 'recordWorkerWorkspace').mockImplementation((id, next) => {
      if (next.step === 'recorded') throw new Error('process died');
      return record(id, next);
    });
    await service.tick();
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'released' });
    write.mockRestore();
    restart();
    clock.value += 5 * MIN;
    await service.tick();
    expect(custody.port.transfer).toHaveBeenCalledTimes(1);
    expect(custody.releases).toBe(1);
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(seats.rotation(rotation.id).state).toBe('completed');
  });

  it('a crash between the custody move and its record re-asks the owner, which never releases twice', async () => {
    const rotation = await flushed();
    const transfer = vi.mocked(custody.port.transfer);
    const real = transfer.getMockImplementation()!;
    transfer.mockImplementationOnce(async (input) => {
      await real(input);
      throw new Error('process died after the release');
    });
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'rotation', id: rotation.id });
    expect(seats.workerWorkspace(rotation.id)).toBeNull();
    restart();
    clock.value += 5 * MIN;
    await service.tick();
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(custody.releases).toBe(1);
    expect(seats.rotation(rotation.id).receipt?.workspace).toMatchObject({ mode: 'transferred' });
  });

  it('recorded → adopted: the frozen launch adopts once after the restart', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async () => {
      throw new Error('process died before the launch prepared anything');
    });
    await service.tick();
    expect(seats.workerWorkspace(rotation.id)).toMatchObject({ step: 'recorded' });
    expect(custody.owner).toEqual({ kind: 'rotation', id: rotation.id });
    restart();
    inspect.mockResolvedValue({ childSessionId: null, state: 'resumable' });
    clock.value += MIN;
    await service.tick();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]![0].workspace).toEqual({
      workspaceId: 'ws-1',
      holder: rotation.id,
    });
    expect({ releases: custody.releases, adoptions: custody.adoptions }).toEqual({
      releases: 1,
      adoptions: 1,
    });
    expect(seats.rotation(rotation.id).state).toBe('completed');
  });

  it('adopted → committed: the restarted launch commits the successor that already owns the tree', async () => {
    const rotation = await flushed();
    start.mockImplementationOnce(async (launch) => {
      custody.adopt(launch, SUCCESSOR);
      throw new Error('process died before onPrepared');
    });
    await service.tick();
    expect(custody.owner).toEqual({ kind: 'chat', id: SUCCESSOR });
    expect(seats.rotation(rotation.id).state).toBe('launching');
    restart();
    inspect.mockResolvedValue({ childSessionId: SUCCESSOR, state: 'resumable' });
    clock.value += MIN;
    await service.tick();
    expect(seats.rotation(rotation.id)).toMatchObject({ state: 'completed', newChatId: SUCCESSOR });
    expect({ releases: custody.releases, adoptions: custody.adoptions }).toEqual({
      releases: 1,
      adoptions: 1,
    });
    expect(custody.port.giveBack).not.toHaveBeenCalled();
  });
});
