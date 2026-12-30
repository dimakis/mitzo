import type { Express, RequestHandler } from 'express';
import type { RouteParameters } from 'express-serve-static-core';
import { performance } from 'node:perf_hooks';
import { context, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { contextFromTraceparent } from './trace-context.js';
import { tracer } from './tracing.js';
import {
  newWorkspaceCheckTally,
  withWorkspaceCheckTally,
  workspaceCheckTallyFields,
} from './workspace-check-tally.js';

const routerMounts = new WeakMap<object, string>();

/** Supply only the declared mount template, never a request-derived path.
 * Install the original middleware in order, restoring the outer label if the
 * router declines the request. Nested route templates remain separate evidence. */
export function mountObservedRouter<Mount extends string>(
  app: Pick<Express, 'use'>,
  mount: Mount,
  ...handlers: RequestHandler<RouteParameters<Mount>>[]
): void {
  const previous = new WeakMap<object, string | undefined>();
  app.use(
    mount,
    (req, _res, next) => {
      previous.set(req, routerMounts.get(req));
      routerMounts.set(req, mount);
      next();
    },
    ...handlers,
    (req, _res, next) => {
      const outer = previous.get(req);
      if (outer === undefined) routerMounts.delete(req);
      else routerMounts.set(req, outer);
      previous.delete(req);
      next();
    },
  );
}

/** Request header from the web/iOS client: `<platform>;<build sha>;<boot id>`. */
export const CLIENT_ATTRIBUTION_HEADER = 'X-Mitzo-Client';
/** Response header telling a cross-origin client its attribution header is allowed. */
export const CLIENT_ATTRIBUTION_ACCEPTED_HEADER = 'X-Mitzo-Client-Accepted';
const ATTRIBUTION = /^(ios|android|web);([a-f0-9]{7,40}|unknown);([a-f0-9]{16})$/;
// Capacitor's WebView origins, for a native client that sent no attribution.
const NATIVE_ORIGINS = new Map<string, 'ios' | 'android'>([
  ['capacitor://localhost', 'ios'],
  ['https://localhost', 'android'],
  ['http://localhost', 'android'],
]);

export interface ClientAttribution {
  platform: 'ios' | 'android' | 'web';
  /** `header`: the client said so; `origin`: inferred from a native WebView origin. */
  platformSource: 'header' | 'origin';
  build?: string;
  bootId?: string;
}

/** Which client sent a request: only validated, bounded values, never free text. */
export function clientAttribution(
  header: string | undefined,
  origin: string | undefined,
): ClientAttribution | null {
  const match = header ? ATTRIBUTION.exec(header) : null;
  if (match)
    return {
      platform: match[1] as ClientAttribution['platform'],
      platformSource: 'header',
      build: match[2],
      bootId: match[3],
    };
  const native = origin ? NATIVE_ORIGINS.get(origin) : undefined;
  return native ? { platform: native, platformSource: 'origin' } : null;
}

type Warn = (message: string, fields: Record<string, unknown>) => void;

/** Shared HTTP timing: no raw URLs, credentials, bodies or provider/model labels. */
export function requestPerformance(warn: Warn, now = () => performance.now()): RequestHandler {
  return (req, res, next) => {
    if (
      !req.path.startsWith('/api/') ||
      req.path.startsWith('/api/telemetry/') ||
      req.path === '/api/auth/check'
    )
      return next();
    const start = now();
    const parent = contextFromTraceparent(
      typeof req.headers.traceparent === 'string' ? req.headers.traceparent : undefined,
    );
    const span = tracer.startSpan(
      'http.request',
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': req.method } },
      parent,
    );
    // Which client: tells iOS cold boots apart from web traffic (validated values only).
    const header = (name: string) => {
      const value = req.headers?.[name.toLowerCase()];
      return typeof value === 'string' ? value : undefined;
    };
    const client = clientAttribution(header(CLIENT_ATTRIBUTION_HEADER), header('origin'));
    const clientFields = client
      ? {
          platform: client.platform,
          platformSource: client.platformSource,
          ...(client.build ? { clientBuild: client.build } : {}),
          ...(client.bootId ? { bootId: client.bootId } : {}),
        }
      : {};
    if (client) {
      span.setAttribute('mitzo.client.platform', client.platform);
      span.setAttribute('mitzo.client.platform_source', client.platformSource);
      if (client.build) span.setAttribute('mitzo.client.build', client.build);
      if (client.bootId) span.setAttribute('mitzo.client.boot_id', client.bootId);
    }
    const checks = newWorkspaceCheckTally();
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      const durationMs = Math.round((now() - start) * 100) / 100;
      // Only Express's declared template is safe to record, never req.path/baseUrl.
      const route = typeof req.route?.path === 'string' ? req.route.path : 'unmatched';
      const streaming = String(res.getHeader('content-type') ?? '').startsWith('text/event-stream');
      const failed = res.statusCode >= 500 || (!streaming && !res.writableFinished);
      span.setAttribute('http.route', route);
      const routerMount = routerMounts.get(req);
      if (routerMount) span.setAttribute('http.router.mount', routerMount);
      // Mount and template joined: `/api/seats` + `/:id/needs-you`, one queryable value.
      const fullRoute =
        routerMount && route !== 'unmatched'
          ? `${routerMount}${route === '/' ? '' : route}`
          : route;
      span.setAttribute('mitzo.route', fullRoute);
      span.setAttribute('http.response.status_code', res.statusCode);
      span.setAttribute('http.streaming', streaming);
      // Workspace validation done while serving this request (diagnosis of
      // slow requests; counts only, no paths or identities).
      const workspaceChecks = workspaceCheckTallyFields(checks);
      for (const [key, value] of Object.entries(workspaceChecks))
        span.setAttribute(`mitzo.${key}`, value);
      if (failed) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      if (!streaming && (failed || durationMs >= 500))
        warn(failed ? 'API request failed' : 'Slow API request', {
          route,
          ...(routerMount ? { routerMount } : {}),
          fullRoute,
          method: req.method,
          status: res.statusCode,
          durationMs,
          aborted: !res.writableFinished,
          ...clientFields,
          ...workspaceChecks,
        });
    };
    res.once('finish', finish);
    res.once('close', finish);
    context.with(trace.setSpan(parent, span), () => withWorkspaceCheckTally(checks, next));
  };
}
