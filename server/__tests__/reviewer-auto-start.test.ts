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
import { PR_WATCH_AUTHOR, SeatStore } from '../seat-store.js';
import { SessionLaunchStore } from '../session-launch-store.js';
import {
  decideReviewerAutoStart,
  modelFamily,
  ReviewerLifecycle,
  reviewerCardLapseMinutes,
  reviewerLaunchConfig,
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

function queue(number: number, ownerChatId: string) {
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
        data: { pr: { repo: 'dimakis/mitzo', number }, ownerChatId },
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
  let verdicts: Set<string>;
  beforeEach(() => {
    clock = Date.now();
    runtime = new Map();
    verdicts = new Set();
    approve = vi.fn(async (id: string) => {
      launches.approve(id, 'user', launches.get(id, 'user'), launches.get(id, 'user').revision);
      launches.claimStart(id);
      launches.markPrepared(id, 'reviewer-chat', 'prep');
      return launches.markRunning(id);
    });
    lifecyclePorts = {
      launches: { approve, store: launches } as never,
      owner: 'user',
      withAuthority: async (_auth, signal, action) =>
        action({
          operatorConnectionId: 'c',
          authSessionId: 'login',
          signal,
          assertCurrent() {},
        }),
      currentLogin: vi.fn((id: string) => (id === 'login' ? auth : undefined)),
      wake: vi.fn(),
      fyi: vi.fn(),
      resolveFyi: vi.fn(),
      state: (chatId) => ({
        title: null,
        ...(runtime.get(chatId) ?? { state: 'offline', lastActivityAt: null }),
      }),
      verdictSent: (reviewer, proposer) => verdicts.has(`${reviewer}>${proposer}`),
      stop: vi.fn(),
      changed: vi.fn(),
      now: () => clock,
    };
    lifecycle = new ReviewerLifecycle(lifecyclePorts);
  });

  it('starts under the proposer login and raises an operator FYI linked to the proposer', async () => {
    const record = autoStarted(1650);
    const started = await lifecycle.start(record, auth);
    expect(approve).toHaveBeenCalledWith(
      record.proposalId,
      'user',
      { title: record.title, prompt: record.prompt, configuration: record.configuration },
      record.revision,
      expect.objectContaining({ authSessionId: 'login' }),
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

  it('a start that fails frees the slot and wakes the proposer with card id, reason and next step', async () => {
    approve.mockRejectedValueOnce(Object.assign(Error('account unavailable'), { status: 409 }));
    const record = autoStarted(1650);
    await lifecycle.start(record, auth);
    // Refused before allocation: never left as an approvable card outside the caps.
    expect(launches.get(record.proposalId, 'user').state).toBe('cancelled');
    expect(launches.get(record.proposalId, 'user').reviewerAutoStart).toMatchObject({
      endReason: 'start_failed',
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

  it('frees the slot of a start that never reported a chat and tells the proposer', () => {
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
    expect(launches.liveReviewers('mitzo')).toHaveLength(1);
    clock += 20 * MIN;
    lifecycle.sweep();
    expect(launches.liveReviewers('mitzo')).toHaveLength(0);
    const [notice] = vi.mocked(lifecyclePorts.wake).mock.calls[0]!;
    expect(notice.text).toContain(lost.proposalId);
    expect(notice.text).toMatch(
      /may or may not have started.+Next step: do not propose a replacement/,
    );
  });

  it('lapses an unapproved reviewer card once and wakes its proposer while the login is current', () => {
    const card = launches.propose({
      operatorId: 'user',
      sourceSessionId: 'claude-worker',
      requestId: randomUUID(),
      title: 'Review #1650',
      prompt: 'Review it',
      configuration: config(),
      review: target(1650),
      lapsesAt: clock + 30 * MIN,
      reviewerAuthSessionId: 'login',
    });
    lifecycle.sweep();
    expect(launches.get(card.proposalId, 'user').state).toBe('pending');
    clock += 30 * MIN;
    lifecycle.sweep();
    lifecycle.sweep();
    expect(launches.get(card.proposalId, 'user')).toMatchObject({
      state: 'cancelled',
      error: expect.stringMatching(/^Lapsed/),
    });
    expect(lifecyclePorts.wake).toHaveBeenCalledTimes(1);
    const [notice] = vi.mocked(lifecyclePorts.wake).mock.calls[0]!;
    expect(notice.text).toContain(`card ${card.proposalId}`);
    expect(notice.text).toMatch(/not approved within 30 minutes.+Next step: /);
  });

  it('keeps a lapse visible in diagnostics when no login can wake the proposer', () => {
    launches.propose({
      operatorId: 'user',
      sourceSessionId: 'claude-worker',
      requestId: randomUUID(),
      title: 'Review #1650',
      prompt: 'Review it',
      configuration: config(),
      review: target(1650),
      lapsesAt: clock,
      reviewerAuthSessionId: 'expired-login',
    });
    lifecycle.sweep();
    expect(lifecyclePorts.wake).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 'reviewer_card_wake_deferred', outcome: 'lapsed' }),
    );
  });

  it('ends a reviewer once it is idle after its verdict, and stops one idle past the timeout', () => {
    const done = autoStarted(1650);
    launches.approve(done.proposalId, 'user', done, done.revision);
    launches.claimStart(done.proposalId);
    launches.markPrepared(done.proposalId, 'reviewer-a', 'prep-a');
    queue(1660, 'claude-worker');
    const stuck = autoStarted(1660);
    launches.approve(stuck.proposalId, 'user', stuck, stuck.revision);
    launches.claimStart(stuck.proposalId);
    launches.markPrepared(stuck.proposalId, 'reviewer-b', 'prep-b');
    runtime.set('reviewer-a', { state: 'busy', lastActivityAt: clock });
    runtime.set('reviewer-b', { state: 'busy', lastActivityAt: clock });
    verdicts.add('reviewer-a>claude-worker');
    lifecycle.sweep();
    // Still writing its verdict turn: not stopped mid-turn.
    expect(launches.liveReviewers('mitzo')).toHaveLength(2);
    runtime.set('reviewer-a', { state: 'idle', lastActivityAt: clock });
    clock += 21 * MIN;
    lifecycle.sweep();
    expect(launches.liveReviewers('mitzo')).toHaveLength(0);
    expect(launches.get(done.proposalId, 'user').reviewerAutoStart?.endReason).toBe('verdict');
    expect(launches.get(stuck.proposalId, 'user').reviewerAutoStart?.endReason).toBe('idle');
    expect(lifecyclePorts.stop).toHaveBeenCalledExactlyOnceWith('reviewer-b');
    expect(lifecyclePorts.resolveFyi).toHaveBeenCalledWith(done.proposalId);
    expect(lifecyclePorts.resolveFyi).toHaveBeenCalledWith(stuck.proposalId);
  });
});
