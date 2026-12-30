import { randomUUID } from 'node:crypto';
import type { PrWatchCoverageRequest } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import { createLogger } from './logger.js';
import type { PrWatchRepositoryCoverage } from './pr-monitor-controller.js';

const log = createLogger('pr-watch-coverage');

/** How long an approval card stays actionable. The chat usually ends its turn
 * after pushing, so the operator may answer much later than a tool approval. */
export const PR_WATCH_COVERAGE_TTL_MS = 24 * 3_600_000;
/** How long a declined, expired or failed outcome stays listed. */
export const PR_WATCH_COVERAGE_RETENTION_MS = 7 * 24 * 3_600_000;

export class PrWatchCoverageError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

type Resolution = 'allowed' | 'denied' | 'expired';
export type PrWatchCoveragePorts = {
  store: Pick<EventStore['prWatchCoverage'], 'get' | 'find' | 'list' | 'put' | 'retire'>;
  /** Current coverage of the repository for the requesting chat's account. */
  coverage(conversationId: string, repository: string): PrWatchRepositoryCoverage | undefined;
  /** Add exactly this repository to this read-only connection (audited,
   * additive; no credential, identity or network policy change). */
  extend(input: {
    connectionId: string;
    connectionRevision: number;
    repository: string;
    signal: AbortSignal;
    assertAuthorized(): void;
  }): Promise<void>;
  /** The approval card's notification lifecycle (Needs you / push). */
  notify?: {
    requested(request: PrWatchCoverageRequest): void;
    resolved(request: PrWatchCoverageRequest, resolution: Resolution): void;
  };
  /** Coverage now exists: look the repository's pushed branches up again now. */
  covered(repository: string): void;
  now?(): number;
};

/**
 * One operator decision per uncovered repository. Branch discovery raises a
 * request when a chat pushed a branch to a repository that the single
 * read-only GitHub connection does not list; the operator approves (scope
 * extended, discovery retried at once), declines, or lets it expire. Each
 * outcome is retained, logged and reported by PrStatus: nothing fails silently.
 * A settled outcome is retired once the repository is covered (for example
 * added in Connections) and is listed for at most PR_WATCH_COVERAGE_RETENTION_MS.
 */
export function createPrWatchCoverage(ports: PrWatchCoveragePorts) {
  const now = ports.now ?? Date.now;
  /** Requests whose approval is extending the connection right now. */
  const inFlight = new Set<string>();
  const notify = (request: PrWatchCoverageRequest, resolution: Resolution) => {
    try {
      ports.notify?.resolved(request, resolution);
    } catch (error) {
      log.warn('PR Watch coverage notice could not be resolved', {
        stage: 'notify',
        code: 'pr_watch_coverage_notice_failed',
        requestId: request.id,
        cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
      });
    }
  };
  /** Settle a pending request; undefined when another writer settled it first. */
  const settle = (
    current: PrWatchCoverageRequest,
    state: 'approved' | 'declined' | 'expired' | 'failed',
    failure: string | null = null,
  ) => {
    const next = { ...current, state, failure, decidedAt: now() };
    if (!ports.store.put(next, { id: current.id, state: current.state })) return undefined;
    notify(next, state === 'approved' ? 'allowed' : state === 'expired' ? 'expired' : 'denied');
    return next;
  };
  const expireIfDue = (request: PrWatchCoverageRequest | undefined) => {
    if (request?.state !== 'pending' || now() < request.expiresAt || inFlight.has(request.id))
      return request;
    const expired = settle(request, 'expired');
    if (expired)
      log.warn('PR Watch approval expired without a decision', {
        stage: 'coverage',
        code: 'pr_watch_coverage_expired',
        requestId: request.id,
        conversationId: request.conversationId,
        repository: request.repository,
      });
    return expired ?? ports.store.find(request.id);
  };
  /** A settled card that no longer describes the truth (the repository is now
   * covered) or has aged out is removed; returns whether it is still shown. */
  const current = (request: PrWatchCoverageRequest | undefined) => {
    const live = expireIfDue(request);
    if (!live || live.state === 'pending') return live;
    const aged =
      live.decidedAt !== null && now() - live.decidedAt >= PR_WATCH_COVERAGE_RETENTION_MS;
    let covered = false;
    if (!aged && live.state !== 'approved')
      try {
        covered = ports.coverage(live.conversationId, live.repository)?.state === 'covered';
      } catch {
        // A connection change in progress: keep the outcome until it is known.
      }
    if ((aged || covered) && ports.store.retire({ id: live.id, state: live.state })) {
      log.info('PR Watch approval outcome retired', {
        stage: 'coverage',
        code: covered ? 'pr_watch_coverage_superseded' : 'pr_watch_coverage_aged_out',
        requestId: live.id,
        repository: live.repository,
        state: live.state,
      });
      return undefined;
    }
    return live;
  };
  const pendingFor = (id: string) => {
    const request = expireIfDue(ports.store.find(id));
    if (!request) throw new PrWatchCoverageError('coverage_request_not_found');
    if (request.state === 'expired') throw new PrWatchCoverageError('coverage_request_expired');
    if (request.state !== 'pending') throw new PrWatchCoverageError('coverage_request_not_pending');
    if (inFlight.has(id)) throw new PrWatchCoverageError('coverage_request_busy');
    return request;
  };
  return {
    /** Raise (at most) one approval card for an uncovered repository. Returns
     * the retained request, or undefined when one approval cannot fix the
     * repository's coverage (no or several connections; reported by PrStatus). */
    request(input: {
      conversationId: string;
      repository: string;
      headSha: string;
    }): PrWatchCoverageRequest | undefined {
      const existing = expireIfDue(ports.store.get(input.repository));
      // One card per repository: a pending or declined request is the answer
      // until it is settled. After expiry or failure only a new push asks again.
      if (existing?.state === 'pending' || existing?.state === 'declined') return existing;
      if (existing && existing.headSha === input.headSha) return existing;
      const coverage = ports.coverage(input.conversationId, input.repository);
      if (coverage?.state !== 'repository_not_in_connection_scope') return undefined;
      const at = now();
      const next: PrWatchCoverageRequest = {
        version: 1,
        id: randomUUID(),
        repository: input.repository,
        conversationId: input.conversationId,
        headSha: input.headSha,
        connectionId: coverage.connectionId,
        connectionRevision: coverage.connectionRevision,
        connectionLabel: coverage.connectionLabel.slice(0, 200),
        connectionIdentity: coverage.connectionIdentity.slice(0, 200),
        state: 'pending',
        failure: null,
        requestedAt: at,
        expiresAt: at + PR_WATCH_COVERAGE_TTL_MS,
        decidedAt: null,
      };
      if (!ports.store.put(next, existing ? { id: existing.id, state: existing.state } : null))
        return ports.store.get(input.repository);
      log.warn('PR Watch needs one operator approval to read a repository', {
        stage: 'coverage',
        code: 'pr_watch_coverage_requested',
        requestId: next.id,
        conversationId: next.conversationId,
        repository: next.repository,
        connectionId: next.connectionId,
      });
      try {
        ports.notify?.requested(next);
      } catch (error) {
        // The retained request is still listed in All pull requests and PrStatus.
        log.error('PR Watch approval card notice could not be published', {
          stage: 'notify',
          code: 'pr_watch_coverage_notice_failed',
          requestId: next.id,
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
        });
      }
      return next;
    },
    /** Operator approval: extend exactly the connection the card names (same
     * id, verified identity and label as reviewed) by this one repository,
     * then look its branches up again at once. */
    async approve(input: {
      id: string;
      signal: AbortSignal;
      assertAuthorized(): void;
    }): Promise<PrWatchCoverageRequest> {
      input.assertAuthorized();
      const request = pendingFor(input.id);
      const refuse = (code: string, definitive: boolean) => {
        // Definitive: the reviewed connection no longer exists as reviewed, so
        // the card can never be applied. Otherwise it stays pending to retry.
        if (definitive) settle(request, 'failed', code);
        log.warn('PR Watch approval could not extend the read-only connection', {
          stage: 'coverage',
          code,
          requestId: request.id,
          repository: request.repository,
          cardFailed: definitive,
        });
        return new PrWatchCoverageError(code);
      };
      const coverage = ports.coverage(request.conversationId, request.repository);
      if (coverage?.state === 'covered') {
        // Added meanwhile (for example in Connections): nothing to change.
        const approved = settle(request, 'approved');
        log.info('PR Watch approval settled: repository already readable', {
          stage: 'coverage',
          code: 'pr_watch_coverage_already_covered',
          requestId: request.id,
          conversationId: request.conversationId,
          repository: request.repository,
          connectionId: coverage.connectionId,
        });
        ports.covered(request.repository);
        return approved ?? ports.store.find(request.id)!;
      }
      if (!coverage) throw refuse('conversation_unavailable', false);
      if (coverage.state !== 'repository_not_in_connection_scope')
        throw refuse(coverage.state, false);
      // The operator reviewed this connection; never extend a different one,
      // nor the same one after its identity or name changed.
      if (
        coverage.connectionId !== request.connectionId ||
        coverage.connectionIdentity !== request.connectionIdentity ||
        coverage.connectionLabel.slice(0, 200) !== request.connectionLabel
      )
        throw refuse('connection_changed', true);
      inFlight.add(request.id);
      try {
        await ports.extend({
          connectionId: coverage.connectionId,
          connectionRevision: coverage.connectionRevision,
          repository: request.repository,
          signal: input.signal,
          assertAuthorized: input.assertAuthorized,
        });
      } catch (error) {
        // Transient (busy connection, authority lapse, abort): the card stays
        // pending and the operator sees the refusal and can retry.
        log.warn('PR Watch approval was not applied', {
          stage: 'coverage',
          code: 'pr_watch_coverage_extend_failed',
          requestId: request.id,
          repository: request.repository,
          cause: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
        });
        throw new PrWatchCoverageError('coverage_extend_failed');
      } finally {
        inFlight.delete(request.id);
      }
      // Decline and expiry are refused while the extension runs, so the card
      // is still pending here: the scope and the card never disagree.
      const approved = settle(request, 'approved');
      if (!approved)
        log.error('PR Watch approval applied but its card changed meanwhile', {
          stage: 'coverage',
          code: 'pr_watch_coverage_settle_conflict',
          requestId: request.id,
          repository: request.repository,
        });
      log.info('PR Watch read scope extended by operator approval', {
        stage: 'coverage',
        code: 'pr_watch_coverage_approved',
        requestId: request.id,
        conversationId: request.conversationId,
        repository: request.repository,
        connectionId: request.connectionId,
      });
      ports.covered(request.repository);
      return approved ?? ports.store.find(request.id)!;
    },
    decline(input: { id: string; assertAuthorized(): void }): PrWatchCoverageRequest {
      input.assertAuthorized();
      const request = pendingFor(input.id);
      const declined = settle(request, 'declined');
      if (!declined) throw new PrWatchCoverageError('coverage_request_not_pending');
      log.info('PR Watch approval declined', {
        stage: 'coverage',
        code: 'pr_watch_coverage_declined',
        requestId: request.id,
        repository: request.repository,
      });
      return declined;
    },
    /** A lookup for this repository succeeded, so it is covered: a pending card
     * was satisfied elsewhere (approved), and a settled outcome is obsolete. */
    satisfied(repository: string) {
      const request = ports.store.get(repository);
      if (!request || inFlight.has(request.id)) return;
      if (request.state === 'pending') settle(request, 'approved');
      else if (request.state !== 'approved') current(request);
    },
    /** Expire overdue cards and retire obsolete outcomes. */
    sweep() {
      for (const request of ports.store.list()) current(request);
    },
    forRepository: (repository: string) => current(ports.store.get(repository)),
    list: () =>
      ports.store
        .list()
        .map((request) => current(request))
        .filter((request): request is PrWatchCoverageRequest => Boolean(request)),
  };
}
export type PrWatchCoverage = ReturnType<typeof createPrWatchCoverage>;
