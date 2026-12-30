import { z } from 'zod';
const id = z.string().min(1).max(200).regex(/^\S+$/);
/** Host-private SDK evidence. These identities never grant access or execution. */
export const OrdinarySdkTurnAcceptedSchema = z.strictObject({
  version: z.literal(1),
  commandId: id,
  providerThreadId: id,
  providerTurnId: id,
  executionFingerprint: z.string().min(1).max(256),
});
/** A provider refusal classified from native SDK evidence for this exact turn.
 * `toolsStarted` is host-observed: false means no top-level tool call began, so
 * a retry cannot repeat an effect of this turn. It grants no retry by itself. */
export const OrdinarySdkTurnRefusalSchema = z.strictObject({
  category: z.literal('usage_exhausted'),
  toolsStarted: z.boolean(),
  resetsAt: z.number().int().positive().max(8_640_000_000_000).optional(),
});
export type OrdinarySdkTurnRefusal = z.infer<typeof OrdinarySdkTurnRefusalSchema>;
/**
 * Compatibility: this record is strictly parsed by every release that reads SDK
 * turn evidence, including releases a rollback may return to. Never add a field
 * here, even an optional one: an older reader would reject the stored record and
 * lose the turn's settled outcome. Record new per-turn facts as a separate
 * private event (see OrdinarySdkTurnRefusalRecordSchema) that older readers
 * never select.
 */
export const OrdinarySdkTurnSettledSchema = OrdinarySdkTurnAcceptedSchema.extend({
  status: z.enum(['completed', 'failed', 'interrupted']),
});
/** Stored as its own private `ordinary_sdk_turn_refusal` event beside the
 * settled record, never inside it. A reader without this schema ignores it.
 * Rollback: a release older than this record does not list the type as private
 * and would send its payload to clients, so it carries only the command id and
 * the reviewed refusal, never the private SDK turn identity. It is written once,
 * with the command's first settled record, and read only for a failed outcome. */
export const OrdinarySdkTurnRefusalRecordSchema = z.strictObject({
  version: z.literal(1),
  commandId: id,
  refusal: OrdinarySdkTurnRefusalSchema,
});
export const OrdinarySdkInterruptTargetSchema = OrdinarySdkTurnAcceptedSchema.extend({
  execution: z.strictObject({
    sessionId: id,
    executionId: id,
    generation: z.number().int().nonnegative(),
  }),
});
export const OrdinarySdkInterruptReceiptSchema = z.strictObject({
  version: z.literal(1),
  requestId: id,
  target: OrdinarySdkInterruptTargetSchema,
});
export type OrdinarySdkInterruptTarget = z.infer<typeof OrdinarySdkInterruptTargetSchema>;
/** Trusted in-process observers only. Never decoded from HTTP or WebSocket. */
export interface OrdinaryTurnLifecycle {
  beforeDispatch(commandId: string): void;
  accepted(commandId: string, providerThreadId: string, providerTurnId: string): void;
  terminal(
    commandId: string,
    providerTurnId: string,
    status: 'completed' | 'interrupted' | 'failed',
  ): void;
  environmentPending?(commandId: string, providerTurnId: string): void;
  terminalConflict?(commandId: string, providerTurnId: string): void;
}
