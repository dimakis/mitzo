import { z } from 'zod';
import { AccountBindingSchema } from '@mitzo/protocol';

/**
 * Worker rotation workspace transfer (docs/features/worker-rotation.md,
 * "Workspace transfer"): a repository task workspace moves from a stopped
 * predecessor chat to a rotation, and from the rotation to the successor
 * chat, one guarded custody step at a time. One writer per tree, always.
 */

/** Why a workspace stays with (or returns to) its owner and the successor starts fresh. */
export type WorkspaceTransferRefusal =
  | 'no_workspace'
  | 'runtime_not_supported'
  | 'openshell'
  | 'owner_running'
  | 'another_owner'
  | 'workspace_damaged'
  | 'workspace_locked'
  | 'workspace_unsupported'
  | 'transfer_limit'
  | 'transfer_unavailable';

/** A named refusal of a custody step. Nothing was written. */
export class WorkspaceTransferError extends Error {
  readonly code: WorkspaceTransferRefusal;
  constructor(code: WorkspaceTransferRefusal, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorkspaceTransferError';
    this.code = code;
  }
}

/**
 * A former owner tried to use a workspace that a rotation (or its successor)
 * now holds. Reopen, resume, wakes and timers all reach this refusal.
 */
export class WorkspaceTransferredError extends Error {
  readonly code = 'workspace_transferred' as const;
  readonly workspaceId: string;
  /** The chat that holds the workspace now; null while the rotation holds it. */
  readonly successorChatId: string | null;
  readonly rotationId: string;
  constructor(input: { workspaceId: string; successorChatId: string | null; rotationId: string }) {
    super(
      input.successorChatId
        ? `workspace_transferred: this chat's workspace now belongs to its successor /chat/${input.successorChatId}. Continue there.`
        : `workspace_transferred: this chat's workspace is held by worker rotation ${input.rotationId}. Its successor continues in it.`,
    );
    this.name = 'WorkspaceTransferredError';
    this.workspaceId = input.workspaceId;
    this.successorChatId = input.successorChatId;
    this.rotationId = input.rotationId;
  }
}

/** Every chat a workspace ever moved away from is kept, up to this bound. */
export const WORKSPACE_TRANSFER_HISTORY_LIMIT = 32;

const reference = z.string().min(1).max(200).regex(/^\S+$/);

export const workspaceTransferSchema = z.strictObject({
  version: z.literal(1),
  /** held: the rotation owns it (no chat does); adopted: the successor owns it;
   * returned: given back to the predecessor before any commit. */
  phase: z.enum(['held', 'adopted', 'returned']),
  /** The rotation's launch identity (rotation id, or `<id>:attempt-N`). */
  holder: reference,
  rotationId: reference,
  fromConversationId: reference,
  toConversationId: reference.nullable(),
  at: z.number().int().nonnegative(),
  /** What the successor replaced, restored if it is given back unused. */
  prior: z
    .strictObject({
      binding: AccountBindingSchema,
      firstReservation: z
        .strictObject({
          conversationId: reference,
          binding: AccountBindingSchema,
          commandFingerprint: z.string().min(1).max(200),
        })
        .optional(),
    })
    .optional(),
  /** A refused successor holds the tree but could not be proven stopped: it
   * runs nothing, and the give-back is retried until the proof holds. */
  returnPending: z
    .strictObject({
      reason: z.string().min(1).max(240),
      /** When the proof first failed: the escalation clock starts here. */
      at: z.number().int().nonnegative(),
      /** When the one-time escalation was recorded; later ticks write nothing. */
      escalatedAt: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /** When custody returned to the predecessor (phase `returned`). */
  returnedAt: z.number().int().nonnegative().optional(),
  /** Chats that held this tree before: their retained references (session
   * cwd) never block the current owner's retirement, and each is refused
   * with `workspace_transferred`. */
  formerConversationIds: z.array(reference).max(WORKSPACE_TRANSFER_HISTORY_LIMIT),
});
export type WorkspaceTransfer = z.infer<typeof workspaceTransferSchema>;
