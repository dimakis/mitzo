import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type {
  PrMonitorAuthority,
  PrMonitorDeliveryReceipt,
  PrMonitorObservation,
  PrMonitorProjection,
  PrMonitorRenewalReason,
  PrMonitorSubscription,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import { authLoginRef, type AuthSession } from './interactive-auth-core.js';
import type { Connection } from './connections-store.js';
import type { GitHubReadResponse } from './github-read-response.js';
import { githubMonitorPullSchema } from './pr-monitor-github.js';
import { createPrMonitorObservationRuntime } from './pr-monitor-runtime.js';
import type { PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import { GitHubReadAdmission } from './github-read-admission.js';
import {
  PrMonitorKnownFailure,
  PR_MONITOR_CONNECTION_REVISION_CHANGED,
} from './pr-monitor-incomplete.js';
import { createLogger } from './logger.js';

const log = createLogger('pr-monitor');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const PrMonitorRegisterSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  connectionId: z.uuid(),
  connectionRevision: z.number().int().positive(),
  owner: z.string().regex(/^[\w.-]{1,100}$/),
  name: z.string().regex(/^[\w.-]{1,100}$/),
  pr: z.number().int().positive(),
  expectedExecutionDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
type ManagedConnection = Pick<
  Connection,
  | 'id'
  | 'ownerId'
  | 'templateId'
  | 'status'
  | 'revision'
  | 'identity'
  | 'verifiedAt'
  | 'archivedAt'
  | 'desiredAccountIds'
  | 'publicConfig'
  | 'label'
>;
/** PR Watch's read coverage of one repository for one AI account. */
export type PrWatchRepositoryCoverage =
  | { state: 'covered'; connectionId: string }
  | {
      state: 'repository_not_in_connection_scope';
      connectionId: string;
      connectionRevision: number;
      connectionLabel: string;
      /** GitHub login of the connection's verified identity. */
      connectionIdentity: string;
    }
  | { state: 'connection_unavailable' | 'connection_ambiguous' };
type Options = {
  eventStore: EventStore;
  execution(conversationId: string): PrMonitorSubscription['execution'];
  connection(id: string): ManagedConnection | undefined;
  auth: Pick<
    Parameters<typeof createPrMonitorObservationRuntime>[0]['consent'],
    'hasPersistentRevocationAuthority' | 'isInteractive' | 'isLoginCurrent'
  >;
  read(
    endpoint: string,
    signal: AbortSignal,
    assertCurrent: () => void,
    /** Validator of a retained representation; GitHub answers 304 if unchanged. */
    etag?: string,
  ): Promise<GitHubReadResponse>;
  eligibleAuthors: PrMonitorAuthorPolicy;
  /** Login of the App that publishes the Centaur gate status; unset = unverified. */
  centaurStatusLogin?: (subscription: PrMonitorSubscription) => string | undefined;
  /** Chats with a live session: their PRs are refreshed before the others'. */
  liveOwners?: Parameters<typeof createPrMonitorObservationRuntime>[0]['liveOwners'];
  /** Each published observation (seat merge-queue feed). */
  published?: Parameters<typeof createPrMonitorObservationRuntime>[0]['published'];
  /** Whether a chat has ever been a term or worker of the seat (seat PR transfers). */
  ownerInSeat?(seatId: string, conversationId: string): boolean;
  /** The seat reassigned the PR to this Watch's chat, now its owner Watch;
   * `from`: the chat a moved Watch left. */
  ownerAssigned?(view: PrMonitorObservation, from?: string): void;
  /** Latest wake receipt owned by the ordinary prompt queue; undefined when
   * that owner is unavailable, so clients report wake status as unavailable. */
  deliveryReceipt?(
    subscriptionId: string,
  ): { delivery: PrMonitorDeliveryReceipt | null; wakes: number } | undefined;
  /** Agent-publish auto-start: the chat's current operator login, if any. */
  ownerLogin?(conversationId: string): AuthSession | undefined;
  /** The newest current login of the same operator (any device). Watch
   * renewal falls back to it when the chat's own login has ended; absent or
   * undefined, a lapsed Watch waits for the chat's login. */
  operatorLogin?(): AuthSession | undefined;
  /** Agent-publish auto-start: candidate operator connection IDs. */
  connectionIds?(): string[];
  /** The stored connection without the change-in-progress fence, used only to
   * decide whether a busy connection is relevant (never to read through it). */
  connectionUnfenced?(id: string): ManagedConnection | undefined;
  /** The chat's retained AI account (coverage reasons; never an authority). */
  conversationAccountId?(conversationId: string): string | undefined;
  /** The connection's audit trail (every revision change). Absent: Watches
   * are never re-pinned and a changed connection stays refused. */
  connectionAudit?(
    id: string,
  ): ReadonlyArray<{ revision: number; operation: string; outcome: string }>;
};
/** The only connection change a Watch follows: one repository added to the
 * same read-only connection (ConnectionStore.extendGithubRepositories). */
const ADDITIVE_SCOPE_AUDIT = { operation: 'github_repository', outcome: 'added' } as const;
export type PrMonitorScopeTrigger = 'scope_extended' | 'startup';
export type PrMonitorScopeReconcile = {
  repinned: string[];
  resumed: string[];
  refused: Array<{ subscriptionId: string; connectionId: string; reason: string }>;
};
/** One renewal pass (renewWatches): Watches renewed under a current login,
 * parked Watches resumed, and Watches that still cannot renew, with why. */
export type PrMonitorRenewal = {
  rebound: string[];
  resumed: string[];
  waiting: Array<{ subscriptionId: string; reason: PrMonitorRenewWaiting }>;
};
export type PrMonitorRenewWaiting =
  | 'owner_login_unavailable'
  | 'connection_unavailable'
  | 'connection_busy'
  | 'covered_by_other_chat'
  | 'renew_failed';
type GrantedBy = 'agent-publish' | 'operator';
/** The connection port's expected refusals while renewing: a plain
 * `connection_unavailable`/`connection_busy` Error, or a typed known failure
 * with one of those codes. Undefined for anything else (for example a store
 * I/O error), which must surface as a renewal failure, not as an outage. */
function expectedConnectionRefusal(
  error: unknown,
): { reason: 'connection_unavailable' | 'connection_busy'; cause?: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  const reason =
    error.message === 'connection_unavailable' || error.message === 'connection_busy'
      ? error.message
      : undefined;
  if (!reason) return undefined;
  if (error instanceof PrMonitorKnownFailure) return { reason, cause: error.diagnosticCause };
  return Object.getPrototypeOf(error) === Error.prototype ? { reason } : undefined;
}
/** A sanitized renewal failure: the error class, a stable code when the error
 * carries one (e.g. SQLITE_IOERR), and its message only when it is itself a
 * code-like token. Free text (paths, SQL, payloads) is never logged. */
function renewFailureDiagnostic(error: unknown) {
  if (!(error instanceof Error)) return { errorName: typeof error, cause: 'non_error_thrown' };
  const code = (error as { code?: unknown }).code;
  return {
    errorName: /^[A-Za-z][\w$]{0,63}$/.test(error.name) ? error.name : 'Error',
    cause: /^[a-z][a-z0-9_]{0,63}$/.test(error.message) ? error.message : 'unexpected_error',
    ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? { errorCode: code } : {}),
  };
}
/** Application-owned registration/observation only. No browser attachment, model
 * process or command is created to reconcile a retained explicit Watch. */
/** Refusals that pass: the new owner chat is admitting a command or not
 * started yet, or a read-only connection change is in progress. */
const TRANSIENT_TRANSFER_CODES = new Set([
  'conversation_busy',
  'conversation_unavailable',
  'connection_busy',
]);
/** A pending seat reassignment is retried for a day, then reported and dropped. */
const OWNER_TRANSFER_RETRY_MS = 24 * 60 * 60_000;
export function createPrMonitorController(options: Options) {
  const admission = new GitHubReadAdmission(options.eventStore.githubReadQuota);
  let closed = false;
  const pending = new Map<
    string,
    { fingerprint: string; promise: Promise<ReturnType<typeof registered>> }
  >();
  const registrations = new Set<AbortController>();
  const authorize = (auth: AuthSession) => {
    if (
      closed ||
      !options.auth.hasPersistentRevocationAuthority() ||
      !options.auth.isLoginCurrent(auth) ||
      !options.auth.isInteractive(auth.id)
    )
      throw Error('authority_unavailable');
  };
  const selectedConnection = (
    id: string,
    revision: string,
    repository: string,
    accountId: string,
  ) => {
    const c = options.connection(id);
    if (
      !c ||
      c.id !== id ||
      c.ownerId !== 'operator' ||
      c.templateId !== 'github-readonly' ||
      c.status !== 'active' ||
      !c.identity ||
      !c.verifiedAt ||
      c.archivedAt !== null ||
      !c.desiredAccountIds.includes(accountId) ||
      !Array.isArray(c.publicConfig.allowedRepositories) ||
      !c.publicConfig.allowedRepositories.some((r) => r.toLowerCase() === repository.toLowerCase())
    )
      throw Error('connection_unavailable');
    // Still the same usable connection, but not the revision this Watch (or
    // registration) pinned. An added repository is re-pinned by
    // reconcileConnectionScope; any other change stays refused, with a cause.
    if (String(c.revision) !== revision)
      throw new PrMonitorKnownFailure(
        'connection_unavailable',
        PR_MONITOR_CONNECTION_REVISION_CHANGED,
      );
    return c;
  };
  const connectionFor = (s: PrMonitorSubscription) =>
    selectedConnection(
      s.github.connectionId,
      s.github.identityRevision,
      `${s.github.owner}/${s.github.name}`,
      s.execution.binding.account.accountId,
    );
  const scope = (s: PrMonitorSubscription) => {
    connectionFor(s);
    if (!s.github.principalId) throw Error('connection_unavailable');
    return {
      connectionId: s.github.connectionId,
      connectionRevision: s.github.identityRevision,
      githubPrincipalId: s.github.principalId,
      repositoryId: s.github.repositoryId,
      prNodeId: s.github.prNodeId,
    };
  };
  const assertConversation = (s: PrMonitorSubscription) => {
    if (closed || !isDeepStrictEqual(options.execution(s.conversationId), s.execution))
      throw Error('conversation_unavailable');
  };
  async function read(
    endpoint: string,
    signal: AbortSignal,
    current: () => void,
    identity: string,
    quotaScope?: { connectionId: string; principalId?: string; background?: boolean },
    etag?: string,
  ) {
    signal.throwIfAborted();
    current();
    let abort = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(Error('read_aborted'));
      };
      signal.addEventListener('abort', abort, { once: true });
    });
    let response: GitHubReadResponse;
    const validateResponse = (result: GitHubReadResponse) => {
      if (endpoint !== '/user' || result.status !== 200) return;
      const actual = z
        .object({ id: z.number().int().positive(), login: z.string() })
        .parse(result.data);
      if (actual.login.toLowerCase() !== identity.toLowerCase())
        throw Error('connection_unavailable');
    };
    try {
      const transport = () => options.read(endpoint, signal, current, etag);
      response = await Promise.race([
        quotaScope
          ? admission.read(
              endpoint,
              {
                ...quotaScope,
                signal,
                assertCurrent: current,
                background: quotaScope.background ?? false,
                validateResponse,
              },
              transport,
            )
          : transport(),
        cancelled,
      ]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
    signal.throwIfAborted();
    current();
    validateResponse(response);
    return response;
  }
  const runtime = createPrMonitorObservationRuntime({
    eventStore: options.eventStore,
    eligibleAuthors: options.eligibleAuthors,
    centaurStatusLogin: options.centaurStatusLogin,
    published: options.published,
    liveOwners: options.liveOwners,
    consent: { ...options.auth, assertConversation, connection: scope },
    transport: (endpoint, signal, current, request, etag) =>
      read(
        endpoint,
        signal,
        current,
        connectionFor(request.subscription).identity!,
        undefined,
        etag,
      ),
  });
  /** Whether the current Watch authority's owner login still admits wakes:
   * the delivery owner's own check (expired or revoked both fail), so the
   * view never shows On while wakes are refused with authority_expired. */
  const watchOwnerCurrent = (projection: PrMonitorProjection) => {
    if (!projection.subscription.watch) return undefined;
    const authority = options.eventStore.prMonitor.authority(
      projection.subscription.id,
      'pr-watch',
    );
    if (!authority || authority.revokedAt !== null) return undefined;
    return options.auth.isLoginCurrent({
      id: authority.issuer.authSessionId,
      expiresAt: authority.issuer.authExpiresAt,
    });
  };
  /** Whether a Watch authority admits wakes now: unrevoked, unexpired, no
   * Stop pending, and its owner login current (the delivery owner's check). */
  const authorityLive = (
    subscriptionId: string,
    authority: PrMonitorAuthority | null,
    now = Date.now(),
  ): authority is PrMonitorAuthority =>
    !!authority &&
    authority.revokedAt === null &&
    (authority.expiresAt === null || authority.expiresAt > now) &&
    !options.eventStore.prMonitor.pendingWatchRevocation(subscriptionId) &&
    options.auth.isLoginCurrent({
      id: authority.issuer.authSessionId,
      expiresAt: authority.issuer.authExpiresAt,
    });
  /** Whether a Watch wakes its chat now: running, with its current authority live. */
  const watchLive = (view: PrMonitorObservation, now = Date.now()) => {
    const s = view.subscription;
    if (s.lifecycle !== 'watching' || !s.watch) return false;
    const authority = options.eventStore.prMonitor.authority(s.id, 'pr-watch');
    return (
      authority?.id === s.watch.id &&
      authority.revision === s.watch.revision &&
      authorityLive(s.id, authority, now)
    );
  };
  /** Another chat's running Watch of the same PR (same operator) whose
   * authority is live: it receives the PR's wakes. Shared by the renewal
   * guard, the projection's coveredBy and former-owner retirement. */
  const liveWatchInOtherChat = (s: PrMonitorSubscription, now = Date.now()) =>
    options.eventStore.prMonitor
      .samePrWatches(s)
      .find(
        (peer) =>
          peer.conversationId !== s.conversationId && authorityLive(peer.id, peer.authority, now),
      );
  /** Another chat's live Watch of the same PR, when this Watch is not live. */
  const coveredBy = (view: PrMonitorObservation): PrMonitorProjection['coveredBy'] => {
    if (!view.subscription.watch || watchLive(view)) return null;
    const peer = liveWatchInOtherChat(view.subscription);
    return peer ? { conversationId: peer.conversationId, subscriptionId: peer.id } : null;
  };
  /**
   * The PR changed owner chat: `keep` started because its chat pushed the PR.
   * Former owners' agent-publish Watches are retired so they neither take the
   * PR's wakes nor ask for renewal (an operator-granted Watch in another chat
   * is the operator's and stays). `startup` retires only those that are no
   * longer live, because which live Watch is the owner is then unknown.
   */
  function retireFormerOwners(
    keep: { conversationId: string; subscriptionId: string },
    trigger: 'agent_publish_start' | 'startup',
  ) {
    const store = options.eventStore.prMonitor;
    const now = Date.now();
    const retired = store.retireSuperseded({
      operatorId: 'ordinary:user',
      keep,
      now,
      retire: (view, authority) =>
        authority.issuer.realm === 'standing' &&
        authority.issuer.grantedBy === 'agent-publish' &&
        (trigger === 'agent_publish_start' || !watchLive(view, now)),
    });
    if (!retired.length) return retired;
    const s = store.read('ordinary:user', keep.conversationId, keep.subscriptionId).subscription;
    for (const r of retired) {
      // Owner-keyed consumers (the Merge queue) move the PR to the new owner.
      try {
        options.published?.(store.read('ordinary:user', r.conversationId, r.subscriptionId));
      } catch (error) {
        log.error('Retired PR Watch could not be forwarded', {
          stage: 'retire',
          code: 'pr_watch_retire_forward_failed',
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          subscriptionId: r.subscriptionId,
          conversationId: r.conversationId,
        });
      }
      log.info('PR Watch retired: another chat took the PR over', {
        stage: 'retire',
        code: 'pr_watch_superseded',
        trigger,
        repository: `${s.github.owner}/${s.github.name}`,
        pr: s.github.pr,
        subscriptionId: r.subscriptionId,
        conversationId: r.conversationId,
        supersededBySubscriptionId: keep.subscriptionId,
        supersededByConversationId: keep.conversationId,
      });
    }
    return retired;
  }
  /**
   * The seat reassigned a PR to `to` (a Workers row's prs, owns or landing).
   * The owner Watch follows in one store transaction (see
   * PrMonitorStore.transferOwner); owner-keyed consumers (the Merge queue)
   * then see the moved, restarted and retired Watches. No GitHub read.
   */
  function transferOwner(input: {
    repository: string;
    pr: number;
    to: string;
    seatId: string;
    /** Set by the retry pass; a direct reassignment supersedes pending ones. */
    retry?: boolean;
  }) {
    if (closed) throw Error('authority_unavailable');
    const store = options.eventStore.prMonitor;
    const now = Date.now();
    let result: ReturnType<typeof store.transferOwner>;
    try {
      result = store.transferOwner({
        operatorId: 'ordinary:user',
        repository: input.repository,
        pr: input.pr,
        to: input.to,
        execution: () => structuredClone(options.execution(input.to)),
        // The moved Watch keeps reading through its connection: it must serve
        // the new owner's account, or its first read would fail with nobody
        // left watching.
        covers: (connectionId, execution) => {
          const coverage = repositoryCoverage(
            input.repository,
            execution.binding.account.accountId,
          );
          return coverage.state === 'covered' && coverage.connectionId === connectionId;
        },
        authorityLive: (subscriptionId, authority) => authorityLive(subscriptionId, authority, now),
        // Only chats that have been in the writing seat (a removed worker
        // included) give up or take its PRs' owner Watches.
        eligibleOwner: (conversationId) =>
          options.ownerInSeat?.(input.seatId, conversationId) ?? false,
        now,
      });
    } catch (error) {
      // The new owner chat is mid-admission or not started yet, or a
      // connection change is in progress: nothing moved (the transaction rolled
      // back). Kept durably and retried by the tick, never dropped.
      const code = error instanceof Error ? error.message : '';
      if (!TRANSIENT_TRANSFER_CODES.has(code)) throw error;
      const pending = store.queueOwnerTransfer({
        operatorId: 'ordinary:user',
        repository: input.repository,
        pr: input.pr,
        to: input.to,
        seatId: input.seatId,
        code,
        // 30 s, doubling, at most 10 min between attempts.
        nextAt: (attempts) => now + Math.min(30_000 * 2 ** (attempts - 1), 600_000),
        now,
      });
      const delay = pending.nextAt - now;
      log.info('PR Watch owner transfer waits for the new owner chat', {
        stage: 'transfer',
        code: 'pr_watch_owner_pending',
        cause: code,
        repository: input.repository,
        pr: input.pr,
        conversationId: input.to,
        attempt: pending.attempts,
        retryInMs: delay,
      });
      return {
        status: 'pending' as const,
        subscriptionId: null,
        retired: [],
        reason: code,
      };
    }
    // Settled (moved, already owner, or a lasting refusal): no retry left. A
    // direct reassignment is the seat's latest word on the PR, so it clears an
    // older pending one to another chat too (CEN-201B2D8077E7).
    store.settleOwnerTransfer(
      'ordinary:user',
      input.repository,
      input.pr,
      input.retry ? input.to : null,
    );
    // Retired former owners first, then the new owner's Watch: its Merge queue
    // row passes to it whoever held it (a former owner whose Watch the
    // operator granted keeps watching, but no longer owns the row).
    const changed = [
      ...result.retired.map((r) => ({ ...r, owner: false })),
      ...(result.subscriptionId
        ? [{ conversationId: input.to, subscriptionId: result.subscriptionId, owner: true }]
        : []),
    ];
    for (const c of changed) {
      const view = store.find('ordinary:user', c.conversationId, c.subscriptionId);
      if (!view) continue;
      try {
        if (c.owner && options.ownerAssigned) options.ownerAssigned(view, result.movedFrom);
        else options.published?.(view);
      } catch (error) {
        log.error('Transferred PR Watch could not be forwarded', {
          stage: 'transfer',
          code: 'pr_watch_transfer_forward_failed',
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          subscriptionId: c.subscriptionId,
          conversationId: c.conversationId,
        });
      }
    }
    const level = result.status === 'skipped' ? 'warn' : 'info';
    log[level]('PR Watch owner follows the seat', {
      stage: 'transfer',
      code: `pr_watch_owner_${result.status}`,
      repository: input.repository,
      pr: input.pr,
      conversationId: input.to,
      subscriptionId: result.subscriptionId,
      retired: result.retired.map((r) => r.conversationId),
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return result;
  }
  /**
   * Retire lapsed former-owner Watches of PRs another chat watches live,
   * from stored state only (no GitHub read): the rows that predate owner-change
   * retirement, and any left by an interrupted start. Each PR is reconciled
   * independently; a failure is logged and the next PR continues.
   */
  /**
   * Retry seat reassignments that waited for their new owner chat (stored
   * state only, no GitHub read). Each is independent; one that has waited a
   * day is reported and dropped (the seat can list the PR again).
   */
  function retryOwnerTransfers(now = Date.now()) {
    const store = options.eventStore.prMonitor;
    for (const pending of store.dueOwnerTransfers(now)) {
      if (now - pending.requestedAt > OWNER_TRANSFER_RETRY_MS) {
        store.settleOwnerTransfer(pending.operatorId, pending.repository, pending.pr, pending.to);
        log.error('PR Watch owner transfer gave up waiting for the new owner chat', {
          stage: 'transfer',
          code: 'pr_watch_owner_transfer_expired',
          cause: pending.code,
          repository: pending.repository,
          pr: pending.pr,
          conversationId: pending.to,
          seatId: pending.seatId,
          attempts: pending.attempts,
        });
        continue;
      }
      // Shutting down: leave every entry for the next start.
      if (closed) return;
      try {
        transferOwner({
          repository: pending.repository,
          pr: pending.pr,
          to: pending.to,
          seatId: pending.seatId,
          retry: true,
        });
      } catch (error) {
        // Storage briefly busy says nothing about the reassignment: it stays
        // queued for the next tick (within the one-day bound).
        const code = (error as { code?: unknown } | null)?.code;
        if (closed || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
          log.warn('PR Watch owner transfer retry deferred', {
            stage: 'transfer',
            code: 'pr_watch_owner_transfer_deferred',
            cause: closed ? 'controller_closed' : String(code),
            repository: pending.repository,
            pr: pending.pr,
            conversationId: pending.to,
          });
          continue;
        }
        // A lasting failure: settle it so it is not retried forever.
        store.settleOwnerTransfer(pending.operatorId, pending.repository, pending.pr, pending.to);
        log.error('PR Watch owner transfer retry failed', {
          stage: 'transfer',
          code: 'pr_watch_owner_transfer_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          repository: pending.repository,
          pr: pending.pr,
          conversationId: pending.to,
        });
      }
    }
  }
  function retireLapsedFormerOwners() {
    const store = options.eventStore.prMonitor;
    const seen = new Set<string>();
    let retired = 0;
    for (const pin of store.connectionPins()) {
      const view = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
      if (!view) continue;
      const pr = JSON.stringify([
        view.subscription.github.repositoryId,
        view.subscription.github.prNodeId,
      ]);
      if (seen.has(pr)) continue;
      seen.add(pr);
      try {
        // Every running Watch of the PR: this one (when running) and the
        // other chats' (samePrWatches).
        const s = view.subscription;
        const watches = [
          ...(s.lifecycle === 'watching'
            ? [
                {
                  conversationId: s.conversationId,
                  id: s.id,
                  authority: store.authority(s.id, 'pr-watch'),
                },
              ]
            : []),
          ...store.samePrWatches(s),
        ];
        if (new Set(watches.map((w) => w.conversationId)).size < 2) continue;
        // The owner: a live agent-publish Watch, most recently granted first.
        const owner = watches
          .filter((w) => authorityLive(w.id, w.authority))
          .flatMap((w) =>
            w.authority?.issuer.realm === 'standing' &&
            w.authority.issuer.grantedBy === 'agent-publish'
              ? [{ w, grantedAt: w.authority.issuer.grantedAt }]
              : [],
          )
          .sort((a, b) => b.grantedAt - a.grantedAt)[0]?.w;
        if (!owner) continue;
        retired += retireFormerOwners(
          { conversationId: owner.conversationId, subscriptionId: owner.id },
          'startup',
        ).length;
      } catch (error) {
        log.error('Former PR owner Watches could not be retired', {
          stage: 'retire',
          code: 'pr_watch_retire_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : typeof error,
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          repository: `${view.subscription.github.owner}/${view.subscription.github.name}`,
          pr: view.subscription.github.pr,
          subscriptionId: view.subscription.id,
        });
      }
    }
    return retired;
  }
  const withDelivery = (projection: PrMonitorProjection): PrMonitorProjection => {
    const receipt = options.deliveryReceipt?.(projection.subscription.id);
    const ownerCurrent = watchOwnerCurrent(projection);
    const covered = coveredBy(projection);
    return {
      ...projection,
      ...(ownerCurrent === undefined ? {} : { watchOwnerCurrent: ownerCurrent }),
      coveredBy: covered,
      ...(receipt
        ? {
            delivery: receipt.delivery,
            counters: { ...projection.counters, wakes: receipt.wakes },
          }
        : {}),
    };
  };
  function registered(auth: AuthSession, conversationId: string, id: string) {
    authorize(auth);
    const projection = withDelivery(
      options.eventStore.prMonitor.projection('ordinary:user', conversationId, id),
    );
    assertConversation(projection.subscription);
    return { projection, reviewedScope: scope(projection.subscription) };
  }
  /** v008: registering a PR starts standing read-only Watch at once. The
   * deterministic request ID makes a retried registration finish a start that
   * did not complete, without restarting a Watch the operator has stopped. */
  function startRegisteredWatch(
    auth: AuthSession,
    conversationId: string,
    id: string,
    grantedBy: GrantedBy,
  ) {
    const view = options.eventStore.prMonitor.read('ordinary:user', conversationId, id);
    const s = view.subscription;
    if (s.watch !== null || s.lifecycle !== 'paused') return;
    runtime.consent.startStanding(auth, {
      requestId: `pr-register-watch:${id}`,
      conversationId,
      subscriptionId: id,
      expectedRevision: s.revision,
      expectedAuthorityRevision: 0,
      grantedBy,
    });
  }
  const context = (auth: AuthSession, id: string) => {
    authorize(auth);
    try {
      return { executionAvailable: true, executionDigest: digest(options.execution(id)) };
    } catch {
      return { executionAvailable: false, executionDigest: null };
    }
  };
  async function register(
    auth: AuthSession,
    conversationId: string,
    raw: unknown,
    grantedBy: GrantedBy = 'operator',
  ) {
    const input = PrMonitorRegisterSchema.parse(raw);
    authorize(auth);
    const execution = structuredClone(options.execution(conversationId));
    if (digest(execution) !== input.expectedExecutionDigest) throw Error('execution_changed');
    const original = structuredClone(
      selectedConnection(
        input.connectionId,
        String(input.connectionRevision),
        `${input.owner}/${input.name}`,
        execution.binding.account.accountId,
      ),
    );
    const store = options.eventStore.prMonitor;
    const derive = (generation: number) => {
      const hex = digest([
        'pr-registration-v1',
        conversationId,
        input.requestId,
        ...(generation ? [generation] : []),
      ]);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    };
    // A row this registration created can have moved to another chat (the
    // seat reassigned the PR) or been replaced there: its ID and request
    // record stay taken, so the chat registering again takes the next one.
    let id = derive(0);
    for (
      let generation = 1;
      generation < 16 &&
      !store.find('ordinary:user', conversationId, id) &&
      (store.subscriptionExists(id) || store.hasRequest(`pr-register:${id}`));
      generation++
    )
      id = derive(generation);
    // Exact lookup: a bounded list can omit an existing row and repeat reads.
    const existing = store.find('ordinary:user', conversationId, id);
    if (existing) {
      const s = existing.subscription;
      if (
        s.github.connectionId !== input.connectionId ||
        s.github.identityRevision !== String(input.connectionRevision) ||
        s.github.owner.toLowerCase() !== input.owner.toLowerCase() ||
        s.github.name.toLowerCase() !== input.name.toLowerCase() ||
        s.github.pr !== input.pr ||
        !isDeepStrictEqual(s.execution, execution)
      )
        throw Error('request_conflict');
      startRegisteredWatch(auth, conversationId, id, grantedBy);
      return registered(auth, conversationId, id);
    }
    const key = digest([auth.id, conversationId, input.requestId]);
    const fingerprint = digest(input);
    const active = pending.get(key);
    if (active) {
      if (active.fingerprint !== fingerprint) throw Error('request_conflict');
      return active.promise;
    }
    const controller = new AbortController();
    registrations.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    const current = () => {
      signal.throwIfAborted();
      authorize(auth);
      if (!isDeepStrictEqual(execution, options.execution(conversationId)))
        throw Error('execution_changed');
      if (
        !isDeepStrictEqual(
          original,
          selectedConnection(
            input.connectionId,
            String(input.connectionRevision),
            `${input.owner}/${input.name}`,
            execution.binding.account.accountId,
          ),
        )
      )
        throw Error('connection_unavailable');
    };
    const operation = (async () => {
      // This first identity probe is part of the explicit interactive registration,
      // never a background read or promotion of an ephemeral GitHub tool grant.
      const identity = await read('/user', signal, current, original.identity!, {
        connectionId: input.connectionId,
      });
      if (identity.status !== 200) throw Error('connection_unavailable');
      const principal = z.object({ id: z.number().int().positive() }).parse(identity.data);
      const principalId = `github:${principal.id}`;
      const endpoint = `/repos/${input.owner}/${input.name}/pulls/${input.pr}`;
      const quotaScope = { connectionId: input.connectionId, principalId };
      const first = await read(endpoint, signal, current, original.identity!, quotaScope);
      if (first.status !== 200) throw Error('pr_unavailable');
      const p = githubMonitorPullSchema.parse(first.data);
      const final = await read(endpoint, signal, current, original.identity!, quotaScope);
      if (final.status !== 200 || !isDeepStrictEqual(p, githubMonitorPullSchema.parse(final.data)))
        throw Error('pr_changed');
      if (
        p.number !== input.pr ||
        p.base.repo.owner.login.toLowerCase() !== input.owner.toLowerCase() ||
        p.base.repo.name.toLowerCase() !== input.name.toLowerCase() ||
        p.merged
      )
        throw Error('pr_unavailable');
      current();
      options.eventStore.prMonitor.create(`pr-register:${id}`, {
        version: 1,
        id,
        revision: 1,
        operatorId: 'ordinary:user',
        conversationId,
        github: {
          connectionId: input.connectionId,
          identityRevision: String(input.connectionRevision),
          principalId,
          repositoryId: p.base.repo.node_id,
          prNodeId: p.node_id,
          owner: p.base.repo.owner.login,
          name: p.base.repo.name,
          pr: p.number,
        },
        execution,
        head: null,
        watch: null,
        autoFix: null,
        merge: null,
        lifecycle: 'paused',
        lastAttemptAt: null,
        lastSuccessfulRefreshAt: null,
        nextRefreshAt: null,
        snapshotRevision: 0,
        eligibilityRevision: 0,
        eligibilityDigest: digest([]),
      });
      startRegisteredWatch(auth, conversationId, id, grantedBy);
      return registered(auth, conversationId, id);
    })().finally(() => {
      pending.delete(key);
      registrations.delete(controller);
    });
    pending.set(key, { fingerprint, promise: operation });
    return operation;
  }
  /** v008: after the chat's agent publishes or pushes a PR through the managed
   * publisher, watch it under the chat's operator login and its single
   * configured read-only GitHub connection for that repository. A PR already
   * registered in this chat, including one the operator stopped, is left as
   * it is; repeated pushes reuse one deterministic registration. */
  async function autoRegister(input: { conversationId: string; repository: string; pr: number }) {
    const parts = input.repository.split('/');
    const [repoOwner, name] = parts;
    if (
      parts.length !== 2 ||
      !repoOwner ||
      !name ||
      !Number.isSafeInteger(input.pr) ||
      input.pr < 1
    )
      throw Error('invalid_pull_request');
    const existing = options.eventStore.prMonitor.findPullRequest(
      'ordinary:user',
      input.conversationId,
      { owner: repoOwner, name, pr: input.pr },
    );
    // The start is confirmed first; a failed retirement is reported and the
    // next start or the periodic pass retries it.
    const keep = (subscriptionId: string) => {
      try {
        retireFormerOwners(
          { conversationId: input.conversationId, subscriptionId },
          'agent_publish_start',
        );
      } catch (error) {
        log.error('Former PR owner Watches could not be retired', {
          stage: 'retire',
          code: 'pr_watch_retire_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : typeof error,
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          repository: input.repository,
          pr: input.pr,
          subscriptionId,
          conversationId: input.conversationId,
        });
      }
    };
    if (existing) {
      const s = existing.subscription;
      // A Watch retired because another chat took the PR over resumes when
      // this chat pushes the PR again: it is the owner again (and the other
      // chat's Watch is retired in turn). A Watch the operator stopped has no
      // supersededBy and stays stopped.
      const authority =
        s.watch && existing.supersededBy
          ? options.eventStore.prMonitor.authority(s.id, 'pr-watch')
          : null;
      if (
        authority &&
        authority.revokedAt !== null &&
        s.lifecycle !== 'merged' &&
        s.lifecycle !== 'removed'
      ) {
        const owner = options.ownerLogin?.(input.conversationId);
        if (!owner) throw Error('owner_login_unavailable');
        authorize(owner);
        runtime.consent.startStanding(owner, {
          requestId: `pr-resume-superseded:${s.id}:${authority.revision}`,
          conversationId: input.conversationId,
          subscriptionId: s.id,
          expectedRevision: s.revision,
          expectedAuthorityRevision: authority.revision,
          grantedBy: 'agent-publish',
        });
        log.info('PR Watch resumed: this chat pushed the PR again', {
          stage: 'retire',
          code: 'pr_watch_owner_resumed',
          repository: input.repository,
          pr: input.pr,
          subscriptionId: s.id,
          conversationId: input.conversationId,
        });
        keep(s.id);
        return { subscriptionId: s.id, started: true };
      }
      // Finish a start that did not complete (paused with no Watch yet). A Watch
      // the operator stopped has a reference and stays stopped. A live Watch
      // whose login ended, or that its connection parked, renews now (the same
      // pass the scheduler runs each tick), never with new scope.
      if (s.watch !== null || s.lifecycle !== 'paused') {
        if (s.watch !== null) renewWatches(s.id, true);
        // This chat pushed the PR and already watches it: it is the owner, so
        // another chat's owner Watch retires (mitzo-core#36 kept two).
        const own = options.eventStore.prMonitor.authority(s.id, 'pr-watch');
        if (s.lifecycle === 'watching' && own && own.revokedAt === null) keep(s.id);
        return { subscriptionId: s.id, started: false };
      }
      const owner = options.ownerLogin?.(input.conversationId);
      if (!owner) throw Error('owner_login_unavailable');
      authorize(owner);
      startRegisteredWatch(owner, input.conversationId, s.id, 'agent-publish');
      keep(s.id);
      return { subscriptionId: s.id, started: true };
    }
    const owner = options.ownerLogin?.(input.conversationId);
    if (!owner) throw Error('owner_login_unavailable');
    const execution = options.execution(input.conversationId);
    const connection = soleConnection(`${repoOwner}/${name}`, execution);
    const registeredPr = await register(
      owner,
      input.conversationId,
      {
        requestId: `agent-publish:${repoOwner.toLowerCase()}/${name.toLowerCase()}#${input.pr}`,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        owner: repoOwner,
        name,
        pr: input.pr,
        expectedExecutionDigest: digest(execution),
      },
      'agent-publish',
    );
    keep(registeredPr.projection.subscription.id);
    return { subscriptionId: registeredPr.projection.subscription.id, started: true };
  }
  /** Active, verified read-only operator connections assigned to this account,
   * whatever their repository scope. A connection change in progress is
   * transient (connection_busy) rather than an absent connection. */
  function accountConnections(accountId: string) {
    const qualifies = (c: ManagedConnection | undefined, id: string): c is ManagedConnection =>
      Boolean(
        c &&
        c.id === id &&
        c.ownerId === 'operator' &&
        c.templateId === 'github-readonly' &&
        c.status === 'active' &&
        c.identity &&
        c.verifiedAt &&
        c.archivedAt === null &&
        c.desiredAccountIds.includes(accountId) &&
        Array.isArray(c.publicConfig.allowedRepositories),
      );
    return (options.connectionIds?.() ?? []).flatMap((id) => {
      let c: ManagedConnection | undefined;
      try {
        c = options.connection(id);
      } catch (error) {
        // Busy matters only for a connection that would otherwise qualify: an
        // unrelated connection's change (another template, account or an
        // archived row) must never stall PR Watch for every repository.
        if (
          error instanceof Error &&
          error.message === 'connection_busy' &&
          qualifies(options.connectionUnfenced?.(id), id)
        )
          throw error;
        return [];
      }
      return qualifies(c, id) ? [c] : [];
    });
  }
  const covers = (c: ManagedConnection, repository: string) =>
    (c.publicConfig.allowedRepositories as unknown[]).some(
      (r) => typeof r === 'string' && r.toLowerCase() === repository.toLowerCase(),
    );
  /** Whether PR Watch can read `repository` for this account, and if not, why.
   * `extendable`: exactly one read-only connection is assigned and only its
   * repository scope is missing, so one operator approval can add it. */
  function repositoryCoverage(repository: string, accountId: string): PrWatchRepositoryCoverage {
    const assigned = accountConnections(accountId);
    const covering = assigned.filter((c) => covers(c, repository));
    if (covering.length === 1) return { state: 'covered', connectionId: covering[0].id };
    if (covering.length > 1) return { state: 'connection_ambiguous' };
    if (assigned.length > 1) return { state: 'connection_ambiguous' };
    if (!assigned.length) return { state: 'connection_unavailable' };
    const c = assigned[0];
    return {
      state: 'repository_not_in_connection_scope',
      connectionId: c.id,
      connectionRevision: c.revision,
      connectionLabel: c.label,
      connectionIdentity: c.identity!,
    };
  }
  /** The single configured read-only operator connection that covers this
   * repository for the chat's account; several or none refuse auto-Watch with
   * the reason (repository_not_in_connection_scope when one approval fixes it). */
  function soleConnection(repository: string, execution: PrMonitorSubscription['execution']) {
    const coverage = repositoryCoverage(repository, execution.binding.account.accountId);
    if (coverage.state !== 'covered') throw Error(coverage.state);
    const c = options.connection(coverage.connectionId);
    if (!c) throw Error('connection_unavailable');
    return selectedConnection(
      c.id,
      String(c.revision),
      repository,
      execution.binding.account.accountId,
    );
  }
  // Principal attestation per connection revision for background discovery
  // reads, renewed hourly. The registration that follows attests again.
  const principals = new Map<string, { principalId: string; at: number }>();
  const discoveryPullSchema = z.array(
    z.object({
      number: z.number().int().positive(),
      state: z.enum(['open', 'closed']),
      head: z.object({ ref: z.string().min(1).max(255), sha: z.string() }),
      base: z.object({
        repo: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
      }),
    }),
  );
  /** Route-agnostic auto-Watch: find pull requests whose head is `branch` (a
   * branch this chat pushed, by any route: native git/gh, TaskExecution or the
   * managed publisher) and watch every open one in this chat. One background
   * list read through the shared quota owner; registration then reuses
   * autoRegister, so a Watch the operator stopped stays stopped. `found` is
   * true when any PR (open or finished) exists for the branch.
   *
   * `headSha` (a local-only repository-task branch, whose push left no
   * remote-tracking ref): only a PR whose head is exactly that commit counts,
   * for registration and for `found`, so an unpushed local commit keeps
   * looking and nothing else is attributed to this chat. */
  async function discoverBranch(input: {
    conversationId: string;
    repository: string;
    branch: string;
    headSha?: string;
  }) {
    if (closed) throw Error('authority_unavailable');
    const owner = options.ownerLogin?.(input.conversationId);
    if (!owner) throw Error('owner_login_unavailable');
    const [repoOwner, name, extra] = input.repository.split('/');
    if (
      extra !== undefined ||
      !repoOwner ||
      !name ||
      !/^[\w.-]{1,100}$/.test(repoOwner) ||
      !/^[\w.-]{1,100}$/.test(name) ||
      !/^[\w./-]{1,255}$/.test(input.branch) ||
      input.branch.includes('..') ||
      (input.headSha !== undefined && !/^[a-f0-9]{40}$/.test(input.headSha))
    )
      throw Error('invalid_pull_request');
    const execution = options.execution(input.conversationId);
    const connection = soleConnection(`${repoOwner}/${name}`, execution);
    const signal = AbortSignal.timeout(20000);
    const current = () => {
      signal.throwIfAborted();
      if (closed) throw Error('authority_unavailable');
      if (!isDeepStrictEqual(execution, options.execution(input.conversationId)))
        throw Error('execution_changed');
      const live = options.connection(connection.id);
      if (!live || live.revision !== connection.revision || live.status !== 'active')
        throw Error('connection_unavailable');
    };
    const key = `${connection.id}:${connection.revision}`;
    let principal = principals.get(key);
    if (!principal || Date.now() - principal.at > 3_600_000) {
      const identity = await read('/user', signal, current, connection.identity!, {
        connectionId: connection.id,
        background: true,
      });
      if (identity.status !== 200) throw Error('connection_unavailable');
      const id = z.object({ id: z.number().int().positive() }).parse(identity.data).id;
      principal = { principalId: `github:${id}`, at: Date.now() };
      principals.set(key, principal);
    }
    const head = encodeURIComponent(`${repoOwner}:${input.branch}`);
    const listed = await read(
      `/repos/${repoOwner}/${name}/pulls?state=all&head=${head}&sort=created&direction=desc&per_page=5`,
      signal,
      current,
      connection.identity!,
      { connectionId: connection.id, principalId: principal.principalId, background: true },
    );
    if (listed.status !== 200) throw Error('pr_unavailable');
    const pulls = discoveryPullSchema
      .parse(listed.data)
      .filter(
        (p) =>
          p.head.ref === input.branch &&
          (input.headSha === undefined || p.head.sha === input.headSha) &&
          p.base.repo.owner.login.toLowerCase() === repoOwner.toLowerCase() &&
          p.base.repo.name.toLowerCase() === name.toLowerCase(),
      );
    const registered: { pr: number; subscriptionId: string; started: boolean }[] = [];
    for (const p of pulls.filter((pull) => pull.state === 'open')) {
      const result = await autoRegister({
        conversationId: input.conversationId,
        repository: `${repoOwner}/${name}`,
        pr: p.number,
      });
      registered.push({ pr: p.number, ...result });
    }
    return { found: pulls.length > 0, registered };
  }
  /**
   * Every Watch pins the connection revision it was granted under. Adding a
   * repository to a read-only connection bumps that revision without changing
   * its identity, principal, gateway or accounts (extendGithubRepositories
   * refuses anything else), so Watches pinned to an earlier revision follow
   * it when every revision since their pin is an audited repository addition
   * and their repository and account are still covered. Any other change
   * (or a gap in the audit trail) stays refused. Runs after each addition and
   * once at startup, which also resumes Watches already stranded by one.
   */
  /** Refusals already logged, by subscription, pin, reason and target revision:
   * a retried reconcile (a busy connection at startup) never repeats them. */
  const reportedRefusals = new Set<string>();
  function reconcileConnectionScope(
    trigger: PrMonitorScopeTrigger,
    connectionId?: string,
  ): PrMonitorScopeReconcile {
    const result: PrMonitorScopeReconcile = { repinned: [], resumed: [], refused: [] };
    const audit = options.connectionAudit;
    if (closed || !audit) return result;
    const store = options.eventStore.prMonitor;
    for (const pin of store.connectionPins(connectionId)) {
      const refuse = (reason: string, detail: { currentRevision?: number } = {}) => {
        result.refused.push({
          subscriptionId: pin.subscriptionId,
          connectionId: pin.connectionId,
          reason,
        });
        const reported = [
          pin.subscriptionId,
          pin.identityRevision,
          reason,
          detail.currentRevision ?? '',
        ].join('|');
        if (reportedRefusals.has(reported)) return;
        reportedRefusals.add(reported);
        log.warn('PR Watch was not re-pinned to its changed connection', {
          stage: 'scope_repin',
          code: 'pr_watch_scope_repin_refused',
          reason,
          trigger,
          subscriptionId: pin.subscriptionId,
          conversationId: pin.conversationId,
          connectionId: pin.connectionId,
          pinnedRevision: pin.identityRevision,
          ...detail,
        });
      };
      let c: ManagedConnection | undefined;
      try {
        c = options.connection(pin.connectionId);
      } catch (error) {
        refuse(
          error instanceof Error && /^[a-z_]{1,64}$/.test(error.message)
            ? error.message
            : 'connection_read_failed',
        );
        continue;
      }
      if (!c) {
        refuse('connection_unavailable');
        continue;
      }
      const to = c.revision;
      if (String(to) === pin.identityRevision) continue;
      const from = Number(pin.identityRevision);
      if (!Number.isSafeInteger(from) || from >= to) {
        refuse('revision_not_behind', { currentRevision: to });
        continue;
      }
      const view = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
      if (!view) continue;
      const s = view.subscription;
      const repository = `${s.github.owner}/${s.github.name}`;
      try {
        selectedConnection(
          pin.connectionId,
          String(to),
          repository,
          s.execution.binding.account.accountId,
        );
      } catch {
        refuse('connection_unavailable', { currentRevision: to });
        continue;
      }
      let changes: ReturnType<NonNullable<Options['connectionAudit']>>;
      try {
        changes = audit(pin.connectionId).filter((e) => e.revision > from && e.revision <= to);
      } catch {
        refuse('connection_audit_unavailable', { currentRevision: to });
        continue;
      }
      let additive = changes.every(
        (e) =>
          e.operation === ADDITIVE_SCOPE_AUDIT.operation &&
          e.outcome === ADDITIVE_SCOPE_AUDIT.outcome,
      );
      for (let revision = from + 1; additive && revision <= to; revision++)
        additive = changes.some((e) => e.revision === revision);
      if (!additive) {
        refuse('non_additive_change', { currentRevision: to });
        continue;
      }
      const applied = store.repinConnectionRevision({
        operatorId: pin.operatorId,
        conversationId: pin.conversationId,
        subscriptionId: pin.subscriptionId,
        connectionId: pin.connectionId,
        from: pin.identityRevision,
        to: String(to),
        now: Date.now(),
      });
      if (!applied) continue;
      result.repinned.push(pin.subscriptionId);
      // Its earlier refusals no longer apply; a new one is reported afresh.
      for (const reported of reportedRefusals)
        if (reported.startsWith(`${pin.subscriptionId}|`)) reportedRefusals.delete(reported);
      if (applied.resumed) result.resumed.push(pin.subscriptionId);
      log.info('PR Watch followed an added repository on its connection', {
        stage: 'scope_repin',
        code: 'pr_watch_scope_repinned',
        trigger,
        subscriptionId: pin.subscriptionId,
        conversationId: pin.conversationId,
        connectionId: pin.connectionId,
        repository,
        fromRevision: pin.identityRevision,
        toRevision: String(to),
        resumed: applied.resumed,
      });
    }
    return result;
  }
  /** Last reported reason a Watch could not renew, so a persistent reason is
   * logged once per change rather than on every tick. */
  const reportedWaits = new Map<string, PrMonitorRenewWaiting>();
  /**
   * Keep every live Watch on an open PR running without an operator card:
   *
   * - A Watch whose login has ended (expiry, logout on that device, secret
   *   rotation) is renewed under a current login of the same operator: the
   *   chat's own login, else the newest current one.
   * - A Watch parked because its connection was unavailable resumes when its
   *   bounded backoff is due and the same connection is usable again; while it
   *   is not, the next check moves forward on the same backoff. Automatic
   *   resumption stops after PR_MONITOR_AUTO_RESUME_LIMIT failed observations.
   *
   * `activity` (the chat's agent published or pushed the PR again, the same
   * trigger that starts a standing Watch on a new PR) also converts a legacy
   * time-boxed Watch into the standing Watch, and resumes a parked Watch once
   * regardless of its schedule. The passive tick never extends the operator's
   * time-boxed consent.
   *
   * Every change requires the Watch's recorded scope to equal its live
   * connection (same connection, revision, principal, repository and PR), so
   * nothing gains scope: a revoked, reassigned or otherwise changed connection,
   * or a repository no longer in scope, stays the operator's (Connections). A
   * stopped Watch stays stopped. No GitHub read happens here; a resumed
   * Watch's next observation reads through the shared quota owner.
   */
  function renewWatch(
    pin: { operatorId: string; conversationId: string; subscriptionId: string },
    now: number,
    result: PrMonitorRenewal,
    activity: boolean,
  ) {
    const store = options.eventStore.prMonitor;
    const view = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
    if (!view) return;
    const s = view.subscription;
    const authority = store.authority(s.id, 'pr-watch');
    if (
      ['removed', 'merged', 'closed'].includes(s.lifecycle) ||
      !authority ||
      authority.revokedAt !== null ||
      s.watch?.id !== authority.id ||
      s.watch.revision !== authority.revision ||
      store.pendingWatchRevocation(s.id)
    )
      return; // Not a live Watch: Stop and Watch this PR are the operator's.
    // A legacy time-boxed Watch is the operator's bounded consent: only the
    // chat's own PR activity turns it into a standing Watch.
    if (authority.issuer.realm !== 'standing' && !activity) return;
    const lapsed =
      !options.auth.isLoginCurrent({
        id: authority.issuer.authSessionId,
        expiresAt: authority.issuer.authExpiresAt,
      }) ||
      (authority.expiresAt !== null && authority.expiresAt <= now);
    // Parked by a lost connection and due for its recovery check (including a
    // row parked before recovery checks were scheduled: see parkedConnectionDue).
    const parked =
      s.lifecycle === 'unavailable' &&
      view.diagnostic?.code === 'connection_unavailable' &&
      (activity || store.parkedConnectionDue(view, now));
    if (!lapsed && !parked) {
      reportedWaits.delete(s.id);
      return;
    }
    const wait = (reason: PrMonitorRenewWaiting, cause?: string) => {
      result.waiting.push({ subscriptionId: s.id, reason });
      if (reportedWaits.get(s.id) === reason) return;
      reportedWaits.set(s.id, reason);
      log.warn('PR Watch cannot renew yet', {
        stage: 'renew',
        code: 'pr_watch_renew_waiting',
        reason,
        ...(cause ? { cause } : {}),
        loginLapsed: lapsed,
        connectionParked: parked,
        subscriptionId: s.id,
        conversationId: s.conversationId,
        connectionId: s.github.connectionId,
      });
    };
    // A PR that moved to another owner chat keeps the old chat's lapsed Watch
    // registered. Renewing it would wake both chats, so the passive tick leaves
    // its login lapsed while another chat holds a live Watch on the same PR.
    // The old chat's own publish or push (activity) still renews it. Being
    // covered skips only the login renewal: a parked connection is still
    // checked, deferred or resumed below, so its schedule is never left
    // showing a past check that nothing will run (wakes stay blocked while
    // its login is lapsed).
    const coveredBy = lapsed && !activity ? liveWatchInOtherChat(s, now) : undefined;
    const reportCovered = (peer: NonNullable<typeof coveredBy>) => {
      result.waiting.push({ subscriptionId: s.id, reason: 'covered_by_other_chat' });
      if (reportedWaits.get(s.id) === 'covered_by_other_chat') return;
      reportedWaits.set(s.id, 'covered_by_other_chat');
      log.info('PR Watch not renewed: another chat holds a live Watch on this PR', {
        stage: 'renew',
        code: 'pr_watch_renew_skipped_covered',
        connectionParked: parked,
        subscriptionId: s.id,
        conversationId: s.conversationId,
        coveredBySubscriptionId: peer.id,
        coveredByConversationId: peer.conversationId,
      });
    };
    if (coveredBy && !parked) return reportCovered(coveredBy);
    /** Still unusable: a parked Watch's next check moves forward (or, for a
     * changed connection, is no longer scheduled), so it is never shown as
     * due when nothing will run. */
    const unusable = (
      reason: 'connection_busy' | 'connection_unavailable',
      revisionChanged: boolean,
      cause?: string,
    ) => {
      if (parked)
        store.deferParkedConnection({
          operatorId: s.operatorId,
          conversationId: s.conversationId,
          subscriptionId: s.id,
          now,
          revisionChanged,
        });
      wait(reason, cause);
    };
    let live: ReturnType<typeof scope>;
    try {
      live = scope(s);
    } catch (error) {
      // Only the connection port's own refusals mean "not usable yet". Anything
      // else (a store or I/O failure) is a renewal failure: it propagates to
      // renewWatches' handler with its cause, and no schedule or authority moves.
      const refusal = expectedConnectionRefusal(error);
      if (!refusal) throw error;
      return unusable(
        refusal.reason,
        refusal.cause === PR_MONITOR_CONNECTION_REVISION_CHANGED,
        refusal.cause,
      );
    }
    // The Watch was granted for a different connection revision than its
    // subscription now pins: that change is the operator's.
    if (!isDeepStrictEqual(live, authority.scope))
      return unusable('connection_unavailable', true, PR_MONITOR_CONNECTION_REVISION_CHANGED);
    let resumed = false;
    if (lapsed && !coveredBy) {
      // Only a current, authenticated operator login: the verified `user`
      // subject of this signing realm (isInteractive is the auth owner's own
      // registry of such logins). Never another subject or a bare session ID.
      const owner = [options.ownerLogin?.(s.conversationId), options.operatorLogin?.()].find(
        (login): login is AuthSession =>
          !!login &&
          options.auth.hasPersistentRevocationAuthority() &&
          options.auth.isLoginCurrent(login) &&
          options.auth.isInteractive(login.id),
      );
      if (!owner) return wait('owner_login_unavailable');
      const reason: PrMonitorRenewalReason =
        authority.issuer.realm !== 'standing'
          ? 'legacy_time_box_expired'
          : authority.issuer.authExpiresAt <= now
            ? 'login_expired'
            : 'login_revoked';
      const rebound = store.rebindWatchOwner({
        operatorId: s.operatorId,
        conversationId: s.conversationId,
        subscriptionId: s.id,
        expectedAuthorityRevision: authority.revision,
        owner,
        now,
        reason,
        trigger: activity ? 'agent_activity' : 'tick',
        ...(activity ? { legacyGrantedBy: 'agent-publish' as const } : {}),
      });
      if (!rebound) return;
      result.rebound.push(s.id);
      resumed = rebound.resumed;
      // Login references (hashed, never the session IDs themselves).
      log.info('PR Watch renewed under a current operator login', {
        stage: 'renew',
        code: 'pr_watch_renewed',
        reason,
        trigger: activity ? 'agent_activity' : 'tick',
        fromLoginRef: authLoginRef(rebound.previous.issuer.authSessionId),
        toLoginRef: authLoginRef(owner.id),
        ownChatLogin: owner.id === options.ownerLogin?.(s.conversationId)?.id,
        authorityId: rebound.next.id,
        fromRevision: rebound.previous.revision,
        toRevision: rebound.next.revision,
        resumed,
        subscriptionId: s.id,
        conversationId: s.conversationId,
      });
    }
    if (parked) {
      const current = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
      if (
        current &&
        store.resumeParkedConnection({
          operatorId: s.operatorId,
          conversationId: s.conversationId,
          subscriptionId: s.id,
          expectedRevision: current.subscription.revision,
          now,
          activity,
        })
      ) {
        resumed = true;
        // Reported once per outage; repeated retries of a failing read are
        // already reported by the observer's own failure log.
        const resumedLog = {
          stage: 'renew',
          code: 'pr_watch_connection_resumed',
          failureCount: view.failureCount,
          activity,
          subscriptionId: s.id,
          conversationId: s.conversationId,
          connectionId: s.github.connectionId,
        };
        if (view.failureCount <= 1 || activity)
          log.info('PR Watch resumed: its connection is usable again', resumedLog);
        else log.debug('PR Watch resumed again after a failed observation', resumedLog);
      }
    }
    if (resumed) result.resumed.push(s.id);
    if (coveredBy) return reportCovered(coveredBy);
    reportedWaits.delete(s.id);
  }
  function renewWatches(subscriptionId?: string, activity = false): PrMonitorRenewal {
    const result: PrMonitorRenewal = { rebound: [], resumed: [], waiting: [] };
    if (closed) return result;
    const now = Date.now();
    for (const pin of options.eventStore.prMonitor.connectionPins()) {
      if (subscriptionId && pin.subscriptionId !== subscriptionId) continue;
      try {
        renewWatch(pin, now, result, activity);
      } catch (error) {
        // One Watch's failure never stops the others; it retries next tick.
        result.waiting.push({ subscriptionId: pin.subscriptionId, reason: 'renew_failed' });
        if (reportedWaits.get(pin.subscriptionId) === 'renew_failed') continue;
        reportedWaits.set(pin.subscriptionId, 'renew_failed');
        log.error('PR Watch renewal failed', {
          stage: 'renew',
          code: 'pr_watch_renew_failed',
          ...renewFailureDiagnostic(error),
          subscriptionId: pin.subscriptionId,
          conversationId: pin.conversationId,
        });
      }
    }
    return result;
  }
  return {
    reconcileConnectionScope,
    retireLapsedFormerOwners,
    transferOwner,
    retryOwnerTransfers,
    renewWatches: () => renewWatches(),
    consent: runtime.consent,
    context,
    register,
    autoRegister,
    discoverBranch,
    /** The current interactive operator authority check used by every route. */
    assertOperator: authorize,
    /** Read coverage of a repository for a chat's AI account (no GitHub read).
     * Undefined when the chat has no retained account binding. */
    repositoryCoverage: (conversationId: string, repository: string) => {
      const accountId = options.conversationAccountId?.(conversationId);
      return accountId ? repositoryCoverage(repository, accountId) : undefined;
    },
    /** The cap that leaves no room for another Watch in this chat, if any. */
    watchLimit: (conversationId: string) =>
      options.eventStore.prMonitor.watchLimit('ordinary:user', conversationId),
    /** Bring a watching subscription's next observation forward (a push to its
     * branch was seen locally). No read, grant or revival happens here. */
    refreshSoon: (conversationId: string, subscriptionId: string) =>
      options.eventStore.prMonitor.refreshSoon(
        'ordinary:user',
        conversationId,
        subscriptionId,
        Date.now(),
      ),
    /** Subscriptions in a chat for one repository: id, lifecycle and last observed head. */
    watchedRepository: (conversationId: string, repository: string) =>
      options.eventStore.prMonitor
        .list('ordinary:user', conversationId)
        .filter(
          (v) =>
            `${v.subscription.github.owner}/${v.subscription.github.name}`.toLowerCase() ===
            repository.toLowerCase(),
        )
        .map((v) => ({
          subscriptionId: v.subscription.id,
          lifecycle: v.subscription.lifecycle,
          headSha: v.snapshot?.headSha ?? v.subscription.head?.sha ?? null,
        })),
    list: (auth: AuthSession, id: string) => {
      authorize(auth);
      return options.eventStore.prMonitor
        .list('ordinary:user', id)
        .map((v) =>
          withDelivery(
            options.eventStore.prMonitor.projection('ordinary:user', id, v.subscription.id),
          ),
        );
    },
    /** Read-only cross-chat view. Grants nothing; controls stay per conversation. */
    overview: (auth: AuthSession, visible: (conversationId: string) => boolean, limit = 200) => {
      authorize(auth);
      const rows = options.eventStore.prMonitor.listOperator('ordinary:user', limit);
      return {
        truncated: rows[0]?.truncated ?? false,
        items: rows
          .filter((r) => visible(r.conversationId))
          .map((r) => ({
            conversationId: r.conversationId,
            // Same view as list(): include wake receipts so All pull requests
            // and the per-chat section agree on delivery and needs-you state.
            projection: withDelivery(
              options.eventStore.prMonitor.projection('ordinary:user', r.conversationId, r.id),
            ),
          })),
      };
    },
    /** The same cross-chat view for the agent PrStatus tool: retained evidence
     * only, no GitHub read and no control. The calling chat's runtime and tool
     * policy are checked by the tool owner. */
    cachedOverview: (visible: (conversationId: string) => boolean, limit = 200) =>
      options.eventStore.prMonitor
        .listOperator('ordinary:user', limit)
        .filter((r) => visible(r.conversationId))
        .map((r) => ({
          conversationId: r.conversationId,
          projection: withDelivery(
            options.eventStore.prMonitor.projection('ordinary:user', r.conversationId, r.id),
          ),
        })),
    reconcileDue: runtime.reconcileDue,
    stopConversation: runtime.stopConversation,
    close: async () => {
      closed = true;
      for (const controller of registrations) controller.abort();
      await Promise.allSettled([
        ...[...pending.values()].map((entry) => entry.promise),
        runtime.close(),
      ]);
    },
  };
}
export type PrMonitorController = ReturnType<typeof createPrMonitorController>;
