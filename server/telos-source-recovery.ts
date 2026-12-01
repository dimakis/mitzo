import { dismissReviewedTelosSourcePermission } from '@mitzo/harness';
import type { PermissionRequest, TelosReviewedSaveReconciliation } from '@mitzo/protocol';
import { TelosSourceApprovalStore } from './telos-source-approval-store.js';
import { reconcileReviewedSave } from './telos-source-approval.js';
import { TelosWorkStore } from './telos-work-store.js';
import { createLogger } from './logger.js';
import { describeTelosOperationFailure } from './telos-operation-failure.js';

const log = createLogger('telos-source-recovery');

/** Replays only the authenticated operator's exact prepared saves. The new card
 * has no new approval deadline: it can only retry or dismiss old consent. */
export function createTelosSourcePermissionRecovery(dbPath: () => string) {
  return {
    list(sessionId: string, actorId: string): PermissionRequest[] {
      const store = new TelosSourceApprovalStore(dbPath());
      try {
        return store.recoveries(sessionId, 'operator:' + actorId).map((record) => ({
          permId: record.proof.permId,
          sessionId,
          toolName: record.proof.toolName,
          toolInput: JSON.stringify({
            operation: record.operation.kind,
            proposalSha256: record.input.proposalSha256,
          }),
          title: 'Recover this reviewed Telos save',
          reviewKind: 'telos_source' as const,
          recoveryOnly: true as const,
          approvalScope: 'request' as const,
        }));
      } finally {
        store.close();
      }
    },
    /** Commits the durable dismissal fence first, then reconciles the original
     * save through its owners, so the waiting agent learns the saved item ID or
     * a proven not_created result instead of an unusable unconfirmed status. */
    dismiss(permId: string, sessionId: string, actorId: string) {
      const store = new TelosSourceApprovalStore(dbPath());
      try {
        const record = store.lookup(permId, sessionId, 'operator:' + actorId);
        if (!record || !store.dismiss(permId, sessionId, 'operator:' + actorId)) return false;
        let reconciliation: TelosReviewedSaveReconciliation | undefined;
        let work: TelosWorkStore | undefined;
        try {
          // Read-only: no write lock or schema initialization after the fence.
          work = TelosWorkStore.openReadOnly(dbPath(), { ordinaryConversation: () => false });
          reconciliation = reconcileReviewedSave(
            record,
            { store, work },
            { kind: 'operator', id: actorId },
          );
        } catch (error) {
          // The fence is committed, so no further write can occur. The agent is
          // still released with the honest unconfirmed status and its permId.
          log.error('Dismissed reviewed save reconciliation unavailable', {
            stage: 'dismiss_reconcile',
            code: 'telos_save_reconciliation_unavailable',
            permId,
            sessionId,
            ...describeTelosOperationFailure(error),
          });
        } finally {
          work?.close();
        }
        dismissReviewedTelosSourcePermission(record.proof, {
          receipt: record.receipt,
          canonicalCreation: store.canonical(record.id),
          reconciliation,
        });
        return true;
      } finally {
        store.close();
      }
    },
  };
}
