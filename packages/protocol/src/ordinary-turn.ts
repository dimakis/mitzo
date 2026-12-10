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
export const OrdinarySdkTurnSettledSchema = OrdinarySdkTurnAcceptedSchema.extend({
  status: z.enum(['completed', 'failed', 'interrupted']),
  refusal: OrdinarySdkTurnRefusalSchema.optional(),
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
