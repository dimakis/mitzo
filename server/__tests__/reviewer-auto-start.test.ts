import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readonlyReviewerProfileDefinition,
  type SeatReviewerAutoStartPolicy,
  type SessionLaunchConfig,
} from '@mitzo/protocol';
import { EventStore } from '../event-store.js';
import { PR_WATCH_AUTHOR, SeatError, SeatStore } from '../seat-store.js';
import { SessionLaunchStore } from '../session-launch-store.js';
import { SessionLaunchService } from '../session-launch-service.js';
import { DiskSpaceFloorError } from '../disk-guard.js';
import { SessionPromptStore } from '../session-prompt-store.js';
import { sessionPromptText } from '../session-prompt-dispatch.js';
import {
  decideReviewerAutoStart,
  installReviewerAutoStart,
  modelFamily,
  ReviewerLifecycle,
  reviewerCardLapseMinutes,
  reviewerLaunchConfig,
  reviewerNoticeWake,
  reviewerRecipientRefusal,
  type ReviewerEligibilityPorts,
  type ReviewerLifecyclePorts,
} from '../reviewer-auto-start.js';
import {
  agentToolAllowed,
  assertAgentToolRoute,
  bindAgentToolSelection,
  nativeExecutionToolsAllowed,
} from '../agent-tool-selection.js';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => log }));

// Dimitri, 17 Dec 2026 (about 22:53Z): read-only cross-family reviewers that
// seat workers propose start without an approval card; a reviewer card that
// never starts tells its proposer. That evening #1650, #1658 and the
// seat-authority fix waited hours on Codex reviewer cards, and card 1c65ccd0
// never started a chat while nobody was told.
const MIN = 60_000;
const policy: SeatReviewerAutoStartPolicy = {
  account: { accountId: 'codex', provider: 'openai-codex', profileRevision: '1', model: 'gpt' },
  maxConcurrent: 2,
  idleMinutes: 20,
  cardLapseMinutes: 30,
};
const target = (pullRequest: number) => ({ repository: 'dimakis/mitzo', pullRequest });
let dir: string;
let seats: SeatStore;
let launches: SessionLaunchStore;
let providers: Map<string, string>;
let ports: ReviewerEligibilityPorts;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewer-auto-start-'));
  seats = new SeatStore(join(dir, 'seats.db'));
  launches = new SessionLaunchStore(join(dir, 'events.db'));
  seats.createSeat({ id: 'mitzo', title: 'Mitzo', telosItemId: '9023449ff7a06d01' });
  seats.updateSeat('mitzo', { reviewerAutoStart: policy });
  seats.startTerm({
    seatId: 'mitzo',
    chatId: 'term',
    reason: 'first',
    expectedTerm: 0,
    requestId: randomUUID(),
  });
  for (const chatId of ['claude-worker', 'codex-worker'])
    seats.registerWorker({ seatId: 'mitzo', chatId, role: 'PR', requestId: randomUUID() });
  providers = new Map([
    ['claude-worker', 'anthropic-vertex'],
    ['codex-worker', 'openai-codex'],
    ['term', 'anthropic-vertex'],
  ]);
  ports = {
    seats,
    launches,
    provider: (chatId) => providers.get(chatId),
    codexProvider: (provider) => provider === 'openai-codex' || provider === 'openai',
  };
  queue(1650, 'claude-worker');
  queue(1658, 'codex-worker');
});
afterEach(() => {
  seats.close();
  launches.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A Merge queue row as PR Watch writes it: authored by the first worker owner. */
function queue(number: number, ownerChatId: string, authorChatId: string | null = ownerChatId) {
  seats.append({
    seatId: 'mitzo',
    ledger: 'merge_queue',
    chatId: PR_WATCH_AUTHOR,
    system: PR_WATCH_AUTHOR,
    expectedRevision: seats.ledger('mitzo', 'merge_queue').revision,
    requestId: randomUUID(),
    source: 'PR Watch',
    entries: [
      {
        key: `dimakis/mitzo#${number}`,
        data: {
          pr: { repo: 'dimakis/mitzo', number },
          ownerChatId,
          ...(authorChatId ? { authorChatId } : {}),
        },
      },
    ],
  });
}
const config = (): SessionLaunchConfig => reviewerLaunchConfig(policy);
function autoStarted(number: number, source = 'claude-worker') {
  return launches.propose({
    operatorId: 'user',
    sourceSessionId: source,
    requestId: randomUUID(),
    title: `Review #${number}`,
    prompt: 'Review it',
    configuration: config(),
    review: target(number),
    reviewerAutoStart: { seatId: 'mitzo', startedAt: Date.now(), idleMinutes: 20 },
    reviewerAuthSessionId: 'login',
  });
}

describe('reviewer auto-start eligibility', () => {
  it('starts a Codex reviewer for a Claude-authored PR in the seat Merge queue', () => {
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1650))).toMatchObject({
      eligible: true,
      seatId: 'mitzo',
      authorChatId: 'claude-worker',
    });
    // A worker may ask for a review of another worker's queued PR.
    expect(decideReviewerAutoStart(ports, 'codex-worker', target(1650)).eligible).toBe(true);
  });

  it('accepts a PR listed only in the proposer’s own Workers row', () => {
    seats.append({
      seatId: 'mitzo',
      ledger: 'workers',
      chatId: 'claude-worker',
      expectedRevision: seats.ledger('mitzo', 'workers').revision,
      requestId: randomUUID(),
      source: 'worker',
      entries: [
        {
          key: 'claude-worker',
          data: {
            chatId: 'claude-worker',
            role: 'PR',
            state: 'busy',
            prs: ['dimakis/mitzo#1700'],
          },
        },
      ],
    });
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1700))).toMatchObject({
      eligible: true,
      authorChatId: 'claude-worker',
    });
    // Another worker's row does not make it this worker's PR.
    expect(decideReviewerAutoStart(ports, 'codex-worker', target(1700))).toMatchObject({
      eligible: false,
      reason: 'pr_not_in_seat',
      seatId: 'mitzo',
    });
  });

  it.each([
    ['the term', 'term', 1650, 'not_seat_worker'],
    ['an unseated chat', 'stranger', 1650, 'not_seat_worker'],
    ['a same-family author', 'codex-worker', 1658, 'same_family'],
  ])('refuses %s', (_label, source, number, reason) => {
    expect(decideReviewerAutoStart(ports, source, target(number))).toMatchObject({
      eligible: false,
      reason,
    });
  });

  // Centaur CEN-8F5472897B70: PR Watch hand-overs move ownerChatId (even to
  // the term); the family check must use the recorded author, not the owner.
  it('judges family against the recorded author after the row was handed to the term', () => {
    // A Codex worker's PR, now owned by the (Claude) term after its Watch stopped.
    queue(1670, 'term', 'codex-worker');
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1670))).toMatchObject({
      eligible: false,
      reason: 'same_family',
    });
    // A row with no recorded author (older rows, or only the term owned it) gets a card.
    queue(1671, 'claude-worker', null);
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1671))).toMatchObject({
      eligible: false,
      reason: 'author_unknown',
    });
  });

  it('refuses an unknown author family and a reviewer outside Local Mac Codex', () => {
    providers.delete('claude-worker');
    expect(decideReviewerAutoStart(ports, 'codex-worker', target(1650))).toMatchObject({
      reason: 'author_unknown',
    });
    seats.updateSeat('mitzo', {
      reviewerAutoStart: {
        ...policy,
        account: { ...policy.account, provider: 'anthropic-vertex' },
      },
    });
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1650))).toMatchObject({
      reason: 'reviewer_route_unqualified',
    });
  });

  it('keeps a seat with auto-start off on the card, which still lapses', () => {
    seats.updateSeat('mitzo', { reviewerAutoStart: null });
    const decision = decideReviewerAutoStart(ports, 'claude-worker', target(1650));
    expect(decision).toMatchObject({ eligible: false, reason: 'auto_start_off', seatId: 'mitzo' });
    expect(reviewerCardLapseMinutes(decision)).toBe(30);
    expect(
      reviewerCardLapseMinutes(decideReviewerAutoStart(ports, 'stranger', target(1650))),
    ).toBeUndefined();
  });

  // Codex review of b30cbeb4d, finding 4: no-card authority is capped at 3 per seat.
  it('refuses a seat policy above three concurrent reviewers; three admit a fourth only after one ends', () => {
    for (const maxConcurrent of [4, 5])
      expect(() =>
        seats.updateSeat('mitzo', { reviewerAutoStart: { ...policy, maxConcurrent } }),
      ).toThrow(SeatError);
    seats.updateSeat('mitzo', { reviewerAutoStart: { ...policy, maxConcurrent: 3 } });
    const started = [1660, 1661, 1662].map((number) => {
      queue(number, 'claude-worker');
      return autoStarted(number);
    });
    queue(1663, 'claude-worker');
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1663))).toMatchObject({
      reason: 'seat_cap_reached',
    });
    launches.endReviewer(started[0]!.proposalId, 'verdict');
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1663)).eligible).toBe(true);
  });

  it('bounds live reviewers: one per PR, maxConcurrent per seat; an ended one frees its slot', () => {
    const first = autoStarted(1650);
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1650))).toMatchObject({
      reason: 'pr_reviewer_live',
    });
    queue(1660, 'claude-worker');
    queue(1661, 'claude-worker');
    autoStarted(1660);
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1661))).toMatchObject({
      reason: 'seat_cap_reached',
    });
    launches.endReviewer(first.proposalId, 'verdict');
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1661)).eligible).toBe(true);
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1650)).eligible).toBe(true);
  });

  it('maps only Mitzo account protocols to model families', () => {
    expect(modelFamily('anthropic-vertex')).toBe('anthropic');
    expect(modelFamily('openai-codex')).toBe('openai');
    expect(modelFamily('openai')).toBe('openai');
    expect(modelFamily('google-vertex')).toBeUndefined();
    expect(modelFamily(undefined)).toBeUndefined();
  });
});

// The enforcement is the reviewer profile's immutable tool selection, checked by
// the same functions the Codex owner uses to expose, execute (assertAgentToolSelected)
// and enable native shell and web search for a chat.
describe('read-only reviewer profile', () => {
  const session = () => {
    const s = {};
    bindAgentToolSelection(s, readonlyReviewerProfileDefinition, 'codex-owned-local');
    return s;
  };
  it('starts on Local Mac Codex in Auto with the reviewer profile and seat account', () => {
    expect(() =>
      assertAgentToolRoute(readonlyReviewerProfileDefinition, 'codex-owned-local'),
    ).not.toThrow();
    expect(config()).toMatchObject({
      mode: 'auto',
      runtime: {
        account: { accountId: 'codex', model: 'gpt' },
        agentProfile: { kind: 'builtin', profileId: 'mitzo-readonly-reviewer', revision: 1 },
      },
      extraTools: [],
    });
  });
  it.each([
    'Write',
    'Edit',
    'Bash',
    'GitCommit',
    'RequestGithubPublish',
    'TaskExecution',
    'StartSession',
    'TelosCreateSession',
    'Ledger',
    'SendSessionMessage',
    'SchedulePrompt',
    'RequestWebAccess',
    'AttachRepositoryCheckout',
    'PrepareLocalRepository',
  ])('denies %s', (tool) => {
    expect(agentToolAllowed(session(), tool)).toBe(false);
  });
  it('keeps reads and the AgentCommunication verdict; no native shell', () => {
    const s = session();
    for (const tool of ['Read', 'GitHubRead', 'PrStatus', 'AgentCommunication', 'ReadToolOutput'])
      expect(agentToolAllowed(s, tool)).toBe(true);
    // Without Bash, Write and Edit the Codex native shell and file tools stay off.
    expect(nativeExecutionToolsAllowed(s)).toBe(false);
    // A later attempt to widen the selection is refused.
    expect(() =>
      bindAgentToolSelection(s, { ...readonlyReviewerProfileDefinition, tools: undefined }),
    ).toThrow(/immutable/);
  });
});

describe('reviewer lifecycle', () => {
  const auth = { id: 'login', expiresAt: Date.now() + 3_600_000 } as never;
  let lifecycle: ReviewerLifecycle;
  let lifecyclePorts: ReviewerLifecyclePorts;
  let approve: ReturnType<typeof vi.fn>;
  let clock: number;
  let runtime: Map<string, { state: 'busy' | 'idle' | 'offline'; lastActivityAt: number | null }>;
  let verdicts: Map<string, 'attempted' | 'delivered'>;
  let logins: Set<string>;
  let proposerLogins: Map<string, string>;
  /** Approve as SessionLaunchService does: the fence runs inside the store
   * transaction, then the child is prepared and its command confirmed. */
  const realApprove =
    (outcome: 'running' | 'uncertain' = 'running') =>
    async (
      id: string,
      _owner: string,
      edits: never,
      revision: number,
      _a: unknown,
      fence?: () => void,
    ) => {
      launches.approve(id, 'user', edits, revision, fence ? () => fence() : undefined);
      launches.claimStart(id);
      launches.markPrepared(id, 'reviewer-chat', 'prep');
      return outcome === 'running'
        ? launches.markRunning(id)
        : launches.fail(id, 'Launch acknowledgement is unavailable.', true);
    };
  beforeEach(() => {
    clock = Date.now();
    runtime = new Map();
    verdicts = new Map();
    logins = new Set(['login']);
    proposerLogins = new Map();
    approve = vi.fn(realApprove());
    lifecyclePorts = {
      launches: { approve, store: launches } as never,
      owner: 'user',
      withAuthority: async (_auth, signal, action) =>
        action({ operatorConnectionId: 'c', authSessionId: 'login', signal, assertCurrent() {} }),
      seatPolicy: (seatId) => seats.seat(seatId).reviewerAutoStart,
      currentLogin: vi.fn((id: string) =>
        logins.has(id) ? ({ id, expiresAt: clock + 3_600_000 } as never) : undefined,
      ),
      proposerLogin: (chatId) => {
        const id = proposerLogins.get(chatId);
        return id ? ({ id, expiresAt: clock + 3_600_000 } as never) : undefined;
      },
      wake: vi.fn(),
      fyi: vi.fn(),
      resolveFyi: vi.fn(),
      state: (chatId) => ({
        title: null,
        ...(runtime.get(chatId) ?? { state: 'offline', lastActivityAt: null }),
      }),
      verdict: (reviewer, proposer) => verdicts.get(`${reviewer}>${proposer}`) ?? 'none',
      stop: vi.fn(),
      changed: vi.fn(),
      now: () => clock,
    };
    lifecycle = new ReviewerLifecycle(lifecyclePorts);
  });
  const notices = () => vi.mocked(lifecyclePorts.wake).mock.calls.map(([notice]) => notice);
  const card = (overrides: Partial<Parameters<SessionLaunchStore['propose']>[0]> = {}) =>
    launches.propose({
      operatorId: 'user',
      sourceSessionId: 'claude-worker',
      requestId: randomUUID(),
      title: 'Review #1650',
      prompt: 'Review it',
      configuration: config(),
      review: target(1650),
      reviewerAuthSessionId: 'login',
      ...overrides,
    });
  const running = (record: ReturnType<typeof autoStarted>, child: string) => {
    launches.approve(record.proposalId, 'user', record, record.revision);
    launches.claimStart(record.proposalId);
    launches.markPrepared(record.proposalId, child, `prep-${child}`);
  };

  it('starts under the proposer login and raises an operator FYI linked to the proposer', async () => {
    const record = autoStarted(1650);
    const started = await lifecycle.start(record, auth);
    expect(approve).toHaveBeenCalledWith(
      record.proposalId,
      'user',
      { title: record.title, prompt: record.prompt, configuration: record.configuration },
      record.revision,
      expect.objectContaining({ authSessionId: 'login' }),
      expect.any(Function),
    );
    expect(started).toMatchObject({ state: 'running', childSessionId: 'reviewer-chat' });
    expect(lifecyclePorts.fyi).toHaveBeenCalledWith(
      expect.objectContaining({
        proposalId: record.proposalId,
        sessionId: 'reviewer-chat',
        relatedSessionId: 'claude-worker',
      }),
    );
    expect(lifecyclePorts.wake).not.toHaveBeenCalled();
  });

  it('a start refused before allocation is cancelled, frees its slot and wakes the proposer', async () => {
    approve.mockRejectedValueOnce(Object.assign(Error('account unavailable'), { status: 409 }));
    const record = autoStarted(1650);
    await lifecycle.start(record, auth);
    // Never left as an approvable card outside the caps.
    expect(launches.get(record.proposalId, 'user')).toMatchObject({
      state: 'cancelled',
      reviewerAutoStart: { endReason: 'start_failed' },
      reviewerNotice: { outcome: 'failed', deliveredAt: expect.any(Number) },
    });
    expect(launches.liveReviewers('mitzo')).toHaveLength(0);
    const [notice, login] = vi.mocked(lifecyclePorts.wake).mock.calls[0]!;
    expect(login).toBe(auth);
    expect(notice.sessionId).toBe('claude-worker');
    expect(notice.text).toContain(record.proposalId);
    expect(notice.text).toContain('dimakis/mitzo#1650');
    expect(notice.text).toMatch(/did not start: .+\. Next step: /);
    expect(log.warn).toHaveBeenCalledWith(
      'Auto-started reviewer did not start',
      expect.objectContaining({
        code: 'reviewer_auto_start_failed',
        proposalId: record.proposalId,
      }),
    );
    expect(lifecyclePorts.fyi).not.toHaveBeenCalled();
  });

  it('a disk refusal does not tell the proposer to approve the card it just cancelled', async () => {
    const GiB = 1024 ** 3;
    const service = new SessionLaunchService(launches, {
      validate: vi.fn(async () => {}),
      assertSpace: vi.fn(async () => {
        throw new DiskSpaceFloorError('workspace', 19 * GiB, 20 * GiB);
      }),
      start: vi.fn(),
      inspect: vi.fn(),
    });
    const record = autoStarted(1650);
    await new ReviewerLifecycle({ ...lifecyclePorts, launches: service }).start(record, auth);
    expect(launches.get(record.proposalId, 'user').state).toBe('cancelled');
    expect(notices()[0]!.text).toMatch(
      /did not start: Not enough disk: 19 GB free, need 20 GB\. Nothing was started\. Free space \(see the Disk page\) first\. Next step: /,
    );
    expect(notices()[0]!.text).not.toMatch(/approve/);
  });

  // Codex review of b30cbeb4d, finding 1: an uncertain start may have a running child.
  it('keeps an uncertain start counted and monitored; a second request for the PR is refused', async () => {
    approve.mockImplementationOnce(realApprove('uncertain'));
    const record = autoStarted(1650);
    const result = await lifecycle.start(record, auth);
    expect(result).toMatchObject({ state: 'uncertain', childSessionId: 'reviewer-chat' });
    expect(launches.liveReviewers('mitzo').map((r) => r.proposalId)).toEqual([record.proposalId]);
    expect(decideReviewerAutoStart(ports, 'claude-worker', target(1650))).toMatchObject({
      reason: 'pr_reviewer_live',
    });
    // The operator still sees it, and the proposer is told not to replace it.
    expect(lifecyclePorts.fyi).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'reviewer-chat' }),
    );
    expect(notices()[0]!.text).toMatch(/may or may not have started.+do not propose a replacement/);
    // The sweep still monitors the possibly running child.
    runtime.set('reviewer-chat', { state: 'busy', lastActivityAt: clock });
    clock += 21 * MIN;
    lifecycle.sweep();
    expect(lifecyclePorts.stop).toHaveBeenCalledWith('reviewer-chat');
    expect(launches.liveReviewers('mitzo')).toHaveLength(0);
  });

  it('keeps a start that never reported a chat counted and tells the proposer once', () => {
    const lost = launches.propose({
      operatorId: 'user',
      sourceSessionId: 'claude-worker',
      requestId: randomUUID(),
      title: 'Review #1650',
      prompt: 'Review it',
      configuration: config(),
      review: target(1650),
      reviewerAutoStart: { seatId: 'mitzo', startedAt: clock, idleMinutes: 20 },
      reviewerAuthSessionId: 'login',
    });
    lifecycle.sweep();
    expect(notices()).toHaveLength(0);
    clock += 20 * MIN;
    lifecycle.sweep();
    lifecycle.sweep();
    expect(launches.liveReviewers('mitzo')).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain(lost.proposalId);
    expect(notices()[0]!.text).toMatch(/may or may not have started.+do not propose a replacement/);
  });

  // Finding 2: a policy replaced after proposal never starts the old account.
  it.each([
    ['before startup', false],
    ['inside the approval transaction', true],
  ])('fences the seat policy %s', async (_when, duringApproval) => {
    const record = autoStarted(1650);
    const replace = () =>
      seats.updateSeat('mitzo', {
        reviewerAutoStart: { ...policy, account: { ...policy.account, model: 'gpt-other' } },
      });
    if (duringApproval)
      approve.mockImplementationOnce(
        async (...args: Parameters<ReturnType<typeof realApprove>>) => {
          replace(); // after the service's async validation, before the store applies
          return realApprove()(...args);
        },
      );
    else replace();
    await lifecycle.start(record, auth);
    expect(launches.get(record.proposalId, 'user')).toMatchObject({
      state: 'cancelled',
      childSessionId: null,
      reviewerAutoStart: { endReason: 'start_failed' },
    });
    expect(notices()[0]!.text).toMatch(/seat reviewer policy changed/);
  });

  it('lapses an unapproved reviewer card once and wakes its proposer while the login is current', () => {
    const lapsing = card({ lapsesAt: clock + 30 * MIN });
    lifecycle.sweep();
    expect(launches.get(lapsing.proposalId, 'user').state).toBe('pending');
    clock += 30 * MIN;
    lifecycle.sweep();
    lifecycle.sweep();
    expect(launches.get(lapsing.proposalId, 'user')).toMatchObject({
      state: 'cancelled',
      error: expect.stringMatching(/^Lapsed/),
    });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain(`card ${lapsing.proposalId}`);
    expect(notices()[0]!.text).toMatch(/not approved within 30 minutes.+Next step: /);
  });

  // Finding 3: an owed notice survives a logged-out lapse and a failed wake.
  it('retries an owed notice after the operator signs in again, and after a failed wake', () => {
    logins.clear();
    const lapsing = card({ lapsesAt: clock });
    lifecycle.sweep();
    expect(launches.get(lapsing.proposalId, 'user').state).toBe('cancelled');
    expect(notices()).toHaveLength(0);
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 'reviewer_card_wake_deferred', outcome: 'lapsed' }),
    );
    // The operator signs in again; the proposer chat runs under the new login.
    proposerLogins.set('claude-worker', 'new-login');
    vi.mocked(lifecyclePorts.wake).mockImplementationOnce(() => {
      throw Error('prompt store busy');
    });
    lifecycle.sweep();
    expect(launches.get(lapsing.proposalId, 'user').reviewerNotice?.deliveredAt).toBeUndefined();
    lifecycle.sweep();
    lifecycle.sweep();
    expect(lifecyclePorts.wake).toHaveBeenCalledTimes(2);
    const [notice, login] = vi.mocked(lifecyclePorts.wake).mock.calls[1]!;
    expect(login).toMatchObject({ id: 'new-login' });
    expect(notice.text).toMatch(/has lapsed/);
    expect(launches.get(lapsing.proposalId, 'user').reviewerNotice).toMatchObject({
      outcome: 'lapsed',
      deliveredAt: expect.any(Number),
    });
  });

  it('abandons an owed notice after its retry window with a diagnostic', () => {
    logins.clear();
    const lapsing = card({ lapsesAt: clock });
    lifecycle.sweep();
    clock += 24 * 60 * MIN + MIN;
    lifecycle.sweep();
    expect(launches.get(lapsing.proposalId, 'user').reviewerNotice?.abandonedAt).toBeDefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 'reviewer_card_notice_abandoned' }),
    );
  });

  // Finding 5: only a delivered verdict ends a reviewer early.
  it('ends a reviewer idle after a delivered verdict; an undelivered one waits and is reported', () => {
    const done = autoStarted(1650);
    running(done, 'reviewer-a');
    queue(1660, 'claude-worker');
    const failedSend = autoStarted(1660);
    running(failedSend, 'reviewer-b');
    runtime.set('reviewer-a', { state: 'busy', lastActivityAt: clock });
    runtime.set('reviewer-b', { state: 'idle', lastActivityAt: clock });
    verdicts.set('reviewer-a>claude-worker', 'delivered');
    verdicts.set('reviewer-b>claude-worker', 'attempted');
    lifecycle.sweep();
    // a: still in its verdict turn; b: its send failed, so it is not done.
    expect(launches.liveReviewers('mitzo')).toHaveLength(2);
    runtime.set('reviewer-a', { state: 'idle', lastActivityAt: clock });
    lifecycle.sweep();
    expect(launches.get(done.proposalId, 'user').reviewerAutoStart?.endReason).toBe('verdict');
    expect(launches.liveReviewers('mitzo').map((r) => r.proposalId)).toEqual([
      failedSend.proposalId,
    ]);
    clock += 21 * MIN;
    lifecycle.sweep();
    expect(launches.get(failedSend.proposalId, 'user').reviewerAutoStart?.endReason).toBe('idle');
    expect(lifecyclePorts.stop).not.toHaveBeenCalled();
    expect(lifecyclePorts.resolveFyi).toHaveBeenCalledWith(done.proposalId);
    expect(lifecyclePorts.resolveFyi).toHaveBeenCalledWith(failedSend.proposalId);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toMatch(/without a delivered verdict.+reviewer-b/);
  });

  it('stops a reviewer still running past the idle timeout', () => {
    const stuck = autoStarted(1650);
    running(stuck, 'reviewer-b');
    runtime.set('reviewer-b', { state: 'busy', lastActivityAt: clock });
    clock += 21 * MIN;
    lifecycle.sweep();
    expect(lifecyclePorts.stop).toHaveBeenCalledExactlyOnceWith('reviewer-b');
    expect(launches.get(stuck.proposalId, 'user').reviewerAutoStart?.endReason).toBe('idle');
  });
});

describe('reviewer verdict delivery receipt', () => {
  it('counts only a provider-acknowledged message as a delivered verdict', () => {
    const events = new EventStore(':memory:');
    try {
      for (const id of ['reviewer', 'proposer']) events.upsertSession({ sessionId: id });
      const send = (text: string) =>
        events.agentCommunication.reserve(
          'reviewer',
          'operator',
          { turnId: 'turn', callId: randomUUID() },
          { requestId: randomUUID(), recipientConversationId: 'proposer', text },
        );
      expect(events.agentCommunication.verdictDelivery('reviewer', 'proposer')).toBe('none');
      const failed = send('verdict, first try');
      events.agentCommunication.recordForHost(failed.messageId, 'failed', 'recipient_unavailable');
      expect(events.agentCommunication.verdictDelivery('reviewer', 'proposer')).toBe('attempted');
      const acknowledged = send('verdict, second try');
      events.agentCommunication.recordForHost(acknowledged.messageId, 'delivered');
      expect(events.agentCommunication.verdictDelivery('reviewer', 'proposer')).toBe('delivered');
    } finally {
      events.close();
    }
  });
});

// Centaur review of 28681a487, CEN-B674002184F2: the production wake must
// reach the proposer through the real SessionPromptStore.notice adapter.
describe('reviewer notices through the real prompt store', () => {
  it('delivers a card notice to the proposer, once, with the same text on retry', () => {
    const prompts = new SessionPromptStore(join(dir, 'prompts.db'));
    try {
      const login = { id: 'login', expiresAt: Date.now() + 3_600_000 } as never;
      let settleFails = true;
      const store = {
        ...Object.fromEntries(
          [
            'get',
            'cancel',
            'liveReviewers',
            'lapsedReviewCards',
            'lapse',
            'endReviewer',
            'recordReviewerNotice',
            'pendingReviewerNotices',
            'settledUnendedReviewers',
          ].map((name) => [
            name,
            (launches as unknown as Record<string, () => unknown>)[name]!.bind(launches),
          ]),
        ),
        settleReviewerNotice: (...args: Parameters<SessionLaunchStore['settleReviewerNotice']>) => {
          // The wake succeeded but its settlement was lost once.
          if (settleFails) {
            settleFails = false;
            throw Error('database busy');
          }
          return launches.settleReviewerNotice(...args);
        },
      };
      const lifecycle = new ReviewerLifecycle({
        launches: { approve: vi.fn(), store } as never,
        owner: 'user',
        withAuthority: vi.fn() as never,
        seatPolicy: () => policy,
        currentLogin: (id) => (id === 'login' ? login : undefined),
        proposerLogin: () => undefined,
        wake: reviewerNoticeWake(prompts),
        fyi: vi.fn(),
        resolveFyi: vi.fn(),
        state: () => ({ title: null, state: 'offline', lastActivityAt: null }),
        verdict: () => 'none',
        stop: vi.fn(),
        changed: vi.fn(),
      });
      const card = launches.propose({
        operatorId: 'user',
        sourceSessionId: 'claude-worker',
        requestId: randomUUID(),
        title: 'Review #1650',
        prompt: 'Review it',
        configuration: config(),
        review: target(1650),
        lapsesAt: Date.now(),
        reviewerAuthSessionId: 'login',
      });
      lifecycle.sweep();
      lifecycle.sweep();
      const delivered = prompts
        .deliveries()
        .filter((delivery) => delivery.recipientSessionId === 'claude-worker');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ attribution: 'mitzo', senderSessionId: null });
      const text = sessionPromptText(delivered[0]!);
      expect(text).toMatch(/^Mitzo system notice\n/);
      expect(text).toContain(`card ${card.proposalId}`);
      expect(text).toMatch(/has lapsed.+Next step: /);
      expect(launches.get(card.proposalId, 'user').reviewerNotice?.deliveredAt).toBeDefined();
    } finally {
      prompts.close();
    }
  });

  it('still refuses an agent message without a sending chat', () => {
    const prompts = new SessionPromptStore(join(dir, 'prompts.db'));
    try {
      const raw = { requestId: randomUUID(), sessionId: 'claude-worker', text: 'hi' };
      const login = { id: 'login', expiresAt: Date.now() + 3_600_000 } as never;
      expect(() => prompts.message(raw, login, null as never)).toThrow(/sending session/);
      expect(() => prompts.notice(raw, login, 'claude-worker')).toThrow(/another session/);
    } finally {
      prompts.close();
    }
  });
});

// CEN-F466E1733FD6: a reviewer that reads untrusted PR content may message only its proposer.
describe('reviewer recipient policy', () => {
  afterEach(() => installReviewerAutoStart(undefined));
  const install = (reviewerOf: (chatId: string) => { sourceSessionId: string } | undefined) =>
    installReviewerAutoStart({
      eligibility: ports,
      lifecycle: {} as never,
      reviewerOf,
    });

  it('lets a reviewer message only the chat that proposed it; others are unaffected', () => {
    const record = autoStarted(1650);
    launches.approve(record.proposalId, 'user', record, record.revision);
    launches.claimStart(record.proposalId);
    launches.markPrepared(record.proposalId, 'reviewer-chat', 'prep');
    install((chatId) => launches.reviewerByChild(chatId));
    expect(reviewerRecipientRefusal('reviewer-chat', 'claude-worker')).toBeUndefined();
    expect(reviewerRecipientRefusal('reviewer-chat', 'term')).toMatch(
      /may message only the chat that requested it \(claude-worker\)/,
    );
    // Still bound after it ended.
    launches.endReviewer(record.proposalId, 'verdict');
    expect(reviewerRecipientRefusal('reviewer-chat', 'codex-worker')).toBeDefined();
    expect(reviewerRecipientRefusal('claude-worker', 'term')).toBeUndefined();
  });

  it('fails closed when the reviewer lookup fails', () => {
    install(() => {
      throw Error('store closed');
    });
    expect(reviewerRecipientRefusal('any-chat', 'term')).toMatch(/unavailable/);
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 'reviewer_recipient_lookup_failed' }),
    );
  });
});

// CEN-F1B162815A66: a policy given at seat creation is kept, not silently dropped.
describe('seat creation with a reviewer policy', () => {
  it('persists a valid policy and refuses an invalid one', () => {
    expect(
      seats.createSeat({ id: 'other', title: 'Other', reviewerAutoStart: policy })
        .reviewerAutoStart,
    ).toEqual(policy);
    expect(() =>
      seats.createSeat({
        id: 'bad',
        title: 'Bad',
        reviewerAutoStart: { ...policy, maxConcurrent: 4 } as never,
      }),
    ).toThrow(SeatError);
    expect(() => seats.seat('bad')).toThrow();
  });
});

// CEN-397D61E3C914: a reviewer reconciled to failed outside the lifecycle ends,
// resolves its FYI and tells its proposer.
describe('reviewer settled outside the lifecycle', () => {
  it('ends it on the next sweep', () => {
    const wake = vi.fn();
    const resolveFyi = vi.fn();
    const lifecycle = new ReviewerLifecycle({
      launches: { approve: vi.fn(), store: launches } as never,
      owner: 'user',
      withAuthority: vi.fn() as never,
      seatPolicy: () => policy,
      currentLogin: (id) => (id === 'login' ? ({ id } as never) : undefined),
      proposerLogin: () => undefined,
      wake,
      fyi: vi.fn(),
      resolveFyi,
      state: () => ({ title: null, state: 'idle', lastActivityAt: Date.now() }),
      verdict: () => 'none',
      stop: vi.fn(),
      changed: vi.fn(),
    });
    const record = autoStarted(1650);
    launches.approve(record.proposalId, 'user', record, record.revision);
    launches.claimStart(record.proposalId);
    launches.markPrepared(record.proposalId, 'reviewer-chat', 'prep');
    launches.fail(record.proposalId, 'Startup failed after operator recovery.');
    lifecycle.sweep();
    expect(launches.get(record.proposalId, 'user').reviewerAutoStart?.endReason).toBe(
      'start_failed',
    );
    expect(resolveFyi).toHaveBeenCalledWith(record.proposalId);
    expect(wake.mock.calls[0]![0].text).toMatch(
      /did not start: Startup failed after operator recovery/,
    );
  });
});
