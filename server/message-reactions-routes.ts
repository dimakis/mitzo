import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  DataLabel,
  ReactionError,
  ReactionLevel,
  ReactionTag,
  ReactionWhy,
  type MessageReactionsStore,
  type ReactionContext,
} from './message-reactions-store.js';
import { createLogger } from './logger.js';

const log = createLogger('message-reactions');
/** Mitzo is single-operator; the column keeps a multi-operator future open. */
const OPERATOR_ID = 'operator';
const MAX_WINDOW_MS = 93 * 24 * 60 * 60 * 1000;
const id = z.string().min(1).max(200);
const reactBody = z.strictObject({
  requestId: z.uuid(),
  level: ReactionLevel.nullable(),
  tags: z.array(ReactionTag).max(7).optional(),
  why: ReactionWhy.optional(),
});
const viewsBody = z.strictObject({ messageIds: z.array(id).min(1).max(100) });
const windowQuery = z
  .object({
    label: DataLabel,
    from: z.coerce.number().int().nonnegative(),
    to: z.coerce.number().int().nonnegative(),
  })
  .refine((q) => q.to > q.from && q.to - q.from <= MAX_WINDOW_MS, 'Invalid window');

export interface MessageReactionsDeps {
  store: MessageReactionsStore;
  operatorAuth: RequestHandler;
  /** The chat's data label and seat; throws when it cannot be resolved. */
  context: (conversationId: string) => ReactionContext;
  /** A message_start of this conversation: only agent messages are reactable. */
  isAssistantMessage: (conversationId: string, messageId: string) => boolean;
}

/** Operator-only capture and the S2 read. Agents have no route or tool here. */
export function messageReactionsRouter(deps: MessageReactionsDeps): Router {
  const router = Router();
  router.use(deps.operatorAuth, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const resolve = (res: Response, conversationId: string): ReactionContext | undefined => {
    try {
      return deps.context(conversationId);
    } catch (error) {
      log.warn('reaction_label_unavailable', {
        code: 'label_unavailable',
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(503).json({ code: 'label_unavailable', error: 'The chat label is unavailable' });
      return undefined;
    }
  };
  const agentMessage = (conversationId: string, messageId: string) =>
    deps.store.hasTurn(conversationId, messageId) ||
    deps.isAssistantMessage(conversationId, messageId);

  router.get('/', (req, res) => {
    const query = windowQuery.safeParse(req.query);
    if (!query.success) return void res.status(400).json({ code: 'invalid_window' });
    const result = deps.store.window({
      ...query.data,
      labelOf: (conversationId) => deps.context(conversationId).label,
    });
    if (result.unresolved.length)
      log.warn('reaction_label_unavailable', {
        code: 'label_unavailable',
        stage: 'window_read',
        conversations: result.unresolved.length,
      });
    res.json(result);
  });

  router.get('/:conversationId', (req, res) => {
    const conversationId = id.safeParse(req.params.conversationId);
    if (!conversationId.success) return void res.status(400).json({ code: 'invalid_request' });
    res.json({ reactions: deps.store.current(conversationId.data, OPERATOR_ID) });
  });

  router.put('/:conversationId/:messageId', (req, res) => {
    const params = z.object({ conversationId: id, messageId: id }).safeParse(req.params);
    const body = reactBody.safeParse(req.body);
    if (!params.success || !body.success)
      return void res.status(400).json({ code: 'invalid_reaction' });
    const { conversationId, messageId } = params.data;
    if (!agentMessage(conversationId, messageId))
      return void res.status(404).json({ code: 'message_not_found' });
    const context = resolve(res, conversationId);
    if (!context) return;
    try {
      const event = deps.store.react({
        ...body.data,
        conversationId,
        messageId,
        operatorId: OPERATOR_ID,
        context,
      });
      res.json({
        event,
        current: deps.store.current(conversationId, OPERATOR_ID)[messageId] ?? null,
      });
    } catch (error) {
      if (!(error instanceof ReactionError)) throw error;
      res
        .status(error.code === 'request_conflict' ? 409 : 400)
        .json({ code: error.code, error: error.message });
    }
  });

  router.post('/:conversationId/views', (req, res) => {
    const conversationId = id.safeParse(req.params.conversationId);
    const body = viewsBody.safeParse(req.body);
    if (!conversationId.success || !body.success)
      return void res.status(400).json({ code: 'invalid_views' });
    const messageIds = body.data.messageIds.filter((messageId) =>
      agentMessage(conversationId.data, messageId),
    );
    if (!messageIds.length) return void res.json({ recorded: 0 });
    const context = resolve(res, conversationId.data);
    if (!context) return;
    res.json({
      recorded: deps.store.recordViews({
        conversationId: conversationId.data,
        operatorId: OPERATOR_ID,
        messageIds,
        context,
      }),
    });
  });

  return router;
}
