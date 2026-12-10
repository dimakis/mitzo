import {
  CodexServerRequestResolvedError,
  CodexTurnCompletedError,
  CodexTransportError,
  CodexHostToolRequestError,
  type CodexLifecycleTransport,
} from './codex-app-server-client.js';
import type { FrozenHostCodexBootstrapLease } from './frozen-host-codex-bootstrap.js';
import { HostToolAdmissionDeadline } from './host-tool-admission-deadline.js';
import { createLogger } from './logger.js';
import { observeLocalCodexPhase } from './local-codex-observation.js';
import { findSessionRuntimeError } from './session-runtime-error.js';
import { codexLifecycleFailure } from './codex-lifecycle-failure.js';
import { withWorkspaceCheckScope } from './workspace-check-scope.js';

const log = createLogger('owned-codex-lifecycle-bridge');
/** Consecutive admission refusals after which the agent is told to stop retrying. */
const maxConsecutiveAdmissionRefusals = 3;
const unavailable = () => new Error('Owned Codex lifecycle unavailable');

/** Installs native lifecycle restrictions before bootstrap, then hands that exact
 * client to one conversation owner. The lease getter is server composition,
 * never request data. Closing preserves provider/workspace custody; this bridge
 * neither retries effects nor creates or rebinds a replacement transport.
 */
export class OwnedCodexLifecycleBridge {
  readonly lifecycle: CodexLifecycleTransport;
  #owner?: CodexLifecycleTransport;
  #lease?: FrozenHostCodexBootstrapLease;
  #attachmentAttempted = false;
  #closed = false;
  #leaseClosed = false;
  #abort = new AbortController();
  #notificationTail?: Promise<void>;
  #pendingNotificationBytes = 0;
  #pendingNotifications = 0;
  #consecutiveAdmissionRefusals = 0;

  constructor(
    private readonly currentLease: () => FrozenHostCodexBootstrapLease | undefined,
    private readonly options: {
      admissionTimeoutMs?: number;
      maxPendingNotificationBytes?: number;
    } = {},
  ) {
    this.lifecycle = Object.freeze({
      onNotification: (method, params) => {
        try {
          if (this.#closed) throw unavailable();
          if (!this.#owner) {
            // These bootstrap observations have no conversation execution or
            // host-tool effects. They confer no login or execution authority;
            // the bootstrap lease independently verifies account and file custody.
            if (method === 'account/updated' || method === 'account/rateLimits/updated') return;
            if (
              method === 'remoteControl/status/changed' &&
              params.status === 'disabled' &&
              params.environmentId === null
            )
              return;
            if (
              method === 'account/login/completed' &&
              params.loginId === null &&
              params.success === true &&
              params.error === null
            )
              return;
            // Every other unsolicited notification refuses, including remote
            // execution, another login flow and pre-attachment thread/turn events.
            throw unavailable();
          }
          const lease = this.#lease;
          if (!lease) throw unavailable();
          const prior = this.#notificationTail;
          const qualification = prior
            ? undefined
            : this.qualifyCredentialRefresh(lease, this.#abort.signal);
          // Every started asynchronous operation gets a rejection observer in
          // this turn, including quota/serialization failure before enqueue.
          if (qualification) void qualification.catch(() => {});
          const deliver = () => {
            this.assertCurrentSync();
            this.#owner!.onNotification(method, params);
          };
          if (qualification || prior) {
            const bytes = Buffer.byteLength(method) + Buffer.byteLength(JSON.stringify(params));
            if (
              this.#pendingNotificationBytes + bytes >
                (this.options.maxPendingNotificationBytes ?? 8 * 1024 * 1024) ||
              this.#pendingNotifications >= 4096
            )
              throw unavailable();
            this.#pendingNotificationBytes += bytes;
            this.#pendingNotifications++;
            const pending = (prior ?? Promise.resolve())
              .then(() =>
                prior ? this.qualifyCredentialRefresh(lease, this.#abort.signal) : qualification,
              )
              .then(deliver);
            this.#notificationTail = pending;
            const settled = () => {
              this.#pendingNotificationBytes -= bytes;
              this.#pendingNotifications--;
              if (this.#notificationTail === pending) this.#notificationTail = undefined;
            };
            void pending.then(settled, (error) => {
              settled();
              this.closeUnexpected(error, 'notification');
            });
          } else deliver();
        } catch (error) {
          this.closeUnexpected(error, 'notification');
          throw findSessionRuntimeError(error) ?? unavailable();
        }
      },
      // One host tool request is one workspace-check scope: its admission,
      // execution and response checks may reuse one physical validation.
      onRequest: (method, params, signal, context) =>
        withWorkspaceCheckScope(async () => {
          let originalLease: FrozenHostCodexBootstrapLease | undefined;
          let preExecutionRefusal: CodexHostToolRequestError | undefined;
          let stage: 'host_tool_admission' | 'host_tool_execution' | 'host_tool_response' =
            'host_tool_admission';
          const requestId = context?.requestId;
          try {
            if (!this.#owner) throw unavailable();
            signal.throwIfAborted();
            const captured = this.#lease;
            if (!captured) throw unavailable();
            originalLease = captured;
            if (this.#notificationTail) await this.#notificationTail;
            const qualification = this.qualifyCredentialRefresh(captured, signal);
            if (qualification) await qualification;
            const lease = this.assertCurrentSync();
            originalLease = lease;
            context?.registerResponseFence?.(() => {
              signal.throwIfAborted();
              this.assertCurrentSync();
            });
            await observeLocalCodexPhase('host_tool_admission', () =>
              this.admit(lease, signal, method === 'item/tool/call'),
            );
            this.#consecutiveAdmissionRefusals = 0;
            signal.throwIfAborted();
            this.assertCurrentSync();
            const requestContext =
              context && method === 'item/tool/call'
                ? Object.freeze({
                    ...context,
                    registerPreExecutionRefusal: (error: CodexHostToolRequestError) => {
                      if (
                        method === 'item/tool/call' &&
                        error instanceof CodexHostToolRequestError &&
                        ['invalid_tool_request', 'tool_unavailable'].includes(error.category)
                      )
                        preExecutionRefusal = error;
                    },
                  })
                : context;
            stage = 'host_tool_execution';
            const result = await observeLocalCodexPhase('host_tool_execution', async () => {
              try {
                return await this.#owner!.onRequest(
                  method,
                  params,
                  AbortSignal.any([signal, this.#abort.signal]),
                  ...(requestContext ? [requestContext] : []),
                );
              } catch (error) {
                // Preserve the exact safe-refusal and cancellation witnesses. An
                // unexpected failure gets one reference before its phase ends.
                if (
                  (preExecutionRefusal !== undefined && error === preExecutionRefusal) ||
                  signal.aborted ||
                  this.#closed
                )
                  throw error;
                throw codexLifecycleFailure(error, 'host_tool_execution');
              }
            });
            // The existing conversation/tool ledger owns any effects already
            // completed by the callback. Failure here never asserts no execution.
            stage = 'host_tool_response';
            const qualificationAfter = this.qualifyCredentialRefresh(lease, signal);
            if (qualificationAfter) await qualificationAfter;
            signal.throwIfAborted();
            this.assertCurrentSync();
            return result;
          } catch (error) {
            if (stage === 'host_tool_admission' && error instanceof HostToolAdmissionDeadline) {
              if (method === 'item/tool/call') {
                // An admission over its bound refuses this tool call only,
                // provided the request, transport and original lease are all
                // still current.
                let current = false;
                try {
                  signal.throwIfAborted();
                  current = !this.#closed && this.assertCurrentSync() === originalLease;
                } catch {
                  /* A changed owner keeps the existing retirement below. */
                }
                if (current) throw this.refuseAdmission(error);
              } else {
                // Approval and user-input requests keep the reviewed transport
                // closure: Codex's handling of an error reply to them is unverified.
                this.close(new CodexTransportError('timeout', { reason: error.code }));
              }
            }
            let safelyRefused = false;
            if (preExecutionRefusal !== undefined && error === preExecutionRefusal) {
              try {
                signal.throwIfAborted();
                safelyRefused = this.assertCurrentSync() === originalLease;
              } catch {
                /* Changed authority still retires the original transport. */
              }
            }
            let requestAlreadyResolved = false;
            if (
              signal.aborted &&
              (signal.reason instanceof CodexServerRequestResolvedError ||
                (signal.reason instanceof CodexTurnCompletedError &&
                  signal.reason.threadId === params.threadId &&
                  signal.reason.turnId === params.turnId)) &&
              signal.reason.requestId === requestId &&
              originalLease &&
              !this.#abort.signal.aborted
            ) {
              try {
                requestAlreadyResolved = this.assertCurrentSync() === originalLease;
              } catch {
                /* A revoked/replaced owner still closes the lease. */
              }
            }
            const reviewed = findSessionRuntimeError(error);
            if (!requestAlreadyResolved && !safelyRefused) this.closeUnexpected(error, stage);
            throw safelyRefused ? error : (reviewed ?? unavailable());
          }
        }),
      onClose: (error) => this.closeUnexpected(error, 'transport'),
    } satisfies CodexLifecycleTransport);
  }

  /** Public issuer-key reads may await; no native event or result is delivered
   * until the unchanged synchronous account/operator/response fences pass. */
  private qualifyCredentialRefresh(
    lease: FrozenHostCodexBootstrapLease,
    signal: AbortSignal,
  ): void | Promise<void> {
    signal.throwIfAborted();
    if (
      this.#closed ||
      this.#abort.signal.aborted ||
      this.#lease !== lease ||
      this.currentLease() !== lease
    )
      throw unavailable();
    return lease.qualifyCredentialRefresh?.(signal);
  }

  /** A bounded refusal policy: retry while the host is briefly busy; after
   * consecutive refusals tell the agent to stop and report, still without
   * closing the turn. Any admission that completes resets the count. */
  private refuseAdmission(deadline: HostToolAdmissionDeadline): CodexHostToolRequestError {
    const consecutiveRefusals = ++this.#consecutiveAdmissionRefusals;
    if (consecutiveRefusals < maxConsecutiveAdmissionRefusals)
      return new CodexHostToolRequestError('tool_admission_timeout', deadline.diagnosticId);
    log.error('Host tool admissions keep exceeding their bound; the agent is told to stop', {
      code: 'host_tool_admission_exhausted',
      diagnosticId: deadline.diagnosticId,
      consecutiveRefusals,
    });
    return new CodexHostToolRequestError('tool_admission_exhausted', deadline.diagnosticId);
  }

  private async admit(
    lease: FrozenHostCodexBootstrapLease,
    signal: AbortSignal,
    refusable: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    const current = AbortSignal.any([signal, this.#abort.signal, controller.signal]);
    const boundMs = this.options.admissionTimeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      // Over its bound, a tool call's admission refuses only that call: the
      // in-flight check is cancelled with a deadline reason that owners treat
      // as benign (no lease retirement), the transport and turn stay alive,
      // and the next call re-validates in full (operator decision, 8 Dec).
      // Other host requests keep the transport closure (see onRequest).
      const deadline = new HostToolAdmissionDeadline(boundMs);
      log.warn(
        refusable
          ? 'Host tool admission exceeded its bound; refusing this call only'
          : 'Host request admission exceeded its bound; closing the transport',
        { code: deadline.code, diagnosticId: deadline.diagnosticId, boundMs },
      );
      controller.abort(deadline);
    }, boundMs);
    let abort: () => void = () => {};
    try {
      await Promise.race([
        Promise.resolve().then(() => {
          current.throwIfAborted();
          return lease.assertToolCurrent ? lease.assertToolCurrent(current) : lease.assertCurrent();
        }),
        new Promise<never>((_, reject) => {
          abort = () => reject(current.reason);
          current.addEventListener('abort', abort, { once: true });
          if (current.aborted) abort();
        }),
      ]);
      current.throwIfAborted();
    } finally {
      clearTimeout(timer);
      current.removeEventListener('abort', abort);
    }
  }

  private assertCurrentSync(): FrozenHostCodexBootstrapLease {
    const lease = this.currentLease();
    if (this.#closed || !this.#lease || lease !== this.#lease) throw unavailable();
    lease.assertCurrentSync();
    if (this.#closed || this.currentLease() !== lease) throw unavailable();
    return lease;
  }

  /** Wrap an unexpected failure only when it can be the first close reason:
   * rejections after closure must not retain, and so evict, more causes. */
  private closeUnexpected(error: unknown, stage: Parameters<typeof codexLifecycleFailure>[1]) {
    if (this.#closed) return;
    this.close(codexLifecycleFailure(error, stage));
  }

  private close(reason: Error = unavailable()): void {
    const firstClose = !this.#closed;
    this.#closed = true;
    this.#abort.abort(unavailable());
    // Transport closure may precede publication of the bootstrap lease. Keep
    // the closed state and also close a lease discovered by a delayed attach.
    if (!this.#lease) {
      try {
        this.#lease = this.currentLease();
      } catch {
        /* Missing authority cannot revive a closed bridge. */
      }
    }
    // Record the bounded cause before lease.close synchronously reenters the
    // native onClose callback with its generic connection error.
    if (firstClose && this.#owner) {
      try {
        this.#owner.onClose(reason);
      } catch {
        /* An observer cannot revive this transport or expose provider text. */
      }
    }
    if (this.#lease && !this.#leaseClosed) {
      this.#leaseClosed = true;
      try {
        this.#lease.close();
      } catch {
        /* Preserve custody even when transport shutdown fails. */
      }
    }
  }

  /** Consumed by the conversation's synchronous createClient callback after
   * bootstrap has independently qualified this lease. No native launch occurs.
   */
  attach(callbacks: CodexLifecycleTransport): FrozenHostCodexBootstrapLease['client'] {
    if (this.#closed) {
      this.close();
      throw unavailable();
    }
    if (this.#attachmentAttempted) throw unavailable();
    this.#attachmentAttempted = true;
    try {
      const lease = this.currentLease();
      if (!lease) throw unavailable();
      this.#lease = lease;
      this.assertCurrentSync();
      const owner: CodexLifecycleTransport = {
        onNotification: callbacks.onNotification.bind(callbacks),
        onRequest: callbacks.onRequest.bind(callbacks),
        onClose: callbacks.onClose.bind(callbacks),
      };
      if (this.#closed || this.currentLease() !== lease) throw unavailable();
      this.#owner = owner;
      return lease.client;
    } catch {
      // No owner exists yet to observe a close reason, so a lifecycle
      // reference here would be retained without any durable consumer.
      this.close();
      throw unavailable();
    }
  }
}
