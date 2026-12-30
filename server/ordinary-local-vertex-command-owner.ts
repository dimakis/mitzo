import { effectiveCommandPayload, type EventStore } from './event-store.js';
import { isDeepStrictEqual } from 'node:util';
import { checkSkillTool } from '@mitzo/harness';
import type { OrdinarySkillContext } from '@mitzo/protocol';
import {
  OrdinarySdkInterruptTargetSchema,
  type OrdinarySdkInterruptTarget,
  type ExecutionToken,
} from '@mitzo/protocol';
import type { OrdinaryLocalCommandAdmission, OrdinarySdkTurnRefusal } from '@mitzo/protocol';
import {
  assertOrdinarySynchronousFence,
  type OrdinaryTurnLifecycle,
} from './ordinary-turn-lifecycle.js';
import type { OrdinarySdkTurnEvidence } from './ordinary-sdk-turn-evidence.js';
import type {
  OrdinarySdkQueryControl,
  OrdinarySdkCommandToolAuthority,
} from './ordinary-local-vertex-sdk-query.js';
import {
  ordinarySdkRetryCommandId,
  readOwnedVertexRetrySource,
} from './ordinary-local-vertex-queue.js';
import { createLogger } from './logger.js';

const log = createLogger('ordinary-sdk-command-owner');

/** A FIFO controller for one existing SDK query. The durable queue is the existing
 * ordinary/send ledger; this object only tracks the live query's active command. */
type ActiveSdkCommand = {
  commandId: string;
  execution: ExecutionToken;
  skillContext?: OrdinarySkillContext;
  inputReleased: boolean;
};
export class OrdinaryLocalVertexCommandOwner {
  #active?: ActiveSdkCommand;
  #pending: string[] = [];
  #serial: Promise<void> = Promise.resolve();
  #failed = false;
  #inputUuid?: string;
  #inputDispatched?: string;
  #dispatchingCommandId?: string;
  #paused = false;
  #inputYielded = false;
  #resultObserved = false;
  #resultDeliveryPending = false;
  #deferredStop?: { requestId: string; resolve(): void; reject(error: unknown): void };
  #interruptTargets = new WeakMap<object, { active: ActiveSdkCommand; native: object }>();
  /** Commands shown as waiting behind another turn; each later shows running. */
  #shownQueued = new Set<string>();
  /** Waited commands shown as running; each must end in a durable final state. */
  #shownRunning = new Set<string>();
  constructor(
    private readonly owners: {
      store: EventStore;
      sessionId: string;
      assertCurrent(): Promise<void> | void;
      assertCurrentSync?(): void;
      turnLifecycle?(commandId: string): OrdinaryTurnLifecycle | undefined;
      turnEvidence?: OrdinarySdkTurnEvidence;
      ownsClaim?(commandId: string): boolean;
      onTerminal?(commandId: string): void;
      /** Live delivery of a display-state event just appended with its seq. */
      publish?(event: Record<string, unknown>): void;
      query: Partial<OrdinarySdkQueryControl> & {
        applySettings?(selection: OrdinaryLocalCommandAdmission['selection']): Promise<void>;
        setModel(model: string): Promise<void>;
        setMaxThinkingTokens(tokens: number | null): Promise<void>;
        push(
          commandId: string,
          admission: Readonly<OrdinaryLocalCommandAdmission>,
          payload: Readonly<Record<string, unknown>>,
        ): Promise<void> | void;
        abort(): void;
      };
      /** Exact configured model/thinking mapping; unknown snapshots must throw. */
      settings(selection: OrdinaryLocalCommandAdmission['selection']): {
        model: string;
        thinkingTokens: number | null;
      };
    },
  ) {}
  activeCommandId(): string | undefined {
    return this.#active?.commandId ?? this.#dispatchingCommandId;
  }
  /** Whether this owner will run its queued commands without an explicit
   * Continue. A paused (Stop/failure) or retired owner will not. */
  drainingQueue(): boolean {
    return !this.#paused && !this.#failed;
  }
  /** Durable display state, so a new owner after a restart continues it. */
  #displayedState(commandId: string): string | undefined {
    try {
      return this.owners.store.getLatestCommandDisplayState?.(this.owners.sessionId, commandId);
    } catch (error) {
      log.warn('SDK command display state could not be read', {
        stage: 'command_state',
        code: 'sdk_command_state_unreadable',
        sessionId: this.owners.sessionId,
        commandId,
        cause: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  }
  /** A command shown as running ends with a final state so no view keeps it
   * "answering" after its turn (Codex records the same through its own events). */
  #showFinal(
    commandId: string,
    commandState: 'completed' | 'interrupted' | 'failed' | 'cancelled',
  ) {
    this.#shownQueued.delete(commandId);
    if (this.#shownRunning.delete(commandId)) this.#showCommandState(commandId, commandState);
  }
  /** Display state only. A failed write never changes admission or dispatch.
   * The durable append and its live delivery happen in one synchronous step, so
   * watchers receive it in sequence rather than only from a later re-delivery. */
  #showCommandState(
    commandId: string,
    commandState: 'queued' | 'running' | 'completed' | 'interrupted' | 'failed' | 'cancelled',
  ) {
    const { sessionId } = this.owners;
    // This owner shows "queued" only for a command waiting behind another.
    const waiting = commandState === 'queued' ? { behindTurn: true } : {};
    let seq: number;
    try {
      seq = this.owners.store.append(sessionId, 'ordinary_command_state', {
        messageId: commandId,
        commandState,
        ...waiting,
      });
    } catch (error) {
      log.warn('SDK command display state could not be saved', {
        stage: 'command_state',
        code: 'sdk_command_state_unsaved',
        sessionId: this.owners.sessionId,
        commandId,
        commandState,
        cause: error instanceof Error ? error.name : typeof error,
      });
      return;
    }
    if (!this.owners.publish) return;
    try {
      this.owners.publish({
        v: 2,
        type: 'ordinary_command_state',
        sessionId,
        messageId: commandId,
        commandState,
        ...waiting,
        seq,
        prevSessionSeq: this.owners.store.getSessionPredecessorSeq(sessionId, seq),
      });
    } catch (error) {
      // Durable already: a later re-delivery or reload still shows it.
      log.warn('SDK command display state could not be delivered live', {
        stage: 'command_state',
        code: 'sdk_command_state_undelivered',
        sessionId,
        commandId,
        commandState,
        seq,
        cause: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  #turnLifecycle(commandId: string): OrdinaryTurnLifecycle | undefined {
    const lifecycle = this.owners.turnLifecycle?.(commandId);
    // Shared commands use this owner-issued namespace. A durable queue entry
    // preserves content and identity, but cannot recreate its source grant.
    if (commandId.startsWith('collaboration:') && !lifecycle)
      throw Error('Original shared SDK source authority unavailable; review the queued command');
    return lifecycle;
  }
  captureInterruptTarget(): OrdinarySdkInterruptTarget | undefined {
    return this.#captureInterruptTarget(false);
  }
  #captureInterruptTarget(stopping: boolean): OrdinarySdkInterruptTarget | undefined {
    if (
      this.#failed ||
      (this.#paused && !stopping) ||
      !this.#active ||
      !this.#inputUuid ||
      !this.owners.turnEvidence
    )
      return;
    const native = this.owners.query.captureInterruptTarget?.();
    if (!native) return;
    const captured = this.owners.turnEvidence.interruptTarget(
      this.#active.commandId,
      this.#inputUuid,
      this.#active.execution,
    );
    Object.freeze(captured.execution);
    const target = Object.freeze(captured);
    this.#interruptTargets.set(target, { active: this.#active, native });
    return target;
  }
  /** Stop is a retained queue decision even outside the native interrupt window.
   * Pre-input work is cancelled at its final yield; yielded work waits for its
   * exact acknowledgement; a completing result keeps its original settlement. */
  async stop(requestId: string): Promise<void> {
    const active = this.#active;
    if (!active || this.#failed || !this.owners.assertCurrentSync)
      throw Error('Original SDK stop owner unavailable');
    assertOrdinarySynchronousFence(active.commandId, () => this.owners.assertCurrentSync!());
    this.#paused = true;
    const stopped = this.owners.store.transitionExecution(active.execution, 'STOPPING');
    if (!stopped.applied && stopped.status !== 'already_stopping')
      throw Error('Original SDK stop execution unavailable');
    const target = this.#captureInterruptTarget(true);
    if (target) {
      const outcome = await this.interruptIfCurrent(requestId, target);
      if (outcome !== 'requested') throw Error(`SDK stop outcome: ${outcome}`);
    } else if (this.#inputYielded && !this.#inputUuid && !this.#resultObserved) {
      await new Promise<void>((resolve, reject) => {
        this.#deferredStop = { requestId, resolve, reject };
      });
    }
  }
  /** A shared Stop can address an admitted input before a native echo exists.
   * Yielded/foreign inputs keep the native target's existing uncertainty rules. */
  /** A command's execution has begun: if the runtime ends now, runtimeEnded()
   * settles that turn with its own notice. A command still in preparation has
   * no execution and keeps the visible startup failure path. */
  turnRunning(): boolean {
    return !!this.#active;
  }
  /** A user Stop is in progress for the exact active turn. The CLI then
   * cancels its in-flight hook and permission callbacks; that cancellation is
   * the requested interrupt, not lost authority. */
  stopRequested(): boolean {
    return !this.#failed && this.#stoppingActive();
  }
  /** True only while the exact active execution is STOPPING. */
  #stoppingActive(): boolean {
    const session = this.owners.store.getSession(this.owners.sessionId);
    return (
      !!this.#active &&
      session?.executionPhase === 'STOPPING' &&
      session.executionId === this.#active.execution.executionId &&
      session.executionGeneration === this.#active.execution.generation
    );
  }
  /** Stop escalation for a turn that did not settle after its Stop: the native
   * process ignored or lost the interrupt. Settle the exact stopped execution
   * and close this SDK query (its CLI process). The conversation continues from
   * its saved SDK history through the ordinary cold-resume path. The provider
   * outcome stays unconfirmed: no result was observed, so none is recorded. */
  escalateStop(): { commandId: string; inputAcknowledged: boolean } | undefined {
    const active = this.#active;
    // An observed result is already settling this exact turn (as stopped);
    // closing the query now would turn that settlement into a runtime failure.
    if (
      !active ||
      this.#failed ||
      this.#resultObserved ||
      !this.#stoppingActive() ||
      !this.owners.assertCurrentSync
    )
      return undefined;
    assertOrdinarySynchronousFence(active.commandId, () => this.owners.assertCurrentSync!());
    const transition = this.owners.store.transitionExecution(
      active.execution,
      'TERMINAL',
      'stopped',
    );
    if (!transition.applied) throw Error('Original SDK stop escalation execution unavailable');
    const inputAcknowledged = !!this.#inputUuid;
    const neverYielded = !this.#inputYielded && !inputAcknowledged;
    // Escalation can arrive while dispatch still awaits settings preparation.
    // An input proven never yielded is cancelled positively, as a pre-input
    // Stop would be; leaving its claim uncertain would block the chat.
    if (neverYielded) {
      this.owners.store.completeOrdinaryLocalVertexCommand(active.commandId);
      this.owners.store.failSendCommand(active.commandId, 'Cancelled before SDK dispatch');
    }
    this.#failed = true;
    this.#paused = true;
    this.#active = undefined;
    this.#inputUuid = undefined;
    this.#inputDispatched = undefined;
    this.#inputYielded = false;
    this.#pending = this.#pending.filter((id) => id !== active.commandId);
    this.#showFinal(active.commandId, neverYielded ? 'cancelled' : 'interrupted');
    const deferred = this.#deferredStop;
    this.#deferredStop = undefined;
    deferred?.resolve();
    this.owners.onTerminal?.(active.commandId);
    this.owners.query.abort();
    return { commandId: active.commandId, inputAcknowledged };
  }
  /** The SDK query ended without settling its active turn: the CLI exited or
   * crashed, this owner aborted after an identity, authority or store failure,
   * or the query loop stopped early. Retire this owner (it never dispatches
   * again) and return the exact command, its execution if one began and
   * whether its input was released to the CLI, so the caller settles it.
   * Undefined when no command was in flight: a matched result, Stop or
   * escalation already settled it. */
  runtimeEnded():
    | { sessionId: string; commandId: string; execution?: ExecutionToken; inputYielded: boolean }
    | undefined {
    const active = this.#active;
    const commandId = active?.commandId ?? this.#dispatchingCommandId;
    // The final input fence runs before the prompt is yielded to the CLI, so
    // an input that never passed it is proven undelivered.
    const inputYielded = !!active && (this.#inputYielded || !!this.#inputUuid);
    this.#failed = true;
    this.#paused = true;
    this.#active = undefined;
    this.#dispatchingCommandId = undefined;
    this.#inputUuid = undefined;
    this.#inputDispatched = undefined;
    this.#inputYielded = false;
    // A Stop awaiting this turn's echo is honoured: the turn has ended.
    const deferred = this.#deferredStop;
    this.#deferredStop = undefined;
    deferred?.resolve();
    if (!commandId) return;
    this.#pending = this.#pending.filter((id) => id !== commandId);
    // The caller settles the provider outcome; for display the turn has ended.
    this.#showFinal(commandId, inputYielded ? 'interrupted' : 'cancelled');
    if (active) this.owners.onTerminal?.(commandId);
    return {
      sessionId: this.owners.sessionId,
      commandId,
      inputYielded,
      ...(active ? { execution: active.execution } : {}),
    };
  }
  async stopBeforeInput(commandId: string, requestId: string): Promise<boolean> {
    if (
      this.#active?.commandId !== commandId ||
      this.#inputYielded ||
      this.#inputUuid ||
      this.#resultObserved
    )
      return false;
    await this.stop(requestId);
    return true;
  }
  #cancelStoppedInput(): boolean {
    if (
      !this.#active ||
      this.#inputYielded ||
      this.owners.store.getSession(this.owners.sessionId)?.executionPhase !== 'STOPPING'
    )
      return false;
    const { commandId, execution } = this.#active;
    if (!this.owners.store.transitionExecution(execution, 'TERMINAL', 'stopped').applied)
      throw Error('Original SDK pre-input cancellation unavailable');
    this.owners.store.completeOrdinaryLocalVertexCommand(commandId);
    this.owners.store.failSendCommand(commandId, 'Cancelled before SDK dispatch');
    this.#active = undefined;
    this.#inputDispatched = undefined;
    this.#pending = this.#pending.filter((id) => id !== commandId);
    this.#showFinal(commandId, 'cancelled');
    this.owners.onTerminal?.(commandId);
    return true;
  }
  async interruptIfCurrent(requestId: string, target: OrdinarySdkInterruptTarget) {
    const witness = this.#interruptTargets.get(target);
    if (
      !witness ||
      this.#failed ||
      !this.owners.assertCurrentSync ||
      this.#active !== witness.active ||
      this.#inputUuid !== target.providerTurnId ||
      !this.owners.query.interruptIfCurrent
    )
      return 'stale_target' as const;
    assertOrdinarySynchronousFence(target.commandId, () => this.owners.assertCurrentSync!());
    const claim = this.owners.store.claimOrdinarySdkInterrupt(
      this.owners.sessionId,
      requestId,
      OrdinarySdkInterruptTargetSchema.parse(target),
    );
    if (!claim) return 'stale_target' as const;
    if (!claim.fresh) return 'uncertain' as const;
    this.#paused = true;
    if (this.#active !== witness.active || this.#inputUuid !== target.providerTurnId)
      throw Error('Original SDK interruption claim remains uncertain');
    return (await this.owners.query.interruptIfCurrent(witness.native))
      ? ('requested' as const)
      : ('uncertain' as const);
  }
  /** The SDK may await credential/account renewal after queue insertion. This
   * exact active command fence runs at the final user-input yield instead. */
  assertInputCurrent(commandId: string): boolean {
    if (
      this.#failed ||
      !this.owners.assertCurrentSync ||
      this.#active?.commandId !== commandId ||
      this.#inputDispatched !== commandId ||
      this.#inputUuid !== undefined
    )
      throw Error('Original SDK input command identity unavailable');
    assertOrdinarySynchronousFence(commandId, () => this.owners.assertCurrentSync!());
    if (this.#cancelStoppedInput()) return false;
    assertOrdinarySynchronousFence(commandId, () =>
      this.#turnLifecycle(commandId)?.beforeDispatch(commandId),
    );
    this.#assertSkillContext(this.#active);
    this.#active.inputReleased = true;
    this.#inputYielded = true;
    return true;
  }
  #assertSkillContext(active: ActiveSdkCommand): void {
    const context = this.owners.store.getOrdinarySkillContext(
      this.owners.sessionId,
      active.commandId,
    );
    if (
      !isDeepStrictEqual(context, active.skillContext) ||
      (context && this.owners.store.getSendCommand(active.commandId)?.payload.text !== context.text)
    )
      throw Error('Original SDK command skill context changed');
  }
  #toolAuthority(active: ActiveSdkCommand): OrdinarySdkCommandToolAuthority {
    const ceiling =
      active.skillContext?.allowedTools === undefined
        ? null
        : new Set(active.skillContext.allowedTools);
    return Object.freeze({
      commandId: active.commandId,
      checkTool: (name: string): 'allow' | 'deny' => {
        if (
          this.#failed ||
          this.#paused ||
          this.#active !== active ||
          !active.inputReleased ||
          !this.owners.assertCurrentSync
        )
          throw Error('Original SDK tool command unavailable');
        assertOrdinarySynchronousFence(active.commandId, () => this.owners.assertCurrentSync!());
        const session = this.owners.store.getSession(this.owners.sessionId);
        if (
          session?.executionId !== active.execution.executionId ||
          session.executionGeneration !== active.execution.generation ||
          !['RUNNING', 'REQUIRES_ACTION'].includes(session.executionPhase ?? '')
        )
          throw Error('Original SDK tool command execution unavailable');
        this.#assertSkillContext(active);
        return checkSkillTool(ceiling, name);
      },
    });
  }
  acceptsPeerMessages(): boolean {
    return !this.#paused && !this.#failed;
  }
  resumeQueue(): Promise<void> {
    if (
      this.#active ||
      this.owners.store.getSession(this.owners.sessionId)?.executionPhase !== 'TERMINAL'
    )
      return Promise.reject(Error('Original SDK result must settle before continuing'));
    return this.#serialize(async () => {
      await this.#fence();
      // A concurrent Continue/Send or Stop may win during authority I/O.
      // This request then has nothing to release; never abort that newer turn.
      if (
        this.#active ||
        this.owners.store.getSession(this.owners.sessionId)?.executionPhase !== 'TERMINAL'
      )
        return;
      this.#paused = false;
      await this.#dispatch();
    });
  }
  /** A preparing command is not yet a provider-acknowledged steering target. */
  peerTurnTarget(): string | undefined {
    return this.#active && this.#inputUuid && this.#inputDispatched === this.#active.commandId
      ? this.#active.commandId
      : undefined;
  }
  enqueue(
    commandId: string,
    preparationSignal?: AbortSignal,
    retrySourceCommandId?: string,
  ): Promise<void> {
    return this.#serialize(
      async () => {
        preparationSignal?.throwIfAborted();
        await this.#fence();
        preparationSignal?.throwIfAborted();
        if (
          retrySourceCommandId &&
          (this.#active ||
            commandId !== ordinarySdkRetryCommandId(retrySourceCommandId) ||
            !readOwnedVertexRetrySource(
              this.owners.store,
              this.owners.sessionId,
              retrySourceCommandId,
            ))
        )
          throw Error('Original SDK retry source unavailable');
        const command = this.owners.store.getSendCommand(commandId);
        const admission = this.owners.store.getOrdinaryLocalVertexCommandAdmission(commandId);
        if (command?.sessionId !== this.owners.sessionId || !admission)
          throw Error('Original SDK command unavailable');
        if (this.#active?.commandId === commandId || this.#pending.includes(commandId)) return;
        if (
          admission.state !== 'reserved' &&
          !(
            this.owners.ownsClaim?.(commandId) &&
            !this.owners.store.getExecutionAdmission(this.owners.sessionId, commandId)
          )
        )
          throw Error('Original SDK command cannot be replayed');
        this.#pending = this.owners.store.getPendingOrdinaryLocalVertexCommandIds(
          this.owners.sessionId,
        );
        if (
          (admission.state === 'reserved' ||
            (admission.state === 'uncertain' && this.owners.ownsClaim?.(commandId))) &&
          !this.#pending.includes(commandId)
        )
          this.#pending.push(commandId);
        if (retrySourceCommandId)
          this.#pending = [commandId, ...this.#pending.filter((id) => id !== commandId)];
        if (!this.#active) this.#paused = false;
        await this.#dispatch(preparationSignal, commandId);
        // Durably admitted but waiting behind the current turn: say so, so
        // the operator sees "queued" rather than an unconfirmed send.
        if (
          this.#active?.commandId !== commandId &&
          this.#dispatchingCommandId !== commandId &&
          this.#pending.includes(commandId) &&
          !this.#shownQueued.has(commandId)
        ) {
          this.#shownQueued.add(commandId);
          if (this.#displayedState(commandId) !== 'queued')
            this.#showCommandState(commandId, 'queued');
        }
      },
      preparationSignal,
      commandId,
    );
  }
  complete(
    commandId: string,
    failed = false,
    inputUuid?: string,
    {
      dispatchSuccessor = true,
      stoppedUnconfirmed = false,
      refusal,
    }: {
      dispatchSuccessor?: boolean;
      stoppedUnconfirmed?: boolean;
      refusal?: OrdinarySdkTurnRefusal;
    } = {},
  ): Promise<void> {
    return this.#serialize(async () => {
      await this.#fence();
      if (this.#active?.commandId !== commandId)
        throw Error('SDK result does not match active command');
      const stopping =
        this.owners.store.getSession(this.owners.sessionId)?.executionPhase === 'STOPPING';
      // Only a result already proven to follow Stop may settle without an
      // acknowledged input; its provider outcome then remains unconfirmed.
      if (this.owners.turnEvidence && !inputUuid && !(stoppedUnconfirmed && stopping))
        throw Error('Original SDK result input acknowledgment unavailable');
      const transition = this.owners.store.transitionExecution(
        this.#active.execution,
        'TERMINAL',
        stopping ? 'stopped' : failed ? 'failed' : 'completed',
      );
      if (!transition.applied) throw Error('Original SDK terminal execution unavailable');
      // The owned query exposes a result only after sealing and settling its
      // original callbacks. Generic cleanup/abort never calls this path.
      if (inputUuid) {
        // A Stop settles as stopped; only a failed result keeps its refusal.
        this.owners.turnEvidence?.settled(
          commandId,
          inputUuid,
          failed ? 'failed' : 'completed',
          failed && !stopping ? refusal : undefined,
        );
        this.owners
          .turnLifecycle?.(commandId)
          ?.terminal(commandId, inputUuid, failed ? 'failed' : 'completed');
      }
      this.#showFinal(commandId, stopping ? 'interrupted' : failed ? 'failed' : 'completed');
      this.#paused = stopping || failed;
      this.#active = undefined;
      this.#inputDispatched = undefined;
      this.#inputYielded = false;
      this.#resultObserved = false;
      this.#resultDeliveryPending = !dispatchSuccessor;
      // A Stop retained before its input echo belonged to this exact execution.
      // Settling that execution honours it; leaving it pending would let the
      // next command's echo consume it and stop the successor instead.
      const deferred = this.#deferredStop;
      this.#deferredStop = undefined;
      deferred?.resolve();
      this.owners.onTerminal?.(commandId);
      if (dispatchSuccessor) await this.#dispatch();
    });
  }
  /** Advance only after the preceding result's usage and completion are delivered. */
  dispatchQueued(): Promise<void> {
    return this.#serialize(async () => {
      this.#resultDeliveryPending = false;
      // Dispatch owns the fresh authority check when there is work to release.
      await this.#dispatch();
    });
  }
  inputObserved(inputUuid: string): void {
    if (!this.#active || !inputUuid || (this.#inputUuid && this.#inputUuid !== inputUuid)) {
      this.#failed = true;
      this.owners.query.abort();
      throw Error('Original SDK input identity unavailable');
    }
    this.#inputUuid = inputUuid;
    const commandId = this.#active.commandId;
    const accepted = this.owners.turnEvidence?.accepted(commandId, inputUuid);
    const lifecycle = this.owners.turnLifecycle?.(commandId);
    if (lifecycle && !accepted) throw Error('Original SDK turn evidence unavailable');
    if (accepted)
      lifecycle?.accepted(commandId, accepted.providerThreadId, accepted.providerTurnId);
    const stop = this.#deferredStop;
    if (stop) {
      this.#deferredStop = undefined;
      void this.stop(stop.requestId).then(stop.resolve, stop.reject);
    }
  }
  /** Parent renderer identities only; the query loop excludes subagent starts. */
  messageStarted(messageId: string): void {
    if (!this.owners.turnEvidence) return;
    if (!this.#active || !this.#inputUuid || this.#failed)
      throw Error('Original SDK reply input acknowledgment unavailable');
    this.owners.turnEvidence.message(this.#active.commandId, messageId);
  }
  resultObserved(
    inputUuid: string | undefined,
    failed = false,
    options?: { dispatchSuccessor?: boolean; refusal?: OrdinarySdkTurnRefusal },
  ): Promise<void> {
    if (
      this.#active &&
      (!inputUuid || this.#inputUuid !== inputUuid) &&
      !this.#failed &&
      this.#stoppingActive()
    ) {
      // An interrupt can end the turn before the result is correlated with its
      // exact input echo. Stop already decided this command's outcome, so the
      // result settles it as stopped; only the accepted input identity (if
      // any) is recorded, never the unconfirmed one.
      const commandId = this.#active.commandId;
      const accepted = this.#inputUuid;
      log.warn('SDK result after Stop settled without its exact input identity', {
        code: 'sdk_stop_result_identity_unconfirmed',
        stage: 'provider_terminal',
        sessionId: this.owners.sessionId,
        commandId,
        inputAcknowledged: !!accepted,
        resultInputCorrelated: !!inputUuid,
      });
      this.#resultObserved = true;
      this.#inputUuid = undefined;
      return this.complete(commandId, failed, accepted, {
        dispatchSuccessor: options?.dispatchSuccessor,
        stoppedUnconfirmed: true,
      });
    }
    if (!this.#active || !inputUuid || this.#inputUuid !== inputUuid) {
      this.#failed = true;
      this.owners.query.abort();
      return Promise.reject(Error('Original SDK result identity unavailable'));
    }
    const commandId = this.#active.commandId;
    this.#resultObserved = true;
    this.#inputUuid = undefined;
    return this.complete(commandId, failed, inputUuid, options);
  }
  async #fence() {
    if (this.#failed) throw Error('Original SDK owner unavailable');
    await this.owners.assertCurrent();
  }
  #serialize(
    effect: () => Promise<void>,
    preparationSignal?: AbortSignal,
    incomingCommandId?: string,
  ): Promise<void> {
    const next = this.#serial.then(effect).catch(async (error) => {
      if (preparationSignal?.aborted && error === preparationSignal.reason) {
        try {
          await this.owners.assertCurrent();
        } catch (authorityError) {
          this.#failed = true;
          this.owners.query.abort();
          throw authorityError;
        }
        // Settings allocation is not provider input. A known pre-input deadline
        // can settle its execution without awaiting an SDK result that cannot exist.
        if (
          incomingCommandId &&
          this.#active?.commandId === incomingCommandId &&
          this.#inputDispatched !== incomingCommandId
        ) {
          try {
            this.owners.store.transitionExecution(this.#active.execution, 'TERMINAL', 'abandoned');
            this.owners.store.completeOrdinaryLocalVertexCommand(incomingCommandId);
            this.owners.store.failSendCommand(incomingCommandId, 'Cancelled before SDK dispatch');
            this.#active = undefined;
            this.#pending = this.#pending.filter((id) => id !== incomingCommandId);
            this.owners.onTerminal?.(incomingCommandId);
            await this.#dispatch();
          } catch (settlementError) {
            this.#failed = true;
            this.owners.query.abort();
            throw settlementError;
          }
        } else if (
          incomingCommandId &&
          !this.owners.store.getExecutionAdmission(this.owners.sessionId, incomingCommandId)
        ) {
          this.#pending = this.#pending.filter((id) => id !== incomingCommandId);
          if (this.#dispatchingCommandId === incomingCommandId)
            this.#dispatchingCommandId = undefined;
        }
      } else {
        this.#failed = true;
        this.owners.query.abort();
      }
      throw error;
    });
    this.#serial = next.catch(() => {});
    return next;
  }
  async #dispatch(preparationSignal?: AbortSignal, admittingCommandId?: string): Promise<void> {
    if (!this.owners.store.deployment.canDispatch(this.owners.sessionId)) return;
    while (this.#pending.length && this.owners.store.getSendCommand(this.#pending[0]!)?.error)
      this.#pending.shift();
    if (this.#active || this.#paused || this.#resultDeliveryPending || !this.#pending.length)
      return;
    const commandId = this.#pending[0]!;
    const assertPreparation = () => {
      if (commandId === admittingCommandId) preparationSignal?.throwIfAborted();
    };
    assertPreparation();
    this.#dispatchingCommandId = commandId;
    const admission = this.owners.store.getOrdinaryLocalVertexCommandAdmission(commandId)!;
    const settings = this.owners.settings(structuredClone(admission.selection));
    await this.#fence();
    assertPreparation();
    this.#turnLifecycle(commandId);
    // Read and begin run without an await between them, so an edit either lands
    // before this read or is refused by the begun execution.
    const payload = effectiveCommandPayload(this.owners.store.getSendCommand(commandId)!);
    const skillContext = this.owners.store.getOrdinarySkillContext(
      this.owners.sessionId,
      commandId,
    );
    if (skillContext && skillContext.text !== payload.text)
      throw Error('Original SDK command skill context changed');
    if (skillContext?.allowedTools !== undefined && !this.owners.query.bindCommandToolAuthority)
      throw Error('SDK command tool ceiling enforcement unavailable');
    // A signed queue control may cancel this consumed head during authority I/O.
    // Observe that exact cancellation before allocating an execution generation.
    if (
      this.owners.store.getSendCommand(commandId)?.error === 'Cancelled before SDK dispatch' &&
      admission.state === 'consumed' &&
      !this.owners.store.getExecutionAdmission(this.owners.sessionId, commandId)
    ) {
      this.#pending = this.#pending.filter((id) => id !== commandId);
      this.#dispatchingCommandId = undefined;
      // The queue-control route already recorded "cancelled" for this row.
      this.#shownQueued.delete(commandId);
      this.owners.onTerminal?.(commandId);
      return this.#dispatch(preparationSignal, admittingCommandId);
    }
    // The runtime can end while authority I/O above is awaited; its cleanup
    // settlement has then run. A retired owner never claims or begins work.
    if (this.#failed) throw Error('Original SDK owner unavailable');
    if (
      admission.state === 'reserved'
        ? !this.owners.store.claimOrdinaryLocalVertexCommandDispatch(commandId)
        : !this.owners.ownsClaim?.(commandId) ||
          !!this.owners.store.getExecutionAdmission(this.owners.sessionId, commandId)
    )
      throw Error('SDK dispatch cannot be replayed');
    if (!this.owners.store.deployment.canDispatch(this.owners.sessionId)) return;
    const execution = this.owners.store.beginOrdinaryLocalVertexCommandExecution(
      this.owners.sessionId,
      commandId,
    ).token;
    this.#active = { commandId, execution, skillContext, inputReleased: false };
    this.#dispatchingCommandId = undefined;
    // Only a command shown as queued (here, or durably by a previous owner
    // before a restart) moves to running and later a final state. A turn that
    // never waited records nothing extra.
    if (this.#shownQueued.delete(commandId) || this.#displayedState(commandId) === 'queued') {
      this.#shownRunning.add(commandId);
      this.#showCommandState(commandId, 'running');
    }
    // No running turn exists here. SDK control calls are acknowledged before
    // yielding the next frozen user input; tool-result continuations bypass this.
    if (this.owners.query.applySettings) {
      await this.owners.query.applySettings(structuredClone(admission.selection));
      await this.#fence();
      assertPreparation();
    } else {
      await this.owners.query.setModel(settings.model);
      await this.#fence();
      assertPreparation();
      await this.owners.query.setMaxThinkingTokens(settings.thinkingTokens);
      await this.#fence();
      assertPreparation();
    }
    if (this.#cancelStoppedInput()) return;
    this.#assertSkillContext(this.#active);
    if (this.owners.query.bindCommandToolAuthority)
      assertOrdinarySynchronousFence(commandId, () =>
        this.owners.query.bindCommandToolAuthority!(this.#toolAuthority(this.#active!)),
      );
    this.#inputDispatched = commandId;
    await this.owners.query.push(commandId, structuredClone(admission), structuredClone(payload));
    await this.#fence();
    assertPreparation();
    this.owners.store.completeOrdinaryLocalVertexCommand(commandId);
    // A final input fence can cancel this exact command during push or the
    // authority await above. Its removal must never consume the retained head.
    this.#pending = this.#pending.filter((id) => id !== commandId);
  }
}
