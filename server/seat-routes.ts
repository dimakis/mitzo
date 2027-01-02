import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  NeedsYouScope,
  SEAT_WORKER_ROTATION_COMPACTIONS_MAX,
  SEAT_WORKER_ROTATION_COMPACTIONS_MIN,
  SeatCreateInput,
  SeatLedgerName,
  SeatOrderInput,
  SeatPredecessorInput,
  SeatUpdateInput,
  type NeedsYouView,
  type SeatBindingRequest,
  type SeatClass,
  type SeatDetail,
  type SeatSnapshotItem,
  type SeatLedgerView,
  type SeatRotationStatus,
  type SeatSummary,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';
import { SeatError, type SeatStore } from './seat-store.js';
import {
  handoverSeat,
  snapshotSeat,
  SeatSnapshotError,
  type SeatSnapshotSink,
} from './seat-snapshot.js';
import { seatMayUseProfile, SeatTelosItemError, type SeatTelosItems } from './seat-telos-item.js';
import type { SeatRotationService } from './seat-rotation.js';
import type { AuthSession } from './interactive-auth-core.js';
import { createLogger } from './logger.js';
import { withSpan } from './tracing.js';

const log = createLogger('seat-routes');
const seatParams = z.object({ id: z.string().min(1).max(80) });
const chatId = z.string().min(1).max(200);
const termBody = z.strictObject({
  chatId,
  reason: z.string().trim().min(1).max(500),
  expectedTerm: z.number().int().nonnegative(),
  requestId: z.uuid(),
  predecessors: z.array(SeatPredecessorInput).max(10).optional(),
});
const snapshotBody = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  requestId: z.uuid(),
});
const workerBody = z.strictObject({
  chatId,
  role: z.string().trim().min(1).max(120),
  requestId: z.uuid(),
});
const removeWorkerBody = z.strictObject({ chatId, requestId: z.uuid() });
const promoteBody = z.strictObject({
  key: z.string().regex(/^[\w.:#/@-]{1,160}$/),
  requestId: z.uuid(),
});
const predecessorsBody = z.strictObject({
  predecessors: z.array(SeatPredecessorInput).min(1).max(10),
});
const decisionBody = z.strictObject({ decision: z.enum(['approve', 'decline']) });

export interface SeatRouteDeps {
  seats: SeatStore;
  sink: SeatSnapshotSink;
  needsYou(seatId: string, scope: NeedsYouScope): NeedsYouView;
  /** Operator-only authority for every route (ledgers include approval content). */
  operatorAuth: RequestHandler;
  /** The seat's own Telos item: created on first need, described and searched for Seat info. */
  items: SeatTelosItems;
  changed?(seatId: string): void;
  /** A stored ledger as shown to readers (Workers gain live runtime state). */
  ledgerView?(seatId: string, ledger: StoredSeatLedgerName): SeatLedgerView;
  /** A binding request was decided: settle its Inbox approval. */
  bindingDecided?(request: SeatBindingRequest): void;
  /** Automatic term rotation, once the prompt queue it moves check-ins in runs. */
  rotation?(): SeatRotationService | undefined;
  /**
   * Run one synchronous read over several seats with one shared live-runtime
   * snapshot, in a span named `name` (seat-runtime-snapshot.ts), so the seat
   * list computes the session overview once rather than once per seat.
   */
  runtimeScope?<T>(name: string, read: () => T): T;
}

/** The interactive operator login of this request (set by operatorAuth). */
function operatorLogin(res: Parameters<RequestHandler>[1]): AuthSession | null {
  const auth = res.locals.authSession as AuthSession | undefined;
  return auth && typeof auth.id === 'string' && typeof auth.expiresAt === 'number' ? auth : null;
}

function summary(deps: SeatRouteDeps, id: string): SeatSummary {
  return withSpan('seat.summary', {}, () => seatSummary(deps, id));
}
function seatSummary(deps: SeatRouteDeps, id: string): SeatSummary {
  const seat = deps.seats.seat(id);
  return {
    seat,
    bindingRequests: deps.seats.bindingRequests({ seatId: id, pending: true }),
    workerChatIds: deps.seats.ledger(id, 'workers').entries.map((entry) => entry.key),
    formerTerms: deps.seats
      .terms(id)
      .filter((term) => term.endedAt !== null)
      .map((term) => ({ chatId: term.chatId, term: term.term })),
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
    // Rotation state rides on the one seat-list read chats already make.
    rotation: rotationStatus(deps, id),
  };
}

function rotationStatus(deps: SeatRouteDeps, id: string): SeatRotationStatus | null {
  const rotation = deps.rotation?.();
  if (!rotation) return null;
  try {
    return rotation.status(id);
  } catch (error) {
    log.warn('Seat rotation status unavailable', {
      stage: 'seat_rotation_status',
      code: 'seat_rotation_status_unavailable',
      seatId: id,
      err: error,
    });
    return null;
  }
}

function fail(res: Parameters<RequestHandler>[1], error: unknown, stage: string, seatId?: string) {
  if (error instanceof SeatError)
    return res
      .status(
        error.code === 'seat_not_found' || error.code === 'binding_not_found'
          ? 404
          : error.code === 'decision_not_found'
            ? 404
            : [
                  'seat_invalid',
                  'ledger_entry_invalid',
                  'ledger_derived',
                  'ledger_label_forbidden',
                ].includes(error.code)
              ? 400
              : 409,
      )
      .json(error.toJSON());
  if (error instanceof SeatSnapshotError || error instanceof SeatTelosItemError)
    return res.status(502).json(error.toJSON());
  log.error('Seat request failed', { err: error, stage, code: 'seat_store_unavailable', seatId });
  return res.status(503).json({ status: 'failed', code: 'seat_store_unavailable', stage });
}

/**
 * The 400 body for a seat input that fails its schema: the first issue as the
 * message, its top-level `field`, and for a worker rotation policy the bounds
 * the editor shows (the same details the store's own refusal carries).
 */
export function seatInvalidBody(error: z.ZodError) {
  const issue = error.issues[0];
  const field = typeof issue?.path[0] === 'string' ? issue.path[0] : undefined;
  return {
    status: 'refused' as const,
    code: 'seat_invalid' as const,
    message: issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid seat',
    ...(field ? { field } : {}),
    ...(field === 'workerRotation'
      ? {
          min: 50,
          max: 90,
          compactionsMin: SEAT_WORKER_ROTATION_COMPACTIONS_MIN,
          compactionsMax: SEAT_WORKER_ROTATION_COMPACTIONS_MAX,
        }
      : {}),
    ...(field === 'workerRetirement' ? { min: 30, max: 7 * 24 * 60 } : {}),
  };
}

/**
 * UI API for the Chief of Staff seat. Reads are projections; Needs you is
 * always derived from Inbox at request time. Ledger writes go through the agent
 * Ledger tool so author/term attribution stays with the writing chat.
 */
export function seatRouter(deps: SeatRouteDeps) {
  const router = Router();
  const settled = (request: SeatBindingRequest) => {
    try {
      deps.bindingDecided?.(request);
    } catch (error) {
      // The decision is stored; only the Inbox card may stay until it is archived.
      log.warn('Seat binding notice not settled', {
        err: error,
        stage: 'seat_binding_notice',
        code: 'seat_binding_notice_failed',
        requestId: request.id,
        seatId: request.seat,
      });
    }
  };
  router.use(deps.operatorAuth, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  /** An operator-chosen item must exist and hold the seat's class of data. */
  const refusedTelosItem = (
    res: Parameters<RequestHandler>[1],
    seatClass: SeatClass,
    itemId?: string | null,
  ) => {
    if (!itemId) return false;
    const profile = deps.items.profile(itemId);
    if (profile !== null && seatMayUseProfile(seatClass, profile)) return false;
    res.status(400).json(
      profile === null
        ? {
            status: 'refused',
            code: 'telos_item_not_found',
            message: 'That Telos item doesn’t exist',
            telosItemId: itemId,
          }
        : {
            status: 'refused',
            code: 'telos_item_label_mismatch',
            message:
              seatClass === 'personal'
                ? 'A personal seat keeps its history in a personal Telos item'
                : 'A work seat can’t keep its history in a personal Telos item',
            telosItemId: itemId,
          },
    );
    return true;
  };
  const snapshotItem = (itemId: string | null): SeatSnapshotItem | null => {
    if (!itemId) return null;
    try {
      return deps.items.describe(itemId) ?? { id: itemId, summary: null };
    } catch (error) {
      // Seat info still opens; the link shows the id without a title.
      log.warn('Seat Telos item unreadable', {
        err: error,
        stage: 'seat_telos_item_read',
        code: 'telos_item_unavailable',
        itemId,
      });
      return { id: itemId, summary: null };
    }
  };
  const invalid = (res: Parameters<RequestHandler>[1], error: z.ZodError) =>
    res.status(400).json(seatInvalidBody(error));
  /** Active seats in order; `?include=archived` adds archived seats after them. */
  router.get('/', (req, res) => {
    try {
      const includeArchived = req.query.include === 'archived';
      const list = () =>
        deps.seats.seats({ includeArchived }).map((seat) => summary(deps, seat.id));
      res.json({ seats: deps.runtimeScope ? deps.runtimeScope('seat.list', list) : list() });
    } catch (error) {
      fail(res, error, 'seat_list');
    }
  });
  router.post('/', (req, res) => {
    const body = SeatCreateInput.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    try {
      if (refusedTelosItem(res, body.data.seatClass, body.data.telosItemId)) return;
      const seat = deps.seats.createSeat(body.data);
      // Creating the seat is the operator's consent to its automatic rotation.
      const login = operatorLogin(res);
      if (login) deps.seats.setRotationAuthority(seat.id, login);
      deps.changed?.(seat.id);
      res.status(201).json(seat);
    } catch (error) {
      fail(res, error, 'seat_create', body.data.id);
    }
  });
  /** Reorder the active seats: the full list of active seat ids in the new order. */
  router.post('/order', (req, res) => {
    const body = SeatOrderInput.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    try {
      const seats = deps.seats.reorderSeats(body.data.order);
      deps.changed?.('*');
      res.json({ seats });
    } catch (error) {
      fail(res, error, 'seat_reorder');
    }
  });
  /** A chat's seats and binding requests: the seat row and the ⋯ menu read this. */
  router.get('/chat/:chatId', (req, res) => {
    const parsed = chatId.safeParse(req.params.chatId);
    if (!parsed.success) return res.status(400).json({ status: 'refused', code: 'chat_invalid' });
    try {
      res.json(deps.seats.chatMembership(parsed.data));
    } catch (error) {
      fail(res, error, 'seat_chat_membership');
    }
  });
  /**
   * Operator decision on an agent's binding request. Approval applies the same
   * effect as the operator's own bind (a term handover or a worker
   * registration) using the request id, so an interrupted approval replays.
   */
  router.post('/bindings/:requestId/decision', (req, res) => {
    const requestId = z.uuid().safeParse(req.params.requestId);
    const body = decisionBody.safeParse(req.body);
    if (!requestId.success || !body.success)
      return res.status(400).json({ status: 'refused', code: 'binding_decision_invalid' });
    let seatId: string | undefined;
    try {
      const request = deps.seats.bindingRequest(requestId.data);
      seatId = request.seat;
      if (request.status !== 'pending')
        return res.status(409).json({
          status: 'refused',
          code: 'binding_not_pending',
          message: 'This request was already decided',
          request,
        });
      let result: SeatBindingRequest['result'] = null;
      // The chat came to hold the binding another way while the card waited:
      // approving resolves the card instead of failing on the existing membership.
      if (
        body.data.decision === 'approve' &&
        deps.seats.holdsBinding(request.seat, request.chatId, request.role)
      ) {
        const resolved = deps.seats.resolveAlreadyBound(request.id);
        settled(resolved);
        deps.changed?.(resolved.seat);
        return res.json(resolved);
      }
      if (body.data.decision === 'approve') {
        if (request.role === 'term') {
          const seat = deps.seats.seat(request.seat);
          const handover = handoverSeat({
            seats: deps.seats,
            seatId: request.seat,
            sink: deps.sink,
            items: deps.items,
            newChatId: request.chatId,
            expectedTerm: seat.currentTerm?.term ?? 0,
            reason: `Approved request: ${request.reason}`,
            requestId: request.id,
            ...(seat.currentTerm ? { needsYou: deps.needsYou(request.seat, 'all') } : {}),
          });
          if (request.predecessors.length)
            deps.seats.addPredecessors(request.seat, request.predecessors);
          result = { term: handover.term.term };
          void deps.rotation?.()?.tick();
          // Approving a term binding is the operator's consent to its rotation.
          const login = operatorLogin(res);
          if (login) deps.seats.setRotationAuthority(request.seat, login);
        } else {
          const receipt = deps.seats.registerWorker({
            seatId: request.seat,
            chatId: request.chatId,
            role: request.workerRole ?? 'Worker',
            requestId: request.id,
            source: `Approved request: ${request.reason}`,
          });
          result = { workersRevision: receipt.revision };
        }
      }
      const decided = deps.seats.decideBinding(
        request.id,
        body.data.decision === 'approve' ? 'approved' : 'declined',
        result,
      );
      settled(decided);
      deps.changed?.(decided.seat);
      res.json(decided);
    } catch (error) {
      fail(res, error, 'seat_binding_decision', seatId);
    }
  });
  router.get('/:id', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      const base = summary(deps, id);
      const detail: SeatDetail = {
        ...base,
        terms: deps.seats.terms(id),
        predecessors: deps.seats.predecessors(id),
        readableLabels: base.seat.readableLabels,
        history: deps.seats.historyCounts(id),
        storage: deps.seats.storage(id),
        snapshotItem: snapshotItem(base.seat.telosItemId),
      };
      res.json(detail);
    } catch (error) {
      fail(res, error, 'seat_read', id);
    }
  });
  /** Rename or edit a seat (title, scope, class, label and rotation policy, profile, Telos item). */
  router.patch('/:id', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = SeatUpdateInput.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    try {
      const current = deps.seats.seat(id);
      const seatClass = body.data.seatClass ?? current.seatClass;
      if (refusedTelosItem(res, seatClass, body.data.telosItemId)) return;
      let update = body.data;
      // A class change (only possible before any history) re-checks the item
      // the seat keeps. One of the old class is let go, so the seat's own item
      // is created under its new class when first needed.
      if (
        body.data.telosItemId === undefined &&
        seatClass !== current.seatClass &&
        current.telosItemId
      ) {
        let profile: string | null;
        try {
          profile = deps.items.profile(current.telosItemId);
        } catch (error) {
          log.error('Seat Telos item unreadable during a class change', {
            err: error,
            stage: 'seat_update',
            code: 'telos_item_unavailable',
            seatId: id,
          });
          return res.status(503).json({
            status: 'failed',
            code: 'telos_item_unavailable',
            message: 'The seat’s Telos item can’t be checked right now; nothing was changed',
          });
        }
        if (profile === null || !seatMayUseProfile(seatClass, profile))
          update = { ...body.data, telosItemId: null };
      }
      const seat = deps.seats.updateSeat(id, update);
      deps.changed?.(id);
      res.json(seat);
    } catch (error) {
      fail(res, error, 'seat_update', id);
    }
  });
  /** Delete a seat with no history; otherwise refused with `seat_in_use` (archive instead). */
  router.delete('/:id', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      deps.seats.deleteSeat(id);
      deps.changed?.(id);
      res.json({ status: 'deleted', seat: id });
    } catch (error) {
      fail(res, error, 'seat_delete', id);
    }
  });
  /** Archive: the term ends, pending requests are declined, history stays read-only. */
  router.post('/:id/archive', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      const { seat, declined } = deps.seats.archiveSeat(id);
      declined.forEach(settled);
      deps.changed?.(id);
      res.json(seat);
    } catch (error) {
      fail(res, error, 'seat_archive', id);
    }
  });
  router.post('/:id/unarchive', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      const seat = deps.seats.unarchiveSeat(id);
      deps.changed?.(id);
      res.json(seat);
    } catch (error) {
      fail(res, error, 'seat_unarchive', id);
    }
  });
  router.post('/:id/workers', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = workerBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'worker_invalid' });
    try {
      const receipt = deps.seats.registerWorker({ seatId: id, ...body.data });
      if (receipt.status === 'appended') deps.changed?.(id);
      res.status(receipt.status === 'appended' ? 201 : 200).json(receipt);
    } catch (error) {
      fail(res, error, 'seat_worker_register', id);
    }
  });
  router.post('/:id/workers/remove', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = removeWorkerBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'worker_invalid' });
    try {
      const receipt = deps.seats.removeWorker({ seatId: id, ...body.data });
      if (receipt.status === 'appended') deps.changed?.(id);
      res.json(receipt);
    } catch (error) {
      fail(res, error, 'seat_worker_remove', id);
    }
  });
  /**
   * Promote a decision to the seat charter (the durable rule store) and close
   * its row, in one transaction. Operator only: the term never edits its own
   * instructions.
   */
  router.post('/:id/decisions/promote', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = promoteBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ status: 'refused', code: 'promote_invalid' });
    try {
      const result = deps.seats.promoteDecision({ seatId: id, ...body.data });
      if (result.receipt.status === 'appended') deps.changed?.(id);
      res.json({ seat: result.seat, receipt: result.receipt });
    } catch (error) {
      fail(res, error, 'seat_decision_promote', id);
    }
  });
  /** Chats that held the role by hand before the seat existed. */
  router.post('/:id/predecessors', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const body = predecessorsBody.safeParse(req.body);
    if (!body.success)
      return res.status(400).json({ status: 'refused', code: 'predecessors_invalid' });
    try {
      const predecessors = deps.seats.addPredecessors(id, body.data.predecessors);
      deps.changed?.(id);
      res.json({ predecessors });
    } catch (error) {
      fail(res, error, 'seat_predecessors', id);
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
        ...(deps.ledgerView?.(id, ledger.data) ?? deps.seats.ledger(id, ledger.data)),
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
        items: deps.items,
        newChatId: body.data.chatId,
        expectedTerm: body.data.expectedTerm,
        reason: body.data.reason,
        requestId: body.data.requestId,
        ...(seat.currentTerm ? { needsYou: deps.needsYou(id, 'all') } : {}),
      });
      if (body.data.predecessors?.length) deps.seats.addPredecessors(id, body.data.predecessors);
      if (!result.replayed) deps.changed?.(id);
      // Check-ins, queued messages and PR Watch follow the new term now.
      void deps.rotation?.()?.tick();
      const login = operatorLogin(res);
      if (login) deps.seats.setRotationAuthority(id, login);
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (error) {
      fail(res, error, 'seat_term_start', id);
    }
  });
  /**
   * Seat info's "Change…" picker: open Telos items by name that this seat's
   * label policy allows (a personal seat sees personal items only).
   */
  router.get('/:id/telos-items', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const query = z
      .string()
      .trim()
      .max(120)
      .safeParse(req.query.q ?? '');
    if (!query.success) return res.status(400).json({ status: 'refused', code: 'query_invalid' });
    let seatClass: SeatClass;
    try {
      seatClass = deps.seats.seat(id).seatClass;
    } catch (error) {
      return fail(res, error, 'seat_telos_search', id);
    }
    try {
      res.json({ items: deps.items.search(query.data, seatClass) });
    } catch (error) {
      log.error('Telos item search failed', {
        err: error,
        stage: 'seat_telos_search',
        code: 'telos_item_unavailable',
        seatId: id,
      });
      res.status(503).json({
        status: 'failed',
        code: 'telos_item_unavailable',
        message: 'Telos items can’t be searched right now',
      });
    }
  });
  /** Rotation state for the seat row, Today card, stuck banner and Seat info. */
  router.get('/:id/rotation', (req, res) => {
    const { id } = seatParams.parse(req.params);
    try {
      deps.seats.seat(id);
      const rotation = deps.rotation?.();
      // Worker state never hides the term's: a failure is flagged, not thrown.
      let workers: ReturnType<NonNullable<typeof rotation>['workerStatus']> = [];
      let workersUnavailable = false;
      try {
        workers = rotation?.workerStatus(id) ?? [];
      } catch (error) {
        workersUnavailable = true;
        log.error('Worker rotation status unavailable', {
          stage: 'worker_rotation_status',
          code: 'worker_rotation_status_unavailable',
          seatId: id,
          err: error,
        });
      }
      res.json({
        status: rotation?.status(id) ?? null,
        available: !!rotation,
        receipts: deps.seats.rotationReceipts(id),
        workerReceipts: deps.seats.workerRotationReceipts(id),
        workers,
        ...(workersUnavailable ? { workersUnavailable: true } : {}),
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
  /** Cancel rotation (Needs you, worker held): supersedes the worker's open
   * rotation and releases its hold at once. Operator only; never automatic. */
  router.post('/:id/workers/:chatId/rotation/cancel', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const chatId = String(req.params.chatId ?? '');
    const rotation = deps.rotation?.();
    if (!rotation)
      return res.status(503).json({ status: 'failed', code: 'seat_rotation_unavailable' });
    if (!operatorLogin(res))
      return res.status(403).json({ status: 'refused', code: 'operator_login_required' });
    try {
      res.json(rotation.cancelWorkerRotation(id, chatId));
      deps.changed?.(id);
    } catch (error) {
      fail(res, error, 'worker_rotation_cancel', id);
    }
  });
  /** Rotate worker (Seat info, Needs you due item): the operator starts the
   * worker's rotation now; their login becomes the seat's rotation authority.
   * Idempotent: an open rotation is returned, not doubled. */
  router.post('/:id/workers/:chatId/rotate', (req, res) => {
    const { id } = seatParams.parse(req.params);
    const chatId = String(req.params.chatId ?? '');
    const rotation = deps.rotation?.();
    if (!rotation)
      return res.status(503).json({ status: 'failed', code: 'seat_rotation_unavailable' });
    const login = operatorLogin(res);
    if (!login) return res.status(403).json({ status: 'refused', code: 'operator_login_required' });
    try {
      res.status(202).json(rotation.rotateWorkerNow(id, chatId, login));
      deps.changed?.(id);
    } catch (error) {
      fail(res, error, 'worker_rotation_start', id);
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
          items: deps.items,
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
