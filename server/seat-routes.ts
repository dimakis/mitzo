import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  NeedsYouScope,
  SeatLedgerName,
  type NeedsYouView,
  type SeatSummary,
} from '@mitzo/protocol';
import { SeatError, type SeatStore } from './seat-store.js';
import {
  handoverSeat,
  snapshotSeat,
  SeatSnapshotError,
  type SeatSnapshotSink,
} from './seat-snapshot.js';
import type { SeatRotationService } from './seat-rotation.js';
import type { AuthSession } from './interactive-auth-core.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-routes');
const seatParams = z.object({ id: z.string().min(1).max(80) });
const createBody = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  title: z.string().trim().min(1).max(200),
  telosItemId: z.string().regex(/^[a-z0-9]{8,64}$/),
});
const termBody = z.strictObject({
  chatId: z.string().min(1).max(200),
  reason: z.string().trim().min(1).max(500),
  expectedTerm: z.number().int().nonnegative(),
  requestId: z.uuid(),
});
const snapshotBody = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  requestId: z.uuid(),
});

export interface SeatRouteDeps {
  seats: SeatStore;
  sink: SeatSnapshotSink;
  needsYou(seatId: string, scope: NeedsYouScope): NeedsYouView;
  /** Operator-only authority for every route (ledgers include approval content). */
  operatorAuth: RequestHandler;
  /** The snapshot destination must exist before a seat can rely on it at handover. */
  telosItemExists(itemId: string): boolean;
  changed?(seatId: string): void;
  /** Automatic term rotation, once the prompt queue it moves check-ins in runs. */
  rotation?(): SeatRotationService | undefined;
}

/** The interactive operator login of this request (set by operatorAuth). */
function operatorLogin(res: Parameters<RequestHandler>[1]): AuthSession | null {
  const auth = res.locals.authSession as AuthSession | undefined;
  return auth && typeof auth.id === 'string' && typeof auth.expiresAt === 'number' ? auth : null;
}

function summary(deps: SeatRouteDeps, id: string): SeatSummary {
  const seat = deps.seats.seat(id);
  return {
    seat,
    ledgerRevisions: deps.seats.ledgerRevisions(id),
    counts: {
      needsYou: deps.needsYou(id, 'all').count,
      mergeQueue: deps.seats
        .ledger(id, 'merge_queue')
        .entries.filter((entry) => !['merged', 'dropped'].includes(entry.data.gate)).length,
      openIncidents: deps.seats
        .ledger(id, 'incidents')
        .entries.filter((entry) => entry.data.status !== 'resolved').length,
      workers: deps.seats.ledger(id, 'workers').entries.length,
    },
  };
}

function fail(res: Parameters<RequestHandler>[1], error: unknown, stage: string, seatId?: string) {
  if (error instanceof SeatError)
    return res
      .status(
        error.code === 'seat_not_found'
          ? 404
          : ['seat_invalid', 'ledger_entry_invalid', 'ledger_derived'].includes(error.code)
            ? 400
            : 409,
      )
      .json(error.toJSON());
  if (error instanceof SeatSnapshotError) return res.status(502).json(error.toJSON());
  log.error('Seat request failed', { err: error, stage, code: 'seat_store_unavailable', seatId });
  return res.status(503).json({ status: 'failed', code: 'seat_store_unavailable', stage });
}

/**
 * UI API for the Chief of Staff seat. Reads are projections; Needs you is
 * always derived from Inbox at request time. Ledger writes go through the agent
 * Ledger tool so author/term attribution stays with the writing chat.
 */
export function seatRouter(deps: SeatRouteDeps) {
  const router = Router();
  router.use(deps.operatorAuth, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.get('/', (_req, res) => {
    try {
      res.json({ seats: deps.seats.seats().map((seat) => summary(deps, seat.id)) });
    } catch (error) {
      fail(res, error, 'seat_list');
    }
  });
  router.post('/', (req, res) => {
    const body = createBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'seat_invalid' });
    try {
      if (!deps.telosItemExists(body.data.telosItemId))
        return res.status(400).json({
          status: 'refused',
          code: 'telos_item_not_found',
          message: 'Handover snapshots need an existing Telos item',
          telosItemId: body.data.telosItemId,
        });
      const seat = deps.seats.createSeat(body.data);
      // Creating the seat is the operator's consent to its automatic rotation.
      const login = operatorLogin(res);
      if (login) deps.seats.setRotationAuthority(seat.id, login);
      res.status(201).json(seat);
    } catch (error) {
      fail(res, error, 'seat_create', body.data.id);
    }
  });
  /** The banner contract: is this chat a seat term, and is its seat rotating? */
  router.get('/by-chat/:chatId', (req, res) => {
    const chatId = z.string().min(1).max(200).safeParse(req.params.chatId);
    if (!chatId.success) return res.status(400).json({ status: 'refused', code: 'chat_invalid' });
    try {
      const role = deps.seats.chatRole(chatId.data);
      if (!role) return res.json({ role: null, rotation: null });
      res.json({ role, rotation: deps.rotation?.()?.status(role.seat) ?? null });
    } catch (error) {
      fail(res, error, 'seat_chat_role', undefined);
    }
  });
  router.get('/:id', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      res.json({ ...summary(deps, id), terms: deps.seats.terms(id) });
    } catch (error) {
      fail(res, error, 'seat_read', id);
    }
  });
  router.get('/:id/needs-you', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const scope = NeedsYouScope.safeParse(req.query.scope ?? 'all');
    if (!scope.success) return res.status(400).json({ status: 'refused', code: 'scope_invalid' });
    try {
      deps.seats.seat(id);
      res.json(deps.needsYou(id, scope.data));
    } catch (error) {
      fail(res, error, 'needs_you_read', id);
    }
  });
  router.get('/:id/ledgers/:ledger', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const ledger = SeatLedgerName.safeParse(req.params.ledger);
    if (!ledger.success)
      return res.status(404).json({ status: 'refused', code: 'ledger_not_found' });
    try {
      if (ledger.data === 'needs_you') {
        deps.seats.seat(id);
        const scope = NeedsYouScope.safeParse(req.query.scope ?? 'all');
        return res.json(deps.needsYou(id, scope.success ? scope.data : 'all'));
      }
      const after = z.coerce.number().int().nonnegative().safeParse(req.query.historyAfterRevision);
      res.json({
        ...deps.seats.ledger(id, ledger.data),
        ...(after.success ? { history: deps.seats.history(id, ledger.data, after.data) } : {}),
      });
    } catch (error) {
      fail(res, error, 'ledger_read', id);
    }
  });
  /** Manual term start (first term, or operator rotation before slice 4 automates it). */
  router.post('/:id/terms', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = termBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'term_invalid' });
    try {
      const seat = deps.seats.seat(id);
      const result = handoverSeat({
        seats: deps.seats,
        seatId: id,
        sink: deps.sink,
        newChatId: body.data.chatId,
        expectedTerm: body.data.expectedTerm,
        reason: body.data.reason,
        requestId: body.data.requestId,
        ...(seat.currentTerm ? { needsYou: deps.needsYou(id, 'all') } : {}),
      });
      if (!result.replayed) deps.changed?.(id);
      const login = operatorLogin(res);
      if (login) deps.seats.setRotationAuthority(id, login);
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (error) {
      fail(res, error, 'seat_term_start', id);
    }
  });
  /** Rotation state for the seat row, Today card, stuck banner and Seat info. */
  router.get('/:id/rotation', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      deps.seats.seat(id);
      const rotation = deps.rotation?.();
      res.json({
        status: rotation?.status(id) ?? null,
        available: !!rotation,
        receipts: deps.seats.rotationReceipts(id),
        checkIns: deps.seats.checkInCounts(id),
      });
    } catch (error) {
      fail(res, error, 'seat_rotation_read', id);
    }
  });
  /** "Start it now" (stuck banner) / "Start new term now" (Seat info). No
   * approval: the operator is present, and their login becomes the seat's
   * rotation authority. Idempotent: an open rotation is returned, not doubled. */
  router.post('/:id/rotate', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const rotation = deps.rotation?.();
    if (!rotation)
      return res.status(503).json({ status: 'failed', code: 'seat_rotation_unavailable' });
    const login = operatorLogin(res);
    if (!login) return res.status(403).json({ status: 'refused', code: 'operator_login_required' });
    try {
      res.status(202).json(rotation.startNow(id, login));
    } catch (error) {
      fail(res, error, 'seat_rotation_start', id);
    }
  });
  router.post('/:id/snapshot', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = snapshotBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'snapshot_invalid' });
    try {
      const seat = deps.seats.seat(id);
      res.status(201).json(
        snapshotSeat({
          seats: deps.seats,
          seatId: id,
          sink: deps.sink,
          sessionId: seat.currentTerm?.chatId ?? `seat:${id}`,
          requestId: body.data.requestId,
          reason: body.data.reason,
          needsYou: deps.needsYou(id, 'all'),
        }),
      );
    } catch (error) {
      fail(res, error, 'seat_snapshot', id);
    }
  });
  return router;
}
