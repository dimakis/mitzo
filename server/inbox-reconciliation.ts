import type { RequestHandler } from 'express';
import { errorDiagnostic, type NotificationCenter } from './notification-center.js';
import { createLogger } from './logger.js';
import { withSpanAsync } from './tracing.js';

const log = createLogger('inbox');

/** Express 4 needs an explicit rejection boundary. Never serve a partial feed
 * or expose a filesystem exception when current reconciliation is unavailable. */
export function reconcileInbox(center: NotificationCenter): RequestHandler {
  return (req, res, next) => {
    void withSpanAsync('inbox.refresh', {}, () => center.refreshInbox()).then(
      () => next(),
      (error: unknown) => {
        log.warn('Inbox refresh failed', {
          stage: 'inbox_refresh',
          code: 'inbox_refresh_failed',
          // The mount path only: record IDs embed source filenames.
          route: req.baseUrl,
          method: req.method,
          ...errorDiagnostic(error),
        });
        res.status(503).json({ error: 'Inbox temporarily unavailable' });
      },
    );
  };
}
