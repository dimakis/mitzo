import { Router } from 'express';
import { recentAuthorizationSession } from './connections-router.js';
import { createLogger } from './logger.js';
import type { PrMonitorController } from './pr-monitor-controller.js';

const log = createLogger('pr-monitor-overview');

/** Read-only All pull requests view across the operator's visible chats.
 * Watch, Auto-fix and merge controls remain on the per-conversation routes. */
export function createPrMonitorOverviewRouter(options: {
  monitor?: Pick<PrMonitorController, 'overview'>;
  hasSession(id: string): boolean;
  title(id: string): string | undefined;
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
  return router;
}
