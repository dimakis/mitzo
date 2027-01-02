import { createLogger } from './logger.js';
import { runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';

const log = createLogger('resume-refusal');
const retained = 'The saved conversation and workspace are retained.';
/** What the operator can do, by failed check. Constant text only: no path,
 * account or provider message. */
const reasons: Record<string, string> = {
  'resume.route': 'This conversation’s execution route is not enabled.',
  'resume.account':
    'This chat’s account is not available as originally configured. Check it in Connections, then retry.',
  'resume.operator_login': 'Sign in with the original login to resume this conversation.',
  'resume.previous_turn':
    'A previous command has an unconfirmed outcome. Open the chat and review it before you send again.',
  'claude.account_identity':
    'The Claude account configured for this chat changed. Restore that account in Connections, then retry.',
  'claude.config_identity':
    'This chat’s Claude sign-in folder was moved or replaced. Restore the original folder, or continue in a new chat.',
  'claude.executable_identity':
    'The Claude program this chat uses was changed in place. Deploy a Mitzo release, then retry.',
  'vertex.configuration':
    'This chat’s Google Cloud project, region, credential path or environment settings changed. Restore the original settings, then retry.',
  'vertex.credential_identity':
    'This chat’s Google credential file, or its permissions, changed. Restore the original file, or continue in a new chat.',
};
/** Last refusal per chat: status reads repeat it, so it is logged once until it changes. */
const refusals = new Map<string, string>();

/** Report why a saved chat cannot resume. Always false, for the resume checks. */
export function refuseResume(sessionId: string, cause: unknown): false {
  const diagnostics = runtimeFailureDiagnostics(cause);
  const failedCheck = diagnostics.failedCheck ?? 'resume.custody';
  const repeated = refusals.get(sessionId) === failedCheck;
  refusals.delete(sessionId);
  refusals.set(sessionId, failedCheck);
  if (refusals.size > 512) refusals.delete(refusals.keys().next().value!);
  if (!repeated)
    log.warn('Saved chat cannot resume', {
      code: 'session_resume_refused',
      stage: 'session_resume',
      sessionId,
      ...diagnostics,
      failedCheck,
    });
  return false;
}
export function acceptResume(sessionId: string): true {
  refusals.delete(sessionId);
  return true;
}
/** Run one resume check. Every outcome replaces the chat's last refusal, so a
 * check that answers leaves no earlier reason, and a later refusal is logged. */
export function checkResume(sessionId: string, check: () => boolean): boolean {
  try {
    const resumable = check();
    refusals.delete(sessionId);
    return resumable;
  } catch (error) {
    return refuseResume(sessionId, error);
  }
}
/** Reason and next step for the chat's last refusal. */
export function resumeRefusalReason(sessionId: string): string {
  const reason = reasons[refusals.get(sessionId) ?? ''];
  return `${reason ?? 'The original runtime custody is unavailable.'} ${retained}`;
}
