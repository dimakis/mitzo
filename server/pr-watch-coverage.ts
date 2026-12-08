import { randomUUID } from 'node:crypto';
import type { PrWatchCoverageRequest } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import { createLogger } from './logger.js';
import type { PrWatchRepositoryCoverage } from './pr-monitor-controller.js';

const log = createLogger('pr-watch-coverage');

/** How long an approval card stays actionable. The chat usually ends its turn
 * after pushing, so the operator may answer much later than a tool approval. */
export const PR_WATCH_COVERAGE_TTL_MS = 24 * 3_600_000;

export class PrWatchCoverageError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

type Resolution = 'allowed' | 'denied' | 'expired';
export type PrWatchCoveragePorts = {
  store: Pick<EventStore['prWatchCoverage'], 'get' | 'find' | 'list' | 'put'>;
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
 */
export function createPrWatchCoverage(ports: PrWatchCoveragePorts) {
  const now = ports.now ?? Date.now;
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
  /** Settle a pending request; false when another writer settled it first. */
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
    if (request?.state !== 'pending' || now() < request.expiresAt) return request;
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
  return {
    /** Raise (at most) one approval card for an uncovered repository. Returns
     * the retained request, or undefined when one approval cannot fix the
     * repository's coverage (no or several connections; reported by PrStatus). */
    request(input: {
      conversationId: string;
      repository: string;
      headSha: string;
    }): PrWatchCoverageRequest | undefined {
      const current = expireIfDue(ports.store.get(input.repository));
      // One card per repository: a pending or declined request is the answer
      // until it is settled. After expiry or failure only a new push asks again.
      if (current?.state === 'pending' || current?.state === 'declined') return current;
      if (current && current.headSha === input.headSha) return current;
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
        state: 'pending',
        failure: null,
        requestedAt: at,
        expiresAt: at + PR_WATCH_COVERAGE_TTL_MS,
        decidedAt: null,
      };
      if (!ports.store.put(next, current ? { id: current.id, state: current.state } : null))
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
    /** Operator approval: extend the connection fixed at request time by this
     * one repository, then look its branches up again at once. */
    async approve(input: {
      id: string;
      signal: AbortSignal;
      assertAuthorized(): void;
    }): Promise<PrWatchCoverageRequest> {
      input.assertAuthorized();
      const request = expireIfDue(ports.store.find(input.id));
      if (!request) throw new PrWatchCoverageError('coverage_request_not_found');
      if (request.state === 'expired') throw new PrWatchCoverageError('coverage_request_expired');
      if (request.state !== 'pending')
        throw new PrWatchCoverageError('coverage_request_not_pending');
      const coverage = ports.coverage(request.conversationId, request.repository);
      const fail = (code: string) => {
        settle(request, 'failed', code);
        log.warn('PR Watch approval could not extend the read-only connection', {
          stage: 'coverage',
          code,
          requestId: request.id,
          repository: request.repository,
        });
        return new PrWatchCoverageError(code);
      };
      if (coverage?.state === 'covered') {
        // Added meanwhile (for example in Connections): nothing to change.
        const approved = settle(request, 'approved');
        ports.covered(request.repository);
        return approved ?? ports.store.find(request.id)!;
      }
      if (coverage?.state !== 'repository_not_in_connection_scope')
        throw fail(coverage?.state ?? 'conversation_unavailable');
      // The operator reviewed this connection; never extend a different one.
      if (coverage.connectionId !== request.connectionId) throw fail('connection_changed');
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
      }
      const approved = settle(request, 'approved');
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
      const request = expireIfDue(ports.store.find(input.id));
      if (!request) throw new PrWatchCoverageError('coverage_request_not_found');
      if (request.state !== 'pending')
        throw new PrWatchCoverageError('coverage_request_not_pending');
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
    /** A lookup succeeded for this repository: a request still pending was
     * satisfied elsewhere (for example the operator added it in Connections). */
    satisfied(repository: string) {
      const request = ports.store.get(repository);
      if (request?.state === 'pending') settle(request, 'approved');
    },
    /** Expire overdue cards (visible in PrStatus, the card and the log). */
    sweep() {
      for (const request of ports.store.list()) expireIfDue(request);
    },
    forRepository: (repository: string) => expireIfDue(ports.store.get(repository)),
    list: () => ports.store.list().map((request) => expireIfDue(request)!),
  };
}
export type PrWatchCoverage = ReturnType<typeof createPrWatchCoverage>;
