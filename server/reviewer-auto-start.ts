import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ORDINARY_COMMAND_STARTUP_TIMEOUT_MS,
  READONLY_REVIEWER_PROFILE_ID,
  READONLY_REVIEWER_PROFILE_REVISION,
  mergeQueueKey,
  type SeatReviewerAutoStartPolicy,
  type SessionLaunchConfig,
  type SessionLaunchReviewTarget,
} from '@mitzo/protocol';
import type { AuthSession } from './auth.js';
import { createLogger } from './logger.js';
import type { WorkerLiveState } from './seat-pr-feed.js';
import type { SessionPromptStore } from './session-prompt-store.js';
import type { SeatStore } from './seat-store.js';
import type { SessionLaunchAuthority, SessionLaunchService } from './session-launch-service.js';
import {
  SessionLaunchError,
  SessionLaunchPreflightError,
  type RetainedSessionLaunch,
  type ReviewerNoticeOutcome,
  type SessionLaunchStore,
} from './session-launch-store.js';

const log = createLogger('reviewer-auto-start');

/**
 * Read-only cross-family reviewer auto-start (Dimitri, 17 Dec 2026, about
 * 22:53Z). On 17 Dec three PRs waited hours only on Codex reviewer cards, and
 * one card never started a chat while nobody was told. Policy:
 *
 * - A registered worker of a seat that proposes `StartSession.review` for a PR
 *   in that seat (its Merge queue, or the worker's own Workers row) starts the
 *   reviewer at once when the seat's configured reviewer is of a different
 *   model family from the PR's author, within the seat's caps.
 * - The reviewer always runs the seat-configured account and model, the
 *   built-in read-only reviewer profile (the enforcement: an immutable tool
 *   selection without shell, file writes, publication or web search) and Auto,
 *   so its AgentCommunication verdict is admitted.
 * - Everything else stays an ordinary approval card. A reviewer card that
 *   lapses, is refused or fails to start wakes its proposer with the card id,
 *   the reason and the next step.
 *
 * This module decides and keeps the lifecycle; it grants nothing. Startup goes
 * through the ordinary SessionLaunchService under the proposer's operator login.
 */

/** Why a reviewer proposal is an ordinary approval card. Stable diagnostic codes. */
export type ReviewerAutoStartRefusal =
  | 'not_seat_worker'
  | 'auto_start_off'
  | 'pr_not_in_seat'
  | 'author_unknown'
  | 'same_family'
  | 'reviewer_route_unqualified'
  | 'seat_cap_reached'
  | 'pr_reviewer_live'
  | 'policy_changed';

const REFUSALS: Record<ReviewerAutoStartRefusal, string> = {
  not_seat_worker: 'only a registered seat worker can start a reviewer without a card',
  auto_start_off: 'reviewer auto-start is off for this seat',
  pr_not_in_seat:
    "the PR is neither in this seat's Merge queue nor in your own Workers row (prs); add it to your row first",
  author_unknown: "the PR author's chat or model family is unknown",
  same_family: "the seat reviewer is of the same model family as the PR's author",
  reviewer_route_unqualified:
    'the seat reviewer account is not a Local Mac Codex account, where read-only enforcement is qualified',
  seat_cap_reached: "the seat's live reviewer limit is reached",
  pr_reviewer_live: 'an auto-started reviewer for this PR is still live',
  policy_changed: 'the seat reviewer policy changed while this proposal was resolved',
};

export type ReviewerAutoStartDecision =
  | {
      eligible: true;
      seatId: string;
      policy: SeatReviewerAutoStartPolicy;
      authorChatId: string;
    }
  | {
      eligible: false;
      reason: ReviewerAutoStartRefusal;
      detail: string;
      /** The seat whose card lapse applies; absent when the proposer is no seat worker. */
      seatId?: string;
      policy?: SeatReviewerAutoStartPolicy;
    };

/** A seat worker's reviewer card lapses after this long when its seat has no
 * reviewer policy of its own. */
export const DEFAULT_REVIEWER_CARD_LAPSE_MINUTES = 30;

/** Minutes after which a fallen-back reviewer card lapses; undefined: never
 * (a proposer outside any seat keeps the ordinary card unchanged). */
export function reviewerCardLapseMinutes(decision: ReviewerAutoStartDecision): number | undefined {
  if (decision.eligible || decision.seatId === undefined) return undefined;
  return decision.policy?.cardLapseMinutes ?? DEFAULT_REVIEWER_CARD_LAPSE_MINUTES;
}

export interface ReviewerAutoStartRuntime {
  eligibility: ReviewerEligibilityPorts;
  lifecycle: ReviewerLifecycle;
  /** The auto-started reviewer whose chat this is, if any (ended ones included). */
  reviewerOf(chatId: string): Pick<RetainedSessionLaunch, 'sourceSessionId'> | undefined;
}
let installed: ReviewerAutoStartRuntime | undefined;
/** Server composition installs it; without it every reviewer proposal is a card. */
export function installReviewerAutoStart(runtime: ReviewerAutoStartRuntime | undefined) {
  installed = runtime;
}
export function reviewerAutoStartRuntime(): ReviewerAutoStartRuntime | undefined {
  return installed;
}

/**
 * An auto-started reviewer runs without operator review and reads untrusted PR
 * content, so a prompt injection there must not reach other chats: it may
 * send AgentCommunication only to the chat that proposed it. Returns the
 * refusal for any other recipient, and fails closed if the lookup fails.
 * Chats that are not auto-started reviewers are never affected.
 */
export function reviewerRecipientRefusal(sender: string, recipient: string): string | undefined {
  if (!installed) return undefined;
  let reviewer: Pick<RetainedSessionLaunch, 'sourceSessionId'> | undefined;
  try {
    reviewer = installed.reviewerOf(sender);
  } catch (err) {
    log.warn('Reviewer recipient policy could not be read', {
      code: 'reviewer_recipient_lookup_failed',
      stage: 'reviewer_recipient',
      sender,
      err,
    });
    return 'The reviewer recipient policy is unavailable, so this send was refused. Try again shortly.';
  }
  if (!reviewer || reviewer.sourceSessionId === recipient) return undefined;
  return `This read-only reviewer may message only the chat that requested it (${reviewer.sourceSessionId}). Send your verdict there.`;
}

export interface ReviewerEligibilityPorts {
  seats: Pick<SeatStore, 'memberships' | 'seat' | 'ledger'>;
  launches: Pick<SessionLaunchStore, 'liveReviewers'>;
  /** The account provider of a chat's bound account, when known. */
  provider(chatId: string): string | undefined;
  /** Whether a provider starts on Local Mac Codex (the qualified reviewer route). */
  codexProvider(provider: string): boolean;
}

/** Provider protocols as model families for Mitzo's own accounts (Claude on
 * Vertex/Anthropic and Codex/OpenAI). Unknown providers never match. */
export function modelFamily(provider: string | undefined): 'anthropic' | 'openai' | undefined {
  if (!provider) return undefined;
  if (provider.startsWith('anthropic-')) return 'anthropic';
  if (provider === 'openai' || provider.startsWith('openai-')) return 'openai';
  return undefined;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Pure eligibility over current seat, launch and account state. */
export function decideReviewerAutoStart(
  ports: ReviewerEligibilityPorts,
  sourceSessionId: string,
  target: SessionLaunchReviewTarget,
): ReviewerAutoStartDecision {
  const refuse = (
    reason: ReviewerAutoStartRefusal,
    seat?: { seatId: string; policy: SeatReviewerAutoStartPolicy | null },
  ): ReviewerAutoStartDecision => ({
    eligible: false,
    reason,
    detail: REFUSALS[reason],
    ...(seat ? { seatId: seat.seatId } : {}),
    ...(seat?.policy ? { policy: seat.policy } : {}),
  });
  const key = mergeQueueKey(target.repository, target.pullRequest);
  const seats = ports.seats
    .memberships(sourceSessionId)
    .filter((membership) => membership.role === 'worker')
    .map((membership) => ports.seats.seat(membership.seat))
    .filter((seat) => seat.archivedAt === null);
  if (!seats.length) return refuse('not_seat_worker');
  // The seat that holds the PR decides: its policy, its caps, its card lapse.
  let chosen: { seatId: string; policy: SeatReviewerAutoStartPolicy | null } | undefined;
  let authorChatId: string | undefined | null;
  for (const seat of seats) {
    const queued = ports.seats
      .ledger(seat.id, 'merge_queue')
      .entries.find((row) => same(row.key, key));
    const own = ports.seats
      .ledger(seat.id, 'workers')
      .entries.find((row) => row.key === sourceSessionId)
      ?.data.prs?.some((pr) => same(pr, key));
    if (queued || own) {
      chosen = { seatId: seat.id, policy: seat.reviewerAutoStart ?? null };
      // A queued PR's author is the worker that created its row, which
      // PR Watch records and hand-overs keep. ownerChatId is not used: hand-overs
      // pass it to other members, even the term. A row without a recorded author
      // (an older row, or one the term created) is author_unknown, so a card.
      // One listed only in the proposer's own row is the proposer's.
      authorChatId = queued ? (queued.data.authorChatId ?? null) : sourceSessionId;
      break;
    }
  }
  const fallback = seats[0]!;
  if (!chosen)
    return refuse('pr_not_in_seat', {
      seatId: fallback.id,
      policy: fallback.reviewerAutoStart ?? null,
    });
  const policy = chosen.policy;
  if (!policy) return refuse('auto_start_off', chosen);
  if (!ports.codexProvider(policy.account.provider))
    return refuse('reviewer_route_unqualified', chosen);
  const authorFamily = authorChatId ? modelFamily(ports.provider(authorChatId)) : undefined;
  if (!authorChatId || !authorFamily) return refuse('author_unknown', chosen);
  if (authorFamily === modelFamily(policy.account.provider)) return refuse('same_family', chosen);
  const live = ports.launches.liveReviewers(chosen.seatId);
  if (
    live.some(
      (record) =>
        record.review &&
        same(record.review.repository, target.repository) &&
        record.review.pullRequest === target.pullRequest,
    )
  )
    return refuse('pr_reviewer_live', chosen);
  if (live.length >= policy.maxConcurrent) return refuse('seat_cap_reached', chosen);
  return { eligible: true, seatId: chosen.seatId, policy, authorChatId };
}

/** The reviewer's fixed configuration: never the caller's runtime choices. */
export function reviewerLaunchConfig(policy: SeatReviewerAutoStartPolicy): SessionLaunchConfig {
  const { accountId, provider, profileRevision, model, reasoningEffort } = policy.account;
  return {
    version: 1,
    runtime: {
      version: 1,
      account: { accountId, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
      accountReference: { accountId, provider, profileRevision },
      agentProfile: {
        kind: 'builtin',
        profileId: READONLY_REVIEWER_PROFILE_ID,
        revision: READONLY_REVIEWER_PROFILE_REVISION,
      },
      execution: { location: 'local', targetId: null },
    },
    mode: 'auto',
    isolation: true,
    repositoryWorkspaceId: null,
    contextBlocks: [],
    extraTools: [],
  };
}

/** The host's scope statement precedes the proposer's brief. */
export function reviewerPrompt(input: {
  proposerChatId: string;
  seatId: string;
  target: SessionLaunchReviewTarget;
  idleMinutes: number;
  brief: string;
}): string {
  const { repository, pullRequest } = input.target;
  const head = [
    `Mitzo started you as a read-only reviewer of ${repository}#${pullRequest} for chat ${input.proposerChatId} (seat ${input.seatId}).`,
    `Your tools are read-only: Read, GitHubRead (use access "public", for example /repos/${repository}/pulls/${pullRequest} and /repos/${repository}/pulls/${pullRequest}/files), PrStatus and AgentCommunication. You cannot write files, run commands, commit, push or change anything on GitHub; requests for that are refused.`,
    `When done, send one verdict with AgentCommunication (operation send, recipientConversationId ${input.proposerChatId}). This chat stops once it is idle after your verdict, or after ${input.idleMinutes} idle minutes.`,
    '',
    '--- Brief from the requesting chat ---',
    '',
  ].join('\n');
  return (head + input.brief).slice(0, 32000);
}

/** The production wake: a Mitzo notice to the proposer. It concerns a card,
 * not another chat (a card may never have started one), so it names none. */
export function reviewerNoticeWake(prompts: Pick<SessionPromptStore, 'notice'>) {
  return (raw: { requestId: string; sessionId: string; text: string }, auth: AuthSession) => {
    prompts.notice(raw, auth, null);
  };
}

/** One stable notice id per card and outcome, so a repeated sweep never wakes twice. */
export function reviewerNoticeRequestId(proposalId: string, outcome: string): string {
  const h = createHash('sha256').update(`reviewer-card:${proposalId}:${outcome}`).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type ReviewerCardOutcome = ReviewerNoticeOutcome;

/** An owed proposer notice is retried each sweep for this long, then abandoned (logged). */
export const REVIEWER_NOTICE_RETRY_MS = 24 * 60 * 60_000;

/** A recorded reason, ended once before the next sentence. */
const sentence = (reason: string) => (reason.endsWith('.') ? reason : `${reason}.`);

export function reviewerCardNotice(
  record: Pick<
    RetainedSessionLaunch,
    'proposalId' | 'review' | 'error' | 'lapsesAt' | 'createdAt' | 'childSessionId'
  > & { reviewerAutoStart?: { idleMinutes: number } },
  outcome: ReviewerCardOutcome,
  autoStarted = false,
): string {
  const target = record.review
    ? `${record.review.repository}#${record.review.pullRequest}`
    : 'the PR';
  const card = autoStarted
    ? `Your auto-started reviewer (proposal ${record.proposalId}) for ${target}`
    : `Your reviewer card ${record.proposalId} for ${target}`;
  switch (outcome) {
    case 'refused':
      return `${card} did not start: the operator cancelled it. Next step: do not propose it again unchanged; tell the seat's current term and ask how the review should happen.`;
    case 'lapsed': {
      const minutes =
        record.lapsesAt !== undefined
          ? Math.round((record.lapsesAt - record.createdAt) / 60_000)
          : undefined;
      return `${card} did not start: it was not approved${minutes ? ` within ${minutes} minutes` : ' in time'} and has lapsed. Next step: if the review is still needed, tell the seat's current term (it is blocked on operator approval), then propose it again with a new requestId.`;
    }
    case 'failed':
      return `${card} did not start: ${sentence(record.error ?? 'startup failed')} Next step: tell the seat's current term; propose again with a new requestId only after it confirms.`;
    case 'uncertain':
      return `${card} may or may not have started: ${sentence(record.error ?? 'startup is unconfirmed')} It still counts as this PR's live reviewer. Next step: do not propose a replacement; ask the operator to check the card and recover it.`;
    case 'ended_without_verdict':
      return `${card} ended after ${record.reviewerAutoStart?.idleMinutes ?? 'its'} idle minutes without a delivered verdict to you. Next step: read its chat ${record.childSessionId ?? '(unknown)'} for any findings; propose a new reviewer with a new requestId if the review is incomplete.`;
  }
}

/** Whether a reviewer's retained configuration is still the seat's policy. */
export function reviewerPolicyMatches(
  policy: SeatReviewerAutoStartPolicy | null | undefined,
  configuration: SessionLaunchConfig,
): boolean {
  if (!policy) return false;
  const expected = reviewerLaunchConfig(policy);
  return (
    isDeepStrictEqual(expected.runtime.account, configuration.runtime.account) &&
    isDeepStrictEqual(expected.runtime.accountReference, configuration.runtime.accountReference) &&
    isDeepStrictEqual(expected.runtime.agentProfile, configuration.runtime.agentProfile) &&
    expected.mode === configuration.mode
  );
}

export interface ReviewerLifecyclePorts {
  launches: Pick<SessionLaunchService, 'approve'> & {
    store: Pick<
      SessionLaunchStore,
      | 'get'
      | 'cancel'
      | 'liveReviewers'
      | 'lapsedReviewCards'
      | 'lapse'
      | 'endReviewer'
      | 'recordReviewerNotice'
      | 'settleReviewerNotice'
      | 'pendingReviewerNotices'
      | 'settledUnendedReviewers'
    >;
  };
  owner: string;
  /** Run an action under the given operator login (the route's authority). */
  withAuthority<T>(
    auth: AuthSession,
    signal: AbortSignal,
    action: (authority: SessionLaunchAuthority) => Promise<T>,
  ): Promise<T>;
  /** The seat's current reviewer policy (the startup fence). */
  seatPolicy(seatId: string): SeatReviewerAutoStartPolicy | null | undefined;
  /** The login, only while it is still current. */
  currentLogin(authSessionId: string): AuthSession | undefined;
  /** The current login of the proposer chat's live runtime, used when the
   * proposing login has ended (for example after the operator signs in again). */
  proposerLogin(chatId: string): AuthSession | undefined;
  /** Queue a Mitzo notice to a chat (SessionPromptStore.notice). */
  wake(raw: { requestId: string; sessionId: string; text: string }, auth: AuthSession): void;
  /** Operator FYI for an auto-started reviewer (Needs you, linked to the proposer). */
  fyi(input: {
    proposalId: string;
    sessionId: string;
    relatedSessionId: string;
    title: string;
    body: string;
  }): void;
  resolveFyi(proposalId: string): void;
  /** Live runtime state of a chat. */
  state(chatId: string): WorkerLiveState;
  /** The reviewer's (a new chat's) verdict delivery to its proposer. */
  verdict(reviewerChatId: string, proposerChatId: string): 'none' | 'attempted' | 'delivered';
  /** Stop a running turn. */
  stop(chatId: string): void;
  changed(sessionId: string): void;
  now?(): number;
  startupTimeoutMs?: number;
}

/** Keeps auto-started reviewers bounded and every non-starting reviewer card
 * visible to its proposer. A failure in one step is logged with a stable code
 * and never stops the others. */
export class ReviewerLifecycle {
  private clock?: ReturnType<typeof setInterval>;
  constructor(private readonly ports: ReviewerLifecyclePorts) {}

  private now() {
    return this.ports.now?.() ?? Date.now();
  }

  /** Start an auto-started reviewer's retained proposal in the background,
   * under the proposer's operator login. The seat policy it was resolved from
   * is fenced before startup and again inside the approval transaction. The
   * proposer is told if it does not start; the operator gets an FYI when a
   * chat exists. An uncertain start keeps its slot until it is reconciled. */
  async start(record: RetainedSessionLaunch, auth: AuthSession): Promise<RetainedSessionLaunch> {
    const seatId = record.reviewerAutoStart?.seatId;
    const fields = {
      proposalId: record.proposalId,
      sourceSessionId: record.sourceSessionId,
      seatId,
    };
    const fence = () => {
      if (!seatId || !reviewerPolicyMatches(this.ports.seatPolicy(seatId), record.configuration))
        throw new SessionLaunchError(
          'the seat reviewer policy changed before startup; propose the reviewer again',
        );
    };
    const signal = AbortSignal.timeout(
      this.ports.startupTimeoutMs ?? ORDINARY_COMMAND_STARTUP_TIMEOUT_MS,
    );
    let result: RetainedSessionLaunch;
    try {
      fence();
      result = await this.ports.withAuthority(auth, signal, (authority) =>
        this.ports.launches.approve(
          record.proposalId,
          this.ports.owner,
          { title: record.title, prompt: record.prompt, configuration: record.configuration },
          record.revision,
          authority,
          fence,
        ),
      );
    } catch (err) {
      log.warn('Auto-started reviewer did not start', {
        code: 'reviewer_auto_start_failed',
        stage: 'reviewer_start',
        ...fields,
        err,
      });
      result = this.readOr(record);
      // A refusal before allocation leaves the proposal pending. It was never a
      // card, so it is cancelled rather than left for a later approval outside
      // the caps; the proposer is told and may propose again.
      if (result.state === 'pending')
        result =
          this.guard('reviewer_cancel_failed', fields, () =>
            this.ports.launches.store.cancel(result.proposalId, this.ports.owner, result.revision),
          ) ?? result;
      const reason =
        err instanceof SessionLaunchPreflightError
          ? err.reason
          : err instanceof SessionLaunchError
            ? err.message
            : 'its startup was refused';
      this.settleStart({ ...result, error: result.error ?? reason }, auth, fields);
      return result;
    } finally {
      this.changed(record.sourceSessionId);
    }
    this.settleStart(result, auth, fields);
    return result;
  }

  /** Failed and cancelled starts free their slot; anything that may have
   * allocated (uncertain, or still starting) keeps it and stays monitored. */
  private settleStart(
    result: RetainedSessionLaunch,
    auth: AuthSession,
    fields: Record<string, unknown>,
  ) {
    const ended = result.state === 'failed' || result.state === 'cancelled';
    if (ended)
      this.guard('reviewer_end_failed', fields, () =>
        this.ports.launches.store.endReviewer(result.proposalId, 'start_failed'),
      );
    if (result.childSessionId) {
      this.changed(result.childSessionId);
      if (!ended)
        this.guard('reviewer_fyi_failed', fields, () =>
          this.ports.fyi({
            proposalId: result.proposalId,
            sessionId: result.childSessionId!,
            relatedSessionId: result.sourceSessionId,
            title: `Reviewer started for ${result.review!.repository}#${result.review!.pullRequest}`,
            body: `A worker started a read-only reviewer without a card (seat ${result.reviewerAutoStart!.seatId}). It stops after its verdict or when idle. Open it to watch or stop it.`,
          }),
        );
    }
    if (ended || result.state === 'uncertain' || result.state === 'starting') {
      this.cardEnded(result, ended ? 'failed' : 'uncertain', auth);
      return;
    }
    log.info('Auto-started reviewer started', {
      code: 'reviewer_auto_started',
      stage: 'reviewer_start',
      ...fields,
      childSessionId: result.childSessionId,
      state: result.state,
    });
  }

  /** A reviewer that did not start or ended without a delivered verdict: the
   * proposer is owed a notice. It is recorded first, then delivered now or by a
   * later sweep once a current login can wake the proposer. */
  cardEnded(record: RetainedSessionLaunch, outcome: ReviewerCardOutcome, auth?: AuthSession) {
    if (!record.review) return;
    const fields = {
      proposalId: record.proposalId,
      sourceSessionId: record.sourceSessionId,
      outcome,
    };
    // The text is fixed when the notice is recorded, so a retry repeats the
    // exact request (same id, same text) and never conflicts with a delivery
    // that succeeded but was not settled.
    const owed = this.guard('reviewer_card_notice_record_failed', fields, () =>
      this.ports.launches.store.recordReviewerNotice(record.proposalId, outcome, (stored) =>
        reviewerCardNotice(
          { ...stored, error: record.error ?? stored.error },
          outcome,
          !!stored.reviewerAutoStart,
        ),
      ),
    );
    if (owed) this.deliver(owed, outcome, auth, false);
  }

  private deliver(
    record: RetainedSessionLaunch,
    outcome: ReviewerCardOutcome,
    auth: AuthSession | undefined,
    retry: boolean,
  ) {
    const fields = {
      proposalId: record.proposalId,
      sourceSessionId: record.sourceSessionId,
      outcome,
    };
    const login =
      auth ??
      this.guard('reviewer_login_lookup_failed', fields, () =>
        record.reviewerAuthSessionId
          ? this.ports.currentLogin(record.reviewerAuthSessionId)
          : undefined,
      ) ??
      this.guard('reviewer_login_lookup_failed', fields, () =>
        this.ports.proposerLogin(record.sourceSessionId),
      );
    if (!login) {
      // Nothing can wake a chat without a current login. The notice stays owed
      // and each sweep retries it once the operator signs in again.
      const level = retry ? 'debug' : 'warn';
      log[level]('Reviewer card outcome not delivered yet: no current operator login', {
        code: 'reviewer_card_wake_deferred',
        stage: 'reviewer_card_notice',
        ...fields,
      });
      return;
    }
    try {
      this.ports.wake(
        {
          requestId: reviewerNoticeRequestId(record.proposalId, outcome),
          sessionId: record.sourceSessionId,
          text:
            record.reviewerNotice?.text ??
            reviewerCardNotice(record, outcome, !!record.reviewerAutoStart),
        },
        login,
      );
    } catch (err) {
      // The first failure is a warning; retries every sweep stay at debug, and
      // the 24 h abandonment warns again, so a stuck notice is not log noise.
      log[retry ? 'debug' : 'warn']('Reviewer card outcome could not be delivered; it is retried', {
        code: 'reviewer_card_wake_failed',
        stage: 'reviewer_card_notice',
        retry,
        ...fields,
        err,
      });
      return;
    }
    this.guard('reviewer_card_notice_settle_failed', fields, () =>
      this.ports.launches.store.settleReviewerNotice(record.proposalId, outcome, 'delivered'),
    );
    log.info('Reviewer card outcome delivered to its proposer', {
      code: 'reviewer_card_proposer_woken',
      stage: 'reviewer_card_notice',
      retry,
      ...fields,
    });
  }

  /** One pass: lapse unapproved reviewer cards; end reviewers after a
   * delivered verdict or the idle timeout; retry owed proposer notices. */
  sweep(): void {
    const now = this.now();
    const store = this.ports.launches.store;
    const lapsed = this.guard('reviewer_lapse_read_failed', {}, () => store.lapsedReviewCards(now));
    for (const card of lapsed ?? []) {
      const fields = { proposalId: card.proposalId, sourceSessionId: card.sourceSessionId };
      const result = this.guard('reviewer_card_lapse_failed', fields, () =>
        store.lapse(card.proposalId),
      );
      if (result?.state !== 'cancelled') continue;
      log.info('Reviewer card lapsed', {
        code: 'reviewer_card_lapsed',
        stage: 'reviewer_sweep',
        ...fields,
      });
      this.changed(card.sourceSessionId);
      this.cardEnded(result, 'lapsed');
    }
    // A reviewer reconciled to failed or cancelled outside this lifecycle (for
    // example operator recovery of an uncertain start) leaves liveReviewers
    // without ending: end it here so its FYI resolves and its proposer is told.
    const settled = this.guard('reviewer_settled_read_failed', {}, () =>
      store.settledUnendedReviewers(),
    );
    for (const reviewer of settled ?? []) {
      const fields = { proposalId: reviewer.proposalId, sourceSessionId: reviewer.sourceSessionId };
      const ended = this.guard('reviewer_end_failed', fields, () =>
        store.endReviewer(reviewer.proposalId, 'start_failed'),
      );
      if (!ended) continue;
      this.guard('reviewer_fyi_resolve_failed', fields, () =>
        this.ports.resolveFyi(reviewer.proposalId),
      );
      this.changed(reviewer.sourceSessionId);
      this.cardEnded(ended, 'failed');
    }
    const live = this.guard('reviewer_live_read_failed', {}, () => store.liveReviewers());
    for (const reviewer of live ?? []) {
      const child = reviewer.childSessionId;
      if (!reviewer.reviewerAutoStart) continue;
      if (!child) {
        // A start that never reported a chat (for example lost to a restart) may
        // still have allocated: it keeps its slot until the operator reconciles
        // it, and the proposer is told once.
        const { startedAt, idleMinutes } = reviewer.reviewerAutoStart;
        if (now - startedAt >= idleMinutes * 60_000 && !reviewer.reviewerNotice)
          this.cardEnded(
            { ...reviewer, error: reviewer.error ?? 'its startup never reported a chat' },
            'uncertain',
          );
        continue;
      }
      const fields = {
        proposalId: reviewer.proposalId,
        childSessionId: child,
        sourceSessionId: reviewer.sourceSessionId,
      };
      this.guard('reviewer_sweep_failed', fields, () => {
        const state = this.ports.state(child);
        const busy = state.state === 'busy';
        const verdict = this.ports.verdict(child, reviewer.sourceSessionId);
        const idleMs = reviewer.reviewerAutoStart!.idleMinutes * 60_000;
        const quiet =
          now - Math.max(state.lastActivityAt ?? 0, reviewer.reviewerAutoStart!.startedAt);
        const reason =
          verdict === 'delivered' && !busy ? 'verdict' : quiet >= idleMs ? 'idle' : undefined;
        if (!reason) return;
        if (busy) this.ports.stop(child);
        const ended = store.endReviewer(reviewer.proposalId, reason);
        this.guard('reviewer_fyi_resolve_failed', fields, () =>
          this.ports.resolveFyi(reviewer.proposalId),
        );
        this.changed(reviewer.sourceSessionId);
        log.info('Auto-started reviewer ended', {
          code: 'reviewer_auto_stopped',
          stage: 'reviewer_sweep',
          reason,
          verdict,
          stoppedTurn: busy,
          ...fields,
        });
        // Its verdict never reached the proposer (none, or a failed send).
        if (verdict !== 'delivered') this.cardEnded(ended, 'ended_without_verdict');
      });
    }
    const owed = this.guard('reviewer_notice_read_failed', {}, () =>
      store.pendingReviewerNotices(),
    );
    for (const record of owed ?? []) {
      const notice = record.reviewerNotice!;
      const fields = { proposalId: record.proposalId, outcome: notice.outcome };
      if (now - notice.recordedAt >= REVIEWER_NOTICE_RETRY_MS) {
        this.guard('reviewer_card_notice_settle_failed', fields, () =>
          store.settleReviewerNotice(record.proposalId, notice.outcome, 'abandoned'),
        );
        log.warn('Reviewer card outcome abandoned: no current login reached its proposer', {
          code: 'reviewer_card_notice_abandoned',
          stage: 'reviewer_card_notice',
          sourceSessionId: record.sourceSessionId,
          ...fields,
        });
        continue;
      }
      this.deliver(record, notice.outcome, undefined, true);
    }
  }

  startSweep(intervalMs = 60_000) {
    if (this.clock) return;
    this.clock = setInterval(() => this.sweep(), intervalMs);
    this.clock.unref?.();
  }

  close() {
    if (this.clock) clearInterval(this.clock);
    this.clock = undefined;
  }

  private readOr(record: RetainedSessionLaunch): RetainedSessionLaunch {
    return (
      this.guard('reviewer_record_read_failed', { proposalId: record.proposalId }, () =>
        this.ports.launches.store.get(record.proposalId, this.ports.owner),
      ) ?? record
    );
  }

  private changed(sessionId: string) {
    this.guard('reviewer_changed_failed', { sessionId }, () => this.ports.changed(sessionId));
  }

  private guard<T>(code: string, fields: Record<string, unknown>, action: () => T): T | undefined {
    try {
      return action();
    } catch (err) {
      log.warn('Reviewer lifecycle step failed', {
        code,
        stage: 'reviewer_lifecycle',
        ...fields,
        err,
      });
      return undefined;
    }
  }
}
