import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { effectivePermissionMode, type ManagedSession } from '@mitzo/harness';
import type { CapabilityReceipt } from './session-capability-grants.js';
import type { TelosSaveConsent } from './telos-save-consent.js';
import {
  classifyTelosOperation,
  telosModeDecision,
  telosModePolicyScope,
} from './telos-operation-policy.js';

/** Options an adapter merges over its exact request-only base approval. */
export interface TelosApprovalScope {
  forcePrompt?: boolean;
  allowSessionGrant?: boolean;
  sessionGrantKey?: string;
  isRetainedSessionGrantCurrent?: () => boolean;
  sessionGrantDescription?: string;
  approvalScope?: 'session' | 'request';
  hostPolicy?: { readonly scope: string; isCurrent(): boolean };
}

/** Facts and consents the canonical owner observed for this exact call. */
export interface TelosApprovalConsent {
  progress?: CapabilityReceipt;
  save?: TelosSaveConsent;
  /** TelosCreateChild only: the conversation is linked to the parent. */
  linkedParent?: boolean;
}

/** Outside Ask, reviewed Telos reads rely on their owners' pin, role, hash and
 * current() checks rather than a once card. Ask keeps its existing card. */
export function isUncardedTelosRead(
  session: ManagedSession,
  name: string,
  input: Record<string, unknown>,
): boolean {
  return modeAdmits(session, name, input, {}) && classifyTelosOperation(name, input) === 'read';
}

function modeAdmits(
  session: ManagedSession,
  name: string,
  input: Record<string, unknown>,
  facts: { linkedParent?: boolean },
) {
  return (
    telosModeDecision(
      effectivePermissionMode(session),
      classifyTelosOperation(name, input, facts),
    ) === 'auto'
  );
}

/** Single approval policy for the SDK and Codex Telos adapters. `decide` must
 * call the shared permission handler with a forced, request-only base, so mode,
 * skill, workspace and authority checks run on every path. Routine operations
 * the current session mode admits (see telos-operation-policy.ts) proceed
 * without a card and record a `policy` audit event naming mode and class; every
 * other operation keeps its card. The canonical owner still enforces revisions,
 * unfinished descendants, roles and its own mutation guard afterwards. */
export async function decideTelosApproval<R extends Pick<PermissionResult, 'behavior'>>(
  session: ManagedSession,
  name: string,
  input: Record<string, unknown>,
  decide: (scope: TelosApprovalScope) => Promise<R>,
  consent: TelosApprovalConsent = {},
): Promise<R> {
  const facts = { linkedParent: consent.linkedParent };
  if (modeAdmits(session, name, input, facts)) {
    const mode = effectivePermissionMode(session);
    const operation = classifyTelosOperation(name, input, facts);
    const result = await decide({
      forcePrompt: true,
      allowSessionGrant: false,
      hostPolicy: {
        scope: telosModePolicyScope(mode, operation),
        // Re-observed inside the shared handler after its awaited checks.
        isCurrent: () =>
          effectivePermissionMode(session) === mode && modeAdmits(session, name, input, facts),
      },
    });
    // A mode change while shared checks awaited I/O falls back to the card.
    if (result.behavior !== 'allow' || modeAdmits(session, name, input, facts)) return result;
  }
  const { progress, save } = consent;
  if (progress)
    return decide({
      allowSessionGrant: true,
      sessionGrantKey: `telos-progress:${progress.grantId}`,
      isRetainedSessionGrantCurrent: () => {
        progress();
        return true;
      },
    });
  if (save)
    return decide({
      allowSessionGrant: true,
      sessionGrantKey: save.key,
      approvalScope: 'session',
      sessionGrantDescription:
        'Allow further document saves to this item in this conversation while its current role assignment lasts.',
    });
  return decide({});
}
