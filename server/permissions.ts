export {
  onPermissionLifecycle,
  registerPending,
  resolvePending,
  removePending,
  hasPending,
  isCompletePendingBashCommand,
  isCompletePendingToolInput,
  getPendingSessionId,
  denyPendingBySession,
  getPendingTelosSourceReview,
  resolveReviewedTelosSourcePermission,
} from '@mitzo/harness';
import { getPendingRequestsBySession as livePendingRequests } from '@mitzo/harness';
import type { PermissionRequest } from '@mitzo/protocol';
import { createLogger } from './logger.js';
import { TelosWorkError } from './telos-work-store.js';
import { describeTelosOperationFailure } from './telos-operation-failure.js';

const log = createLogger('permissions');
let sourceRecovery:
  | {
      list(sessionId: string, actorId: string): PermissionRequest[];
      dismiss(permId: string, sessionId: string, actorId: string): boolean;
    }
  | undefined;
export function configureTelosSourcePermissionRecovery(recovery: typeof sourceRecovery) {
  sourceRecovery = recovery;
}
export function getPendingRequestsBySession(
  sessionId: string,
  actorId?: string,
): PermissionRequest[] {
  const live = livePendingRequests(sessionId);
  if (!actorId || !sourceRecovery) return live;
  try {
    return [
      ...new Map(
        [...live, ...sourceRecovery.list(sessionId, actorId)].map((request) => [
          request.permId,
          request,
        ]),
      ).values(),
    ];
  } catch (error) {
    // Live cards stay usable, but missing recovery cards must be observable.
    log.error('Retained Telos save recoveries unavailable', {
      stage: 'list_recoveries',
      code: 'telos_save_recovery_list_unavailable',
      sessionId,
      ...describeTelosOperationFailure(error),
    });
    return live;
  }
}
export function dismissTelosSourcePermissionRecovery(
  permId: string,
  sessionId: string,
  actorId: string,
): boolean {
  if (!sourceRecovery) return false;
  try {
    return sourceRecovery.dismiss(permId, sessionId, actorId);
  } catch (error) {
    // Another operator or conversation is an expected refusal; anything else
    // leaves the recovery card in place with a diagnosable cause.
    const refused = error instanceof TelosWorkError;
    log[refused ? 'warn' : 'error']('Retained Telos save dismissal refused', {
      stage: 'dismiss_recovery',
      code: refused ? 'telos_save_dismissal_refused' : 'telos_save_dismissal_unavailable',
      permId,
      sessionId,
      ...(refused ? { reason: error.code } : describeTelosOperationFailure(error)),
    });
    return false;
  }
}
