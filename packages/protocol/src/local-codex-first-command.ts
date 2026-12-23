import { MessageReplyIdSchema } from './message-reply.js';
import {
  CHAT_MAX_COMMAND_BYTES,
  ChatMessageTextSchema,
  ChatImagesSchema,
} from './chat-input-limits.js';
import { z } from 'zod';
import { SourceSnapshotsSchema } from './source-snapshot.js';
import { OrdinaryLocalCommandSelectionSchema } from './ordinary-local-admission.js';
import { AgentProfileSelectionSchema } from './agent-library.js';
import { SessionRuntimeBindingV1Schema } from './session-runtime-binding.js';
const reference = SessionRuntimeBindingV1Schema.shape.account.shape.accountId;
function validateCommandBounds(
  request: { runtime: { mode: string }; selection: { permission: { mode: string } } },
  ctx: z.RefinementCtx,
) {
  if (request.runtime.mode !== request.selection.permission.mode)
    ctx.addIssue({ code: 'custom', message: 'Permission selection mismatch' });
  if (new TextEncoder().encode(JSON.stringify(request)).length > CHAT_MAX_COMMAND_BYTES)
    ctx.addIssue({ code: 'custom', message: 'Command exceeds bound' });
}
/** Client intent only. The server derives workspace, prompt and owning authority. */
export const LocalCodexFirstCommandSchema = z
  .strictObject({
    runOn: z.literal('local'),
    repositoryWorkspaceId: z.uuid().optional(),
    clientMsgId: reference,
    capabilityRevision: reference,
    runtime: z.strictObject({
      account: SessionRuntimeBindingV1Schema.shape.account
        .extend({ provider: z.enum(['openai-codex', 'openai']) })
        .strict(),
      harness: z.literal('codex'),
      targetId: reference,
      mode: z.enum(['ask', 'agent', 'auto']),
    }),
    selection: OrdinaryLocalCommandSelectionSchema.extend({
      // Namespace/recipe intent is frozen here; owning admission verifies its source and delivery.
      agent: AgentProfileSelectionSchema,
      context: OrdinaryLocalCommandSelectionSchema.shape.context,
      permission: z.strictObject({
        mode: z.enum(['ask', 'agent', 'auto']),
        revision: z.literal(0),
      }),
    }).strict(),
    payload: z.strictObject({
      sourceSnapshots: SourceSnapshotsSchema.optional(),
      replyToMessageId: MessageReplyIdSchema.optional(),
      text: ChatMessageTextSchema.refine((text) => text.length > 0),
      intent: ChatMessageTextSchema.optional(),
      images: ChatImagesSchema.optional(),
    }),
  })
  .superRefine(validateCommandBounds);
export type LocalCodexFirstCommand = z.infer<typeof LocalCodexFirstCommandSchema>;
/** Future-message intent retains the original prepared repository and binding.
 * Admission verifies both identities; this cannot enroll or switch a session.
 */
export const LocalCodexContinuationCommandSchema = LocalCodexFirstCommandSchema.safeExtend({
  repositoryWorkspaceId: z.uuid(),
  sessionId: reference,
});
export type LocalCodexContinuationCommand = z.infer<typeof LocalCodexContinuationCommandSchema>;
/** Shared picker intent for the enrolled ordinary Codex adapters. Software and
 * target compatibility are resolved by server owners before any effects.
 */
export const OrdinaryCodexFirstCommandSchema = z
  .strictObject({
    ...LocalCodexFirstCommandSchema.shape,
    runOn: z.enum(['local', 'openshell']),
    runtime: z.strictObject({
      ...LocalCodexFirstCommandSchema.shape.runtime.shape,
      account: z.strictObject({
        ...LocalCodexFirstCommandSchema.shape.runtime.shape.account.shape,
        provider: z.enum(['openai-codex', 'openai']),
      }),
    }),
  })
  .superRefine(validateCommandBounds);
export type OrdinaryCodexFirstCommand = z.infer<typeof OrdinaryCodexFirstCommandSchema>;
export const OrdinaryCodexContinuationCommandSchema = OrdinaryCodexFirstCommandSchema.safeExtend({
  repositoryWorkspaceId: z.uuid(),
  sessionId: reference,
});
export type OrdinaryCodexContinuationCommand = z.infer<
  typeof OrdinaryCodexContinuationCommandSchema
>;
/** Generic runtime intent preserves strict Codex aliases while adopting Local API Responses. */
export const LocalResponsesFirstCommandSchema = z
  .strictObject({
    ...LocalCodexFirstCommandSchema.shape,
    selection: LocalCodexFirstCommandSchema.shape.selection.extend({
      agent: AgentProfileSelectionSchema,
    }),
    runtime: LocalCodexFirstCommandSchema.shape.runtime.extend({
      account: LocalCodexFirstCommandSchema.shape.runtime.shape.account.extend({
        provider: z.literal('openai'),
      }),
      harness: z.literal('responses'),
    }),
  })
  .superRefine(validateCommandBounds);
export const LocalResponsesContinuationCommandSchema = LocalResponsesFirstCommandSchema.safeExtend({
  repositoryWorkspaceId: z.uuid(),
  sessionId: reference,
});
/** Ordinary Local SDK intent only; ADC, SDK history and physical paths remain server-private. */
export const LocalVertexClaudeFirstCommandSchema = z
  .strictObject({
    ...LocalCodexFirstCommandSchema.shape,
    selection: LocalCodexFirstCommandSchema.shape.selection
      .extend({
        agent: AgentProfileSelectionSchema,
        context: z.strictObject({ source: z.literal('none'), revision: z.null() }),
      })
      .strict(),
    runtime: z.strictObject({
      ...LocalCodexFirstCommandSchema.shape.runtime.shape,
      account: LocalCodexFirstCommandSchema.shape.runtime.shape.account
        .extend({ provider: z.enum(['anthropic-vertex', 'anthropic-claude', 'anthropic-api']) })
        .strict(),
      harness: z.literal('claude-sdk'),
    }),
  })
  .superRefine((request, ctx) => {
    if (request.runtime.mode !== request.selection.permission.mode)
      ctx.addIssue({ code: 'custom', message: 'Permission selection mismatch' });
    if (new TextEncoder().encode(JSON.stringify(request)).length > CHAT_MAX_COMMAND_BYTES)
      ctx.addIssue({ code: 'custom', message: 'Command exceeds bound' });
  });
export const LocalVertexClaudeContinuationCommandSchema =
  LocalVertexClaudeFirstCommandSchema.safeExtend({
    repositoryWorkspaceId: z.uuid(),
    sessionId: z.string().min(1).max(200).regex(/^\S+$/),
  });
export type LocalVertexClaudeFirstCommand = z.infer<typeof LocalVertexClaudeFirstCommandSchema>;
export type LocalVertexClaudeContinuationCommand = z.infer<
  typeof LocalVertexClaudeContinuationCommandSchema
>;

export const LocalGeminiFirstCommandSchema = z
  .strictObject({
    ...LocalResponsesFirstCommandSchema.shape,
    runtime: LocalResponsesFirstCommandSchema.shape.runtime.extend({
      account: LocalResponsesFirstCommandSchema.shape.runtime.shape.account.extend({
        provider: z.literal('google-vertex'),
      }),
      harness: z.literal('gemini'),
    }),
  })
  .superRefine(validateCommandBounds)
  .superRefine((request, ctx) => {
    if (request.payload.images?.length)
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'images'],
        message: 'Gemini image attachments are unsupported',
      });
  });
export const LocalGeminiContinuationCommandSchema = LocalGeminiFirstCommandSchema.safeExtend({
  repositoryWorkspaceId: z.uuid(),
  sessionId: reference,
});
export const OrdinaryRuntimeFirstCommandSchema = OrdinaryCodexFirstCommandSchema.or(
  LocalResponsesFirstCommandSchema,
)
  .or(LocalGeminiFirstCommandSchema)
  .or(LocalVertexClaudeFirstCommandSchema);
export const OrdinaryRuntimeContinuationCommandSchema = OrdinaryCodexContinuationCommandSchema.or(
  LocalResponsesContinuationCommandSchema,
)
  .or(LocalGeminiContinuationCommandSchema)
  .or(LocalVertexClaudeContinuationCommandSchema);
export type OrdinaryRuntimeFirstCommand = z.infer<typeof OrdinaryRuntimeFirstCommandSchema>;
export type OrdinaryRuntimeContinuationCommand = z.infer<
  typeof OrdinaryRuntimeContinuationCommandSchema
>;

export const LocalCodexFirstCommandReceiptSchema = z.strictObject({
  ok: z.literal(true),
  clientMsgId: reference,
  sessionId: reference,
  dispatched: z.boolean(),
  // preparing: acknowledged before workspace reservation and provider startup;
  // admission is confirmed only by a later exact consumed receipt.
  state: z.enum(['reserved', 'uncertain', 'consumed', 'preparing']),
});
export type LocalCodexFirstCommandReceipt = z.infer<typeof LocalCodexFirstCommandReceiptSchema>;
/** Sanitized provider failure attached to a refused entry or a retained
 * command observation, so the client can render the reviewed stable code and
 * message instead of generic unavailable text. Mirrors the ProviderFailure
 * interface in types.ts; only reviewed categories and limit types parse. */
export const ProviderFailureWireSchema = z.strictObject({
  category: z.enum([
    'overloaded',
    'rate_limited',
    'usage_exhausted',
    'timeout',
    'transport',
    'policy',
    'context',
    'authentication',
    'input_modality',
    'unknown',
  ]),
  code: z.string().min(1).max(200).optional(),
  retryable: z.boolean(),
  ambiguous: z.boolean(),
  attempt: z.number().int().nonnegative(),
  correlationId: z.uuid(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  resetsAt: z.number().int().nonnegative().optional(),
  limitType: z
    .enum([
      'five_hour',
      'seven_day',
      'seven_day_opus',
      'seven_day_sonnet',
      'seven_day_overage_included',
      'overage',
      'credits',
      'spend_limit',
    ])
    .optional(),
  accountLabel: z.string().min(1).max(120).optional(),
  message: z.string().min(1).max(2048),
});
export type ProviderFailureWire = z.infer<typeof ProviderFailureWireSchema>;
/** A retained receipt observation is not acknowledgement of this submitted request. */
export const LocalCodexRetainedCommandObservationSchema = z.strictObject({
  ok: z.literal(false),
  code: z.literal('retained_command'),
  error: z.literal('Local Codex entry unavailable'),
  clientMsgId: reference,
  sessionId: reference,
  state: z.enum(['reserved', 'uncertain', 'consumed']),
  // The first reviewed provider refusal in the preparation chain keeps its
  // stable code and message instead of the generic unavailable text.
  providerFailure: ProviderFailureWireSchema.optional(),
});

/** Generic runtime entry retains the same receipt semantics and route-specific reasons. */
export { KNOWLEDGE_RUNTIME_UNAVAILABLE_MESSAGE } from './runtime-failure.js';
import { RuntimeFailureSchema, runtimeFailureMessage } from './runtime-failure.js';
export const KnowledgeRuntimeFailureSchema = z.strictObject({
  runtimeFailureCode: z.literal('knowledge_unavailable'),
  diagnosticId: z.uuid(),
});
export type KnowledgeRuntimeFailure = z.infer<typeof KnowledgeRuntimeFailureSchema>;
export function knowledgeRuntimeFailureMessage(failure: KnowledgeRuntimeFailure): string {
  return runtimeFailureMessage(failure);
}
export const OrdinaryCodexRetainedCommandObservationSchema =
  LocalCodexRetainedCommandObservationSchema.extend({
    error: z.enum(['Local Codex entry unavailable', 'Conversation runtime unavailable']),
  }).or(
    LocalCodexRetainedCommandObservationSchema.extend({
      // Ignore upstream text; the client renders only the reviewed code and UUID.
      error: z.string().max(2048),
      runtimeFailure: RuntimeFailureSchema,
    }),
  );

/** Failure without a verified admission receipt establishes no delivery state.
 * This response never proves non-admission or grants replacement/replay. */
export const OrdinaryRuntimeEntryFailureSchema = z.strictObject({
  ok: z.literal(false),
  code: z.literal('entry_unavailable'),
  error: z.string().max(2048),
  clientMsgId: reference,
  sessionId: reference,
  runtimeFailure: RuntimeFailureSchema,
  providerFailure: ProviderFailureWireSchema.optional(),
});

/** Withdrawal is a non-delivery receipt. The old command ID can never execute. */
export const OrdinaryCommandWithdrawalReceiptSchema = z.strictObject({
  ok: z.literal(true),
  code: z.literal('command_withdrawn'),
  clientMsgId: reference,
  sessionId: reference,
  wireFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Terminal settlement of a retained Claude command (failed startup, ended
 * runtime or restart). Its ID can never execute, so the device retires its copy
 * and keeps the composer draft. `notice` is the host's sanctioned outcome text.
 * not_delivered proves the agent never received it; unknown means it may have. */
export const OrdinarySdkSettledCommandSchema = z.strictObject({
  ok: z.literal(false),
  code: z.literal('command_settled'),
  settlement: z.enum(['not_delivered', 'unknown']),
  error: z.string().min(1).max(2048),
  clientMsgId: reference,
  sessionId: reference,
  /** The classified startup failure, when this request observed it directly. */
  runtimeFailure: RuntimeFailureSchema.optional(),
});
export type OrdinarySdkSettledCommand = z.infer<typeof OrdinarySdkSettledCommandSchema>;
