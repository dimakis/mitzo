import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AgentCommunicationError } from './agent-message-runtime.js';
import {
  buildPermissionHandler,
  effectivePermissionMode,
  type SessionRegistry,
} from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import { decideWithModeAdmission } from './mode-admission.js';
import {
  ordinaryOperatorOwnsConversation,
  ordinaryOperatorsShareIdentity,
} from './ordinary-operator-identity.js';

/** Why an exact peer message was not approved. Stable codes for the tool
 * result and the structured log; who may send is unchanged. */
export type AgentMessageApprovalRefusal =
  | 'ask_mode'
  | 'skill_policy'
  | 'worktree_policy'
  | 'session_takeover'
  | 'operator_denied'
  | 'input_rewritten'
  | 'approval_cancelled'
  | 'policy_refused';

const REFUSAL_TEXT_MAX = 300;
/** Host-authored refusal text, made single-line and bounded. */
function safeRefusalText(message: unknown): string | undefined {
  if (typeof message !== 'string') return undefined;
  // Control characters become spaces, then whitespace collapses to one line.
  const text = [...message]
    .map((char) => (char.charCodeAt(0) < 0x20 || char === '\u007f' ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > REFUSAL_TEXT_MAX ? `${text.slice(0, REFUSAL_TEXT_MAX - 1)}…` : text;
}

/** The refusal for a decision that does not approve exactly `input`, or
 * undefined when it does. The harness's own reason text is carried, bounded. */
export function agentMessageApprovalRefusal(
  permission: {
    behavior: string;
    updatedInput?: unknown;
    message?: string;
    decisionClassification?: unknown;
    denialCause?: unknown;
    failure?: { code?: unknown };
  },
  input: unknown,
): AgentCommunicationError | undefined {
  if (permission.behavior === 'allow' && isDeepStrictEqual(permission.updatedInput, input))
    return undefined;
  const reason: AgentMessageApprovalRefusal =
    permission.behavior === 'allow'
      ? 'input_rewritten'
      : permission.denialCause === 'ask_mode' ||
          permission.denialCause === 'skill_policy' ||
          permission.denialCause === 'worktree_policy' ||
          permission.denialCause === 'session_takeover'
        ? permission.denialCause
        : // Cancellation is not a decision, even when a path also marks it rejected.
          permission.failure?.code === 'cancelled'
          ? 'approval_cancelled'
          : permission.decisionClassification === 'user_reject'
            ? 'operator_denied'
            : 'policy_refused';
  const detail =
    reason === 'input_rewritten'
      ? 'The approval changed the message input; only the exact message can be sent.'
      : safeRefusalText(permission.message);
  return new AgentCommunicationError(
    'approval_denied',
    'approval',
    `The exact peer message was not approved (${reason})${detail ? `: ${detail}` : '.'}`,
    { reason },
  );
}

const grantKey = (operator: string, conversation: string) =>
  `agent-communication:${operator}:${conversation}`;
const adapterGrantKey = (operator: string, conversation: string) =>
  `agent-communication:adapters-v1:${operator}:${conversation}`;

/** One explicit session grant covers this chat's exchanges with the same signed
 * operator's live peers, including their correlated replies. It conveys no
 * filesystem, runtime, work-control or merge authority to a recipient. */
export function createAgentMessageApprover(options: {
  events: EventStore;
  registry: SessionRegistry;
  conversationId: string;
  toolName?: 'AgentCommunication' | 'mcp__mitzo-connections__AgentCommunication';
  assertCurrent(): void;
  permissionOptions?: Parameters<typeof buildPermissionHandler>[2];
}) {
  return async (input: Record<string, unknown>, signal: AbortSignal) => {
    options.assertCurrent();
    signal.throwIfAborted();
    const owner = options.registry.findBySessionId(options.conversationId);
    const operator = owner?.session.ordinaryRuntimeOwner?.authSessionId;
    if (!owner || !operator || owner.session.abortController.signal.aborted)
      throw Error('Current signed native sender required');
    const ownerIdentity = owner.session.ordinaryRuntimeOwner;
    // The original card approved Local Codex peers only. Preserve that narrow
    // grant without retroactively expanding its recipients to other runtimes.
    const nativePair = [options.conversationId, input.recipientConversationId].every((id) => {
      const binding = typeof id === 'string' && options.events.getSessionRuntimeBinding(id);
      return (
        binding &&
        binding.version === 2 &&
        binding.harness.implementation === 'codex' &&
        binding.execution.location === 'local'
      );
    });
    const expandedKey = adapterGrantKey(operator, options.conversationId);
    const ownGrantKey =
      nativePair && !owner.session.sessionAllowList.has(expandedKey)
        ? grantKey(operator, options.conversationId)
        : expandedKey;
    let replyGrantCurrent: (() => boolean) | undefined;
    if (typeof input.replyTo === 'string') {
      const original = options.events.agentCommunication.forHost(input.replyTo);
      const peer = options.registry.findBySessionId(original.message.senderConversationId);
      const peerIdentity = peer?.session.ordinaryRuntimeOwner;
      const replyKey = [
        adapterGrantKey(peerIdentity?.authSessionId ?? '', original.message.senderConversationId),
        ...(nativePair
          ? [grantKey(peerIdentity?.authSessionId ?? '', original.message.senderConversationId)]
          : []),
      ].find((key) => peer?.session.sessionAllowList.has(key));
      replyGrantCurrent = () =>
        Boolean(
          ordinaryOperatorOwnsConversation(original.operatorAuthSessionId, operator) &&
          original.message.recipientConversationId === options.conversationId &&
          original.message.senderConversationId === input.recipientConversationId &&
          peer &&
          options.registry.findBySessionId(original.message.senderConversationId)?.session ===
            peer.session &&
          peer.session.ordinaryRuntimeOwner === peerIdentity &&
          ordinaryOperatorsShareIdentity(peerIdentity?.authSessionId, operator) &&
          !peer.session.abortController.signal.aborted &&
          !options.registry.isClosingOut(peer.clientId) &&
          !options.registry.isUserClose(peer.clientId) &&
          !!replyKey &&
          peer.session.sessionAllowList.has(replyKey),
        );
    }
    // Auto admits a send without a card: same-operator peers only (the tool
    // owner enforces that), visible in both chats, conveying no authority. The
    // shared handler records a `policy` audit row for every admitted send.
    const { decision, admittedByMode } = await decideWithModeAdmission(
      () =>
        effectivePermissionMode(owner.session) === 'auto' &&
        owner.session.ordinaryRuntimeOwner === ownerIdentity,
      'agent-communication-mode:auto:send',
      (hostPolicy) =>
        buildPermissionHandler(owner.clientId, options.registry, options.permissionOptions)(
          options.toolName ?? 'AgentCommunication',
          input,
          {
            signal,
            toolUseID: randomUUID(),
            forcePrompt: true,
            allowSessionGrant: true,
            sessionGrantKey: ownGrantKey,
            isRetainedSessionGrantCurrent: replyGrantCurrent,
            ...(hostPolicy ? { hostPolicy } : {}),
            sessionGrantDescription:
              ownGrantKey === expandedKey
                ? 'Exchange messages between this chat and your other live chats with verified message adapters for this session, including their replies. This does not authorize their work, credentials, networking or merges.'
                : 'Exchange messages between this chat and your other live Local Mac Codex chats for this session, including their replies. This does not authorize their work or merges.',
            title: 'Allow agent messages?',
            description:
              'Allow this message once, or allow these same-operator exchanges for this session. Every message and delivery receipt appears in both chats.',
          },
        ),
    );
    options.assertCurrent();
    signal.throwIfAborted();
    // Freeze the authority actually used. A correlated grant must not silently
    // become a different grant if it is revoked during asynchronous admission.
    const grantCurrent =
      decision.decisionClassification === 'user_permanent'
        ? owner.session.sessionAllowList.has(ownGrantKey)
          ? () => owner.session.sessionAllowList.has(ownGrantKey)
          : replyGrantCurrent
        : undefined;
    const assertCurrent = () => {
      options.assertCurrent();
      if (
        options.registry.findBySessionId(options.conversationId)?.session !== owner.session ||
        owner.session.ordinaryRuntimeOwner !== ownerIdentity ||
        ownerIdentity?.authSessionId !== operator ||
        owner.session.abortController.signal.aborted ||
        options.registry.isClosingOut(owner.clientId) ||
        options.registry.isUserClose(owner.clientId) ||
        effectivePermissionMode(owner.session) === 'ask' ||
        // A send Auto admitted without a card lapses if the chat leaves Auto.
        (admittedByMode && effectivePermissionMode(owner.session) !== 'auto') ||
        (decision.decisionClassification === 'user_permanent' && !grantCurrent?.())
      )
        throw Error('Agent messaging permission changed');
    };
    if (decision.behavior === 'allow') assertCurrent();
    return { ...decision, assertCurrent };
  };
}
