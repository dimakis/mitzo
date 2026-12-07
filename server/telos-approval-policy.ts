import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import {
  effectivePermissionMode,
  type buildPermissionHandler,
  type ManagedSession,
} from '@mitzo/harness';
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
  hostPolicy?: {
    readonly scope: string;
    readonly audit?: boolean;
    readonly readOnly?: boolean;
    isCurrent(): boolean;
  };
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

type PermissionDecision = ReturnType<typeof buildPermissionHandler>;

/** The stdio Telos MCP server has no in-process owner, so its SDK permission
 * decisions take the shared mode policy here. Other tools, and explicitly
 * forced prompts, keep the unchanged decision. No linked-parent fact exists on
 * this route, so child creation keeps its card. */
export function decideTelosStdioPermission(
  session: ManagedSession,
  ...[name, input, opts, decide]: [...Parameters<PermissionDecision>, PermissionDecision]
): ReturnType<PermissionDecision> {
  if (opts.forcePrompt || !name.startsWith('mcp__telos__')) return decide(name, input, opts);
  return decideTelosApproval(session, name, input, (scope) =>
    decide(name, input, { ...opts, ...scope }),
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
    let admitted = false;
    let lapsed = false;
    const result = await decide({
      forcePrompt: true,
      allowSessionGrant: false,
      hostPolicy: {
        scope: telosModePolicyScope(mode, operation),
        // Reads keep their single `evaluated` audit; only admitted writes add a policy event.
        audit: operation !== 'read',
        // Only a classified read may cross Ask's read-only ceiling, without a card.
        readOnly: operation === 'read',
        // Re-observed inside the shared handler after its awaited checks. A
        // lapsed policy makes the handler refuse without a card.
        isCurrent: () => {
          const current =
            effectivePermissionMode(session) === mode && modeAdmits(session, name, input, facts);
          if (current) admitted = true;
          else lapsed = true;
          return current;
        },
      },
    });
    // Return anything the policy did not admit (Ask, skill, authority refusals).
    // A lapsed policy, or a mode change after admission, takes the ordinary
    // path below exactly once, so retained consents still apply and at most one
    // card is shown.
    const reconsider =
      lapsed ||
      (admitted && result.behavior === 'allow' && !modeAdmits(session, name, input, facts));
    if (!reconsider) return result;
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
