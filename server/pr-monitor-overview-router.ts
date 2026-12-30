import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import {
  recentAuthorizationExpiry,
  recentAuthorizationSession,
  requireRecentConnectionAuthorization,
  requireSameOriginJson,
} from './connections-router.js';
import type { AuthSession } from './interactive-auth-core.js';
import { createLogger } from './logger.js';
import type { PrMonitorController } from './pr-monitor-controller.js';
import { PrWatchCoverageError, type PrWatchCoverage } from './pr-watch-coverage.js';

const log = createLogger('pr-monitor-overview');
const COVERAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COVERAGE_REFUSALS: Record<string, { status: number; error: string }> = {
  coverage_request_not_found: { status: 404, error: 'This approval no longer exists.' },
  coverage_request_not_pending: {
    status: 409,
    error: 'This approval was already decided. Refresh to see its outcome.',
  },
  coverage_request_expired: {
    status: 410,
    error:
      'This approval expired. A new push raises a fresh card, or add the repository in Connections.',
  },
  coverage_extend_failed: {
    status: 409,
    error:
      'The read-only GitHub connection could not be extended now (it may be changing). Try again shortly, or add the repository in Connections.',
  },
  connection_changed: {
    status: 409,
    error: 'The read-only GitHub connection changed after this card was raised. Check Connections.',
  },
  connection_unavailable: {
    status: 409,
    error: 'No read-only GitHub connection is assigned to this chat account. Check Connections.',
  },
  connection_ambiguous: {
    status: 409,
    error:
      'Several read-only GitHub connections qualify. Leave exactly one assigned in Connections.',
  },
  coverage_request_busy: {
    status: 409,
    error: 'This approval is being applied. Refresh in a moment to see its outcome.',
  },
  conversation_unavailable: {
    status: 409,
    error:
      'The chat that pushed this repository has no available account right now. The card stays pending; reopen that chat and try again.',
  },
  reauthorization_required: {
    status: 403,
    error: 'Confirm your identity again, then approve.',
  },
};
const DecisionBody = z.strictObject({ csrf: z.string().min(1).max(200).optional() });

/** Read-only All pull requests view across the operator's visible chats, plus
 * the PR Watch repository approval cards. Watch, Auto-fix and merge controls
 * remain on the per-conversation routes. */
export function createPrMonitorOverviewRouter(options: {
  monitor?: Pick<PrMonitorController, 'overview'> & {
    assertOperator?(auth: AuthSession): void;
  };
  coverage?: Pick<PrWatchCoverage, 'list' | 'approve' | 'decline'>;
  hasSession(id: string): boolean;
  title(id: string): string | undefined;
  /** Whether this login is still the current interactive operator login. */
  isLoginCurrent?(auth: AuthSession): boolean;
}) {
  const router = Router();
  router.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    if (!options.monitor) return res.status(503).json({ code: 'pr_watch_unavailable' });
    try {
      const overview = options.monitor.overview(auth, options.hasSession);
      return res.json({
        observedAt: Date.now(),
        truncated: overview.truncated,
        items: overview.items.map((item) => ({
          ...item,
          conversationTitle: options.title(item.conversationId) ?? null,
        })),
      });
    } catch (cause) {
      log.warn('PR overview could not be read', {
        stage: 'read',
        code: 'pr_overview_unavailable',
        cause: cause instanceof Error ? cause.message : 'unknown',
      });
      return res.status(409).json({
        code: 'pr_overview_unavailable',
        error: 'Pull requests could not be read. Sign in again and refresh.',
      });
    }
  });
  // Repository approval cards: what PR Watch asks the operator to let it read.
  router.get('/coverage', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    if (!options.coverage || !options.monitor?.assertOperator)
      return res.status(503).json({ code: 'pr_watch_unavailable' });
    try {
      options.monitor.assertOperator(auth);
      return res.json({
        observedAt: Date.now(),
        requests: options.coverage
          .list()
          .filter((r) => options.hasSession(r.conversationId))
          .map((r) => ({ ...r, conversationTitle: options.title(r.conversationId) ?? null })),
      });
    } catch (cause) {
      log.warn('PR Watch approvals could not be read', {
        stage: 'read',
        code: 'pr_watch_coverage_unavailable',
        cause: cause instanceof Error ? cause.message.slice(0, 120) : 'unknown',
      });
      return res.status(409).json({
        code: 'pr_watch_coverage_unavailable',
        error: 'PR Watch approvals could not be read. Sign in again and refresh.',
      });
    }
  });
  const decide = rateLimit({
    windowMs: 60000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });
  router.post<{ id: string; decision: string }>(
    '/coverage/:id/:decision',
    decide,
    requireSameOriginJson,
    express.json({ limit: '2kb' }),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const auth = recentAuthorizationSession(res);
      if (!auth) return;
      const { id, decision } = req.params;
      if (!COVERAGE_ID.test(id) || (decision !== 'approve' && decision !== 'decline'))
        return res.status(404).json({ code: 'not_found' });
      if (req.get('X-Mitzo-Access-Intent') !== 'manage-grants')
        return res.status(403).json({ error: 'Use the PR Watch approval card to decide' });
      const assertOperator = options.monitor?.assertOperator;
      if (!options.coverage || !assertOperator)
        return res.status(503).json({ code: 'pr_watch_unavailable' });
      // Approving widens the read-only connection's repository scope: the same
      // recent reauthorization step-up as Connections' own scope change, checked
      // again inside the mutation. Declining changes nothing and needs none.
      const body = DecisionBody.safeParse(req.body ?? {});
      if (!body.success) return res.status(400).json({ code: 'invalid_decision' });
      const csrf = body.data.csrf ?? '';
      if (decision === 'approve' && !requireRecentConnectionAuthorization(res, csrf)) return;
      const assertAuthorized = () => {
        assertOperator(auth);
        if (options.isLoginCurrent && !options.isLoginCurrent(auth))
          throw Error('authority_unavailable');
        if (decision === 'approve') {
          const expiry = recentAuthorizationExpiry(res, csrf);
          if (!expiry || expiry <= Date.now()) throw Error('reauthorization_required');
        }
      };
      const controller = new AbortController();
      const abort = () => controller.abort();
      const responseClosed = () => {
        if (!res.writableEnded) abort();
      };
      req.once('aborted', abort);
      res.once('close', responseClosed);
      const timeout = setTimeout(abort, 30_000);
      try {
        const request =
          decision === 'approve'
            ? await options.coverage.approve({ id, signal: controller.signal, assertAuthorized })
            : options.coverage.decline({ id, assertAuthorized });
        return res.json({ request });
      } catch (error) {
        const code =
          error instanceof PrWatchCoverageError
            ? error.code
            : error instanceof Error &&
                ['authority_unavailable', 'reauthorization_required'].includes(error.message)
              ? error.message
              : 'pr_watch_coverage_failed';
        const refusal = COVERAGE_REFUSALS[code] ?? {
          status: code === 'authority_unavailable' ? 401 : 500,
          error:
            code === 'authority_unavailable'
              ? 'Sign in again, then decide.'
              : 'The decision was not recorded. Refresh and try again.',
        };
        log.warn('PR Watch approval decision refused', {
          stage: 'coverage',
          code,
          decision,
          requestId: id,
        });
        return res.status(refusal.status).json({ code, error: refusal.error });
      } finally {
        clearTimeout(timeout);
        req.removeListener('aborted', abort);
        res.removeListener('close', responseClosed);
      }
    },
  );
  return router;
}
