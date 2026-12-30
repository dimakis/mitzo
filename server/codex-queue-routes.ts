import {
  CodexSteerInputSchema,
  type CodexSteerInput,
  type UserSteerResult,
} from './codex-steering.js';
import { Router } from 'express';
import type { AuthSession } from './auth.js';
import { z } from 'zod';
import { ChatMessageTextSchema, type AccountBinding } from '@mitzo/protocol';
import type { QueuedCommandEditResult } from './event-store.js';
import type { CodexConversationStore } from './codex-conversation-store.js';
import { randomUUID } from 'node:crypto';
import { createLogger } from './logger.js';
import { retainRuntimeFailure, runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';

const log = createLogger('codex-queue-routes');

const EditInputSchema = z.strictObject({
  from: ChatMessageTextSchema,
  text: ChatMessageTextSchema.refine((text) => text.trim().length > 0),
});
const EDIT_REFUSALS = {
  not_queued: {
    code: 'command_not_queued',
    error: 'This message has already started and cannot be edited.',
  },
  changed: {
    code: 'command_changed',
    error: 'This message was edited on another device.',
  },
  not_editable: {
    code: 'command_not_editable',
    error: 'This message cannot be edited. Remove it and send a new one.',
  },
} as const;

const CONTROL_REFUSED = {
  code: 'queue_control_refused',
  error: 'Use the original sign-in to manage this conversation’s queue.',
} as const;

interface Dependencies {
  recovery?(
    sessionId: string,
    binding: AccountBinding,
    authorization?: AuthSession,
  ): Readonly<Record<string, unknown>>;
  steer?(
    sessionId: string,
    binding: AccountBinding,
    input: CodexSteerInput,
    authorization?: AuthSession,
  ): Promise<UserSteerResult>;

  authorizeMutation?(sessionId: string, authorization?: AuthSession): void;
  binding(sessionId: string): AccountBinding | undefined;
  overview(
    sessionId: string,
    binding: AccountBinding,
  ): Omit<ReturnType<CodexConversationStore['queueOverview']>, 'queued'> & {
    queued: Array<{ id: string; preview: string; editable?: boolean }>;
  };
  cancel(
    sessionId: string,
    binding: AccountBinding,
    commandId: string,
    authorization?: AuthSession,
  ): 'cancelled' | 'not_queued' | 'not_found';
  edit?(
    sessionId: string,
    binding: AccountBinding,
    edit: { commandId: string; from: string; text: string },
    authorization?: AuthSession,
  ): QueuedCommandEditResult['status'] | 'not_authorized';
  retry(
    sessionId: string,
    binding: AccountBinding,
    confirmAmbiguous: boolean,
    context?: { sourceCommandId?: string; authorization?: AuthSession },
  ): Promise<
    'queued' | 'not_found' | 'unavailable' | 'too_early' | 'not_retryable' | 'confirmation_required'
  >;
  capacityRetry?(
    sessionId: string,
    binding: AccountBinding,
    recoveryId: string,
    sourceCommandId: string,
    authorization?: AuthSession,
  ): Promise<'queued' | 'unavailable'>;
  capacityStop?(
    sessionId: string,
    binding: AccountBinding,
    recoveryId: string,
    sourceCommandId: string,
    authorization?: AuthSession,
  ): Promise<'stopped' | 'unavailable'>;
  reattach(
    sessionId: string,
    binding: AccountBinding,
    authorization?: AuthSession,
  ): Promise<'ready' | 'reattaching' | 'unavailable'>;
}
/** Mounted after application authentication. Only saved, unclaimed work can be cancelled. */
export function createCodexQueueRouter(deps: Dependencies) {
  const router = Router();
  router.use('/:id/codex-queue', (req, res, next) => {
    if (req.method !== 'POST') return next();
    try {
      deps.authorizeMutation?.(req.params.id, res.locals.authSession as AuthSession | undefined);
      next();
    } catch {
      res.status(403).json(CONTROL_REFUSED);
    }
  });
  router.get('/:id/codex-queue', (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Codex conversation not found' });
      return;
    }
    try {
      res.json(deps.overview(req.params.id, binding));
    } catch {
      res.status(409).json({ error: 'Cannot read this queue. Check the conversation account.' });
    }
  });
  router.get('/:id/codex-queue/recovery', (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding || !deps.recovery || !deps.authorizeMutation) {
      res.status(404).json({ error: 'SDK recovery inspection is unavailable.' });
      return;
    }
    const authorization = res.locals.authSession as AuthSession | undefined;
    try {
      deps.authorizeMutation(req.params.id, authorization);
    } catch {
      res.status(403).json({ error: 'Use the original sign-in to inspect this conversation.' });
      return;
    }
    try {
      res.json(deps.recovery(req.params.id, binding, authorization));
    } catch (cause) {
      const diagnostic = {
        code: 'sdk_recovery_inspection_unavailable',
        diagnosticId: randomUUID(),
      };
      retainRuntimeFailure(diagnostic.diagnosticId, cause, () =>
        log.warn('SDK recovery inspection unavailable', {
          ...diagnostic,
          stage: 'recovery_inspection',
          sessionId: req.params.id,
          ...runtimeFailureDiagnostics(cause),
        }),
      );
      res.status(503).json({
        ...diagnostic,
        error: `Original SDK evidence is unavailable. Preserve this conversation and inspect its original owner. Reference: ${diagnostic.diagnosticId}`,
      });
    }
  });
  for (const [path, method] of [
    ['capacity-retry', 'capacityRetry'],
    ['capacity-stop', 'capacityStop'],
  ] as const) {
    router.post(`/:id/codex-queue/${path}`, async (req, res) => {
      const binding = deps.binding(req.params.id);
      if (!binding) {
        res.status(404).json({ error: 'Codex conversation not found' });
        return;
      }
      const parsed = z
        .object({ recoveryId: z.string().uuid(), sourceCommandId: z.string().min(1).max(200) })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'A valid saved recovery identity is required.' });
        return;
      }
      try {
        const operation = deps[method];
        const status = operation
          ? await operation(
              req.params.id,
              binding,
              parsed.data.recoveryId,
              parsed.data.sourceCommandId,
              res.locals.authSession as AuthSession | undefined,
            )
          : 'unavailable';
        if (status === 'unavailable') {
          res.status(409).json({ error: 'Reconnect this task before continuing saved work.' });
          return;
        }
        res.json({ ok: true, status });
      } catch {
        res
          .status(409)
          .json({ error: 'This recovery is no longer available. Refresh the saved work status.' });
      }
    });
  }
  router.post('/:id/codex-queue/steer', async (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Codex conversation not found' });
      return;
    }
    const input = CodexSteerInputSchema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: 'A correction and its original active message are required.' });
      return;
    }
    try {
      if (!deps.steer) {
        res.status(409).json({ error: 'Steering is unavailable for this conversation.' });
        return;
      }
      const result = await deps.steer(
        req.params.id,
        binding,
        input.data,
        res.locals.authSession as AuthSession | undefined,
      );
      res
        .status(result.status === 'accepted' ? 200 : result.status === 'uncertain' ? 202 : 409)
        .json({ requestId: input.data.requestId, status: result.status });
    } catch (cause) {
      const diagnostic = { code: 'turn_steering_unconfirmed', diagnosticId: randomUUID() };
      retainRuntimeFailure(diagnostic.diagnosticId, cause, () =>
        log.warn('Turn correction could not be confirmed', {
          ...diagnostic,
          stage: 'steering_dispatch',
          sessionId: req.params.id,
          requestId: input.data.requestId,
          targetCommandId: input.data.targetCommandId,
          ...runtimeFailureDiagnostics(cause),
        }),
      );
      res.status(409).json({
        ...diagnostic,
        error: `The correction could not be confirmed. Keep the text and check the active turn. Reference: ${diagnostic.diagnosticId}`,
      });
    }
  });
  router.post('/:id/codex-queue/retry', async (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Codex conversation not found' });
      return;
    }
    try {
      const source = z
        .string()
        .min(1)
        .max(200)
        .regex(/^\S+$/)
        .optional()
        .safeParse(req.body?.sourceCommandId);
      if (!source.success) {
        res.status(400).json({ error: 'A valid original failed command is required.' });
        return;
      }
      const authorization = res.locals.authSession as AuthSession | undefined;
      const result =
        source.data || authorization
          ? await deps.retry(req.params.id, binding, req.body?.confirmAmbiguous === true, {
              sourceCommandId: source.data,
              authorization,
            })
          : await deps.retry(req.params.id, binding, req.body?.confirmAmbiguous === true);
      if (result === 'not_found') {
        res.status(409).json({ error: 'No failed turn is waiting to be retried.' });
        return;
      }
      if (result === 'unavailable') {
        res.status(409).json({ error: 'Reconnect this task before retrying the saved turn.' });
        return;
      }
      if (result === 'too_early') {
        res.status(429).json({ error: 'OpenAI asked us to wait before retrying this turn.' });
        return;
      }
      if (result === 'not_retryable') {
        res.status(409).json({ error: 'This provider failure cannot be retried safely.' });
        return;
      }
      if (result === 'confirmation_required') {
        res.status(409).json({ error: 'Confirm that retrying may repeat earlier tool actions.' });
        return;
      }
      res.json({ ok: true, status: 'queued' });
    } catch {
      res.status(409).json({ error: 'Cannot retry this turn. Check the conversation account.' });
    }
  });
  router.post('/:id/codex-queue/reattach', async (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Codex conversation not found' });
      return;
    }
    try {
      const result = await deps.reattach(
        req.params.id,
        binding,
        res.locals.authSession as AuthSession | undefined,
      );
      if (result === 'unavailable') {
        res.status(409).json({ error: 'Mitzo could not restart the provider yet.' });
        return;
      }
      res.status(result === 'ready' ? 200 : 202).json({ ok: true, status: result });
    } catch {
      res.status(409).json({ error: 'Mitzo could not restart the provider yet.' });
    }
  });
  router.post('/:id/codex-queue/:commandId/cancel', (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Codex conversation not found' });
      return;
    }
    try {
      const authorization = res.locals.authSession as AuthSession | undefined;
      const result = authorization
        ? deps.cancel(req.params.id, binding, req.params.commandId, authorization)
        : deps.cancel(req.params.id, binding, req.params.commandId);
      if (result === 'not_found') {
        res.status(404).json({ error: 'Queued message not found' });
        return;
      }
      if (result === 'not_queued') {
        res.status(409).json({
          code: 'command_not_queued',
          error: 'This message has already started and cannot be cancelled from the queue.',
        });
        return;
      }
      res.json({ ok: true, status: 'cancelled' });
    } catch {
      res
        .status(409)
        .json({ error: 'Cannot cancel this message. Check the conversation account.' });
    }
  });
  router.post('/:id/codex-queue/:commandId/edit', (req, res) => {
    const binding = deps.binding(req.params.id);
    if (!binding) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    const input = EditInputSchema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: 'The previous and new message text are required.' });
      return;
    }
    const { commandId } = req.params;
    try {
      const status =
        deps.edit?.(
          req.params.id,
          binding,
          { commandId, ...input.data },
          res.locals.authSession as AuthSession | undefined,
        ) ?? 'not_editable';
      if (status === 'edited') res.json({ ok: true, status });
      else if (status === 'not_found') res.status(404).json({ error: 'Queued message not found' });
      else if (status === 'not_authorized') res.status(403).json(CONTROL_REFUSED);
      else res.status(409).json(EDIT_REFUSALS[status]);
    } catch (cause) {
      const diagnostic = { code: 'queued_edit_unconfirmed', diagnosticId: randomUUID() };
      retainRuntimeFailure(diagnostic.diagnosticId, cause, () =>
        log.warn('Queued message edit could not be confirmed', {
          ...diagnostic,
          stage: 'queued_edit',
          sessionId: req.params.id,
          commandId,
          ...runtimeFailureDiagnostics(cause),
        }),
      );
      res.status(500).json({
        ...diagnostic,
        error: `The edit could not be confirmed. Check the message before trying again. Reference: ${diagnostic.diagnosticId}`,
      });
    }
  });
  return router;
}
