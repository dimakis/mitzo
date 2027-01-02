import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { PR_MONITOR_CONVERSATION_CAP, PR_MONITOR_OPERATOR_CAP } from '@mitzo/protocol';
import { PrMonitorRegisterSchema, type PrMonitorController } from './pr-monitor-controller.js';
import { createLogger } from './logger.js';
import { recentAuthorizationSession, requireSameOriginJson } from './connections-router.js';
import { z } from 'zod';
/** v008: reading PR status needs no approval. Start/resume and Stop take the
 * same body: no passphrase capability, duration or reviewed scope. */
const watchChange = z.strictObject({
  requestId: z.string().min(1).max(200),
  expectedRevision: z.number().int().positive(),
  expectedAuthorityRevision: z.number().int().nonnegative(),
});
const watchRevoke = watchChange;
/** Why a Watch start or Renew was refused, by stable cause, for the operator. */
const WATCH_START_REFUSALS: Record<string, string> = {
  revision_conflict: 'This PR changed since the page loaded. Refresh it and try again.',
  revocation_pending: 'A Stop for this Watch is still finishing. Try again once it completes.',
  scope_changed:
    'The GitHub connection changed since this Watch started. Review it in Connections.',
  connection_unavailable:
    'The GitHub connection is unavailable or no longer covers this repository. Check Connections.',
  connection_busy: 'The GitHub connection is changing. Try again in a minute.',
  conversation_unavailable: 'This chat’s account or runtime changed. Refresh the chat.',
  subscription_unavailable: 'This PR is merged or its Watch was removed, so it cannot be watched.',
  authority_unavailable: 'Watch is unavailable on this server right now.',
  subscription_limit: `No Watch is free: ${PR_MONITOR_OPERATOR_CAP} can run in total and ${PR_MONITOR_CONVERSATION_CAP} in one chat. Stop one you no longer need in All pull requests, then try again.`,
};
const log = createLogger('session-capability-router');
import {
  CreateSessionCapabilityGrant,
  type SessionCapabilityGrants,
  type SessionCapabilityInventory,
} from './session-capability-grants.js';

/** Interactive operator route only. Internal tool credentials cannot create
 * grants. The custom header forces a browser preflight on cross-origin writes. */
export function createSessionCapabilityRouter(options: {
  grants: SessionCapabilityGrants;
  monitor?: PrMonitorController;
  hasSession(id: string): boolean;
  title?(id: string): string | undefined;
}) {
  const router = Router({ mergeParams: true });
  // Start/stop needs no reauthorisation, and each start resets the baseline
  // (an immediate GitHub read), so bound churn the way registration is bounded.
  const watchChangeLimit = rateLimit({
    windowMs: 60000,
    limit: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    const id = req.params.id;
    if (typeof id !== 'string' || !options.hasSession(id))
      return res.status(404).json({ error: 'Conversation not found' });
    if (req.method !== 'GET' && req.get('X-Mitzo-Access-Intent') !== 'manage-grants')
      return res.status(403).json({ error: 'Use the Access controls to change grants' });
    // Retained status and revocation depend on current interactive operator
    // authentication, not on a running conversation or available account.
    if (
      (req.method === 'GET' && req.path === '/pr-monitor') ||
      (req.method === 'POST' && /^\/pr-watch\/[a-f0-9-]+\/revoke$/.test(req.path))
    ) {
      next();
      return;
    }
    try {
      options.grants.list(auth.id, id);
    } catch (error) {
      log.warn('Access change refused: live access for this login is unavailable', {
        stage: 'access',
        code: 'live_access_unavailable',
        errorName: error instanceof Error ? error.constructor.name : typeof error,
        method: req.method,
        path: req.path,
        conversationId: id,
      });
      return res.status(409).json({
        code: 'live_access_unavailable',
        error:
          'Live access for this login is unavailable. Reconnect the conversation and refresh Access.',
      });
    }
    next();
  });
  router.get<{ id: string }>('/pr-monitor', (req, res) => {
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    if (!options.monitor) return res.status(503).json({ code: 'pr_watch_unavailable' });
    try {
      const id = req.params.id as string;
      return res.json({
        ...options.monitor.context(auth, id),
        subscriptions: options.monitor.list(auth, id),
      });
    } catch {
      return res.status(409).json({
        code: 'pr_observation_unavailable',
        error: 'Refresh the conversation and its account before managing Watch.',
      });
    }
  });
  router.post(
    '/pr-monitor',
    rateLimit({ windowMs: 60000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false }),
    requireSameOriginJson,
    async (req, res) => {
      const auth = recentAuthorizationSession(res);
      if (!auth) return;
      if (!options.monitor) return res.status(503).json({ code: 'pr_watch_unavailable' });
      // Registration starts standing read-only Watch at once; it needs the
      // Access session, same-origin JSON and the manage intent, not a passphrase.
      const parsed = PrMonitorRegisterSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ code: 'invalid_watch_request' });
      try {
        return res
          .status(201)
          .json(await options.monitor.register(auth, req.params.id as string, parsed.data));
      } catch (error) {
        // Retrying the same request cannot help until a Watch ends, so this is
        // a named refusal, not an unconfirmed registration.
        if (error instanceof Error && error.message === 'subscription_limit') {
          log.warn('PR registration refused: no Watch is free', {
            stage: 'register',
            code: 'subscription_limit',
            conversationId: req.params.id,
          });
          return res.status(409).json({
            code: 'watch_scope_changed',
            cause: 'subscription_limit',
            error: WATCH_START_REFUSALS.subscription_limit,
          });
        }
        const quotaBlocked =
          error instanceof Error &&
          ['quota_delayed', 'quota_retention_limit'].includes(error.message);
        log.warn('PR registration could not retain verified scope', {
          stage: 'register',
          code: quotaBlocked ? error.message : 'pr_registration_unavailable',
          conversationId: req.params.id,
        });
        return res.status(409).json({
          code: 'pr_registration_unavailable',
          error: quotaBlocked
            ? 'GitHub reads are temporarily blocked by shared quota or retained reservation capacity. Wait for backoff, then retry the same registration request.'
            : 'Registration was not confirmed. Refresh account/repository access and retry the same request.',
        });
      }
    },
  );
  router.get<{ id: string }>('/', (req, res) => {
    const id = req.params.id as string;
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    res.json({
      sessionId: id,
      observedAt: Date.now(),
      grants: options.grants.list(auth.id, id),
      sessions: options.grants
        .candidates(auth.id)
        .filter((s) => options.hasSession(s.sessionId))
        .map((s) => ({ ...s, title: options.title?.(s.sessionId) ?? s.sessionId })),
      automaticReview: {
        state: 'unavailable',
        reason:
          'Automatic approval review needs a verified reviewer model, account and billing route. Human review handles remaining requests.',
      },
    } satisfies SessionCapabilityInventory);
  });
  router.post<{ id: string; subscriptionId: string }>(
    '/pr-watch/:subscriptionId',
    watchChangeLimit,
    (req, res) => {
      if (!options.grants.prWatchAvailable)
        return res.status(503).json({
          code: 'pr_watch_unavailable',
          error: 'Durable Watch consent and authenticated connection adapters are not installed.',
        });
      return requireSameOriginJson(req, res, () => {
        const auth = recentAuthorizationSession(res);
        if (!auth) return;
        const parsed = watchChange.safeParse(req.body);
        if (!parsed.success || !z.uuid().safeParse(req.params.subscriptionId).success)
          return res.status(400).json({ code: 'invalid_watch_request' });
        // Start and Renew change the subscription only: no GitHub read happens
        // here, so the reply is prompt; the observation refreshes on its own
        // shared schedule (and waits out a quota or rate-limit backoff).
        try {
          const authority = options.grants.startPrWatch(auth, {
            ...parsed.data,
            conversationId: req.params.id as string,
            subscriptionId: req.params.subscriptionId as string,
            grantedBy: 'operator',
          });
          log.info('Standing Watch start confirmed', {
            stage: 'start',
            code: 'watch_start_confirmed',
            conversationId: req.params.id,
            subscriptionId: req.params.subscriptionId,
            authorityRevision: authority.revision,
          });
          return res.status(201).json(authority);
        } catch (error) {
          if (error instanceof Error && error.message === 'owner_login_unavailable')
            return res.status(403).json({
              code: 'watch_login_unavailable',
              error: 'Sign in again to start Watch.',
            });
          // Name the actual refusal (scope_changed, revocation_pending,
          // revision_conflict, ...) instead of reporting every failure as a
          // scope change; only a stable code-shaped message is logged.
          const cause =
            error instanceof Error && /^[a-z_]{1,64}$/.test(error.message)
              ? error.message
              : 'unclassified';
          log.warn('Standing Watch start was not confirmed', {
            stage: 'start',
            code: 'watch_scope_changed',
            cause,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
            conversationId: req.params.id,
            subscriptionId: req.params.subscriptionId,
          });
          return res.status(409).json({
            code: 'watch_scope_changed',
            cause,
            error: WATCH_START_REFUSALS[cause] ?? 'Refresh the selected PR and try Watch again.',
          });
        }
      });
    },
  );
  router.post(
    '/pr-watch/:subscriptionId/revoke',
    watchChangeLimit,
    requireSameOriginJson,
    (req, res) => {
      const auth = recentAuthorizationSession(res);
      if (!auth) return;
      if (!options.grants.prWatchAvailable)
        return res.status(503).json({ code: 'pr_watch_unavailable' });
      const parsed = watchRevoke.safeParse(req.body);
      if (!parsed.success || !z.uuid().safeParse(req.params.subscriptionId).success)
        return res.status(400).json({ code: 'invalid_watch_request' });
      try {
        return res.json(
          options.grants.revokePrWatch(auth, {
            ...parsed.data,
            conversationId: req.params.id as string,
            subscriptionId: req.params.subscriptionId as string,
          }),
        );
      } catch {
        return res.status(409).json({
          code: 'watch_revoke_unconfirmed',
          error: 'Watch revocation was not confirmed. Refresh and retry the same request.',
        });
      }
    },
  );
  router.post<{ id: string }>('/', (req, res) => {
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    const parsed = CreateSessionCapabilityGrant.safeParse(req.body);
    if (
      !parsed.success ||
      !parsed.data.expectedContexts ||
      !parsed.data.sessionIds.includes(req.params.id as string) ||
      parsed.data.sessionIds.some((id) => !options.hasSession(id))
    )
      return res.status(400).json({
        error:
          'Select this conversation, the capability, duration and any other visible conversations explicitly',
      });
    try {
      return res.status(201).json(options.grants.create(auth.id, parsed.data));
    } catch {
      return res.status(409).json({
        error:
          'Access changed or a selected folder is protected. Refresh Access and check the selected conversations and folders.',
      });
    }
  });
  router.delete<{ id: string; grantId: string }>('/:grantId', async (req, res) => {
    const auth = recentAuthorizationSession(res);
    if (!auth) return;
    try {
      await options.grants.revoke(auth.id, req.params.id as string, req.params.grantId as string);
      return res.sendStatus(204);
    } catch {
      return res.status(409).json({
        error:
          'Grant revoked or unavailable. Refresh Access; a running command may need to be stopped.',
      });
    }
  });
  return router;
}
