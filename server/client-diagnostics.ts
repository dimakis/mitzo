import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { TRANSPORT_RESET_REASONS } from '@mitzo/protocol';
import { createLogger } from './logger.js';

const log = createLogger('client-diagnostics');

// Boot, error and chat-stream reset beacons from the web/iOS client. They carry
// the bundle build, stack frames and stable reason codes only: never error
// messages, session identifiers, chat content or credentials.
const ClientContext = {
  build: z.object({
    sha: z.string().regex(/^(?:[a-f0-9]{7,40}|unknown)$/),
    builtAt: z.string().max(40),
  }),
  platform: z.enum(['ios', 'android', 'web']),
  route: z.string().regex(/^[a-z0-9-]{0,40}$/),
  uptimeMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
};
const ClientEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('boot'), ...ClientContext }),
  z.object({
    kind: z.literal('error'),
    ...ClientContext,
    source: z.enum(['window_error', 'unhandled_rejection', 'error_boundary', 'boot']),
    errorName: z.string().regex(/^[\w$.]{1,64}$/),
    frames: z.array(z.string().max(300)).max(10).default([]),
  }),
  // A replaced chat stream detaches the sessions it watched; name the reason.
  z.object({
    kind: z.literal('transport_reset'),
    ...ClientContext,
    reason: z.enum(TRANSPORT_RESET_REASONS),
    watchedSessions: z.number().int().nonnegative().max(1000),
  }),
]);

/** Script URLs can carry query parameters; frames keep only file, line and column. */
const withoutQuery = (frame: string) => frame.replace(/\?[^:)\s]*/g, '');

export function createClientDiagnosticsRouter(options: { maxEventsPerMinute?: number } = {}) {
  const limit = options.maxEventsPerMinute ?? 60;
  // One budget per login, so one device's error loop cannot hide another's boot.
  // The window resets every minute, which also bounds the map to recent logins.
  let windowStart = 0;
  const accepted = new Map<string, number>();
  const limited = new Set<string>();
  const router = express.Router();
  router.post('/events', express.json({ limit: '16kb' }), (req, res) => {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      accepted.clear();
      limited.clear();
    }
    const login = String(res.locals.authSession?.id ?? 'unidentified');
    const count = accepted.get(login) ?? 0;
    if (count >= limit) {
      if (!limited.has(login)) {
        limited.add(login);
        log.warn('Client diagnostics rate limited', { code: 'client_diagnostics_rate_limited' });
      }
      res.sendStatus(429);
      return;
    }
    const parsed = ClientEvent.safeParse(req.body);
    if (!parsed.success) {
      res.sendStatus(400);
      return;
    }
    accepted.set(login, count + 1);
    const event = parsed.data;
    const context = {
      clientBuild: event.build.sha,
      clientBuiltAt: event.build.builtAt,
      platform: event.platform,
      route: event.route,
      uptimeMs: event.uptimeMs,
    };
    if (event.kind === 'boot') log.info('Client booted', { code: 'client_boot', ...context });
    else if (event.kind === 'transport_reset')
      log.info('Client chat stream reset', {
        code: 'client_transport_reset',
        reason: event.reason,
        watchedSessions: event.watchedSessions,
        ...context,
      });
    else
      log.warn('Client error reported', {
        code: 'client_error_reported',
        source: event.source,
        errorName: event.errorName,
        frames: event.frames.map(withoutQuery),
        ...context,
      });
    res.sendStatus(204);
  });
  const bodyErrors: ErrorRequestHandler = (error: { status?: number }, _req, res, _next) => {
    res.sendStatus(error.status === 413 ? 413 : 400);
  };
  router.use(bodyErrors);
  return router;
}
