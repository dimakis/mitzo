import type { MitzoMode } from '@mitzo/protocol';
import { isReadOnlyBuiltinToolCall } from './builtin-tool-behavior.js';

const sdkPrefix = 'mcp__telos__';

/**
 * Every Telos tool call falls into exactly one class. The class, not the tool
 * name or the route, decides whether the session mode can admit it without a
 * card. Unknown tools and operations are `governed`: they always keep review.
 */
export type TelosOperationClass =
  /** Inspection only; no canonical effect. */
  | 'read'
  /** Evidence note on an existing item without a status change. */
  | 'progress_note'
  /** Evidence note with an active/acknowledged/completed transition. */
  | 'progress_status'
  /** New retained revision of a task document under an existing item. */
  | 'artifact_save'
  /** New child under a parent the chat is linked to (origin, role or creator). */
  | 'child_linked'
  /** New child under an unrelated parent, or a new standalone feature. */
  | 'create_other'
  /** Brief edits, lifecycle (archive/unarchive/restore), team, ownership,
   * session creation, slice execution, control requests, outcome creation and
   * source adoption. Always reviewed. */
  | 'governed';

/** How the session mode admits a class. `auto` proceeds without a card; the
 * shared permission handler still applies Ask, skill, workspace and authority
 * checks first. `review` keeps the existing card, including any per-item
 * consent the operator granted. Ask denial is enforced by the shared handler. */
export type TelosModeDecision = 'auto' | 'review';

/** Operation × mode table. Documented in docs/features/approval-modes-reusable-access.md. */
const TABLE: Record<TelosOperationClass, Record<MitzoMode, TelosModeDecision>> = {
  // Ask permits read-only work: reads never card in any mode.
  read: { ask: 'auto', agent: 'auto', auto: 'auto' },
  progress_note: { ask: 'review', agent: 'auto', auto: 'auto' },
  progress_status: { ask: 'review', agent: 'review', auto: 'auto' },
  artifact_save: { ask: 'review', agent: 'review', auto: 'auto' },
  child_linked: { ask: 'review', agent: 'review', auto: 'auto' },
  create_other: { ask: 'review', agent: 'review', auto: 'review' },
  governed: { ask: 'review', agent: 'review', auto: 'review' },
};

function bareName(name: string) {
  return name.startsWith(sdkPrefix) ? name.slice(sdkPrefix.length) : name;
}

function progressClass(input: Record<string, unknown>): TelosOperationClass {
  return input.status === undefined ? 'progress_note' : 'progress_status';
}

/**
 * Pure classification of one Telos call. `linkedParent` is the canonical
 * owner's observation that the conversation is linked to a TelosCreateChild
 * parent; absent means unlinked.
 */
export function classifyTelosOperation(
  name: string,
  input: Record<string, unknown>,
  facts: { linkedParent?: boolean } = {},
): TelosOperationClass {
  const tool = bareName(name);
  if (isReadOnlyBuiltinToolCall(tool, input)) return 'read';
  switch (tool) {
    case 'TelosUpdateItem':
      return progressClass(input);
    case 'TelosManageItem':
      return input.operation === 'update' ? progressClass(input) : 'governed';
    case 'TelosSaveArtifact':
      return 'artifact_save';
    case 'TelosCreateChild':
      return facts.linkedParent === true ? 'child_linked' : 'create_other';
    case 'TelosCreateFeature':
      return 'create_other';
    case 'TelosWorkControl': {
      const command = input.command as { operation?: unknown } | undefined;
      return command?.operation === 'read' || command?.operation === 'inbox' ? 'read' : 'governed';
    }
    default:
      return 'governed';
  }
}

export function telosModeDecision(
  mode: MitzoMode,
  operation: TelosOperationClass,
): TelosModeDecision {
  return TABLE[operation][mode] ?? 'review';
}

/** Audit scope recorded with a mode-admitted call: mode and class, no arguments. */
export function telosModePolicyScope(mode: MitzoMode, operation: TelosOperationClass) {
  return `telos-mode:${mode}:${operation}`;
}
