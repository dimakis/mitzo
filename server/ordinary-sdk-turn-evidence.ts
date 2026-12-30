import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  OrdinarySdkTurnAcceptedSchema as Accepted,
  OrdinarySdkTurnSettledSchema as Settled,
  OrdinarySdkInterruptTargetSchema,
  OrdinarySdkTurnRefusalRecordSchema as RefusalRecord,
  type ExecutionToken,
  type OrdinarySdkTurnRefusal,
  type ProviderFailure,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import {
  captureOrdinaryReplyExecution,
  recordOrdinaryReplySource,
} from './collaboration-ordinary-replies.js';
import { ordinaryContributorCommandExecution } from './ordinary-codex-command-execution.js';

const id = z.string().min(1).max(200).regex(/^\S+$/);
type Store = Pick<
  EventStore,
  | 'getOrdinarySdkTurnEvents'
  | 'getOrdinarySdkTurnRefusals'
  | 'getSendCommand'
  | 'getOrdinarySdkInputCancellation'
  | 'getOrdinaryCommandExecutionAdmission'
  | 'readOrdinaryCommandExecutionEvidence'
  | 'getOrdinaryReplySourceEvents'
  | 'recordOrdinaryProviderTurnTerminal'
  | 'getOrdinaryProviderTurnTerminal'
  | 'append'
>;

function retained(store: Store, sessionId: string, commandId: string) {
  const events = store.getOrdinarySdkTurnEvents(sessionId, commandId);
  const acknowledgments = events.filter((e) => e.type === 'ordinary_sdk_turn_accepted');
  const terminals = events.filter((e) => e.type === 'ordinary_sdk_turn_settled');
  if (events.length > 2 || acknowledgments.length > 1 || terminals.length > 1)
    throw Error('Ambiguous ordinary SDK turn evidence');
  const accepted = acknowledgments[0] ? Accepted.parse(acknowledgments[0].payload) : undefined;
  const settled = terminals[0] ? Settled.parse(terminals[0].payload) : undefined;
  if (accepted?.commandId !== undefined && accepted.commandId !== commandId)
    throw Error('Original ordinary SDK command identity changed');
  if (settled) {
    const identity = Accepted.strip().parse(settled);
    if (!accepted || !isDeepStrictEqual(identity, accepted))
      throw Error('Original ordinary SDK terminal identity changed');
  }
  if (accepted) {
    const admission = ordinaryContributorCommandExecution(store, sessionId, commandId, {
      historical: true,
      fingerprint: accepted.executionFingerprint,
    });
    if (admission.binding.harness.implementation !== 'claude-sdk')
      throw Error('Original ordinary SDK execution required');
  }
  return { accepted, settled };
}

/** Borrowed ordinary command evidence only. The SDK queue and its exact parent
 * input echo own acceptance; callback-settled native results own completion.
 * Renderer text, transport closure and generic execution cleanup prove neither. */
export class OrdinarySdkTurnEvidence {
  constructor(
    private readonly store: Store,
    private readonly sessionId: string,
    private readonly sdkSessionId: string,
  ) {
    id.parse(sdkSessionId);
  }

  accepted(commandId: string, inputUuid: string) {
    const execution = captureOrdinaryReplyExecution(this.store, this.sessionId, {
      commandId,
      providerThreadId: this.sdkSessionId,
      providerTurnId: inputUuid,
    });
    const next = Accepted.parse({ version: 1, ...execution });
    const previous = retained(this.store, this.sessionId, commandId);
    if (previous.accepted && !isDeepStrictEqual(previous.accepted, next))
      throw Error('Original ordinary SDK input acknowledgment changed');
    if (!previous.accepted) this.store.append(this.sessionId, 'ordinary_sdk_turn_accepted', next);
    return next;
  }
  interruptTarget(commandId: string, inputUuid: string, execution: ExecutionToken) {
    const { accepted, settled } = retained(this.store, this.sessionId, commandId);
    if (
      !accepted ||
      settled ||
      accepted.providerThreadId !== this.sdkSessionId ||
      accepted.providerTurnId !== inputUuid ||
      execution.sessionId !== this.sessionId
    )
      throw Error('Original SDK interruption target unavailable');
    return OrdinarySdkInterruptTargetSchema.parse({ ...accepted, execution });
  }
  message(commandId: string, messageId: string) {
    const { accepted, settled } = retained(this.store, this.sessionId, commandId);
    if (!accepted || settled || accepted.providerThreadId !== this.sdkSessionId)
      throw Error('Original ordinary SDK reply acknowledgment unavailable');
    const execution = Accepted.omit({ version: true }).strip().parse(accepted);
    recordOrdinaryReplySource(
      this.store,
      this.sessionId,
      {
        commandId,
        messageId,
        providerThreadId: accepted.providerThreadId,
        providerTurnId: accepted.providerTurnId,
      },
      execution,
    );
  }
  settled(
    commandId: string,
    inputUuid: string,
    status: z.infer<typeof Settled>['status'],
    refusal?: OrdinarySdkTurnRefusal,
  ) {
    const previous = retained(this.store, this.sessionId, commandId);
    if (
      !previous.accepted ||
      previous.accepted.providerThreadId !== this.sdkSessionId ||
      previous.accepted.providerTurnId !== inputUuid
    )
      throw Error('Original ordinary SDK result acknowledgment unavailable');
    const next = Settled.parse({ ...previous.accepted, status });
    // A refusal describes only a failed turn; it never qualifies a success. It
    // is kept beside the settled record, never in it: see OrdinarySdkTurnSettledSchema.
    const refused =
      status === 'failed' && refusal
        ? RefusalRecord.parse({ version: 1, commandId, refusal })
        : undefined;
    if (previous.settled && !isDeepStrictEqual(previous.settled, next))
      throw Error('Original ordinary SDK terminal outcome changed');
    this.store.recordOrdinaryProviderTurnTerminal(this.sessionId, commandId, status);
    if (previous.settled) return;
    this.store.append(this.sessionId, 'ordinary_sdk_turn_settled', next);
    if (refused) this.store.append(this.sessionId, 'ordinary_sdk_turn_refusal', refused);
  }
}

export function observedOrdinarySdkOutcome(store: Store, sessionId: string, commandId: string) {
  return readOrdinarySdkTurnDiagnostic(store, sessionId, commandId).sdkOutcome;
}

/** Validated retained provenance only. Missing input/result evidence is never
 * proof of a safe replay; callers must qualify original operator custody. */
export function readOrdinarySdkTurnDiagnostic(store: Store, sessionId: string, commandId: string) {
  const { accepted, settled } = retained(store, sessionId, commandId);
  const cancellation = accepted
    ? undefined
    : store.getOrdinarySdkInputCancellation(sessionId, commandId);
  const sdkOutcome = !accepted
    ? cancellation === 'stopped'
      ? ('interrupted' as const)
      : cancellation === 'abandoned'
        ? ('failed' as const)
        : undefined
    : !settled || store.getOrdinaryProviderTurnTerminal(sessionId, commandId) !== settled.status
      ? ('uncertain' as const)
      : settled.status;
  return {
    inputAcknowledged: !!accepted,
    ...(accepted
      ? { providerThreadId: accepted.providerThreadId, providerTurnId: accepted.providerTurnId }
      : {}),
    ...(cancellation ? { inputCancellation: cancellation } : {}),
    sdkOutcome,
    ...(sdkOutcome === 'failed' && accepted
      ? optionalRefusal(retainedRefusal(store, sessionId, commandId))
      : {}),
  };
}

function optionalRefusal(refusal: OrdinarySdkTurnRefusal | undefined) {
  return refusal ? { refusal } : {};
}

/** A refusal is optional evidence: anything but one exact, valid record for
 * this command's failed settled turn reads as none, which keeps the repeat
 * confirmation. The record is written only with the command's first settled
 * record, so the command id binds it to that turn. */
function retainedRefusal(
  store: Store,
  sessionId: string,
  commandId: string,
): OrdinarySdkTurnRefusal | undefined {
  const records = store.getOrdinarySdkTurnRefusals(sessionId, commandId);
  if (records.length !== 1) return undefined;
  const record = RefusalRecord.safeParse(records[0]);
  return record.success ? record.data.refusal : undefined;
}

/** The retained refusal for a failed SDK result: only a classified usage
 * exhaustion, with whether any top-level tool call began during the turn. */
export function ordinarySdkTurnRefusal(
  result: { is_error?: boolean; provider_failure?: ProviderFailure },
  evidence: { toolsStarted: boolean } | undefined,
): OrdinarySdkTurnRefusal | undefined {
  const failure = result.provider_failure;
  if (result.is_error !== true || failure?.category !== 'usage_exhausted' || !evidence) return;
  return {
    category: 'usage_exhausted',
    toolsStarted: evidence.toolsStarted,
    ...(failure.resetsAt ? { resetsAt: failure.resetsAt } : {}),
  };
}

/** The owned SDK route's result settlement, shared by the chat runtime and its
 * tests: a failed result carries its classified refusal to settled evidence. */
export function observeOrdinarySdkResult(
  owner: {
    resultObserved(
      inputUuid: string | undefined,
      failed: boolean,
      options: { dispatchSuccessor: false; refusal?: OrdinarySdkTurnRefusal },
    ): Promise<void>;
  },
  inputUuid: string | undefined,
  result: { is_error?: boolean; provider_failure?: ProviderFailure },
  evidence: { toolsStarted: boolean } | undefined,
): Promise<void> {
  return owner.resultObserved(inputUuid, result.is_error === true, {
    dispatchSuccessor: false,
    refusal: ordinarySdkTurnRefusal(result, evidence),
  });
}
