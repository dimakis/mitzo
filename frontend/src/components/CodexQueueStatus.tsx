import { useEffect, useId, useRef, useState } from 'react';
import { z } from 'zod';
import { ORDINARY_COMMAND_RECEIPT_TIMEOUT_MS } from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { formatUsageReset } from '../lib/formatTime';
import { useMitzoStore } from '@mitzo/client/hooks';
import { ChatStatusMessage } from './ChatStatusMessage';
import { UiIcon } from './UiIcon';
import { ComposerStatusNotice } from './ComposerStatus';
import { useComposerStatusSink, useComposerStatusActive } from '../lib/composer-status-context';
import './CodexQueueStatus.css';

const CapacityRecovery = z.object({
  id: z.string().min(1),
  sourceCommandId: z.string().min(1),
  status: z.enum(['waiting', 'queued', 'running', 'exhausted', 'stopped']),
  nextRetryAt: z.number().int().positive().optional(),
  attempts: z.number().int().min(0).max(5),
  maxAttempts: z.literal(5),
  requiresInspection: z.boolean().optional(),
});
const Queue = z.object({
  paused: z.boolean(),
  connected: z.boolean(),
  canContinue: z.boolean().optional(),
  recovering: z.boolean().optional(),
  recoveryPhase: z.enum(['starting_workspace', 'reconnecting']).optional(),
  queued: z.number().int().nonnegative(),
  interrupted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().optional().default(0),
  retryAvailableAt: z.number().int().positive().optional(),
  /** usage_limit: the provider refused the turn because the account's usage ran out. */
  retryReason: z.enum(['usage_limit']).optional().catch(undefined),
  retryable: z.boolean().optional(),
  requiresRetryConfirmation: z.boolean().optional(),
  retrySourceCommandId: z.string().min(1).max(200).optional(),
  capacityRecovery: CapacityRecovery.optional(),
  operation: z
    .object({
      commandId: z.string().min(1).max(200),
      attempt: z.number().int().positive(),
      state: z.enum([
        'queued',
        'executing',
        'completed',
        'ambiguous_effect',
        'pre_effect_failure',
        'terminal_failure',
      ]),
      effectStatus: z.enum(['unknown', 'completed', 'not_established']).optional(),
      nextAction: z.enum([
        'reconcile_native_outcome',
        'reconcile_completion_phase',
        'retry_admission',
        'wait_for_admission',
        'wait_for_native_outcome',
        'inspect_retained_work',
      ]),
    })
    .optional()
    .catch(undefined),
});
const QueuedCommands = z.object({
  queued: z.array(z.object({ id: z.string(), preview: z.string() })),
  cancelledIds: z.array(z.string()),
  hasMore: z.boolean().optional(),
});

type QueueState = z.infer<typeof Queue>;
type QueuedCommand = z.infer<typeof QueuedCommands>['queued'][number];

const hiddenKey = (sessionId: string) => `mitzo-codex-status-hidden:${sessionId}`;

function isHidden(sessionId: string) {
  try {
    return sessionStorage.getItem(hiddenKey(sessionId)) === '1';
  } catch {
    return false;
  }
}

function setHidden(sessionId: string, hidden: boolean) {
  try {
    if (hidden) sessionStorage.setItem(hiddenKey(sessionId), '1');
    else sessionStorage.removeItem(hiddenKey(sessionId));
  } catch {
    /* This is a local preference only. */
  }
}

export function CodexQueueStatus({
  sessionId,
  deliveryStatus,
  deliveryError,
  deliveryBusy = true,
}: {
  sessionId: string | null;
  deliveryStatus?: string | null;
  deliveryError?: string | null;
  deliveryBusy?: boolean;
}) {
  const statusSink = useComposerStatusSink();
  const combinedStatus = useComposerStatusActive();
  const getTransportConnectionId = useMitzoStore((state) => state.getTransportConnectionId);
  const invalidateSessionMetadata = useMitzoStore((state) => state.invalidateSessionMetadata);
  const queueRevision = useMitzoStore((state) => state.queueRevision);
  const previousQueueRevision = useRef(queueRevision);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [commands, setCommands] = useState<QueuedCommand[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  /** The refusal (source and reset) whose early retry the operator acknowledged. */
  const [earlyRetryArmed, setEarlyRetryArmed] = useState<string | null>(null);
  const [reattaching, setReattaching] = useState(false);
  const [capacityAction, setCapacityAction] = useState<'retry' | 'stop' | null>(null);
  const capacityRequest = useRef<symbol | null>(null);
  const [now, setNow] = useState(Date.now);
  const reattachRequested = useRef<string | null>(null);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const statusTab = useRef<HTMLButtonElement>(null);
  const hideButton = useRef<HTMLButtonElement>(null);
  const swipeStart = useRef<{ x: number; y: number; cancel: boolean } | null>(null);
  const consumeCancelClick = useRef(false);
  const sessionEpoch = useRef(0);
  const previousCollapsed = useRef<boolean | null>(null);
  const drawerId = useId();

  useEffect(() => {
    ++sessionEpoch.current;
    let disposed = false;
    let isCodex = false;
    let pending = false;
    let reading = false;
    let readRequested = false;
    let detailsVersion = 0;
    let detailsController: AbortController | undefined;
    let detailsTimeout: ReturnType<typeof setTimeout> | undefined;
    let queuedCount = 0;
    let lastRead = 0;
    setQueue(null);
    setCommands([]);
    setHasMore(false);
    setError('');
    setNotice('');
    setCancelling(null);
    setContinuing(false);
    setRetrying(false);
    setReattaching(false);
    setCapacityAction(null);
    capacityRequest.current = null;
    reattachRequested.current = null;
    setDrawerOpen(false);
    consumeCancelClick.current = false;
    setCollapsed(sessionId ? isHidden(sessionId) : false);
    if (!sessionId) return;

    const clearDetails = () => {
      if (disposed) return;
      setCommands([]);
      setHasMore(false);
    };
    const invalidateDetails = () => {
      ++detailsVersion;
      clearTimeout(detailsTimeout);
      detailsTimeout = undefined;
      detailsController?.abort();
      detailsController = undefined;
      clearDetails();
    };
    // Details must never hold up the metadata-only count or its next refresh.
    const readCommands = async () => {
      if (detailsController) return;
      const controller = new AbortController();
      detailsController = controller;
      const timeout = setTimeout(() => controller.abort(), 15000);
      detailsTimeout = timeout;
      const version = detailsVersion;
      try {
        const response = await apiFetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue`,
          { signal: controller.signal },
        );
        if (!response.ok) throw new Error('Queue details unavailable');
        const parsed = QueuedCommands.safeParse(await response.json());
        if (!parsed.success) throw new Error('Invalid queue details');
        if (!disposed && version === detailsVersion) {
          setCommands(parsed.data.queued);
          setHasMore(parsed.data.hasMore ?? false);
        }
      } catch {
        // The compact status stays useful while the drawer details refresh.
        if (version === detailsVersion) clearDetails();
      } finally {
        clearTimeout(timeout);
        if (detailsController === controller) {
          detailsController = undefined;
          detailsTimeout = undefined;
        }
      }
    };

    const read = async () => {
      if (disposed || reading) return;
      reading = true;
      lastRead = Date.now();
      try {
        const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/meta`, {
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        // An event during the request invalidated this snapshot. Read again
        // before displaying it, rather than flashing an obsolete count.
        if (disposed || readRequested) return;
        const parsed = Queue.safeParse(data.codexQueue);
        const count = parsed.success ? parsed.data.queued : 0;
        if (count !== queuedCount) {
          queuedCount = count;
          invalidateDetails();
        }
        isCodex = parsed.success;
        pending =
          parsed.success &&
          (!!parsed.data.recovering ||
            parsed.data.queued > 0 ||
            parsed.data.failed > 0 ||
            !!parsed.data.capacityRecovery);
        if (!disposed) {
          setQueue(parsed.success ? parsed.data : null);
          if (!parsed.success || parsed.data.queued === 0) clearDetails();
          setError('');
        }
        if (parsed.success && parsed.data.queued > 0) void readCommands();
      } catch {
        if (!disposed && isCodex)
          setError('Queue status unavailable. Retry to check saved messages.');
      } finally {
        reading = false;
        if (readRequested && !disposed) {
          readRequested = false;
          void read();
        }
      }
    };

    refresh.current = () => {
      invalidateDetails();
      if (reading) readRequested = true;
      return read();
    };
    void read();
    const timer = setInterval(() => {
      if (
        isCodex &&
        document.visibilityState !== 'hidden' &&
        (pending || Date.now() - lastRead >= 30000)
      )
        void read();
    }, 2000);
    const focus = () => {
      if (isCodex) void read();
    };
    window.addEventListener('focus', focus);
    return () => {
      disposed = true;
      invalidateDetails();
      clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [sessionId]);

  useEffect(() => {
    if (previousQueueRevision.current === queueRevision) return;
    previousQueueRevision.current = queueRevision;
    void refresh.current();
  }, [queueRevision]);

  useEffect(() => {
    if (
      !sessionId ||
      !queue ||
      queue.retrySourceCommandId ||
      queue.capacityRecovery ||
      queue.canContinue === true ||
      queue.operation?.effectStatus === 'unknown' ||
      queue.failed === 0 ||
      queue.retryable === false ||
      queue.connected ||
      reattachRequested.current === sessionId
    )
      return;
    reattachRequested.current = sessionId;
    const epoch = sessionEpoch.current;
    setReattaching(true);
    void apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/reattach`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(
            typeof body.error === 'string'
              ? body.error
              : 'Mitzo could not restart the provider yet. The failed turn remains saved.',
          );
        }
        if (epoch === sessionEpoch.current) await refresh.current();
      })
      .catch(() => {
        // Background recovery is reflected by current queue metadata. A failed
        // attempt is not a durable user-action error or proof the turn was lost.
      })
      .finally(() => {
        if (epoch === sessionEpoch.current) {
          // This is an in-flight latch, not a permanent one-shot guard. The
          // metadata poll can now retry a failed/unfinished background start.
          reattachRequested.current = null;
          setReattaching(false);
        }
      });
  }, [queue, sessionId]);

  useEffect(() => {
    if (queue?.capacityRecovery?.status !== 'waiting') return;
    setNow(Date.now());
    // Display only. The server owns the deadline and dispatches every attempt.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [queue?.capacityRecovery?.status, queue?.capacityRecovery?.nextRetryAt]);

  // Re-render once when a server-reported retry wait (an OpenAI retry-after or
  // a usage reset) ends, so the retry action becomes available on time.
  const retryAvailableAt = queue?.retryAvailableAt;
  useEffect(() => {
    if (!retryAvailableAt) return;
    const delay = retryAvailableAt - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(delay + 250, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [retryAvailableAt]);

  useEffect(() => {
    const previous = previousCollapsed.current;
    previousCollapsed.current = collapsed;
    if (previous === null || previous === collapsed) return;
    if (collapsed) statusTab.current?.focus();
    else hideButton.current?.focus();
  }, [collapsed]);

  const delivery = (
    <ChatStatusMessage status={deliveryStatus} error={deliveryError} busy={deliveryBusy} />
  );
  if (!queue) return delivery;
  const sourceRetry = queue.retryable === true && !!queue.retrySourceCommandId;
  const needsPhaseInspection =
    queue.operation?.state === 'completed' &&
    queue.operation.effectStatus === 'unknown' &&
    queue.operation.nextAction !== 'reconcile_completion_phase';
  const operationStatus =
    queue.operation?.state === 'completed' &&
    queue.operation.nextAction === 'reconcile_completion_phase'
      ? 'The response completed. Reconnect to check its follow-up.'
      : needsPhaseInspection
        ? 'The response completed. Check unfinished work before continuing.'
        : queue.operation?.state === 'ambiguous_effect'
          ? 'Check the interrupted turn before continuing. Saved work is preserved.'
          : queue.operation?.state === 'pre_effect_failure'
            ? 'Execution did not start. Check admission before continuing.'
            : queue.operation?.state === 'terminal_failure'
              ? 'Inspect saved work before retrying this turn.'
              : undefined;
  const actionable =
    !!operationStatus ||
    queue.canContinue === true ||
    !!queue.recovering ||
    queue.queued > 0 ||
    queue.failed > 0 ||
    !!queue.capacityRecovery ||
    !!error ||
    !!notice;
  if (!actionable) return delivery;

  const retryWaitSeconds = queue.retryAvailableAt
    ? Math.max(0, Math.ceil((queue.retryAvailableAt - Date.now()) / 1_000))
    : 0;
  const usageLimit = queue.retryReason === 'usage_limit';
  const usageReset = queue.retryAvailableAt ? formatUsageReset(queue.retryAvailableAt) : undefined;
  // A usage reset can be days away. The operator may retry before it after an
  // explicit acknowledgement that the provider may still refuse.
  const beforeUsageReset = usageLimit && retryWaitSeconds > 0;
  const earlyRetryKey = `${queue.retrySourceCommandId ?? ''}:${queue.retryAvailableAt ?? ''}`;
  const earlyRetryConfirming = beforeUsageReset && earlyRetryArmed === earlyRetryKey;
  const usageStatus = !usageLimit
    ? undefined
    : retryWaitSeconds > 0
      ? `Usage limit reached. Resets ${usageReset}. Your message was kept; retry after the reset.`
      : queue.retryAvailableAt
        ? 'Usage limit should have reset. Your message was kept; retry when ready.'
        : 'Usage limit reached. Reset time unknown. Your message was kept; retry after the reset.';

  const capacity = queue.capacityRecovery;
  const canRetry =
    !capacity &&
    queue.failed > 0 &&
    queue.retryable !== false &&
    !queue.recovering &&
    (queue.retrySourceCommandId
      ? sourceRetry && !operationStatus
      : queue.canContinue !== true && queue.connected);
  const capacitySeconds = capacity?.nextRetryAt
    ? Math.max(0, Math.ceil((capacity.nextRetryAt - now) / 1000))
    : 0;
  const capacityStatus = capacity
    ? capacity.requiresInspection && ['stopped', 'exhausted'].includes(capacity.status)
      ? 'Inspect saved progress before continuing. This attempt cannot be retried safely.'
      : capacity.status === 'waiting'
        ? capacitySeconds > 0
          ? `Trying again in ${capacitySeconds}s (attempt ${capacity.attempts + 1} of ${capacity.maxAttempts}).`
          : 'Waiting to continue saved work.'
        : capacity.status === 'queued'
          ? 'Continuation queued. Saved messages keep their order.'
          : capacity.status === 'running'
            ? `Continuing saved work (attempt ${capacity.attempts} of ${capacity.maxAttempts}).`
            : capacity.status === 'exhausted'
              ? `Automatic retries finished (${capacity.attempts} of ${capacity.maxAttempts}). Try again starts a new retry cycle.`
              : 'Automatic attempts stopped. Saved work is preserved.'
    : undefined;
  const status = continuing
    ? 'Continuing chat…'
    : (capacityStatus ??
      (queue.recovering
        ? queue.recoveryPhase === 'starting_workspace'
          ? 'Starting workspace…'
          : 'Reconnecting…'
        : (operationStatus ??
          (queue.canContinue === true && !sourceRetry
            ? 'Chat interrupted. Your work is saved.'
            : queue.failed > 0
              ? queue.retryable === false || (!!queue.retrySourceCommandId && !sourceRetry)
                ? 'This failed turn needs attention and cannot be retried.'
                : (!queue.connected || reattaching) && !sourceRetry
                  ? 'Restarting provider… The failed turn remains saved.'
                  : earlyRetryConfirming
                    ? `The provider may still refuse a retry before the reset (${usageReset}).${queue.requiresRetryConfirmation ? ' Tools already ran in this turn, so a retry may repeat them.' : ''} Retry anyway?`
                    : usageStatus && !queue.requiresRetryConfirmation
                      ? usageStatus
                      : usageStatus
                        ? `${usageStatus} Tools already ran in this turn, so a retry may repeat them.`
                        : retryWaitSeconds > 0
                          ? `OpenAI asked us to wait ${retryWaitSeconds}s before retrying.`
                          : queue.requiresRetryConfirmation
                            ? 'Retrying may repeat tool actions that already ran.'
                            : 'Previous turn failed. Retry when available.'
              : queue.paused
                ? 'Chat interrupted. Your work is saved.'
                : queue.queued > 0
                  ? `${queue.queued} ${queue.queued === 1 ? 'message' : 'messages'} queued`
                  : notice || error || deliveryError || ''))));

  const attention = !!(
    error ||
    notice ||
    deliveryError ||
    (!queue.recovering && !!operationStatus) ||
    (!queue.recovering && queue.failed > 0 && (queue.connected || sourceRetry)) ||
    (capacity && ['stopped', 'exhausted'].includes(capacity.status))
  );
  const hide = () => {
    if (combinedStatus && statusSink) {
      statusSink.close();
      return;
    }
    if (sessionId) {
      setHidden(sessionId, true);
      setCollapsed(true);
    }
  };
  const show = () => {
    if (sessionId) setHidden(sessionId, false);
    setCollapsed(false);
  };
  const continueQueue = async () => {
    if (!sessionId || continuing || retrying) return;
    const epoch = sessionEpoch.current;
    setContinuing(true);
    setError('');
    setNotice('');
    try {
      const signedContinuation = queue?.canContinue === true;
      const connectionId = signedContinuation ? getTransportConnectionId() : undefined;
      if (signedContinuation && !connectionId)
        throw Error('Reconnect using the original sign-in before continuing saved work.');
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/continue`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(
            signedContinuation ? ORDINARY_COMMAND_RECEIPT_TIMEOUT_MS : 15000,
          ),
          ...(connectionId ? { headers: { 'X-Connection-ID': connectionId } } : {}),
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(
          typeof body.error === 'string'
            ? body.error
            : 'Could not continue this chat. Your work is saved. Try again.',
        );
      }
      if (epoch === sessionEpoch.current) {
        invalidateSessionMetadata(sessionId);
        await refresh.current();
      }
    } catch (error) {
      if (epoch === sessionEpoch.current)
        setNotice(
          error instanceof Error
            ? error.message
            : 'Could not continue this chat. Your work is saved. Try again.',
        );
    } finally {
      if (epoch === sessionEpoch.current) setContinuing(false);
    }
  };
  const retryFailed = async () => {
    if (!sessionId || retrying || continuing) return;
    const epoch = sessionEpoch.current;
    setRetrying(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/retry`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            confirmAmbiguous: !!queue.requiresRetryConfirmation,
            ...(queue.retrySourceCommandId ? { sourceCommandId: queue.retrySourceCommandId } : {}),
          }),
          signal: AbortSignal.timeout(sourceRetry ? ORDINARY_COMMAND_RECEIPT_TIMEOUT_MS : 15000),
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(
          typeof body.error === 'string'
            ? body.error
            : 'Could not retry the saved turn. It remains available.',
        );
      }
      if (epoch === sessionEpoch.current) {
        await refresh.current();
      }
    } catch (error) {
      if (epoch === sessionEpoch.current)
        setNotice(
          error instanceof Error
            ? error.message
            : 'Could not retry the saved turn. It remains available.',
        );
    } finally {
      if (epoch === sessionEpoch.current) setRetrying(false);
    }
  };
  const actOnCapacity = async (action: 'retry' | 'stop') => {
    if (!sessionId || !capacity || capacityRequest.current) return;
    if (action === 'retry' && capacity.requiresInspection) return;
    const request = Symbol();
    capacityRequest.current = request;
    const epoch = sessionEpoch.current;
    setCapacityAction(action);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/capacity-${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recoveryId: capacity.id,
            sourceCommandId: capacity.sourceCommandId,
          }),
          signal: AbortSignal.timeout(15000),
        },
      );
      if (epoch !== sessionEpoch.current) return;
      if (response.status === 409) {
        await refresh.current();
        if (epoch === sessionEpoch.current)
          setNotice('Recovery changed. Check its current status.');
        return;
      }
      if (!response.ok) throw new Error();
      await refresh.current();
    } catch {
      if (epoch === sessionEpoch.current)
        setNotice(
          'Could not confirm the recovery change. Check its current status before trying again.',
        );
    } finally {
      if (capacityRequest.current === request) {
        capacityRequest.current = null;
        if (epoch === sessionEpoch.current) setCapacityAction(null);
      }
    }
  };
  const cancel = async (commandId: string) => {
    if (!sessionId || cancelling) return;
    const epoch = sessionEpoch.current;
    setCancelling(commandId);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/codex-queue/${encodeURIComponent(commandId)}/cancel`,
        { method: 'POST', signal: AbortSignal.timeout(15000) },
      );
      if (!response.ok) {
        if (epoch === sessionEpoch.current) {
          setNotice(
            response.status === 409
              ? 'Could not cancel this message. It may have started; check the queue.'
              : 'Could not confirm cancellation. Check the queue.',
          );
        }
      }
    } catch {
      if (epoch === sessionEpoch.current)
        setNotice('Could not confirm cancellation. Check the queue.');
    } finally {
      if (epoch === sessionEpoch.current) {
        await refresh.current();
        setCancelling(null);
      }
    }
  };

  const continueAction =
    !capacity &&
    !needsPhaseInspection &&
    (queue.canContinue === true ||
      (!queue.retrySourceCommandId && queue.paused && queue.connected && queue.queued > 0)) &&
    !queue.recovering
      ? {
          label: continuing ? 'Continuing…' : 'Continue chat',
          disabled: continuing || retrying,
          onClick: () => void continueQueue(),
        }
      : undefined;
  const retryAction = canRetry
    ? {
        label: retrying
          ? 'Retrying…'
          : earlyRetryConfirming
            ? 'Retry before reset anyway'
            : beforeUsageReset
              ? 'Retry after reset'
              : retryWaitSeconds > 0
                ? `Retry in ${retryWaitSeconds}s`
                : queue.requiresRetryConfirmation
                  ? 'Retry despite possible repeats'
                  : 'Retry saved turn',
        // A short OpenAI retry-after wait stays enforced; a usage reset does not.
        disabled: retrying || continuing || (retryWaitSeconds > 0 && !beforeUsageReset),
        onClick: () => {
          if (beforeUsageReset && !earlyRetryConfirming) setEarlyRetryArmed(earlyRetryKey);
          else void retryFailed();
        },
      }
    : undefined;

  if (collapsed && !combinedStatus) {
    return (
      <>
        {deliveryError && delivery}
        <div className="codex-status-anchor">
          <button
            className="codex-queue-status-tab"
            type="button"
            ref={statusTab}
            aria-controls={drawerId}
            aria-expanded="false"
            onClick={show}
          >
            Chat status
          </button>
        </div>
      </>
    );
  }

  return (
    <ComposerStatusNotice
      message={
        deliveryError ||
        error ||
        notice ||
        (queue.recovering && !capacity && !operationStatus ? 'Restoring saved work…' : status)
      }
      tone={
        deliveryError || error
          ? 'danger'
          : attention ||
              operationStatus ||
              queue.canContinue ||
              (queue.paused && queue.queued > 0 && !queue.recovering)
            ? 'warning'
            : 'normal'
      }
      busy={
        continuing ||
        !!queue.recovering ||
        capacity?.status === 'running' ||
        capacity?.status === 'waiting'
      }
      queued={queue.queued}
      action={retryAction ?? (operationStatus ? undefined : continueAction)}
    >
      <div className="codex-status-anchor codex-status-anchor--expanded">
        <aside
          className={`codex-queue-status${attention ? ' codex-queue-status--attention' : ''}`}
          id={drawerId}
          role="status"
          aria-live="polite"
          onPointerDown={(event) => {
            swipeStart.current = {
              x: event.clientX,
              y: event.clientY,
              cancel: !!(event.target as HTMLElement).closest('.codex-queue-status-command button'),
            };
          }}
          onPointerCancel={() => {
            swipeStart.current = null;
          }}
          onPointerUp={(event) => {
            const start = swipeStart.current;
            swipeStart.current = null;
            if (!start) return;
            const horizontalDistance = Math.abs(event.clientX - start.x);
            const verticalDistance = Math.abs(event.clientY - start.y);
            if (start.cancel && horizontalDistance >= 56 && horizontalDistance > verticalDistance) {
              consumeCancelClick.current = true;
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            if (horizontalDistance >= 56 && horizontalDistance > verticalDistance) hide();
          }}
        >
          <div
            className={`codex-queue-status-line${capacity ? ' codex-queue-status-line--capacity' : ''}`}
          >
            {attention ? (
              <span className="codex-queue-status-attention" role="img" aria-label="Attention">
                <UiIcon name="warning" size={16} />
              </span>
            ) : (
              <UiIcon name={queue.recovering ? 'loading' : 'queue'} size={16} />
            )}
            <strong>{status}</strong>
            {capacity && (
              <>
                <span className="codex-queue-capacity-context">
                  Continues from saved progress; earlier tool results are kept.
                </span>
                <button
                  type="button"
                  className="codex-queue-status-continue"
                  disabled={
                    !!capacityAction ||
                    !!capacity.requiresInspection ||
                    capacity.status === 'queued' ||
                    capacity.status === 'running'
                  }
                  onClick={() => void actOnCapacity('retry')}
                >
                  {capacityAction === 'retry' ? 'Requesting…' : 'Try again'}
                </button>
                {['waiting', 'queued', 'running'].includes(capacity.status) && (
                  <button
                    type="button"
                    className="codex-queue-status-continue"
                    disabled={!!capacityAction}
                    onClick={() => void actOnCapacity('stop')}
                  >
                    {capacityAction === 'stop' ? 'Stopping…' : 'Stop'}
                  </button>
                )}
              </>
            )}
            {continueAction && (
              <button
                type="button"
                className="codex-queue-status-continue"
                disabled={continueAction.disabled}
                onClick={continueAction.onClick}
              >
                {continueAction.label}
              </button>
            )}
            {retryAction && (
              <button
                type="button"
                className="codex-queue-status-continue"
                disabled={retryAction.disabled}
                onClick={retryAction.onClick}
              >
                {retryAction.label}
              </button>
            )}
            {queue.queued > 0 && (
              <button
                type="button"
                className="codex-queue-status-drawer-toggle"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen((open) => !open)}
              >
                {drawerOpen ? 'Close queue' : 'Review queue'}
              </button>
            )}
            <button
              type="button"
              className="codex-queue-status-hide"
              ref={hideButton}
              onClick={hide}
              aria-label="Hide status"
            >
              <UiIcon name="close" size={16} />
            </button>
          </div>
          {drawerOpen && queue.queued > 0 && (
            <div className="codex-queue-status-drawer" aria-label="Queued messages">
              {hasMore && commands.length === 100 && <p>Showing first 100 waiting messages.</p>}
              {commands.length > 0 ? (
                commands.map((command) => (
                  <div className="codex-queue-status-command" key={command.id}>
                    <span>{command.preview}</span>
                    <button
                      type="button"
                      disabled={cancelling === command.id}
                      onPointerDown={() => {
                        // A new pointer action is a deliberate new cancellation
                        // attempt if the browser suppressed the swipe's click.
                        consumeCancelClick.current = false;
                      }}
                      onClick={(event) => {
                        // Keyboard activation has detail 0 and must never be
                        // swallowed by a stale pointer gesture.
                        if (consumeCancelClick.current && event.detail !== 0) {
                          consumeCancelClick.current = false;
                          return;
                        }
                        consumeCancelClick.current = false;
                        void cancel(command.id);
                      }}
                    >
                      {cancelling === command.id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  </div>
                ))
              ) : (
                <p>Checking queued messages…</p>
              )}
            </div>
          )}
          {(deliveryError || error || notice) && status !== (deliveryError || error || notice) && (
            <p role="alert">{deliveryError || error || notice}</p>
          )}
          {error && (
            <button type="button" onClick={() => void refresh.current()}>
              Retry
            </button>
          )}
        </aside>
      </div>
    </ComposerStatusNotice>
  );
}
