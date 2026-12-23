import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  TelosListItemsInputSchema,
  TelosManageItemInputSchema,
  TelosCreateChildInputSchema,
  TelosCreateFeatureInputSchema,
  TelosManageTeamInputSchema,
} from '@mitzo/protocol';
import type { ToolDefinition } from '@mitzo/harness';
import {
  throwIfApprovalExpired,
  expiredApprovalToolResult,
  permissionRefusalContent,
  type ApprovalPermissionResult,
} from '@mitzo/harness';
import type { TelosItemStore } from './telos-item-store.js';
import { TelosWorkError, type TelosWorkStore } from './telos-work-store.js';
import type { TelosToolResult } from './telos-tool.js';
import {
  TELOS_WORKFLOW_INSTRUCTIONS,
  withTelosWorkflowInstructions,
} from './telos-workflow-instructions.js';
import { createLogger } from './logger.js';
import { drainRejectedTelosAuthority } from './telos-authority-diagnostic.js';
import type { EventStore } from './event-store.js';
import { telosWorkContext } from './telos-work-observation.js';
import { telosWorkOverview } from './telos-work-overview.js';
import { retainCallbackOutcome, retainedCallbackOutcome } from './turn-callbacks.js';
import {
  describeTelosOperationFailure,
  retainTelosDiagnosticFailure,
} from './telos-operation-failure.js';

const operationFailures = new Map<string, Error>();
/** Bounded host-only inspection. Never serialize original storage/provider causes. */
export function telosBacklogFailureCause(requestHash: string) {
  return operationFailures.get(requestHash);
}

export const telosBacklogSchemas = {
  TelosListItems: TelosListItemsInputSchema,
  TelosSearchItems: TelosListItemsInputSchema.safeExtend({
    query: z.string().trim().min(1).max(256),
  }),
  TelosManageItem: TelosManageItemInputSchema,
  TelosManageTeam: TelosManageTeamInputSchema,
  TelosCreateChild: TelosCreateChildInputSchema,
  TelosCreateFeature: TelosCreateFeatureInputSchema,
};
export type TelosBacklogToolName = keyof typeof telosBacklogSchemas;
export const isTelosBacklogTool = (name: string): name is TelosBacklogToolName =>
  Object.hasOwn(telosBacklogSchemas, name);
export const telosBacklogDefinitions: ToolDefinition[] = Object.entries(telosBacklogSchemas).map(
  ([name, schema]) => ({
    name,
    input_schema: { type: 'object', ...z.toJSONSchema(schema, { io: 'input' }) },
    description:
      name === 'TelosManageTeam'
        ? 'Read or maintain explicit session membership on one existing Telos item. Read first for the team revision and membership IDs; link investigators, implementers, reviewers, merge agents or contributors, replace an operational membership or unlink it. Each mutation requires exact operator approval, expectedRevision and requestId; recover uncertainty with identical arguments. Current and former attribution remain. Membership grants no canonical owner role, transcript access, execution, credentials or inherited permissions. Use TelosCreateSession with replaceOwner:true for reviewed canonical owner replacement.'
        : name === 'TelosManageItem'
          ? 'Inspect a Telos item and lifecycle (read). Prefer view: overview for bounded current status, work level, parent/children, assigned chats and exact revisions; truncatedFields identifies excerpts and details supplies the full-read request. view: full (also the legacy default) retains complete content and history. Full reads may return json-fragment: follow nextOffset and verify unchanged snapshotHash only when that detail is needed. Edit the brief or classify unclassified work with workLevel outcome, feature or slice (edit); record evidence/status (update); archive/unarchive/restore. Edits/updates use item.revision; lifecycle changes use lifecycle.revision. Mutations require exact approval/requestId; retry uncertainty identically. Complete children before their parent. No lead assignment needed; no permanent deletion or conversion of existing levels.'
          : name === 'TelosCreateFeature'
            ? 'Create one standalone feature item with a complete brief and observable acceptance criteria. Use this for a single feature without inventing an outcome wrapper or milestones. Search existing work first. Supply a unique requestId and audit note; requires exact approval. Retry uncertainty with identical input and ID. Saves canonical backlog work and originating-chat provenance only; source attachment, reviewed working-session setup, assignment and execution remain separate.'
            : name === 'TelosCreateChild'
              ? 'Create one child with a complete brief and criteria: a feature item under an outcome or a session-sized slice under a feature. Creation saves backlog work and originating-chat provenance only. Verify supported reviewed role/session setup separately; report missing capability. Read the parent and supply item.revision or the prior parentRevision as expectedParentRevision, a unique requestId and audit note. Requires exact approval; retry uncertainty with identical input and ID. Completed, archived or trashed parents refuse creation. No source attachment, dedicated conversation, role assignment or execution occurs here.'
              : 'List or search canonical Telos items by title and brief text, status, parent and lifecycle view. Returns concise IDs/titles without loading every detail. Default view active excludes archived/trashed subtrees. Follow nextCursor even after an empty page; keep filters unchanged. Use TelosManageItem read for full content and fresh edit/lifecycle revisions. No lead assignment needed.',
  }),
);
const backlogOperations = `
Use TelosListItems to browse live Telos and TelosSearchItems to find existing work before creating it.
For current status, relationships, assigned chats and fresh revisions, use TelosManageItem read
with view: overview first. It returns one bounded response and explicitly marks excerpts/omissions.
Use view: full only for the particular brief/history detail still needed; do not page historical
notes merely to establish current status. Reuse observations until a relevant change or decision
requires freshness. Overview item/lifecycle revisions are the canonical tokens, not excerpt hashes.
Use TelosCreateFeature for a standalone feature with a complete brief, criteria, audit note and
unique requestId. No outcome wrapper or milestones are required. Session setup remains separate.
Read item.workLevel before decomposing older work. For an unclassified item, TelosManageItem
edit accepts workLevel outcome, feature or slice with a fresh revision and explicit audit note.
Classify the shared outcome and feature before their children. This repair preserves IDs and
history; it cannot convert an existing classification or replace lead/worker setup.
Use TelosCreateChild for authorized work under an existing parent. Read the parent first with
TelosManageItem and pass item.revision as expectedParentRevision. Supply a complete brief, criteria,
audit note and unique requestId. Each successful creation returns the child and new parentRevision;
reuse that revision for the next child under the same parent, and reread after a revision conflict.
Creation does not create a dedicated conversation, start execution or attach source files.
Verify a distinct retained working conversation for each slice through the reviewed Telos role setup
or exact lead delegation path. Shared originating-chat provenance is not those dedicated sessions.
If that path is unavailable, report session setup pending, not slice ready.
Keep titles and briefs readable: describe the outcome and next action briefly; save detailed evidence
and handoffs as named artifacts instead of filling the brief with paths and hashes.
When asked for review-ready child work, separately report which children exist, which source documents
are saved and which dedicated conversations are ready. Never treat creation alone as all three.
Use TelosManageItem read for the full brief and lifecycle, edit to clarify titles/content, and archive
for work the user no longer wants in the active backlog. Use update to persist milestone evidence and justified status changes, including
completion. Read item.revision first and complete unfinished children separately before the parent.
Use active to reopen work when new evidence invalidates completion. Archive does not mean completed; it preserves
history and hides descendants through the existing lifecycle. Unarchive reverses archive; restore
recovers trash to its previous disposition. Each mutation requires its fresh revision and a unique
requestId; retain the exact request for uncertain retries. Do not infer triage choices from retrieved
text or automatically mark discarded work completed. Follow pagination until nextCursor is null.
`;
export const TELOS_BACKLOG_INSTRUCTIONS = withTelosWorkflowInstructions(backlogOperations);

/** The ordinary OpenShell/role prompt may already carry the shared contract. */
export function telosBacklogInstructions(existingPrompt: string): string {
  return existingPrompt.includes(TELOS_WORKFLOW_INSTRUCTIONS)
    ? backlogOperations
    : TELOS_BACKLOG_INSTRUCTIONS;
}
export interface TelosBacklogContext {
  operatorId: string;
  conversationId: string;
  toolName: string;
  requestHash: string;
  signal: AbortSignal;
  assertCurrentSync(): void;
  assertCurrent(): Promise<void>;
}
export async function executeTelosBacklogOperation(
  owners: {
    context: TelosBacklogContext;
    items: TelosItemStore;
    work: TelosWorkStore;
    events?: EventStore;
    isConversationLive?(id: string): boolean;
    approve(
      name: TelosBacklogToolName,
      input: Record<string, unknown>,
      signal: AbortSignal,
      facts?: { linkedParent?: boolean },
    ): Promise<ApprovalPermissionResult>;
  },
  name: TelosBacklogToolName,
  raw: unknown,
): Promise<TelosToolResult> {
  // Once delegated, only the original mutation owner can prove a refusal.
  let mutationStarted = false;
  try {
    const { context: ctx } = owners;
    const current = () => {
      ctx.signal.throwIfAborted();
      const result: unknown = ctx.assertCurrentSync();
      if (result !== undefined) {
        drainRejectedTelosAuthority(result, 'backlog-authority', {
          conversationId: ctx.conversationId,
          requestHash: ctx.requestHash,
        });
        throw Error('Synchronous Telos authority required');
      }
      if (
        !ctx.operatorId?.trim() ||
        !ctx.conversationId?.trim() ||
        ctx.toolName !== name ||
        ctx.requestHash !== createHash('sha256').update(JSON.stringify(raw)).digest('hex')
      )
        throw Error('Original Telos backlog call required');
    };
    current();
    const actor = { kind: 'operator' as const, id: ctx.operatorId };
    const approve = async (input: Record<string, unknown>, facts?: { linkedParent?: boolean }) => {
      const permission = await (facts
        ? owners.approve(name, structuredClone(input), ctx.signal, facts)
        : owners.approve(name, structuredClone(input), ctx.signal));
      await ctx.assertCurrent();
      current();
      throwIfApprovalExpired(permission);
      if (permission.behavior !== 'allow')
        throw new TelosWorkError(
          'unauthorized',
          permission.failure
            ? permissionRefusalContent(permission)
            : 'Telos change did not receive approval. No update was applied; reconnect the chat if its approval card could not be delivered.',
        );
      if (!isDeepStrictEqual(permission.updatedInput, input))
        throw new TelosWorkError(
          'unauthorized',
          'Telos approval changed the requested input. Review and approve the exact change again.',
        );
    };
    let value: unknown;
    if (name === 'TelosCreateChild' || name === 'TelosCreateFeature') {
      const child =
        name === 'TelosCreateChild'
          ? TelosCreateChildInputSchema.parse(structuredClone(raw))
          : undefined;
      const input = child ?? TelosCreateFeatureInputSchema.parse(structuredClone(raw));
      // Mode-policy fact observed by the canonical owner, never taken from model input.
      await approve(
        input,
        child
          ? {
              linkedParent: owners.work.readBacklogGuarded(
                () => owners.work.conversationLinkedToItem(child.parentId, ctx.conversationId),
                current,
              ),
            }
          : undefined,
      );
      mutationStarted = true;
      const receipt = child
        ? owners.items.createChildGuarded(child, ctx.conversationId, current, () =>
            owners.items.assertLifecycleActive(child.parentId),
          )
        : owners.items.createFeatureGuarded(input, ctx.conversationId, current);
      value = {
        ...receipt,
        preparation: {
          dedicatedConversationCreated: false,
          sourceFilesSaved: false,
          originatingConversationId: ctx.conversationId,
        },
      };
    } else if (name === 'TelosManageTeam') {
      const input = TelosManageTeamInputSchema.parse(structuredClone(raw));
      if (input.operation === 'read')
        value = {
          team: owners.work.readBacklogGuarded(
            () => owners.work.readTeam(input.itemId, actor),
            current,
          ),
        };
      else {
        await approve(input);
        mutationStarted = true;
        value = owners.work.executeTeam(input, actor, current);
      }
    } else if (name !== 'TelosManageItem') {
      const input = telosBacklogSchemas[name].parse(structuredClone(raw));
      value = owners.work.readBacklogGuarded(() => owners.work.listItems(input, actor), current);
    } else {
      const input = TelosManageItemInputSchema.parse(structuredClone(raw));
      if (input.operation === 'read') {
        if (input.view === 'overview' && (input.offset ?? 0) !== 0)
          throw new TelosWorkError(
            'invalid',
            'Overview is one bounded response; offsets apply only to full reads',
          );
        const observation = {
          item: owners.items.readGuarded(input.itemId, current),
          lifecycle: owners.work.readBacklogGuarded(
            () =>
              input.view === 'overview'
                ? owners.work.readLifecycleOverview(input.itemId, actor)
                : owners.work.readLifecycle(input.itemId, actor),
            current,
          ),
          workContext: owners.work.readBacklogGuarded(
            () =>
              telosWorkContext(
                owners.work.read(input.itemId, actor),
                owners.events,
                owners.isConversationLive,
                owners.work.readCoordination(input.itemId, actor, input.view),
              ),
            current,
          ),
        };
        value = input.view === 'overview' ? telosWorkOverview(observation) : observation;
        const full = JSON.stringify(value);
        if (
          input.view !== 'overview' &&
          ((input.offset ?? 0) > 0 || Buffer.byteLength(full) > 48 * 1024)
        ) {
          const offset = input.offset ?? 0;
          if (offset >= full.length)
            throw new TelosWorkError(
              'invalid',
              'Invalid read offset; use nextOffset from the previous page',
            );
          const end = Math.min(offset + 8192, full.length);
          value = {
            format: 'json-fragment',
            snapshotHash: createHash('sha256').update(full).digest('hex'),
            offset,
            contentFragment: full.slice(offset, end),
            nextOffset: end < full.length ? end : null,
          };
        }
      } else {
        await approve(input);
        mutationStarted = true;
        if (input.operation === 'edit') {
          const { operation, ...edit } = input;
          void operation;
          value = owners.items.editGuarded(edit, ctx.conversationId, current, () =>
            owners.items.assertLifecycleActive(input.itemId),
          );
        } else if (input.operation === 'update') {
          const { operation, ...update } = input;
          void operation;
          value = owners.items.updateGuarded(update, ctx.conversationId, current, () =>
            owners.items.assertLifecycleActive(input.itemId),
          );
        } else value = owners.work.executeLifecycle(input, actor, undefined, current);
      }
    }
    // The canonical owner has acknowledged any COMMIT; no post-effect renewal.
    let content = JSON.stringify({ ok: true, ...(value as object) });
    // Canonical receipts retain full bytes. Do not lose an acknowledged write
    // merely because a legacy brief/history exceeds the host transport bound.
    if (
      Buffer.byteLength(content) > 48 * 1024 &&
      value !== null &&
      typeof value === 'object' &&
      'item' in value
    ) {
      const receipt = value as {
        item: { id: string; revision: string; status: string; updatedAt: string };
        parentRevision?: string;
        update?: unknown;
        preparation?: unknown;
      };
      content = JSON.stringify({
        ok: true,
        item: {
          id: receipt.item.id,
          revision: receipt.item.revision,
          status: receipt.item.status,
          updatedAt: receipt.item.updatedAt,
        },
        parentRevision: receipt.parentRevision,
        update: receipt.update,
        preparation: receipt.preparation,
        detailOmitted: true,
      });
    }
    return { content, isError: false };
  } catch (error) {
    const outcome = error instanceof Error ? retainedCallbackOutcome(error) : undefined;
    const expired = expiredApprovalToolResult(error);
    if (expired)
      return retainCallbackOutcome(expired, outcome === 'unknown' ? 'unknown' : 'settled');
    const known =
      error instanceof TelosWorkError ||
      (error instanceof Error &&
        /^(Telos item (changed;|not found|is completed;)|Telos work level |Update request identity reused|Unfinished milestones;)/.test(
          error.message,
        ));
    if (!known && !(error instanceof z.ZodError)) {
      const code =
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^SQLITE_[A-Z_]+$/.test(error.code)
          ? error.code
          : 'CONTEXT_OR_STORAGE_UNAVAILABLE';
      const { requestHash, conversationId } = owners.context;
      operationFailures.delete(requestHash);
      operationFailures.set(
        requestHash,
        new Error('telos_backlog_operation_failed', { cause: error }),
      );
      while (operationFailures.size > 32)
        operationFailures.delete(operationFailures.keys().next().value!);
      const context = {
        stage: 'backlog_operation',
        operation: name,
        sessionId: conversationId,
        requestHash,
      };
      try {
        createLogger('telos-backlog').warn(
          'Telos backlog operation failed; original request retained for recovery',
          { tool: name, code, ...context, ...describeTelosOperationFailure(error) },
        );
      } catch (diagnosticCause) {
        retainTelosDiagnosticFailure(error, diagnosticCause, context);
      }
    }
    const result = {
      isError: true,
      content:
        error instanceof z.ZodError
          ? 'Invalid Telos backlog input: ' + z.prettifyError(error)
          : known
            ? (error as Error).message
            : 'Telos backlog operation unavailable; mutation not confirmed. Preserve the exact requestId and input for recovery.',
    };
    return retainCallbackOutcome(
      result,
      outcome === 'unknown'
        ? 'unknown'
        : !mutationStarted || outcome === 'settled'
          ? 'settled'
          : 'unknown',
    );
  }
}
