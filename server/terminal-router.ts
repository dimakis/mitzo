import { withAgentLibraryRecoveryAuthorization } from './agent-library-transport.js';
import { randomUUID } from 'node:crypto';
import { createLogger } from './logger.js';
import { TerminalOperationError, terminalFailureDiagnostic } from './terminal-errors.js';
import { Router, type RequestHandler } from 'express';
import {
  TerminalOpenBody,
  TerminalInputBody,
  TerminalResizeBody,
  TerminalScrollBody,
} from '@mitzo/protocol';
import { registerAuthSession, type AuthSession } from './auth.js';
import { requireSameOriginJson } from './connections-router.js';
import { AdviserBody, type TerminalAdviser } from './terminal-adviser.js';
import type { TerminalService } from './terminal-service.js';
import { z } from 'zod';
import {
  getTerminalPlanAdviserHost,
  type TerminalPlanAdviserHost,
} from './terminal-plan-adviser.js';

const log = createLogger('terminal-router');
/** Output buffered for a client that stopped reading before the stream is closed. */
const TERMINAL_STREAM_MAX_BUFFERED_BYTES = 256 * 1024;

export function createTerminalRouter(options: {
  service: TerminalService;
  authorize: RequestHandler;
  adviser?: TerminalAdviser;
  accounts?: () => Promise<unknown>;
  context?: (sessionId?: string) => unknown;
  destinations?: () => unknown;
  observeAuth?: (session: AuthSession, invalidate: () => void) => () => void;
  planAdvisers?: () => TerminalPlanAdviserHost | null;
}) {
  const router = Router();
  router.use(options.authorize);
  router.use((_req, res, next) => {
    try {
      options.service.bindOwner(res.locals.authSession, options.observeAuth ?? registerAuthSession);
      next();
    } catch {
      res.status(403).json({ error: 'Operator session unavailable' });
    }
  });
  router.get('/', (_req, res) =>
    res.json({ terminals: options.service.list(res.locals.authSession.id) }),
  );
  router.get('/accounts', async (_req, res) => {
    try {
      res.json((await options.accounts?.()) ?? []);
    } catch {
      res.status(503).json({ error: 'Adviser account catalog unavailable' });
    }
  });
  router.get('/destinations', (_req, res) => res.json(options.destinations?.() ?? []));
  router.get('/context', async (req, res) =>
    res.json(
      (await options.context?.(
        typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined,
      )) ?? {},
    ),
  );
  const planHost = options.planAdvisers ?? getTerminalPlanAdviserHost;
  router.get('/subscriptions', (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const host = planHost();
      res.json({
        enabled: !!host,
        accounts: host?.list() ?? [],
        pendingAttempt: host?.pendingAttempt(res.locals.authSession.id) ?? null,
      });
    } catch {
      res.status(503).json({ error: 'Adviser accounts unavailable' });
    }
  });
  router.post('/subscriptions/start', requireSameOriginJson, async (req, res) => {
    const body = z
      .object({
        label: z.string().trim().min(1).max(80),
        accountId: z.string().min(1).max(200).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid adviser sign-in request' });
      return;
    }
    const host = planHost();
    if (!host) {
      res.status(503).json({ error: 'ChatGPT adviser sign-in is not enabled on this Mac' });
      return;
    }
    try {
      const auth = res.locals.authSession as AuthSession;
      res
        .status(202)
        .json(await host.start(auth.id, auth.expiresAt, body.data.label, body.data.accountId));
    } catch {
      res.status(409).json({ error: 'Could not start adviser sign-in on the Mac. Retry.' });
    }
  });
  router.post('/subscriptions/:id/retry', requireSameOriginJson, async (req, res) => {
    if (!z.object({}).strict().safeParse(req.body).success)
      return res.status(400).json({ error: 'Invalid adviser retry request' });
    const host = planHost();
    if (!host) return res.status(503).json({ error: 'Adviser accounts unavailable' });
    const controller = new AbortController();
    const stop = () => controller.abort();
    const unobserve = (options.observeAuth ?? registerAuthSession)(res.locals.authSession, stop);
    res.once('close', stop);
    try {
      return res.json(
        await host.retryConnection(
          String(req.params.id),
          AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        ),
      );
    } catch {
      return res.status(409).json({
        error:
          'Saved adviser connection could not be restored. Refresh its status before signing in again.',
      });
    } finally {
      unobserve();
      res.off('close', stop);
    }
  });
  router.get('/subscriptions/attempts/:attempt', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const host = planHost();
      if (!host) throw Error('Unavailable');
      res.json(host.status(res.locals.authSession.id, String(req.params.attempt)));
    } catch {
      res.status(404).json({ error: 'Adviser sign-in unavailable' });
    }
  });
  router.post(
    '/subscriptions/attempts/:attempt/cancel',
    requireSameOriginJson,
    async (req, res) => {
      if (!z.object({}).strict().safeParse(req.body).success) {
        res.status(400).json({ error: 'Invalid cancellation' });
        return;
      }
      try {
        const host = planHost();
        if (!host) throw Error('Unavailable');
        await host.cancel(res.locals.authSession.id, String(req.params.attempt));
        res.json({ ok: true });
      } catch {
        res.status(409).json({ error: 'Adviser sign-in cancellation unavailable' });
      }
    },
  );
  router.post('/subscriptions/:account/disconnect', requireSameOriginJson, async (req, res) => {
    if (!z.object({}).strict().safeParse(req.body).success) {
      res.status(400).json({ error: 'Invalid disconnect request' });
      return;
    }
    const controller = new AbortController();
    const unobserve = (options.observeAuth ?? registerAuthSession)(res.locals.authSession, () =>
      controller.abort(),
    );
    try {
      const host = planHost();
      if (!host) throw Error('Unavailable');
      res.json(
        await host.disconnect(
          String(req.params.account),
          AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        ),
      );
    } catch {
      res
        .status(409)
        .json({ error: 'Adviser disconnect could not be confirmed. Refresh accounts.' });
    } finally {
      unobserve();
    }
  });
  router.post('/:id/advice', requireSameOriginJson, async (req, res) => {
    const body = AdviserBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid adviser request' });
      return;
    }
    const controller = new AbortController();
    const unobserve = (options.observeAuth ?? registerAuthSession)(res.locals.authSession, () => {
      controller.abort();
      res.end();
    });
    res.on('close', () => controller.abort());
    try {
      options.service.get(res.locals.authSession.id, String(req.params.id));
      if (!options.adviser) throw Error('Adviser unavailable');
      const result = await withAgentLibraryRecoveryAuthorization(
        res.locals.authSession,
        (operatorConnectionId) =>
          options.adviser!.ask(
            {
              authSessionId: res.locals.authSession.id,
              operatorConnectionId: operatorConnectionId!,
              feature: { kind: 'terminal', terminalId: String(req.params.id) },
            },
            body.data,
            AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
          ),
      );
      if (!controller.signal.aborted) res.json(result);
    } catch {
      if (!controller.signal.aborted)
        res.status(409).json({
          error: 'Adviser unavailable. Check the selected account, model and thinking mode.',
        });
    } finally {
      unobserve();
    }
  });
  router.post('/', requireSameOriginJson, async (req, res) => {
    const body = TerminalOpenBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid terminal destination' });
      return;
    }
    try {
      res.status(201).json(await options.service.open(res.locals.authSession.id, body.data));
    } catch (cause) {
      const error =
        cause instanceof TerminalOperationError
          ? cause
          : new TerminalOperationError('terminal_open_failed', cause);
      const diagnosticId = randomUUID();
      log.warn('Terminal open failed', {
        ...terminalFailureDiagnostic(error),
        diagnosticId,
        sessionId: body.data.sessionId,
      });
      res.status(409).json({ error: error.message, code: error.code, diagnosticId });
    }
  });
  router.get('/:id/events', async (req, res) => {
    const terminalId = String(req.params.id);
    let release: (() => void) | undefined;
    let released = false;
    let closed = false;
    let unobserve = () => {};
    const releaseSubscription = () => {
      if (released || !release) return;
      released = true;
      release();
    };
    // Every exit path ends the stream once; later pty output must never write after end.
    const closeStream = () => {
      if (closed) return;
      closed = true;
      releaseSubscription();
      unobserve();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    // An unhandled response error would terminate the whole server process.
    res.on('error', (cause: unknown) => {
      log.warn('Terminal output stream failed', {
        code: 'terminal_stream_write_failed',
        terminalId,
        errorCode: (cause as NodeJS.ErrnoException | undefined)?.code,
      });
      closeStream();
    });
    unobserve = (options.observeAuth ?? registerAuthSession)(res.locals.authSession, closeStream);
    if (closed) {
      unobserve();
      return;
    }
    res.on('close', closeStream);
    try {
      options.service.get(res.locals.authSession.id, terminalId);
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      release = await options.service.subscribe(res.locals.authSession.id, terminalId, (event) => {
        if (closed) return;
        if (res.writableLength > TERMINAL_STREAM_MAX_BUFFERED_BYTES) {
          log.warn('Terminal output stream closed', {
            code: 'terminal_stream_backpressure',
            terminalId,
            bufferedBytes: res.writableLength,
          });
          closeStream();
          return;
        }
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      });
      if (closed) releaseSubscription();
    } catch (cause) {
      if (res.headersSent) {
        log.warn('Terminal output stream failed', {
          code: 'terminal_stream_subscribe_failed',
          terminalId,
          errorCode: cause instanceof TerminalOperationError ? cause.code : undefined,
        });
        closeStream();
      } else res.status(404).json({ error: 'Terminal unavailable' });
    }
  });
  router.post('/:id/input', requireSameOriginJson, async (req, res) => {
    const body = TerminalInputBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid terminal input' });
      return;
    }
    const controller = new AbortController();
    const auth = res.locals.authSession as AuthSession;
    const unobserve = (options.observeAuth ?? registerAuthSession)(auth, () => controller.abort());
    try {
      await options.service.write(auth.id, String(req.params.id), body.data.data, {
        signal: controller.signal,
        expiresAt: auth.expiresAt,
      });
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: 'Terminal unavailable' });
    } finally {
      unobserve();
    }
  });
  router.post('/:id/scroll', requireSameOriginJson, async (req, res) => {
    const body = TerminalScrollBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid terminal scroll' });
      return;
    }
    const controller = new AbortController();
    const auth = res.locals.authSession as AuthSession;
    const unobserve = (options.observeAuth ?? registerAuthSession)(auth, () => controller.abort());
    res.on('close', () => controller.abort());
    try {
      await options.service.scroll(auth.id, String(req.params.id), body.data.lines, {
        signal: controller.signal,
        expiresAt: auth.expiresAt,
      });
      if (!controller.signal.aborted) res.json({ ok: true });
    } catch {
      if (!controller.signal.aborted)
        res.status(409).json({ error: 'Terminal history unavailable' });
    } finally {
      unobserve();
    }
  });
  router.get('/:id/text', async (req, res) => {
    const terminalId = String(req.params.id);
    const controller = new AbortController();
    const auth = res.locals.authSession as AuthSession;
    const unobserve = (options.observeAuth ?? registerAuthSession)(auth, () => controller.abort());
    res.on('close', () => controller.abort());
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const result = await options.service.capture(auth.id, terminalId, {
        signal: controller.signal,
        expiresAt: auth.expiresAt,
      });
      if (!controller.signal.aborted) res.json(result);
    } catch (cause) {
      if (controller.signal.aborted) return;
      log.warn('Terminal output capture failed', {
        code: 'terminal_capture_failed',
        terminalId,
        errorCode: cause instanceof TerminalOperationError ? cause.code : undefined,
      });
      res.status(409).json({ error: 'Terminal output unavailable' });
    } finally {
      unobserve();
    }
  });
  router.post('/:id/resize', requireSameOriginJson, async (req, res) => {
    const body = TerminalResizeBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid terminal size' });
      return;
    }
    try {
      await options.service.resize(
        res.locals.authSession.id,
        String(req.params.id),
        body.data.cols,
        body.data.rows,
      );
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: 'Terminal unavailable' });
    }
  });
  router.post('/:id/end', requireSameOriginJson, async (req, res) => {
    try {
      await options.service.end(res.locals.authSession.id, String(req.params.id));
      res.json({ ok: true });
    } catch {
      res.status(409).json({ error: 'Terminal unavailable' });
    }
  });
  return router;
}
