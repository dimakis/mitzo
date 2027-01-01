import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { PrMonitorLeases, type PrMonitorClaim } from './pr-monitor-lease.js';
import {
  PrMonitorSubscriptionSchema,
  PrMonitorSnapshotSchema,
  PrMonitorFindingSchema,
  PrMonitorAuthoritySchema,
  PR_MONITOR_TERMINAL_KINDS,
  isSharedPrMonitorDiagnostic,
  type PrMonitorAuthority,
  type PrMonitorRefreshState,
  type PrMonitorSharedObservation,
  type PrMonitorSubscription,
  type PrMonitorObservation,
  type PrMonitorSnapshot,
  type PrMonitorFinding,
  type PrMonitorReadFinding,
  type PrMonitorDiagnostic,
  type PrMonitorEvent,
  type PrMonitorProjection,
  type PrMonitorRenewalAudit,
  type PrMonitorRenewalReason,
} from './pr-monitor.js';
import { PR_MONITOR_CONNECTION_REVISION_CHANGED } from './pr-monitor-view.js';
import {
  PR_MONITOR_CONVERSATION_CAP,
  PR_MONITOR_OPERATOR_CAP,
  type PrWatchLimit,
} from './pr-watch-coverage.js';

export const prMonitorDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const row = (value: unknown) => value as { data: string } | undefined;
/** Rows without a Watch slot listed after every row that holds one. */
export const PR_MONITOR_LIST_HISTORY = 20;
const TERMINAL_LIFECYCLES_SQL = "'removed','merged'";
/** Whether a row takes one of the capped Watch slots: it is read (watching),
 * can return to being read without a new start (unavailable), or was registered
 * and its first start is still due (paused, never granted). Every other row is
 * history that nothing reads: superseded, stopped, paused with its chat,
 * closed, merged or removed. Starting such a row again takes a slot
 * (mutateAuthority), so leaving it out cannot push running Watches past a cap. */
const holdsSlot = (s: PrMonitorSubscription) =>
  s.lifecycle === 'watching' ||
  s.lifecycle === 'unavailable' ||
  (s.lifecycle === 'paused' && s.watch === null);
/** holdsSlot over a row's `data` column. */
const holdsSlotSql = (data = 'data') =>
  `(json_extract(${data},'$.subscription.lifecycle') IN ('watching','unavailable')
    OR (json_extract(${data},'$.subscription.lifecycle')='paused'
      AND json_extract(${data},'$.subscription.watch') IS NULL))`;
/** Bounds on the observer-chosen interval between observations of an open PR. */
export const PR_MONITOR_MIN_REFRESH_MS = 30_000;
export const PR_MONITOR_MAX_REFRESH_MS = 900_000;
/** An open PR whose evidence has not changed for a while is read less often:
 * every twentieth of the time since its last change, up to this interval. A change
 * is then seen at most 5% later than the PR has already been quiet. */
export const PR_MONITOR_QUIET_REFRESH_MS = 600_000;
/** When reads are scarce, a PR whose owner chat has no live session yields this
 * long to PRs that have one. It still ages, so it is never starved. */
export const PR_MONITOR_IDLE_OWNER_YIELD_MS = 300_000;
/** Evidence this far past its scheduled refresh no longer proves the head. */
export const PR_MONITOR_OVERDUE_MS = 60_000;
/** Consecutive failed observations after which a Watch parked on its
 * connection is no longer resumed automatically (each resume costs a GitHub
 * read). The operator's Renew or the chat's agent pushing the PR again still
 * resumes it. 1+2+4+8+16+30+30 minutes: about two hours of retries. */
export const PR_MONITOR_AUTO_RESUME_LIMIT = 8;
/** Delay before the next check after `failureCount` consecutive failures:
 * 1, 2, 4, 8, 16, then 30 minutes. */
export const prMonitorFailureBackoff = (failureCount: number) =>
  Math.min(1_800_000, 60_000 * 2 ** Math.min(5, Math.max(0, failureCount - 1)));
/** A merged/closed PR's final wake is normally decided within minutes, which
 * retires its outbox. Older finished outboxes are never offered for delivery,
 * so a wake that could not be decided cannot slow collection indefinitely. */
export const PR_MONITOR_FINISHED_OUTBOX_MS = 86_400_000;
function boundedEvents(events: PrMonitorEvent[]): PrMonitorEvent[] {
  const selected: PrMonitorEvent[] = [];
  let references = 0;
  for (const event of events) {
    if (
      selected.length >= 20 ||
      references + event.references.length > 20 ||
      Buffer.byteLength(JSON.stringify([...selected, event])) > 16384
    )
      continue;
    selected.push(event);
    references += event.references.length;
  }
  return selected;
}
/** Refresh state of a failed read of the PR itself. */
const sharedFailureState = (code: PrMonitorDiagnostic['code']): PrMonitorRefreshState =>
  code === 'rate_limited' ? 'backoff' : code === 'quota_delayed' ? 'quota_delayed' : 'partial';
/** A Watch-owned blocker (authority, chat, connection, retained evidence or a
 * Stop) is shown instead of the shared PR freshness. */
const ownBlocked = (view: PrMonitorObservation) =>
  view.refreshState === 'blocked' ||
  (view.diagnostic !== null && !isSharedPrMonitorDiagnostic(view.diagnostic));
/** One Watch's share of a fanned-out publication, or why it was not applied. */
/** A seat reassignment waiting to move its PR's owner Watch (queueOwnerTransfer). */
export interface PrMonitorOwnerTransfer {
  operatorId: string;
  /** owner/name, lower case */
  repository: string;
  pr: number;
  to: string;
  seatId: string;
  requestedAt: number;
  attempts: number;
  nextAt: number;
  /** Why the last attempt could not move it. */
  code: string;
}
export type PrMonitorFanout = {
  /** Every other watching Watch of the PR that took the observation. */
  siblings: PrMonitorObservation[];
  /** Watches that kept their previous state, with a stable code. */
  failures: Array<{ subscriptionId: string; conversationId: string; code: string }>;
};
/** Borrows EventStore's existing SQLite owner/transaction lifetime. No second DB,
 * provider client, timer or execution ledger. Callers own authorization fences. */
export class PrMonitorStore {
  readonly leases: PrMonitorLeases;
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS pr_monitor_subscriptions (id TEXT PRIMARY KEY, operator_id TEXT NOT NULL, conversation_id TEXT NOT NULL, repository_id TEXT NOT NULL, pr_node_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(operator_id,conversation_id,repository_id,pr_node_id));
      CREATE TABLE IF NOT EXISTS pr_monitor_requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_monitor_authorities (id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(subscription_id,kind));
      CREATE TABLE IF NOT EXISTS pr_monitor_revocations (subscription_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_monitor_authority_audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT NOT NULL, authority_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS pr_monitor_authority_audit_subscription ON pr_monitor_authority_audit(subscription_id, seq);
      CREATE INDEX IF NOT EXISTS pr_monitor_conversation ON pr_monitor_subscriptions(operator_id,conversation_id);
      CREATE INDEX IF NOT EXISTS pr_monitor_pull_request ON pr_monitor_subscriptions(operator_id,repository_id,pr_node_id);
      CREATE TABLE IF NOT EXISTS pr_monitor_observations (operator_id TEXT NOT NULL, repository_id TEXT NOT NULL, pr_node_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(operator_id,repository_id,pr_node_id));
      CREATE TABLE IF NOT EXISTS pr_monitor_owner_transfers (operator_id TEXT NOT NULL, repository TEXT NOT NULL, pr INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(operator_id,repository,pr));`);
    this.leases = new PrMonitorLeases(db);
    this.migrateSharedObservations();
  }
  /**
   * One-time move from per-Watch observations to one shared observation per
   * PR. A PR without a shared row takes the freshest complete observation any
   * of its Watches holds (latest lastSuccessfulRefreshAt), so a Watch that
   * fell behind (for example waiting for quota) now shows the newer evidence.
   * Its read diagnostic moves with it; Watch-owned blockers stay on each
   * Watch. Watch rows are not rewritten: views read the shared row (compose),
   * and each Watch row keeps a rollback copy of its last snapshot, which
   * publishes keep current, so the previous release still reads them.
   * Idempotent: a PR that already has a shared row is left alone. Returns the
   * PRs migrated.
   */
  migrateSharedObservations(): number {
    return this.db.transaction(() => {
      const groups = this.db
        .prepare(
          `SELECT DISTINCT s.operator_id, s.repository_id, s.pr_node_id FROM pr_monitor_subscriptions s
           WHERE NOT EXISTS (SELECT 1 FROM pr_monitor_observations o WHERE o.operator_id=s.operator_id
             AND o.repository_id=s.repository_id AND o.pr_node_id=s.pr_node_id)`,
        )
        .all() as { operator_id: string; repository_id: string; pr_node_id: string }[];
      for (const g of groups) {
        const views = (
          this.db
            .prepare(
              'SELECT data FROM pr_monitor_subscriptions WHERE operator_id=? AND repository_id=? AND pr_node_id=? ORDER BY id',
            )
            .all(g.operator_id, g.repository_id, g.pr_node_id) as { data: string }[]
        ).map((r) => JSON.parse(r.data) as PrMonitorObservation);
        const freshest = views
          .filter((v) => v.snapshot && v.subscription.lastSuccessfulRefreshAt !== null)
          .sort(
            (a, b) =>
              b.subscription.lastSuccessfulRefreshAt! - a.subscription.lastSuccessfulRefreshAt! ||
              b.snapshot!.observedAt - a.snapshot!.observedAt,
          )[0];
        const readDiagnostic =
          freshest?.diagnostic && isSharedPrMonitorDiagnostic(freshest.diagnostic)
            ? freshest.diagnostic
            : null;
        const due = views
          .filter((v) => v.subscription.lifecycle === 'watching')
          .map((v) => v.subscription.nextRefreshAt)
          .filter((t): t is number => t !== null);
        const attempts = views
          .map((v) => v.subscription.lastAttemptAt)
          .filter((t): t is number => t !== null);
        this.saveShared({
          version: 1,
          operatorId: g.operator_id,
          repositoryId: g.repository_id,
          prNodeId: g.pr_node_id,
          snapshot: freshest?.snapshot ?? null,
          refreshState: readDiagnostic ? freshest!.refreshState : freshest ? 'current' : 'stale',
          diagnostic: readDiagnostic,
          failureCount: readDiagnostic ? freshest!.failureCount : 0,
          lastAttemptAt: attempts.length ? Math.max(...attempts) : null,
          lastSuccessfulRefreshAt: freshest?.subscription.lastSuccessfulRefreshAt ?? null,
          nextRefreshAt: due.length ? Math.min(...due) : null,
          observations: Math.max(0, ...views.map((v) => v.counters.observations)),
          readerSubscriptionId: freshest?.subscription.id ?? null,
        });
      }
      return groups.length;
    })();
  }
  private sharedRow(
    operatorId: string,
    repositoryId: string,
    prNodeId: string,
  ): PrMonitorSharedObservation | undefined {
    const saved = row(
      this.db
        .prepare(
          'SELECT data FROM pr_monitor_observations WHERE operator_id=? AND repository_id=? AND pr_node_id=?',
        )
        .get(operatorId, repositoryId, prNodeId),
    );
    return saved ? (JSON.parse(saved.data) as PrMonitorSharedObservation) : undefined;
  }
  /** The shared observation of a Watch's PR, created empty when absent. */
  private shared(s: PrMonitorSubscription): PrMonitorSharedObservation {
    return (
      this.sharedRow(s.operatorId, s.github.repositoryId, s.github.prNodeId) ?? {
        version: 1,
        operatorId: s.operatorId,
        repositoryId: s.github.repositoryId,
        prNodeId: s.github.prNodeId,
        snapshot: null,
        refreshState: 'stale',
        diagnostic: null,
        failureCount: 0,
        lastAttemptAt: null,
        lastSuccessfulRefreshAt: null,
        nextRefreshAt: null,
        observations: 0,
        readerSubscriptionId: null,
      }
    );
  }
  /** Read-only: the shared observation of one PR, if any Watch has one. */
  sharedObservation(
    operatorId: string,
    repositoryId: string,
    prNodeId: string,
  ): PrMonitorSharedObservation | undefined {
    return this.sharedRow(operatorId, repositoryId, prNodeId);
  }
  private saveShared(shared: PrMonitorSharedObservation) {
    this.db
      .prepare(
        'INSERT INTO pr_monitor_observations VALUES (?,?,?,?) ON CONFLICT(operator_id,repository_id,pr_node_id) DO UPDATE SET data=excluded.data',
      )
      .run(shared.operatorId, shared.repositoryId, shared.prNodeId, JSON.stringify(shared));
  }
  /** Every Watch row of the same PR (same operator), raw, the given one included. */
  private prSiblings(s: PrMonitorSubscription): PrMonitorObservation[] {
    return (
      this.db
        .prepare(
          'SELECT data FROM pr_monitor_subscriptions WHERE operator_id=? AND repository_id=? AND pr_node_id=? ORDER BY id',
        )
        .all(s.operatorId, s.github.repositoryId, s.github.prNodeId) as { data: string }[]
    ).map((r) => {
      const view = JSON.parse(r.data) as PrMonitorObservation;
      view.compactedEvents ??= 0;
      return view;
    });
  }
  /** The stored Watch row without the shared observation (store-internal). */
  private raw(operatorId: string, conversationId: string, id: string): PrMonitorObservation {
    const saved = row(
      this.db
        .prepare(
          'SELECT data FROM pr_monitor_subscriptions WHERE id=? AND operator_id=? AND conversation_id=?',
        )
        .get(id, operatorId, conversationId),
    );
    if (!saved) throw Error('subscription_unavailable');
    const view = JSON.parse(saved.data) as PrMonitorObservation;
    view.compactedEvents ??= 0;
    PrMonitorSubscriptionSchema.parse(view.subscription);
    return view;
  }
  private rawFind(
    operatorId: string,
    conversationId: string,
    id: string,
  ): PrMonitorObservation | undefined {
    try {
      return this.raw(operatorId, conversationId, id);
    } catch (error) {
      if (error instanceof Error && error.message === 'subscription_unavailable') return undefined;
      throw error;
    }
  }
  /**
   * A Watch as every consumer sees it: its own subscription, wake and
   * authority state, with the PR's shared snapshot and last successful
   * refresh. Freshness and read diagnostics are the shared ones unless the
   * Watch itself is blocked (stopped, authority, chat or connection).
   */
  private compose(view: PrMonitorObservation): PrMonitorObservation {
    const s = view.subscription;
    const shared = this.sharedRow(s.operatorId, s.github.repositoryId, s.github.prNodeId);
    if (!shared) return view;
    const composed: PrMonitorObservation = {
      ...view,
      snapshot: shared.snapshot,
      subscription: { ...s, lastSuccessfulRefreshAt: shared.lastSuccessfulRefreshAt },
    };
    if (!ownBlocked(view)) {
      composed.refreshState = shared.refreshState;
      composed.diagnostic = shared.diagnostic;
      composed.failureCount = shared.failureCount;
    }
    return composed;
  }
  create(requestId: string, input: PrMonitorSubscription): PrMonitorObservation {
    const subscription = PrMonitorSubscriptionSchema.parse(input);
    if (!requestId || requestId.length > 200) throw Error('invalid_request');
    const fingerprint = prMonitorDigest(subscription);
    return this.db.transaction(() => {
      const prior = this.db
        .prepare('SELECT fingerprint,result FROM pr_monitor_requests WHERE id=?')
        .get(requestId) as { fingerprint: string; result: string } | undefined;
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Error('request_conflict');
        return JSON.parse(prior.result) as PrMonitorObservation;
      }
      if (
        subscription.revision !== 1 ||
        subscription.snapshotRevision !== 0 ||
        subscription.eligibilityRevision !== 0 ||
        subscription.head ||
        subscription.watch ||
        subscription.autoFix ||
        subscription.merge ||
        subscription.lifecycle !== 'paused'
      )
        throw Error('invalid_initial_subscription');
      if (
        this.db
          .prepare(
            'SELECT 1 FROM pr_monitor_subscriptions WHERE id=? OR (operator_id=? AND conversation_id=? AND repository_id=? AND pr_node_id=?)',
          )
          .get(
            subscription.id,
            subscription.operatorId,
            subscription.conversationId,
            subscription.github.repositoryId,
            subscription.github.prNodeId,
          )
      )
        throw Error('subscription_exists');
      if (this.watchLimit(subscription.operatorId, subscription.conversationId))
        throw Error('subscription_limit');
      const result: PrMonitorObservation = {
        compactedEvents: 0,
        baselinePending: true,
        failureCount: 0,
        subscription: { ...subscription, eligibilityDigest: prMonitorDigest([]) },
        snapshot: null,
        events: [],
        outbox: null,
        refreshState: 'stale',
        diagnostic: null,
        counters: { observations: 0, distinctEvents: 0, modelTurns: 0 },
      };
      this.db
        .prepare('INSERT INTO pr_monitor_subscriptions VALUES (?,?,?,?,?,?)')
        .run(
          subscription.id,
          subscription.operatorId,
          subscription.conversationId,
          subscription.github.repositoryId,
          subscription.github.prNodeId,
          JSON.stringify(result),
        );
      // A PR another chat already watches keeps its shared observation.
      if (
        !this.sharedRow(
          subscription.operatorId,
          subscription.github.repositoryId,
          subscription.github.prNodeId,
        )
      )
        this.saveShared(this.shared(subscription));
      this.db
        .prepare('INSERT INTO pr_monitor_requests VALUES (?,?,?)')
        .run(requestId, fingerprint, JSON.stringify(result));
      return result;
    })();
  }
  /** Rows of an operator, and of one of its chats, that hold a Watch slot. */
  private slots(operatorId: string, conversationId: string) {
    return this.db
      .prepare(
        `SELECT count(*) total, coalesce(sum(conversation_id=?),0) conversation
         FROM pr_monitor_subscriptions WHERE operator_id=? AND ${holdsSlotSql()}`,
      )
      .get(conversationId, operatorId) as { total: number; conversation: number };
  }
  /** The cap that leaves no room for another Watch in this chat, if any. */
  watchLimit(operatorId: string, conversationId: string): PrWatchLimit | null {
    const used = this.slots(operatorId, conversationId);
    if (used.total >= PR_MONITOR_OPERATOR_CAP) return 'operator';
    return used.conversation >= PR_MONITOR_CONVERSATION_CAP ? 'chat' : null;
  }
  /** This chat's row for a PR, whatever its state. `list` is bounded and can
   * omit one that holds no slot. */
  findPullRequest(
    operatorId: string,
    conversationId: string,
    github: { owner: string; name: string; pr: number },
  ): PrMonitorObservation | undefined {
    const found = this.db
      .prepare(
        `SELECT id FROM pr_monitor_subscriptions WHERE operator_id=? AND conversation_id=?
         AND lower(json_extract(data,'$.subscription.github.owner'))=?
         AND lower(json_extract(data,'$.subscription.github.name'))=?
         AND json_extract(data,'$.subscription.github.pr')=?
         ORDER BY json_extract(data,'$.subscription.lifecycle') IN (${TERMINAL_LIFECYCLES_SQL}), id
         LIMIT 1`,
      )
      .get(
        operatorId,
        conversationId,
        github.owner.toLowerCase(),
        github.name.toLowerCase(),
        github.pr,
      ) as { id: string } | undefined;
    return found && this.read(operatorId, conversationId, found.id);
  }
  /** A Watch with its PR's shared observation (see compose). */
  read(operatorId: string, conversationId: string, id: string): PrMonitorObservation {
    return this.compose(this.raw(operatorId, conversationId, id));
  }
  /** Every row that holds a Watch slot (at most the per-conversation cap), then
   * at least PR_MONITOR_LIST_HISTORY others: those that can be started again
   * first, the most recently read first, then terminal ones. A running Watch
   * can therefore never be paged out of the projection its controls depend on. */
  list(operatorId: string, conversationId: string): PrMonitorObservation[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM pr_monitor_subscriptions WHERE operator_id=? AND conversation_id=?
           ORDER BY ${holdsSlotSql()} DESC,
             json_extract(data,'$.subscription.lifecycle') IN (${TERMINAL_LIFECYCLES_SQL}),
             CASE WHEN ${holdsSlotSql()} THEN 0
               ELSE -coalesce(json_extract(data,'$.subscription.lastAttemptAt'),0) END,
             id
           LIMIT ?`,
        )
        .all(operatorId, conversationId, PR_MONITOR_CONVERSATION_CAP + PR_MONITOR_LIST_HISTORY) as {
        id: string;
      }[]
    ).map((r) => this.read(operatorId, conversationId, r.id));
  }
  /** Operator-wide read model for All pull requests: rows that hold a Watch slot
   * first, then the most recently read others, bounded by `limit`. Reports
   * whether rows were omitted. */
  listOperator(
    operatorId: string,
    limit: number,
  ): { conversationId: string; id: string; truncated: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.conversation_id AS conversationId FROM pr_monitor_subscriptions s
         LEFT JOIN pr_monitor_observations o ON o.operator_id=s.operator_id
           AND o.repository_id=s.repository_id AND o.pr_node_id=s.pr_node_id
         WHERE s.operator_id=?
         ORDER BY ${holdsSlotSql('s.data')} DESC,
           json_extract(o.data,'$.lastSuccessfulRefreshAt') DESC, s.id
         LIMIT ?`,
      )
      .all(operatorId, limit + 1) as { id: string; conversationId: string }[];
    const truncated = rows.length > limit;
    return rows.slice(0, limit).map((r) => ({ ...r, truncated }));
  }
  /** Exact lookup that reports absence instead of throwing. */
  find(operatorId: string, conversationId: string, id: string): PrMonitorObservation | undefined {
    const exists = this.db
      .prepare(
        'SELECT 1 FROM pr_monitor_subscriptions WHERE id=? AND operator_id=? AND conversation_id=?',
      )
      .get(id, operatorId, conversationId);
    return exists ? this.read(operatorId, conversationId, id) : undefined;
  }
  /** Other chats' watching subscriptions of the same operator on the same PR
   * (repository and PR node), with their current Watch authority. */
  samePrWatches(
    subscription: PrMonitorSubscription,
  ): Array<{ conversationId: string; id: string; authority: PrMonitorAuthority | null }> {
    return (
      this.db
        .prepare(
          `SELECT conversation_id, id FROM pr_monitor_subscriptions
           WHERE operator_id=? AND repository_id=? AND pr_node_id=? AND id<>?
             AND json_extract(data,'$.subscription.lifecycle')='watching'
           ORDER BY id`,
        )
        .all(
          subscription.operatorId,
          subscription.github.repositoryId,
          subscription.github.prNodeId,
          subscription.id,
        ) as Array<{ conversation_id: string; id: string }>
    ).map((r) => ({
      conversationId: r.conversation_id,
      id: r.id,
      authority: this.authority(r.id, 'pr-watch'),
    }));
  }
  projection(operatorId: string, conversationId: string, id: string): PrMonitorProjection {
    const view = this.read(operatorId, conversationId, id);
    const watch = view.subscription.watch ? this.authority(id, 'pr-watch') : null;
    const byId = new Map(view.events.map((event) => [event.id, event]));
    const events = boundedEvents(
      view.outbox ? view.outbox.eventIds.map((id) => byId.get(id)!) : [...view.events].reverse(),
    );
    return {
      ...view,
      version: 1,
      events,
      hiddenEvents: view.events.length - events.length,
      revocationPending: this.pendingWatchRevocation(id),
      // Stop and a stopped chat both leave the row paused; consumers need the
      // Watch authority's own revocation to tell them apart.
      watchRevokedAt: view.subscription.watch ? (watch?.revokedAt ?? null) : null,
      // A standing Watch has no expiry of its own; wakes are admitted under
      // its issuer login, so that login's expiry is when the Watch lapses.
      watchOwnerExpiresAt: view.subscription.watch ? (watch?.issuer.authExpiresAt ?? null) : null,
    };
  }
  pendingWatchRevocation(id: string): PrMonitorProjection['revocationPending'] {
    const saved = row(
      this.db.prepare('SELECT data FROM pr_monitor_revocations WHERE subscription_id=?').get(id),
    );
    return saved
      ? (JSON.parse(saved.data) as NonNullable<PrMonitorProjection['revocationPending']>)
      : null;
  }
  /** Persist the fail-closed checkpoint separately before updating authority. A
   * failed second write leaves this pause/intent available after process restart. */
  beginWatchRevocation(input: {
    requestId: string;
    fingerprint: string;
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedRevision: number;
    expectedAuthorityRevision: number;
    assertCurrent(): void;
  }) {
    this.db.transaction(() => {
      input.assertCurrent();
      const receipt = this.db
        .prepare('SELECT fingerprint FROM pr_monitor_requests WHERE id=?')
        .get(input.requestId) as { fingerprint: string } | undefined;
      if (receipt) {
        if (receipt.fingerprint !== input.fingerprint) throw Error('request_conflict');
        return;
      }
      const previous = this.db
        .prepare(
          'SELECT request_id,fingerprint FROM pr_monitor_revocations WHERE subscription_id=?',
        )
        .get(input.subscriptionId) as { request_id: string; fingerprint: string } | undefined;
      if (previous) {
        if (previous.request_id !== input.requestId || previous.fingerprint !== input.fingerprint)
          throw Error('revocation_pending');
        return;
      }
      const view = this.raw(input.operatorId, input.conversationId, input.subscriptionId);
      const authority = this.authority(input.subscriptionId, 'pr-watch');
      if (
        view.subscription.revision !== input.expectedRevision ||
        authority?.revision !== input.expectedAuthorityRevision
      )
        throw Error('revision_conflict');
      const pending = {
        requestId: input.requestId,
        expectedRevision: input.expectedRevision,
        expectedAuthorityRevision: input.expectedAuthorityRevision,
      };
      this.db
        .prepare('INSERT INTO pr_monitor_revocations VALUES (?,?,?,?)')
        .run(input.subscriptionId, input.requestId, input.fingerprint, JSON.stringify(pending));
      // Removed and merged subscriptions stay terminal through revocation.
      if (view.subscription.lifecycle !== 'removed' && view.subscription.lifecycle !== 'merged')
        view.subscription.lifecycle = 'paused';
      view.subscription.nextRefreshAt = null;
      view.subscription.eligibilityRevision++;
      view.subscription.eligibilityDigest = prMonitorDigest([]);
      view.outbox = null;
      view.refreshState = 'blocked';
      view.diagnostic = { code: 'authority_unavailable', stage: 'reconcile', nextRefreshAt: null };
      input.assertCurrent();
      this.save(view);
      this.leases.invalidate(input.subscriptionId);
    })();
  }
  /**
   * Due PRs, most urgent first; caller invokes from the existing scheduler.
   * PRs with a recorded wake held back by delayed evidence come first, then
   * first reads of a new Watch, then the longest overdue, where a PR without a
   * live owner chat yields PR_MONITOR_IDLE_OWNER_YIELD_MS to the others.
   * One reader per due PR: the PR's shared observation is due and
   * the reader is a watching Watch past its own backoff. Every other Watch of
   * that PR takes the result (publish fan-out), so a PR is read once.
   */
  due(
    now: number,
    liveOwners?: ReadonlySet<string>,
  ): Array<PrMonitorSubscription & { wakeWaiting: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT json_extract(s.data,'$.subscription') subscription,
           json_extract(s.data,'$.baselinePending') baseline,
           json_extract(o.data,'$.wakeWaitingAt') waking,
           max(json_extract(s.data,'$.subscription.nextRefreshAt'),
             COALESCE(json_extract(o.data,'$.nextRefreshAt'),0)) due_at
         FROM pr_monitor_subscriptions s
         LEFT JOIN pr_monitor_observations o ON o.operator_id=s.operator_id
           AND o.repository_id=s.repository_id AND o.pr_node_id=s.pr_node_id
         WHERE json_extract(s.data,'$.subscription.lifecycle')='watching'
           AND json_extract(s.data,'$.subscription.nextRefreshAt')<=?
           AND (o.data IS NULL OR json_extract(o.data,'$.nextRefreshAt') IS NULL
             OR json_extract(o.data,'$.nextRefreshAt')<=?)`,
      )
      .all(now, now) as {
      subscription: string;
      baseline: number | null;
      waking: number | null;
      due_at: number;
    }[];
    const candidates = rows
      .map((r) => {
        const s = PrMonitorSubscriptionSchema.parse(JSON.parse(r.subscription));
        return {
          s,
          wakeWaiting: r.waking !== null,
          urgency: r.waking !== null ? 0 : r.baseline ? 1 : 2,
          at:
            r.due_at +
            (!liveOwners || liveOwners.has(s.conversationId) ? 0 : PR_MONITOR_IDLE_OWNER_YIELD_MS),
        };
      })
      .sort(
        (a, b) =>
          a.urgency - b.urgency ||
          a.at - b.at ||
          (a.s.lastAttemptAt ?? 0) - (b.s.lastAttemptAt ?? 0) ||
          (a.s.id < b.s.id ? -1 : 1),
      );
    const prs = new Set<string>();
    return candidates.flatMap(({ s, wakeWaiting }) => {
      const pr = JSON.stringify([s.operatorId, s.github.repositoryId, s.github.prNodeId]);
      if (prs.has(pr)) return [];
      prs.add(pr);
      return [{ ...s, wakeWaiting }];
    });
  }
  /** Whether a Watch's evidence still proves its PR's head: complete, and not
   * past its scheduled refresh. A finished PR is never read again. */
  evidenceCurrent(view: PrMonitorObservation, now: number): boolean {
    if (view.refreshState !== 'current') return false;
    const next = view.subscription.nextRefreshAt;
    return next === null || now <= next + PR_MONITOR_OVERDUE_MS;
  }
  /** A recorded wake is ready except that its evidence waits for quota or is
   * overdue: read this PR next. Returns whether that was newly requested. Any
   * other failed read (incomplete evidence, GitHub's own rate limit) and a
   * Watch's own blocker (a busy chat) keep their schedule. Grants nothing and
   * changes no revision. */
  expediteWake(operatorId: string, conversationId: string, id: string, now: number): boolean {
    return this.db.transaction(() => {
      const view = this.rawFind(operatorId, conversationId, id);
      if (!view || view.subscription.lifecycle !== 'watching' || ownBlocked(view)) return false;
      const shared = this.shared(view.subscription);
      if (
        typeof shared.wakeWaitingAt === 'number' ||
        (shared.refreshState !== 'quota_delayed' && shared.refreshState !== 'current')
      )
        return false;
      shared.wakeWaitingAt = now;
      shared.nextRefreshAt = Math.min(shared.nextRefreshAt ?? now, now);
      this.saveShared(shared);
      if ((view.subscription.nextRefreshAt ?? Infinity) > now) {
        view.subscription.nextRefreshAt = now;
        this.save(view);
      }
      return true;
    })();
  }
  /** Bounded read of current outboxes whose settle delay has elapsed. Delivery
   * owns every authority/head fence; this grants nothing and never mutates. */
  wakeCandidates(
    now: number,
    after: { availableAt: number; id: string } | null = null,
    limit = 50,
  ): PrMonitorObservation[] {
    // Keyset page after the caller's cursor, so every outbox is visited in turn.
    const at = after?.availableAt ?? -1,
      id = after?.id ?? '';
    return (
      this.db
        .prepare(
          `SELECT operator_id,conversation_id,id FROM pr_monitor_subscriptions
           WHERE json_extract(data,'$.outbox') IS NOT NULL AND json_extract(data,'$.outbox.availableAt')<=?
             AND (json_extract(data,'$.outbox.availableAt')>? OR (json_extract(data,'$.outbox.availableAt')=? AND id>?))
             AND NOT (json_extract(data,'$.subscription.lifecycle') IN ('merged','closed')
               AND json_extract(data,'$.outbox.availableAt')<?)
           ORDER BY json_extract(data,'$.outbox.availableAt'),id LIMIT ?`,
        )
        .all(now, at, at, id, now - PR_MONITOR_FINISHED_OUTBOX_MS, limit) as {
        operator_id: string;
        conversation_id: string;
        id: string;
      }[]
    ).map((r) => this.read(r.operator_id, r.conversation_id, r.id));
  }
  stopConversation(conversationId: string, reason: 'deleted' | 'stopped') {
    this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT operator_id,id FROM pr_monitor_subscriptions WHERE conversation_id=?')
        .all(conversationId) as { operator_id: string; id: string }[];
      for (const r of rows) {
        const view = this.raw(r.operator_id, conversationId, r.id);
        // A reversible stop (removal preparation) must not revive finished rows:
        // merged/removed stay terminal and closed keeps its renew-to-reopen state,
        // so a kept removal cannot make them renewable or count against the caps.
        if (
          reason === 'stopped' &&
          ['removed', 'merged', 'closed'].includes(view.subscription.lifecycle)
        )
          continue;
        view.subscription.revision++;
        view.subscription.lifecycle = reason === 'deleted' ? 'removed' : 'paused';
        view.subscription.nextRefreshAt = null;
        view.subscription.eligibilityRevision++;
        view.subscription.eligibilityDigest = prMonitorDigest([]);
        view.baselinePending = true;
        view.outbox = null;
        view.refreshState = 'blocked';
        for (const event of view.events)
          if (event.disposition === 'actionable') event.disposition = 'superseded';
        this.save(view);
        this.leases.invalidate(r.id);
      }
    })();
  }
  /** Bring a watching subscription's next observation forward to `now` (for
   * example after a push to its head branch). Grants nothing, changes no
   * revision and never revives a paused, stopped or finished Watch. Returns
   * whether the refresh was brought forward. */
  refreshSoon(operatorId: string, conversationId: string, id: string, now: number): boolean {
    return this.db.transaction(() => {
      const view = this.rawFind(operatorId, conversationId, id);
      const s = view?.subscription;
      if (!view || !s || s.lifecycle !== 'watching') return false;
      const shared = this.shared(s);
      const ownDue = s.nextRefreshAt !== null && s.nextRefreshAt <= now;
      const sharedDue = shared.nextRefreshAt === null || shared.nextRefreshAt <= now;
      if (ownDue && sharedDue) return false;
      // A backoff (rate limit, quota, busy chat) keeps its own schedule,
      // whether it is this Watch's or the PR's shared one.
      if (view.refreshState !== 'current' && view.refreshState !== 'stale') return false;
      if (shared.refreshState !== 'current' && shared.refreshState !== 'stale') return false;
      if (!ownDue) {
        s.nextRefreshAt = now;
        this.save(view);
      }
      if (!sharedDue) {
        shared.nextRefreshAt = now;
        this.saveShared(shared);
      }
      return true;
    })();
  }
  /** Retire a merged/closed subscription's outbox once its final wake has been
   * recorded (or nothing in it can wake). Nothing observes a finished PR again,
   * so a retained outbox would be re-read by every wake collection forever.
   * Only the exact outbox the caller saw is cleared. */
  clearFinishedOutbox(
    operatorId: string,
    conversationId: string,
    id: string,
    eventIds: readonly string[],
  ): boolean {
    return this.db.transaction(() => {
      const view = this.rawFind(operatorId, conversationId, id);
      const lifecycle = view?.subscription.lifecycle;
      if (!view?.outbox || (lifecycle !== 'merged' && lifecycle !== 'closed')) return false;
      if (
        view.outbox.eventIds.length !== eventIds.length ||
        view.outbox.eventIds.some((eventId, i) => eventId !== eventIds[i])
      )
        return false;
      view.outbox = null;
      this.save(view);
      return true;
    })();
  }
  private save(view: PrMonitorObservation) {
    this.db
      .prepare('UPDATE pr_monitor_subscriptions SET data=? WHERE id=?')
      .run(JSON.stringify(view), view.subscription.id);
  }
  authority(subscriptionId: string, kind: PrMonitorAuthority['kind']): PrMonitorAuthority | null {
    const saved = row(
      this.db
        .prepare('SELECT data FROM pr_monitor_authorities WHERE subscription_id=? AND kind=?')
        .get(subscriptionId, kind),
    );
    return saved ? PrMonitorAuthoritySchema.parse(JSON.parse(saved.data)) : null;
  }
  /** Internal Access persistence, never an HTTP/tool authority entrypoint. */
  mutateAuthority(input: {
    requestId: string;
    fingerprint: string;
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedRevision: number;
    expectedAuthorityRevision: number;
    kind: PrMonitorAuthority['kind'];
    change(previous: PrMonitorAuthority | null): PrMonitorAuthority;
    assertCurrent(): void;
  }): PrMonitorAuthority {
    if (!input.requestId || input.requestId.length > 200) throw Error('invalid_request');
    return this.db.transaction(() => {
      input.assertCurrent();
      const prior = this.db
        .prepare('SELECT fingerprint,result FROM pr_monitor_requests WHERE id=?')
        .get(input.requestId) as { fingerprint: string; result: string } | undefined;
      if (prior) {
        if (prior.fingerprint !== input.fingerprint) throw Error('request_conflict');
        return PrMonitorAuthoritySchema.parse(JSON.parse(prior.result));
      }
      const view = this.raw(input.operatorId, input.conversationId, input.subscriptionId);
      const previous = this.authority(input.subscriptionId, input.kind);
      if (
        view.subscription.revision !== input.expectedRevision ||
        (previous?.revision ?? 0) !== input.expectedAuthorityRevision
      )
        throw Error('revision_conflict');
      const authority = PrMonitorAuthoritySchema.parse(input.change(previous));
      const revocation =
        input.kind === 'pr-watch' ? this.pendingWatchRevocation(input.subscriptionId) : null;
      if (revocation && (authority.revokedAt === null || revocation.requestId !== input.requestId))
        throw Error('revocation_pending');
      if (
        authority.subscriptionId !== input.subscriptionId ||
        authority.conversationId !== input.conversationId ||
        authority.kind !== input.kind ||
        authority.revision !== input.expectedAuthorityRevision + 1 ||
        (previous && authority.id !== previous.id)
      )
        throw Error('authority_identity_conflict');
      this.db
        .prepare(
          'INSERT INTO pr_monitor_authorities VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
        )
        .run(authority.id, authority.subscriptionId, authority.kind, JSON.stringify(authority));
      const ref = {
        id: authority.id,
        revision: authority.revision,
        expiresAt: authority.expiresAt,
      };
      // Removed and merged subscriptions are terminal. Revocation is still
      // recorded, but nothing (including revoke followed by issue) can resume them.
      const terminal =
        view.subscription.lifecycle === 'removed' || view.subscription.lifecycle === 'merged';
      if (authority.kind === 'pr-watch' && terminal && authority.revokedAt === null)
        throw Error('subscription_unavailable');
      // A row that holds no slot (stopped, superseded, closed) takes one to start.
      if (
        authority.kind === 'pr-watch' &&
        authority.revokedAt === null &&
        !holdsSlot(view.subscription) &&
        this.watchLimit(input.operatorId, input.conversationId)
      )
        throw Error('subscription_limit');
      if (authority.kind === 'pr-watch') {
        view.subscription.watch = ref;
        if (!terminal)
          view.subscription.lifecycle = authority.revokedAt === null ? 'watching' : 'paused';
        view.subscription.nextRefreshAt = authority.revokedAt === null ? 0 : null;
        view.refreshState = authority.revokedAt === null ? 'stale' : 'blocked';
        // A new Watch is a new baseline. Delivery sees revision invalidation;
        // its native cancellation/uncertainty remains solely delivery-owned.
        view.outbox = null;
        view.baselinePending = true;
        for (const event of view.events)
          if (event.disposition === 'actionable') event.disposition = 'superseded';
        view.subscription.eligibilityRevision++;
        view.subscription.eligibilityDigest = prMonitorDigest([]);
        // An explicit start or Stop replaces any earlier retirement.
        view.supersededBy = null;
        // Starting makes the PR due now unless its shared read is backing off for
        // GitHub's rate limit: the subscription change never waits on, or adds, a
        // GitHub read the shared schedule would refuse. (A PR waiting for quota
        // is due anyway; the observer asks once the quota owner admits reads.)
        if (authority.revokedAt === null && !terminal) {
          // A started Watch no longer carries a blocker it owned before (a
          // Stop, a lapsed login, a lost connection, retention): the shared
          // observation describes it until its next read, which a shared
          // backoff may delay, so a stale blocker must not linger as Blocked.
          view.diagnostic = null;
          view.failureCount = 0;
          const shared = this.shared(view.subscription);
          if (shared.refreshState !== 'backoff') {
            shared.nextRefreshAt = 0;
            this.saveShared(shared);
          }
        }
      } else view.subscription.autoFix = ref;
      view.subscription.revision++;
      input.assertCurrent();
      this.save(view);
      this.leases.invalidate(input.subscriptionId);
      if (revocation)
        this.db
          .prepare('DELETE FROM pr_monitor_revocations WHERE subscription_id=?')
          .run(input.subscriptionId);
      this.db
        .prepare('INSERT INTO pr_monitor_requests VALUES (?,?,?)')
        .run(input.requestId, input.fingerprint, JSON.stringify(authority));
      return authority;
    })();
  }
  publish(input: {
    claim: PrMonitorClaim;
    now(): number;
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedRevision: number;
    expectedSnapshotRevision: number;
    snapshot: PrMonitorSnapshot;
    findings: PrMonitorReadFinding[];
    baseline: boolean;
    /** Delay until the next observation of an open PR (default one minute). The
     * observer shortens it while CI runs and lengthens it once the head settles;
     * the store lengthens it further while the evidence stays unchanged. */
    refreshAfterMs?: number;
    assertCurrent(): void;
  }): PrMonitorObservation {
    return this.publishShared(input).view;
  }
  /**
   * Publish one complete read of a PR, made under the reader Watch's claim:
   * the PR's shared observation takes the snapshot and schedule once, and
   * every other watching Watch of the PR (same operator) takes the findings
   * into its own wake state (head generation, events, outbox), each with its
   * own baseline. A Watch whose own evidence cannot take the update is left as
   * it was and reported in `fanout.failures`; one that exceeded retention is
   * paused exactly as its own failed read would pause it.
   */
  publishShared(input: Parameters<PrMonitorStore['publish']>[0]): {
    view: PrMonitorObservation;
    fanout: PrMonitorFanout;
  } {
    const snapshot = PrMonitorSnapshotSchema.parse(input.snapshot);
    if (!snapshot.complete || input.findings.length > 1000) throw Error('incomplete_observation');
    const findings = input.findings.map(({ occurredAt, ...f }) => ({
      finding: PrMonitorFindingSchema.parse(f),
      occurredAt,
    }));
    return this.leases.withClaim(input, () => {
      input.assertCurrent();
      const view = this.raw(input.operatorId, input.conversationId, input.subscriptionId);
      const s = view.subscription;
      if (
        s.revision !== input.expectedRevision ||
        s.snapshotRevision !== input.expectedSnapshotRevision
      )
        throw Error('revision_conflict');
      if (s.lifecycle === 'removed') throw Error('subscription_unavailable');
      const now = snapshot.observedAt;
      const shared = this.shared(s);
      // The base branch moving is not a change of this PR's own evidence.
      const evidence = (v: PrMonitorSnapshot | null) =>
        v && prMonitorDigest({ ...v, observedAt: 0, baseSha: '' });
      const changedAt =
        evidence(shared.snapshot) === evidence(snapshot) ? (shared.changedAt ?? now) : now;
      const refreshAfterMs = Math.min(
        PR_MONITOR_MAX_REFRESH_MS,
        Math.max(
          PR_MONITOR_MIN_REFRESH_MS,
          input.refreshAfterMs ?? 60000,
          Math.min(PR_MONITOR_QUIET_REFRESH_MS, Math.floor((now - changedAt) / 20)),
        ),
      );
      const next = snapshot.state === 'open' ? now + refreshAfterMs : null;
      this.applyObservation(view, snapshot, findings, input.baseline, next);
      s.lastAttemptAt = now;
      Object.assign(shared, {
        snapshot,
        refreshState: 'current',
        diagnostic: null,
        failureCount: 0,
        lastAttemptAt: now,
        lastSuccessfulRefreshAt: now,
        nextRefreshAt: next,
        observations: shared.observations + 1,
        readerSubscriptionId: s.id,
        changedAt,
        wakeWaitingAt: null,
      } satisfies Partial<PrMonitorSharedObservation>);
      const updated: PrMonitorObservation[] = [];
      const failures: PrMonitorFanout['failures'] = [];
      for (const sibling of this.prSiblings(s)) {
        const t = sibling.subscription;
        if (t.id === s.id || t.lifecycle !== 'watching' || this.pendingWatchRevocation(t.id))
          continue;
        const copy = structuredClone(sibling);
        try {
          this.applyObservation(copy, snapshot, findings, copy.baselinePending, next);
          updated.push(copy);
        } catch (error) {
          const code =
            error instanceof Error && /^[a-z_]{1,64}$/.test(error.message)
              ? error.message
              : 'fanout_failed';
          failures.push({ subscriptionId: t.id, conversationId: t.conversationId, code });
          if (code === 'retention_limit') {
            const blocked = structuredClone(sibling);
            this.blockForRetention(blocked);
            updated.push(blocked);
          }
        }
      }
      input.assertCurrent();
      this.save(view);
      this.saveShared(shared);
      for (const sibling of updated) this.save(sibling);
      return {
        view: this.compose(view),
        fanout: { siblings: updated.map((v) => this.compose(v)), failures },
      };
    });
  }
  /** Retained evidence exceeded its bound: pause the Watch (Watch-owned). */
  private blockForRetention(view: PrMonitorObservation) {
    const s = view.subscription;
    if (s.eligibilityDigest !== prMonitorDigest([])) s.eligibilityRevision++;
    s.eligibilityDigest = prMonitorDigest([]);
    view.outbox = null;
    view.refreshState = 'blocked';
    view.diagnostic = { code: 'retention_limit', stage: 'publish', nextRefreshAt: null };
    s.lifecycle = 'paused';
    s.nextRefreshAt = null;
  }
  /** One observation into one Watch's wake state. Throws event_conflict or
   * retention_limit without a partial write (callers apply it to a copy or
   * roll back the transaction). */
  private applyObservation(
    view: PrMonitorObservation,
    snapshot: PrMonitorSnapshot,
    findings: Array<{ finding: PrMonitorFinding; occurredAt?: number }>,
    baseline: boolean,
    nextRefreshAt: number | null,
  ) {
    const s = view.subscription;
    // A first read is a silent baseline: what was already there when the Watch
    // started never wakes. What GitHub dates after that start is news, however
    // late the first read was (it can wait for quota for a long time).
    const issuer = baseline ? this.authority(s.id, 'pr-watch')?.issuer : undefined;
    const startedAt = issuer?.realm === 'standing' ? issuer.grantedAt : Infinity;
    {
      const changed = s.head?.sha !== snapshot.headSha;
      const generation = (s.head?.generation ?? 0) + (changed ? 1 : 0);
      s.head = { sha: snapshot.headSha, baseSha: snapshot.baseSha, generation };
      const selected = new Set<string>();
      // A finished PR keeps only its own terminal milestone (merged/closed).
      for (const { finding, occurredAt } of snapshot.state === 'open'
        ? findings
        : findings.filter((f) => PR_MONITOR_TERMINAL_KINDS.includes(f.finding.kind))) {
        const silent = baseline && !(occurredAt !== undefined && occurredAt > startedAt);
        const sourceIds = [...new Set(finding.sourceIds)].sort();
        const eventId = prMonitorDigest([
          1,
          s.id,
          generation,
          snapshot.headSha,
          finding.kind,
          sourceIds,
        ]);
        selected.add(eventId);
        const prior = view.events.find((e) => e.id === eventId);
        const evidenceDigest = prMonitorDigest({ ...finding, sourceIds });
        if (prior) {
          if (prior.evidenceDigest !== evidenceDigest) throw Error('event_conflict');
          if (silent) prior.disposition = 'status_only';
          else if (prior.disposition === 'recovered') prior.disposition = 'actionable';
        } else {
          view.events.push({
            ...finding,
            sourceIds,
            version: 1,
            id: eventId,
            evidenceDigest,
            subscriptionId: s.id,
            headSha: snapshot.headSha,
            generation,
            observedAt: snapshot.observedAt,
            disposition: silent ? 'status_only' : 'actionable',
          });
          view.counters.distinctEvents++;
        }
      }
      for (const event of view.events) {
        if (event.generation !== generation) event.disposition = 'superseded';
        else if (
          !selected.has(event.id) &&
          ['actionable', 'status_only'].includes(event.disposition)
        )
          event.disposition = 'recovered';
      }
      // Current-generation identities must never be forgotten: a recovered
      // finding can recur. Superseded generations cannot become eligible again,
      // even when a force-push returns to the same SHA (generation increases).
      const currentEvents = view.events.filter((e) => e.generation === generation);
      if (currentEvents.length > 1000 || Buffer.byteLength(JSON.stringify(currentEvents)) > 1048576)
        throw Error('retention_limit');
      const history: PrMonitorEvent[] = [];
      let historyBytes = 2;
      for (const event of [...view.events].reverse()) {
        if (event.generation === generation) continue;
        const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (history.length >= 100 || historyBytes + bytes > 131072) continue;
        history.push(event);
        historyBytes += bytes;
      }
      view.compactedEvents += view.events.length - currentEvents.length - history.length;
      view.events = [...history.reverse(), ...currentEvents];
      const eligible = view.events
        .filter((e) => e.disposition === 'actionable')
        .map((e) => e.id)
        .sort();
      const eligibilityDigest = prMonitorDigest(eligible);
      if (eligibilityDigest !== s.eligibilityDigest) s.eligibilityRevision++;
      s.eligibilityDigest = eligibilityDigest;
      const now = snapshot.observedAt;
      const old = view.outbox;
      const byId = new Map(view.events.map((event) => [event.id, event]));
      const bounded = boundedEvents(eligible.map((id) => byId.get(id)!));
      const firstObservedAt = old?.headSha === snapshot.headSha ? old.firstObservedAt : now;
      view.outbox = bounded.length
        ? {
            eventIds: bounded.map((e) => e.id),
            eligibilityRevision: s.eligibilityRevision,
            eligibilityDigest,
            headSha: snapshot.headSha,
            generation,
            availableAt:
              old?.eligibilityDigest === eligibilityDigest
                ? old.availableAt
                : Math.min(now + 15000, firstObservedAt + 60000),
            firstObservedAt,
            overflow: eligible.length - bounded.length,
          }
        : null;
      s.snapshotRevision++;
      // Views read the snapshot and last success from the shared observation
      // (compose). This copy only keeps the row readable by the previous
      // release after a rollback; nothing in this release reads it.
      view.snapshot = snapshot;
      s.lastSuccessfulRefreshAt = snapshot.observedAt;
      s.nextRefreshAt = nextRefreshAt;
      if (snapshot.state !== 'open') s.lifecycle = snapshot.state;
      view.refreshState = 'current';
      view.diagnostic = null;
      view.baselinePending = false;
      view.failureCount = 0;
      view.counters.observations++;
    }
  }
  fail(input: {
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedRevision: number;
    expectedSnapshotRevision: number;
    diagnostic: PrMonitorDiagnostic;
    claim: PrMonitorClaim;
    now(): number;
  }) {
    return this.leases.withClaim(input, () => {
      const { diagnostic } = input;
      const now = input.now();
      const view = this.raw(input.operatorId, input.conversationId, input.subscriptionId);
      if (
        view.subscription.revision !== input.expectedRevision ||
        view.subscription.snapshotRevision !== input.expectedSnapshotRevision
      )
        throw Error('revision_conflict');
      // Last-success evidence remains visible, but uncertain current state must
      // invalidate every previously captured delivery eligibility fence.
      const emptyDigest = prMonitorDigest([]);
      const invalidate = (target: PrMonitorObservation) => {
        if (target.subscription.eligibilityDigest !== emptyDigest)
          target.subscription.eligibilityRevision++;
        target.subscription.eligibilityDigest = emptyDigest;
        target.outbox = null;
      };
      // Waiting for quota says nothing about the PR: nothing was read, and its
      // retained evidence and wakes are as they were (delivery holds a wake
      // until its evidence is current again). The PR stays due, so the observer
      // resumes it, in order, once the quota owner admits reads again.
      if (diagnostic.code === 'quota_delayed' && isSharedPrMonitorDiagnostic(diagnostic)) {
        const shared = this.shared(view.subscription);
        shared.lastAttemptAt = now;
        shared.refreshState = 'quota_delayed';
        shared.diagnostic = diagnostic;
        this.saveShared(shared);
        view.subscription.lastAttemptAt = now;
        if (view.diagnostic && isSharedPrMonitorDiagnostic(view.diagnostic)) view.diagnostic = null;
        this.save(view);
        return this.compose(view);
      }
      // Any other failure ends the priority a waiting wake was given: that read
      // was made and did not help, so the next one keeps its ordinary place,
      // pace and backoff. Delivery asks again if its wake still needs one.
      const waiting = this.shared(view.subscription);
      if (typeof waiting.wakeWaitingAt === 'number')
        this.saveShared({ ...waiting, wakeWaitingAt: null });
      // A failed read of the PR itself is the PR's: it backs off once for
      // every Watch of it, and each watching Watch's wake state is invalidated.
      if (isSharedPrMonitorDiagnostic(diagnostic)) {
        const shared = this.shared(view.subscription);
        shared.failureCount++;
        shared.lastAttemptAt = now;
        shared.refreshState = sharedFailureState(diagnostic.code);
        shared.nextRefreshAt =
          diagnostic.nextRefreshAt === null
            ? null
            : Math.max(
                diagnostic.nextRefreshAt,
                now + prMonitorFailureBackoff(shared.failureCount),
              );
        shared.diagnostic = { ...diagnostic, nextRefreshAt: shared.nextRefreshAt };
        view.subscription.lastAttemptAt = now;
        for (const target of [
          view,
          ...this.prSiblings(view.subscription).filter(
            (v) =>
              v.subscription.id !== view.subscription.id && v.subscription.lifecycle === 'watching',
          ),
        ]) {
          invalidate(target);
          target.subscription.nextRefreshAt = shared.nextRefreshAt;
          // A stale Watch-owned read diagnostic gives way to the shared one.
          if (target.diagnostic && isSharedPrMonitorDiagnostic(target.diagnostic))
            target.diagnostic = null;
          this.save(target);
        }
        this.saveShared(shared);
        return this.compose(view);
      }
      view.diagnostic = diagnostic;
      invalidate(view);
      view.refreshState =
        diagnostic.code === 'retention_limit'
          ? 'blocked'
          : diagnostic.code === 'rate_limited' ||
              diagnostic.code === 'conversation_busy' ||
              diagnostic.code === 'connection_busy'
            ? 'backoff'
            : diagnostic.code === 'quota_delayed'
              ? 'quota_delayed'
              : diagnostic.code.endsWith('unavailable')
                ? 'blocked'
                : 'partial';
      view.subscription.lastAttemptAt = now;
      view.failureCount++;
      const backoff = now + prMonitorFailureBackoff(view.failureCount);
      // A lost connection parks the Watch (lifecycle unavailable). The
      // controller's renewal pass checks it again at this time and resumes it
      // once the same connection is usable (renewWatches). Nothing is
      // scheduled when the connection changed by more than an added
      // repository (only #1640's re-pin or the operator resumes that), or
      // after PR_MONITOR_AUTO_RESUME_LIMIT consecutive failed observations.
      const recheck =
        diagnostic.code === 'connection_unavailable' &&
        diagnostic.cause !== PR_MONITOR_CONNECTION_REVISION_CHANGED &&
        view.failureCount < PR_MONITOR_AUTO_RESUME_LIMIT;
      view.subscription.nextRefreshAt =
        diagnostic.nextRefreshAt === null
          ? recheck
            ? backoff
            : null
          : Math.max(diagnostic.nextRefreshAt, backoff);
      view.diagnostic!.nextRefreshAt = view.subscription.nextRefreshAt;
      if (diagnostic.code.endsWith('unavailable')) view.subscription.lifecycle = 'unavailable';
      if (diagnostic.code === 'retention_limit') {
        view.subscription.lifecycle = 'paused';
        view.subscription.nextRefreshAt = null;
        view.diagnostic!.nextRefreshAt = null;
      }
      this.save(view);
      return this.compose(view);
    });
  }
  /** Renewable subscriptions (not removed or merged) of one GitHub
   * connection, or of every connection: id, owner chat and pinned revision. */
  connectionPins(connectionId?: string): Array<{
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    connectionId: string;
    identityRevision: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT operator_id, conversation_id, id,
                json_extract(data,'$.subscription.github.connectionId') connection_id,
                json_extract(data,'$.subscription.github.identityRevision') identity_revision
         FROM pr_monitor_subscriptions
         WHERE json_extract(data,'$.subscription.lifecycle') NOT IN (${TERMINAL_LIFECYCLES_SQL})
           AND (? IS NULL OR json_extract(data,'$.subscription.github.connectionId')=?)
         ORDER BY id`,
      )
      .all(connectionId ?? null, connectionId ?? null) as Array<{
      operator_id: string;
      conversation_id: string;
      id: string;
      connection_id: string;
      identity_revision: string;
    }>;
    return rows.map((r) => ({
      operatorId: r.operator_id,
      conversationId: r.conversation_id,
      subscriptionId: r.id,
      connectionId: r.connection_id,
      identityRevision: String(r.identity_revision),
    }));
  }
  /**
   * Move one subscription from connection revision `from` to `to`. Callers
   * prove the change between them was additive only (a repository added to
   * the same read-only connection), so identity, principal, gateway and
   * account assignment are unchanged; this owner only applies it atomically:
   * the subscription pin, and the scope of its current Watch authority (new
   * authority revision, same id, issuer and expiry). Auto-fix authority is
   * command consent and is never carried. A Watch that went unavailable on
   * the old revision resumes observation when its authority is still live.
   * Idempotent: a subscription no longer pinned to `from` is left alone.
   */
  repinConnectionRevision(input: {
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    connectionId: string;
    from: string;
    to: string;
    now: number;
  }): { resumed: boolean } | null {
    return this.db.transaction(() => {
      const view = this.rawFind(input.operatorId, input.conversationId, input.subscriptionId);
      if (!view) return null;
      const s = view.subscription;
      if (
        s.github.connectionId !== input.connectionId ||
        s.github.identityRevision !== input.from ||
        input.from === input.to ||
        s.lifecycle === 'removed' ||
        s.lifecycle === 'merged' ||
        // A Stop in progress completes against its recorded authority revision.
        this.pendingWatchRevocation(s.id)
      )
        return null;
      s.github.identityRevision = input.to;
      const watch = this.authority(s.id, 'pr-watch');
      let live = false;
      if (
        watch &&
        s.watch?.id === watch.id &&
        s.watch.revision === watch.revision &&
        watch.scope.connectionId === input.connectionId &&
        watch.scope.connectionRevision === input.from
      ) {
        const next = PrMonitorAuthoritySchema.parse({
          ...watch,
          revision: watch.revision + 1,
          scope: { ...watch.scope, connectionRevision: input.to },
        });
        this.db
          .prepare('UPDATE pr_monitor_authorities SET data=? WHERE id=?')
          .run(JSON.stringify(next), next.id);
        s.watch = { id: next.id, revision: next.revision, expiresAt: next.expiresAt };
        live = next.revokedAt === null && (next.expiresAt === null || next.expiresAt > input.now);
      }
      let resumed = false;
      if (
        s.lifecycle === 'unavailable' &&
        view.diagnostic?.code === 'connection_unavailable' &&
        live
      ) {
        s.lifecycle = 'watching';
        s.nextRefreshAt = input.now;
        view.refreshState = 'stale';
        view.diagnostic = null;
        view.failureCount = 0;
        resumed = true;
      }
      s.revision++;
      PrMonitorSubscriptionSchema.parse(s);
      this.save(view);
      this.leases.invalidate(s.id);
      return { resumed };
    })();
  }
  /**
   * The PR changed owner chat: the Watch `keep` started because its chat
   * pushed the PR's branch. Other chats' Watches of the same PR that the
   * caller's rule selects are retired in one transaction, so a former owner
   * neither receives the PR's wakes nor asks the operator to renew a Watch
   * nobody needs: the Watch authority is revoked (a new revision, like Stop),
   * the row is paused with its wake state cleared, and `supersededBy` names
   * the new owner chat. Renewal never revives a revoked Watch; the former
   * owner's own next push starts it again (and retires this one in turn).
   * Terminal rows, a Stop in progress and already revoked Watches are left
   * alone. Returns the retired Watches.
   */
  retireSuperseded(input: {
    operatorId: string;
    keep: { conversationId: string; subscriptionId: string };
    now: number;
    retire(view: PrMonitorObservation, authority: PrMonitorAuthority): boolean;
  }): Array<{ subscriptionId: string; conversationId: string }> {
    return this.db.transaction(() => {
      const keep = this.raw(input.operatorId, input.keep.conversationId, input.keep.subscriptionId);
      return this.retireSiblings(keep.subscription, input.now, input.retire);
    })();
  }
  /** retireSuperseded's body, inside the caller's transaction. */
  private retireSiblings(
    keep: PrMonitorSubscription,
    now: number,
    retire: (view: PrMonitorObservation, authority: PrMonitorAuthority) => boolean,
  ): Array<{ subscriptionId: string; conversationId: string }> {
    const retired: Array<{ subscriptionId: string; conversationId: string }> = [];
    for (const view of this.prSiblings(keep)) {
      const s = view.subscription;
      if (
        s.conversationId === keep.conversationId ||
        s.lifecycle === 'removed' ||
        s.lifecycle === 'merged' ||
        this.pendingWatchRevocation(s.id)
      )
        continue;
      const watch = this.authority(s.id, 'pr-watch');
      if (
        !watch ||
        watch.revokedAt !== null ||
        s.watch?.id !== watch.id ||
        s.watch.revision !== watch.revision ||
        !retire(this.compose(view), watch)
      )
        continue;
      const next = PrMonitorAuthoritySchema.parse({
        ...watch,
        revision: watch.revision + 1,
        revokedAt: now,
      });
      this.db
        .prepare('UPDATE pr_monitor_authorities SET data=? WHERE id=?')
        .run(JSON.stringify(next), next.id);
      s.watch = { id: next.id, revision: next.revision, expiresAt: next.expiresAt };
      if (s.lifecycle !== 'closed') s.lifecycle = 'paused';
      s.nextRefreshAt = null;
      if (s.eligibilityDigest !== prMonitorDigest([])) s.eligibilityRevision++;
      s.eligibilityDigest = prMonitorDigest([]);
      view.outbox = null;
      view.baselinePending = true;
      view.refreshState = 'blocked';
      view.diagnostic = null;
      for (const event of view.events)
        if (event.disposition === 'actionable') event.disposition = 'superseded';
      view.supersededBy = { conversationId: keep.conversationId, at: now };
      s.revision++;
      PrMonitorSubscriptionSchema.parse(s);
      this.save(view);
      this.leases.invalidate(s.id);
      retired.push({ subscriptionId: s.id, conversationId: s.conversationId });
    }
    return retired;
  }
  /**
   * The seat reassigned a PR to another chat (a Workers row's prs, owns or
   * landing): the PR's owner Watch follows it, in one transaction, so there is
   * never a moment with no owner Watch or two.
   *
   * - `to` already has a live Watch: the other chats' owner Watches retire.
   * - Otherwise the current owner's running Watch row moves to `to` with its
   *   wake state (pending findings and queued delivery are not lost), the way
   *   seat term rotation moves rows; auto-fix is revoked, never carried. A row
   *   `to` kept only as a retired former owner (or a start that never
   *   completed) is replaced by it.
   *
   * Only owner (agent-publish, standing) Watches move or retire; a Watch the
   * operator granted in another chat is the operator's and stays. Nothing
   * changes, and nobody retires, when there is no running owner Watch to
   * follow (the new owner's own push starts one), when the operator stopped
   * the PR's Watch in `to` (their decision stands) or `to`'s row is finished,
   * when the Watch's connection does not serve `to`'s account, or at the
   * per-chat cap.
   */
  transferOwner(input: {
    operatorId: string;
    repository: string;
    pr: number;
    to: string;
    /** Read lazily, only when a row moves to `to`. */
    execution: () => PrMonitorSubscription['execution'];
    /** Whether the read-only connection serves `to`'s execution account. */
    covers(connectionId: string, execution: PrMonitorSubscription['execution']): boolean;
    /** Whether a Watch authority is live (its issuing login is current). */
    authorityLive(subscriptionId: string, authority: PrMonitorAuthority): boolean;
    /** Whether an owner chat belongs to the writing seat (moves and retires only those). */
    eligibleOwner(conversationId: string): boolean;
    now: number;
  }): {
    status: 'already_owner' | 'moved' | 'not_watched' | 'no_owner_watch' | 'skipped';
    subscriptionId: string | null;
    retired: Array<{ subscriptionId: string; conversationId: string }>;
    /** moved: the chat the Watch left. */
    movedFrom?: string;
    /** moved: the retired row of `to` that the moved Watch replaced. */
    replaced?: string;
    reason?:
      | 'revocation_pending'
      | 'subscription_limit'
      | 'stopped_in_new_owner_chat'
      | 'finished_in_new_owner_chat'
      | 'connection_not_covered'
      | 'owner_outside_seat';
  } {
    const [owner, name] = input.repository.toLowerCase().split('/');
    return this.db.transaction(() => {
      const rows = (
        this.db
          .prepare(
            `SELECT data FROM pr_monitor_subscriptions WHERE operator_id=?
             AND lower(json_extract(data,'$.subscription.github.owner'))=?
             AND lower(json_extract(data,'$.subscription.github.name'))=?
             AND json_extract(data,'$.subscription.github.pr')=? ORDER BY id`,
          )
          .all(input.operatorId, owner, name, input.pr) as { data: string }[]
      ).map((r) => {
        const view = JSON.parse(r.data) as PrMonitorObservation;
        view.compactedEvents ??= 0;
        return view;
      });
      const terminal = (v: PrMonitorObservation) =>
        v.subscription.lifecycle === 'removed' || v.subscription.lifecycle === 'merged';
      const views = rows.filter((v) => !terminal(v));
      const none = { subscriptionId: null, retired: [] };
      if (!views.length) return { status: 'not_watched' as const, ...none };
      const skipped = (
        reason: NonNullable<ReturnType<PrMonitorStore['transferOwner']>['reason']>,
      ) => ({ status: 'skipped' as const, reason, ...none });
      // The unique key holds one row per chat and PR, terminal rows included.
      const finished = rows.find((v) => v.subscription.conversationId === input.to && terminal(v));
      if (finished) return skipped('finished_in_new_owner_chat');
      const grantedAt = (authority: PrMonitorAuthority) =>
        authority.issuer.realm === 'standing' ? authority.issuer.grantedAt : 0;
      const ownerWatch = (authority: PrMonitorAuthority | null) =>
        authority?.issuer.realm === 'standing' && authority.issuer.grantedBy === 'agent-publish';
      // Running: the Watch authority is current and the row is observing (not
      // paused by a Stop in progress, removal preparation or retention).
      const live = (v: PrMonitorObservation) => {
        const watch = this.authority(v.subscription.id, 'pr-watch');
        return watch &&
          (v.subscription.lifecycle === 'watching' || v.subscription.lifecycle === 'closed') &&
          watch.revokedAt === null &&
          v.subscription.watch?.id === watch.id &&
          v.subscription.watch.revision === watch.revision &&
          !this.pendingWatchRevocation(v.subscription.id) &&
          // The controller's own test: the issuing login is still current.
          input.authorityLive(v.subscription.id, watch)
          ? watch
          : null;
      };
      // Only owners of the writing seat's chats move or retire.
      const retireOthers = (keep: PrMonitorSubscription) =>
        this.retireSiblings(
          keep,
          input.now,
          (view, authority) =>
            ownerWatch(authority) && input.eligibleOwner(view.subscription.conversationId),
        );
      const target = views.find((v) => v.subscription.conversationId === input.to);
      if (target && live(target)) {
        const retired = retireOthers(target.subscription);
        return {
          status: 'already_owner' as const,
          subscriptionId: target.subscription.id,
          retired,
        };
      }
      // The most recently granted owner Watch is the current owner.
      const owners = views
        .filter((v) => v.subscription.conversationId !== input.to)
        .flatMap((v) => {
          const watch = live(v);
          return watch && ownerWatch(watch) ? [{ view: v, watch }] : [];
        })
        .sort((a, b) => grantedAt(b.watch) - grantedAt(a.watch));
      if (!owners.length) return { status: 'no_owner_watch' as const, ...none };
      // A PR owned only outside the writing seat is not the seat's to move.
      const eligible = owners.filter((o) =>
        input.eligibleOwner(o.view.subscription.conversationId),
      );
      if (!eligible.length) return skipped('owner_outside_seat');
      const { view: source } = eligible[0]!;
      if (target) {
        if (this.pendingWatchRevocation(target.subscription.id))
          return skipped('revocation_pending');
        // A Watch the operator stopped in `to` (revoked, no supersededBy)
        // stays stopped. A retired former owner's row, a start that never
        // completed, or a Watch whose login lapsed is replaced by the move.
        const own = this.authority(target.subscription.id, 'pr-watch');
        if (!target.supersededBy && own && own.revokedAt !== null)
          return skipped('stopped_in_new_owner_chat');
      }
      const execution = input.execution();
      if (!input.covers(source.subscription.github.connectionId, execution))
        return skipped('connection_not_covered');
      // A replaced row's slot is free after the move.
      const used =
        this.slots(input.operatorId, input.to).conversation -
        (target && holdsSlot(target.subscription) ? 1 : 0);
      if (holdsSlot(source.subscription) && used >= PR_MONITOR_CONVERSATION_CAP)
        return skipped('subscription_limit');
      if (target) this.deleteRow(target.subscription.id);
      const movedFrom = source.subscription.conversationId;
      this.moveRow(source, input.to, execution, input.now);
      const moved = this.raw(input.operatorId, input.to, source.subscription.id).subscription;
      return {
        status: 'moved' as const,
        subscriptionId: moved.id,
        movedFrom,
        ...(target ? { replaced: target.subscription.id } : {}),
        retired: retireOthers(moved),
      };
    })();
  }
  /**
   * Drop a retired former owner's row (transferOwner replaces it). Its
   * authority audit stays; its registration request record stays, so the
   * controller derives a fresh row ID if that chat registers the PR again.
   */
  private deleteRow(id: string) {
    this.db.prepare('DELETE FROM pr_monitor_authorities WHERE subscription_id=?').run(id);
    this.db.prepare('DELETE FROM pr_monitor_subscriptions WHERE id=?').run(id);
    this.leases.invalidate(id);
  }
  /** Whether a subscription row with this ID exists in any chat. */
  subscriptionExists(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pr_monitor_subscriptions WHERE id=?').get(id);
  }
  /** Whether a request with this exact ID was recorded. */
  hasRequest(requestId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pr_monitor_requests WHERE id=?').get(requestId);
  }
  /**
   * A seat reassignment that could not move the Watch yet (the new owner chat
   * busy or not started, a connection change in progress): kept durably and
   * retried by the PR Watch tick. One per PR: a newer reassignment replaces
   * it. `requestedAt` is kept across retries so the caller can bound them.
   */
  queueOwnerTransfer(input: {
    operatorId: string;
    repository: string;
    pr: number;
    to: string;
    seatId: string;
    code: string;
    /** When to try again, given the attempt count including this one. */
    nextAt(attempts: number): number;
    now: number;
  }): PrMonitorOwnerTransfer {
    const repository = input.repository.toLowerCase();
    return this.db.transaction(() => {
      const prior = this.ownerTransfer(input.operatorId, repository, input.pr);
      const same = prior && prior.to === input.to && prior.seatId === input.seatId;
      const attempts = same ? prior.attempts + 1 : 1;
      const next: PrMonitorOwnerTransfer = {
        operatorId: input.operatorId,
        repository,
        pr: input.pr,
        to: input.to,
        seatId: input.seatId,
        requestedAt: same ? prior.requestedAt : input.now,
        attempts,
        nextAt: input.nextAt(attempts),
        code: input.code,
      };
      this.db
        .prepare(
          'INSERT INTO pr_monitor_owner_transfers VALUES (?,?,?,?) ON CONFLICT(operator_id,repository,pr) DO UPDATE SET data=excluded.data',
        )
        .run(input.operatorId, repository, input.pr, JSON.stringify(next));
      return next;
    })();
  }
  private ownerTransfer(
    operatorId: string,
    repository: string,
    pr: number,
  ): PrMonitorOwnerTransfer | undefined {
    const row = this.db
      .prepare(
        'SELECT data FROM pr_monitor_owner_transfers WHERE operator_id=? AND repository=? AND pr=?',
      )
      .get(operatorId, repository.toLowerCase(), pr) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as PrMonitorOwnerTransfer) : undefined;
  }
  /** Pending reassignments due for another attempt. */
  dueOwnerTransfers(now: number): PrMonitorOwnerTransfer[] {
    return (
      this.db.prepare('SELECT data FROM pr_monitor_owner_transfers').all() as { data: string }[]
    )
      .map((r) => JSON.parse(r.data) as PrMonitorOwnerTransfer)
      .filter((t) => t.nextAt <= now);
  }
  /**
   * Settle a PR's pending reassignment: a retry settles only its own target
   * (`to`); a newer direct reassignment (`to` null) supersedes any pending
   * one, so an older target can never take the Watch back later.
   */
  settleOwnerTransfer(operatorId: string, repository: string, pr: number, to: string | null) {
    const prior = this.ownerTransfer(operatorId, repository, pr);
    if (!prior || (to !== null && prior.to !== to)) return false;
    this.db
      .prepare(
        'DELETE FROM pr_monitor_owner_transfers WHERE operator_id=? AND repository=? AND pr=?',
      )
      .run(operatorId, repository.toLowerCase(), pr);
    return true;
  }
  /** Rebind one row to another chat (moveConversation and transferOwner). */
  private moveRow(
    view: PrMonitorObservation,
    to: string,
    execution: PrMonitorSubscription['execution'],
    now: number,
  ): { autoFixRevoked: boolean } {
    const s = view.subscription;
    const writeAuthority = (authority: PrMonitorAuthority) => {
      const parsed = PrMonitorAuthoritySchema.parse(authority);
      this.db
        .prepare(
          'INSERT INTO pr_monitor_authorities VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
        )
        .run(parsed.id, parsed.subscriptionId, parsed.kind, JSON.stringify(parsed));
      return { id: parsed.id, revision: parsed.revision, expiresAt: parsed.expiresAt };
    };
    const watch = this.authority(s.id, 'pr-watch');
    if (watch && s.watch?.id === watch.id)
      s.watch = writeAuthority({ ...watch, conversationId: to, revision: watch.revision + 1 });
    let autoFixRevoked = false;
    const autoFix = this.authority(s.id, 'pr-auto-fix');
    if (autoFix && s.autoFix?.id === autoFix.id) {
      s.autoFix = writeAuthority({
        ...autoFix,
        conversationId: to,
        revision: autoFix.revision + 1,
        revokedAt: autoFix.revokedAt ?? now,
      });
      autoFixRevoked = autoFix.revokedAt === null;
    }
    s.conversationId = to;
    s.execution = structuredClone(execution);
    s.revision++;
    PrMonitorSubscriptionSchema.parse(s);
    this.db
      .prepare('UPDATE pr_monitor_subscriptions SET conversation_id=?, data=? WHERE id=?')
      .run(to, JSON.stringify(view), s.id);
    this.leases.invalidate(s.id);
    return { autoFixRevoked };
  }
  /**
   * Renew a live Watch under a current login of the same operator, so wakes
   * resume after the login it was issued under ended. The caller proves the
   * Watch's scope still equals its live connection; this owner applies the
   * change atomically and refuses anything else:
   *
   * - same authority id, scope and grant (`grantedBy`, `grantedAt`); a new
   *   authority revision with the new login, so wakes blocked while the old
   *   login was lapsed are collected again (never a new baseline: evidence and
   *   pending events are kept);
   * - a legacy time-boxed (ordinary) Watch is the operator's explicitly bounded
   *   consent: it is converted only with `legacyGrantedBy` (the chat's agent
   *   published or pushed the PR again, which starts a standing Watch on any
   *   new PR since v008), into the standing read-only Watch with no expiry;
   * - a stopped (revoked) Watch, a Stop in progress, a terminal or closed
   *   subscription, or a stale authority revision is left alone (null).
   *
   * A converted Watch the observer parked because its time-boxed authority
   * expired resumes observation.
   */
  rebindWatchOwner(input: {
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedAuthorityRevision: number;
    owner: { id: string; expiresAt: number };
    now: number;
    legacyGrantedBy?: 'agent-publish';
    /** Why, recorded in the durable renewal audit with both logins. */
    reason: PrMonitorRenewalReason;
    trigger: 'tick' | 'agent_activity';
  }): { resumed: boolean; previous: PrMonitorAuthority; next: PrMonitorAuthority } | null {
    return this.db.transaction(() => {
      const view = this.rawFind(input.operatorId, input.conversationId, input.subscriptionId);
      if (!view) return null;
      const s = view.subscription;
      const watch = this.authority(s.id, 'pr-watch');
      if (
        !watch ||
        watch.revision !== input.expectedAuthorityRevision ||
        watch.revokedAt !== null ||
        s.watch?.id !== watch.id ||
        s.watch.revision !== watch.revision ||
        ['removed', 'merged', 'closed'].includes(s.lifecycle) ||
        this.pendingWatchRevocation(s.id) ||
        input.owner.expiresAt <= input.now ||
        (watch.issuer.realm !== 'standing' && !input.legacyGrantedBy)
      )
        return null;
      const issuer: PrMonitorAuthority['issuer'] =
        watch.issuer.realm === 'standing'
          ? {
              ...watch.issuer,
              authSessionId: input.owner.id,
              authExpiresAt: input.owner.expiresAt,
            }
          : {
              realm: 'standing',
              subject: 'pr-owner-chat',
              grantedBy: input.legacyGrantedBy!,
              grantedAt: input.now,
              authSessionId: input.owner.id,
              authExpiresAt: input.owner.expiresAt,
            };
      const next = PrMonitorAuthoritySchema.parse({
        ...watch,
        revision: watch.revision + 1,
        issuer,
        expiresAt: null,
      });
      this.db
        .prepare('UPDATE pr_monitor_authorities SET data=? WHERE id=?')
        .run(JSON.stringify(next), next.id);
      // Durable audit in the same transaction: no renewal without its record.
      const audit: PrMonitorRenewalAudit = {
        kind: 'watch_renewed',
        subscriptionId: s.id,
        conversationId: s.conversationId,
        authorityId: next.id,
        fromRevision: watch.revision,
        toRevision: next.revision,
        reason: input.reason,
        trigger: input.trigger,
        fromIssuer: watch.issuer,
        toIssuer: next.issuer,
        fromExpiresAt: watch.expiresAt,
        scope: next.scope,
      };
      this.db
        .prepare(
          'INSERT INTO pr_monitor_authority_audit (subscription_id, authority_id, at, data) VALUES (?,?,?,?)',
        )
        .run(s.id, next.id, input.now, JSON.stringify(audit));
      s.watch = { id: next.id, revision: next.revision, expiresAt: next.expiresAt };
      let resumed = false;
      if (s.lifecycle === 'unavailable' && view.diagnostic?.code === 'authority_unavailable') {
        s.lifecycle = 'watching';
        s.nextRefreshAt = input.now;
        view.refreshState = 'stale';
        view.diagnostic = null;
        resumed = true;
      }
      s.revision++;
      PrMonitorSubscriptionSchema.parse(s);
      this.save(view);
      this.leases.invalidate(s.id);
      return { resumed, previous: watch, next };
    })();
  }
  /** Durable renewal audit of one subscription's Watch, oldest first. */
  authorityAudit(subscriptionId: string): Array<PrMonitorRenewalAudit & { at: number }> {
    return (
      this.db
        .prepare(
          'SELECT at, data FROM pr_monitor_authority_audit WHERE subscription_id=? ORDER BY seq',
        )
        .all(subscriptionId) as Array<{ at: number; data: string }>
    ).map((row) => ({ ...(JSON.parse(row.data) as PrMonitorRenewalAudit), at: row.at }));
  }
  /**
   * Resume observation of a Watch the observer parked because its connection
   * was unavailable, once its recovery check is due (bounded backoff from
   * `fail`) and the caller has proved the Watch's scope equals the live
   * connection again. `failureCount` is kept, so a connection that fails again
   * backs off further; a complete observation resets it. `activity` (the
   * chat's agent published or pushed the PR again) resumes once regardless of
   * the schedule, including after the automatic retries ran out. Null when
   * nothing qualifies (not parked on the connection, not due, stopped, or
   * terminal).
   */
  resumeParkedConnection(input: {
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    expectedRevision: number;
    now: number;
    activity?: boolean;
  }): true | null {
    return this.db.transaction(() => {
      const view = this.rawFind(input.operatorId, input.conversationId, input.subscriptionId);
      if (!view) return null;
      const s = view.subscription;
      const watch = this.authority(s.id, 'pr-watch');
      if (
        s.revision !== input.expectedRevision ||
        s.lifecycle !== 'unavailable' ||
        view.diagnostic?.code !== 'connection_unavailable' ||
        (!input.activity && !this.parkedConnectionDue(view, input.now)) ||
        !watch ||
        watch.revokedAt !== null ||
        (watch.expiresAt !== null && watch.expiresAt <= input.now) ||
        s.watch?.id !== watch.id ||
        s.watch.revision !== watch.revision ||
        this.pendingWatchRevocation(s.id)
      )
        return null;
      s.lifecycle = 'watching';
      s.nextRefreshAt = input.now;
      view.refreshState = 'stale';
      view.diagnostic = null;
      s.revision++;
      PrMonitorSubscriptionSchema.parse(s);
      this.save(view);
      this.leases.invalidate(s.id);
      return true;
    })();
  }
  /**
   * Whether a Watch parked by a lost connection is due for its recovery check
   * (no read, no write). Due when its scheduled check has passed, or when it
   * has no check scheduled although fail() would schedule one today: a row
   * parked before recovery checks existed (no connection_revision_changed
   * cause and fewer than PR_MONITOR_AUTO_RESUME_LIMIT failures). Its first
   * check then resumes it or schedules the next one, so it is never left
   * unscheduled while automatic retries remain.
   */
  parkedConnectionDue(view: PrMonitorObservation, now: number): boolean {
    const s = view.subscription;
    if (s.lifecycle !== 'unavailable' || view.diagnostic?.code !== 'connection_unavailable')
      return false;
    if (s.nextRefreshAt !== null) return s.nextRefreshAt <= now;
    return (
      view.diagnostic.cause !== PR_MONITOR_CONNECTION_REVISION_CHANGED &&
      view.failureCount < PR_MONITOR_AUTO_RESUME_LIMIT
    );
  }
  /**
   * A parked Watch's recovery check found its connection still unusable: move
   * the check forward by the current backoff (failureCount is unchanged: no
   * GitHub read happened), so the displayed next check is always in the
   * future. A connection changed by more than an added repository gets no
   * next check and records that cause, so the view says Renew cannot resume
   * it. Returns the new next check, or undefined when nothing qualifies.
   */
  deferParkedConnection(input: {
    operatorId: string;
    conversationId: string;
    subscriptionId: string;
    now: number;
    revisionChanged: boolean;
  }): number | null | undefined {
    return this.db.transaction(() => {
      const view = this.rawFind(input.operatorId, input.conversationId, input.subscriptionId);
      const s = view?.subscription;
      if (!view || !s || s.lifecycle !== 'unavailable' || !view.diagnostic) return undefined;
      if (view.diagnostic.code !== 'connection_unavailable') return undefined;
      const next = input.revisionChanged
        ? null
        : input.now + prMonitorFailureBackoff(view.failureCount);
      s.nextRefreshAt = next;
      view.diagnostic = {
        ...view.diagnostic,
        nextRefreshAt: next,
        ...(input.revisionChanged ? { cause: PR_MONITOR_CONNECTION_REVISION_CHANGED } : {}),
      };
      this.save(view);
      return next;
    })();
  }
  /**
   * Chief of Staff seat rotation: the seat's PR subscriptions follow it from
   * the old term chat to the new one, in one transaction.
   *
   * - Watch is read-only wake consent from the same operator login. It moves
   *   with the subscription (new authority revision, same issuer, scope and
   *   expiry) and the subscription binds the new chat's execution.
   * - Auto-fix runs commands in its chat. It is revoked, never carried: the new
   *   term re-enables it through its ordinary consent if it wants it.
   * - Terminal (removed, merged) rows stay as the old term's history. A PR the
   *   new chat already watches, a pending Watch revocation or the per-chat cap
   *   leaves the old row paused and reports why.
   *
   * Idempotent: a repeat finds nothing left to move.
   */
  moveConversation(input: {
    from: string;
    to: string;
    /** Read lazily, only when something moves; a throw rolls everything back. */
    execution: () => PrMonitorSubscription['execution'];
    now: number;
  }): {
    moved: string[];
    autoFixRevoked: string[];
    skipped: Array<{ id: string; reason: string }>;
  } {
    const result = {
      moved: [] as string[],
      autoFixRevoked: [] as string[],
      skipped: [] as Array<{ id: string; reason: string }>,
    };
    if (input.from === input.to) return result;
    return this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT operator_id,id FROM pr_monitor_subscriptions WHERE conversation_id=?')
        .all(input.from) as { operator_id: string; id: string }[];
      let execution: PrMonitorSubscription['execution'] | undefined;
      for (const r of rows) {
        const view = this.raw(r.operator_id, input.from, r.id);
        const s = view.subscription;
        if (s.lifecycle === 'removed' || s.lifecycle === 'merged') continue;
        const duplicate = this.db
          .prepare(
            'SELECT 1 FROM pr_monitor_subscriptions WHERE operator_id=? AND conversation_id=? AND repository_id=? AND pr_node_id=?',
          )
          .get(r.operator_id, input.to, s.github.repositoryId, s.github.prNodeId);
        const reason = duplicate
          ? 'already_watched_in_new_term'
          : this.pendingWatchRevocation(s.id)
            ? 'revocation_pending'
            : holdsSlot(s) &&
                this.slots(r.operator_id, input.to).conversation >= PR_MONITOR_CONVERSATION_CAP
              ? 'subscription_limit'
              : null;
        if (reason) {
          result.skipped.push({ id: s.id, reason });
          // A read-only former term must not keep receiving wakes.
          if (s.lifecycle !== 'paused' || view.outbox || s.nextRefreshAt !== null) {
            s.revision++;
            if (s.lifecycle !== 'closed') s.lifecycle = 'paused';
            s.nextRefreshAt = null;
            s.eligibilityRevision++;
            s.eligibilityDigest = prMonitorDigest([]);
            view.outbox = null;
            view.refreshState = 'blocked';
            this.save(view);
            this.leases.invalidate(s.id);
          }
          continue;
        }
        execution ??= input.execution();
        if (this.moveRow(view, input.to, execution, input.now).autoFixRevoked)
          result.autoFixRevoked.push(s.id);
        result.moved.push(s.id);
      }
      return result;
    })();
  }
}
