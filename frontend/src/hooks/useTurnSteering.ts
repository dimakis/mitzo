import { useCallback, useEffect, useRef, useState } from 'react';
import type { SendMessageOptions } from '@mitzo/client';
import {
  CodexSteerInputSchema as Request,
  type CodexSteerInput as Correction,
  type CommandState,
  type ImageAttachment,
} from '@mitzo/protocol';
import { chatStorage, CHAT_STORAGE_CHANGED } from '../lib/large-chat-storage';
import { apiFetch } from '../lib/api-fetch';
import { createBrowserId } from '../lib/browser-crypto';
type Delivery = SendMessageOptions['onDelivery'];
const key = (id: string) => `mitzo-turn-steering:${id}`;
function retained(id: string | null): Correction | null {
  if (!id) return null;
  const raw = chatStorage.getItem(key(id));
  if (!raw) return null;
  return Request.parse(JSON.parse(raw));
}
/** Bounded re-reads of a server-retained `uncertain` receipt before asking the
 * operator to check it manually. The server already waits for the provider echo
 * after stdin release; these cover a late echo while keeping the unconfirmed
 * state visible within a few seconds. */
export const RECEIPT_RECHECK_DELAYS_MS = [500, 1000, 1500] as const;
/** Transcript states the server projects for a correction's own message only
 * after it has reserved that correction's receipt: `steered` (provider ACK),
 * `failed` (refused) and `uncertain` (unconfirmed, or a Codex interim state).
 * A provider ACK can land long after the re-check window (Claude reads queued
 * input only between steps, so a slow tool delays it), and a retained
 * correction otherwise stays "not confirmed" until a manual Retry, even across
 * reloads. Each newly recorded outcome earns one same-identity re-read, which
 * the retained receipt makes idempotent, so it can never dispatch again. */
const RECORDED_OUTCOMES: ReadonlySet<CommandState> = new Set(['steered', 'failed', 'uncertain']);
async function checkReceipt(
  sessionId: string,
  input: Correction,
): Promise<{
  status: string;
  refusalProven: boolean;
  diagnosticId?: string;
  receiptPending: boolean;
}> {
  let status = 'uncertain';
  let refusalProven = false;
  let diagnosticId: string | undefined;
  let receiptPending = false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Error('timeout'));
      }, 15000);
    });
    const receipt = await Promise.race([
      (async () => {
        const response = await apiFetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/steer`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            signal: controller.signal,
          },
        );
        return { ok: response.ok, status: response.status, body: await response.json() };
      })(),
      expired,
    ]);
    if (
      receipt.body.code === 'turn_steering_unconfirmed' &&
      typeof receipt.body.diagnosticId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        receipt.body.diagnosticId,
      )
    )
      diagnosticId = receipt.body.diagnosticId;
    if (
      receipt.body.requestId === input.requestId &&
      ['accepted', 'rejected', 'stale_target', 'unconfirmed', 'uncertain'].includes(
        receipt.body.status,
      )
    ) {
      status = receipt.body.status;
      receiptPending = status === 'uncertain';
      // `unconfirmed` is terminal but proves nothing: its turn ended without the
      // provider echo, so the correction may or may not have been applied. It
      // retires the original identity (never replayed) and returns the text to the
      // operator, who decides whether to resend it as a new message.
      refusalProven = ['rejected', 'stale_target', 'unconfirmed'].includes(status);
    }
    // An auth/input denial without the matching receipt proves nothing about an earlier attempt.
  } catch {
    /* A lost response never authorizes a replacement correction. */
  } finally {
    clearTimeout(timer);
  }
  return { status, refusalProven, diagnosticId, receiptPending };
}
export function useTurnSteering(
  sessionId: string | null,
  targetCommandId: string | undefined,
  enabled: boolean,
  /** The active chat's durable per-message command states. */
  commandStates?: Readonly<Record<string, CommandState>>,
) {
  const owner = useRef<{
    sessionId: string | null;
    pending: Correction | null;
    blocked: boolean;
    delivery?: Delivery;
    refusal?: () => void;
    busy: boolean;
    /** `requestId:state` of the last recorded outcome already re-read. */
    reconciled?: string;
  }>({ sessionId: null, pending: null, blocked: false, busy: false });
  if (owner.current.sessionId !== sessionId) {
    let pending: Correction | null = null,
      blocked = false;
    try {
      pending = retained(sessionId);
    } catch {
      blocked = true;
    }
    owner.current = { sessionId, pending, blocked, busy: false };
  }
  const [, render] = useState(0);
  const [feedback, setFeedback] = useState<{ owner: object; error: string }>();
  const selected = owner.current;
  const recoverRead = useCallback(() => {
    if (owner.current !== selected || !selected.blocked || selected.busy) return;
    try {
      selected.pending = retained(selected.sessionId);
      selected.blocked = false;
      setFeedback(undefined);
      render((n) => n + 1);
    } catch {
      // Keep the original unavailable state; a read retry never dispatches a correction.
    }
  }, [selected]);
  useEffect(() => {
    window.addEventListener(CHAT_STORAGE_CHANGED, recoverRead);
    return () => window.removeEventListener(CHAT_STORAGE_CHANGED, recoverRead);
  }, [recoverRead]);
  const error = selected.busy
    ? ''
    : feedback?.owner === selected
      ? feedback.error
      : selected.blocked
        ? 'Saved correction is unavailable. Keep this draft.'
        : selected.pending
          ? 'Correction delivery not confirmed. Retry checks the original correction.'
          : '';
  // Stable: it reads only the owner ref and state setters, never render values.
  const execute = useCallback(async function execute(
    scope: typeof selected,
    input: Correction,
    delivery?: Delivery,
    onDefinitiveRefusal?: () => void,
  ) {
    if (!scope.sessionId || scope.busy) return;
    scope.busy = true;
    render((n) => n + 1);
    try {
      // Commit before any provider-bound request, including IndexedDB payloads.
      chatStorage.setItem(key(scope.sessionId), JSON.stringify(input));
      await chatStorage.flush(key(scope.sessionId));
      if (chatStorage.failedFor(key(scope.sessionId))) throw Error('storage');
    } catch {
      scope.busy = false;
      setFeedback({ owner: scope, error: 'Could not save the correction. Your draft was kept.' });
      delivery?.('failed');
      return;
    }
    let receipt: Awaited<ReturnType<typeof checkReceipt>>;
    try {
      receipt = await checkReceipt(scope.sessionId, input);
      // Only the server's own matching `uncertain` receipt is re-read: it proves
      // the original correction is retained and still awaiting its provider echo
      // (stdin release plus echo can outlast the server's short wait, notably
      // with screenshots). The same identity is idempotent on every route and
      // never dispatches again. Lost responses keep the explicit Retry path.
      for (const delay of RECEIPT_RECHECK_DELAYS_MS) {
        if (!receipt.receiptPending || owner.current !== scope) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (owner.current !== scope) break;
        receipt = await checkReceipt(scope.sessionId, input);
      }
      if (receipt.receiptPending && owner.current === scope)
        console.warn('[mitzo] Turn correction receipt still pending', {
          code: 'turn_steering_receipt_pending',
          stage: 'receipt_recheck',
          sessionId: scope.sessionId,
          requestId: input.requestId,
        });
    } finally {
      scope.busy = false;
    }
    const { status, refusalProven, diagnosticId } = receipt;
    if (
      status === 'accepted' ||
      status === 'rejected' ||
      status === 'stale_target' ||
      status === 'unconfirmed'
    ) {
      try {
        const saved = retained(scope.sessionId);
        if (saved?.requestId === input.requestId) {
          chatStorage.removeItem(key(scope.sessionId));
          await chatStorage.flush(key(scope.sessionId));
        }
      } catch {
        /* Native identity remains idempotent if a stale receipt survives reload. */
      }
      scope.pending = null;
      scope.delivery = undefined;
      scope.refusal = undefined;
      if (refusalProven) onDefinitiveRefusal?.();
      delivery?.(status === 'accepted' ? 'accepted' : 'failed');
      if (owner.current === scope)
        setFeedback({
          owner: scope,
          error:
            status === 'accepted'
              ? ''
              : status === 'stale_target'
                ? 'That turn has finished. Your correction is still in the input; send it as a new message.'
                : status === 'unconfirmed'
                  ? 'The turn ended before this correction was confirmed, so it may or may not have been applied. Check the reply; your text is kept if you want to resend it.'
                  : 'The correction was not accepted. Your draft was kept.',
        });
    } else {
      scope.pending = input;
      scope.delivery = delivery;
      scope.refusal = onDefinitiveRefusal;
      delivery?.('uncertain');
      if (owner.current === scope)
        setFeedback({
          owner: scope,
          error:
            'Correction delivery not confirmed. Retry checks the original correction.' +
            (diagnosticId ? ` Reference: ${diagnosticId}` : ''),
        });
    }
    render((n) => n + 1);
  }, []);
  const recorded = selected.pending ? commandStates?.[selected.pending.requestId] : undefined;
  const busy = selected.busy;
  useEffect(() => {
    const pending = selected.pending;
    if (owner.current !== selected || !pending || busy || selected.blocked) return;
    if (!recorded || !RECORDED_OUTCOMES.has(recorded)) return;
    const mark = `${pending.requestId}:${recorded}`;
    // One re-read per recorded outcome: a lost re-read keeps the manual Retry.
    if (selected.reconciled === mark) return;
    selected.reconciled = mark;
    void execute(selected, pending, selected.delivery, selected.refusal);
  }, [recorded, busy, selected, execute]);
  return {
    error,
    busy: selected.busy,
    retry: selected.blocked
      ? recoverRead
      : selected.pending
        ? () => void execute(selected, selected.pending!, selected.delivery, selected.refusal)
        : undefined,
    submit: (
      text: string,
      delivery?: Delivery,
      replyToMessageId?: string,
      requestId?: string,
      retainedTargetCommandId?: string,
      onDefinitiveRefusal?: () => void,
      images?: Pick<ImageAttachment, 'data' | 'mediaType'>[],
    ) => {
      const target = retainedTargetCommandId ?? targetCommandId;
      if (!enabled || !sessionId || !target || selected.busy || selected.blocked) {
        delivery?.('failed');
        return;
      }
      if (selected.pending) {
        if (
          selected.pending.text !== text ||
          selected.pending.replyToMessageId !== replyToMessageId ||
          (selected.pending.images?.length ?? 0) !== (images?.length ?? 0) ||
          selected.pending.images?.some(
            (image, index) =>
              image.data !== images?.[index]?.data ||
              image.mediaType !== images?.[index]?.mediaType,
          ) ||
          (requestId !== undefined && selected.pending.requestId !== requestId) ||
          (retainedTargetCommandId !== undefined &&
            selected.pending.targetCommandId !== retainedTargetCommandId)
        ) {
          delivery?.('failed');
          setFeedback({
            owner: selected,
            error: 'Check the previous correction before steering again. Your new text was kept.',
          });
          return;
        }
        void execute(selected, selected.pending, delivery, onDefinitiveRefusal);
        return;
      }
      const parsed = Request.safeParse({
        requestId: requestId ?? createBrowserId(),
        targetCommandId: target,
        text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(images?.length
          ? { images: images.map(({ data, mediaType }) => ({ data, mediaType })) }
          : {}),
      });
      if (!parsed.success) {
        delivery?.('failed');
        setFeedback({
          owner: selected,
          error: 'The correction is invalid or exceeds attachment limits. Your draft was kept.',
        });
        return;
      }
      const input = parsed.data;
      selected.pending = input;
      selected.delivery = delivery;
      selected.refusal = onDefinitiveRefusal;
      void execute(selected, input, delivery, onDefinitiveRefusal);
    },
  };
}
