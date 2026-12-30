import { createLogger } from './logger.js';
import type { RetainedSessionLaunch } from './session-launch-store.js';
import { findReportableRuntimeFailure } from './session-runtime-error.js';

const log = createLogger('session-launch');
// Bounded internal causes for controller diagnostics. Never serialize these in
// receipts or logs: provider/storage exceptions may contain private payloads.
const causes = new Map<string, Error>();
export function sessionLaunchFailureCause(proposalId: string): Error | undefined {
  return causes.get(proposalId);
}
export function recordSessionLaunchFailure(
  record: RetainedSessionLaunch,
  stage:
    | 'preflight'
    | 'start'
    | 'resume'
    | 'prove_not_started'
    | 'create_assignment'
    | 'release_reservation',
  cause: unknown,
) {
  const code = `session_launch_${stage}_failed`;
  causes.delete(record.proposalId);
  causes.set(record.proposalId, new Error(code, { cause }));
  while (causes.size > 32) causes.delete(causes.keys().next().value!);
  // The reviewed code only: a raw cause may hold private payloads. Without it a
  // refused launch is indistinguishable from a lost acknowledgement.
  const failure = findReportableRuntimeFailure(cause);
  log.error('Session launch failed', {
    code,
    ...failure?.telemetry(),
    stage,
    proposalId: record.proposalId,
    requestId: record.requestId,
    sourceSessionId: record.sourceSessionId,
    operation: record.telos?.adoption ? 'adopt' : record.telos ? 'create' : 'launch',
    targetSessionId: record.telos?.adoption?.conversationId ?? record.childSessionId,
    childSessionId: record.childSessionId,
    commandId: record.commandId,
  });
}
