import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { z } from 'zod';
import { TRANSPORT_RESET_REASONS } from '@mitzo/protocol';
import { createLogger } from './logger.js';

const log = createLogger('client-diagnostics');

/** Response header naming the frontend bundle this server serves. */
export const CLIENT_BUILD_HEADER = 'X-Mitzo-Build';

/**
 * The served frontend's bundle identity: its content-hashed entry chunk (for
 * example `index-BBpSwbV1`). A client compares it with its own entry to detect
 * that it is running another release (a long-lived tab or a native bundle).
 * Unbuilt development HTML has none.
 */
export function frontendBuildId(indexHtml: string): string | null {
  return (
    /<script\b[^>]*\bsrc="[^"]*\/assets\/(index-[A-Za-z0-9_-]+)\.js"/.exec(indexHtml)?.[1] ?? null
  );
}

/** Label every response with the served bundle; absent when nothing is built. */
export function clientBuildHeader(build: () => string | null): RequestHandler {
  return (_req, res, next) => {
    const id = build();
    if (id) res.setHeader(CLIENT_BUILD_HEADER, id);
    next();
  };
}

// Boot, error, unreadable-response and chat-stream reset beacons from the
// web/iOS client. They carry the bundle build, stack frames, response
// structure and stable reason codes only: never error messages, response
// values, session identifiers, chat content or credentials.
const ClientContext = {
  build: z.object({
    sha: z.string().regex(/^(?:[a-f0-9]{7,40}|unknown)$/),
    builtAt: z.string().max(40),
  }),
  platform: z.enum(['ios', 'android', 'web']),
  route: z.string().regex(/^[a-z0-9-]{0,40}$/),
  uptimeMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  // Random per page load: ties this load's reports to its request spans.
  bootId: z
    .string()
    .regex(/^[a-f0-9]{16}$/)
    .optional(),
};
const milestoneMs = z.number().int().nonnegative().max(3_600_000).nullable();
const bundle = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,80}$/)
  .nullable();
const issueText = z.string().max(120);
const ClientEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('boot'), ...ClientContext }),
  // One native cold boot: ms since the WebView started loading (the app's
  // launch before it is not observable from JavaScript); null when not reached.
  z.strictObject({
    kind: z.literal('boot_milestones'),
    ...ClientContext,
    // false when `usable` was not reached on the first screen of an
    // uninterrupted launch (another screen first, or a manual sign-in).
    complete: z.boolean(),
    startRoute: z.string().regex(/^[a-z0-9-]{0,40}$/),
    milestones: z.strictObject({
      js_start: milestoneMs,
      auth: milestoneMs,
      chats: milestoneMs,
      seats: milestoneMs,
      needs_you: milestoneMs,
      usable: milestoneMs,
    }),
  }),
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
  // The native app couldn't learn whether its bundled build is behind the release.
  z.strictObject({
    kind: z.literal('build_status_unavailable'),
    ...ClientContext,
    reason: z.enum(['http', 'network', 'invalid']),
    httpStatus: z.number().int().min(100).max(599).nullable(),
  }),
  // A successful server response this client's schemas rejected: usually release skew.
  z.strictObject({
    kind: z.literal('response_invalid'),
    ...ClientContext,
    apiRoute: z
      .string()
      .max(300)
      .regex(/^\/api\/[^?#]*$/),
    issues: z
      .array(
        z.strictObject({
          code: issueText,
          path: issueText,
          keys: z.array(issueText).max(10).optional(),
        }),
      )
      .max(10),
    clientBundle: bundle,
    serverBundle: bundle,
  }),
  // A required read the client could not complete (settings, inventory),
  // named by a stable read identifier: never a route or identifier.
  z.strictObject({
    kind: z.literal('read_failed'),
    ...ClientContext,
    read: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
    stage: z.enum(['timeout', 'network', 'http', 'identity', 'schema', 'unknown']),
    errorName: z.string().regex(/^[\w$.]{1,64}$/),
    httpStatus: z.number().int().min(100).max(599).optional(),
    issues: z
      .array(z.strictObject({ code: issueText, path: issueText }))
      .max(10)
      .optional(),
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
      ...(event.bootId ? { bootId: event.bootId } : {}),
    };
    if (event.kind === 'boot') log.info('Client booted', { code: 'client_boot', ...context });
    else if (event.kind === 'boot_milestones')
      log.info('Client boot milestones', {
        code: 'client_boot_milestones',
        complete: event.complete,
        startRoute: event.startRoute,
        jsStartMs: event.milestones.js_start,
        authMs: event.milestones.auth,
        chatsMs: event.milestones.chats,
        seatsMs: event.milestones.seats,
        needsYouMs: event.milestones.needs_you,
        usableMs: event.milestones.usable,
        ...context,
      });
    else if (event.kind === 'transport_reset')
      log.info('Client chat stream reset', {
        code: 'client_transport_reset',
        reason: event.reason,
        watchedSessions: event.watchedSessions,
        ...context,
      });
    else if (event.kind === 'response_invalid')
      log.warn('Client could not read a server response', {
        code: 'client_response_invalid',
        apiRoute: event.apiRoute,
        issues: event.issues,
        clientBundle: event.clientBundle,
        serverBundle: event.serverBundle,
        bundleSkew:
          !!event.clientBundle && !!event.serverBundle && event.clientBundle !== event.serverBundle,
        ...context,
      });
    else if (event.kind === 'build_status_unavailable')
      log.warn('Client could not read its app update status', {
        code: 'native_build_status_unavailable',
        reason: event.reason,
        httpStatus: event.httpStatus,
        ...context,
      });
    else if (event.kind === 'read_failed')
      log.warn('Client could not complete a required read', {
        code: 'client_read_failed',
        readCode: event.code,
        read: event.read,
        stage: event.stage,
        errorName: event.errorName,
        ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
        ...(event.issues ? { issues: event.issues } : {}),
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
