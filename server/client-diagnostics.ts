import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { createLogger, type Logger } from './logger.js';

/** Response header naming the frontend build this server serves. */
export const CLIENT_BUILD_HEADER = 'X-Mitzo-Build';

/**
 * The served frontend's identity: its content-hashed entry chunk (for example
 * `index-BBpSwbV1`). Clients compare it with their own entry to detect that
 * they are running a different release. Unbuilt development HTML has none.
 */
export function frontendBuildId(indexHtml: string): string | null {
  return (
    /<script\b[^>]*\bsrc="[^"]*\/assets\/(index-[A-Za-z0-9_-]+)\.js"/.exec(indexHtml)?.[1] ?? null
  );
}

/** Label every response with the served build; absent when nothing is built. */
export function clientBuildHeader(build: () => string | null): RequestHandler {
  return (_req, res, next) => {
    const id = build();
    if (id) res.setHeader(CLIENT_BUILD_HEADER, id);
    next();
  };
}

const text = z.string().max(120);
const build = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,80}$/)
  .nullable();
/** Structural metadata only: the client never sends response values. */
const ClientResponseFailureSchema = z.strictObject({
  code: z.literal('response_validation_failed'),
  stage: z.literal('response_parse'),
  route: z
    .string()
    .max(300)
    .regex(/^\/api\/[^?#]*$/),
  issues: z
    .array(z.strictObject({ code: text, path: text, keys: z.array(text).max(10).optional() }))
    .max(10),
  clientBuild: build,
  serverBuild: build,
  platform: z.enum(['web', 'ios', 'android']),
});

/**
 * Client-side failures are otherwise invisible to the server: a phone that
 * cannot read a response leaves no trace in server logs. Mount behind auth.
 */
export function createClientDiagnosticsRouter(
  log: Pick<Logger, 'warn'> = createLogger('client-diagnostics'),
): Router {
  const router = Router();
  router.post('/', (req, res) => {
    const report = ClientResponseFailureSchema.safeParse(req.body);
    if (!report.success) return res.status(400).json({ error: 'Invalid client diagnostic' });
    const { clientBuild, serverBuild } = report.data;
    log.warn('Client could not read a server response', {
      ...report.data,
      buildSkew: !!clientBuild && !!serverBuild && clientBuild !== serverBuild,
    });
    return res.status(204).end();
  });
  return router;
}
