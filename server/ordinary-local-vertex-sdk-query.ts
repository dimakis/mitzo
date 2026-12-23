import { observeOrdinarySdkProcessClose } from './ordinary-local-vertex-sdk-process.js';
import { randomUUID } from 'node:crypto';
import type { ProtectedSdkProcess } from './credential-sdk-boundary.js';
import {
  query,
  type Query,
  type SDKUserMessage,
  type Options,
  type HookCallback,
} from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './async-queue.js';
import { gwsShellGuidance } from './gws-shell.js';
import {
  TurnCallbacks,
  observeAssistantFollowUp,
  withUncertainOutcomeNotice,
  type TurnCallbackRunner,
} from './turn-callbacks.js';
import type { OrdinaryLocalCommandAdmission } from '@mitzo/protocol';
import { assertOrdinaryLocalVertexHistory } from './ordinary-local-vertex-native-history.js';
import { assertClaudeSubscriptionAccount } from './claude-subscription-custody.js';
import { SessionRuntimeError } from './session-runtime-error.js';
import { assertOrdinarySynchronousFence } from './ordinary-turn-lifecycle.js';
import type { SdkAgentMessageRuntime } from './sdk-agent-message-runtime.js';
import { createLogger } from './logger.js';
import { beginOperationObservation } from './operation-observation.js';
import { startGatedSdkQuery } from './session-permission-policy.js';
import {
  annotateAuthorityFailure,
  runtimeFailureAttributes,
  runtimeFailureDiagnostics,
} from './runtime-failure-diagnostics.js';
import { sdkQueryRetiredEvent } from './sdk-query-retirement.js';
import { holdResultForLateSteer } from './sdk-late-steer-hold.js';
import { sdkPersistenceDiagnostic } from './sdk-persistence-diagnostics.js';
import { createSdkRepositoryCallbacks } from './sdk-repository-callback.js';
import type { SdkAuthorityCaller } from './sdk-authority-observation.js';
import { createRuntimeOwnerContext } from './runtime-owner-context.js';
const log = createLogger('owned-sdk-query');
/** Only the lifetime of an SDK query, not runtime/auth/history state. Retiring a
 * completed query cannot abort its successor; stale hooks always refuse effects. */
export class SdkHookLifetime {
  readonly #signals = new WeakMap<AbortSignal, { retired: boolean }>();
  bind(signal: AbortSignal, state: { retired: boolean }) {
    this.#signals.set(signal, state);
  }
  propagate(source: AbortSignal, target: AbortSignal) {
    const state = this.#signals.get(source);
    if (state) this.#signals.set(target, state);
  }
  retired(signal: AbortSignal) {
    return this.#signals.get(signal)?.retired === true;
  }
}
export interface SdkCallbackState {
  retired: boolean;
  completing: boolean;
  callbacks: TurnCallbacks;
  runCallback: TurnCallbackRunner;
  readonly repositoryCallbacks: ReturnType<typeof createSdkRepositoryCallbacks>;
  bindCommandToolAuthority(authority: OrdinarySdkCommandToolAuthority): void;
  commandId(): string | undefined;
  /** Named managed handlers must use this same original-query ceiling. */
  checkTool(name: string): 'allow' | 'deny';
}
/** Borrowed command authority; only the existing FIFO owner constructs this. */
export interface OrdinarySdkCommandToolAuthority {
  readonly commandId: string;
  /** Revalidates the original runtime, execution generation and frozen context.
   * This is an additional ceiling, never mode/profile/effect authorization. */
  checkTool(name: string): 'allow' | 'deny';
}
/** Host-only controls on the existing native query. */
export interface OrdinarySdkQueryControl {
  captureInterruptTarget(): object | undefined;
  interruptIfCurrent(target: object): Promise<boolean>;
  bindCommandToolAuthority?(authority: OrdinarySdkCommandToolAuthority): void;
}
export function createSdkCallbackState(): SdkCallbackState {
  // SDK terminal evidence must retain uncertainty even when the callback
  // finished before the native result arrived. Later text cannot settle effects.
  const callbacks = new TurnCallbacks({ retainUnknownOutcomes: true });
  let authority: OrdinarySdkCommandToolAuthority | undefined;
  const state: SdkCallbackState = {
    retired: false,
    completing: false,
    callbacks,
    runCallback: (work, descriptor) => callbacks.track(work, undefined, descriptor),
    repositoryCallbacks: createSdkRepositoryCallbacks({
      commandId: () => authority?.commandId,
      checkTool: (name) => state.checkTool(name),
      assertCurrent() {
        if (state.retired || state.completing) throw Error('Original SDK query retired');
      },
    }),
    bindCommandToolAuthority(next) {
      if (state.retired || state.completing || authority)
        throw Error('SDK command tool authority already bound or retired');
      const { commandId, checkTool } = next;
      if (!/^\S{1,200}$/.test(commandId) || typeof checkTool !== 'function')
        throw Error('Original SDK command tool authority unavailable');
      authority = Object.freeze({
        commandId,
        checkTool: (name: string) => checkTool.call(next, name),
      });
    },
    commandId: () => authority?.commandId,
    checkTool(name) {
      if (state.retired || state.completing) throw Error('Completed SDK query retired');
      const decision = authority?.checkTool(name) ?? 'allow';
      if (decision !== 'allow' && decision !== 'deny') {
        void Promise.resolve(decision).catch(() =>
          log.warn('SDK tool authority returned an asynchronous refusal', {
            code: 'sdk_tool_authority_async',
            commandId: authority?.commandId,
          }),
        );
        throw Error('Synchronous SDK tool authority required');
      }
      return decision;
    },
  };
  return state;
}
/** The native acknowledgement of an input this process read from stdin. */
function isTopLevelInputEcho(event: Readonly<Record<string, unknown>>): boolean {
  return event.type === 'user' && event.isReplay === true && !event.parent_tool_use_id;
}
/** Observed with the bundled CLI (SDK 0.3.322): resuming a session whose previous
 * process still had a background task emits `task_notification` (stopped), then
 * `result` {subtype: 'success', num_turns: 0} before the first queued input is read.
 * An error or a result that ran a turn is never classified here. */
function isResumeHousekeepingResult(event: Readonly<Record<string, unknown>>): boolean {
  return (
    event.type === 'result' &&
    event.subtype === 'success' &&
    event.is_error !== true &&
    event.num_turns === 0
  );
}
/** A completed query's process can still start a turn on its own: a background
 * task notification, or a steer that missed its turn. The hook refuses it, which
 * the CLI records only in its native transcript. Report it with the input kind
 * (never the prompt text) so a lost wakeup is visible in the server log. */
function reportRetiredQueryPrompt(data: { hook_event_name?: unknown }, state: SdkCallbackState) {
  if (data.hook_event_name !== 'UserPromptSubmit') return;
  const prompt = (data as { prompt?: unknown }).prompt;
  const kind =
    typeof prompt !== 'string'
      ? 'unknown'
      : prompt.trimStart().startsWith('<task-notification>')
        ? 'task_notification'
        : 'prompt';
  log.warn('Retired SDK query refused a turn the CLI started', {
    code: 'sdk_retired_query_prompt_refused',
    stage: 'user_prompt_submit',
    commandId: state.commandId(),
    inputKind: kind,
  });
}

/** The same effect/settlement boundary for owned and continuous SDK histories. */
export function sdkCallbackOptions(
  options: Options,
  lifetime: SdkHookLifetime,
  current: () => SdkCallbackState,
  repositoryTools = false,
): Pick<Options, 'hooks' | 'canUseTool'> {
  const hooks = Object.fromEntries(
    Object.entries(options.hooks ?? {}).map(([event, matchers]) => [
      event,
      matchers?.map((matcher) => ({
        ...matcher,
        hooks: matcher.hooks.map(
          (hook) =>
            (async (data, id, opts) => {
              const state = current();
              const signal = AbortSignal.any([opts.signal]);
              lifetime.bind(signal, state);
              const refusal = () => ({
                continue: false,
                stopReason: 'This completed SDK query has been retired.',
              });
              if (state.retired || state.completing) {
                reportRetiredQueryPrompt(data, state);
                return refusal();
              }
              return state.runCallback(async () => {
                try {
                  let deniedReason = 'Tool not allowed by the frozen command skill ceiling';
                  const allowed = () => {
                    if (data.hook_event_name !== 'PreToolUse') return true;
                    try {
                      return state.checkTool(data.tool_name) === 'allow';
                    } catch (error) {
                      // Any other authority failure keeps failing the callback.
                      if (!signal.aborted) throw error;
                      // The CLI already cancelled this callback (a requested
                      // Stop), and the paused command can no longer run tools.
                      // Deny explicitly: the tool provably does not start,
                      // rather than ending on a failure reported as an unknown
                      // tool effect.
                      deniedReason = 'The original command is no longer running tools.';
                      return false;
                    }
                  };
                  const denied = () => ({
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse' as const,
                      permissionDecision: 'deny' as const,
                      permissionDecisionReason: deniedReason,
                    },
                  });
                  if (!allowed()) return denied();
                  const result = await hook(data, id, { ...opts, signal });
                  return state.retired || state.completing
                    ? refusal()
                    : allowed()
                      ? result
                      : denied();
                } catch (error) {
                  if (state.retired) return refusal();
                  throw error;
                }
              });
            }) satisfies HookCallback,
        ),
      })),
    ]),
  );
  if (repositoryTools)
    hooks.PreToolUse = [
      ...(hooks.PreToolUse ?? []),
      {
        matcher:
          '^mcp__mitzo-connections__(DiscoverLocalRepository|InspectLocalRepository|PrepareLocalRepository)$',
        hooks: [
          (async (data, _id, opts) => {
            const state = current();
            const signal = AbortSignal.any([opts.signal]);
            lifetime.bind(signal, state);
            if (state.retired || state.completing)
              return { continue: false, stopReason: 'This completed SDK query has been retired.' };
            return state.runCallback(async () => {
              signal.throwIfAborted();
              try {
                if (
                  data.hook_event_name !== 'PreToolUse' ||
                  state.checkTool(data.tool_name) !== 'allow'
                )
                  throw Error('Repository tool unavailable under original command ceiling');
                state.repositoryCallbacks.observe(data);
                signal.throwIfAborted();
                return {};
              } catch (cause) {
                const failure = new SessionRuntimeError('runtime_unavailable', { cause });
                log.warn('Original SDK repository callback refused', {
                  code: 'sdk_repository_callback_unavailable',
                  stage: 'pre_tool_identity',
                  commandId: state.commandId(),
                  ...runtimeFailureDiagnostics(failure),
                });
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse' as const,
                    permissionDecision: 'deny' as const,
                    permissionDecisionReason:
                      'Original SDK repository callback identity is unavailable.',
                  },
                };
              }
            });
          }) satisfies HookCallback,
        ],
      },
    ];
  const canUseTool: NonNullable<Options['canUseTool']> = async (name, data, opts) => {
    const state = current();
    const signal = AbortSignal.any([opts.signal]);
    lifetime.bind(signal, state);
    const refusal = () => ({
      behavior: 'deny' as const,
      message: 'This completed SDK query has been retired.',
    });
    if (state.retired || state.completing) return refusal();
    const decide = options.canUseTool;
    if (!decide) return { behavior: 'deny', message: 'Original SDK permission owner unavailable' };
    return state.runCallback(async () => {
      try {
        const denied = () => ({
          behavior: 'deny' as const,
          message: 'Tool not allowed by the frozen command skill ceiling',
        });
        if (state.checkTool(name) === 'deny') return denied();
        const result = await decide(name, data, { ...opts, signal });
        return state.retired || state.completing
          ? refusal()
          : state.checkTool(name) === 'deny'
            ? denied()
            : result;
      } catch (error) {
        if (state.retired) return refusal();
        throw error;
      }
    });
  };
  return { hooks, canUseTool };
}
/** Reuses the existing ManagedSession/query-loop by joining native query
 * instances. Every successor resumes the same SDK history after a terminal result. */
export function createOrdinaryLocalVertexSdkQuery<
  T extends AsyncIterable<Record<string, unknown>>,
>(owners: {
  options: Options;
  input: AsyncQueue<SDKUserMessage>;
  lifetime: SdkHookLifetime;
  sdkSessionId: string;
  cwd: string;
  controller: AbortController;
  /** Invoke an input's refusal reporter before retiring the owning query. */
  authorize(
    signal: AbortSignal,
    beforeRefusal?: (cause: unknown) => never,
    caller?: SdkAuthorityCaller,
  ): Promise<void>;
  authorizeSync(signal: AbortSignal): void;
  /** Initial context is prepared by chat startup. Refresh only after the
   * original process closes, before capturing a replacement's system prompt. */
  prepareContext?(signal: AbortSignal): Promise<void>;
  /** Trusted ordinary command/source fence, after every awaited SDK account
   * check and immediately before yielding that exact frozen user input. */
  beforeInput?(commandId: string): boolean | void;
  adapt(query: Query): T;
  settings(
    selection: OrdinaryLocalCommandAdmission['selection'],
  ): Pick<Options, 'model' | 'thinking' | 'effort'>;
  inputChanged(queue: AsyncQueue<SDKUserMessage>): void;
  /** Retain and deliver a refused input before abort retires its live viewer. */
  onUnsent(message: SDKUserMessage, error: SessionRuntimeError): void;
  /** Runs after the previous native process closed and before a successor
   * query resumes the saved SDK history, so content the next turn's model
   * cannot accept (image blocks for a text-only model) is removed first. */
  repairHistoryBeforeResume?(selection: OrdinaryLocalCommandAdmission['selection']): Promise<void>;
  peerMessages?():
    | (Pick<SdkAgentMessageRuntime, 'beforeInput' | 'observe'> &
        Partial<
          Pick<
            SdkAgentMessageRuntime,
            | 'cancelInput'
            | 'holdTurnForLateEcho'
            | 'awaitingLateEcho'
            | 'bindInputToQuery'
            | 'retireQuery'
          >
        >)
    | undefined;
  mcpServers?(state: SdkCallbackState): Options['mcpServers'];
  /** Stop decided this turn's outcome; its result is never held for a steer. */
  stopping?(): boolean;
}) {
  let input = owners.input;
  let hasHistory = !!owners.options.resume;
  const runs = new AsyncQueue<Query>();
  type State = SdkCallbackState & {
    commandInputUuid?: string;
    processClose?: ReturnType<typeof observeOrdinarySdkProcessClose>;
    postTerminalFailure?: unknown;
  };
  const states = new WeakMap<Query, State>();
  const commandInputEchoes = new WeakSet<object>();
  const restoreApiPermissionMode = !!owners.options.env?.MITZO_ANTHROPIC_API_CUSTODY;
  let permissionMode = owners.options.permissionMode ?? 'default';
  const refuseInput = (message: SDKUserMessage, cause: unknown, stage: string): never => {
    // An explicit stop is cancellation, not a provider refusal. Otherwise
    // report while the original session still owns its live delivery path:
    // query-loop deliberately suppresses errors after an abort.
    if (owners.controller.signal.aborted) throw cause;
    const failure = new SessionRuntimeError('input_not_dispatched', {
      cause: annotateAuthorityFailure(cause, `sdk.${stage}`),
    });
    const commandId = (message as SDKUserMessage & { mitzoMessageId?: string }).mitzoMessageId;
    const provider = owners.options.env?.MITZO_CLAUDE_EXPECTED_EMAIL
      ? 'anthropic-claude'
      : owners.options.env?.MITZO_ANTHROPIC_API_CUSTODY
        ? 'anthropic-api'
        : 'anthropic-vertex';
    const diagnostic = runtimeFailureDiagnostics(failure);
    log.warn('SDK input refused before provider dispatch', {
      sessionId: owners.sdkSessionId,
      commandId,
      provider,
      stage,
      ...failure.telemetry(),
      ...diagnostic,
    });
    beginOperationObservation('claude.sdk.input.refused', {
      'session.id': owners.sdkSessionId,
      ...(commandId ? { 'command.id': commandId } : {}),
      'runtime.provider': provider,
      'runtime.stage': stage,
      ...runtimeFailureAttributes(failure),
    }).end(true);
    try {
      owners.onUnsent(message, failure);
    } catch (reportingError) {
      failure.cause = new AggregateError(
        [cause, reportingError],
        'SDK input refusal and diagnostic delivery failure',
        { cause: failure.cause },
      );
      log.warn('Could not report refused SDK input', {
        sessionId: owners.sdkSessionId,
        commandId,
        stage,
        code: 'sdk_input_failure_reporting_failed',
        ...failure.telemetry(),
        reportingFailure: runtimeFailureDiagnostics(reportingError),
      });
    }
    owners.controller.abort(failure);
    throw failure;
  };
  const interruptTargets = new WeakMap<
    object,
    { run: Query; state: State; interrupt: Query['interrupt'] }
  >();
  const prompt = async function* (queue: AsyncQueue<SDKUserMessage>, current: () => Query) {
    let permissionRestored = false;
    for await (const message of queue) {
      const authorizeInput = async (stage: string) => {
        try {
          // Prompt release: the deep proof runs before every input reaches
          // the native process.
          await owners.authorize(
            owners.controller.signal,
            (cause) => refuseInput(message, cause, stage),
            'prompt_release',
          );
        } catch (error) {
          refuseInput(message, error, stage);
        }
      };
      await authorizeInput('input_authority');
      if (restoreApiPermissionMode && !permissionRestored) {
        try {
          // SDK 0.2.141's credential scrub forces startup to default. Its normal
          // control API restores plan/default without disabling the scrub. Wait
          // for acknowledgement before the native process can see user input.
          await current().setPermissionMode(permissionMode);
          await authorizeInput('permission_mode_authority');
          permissionRestored = true;
        } catch (error) {
          refuseInput(message, error, 'permission_mode_acknowledgement');
        }
      }
      if (owners.options.env?.MITZO_CLAUDE_EXPECTED_EMAIL) {
        try {
          assertClaudeSubscriptionAccount(await current().accountInfo(), owners.options.env);
          await authorizeInput('subscription_identity_authority');
        } catch (error) {
          refuseInput(message, error, 'subscription_identity');
        }
      }
      try {
        owners.authorizeSync(owners.controller.signal);
        const state = states.get(current());
        const peers = owners.peerMessages?.();
        const commandId = (message as SDKUserMessage & { mitzoMessageId?: unknown }).mitzoMessageId;
        const ordinary = typeof commandId === 'string' && /^\S{1,200}$/.test(commandId);
        if (owners.beforeInput && ordinary) {
          if (!state || state.commandInputUuid)
            throw Error('Original SDK query input already assigned or unavailable');
          const boundCommand = state.commandId();
          if (boundCommand !== undefined && commandId !== boundCommand)
            throw Error('Original SDK command tool authority does not match input');
          const allowed = owners.beforeInput(commandId);
          assertOrdinarySynchronousFence(commandId, () =>
            typeof allowed === 'boolean' ? undefined : allowed,
          );
          if (allowed === false) {
            // Stop's positive cancellation settles the ordinary input before
            // the peer guard observes the now-paused recipient. No stdin ran.
            peers?.cancelInput?.(message);
            continue;
          }
        }
        const peerInput = peers?.beforeInput(
          message,
          !!state && !state.retired && !state.completing,
          state,
        );
        if (peerInput === false) continue;
        if (owners.beforeInput && !ordinary && peerInput !== true)
          throw Error('Original SDK input command identity unavailable');
        // Idle peer delivery can supply its own UUID. Record the final wire
        // identity only after both input guards have accepted the submission.
        if (owners.beforeInput && ordinary && state)
          state.commandInputUuid = message.uuid ??= randomUUID();
      } catch (error) {
        refuseInput(message, error, 'ordinary_input_authority');
      }
      hasHistory = true;
      yield message;
    }
  };
  const create = (selection?: OrdinaryLocalCommandAdmission['selection']) => {
    const state: State = createSdkCallbackState();
    const { hooks, canUseTool } = sdkCallbackOptions(
      owners.options,
      owners.lifetime,
      () => state,
      true,
    );
    const cliGuidance =
      '\nThis is the selected local Mac Claude SDK route. Native Bash, Read, Glob and Grep use the existing session permissions. For service tasks, use the selected Connections and Tool Library helpers and their existing access flow. Use GoogleWorkspaceRead when available for Google Workspace reads; it keeps authentication with the configured Google account owner. Tool or CLI presence does not establish service access. Report missing selection or configuration precisely. Do not run gws auth login or search for credentials to repair access.\n' +
      `${gwsShellGuidance()}\n`;
    const systemPrompt = owners.options.systemPrompt;
    const options: Options = {
      ...owners.options,
      // The command owner requires the native stdin acknowledgement before a
      // terminal result can settle its exact FIFO entry. The SDK omits this flag.
      extraArgs: { ...owners.options.extraArgs, 'replay-user-messages': null },
      systemPrompt: Array.isArray(systemPrompt)
        ? [...systemPrompt, cliGuidance]
        : typeof systemPrompt === 'object'
          ? systemPrompt.type === 'custom'
            ? {
                ...systemPrompt,
                prompt: Array.isArray(systemPrompt.prompt)
                  ? [...systemPrompt.prompt, cliGuidance]
                  : systemPrompt.prompt + cliGuidance,
              }
            : { ...systemPrompt, append: (systemPrompt.append ?? '') + cliGuidance }
          : (systemPrompt ?? '') + cliGuidance,
      hooks,
      canUseTool,
      ...(owners.options.spawnClaudeCodeProcess
        ? {
            spawnClaudeCodeProcess: (input) => {
              if (state.retired) throw Error('Completed SDK query retired');
              owners.authorizeSync(input.signal);
              const process = owners.options.spawnClaudeCodeProcess!(input);
              state.processClose = observeOrdinarySdkProcessClose(process as ProtectedSdkProcess);
              return process;
            },
          }
        : {}),
      ...(owners.mcpServers ? { mcpServers: owners.mcpServers(state) } : {}),
      ...(selection
        ? {
            ...owners.settings(selection),
            ...(hasHistory
              ? { sessionId: undefined, resume: owners.sdkSessionId }
              : { sessionId: owners.sdkSessionId, resume: undefined }),
          }
        : {}),
    };
    if (selection && hasHistory) delete options.sessionId;
    // A successor can be admitted from another session's tool call (a peer
    // message); its callbacks must never run inside that caller's tool guard.
    // Captured per native query: each successor gets the trace of the turn that
    // admitted it, never the trace the runtime was created with.
    const native: Query = createRuntimeOwnerContext()(() =>
      startGatedSdkQuery(options, () => query({ prompt: prompt(input, () => native), options })),
    );
    states.set(native, state);
    return native;
  };
  let native = create();
  const firstQuery = native;
  runs.push(native);
  let closed = false;
  const close = () => {
    closed = true;
    states.get(native)!.retired = true;
    states.get(native)!.callbacks.seal();
    owners.peerMessages?.()?.retireQuery?.(states.get(native)!);
    input.close();
    runs.close();
    native.close();
  };
  owners.controller.signal.addEventListener('abort', close, { once: true });
  const events = async function* () {
    for await (const run of runs) {
      let terminal = false;
      // Every Mitzo input to this native process is echoed (replay-user-messages)
      // before the turn that runs it can produce a result.
      let inputEchoed = false;
      try {
        const steerState = states.get(run)!;
        const stream = holdResultForLateSteer(owners.adapt(run), {
          // After Stop the CLI runs a queued steer as a follow-up turn right
          // after the interrupted result. Stop owns this command's outcome, so
          // that result settles it instead of waiting for the follow-up.
          hold: () =>
            steerState.retired || steerState.completing || owners.stopping?.()
              ? undefined
              : owners.peerMessages?.()?.holdTurnForLateEcho?.(steerState),
          awaiting: () => !!owners.peerMessages?.()?.awaitingLateEcho?.(steerState),
          signal: owners.controller.signal,
          sessionId: owners.sdkSessionId,
        });
        for await (const event of stream) {
          const state = states.get(run)!;
          // The consumer correlates input echoes and message starts with its
          // current FIFO command. A terminal/retired query cannot contribute
          // provenance to that successor, even while its stream drains.
          if (closed || owners.controller.signal.aborted) continue;
          // Successor preparation retires the previous native query before its
          // clean-exit diagnostics drain. That retirement seals effect callbacks;
          // it does not relinquish this joined owner's same-session diagnostics.
          if (
            terminal &&
            sdkPersistenceDiagnostic(event, owners.sdkSessionId) &&
            (event.subtype !== 'mirror_error' || owners.options.sessionStore)
          ) {
            await owners.authorize(owners.controller.signal, undefined, 'turn_result');
            if (!closed && !owners.controller.signal.aborted) yield event;
            continue;
          }
          if (state.retired || state.completing || terminal) continue;
          if (event.session_id !== undefined && event.session_id !== owners.sdkSessionId)
            throw Error('Original SDK thread identity changed');
          if (!inputEchoed && isResumeHousekeepingResult(event)) {
            // A resumed CLI first reports background tasks the previous process
            // left running, then emits an empty zero-turn result before reading
            // stdin. It ran no Mitzo input, so it cannot settle the active command;
            // the queued input is echoed and answered by the next turn.
            log.warn('Ignored SDK result emitted before any input was processed', {
              code: 'sdk_unowned_result_ignored',
              stage: 'provider_terminal',
              sdkSessionId: owners.sdkSessionId,
              commandId: state.commandId(),
              subtype: event.subtype,
              durationMs: event.duration_ms,
            });
            continue;
          }
          const inputEcho = isTopLevelInputEcho(event);
          if (inputEcho && !owners.beforeInput) inputEchoed = true;
          if (owners.peerMessages?.()?.observe(event, state, !state.retired)) continue;
          // Native task notifications and other internal user envelopes can
          // carry their own UUIDs. Only this run's stdin replay owns the input.
          if (
            inputEcho &&
            state.commandInputUuid !== undefined &&
            event.uuid === state.commandInputUuid &&
            event.isSynthetic !== true
          ) {
            commandInputEchoes.add(event);
            inputEchoed = true;
          }
          if (event.type === 'result') {
            state.completing = true;
            owners.peerMessages?.()?.retireQuery?.(state);
            state.callbacks.seal();
            if (state.callbacks.needsSettlement)
              await state.callbacks.settle(owners.controller.signal);
            await owners.authorize(owners.controller.signal, undefined, 'turn_result');
            if (state.retired || owners.controller.signal.aborted)
              throw new Error('Completed SDK query retired during callback settlement');
            terminal = true;
            yield withUncertainOutcomeNotice(event, state.callbacks);
            continue;
          }
          observeAssistantFollowUp(event, state.callbacks);
          yield event;
        }
        const ended = states.get(run)!;
        if (
          !terminal &&
          !closed &&
          !ended.retired &&
          !owners.controller.signal.aborted &&
          ended.commandInputUuid !== undefined
        ) {
          // The CLI process ended after receiving this run's input but before
          // its result. No successor can finish that turn, so end the runtime;
          // its owner settles the turn as interrupted.
          log.warn('SDK process ended without a result for its input', {
            code: 'sdk_process_ended_without_result',
            stage: 'provider_terminal',
            sdkSessionId: owners.sdkSessionId,
            commandId: ended.commandId(),
            inputEchoed,
          });
          throw new SessionRuntimeError('runtime_unavailable', {
            cause: Error('SDK process ended without a result'),
          });
        }
      } catch (error) {
        if (!terminal || owners.controller.signal.aborted) throw error;
        const state = states.get(run)!;
        state.postTerminalFailure = error;
        // A proven terminal result stays terminal; retain and diagnose later
        // query closure failures without replacing that outcome or losing successors.
        log.warn('SDK query failed after its terminal result', {
          code: 'sdk_post_terminal_failure',
          stage: 'query_close',
          sdkSessionId: owners.sdkSessionId,
          retired: state.retired,
        });
      } finally {
        const state = states.get(run)!;
        state.retired = true;
        state.callbacks.seal();
        owners.peerMessages?.()?.retireQuery?.(state);
      }
      // This native iterator has ended; the joined iterator can remain open
      // while waiting for another admitted query on the same SDK history.
      yield sdkQueryRetiredEvent();
    }
  };
  const joined = new Proxy(owners.adapt(native), {
    get(_target, property) {
      if (property === Symbol.asyncIterator) return events;
      if (property === 'close') return close;
      if (property === 'setPermissionMode' && restoreApiPermissionMode) {
        // Observe below the adapter: the public query accepts Mitzo modes,
        // while continuation must retain the acknowledged native SDK mode.
        const observed = new Proxy(native, {
          get(target, key) {
            if (key === 'setPermissionMode')
              return async (mode: typeof permissionMode) => {
                await owners.authorize(owners.controller.signal, undefined, 'command_setup');
                await target.setPermissionMode(mode);
                permissionMode = mode;
              };
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const adapted = owners.adapt(observed);
        const control: unknown = Reflect.get(adapted, property, adapted);
        return typeof control === 'function' ? control.bind(adapted) : control;
      }
      const current = owners.adapt(native),
        value: unknown = Reflect.get(current, property, current);
      return typeof value === 'function' ? value.bind(current) : value;
    },
  });
  let first = true;
  return {
    query: joined,
    firstQuery,
    captureInterruptTarget() {
      const state = states.get(native)!;
      if (
        owners.controller.signal.aborted ||
        state.retired ||
        state.completing ||
        typeof native.interrupt !== 'function'
      )
        return;
      const target = Object.freeze({});
      interruptTargets.set(target, {
        run: native,
        state,
        interrupt: native.interrupt.bind(native),
      });
      return target;
    },
    async interruptIfCurrent(target: object) {
      const witness = interruptTargets.get(target);
      if (
        !witness ||
        witness.run !== native ||
        witness.state.retired ||
        witness.state.completing ||
        owners.controller.signal.aborted
      )
        return false;
      owners.authorizeSync(owners.controller.signal);
      await witness.interrupt();
      return true;
    },
    push(message: SDKUserMessage) {
      const state = states.get(native)!;
      const peers = owners.peerMessages?.();
      if (state.retired || state.completing) {
        // A session can remain live after its native query ends. Positively
        // refuse peer inputs here; no stdin owner remains to consume them.
        if (peers?.beforeInput(message, false, state) === false) return;
      }
      peers?.bindInputToQuery?.(message, state);
      input.push(message);
    },
    isCommandInputEcho: (event: object) => commandInputEchoes.has(event),
    bindCommandToolAuthority(authority: OrdinarySdkCommandToolAuthority) {
      owners.controller.signal.throwIfAborted();
      assertOrdinarySynchronousFence(authority.commandId, () =>
        owners.authorizeSync(owners.controller.signal),
      );
      states.get(native)!.bindCommandToolAuthority(authority);
    },
    async apply(selection: OrdinaryLocalCommandAdmission['selection']) {
      await owners.authorize(owners.controller.signal, undefined, 'command_setup');
      if (first) {
        first = false;
        return;
      }
      if (hasHistory)
        await assertOrdinaryLocalVertexHistory(
          owners.sdkSessionId,
          owners.cwd,
          owners.options.env?.CLAUDE_CONFIG_DIR,
        );
      await owners.authorize(owners.controller.signal, undefined, 'command_setup');
      const state = states.get(native)!;
      state.retired = true;
      owners.peerMessages?.()?.retireQuery?.(state);
      input.close();
      native.close();
      if (owners.options.spawnClaudeCodeProcess) {
        if (!state.processClose) throw Error('Original SDK process closure unavailable');
        await state.processClose.wait(owners.controller.signal);
      }
      await owners.authorize(owners.controller.signal, undefined, 'command_setup');
      await owners.prepareContext?.(owners.controller.signal);
      await owners.authorize(owners.controller.signal, undefined, 'command_setup');
      owners.authorizeSync(owners.controller.signal);
      input = new AsyncQueue<SDKUserMessage>();
      owners.inputChanged(input);
      if (hasHistory && owners.repairHistoryBeforeResume)
        await owners.repairHistoryBeforeResume(selection);
      native = create(selection);
      runs.push(native);
      await owners.authorize(owners.controller.signal, undefined, 'command_setup');
    },
  };
}
