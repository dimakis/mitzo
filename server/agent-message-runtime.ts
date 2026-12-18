import type { ManagedSession } from '@mitzo/harness';
import { agentMessagePrompt, type AgentMessage, type AgentMessageCause } from '@mitzo/protocol';
import type { AuthSession } from './auth.js';
import type { CodexConversation } from './codex-conversation.js';
import type { CodexSteerInput, UserSteerResult } from './codex-steering.js';
import { ordinaryOperatorsShareIdentity } from './ordinary-operator-identity.js';

/** `inactive`: idle from the start, use ordinary admission. `fallback`: the
 * steer missed its turn and the recipient is now idle, so admit it as the next
 * turn if admission is possible. `{ failed }`: refused before anything reached
 * the runtime, with its cause. */
export type NativeSteerOutcome =
  'accepted' | 'rejected' | 'uncertain' | 'inactive' | 'fallback' | { failed: AgentMessageCause };

/** A busy recipient is steered at its current turn. A peer sender consents to
 * delivering the message, not to steering a specific turn (incident
 * 2026-12-17). So a steer whose target was gone before it was submitted
 * (`stale_target`: nothing reached the runtime) is re-read: a successor turn
 * is steered once more; an idle recipient gets the message as its next turn;
 * a stopped or paused one is never queued behind that Stop. A steer the
 * runtime received, rejected or may have received is never re-queued. */
export async function steerNativeAgentMessage(
  runtime: CodexConversation | undefined,
  message: AgentMessage,
  assertCurrent: () => void,
): Promise<NativeSteerOutcome> {
  assertCurrent();
  if (!runtime) return 'rejected';
  if (runtime.peerMessageState() === 'idle') return 'inactive';
  const steer = async () => {
    const state = runtime.peerMessageState();
    if (state === 'stopped') return { failed: 'recipient_stopped' as const };
    if (state === 'idle') return 'fallback' as const;
    const target = state === 'busy' ? runtime.captureInterruptTarget() : undefined;
    if (!target) return { failed: 'stale_target' as const };
    const result = await runtime.steer(
      {
        requestId: message.commandId,
        targetCommandId: target.commandId,
        text: agentMessagePrompt(message),
      },
      assertCurrent,
    );
    return result.status;
  };
  const first = await steer();
  if (first !== 'stale_target') return first;
  // Nothing was claimed for a stale target, so the same request may try the
  // recipient's current state once more: never a third attempt.
  assertCurrent();
  const second = await steer();
  return second === 'stale_target' ? { failed: 'stale_target' } : second;
}

export type AgentMessageDelivery = 'accepted' | 'queued' | 'rejected' | 'uncertain' | 'inactive';
export interface AgentMessageRuntime {
  /** Existing admitted ordinary owner, never a viewer or a peer-supplied identity. */
  identity: object;
  runtime: string;
  assertCurrent(operatorAuthSessionId: string): void;
  state(): 'busy' | 'idle' | 'stopped' | 'preparing';
  /** Original authenticated user input; never an AgentMessage or peer grant. */
  steerUser?(input: CodexSteerInput, authorize: () => void): Promise<UserSteerResult>;
  steer(
    message: AgentMessage,
    assertCurrent: () => void,
    signal: AbortSignal,
    /** The sending operator's login, for the one guarded next-input fallback
     * when the targeted turn ends before the steer is submitted. */
    auth?: AuthSession,
  ): Promise<AgentMessageDelivery>;
  enqueue?(
    message: AgentMessage,
    assertCurrent: () => void,
    signal: AbortSignal,
    auth: AuthSession,
  ): Promise<AgentMessageDelivery>;
}

const runtimes = new WeakMap<ManagedSession, AgentMessageRuntime>();
export function hasAgentMessageRuntime(session: ManagedSession) {
  return runtimes.has(session);
}

/** Host-only runtime registration. It conveys no auth, tool, credential or work grant. */
export function registerAgentMessageRuntime(session: ManagedSession, runtime: AgentMessageRuntime) {
  if (runtimes.has(session)) throw Error('Agent message runtime already registered');
  runtimes.set(session, runtime);
  const release = () => {
    if (runtimes.get(session) === runtime) runtimes.delete(session);
    session.abortController.signal.removeEventListener('abort', release);
  };
  session.abortController.signal.addEventListener('abort', release, { once: true });
  if (session.abortController.signal.aborted) release();
  return release;
}

export function agentMessageRuntime(session: ManagedSession, operator: string) {
  const runtime = runtimes.get(session);
  if (!runtime) return undefined;
  const owner = session.ordinaryRuntimeOwner;
  if (
    session.abortController.signal.aborted ||
    owner?.identity !== runtime.identity ||
    !ordinaryOperatorsShareIdentity(owner.authSessionId, operator)
  )
    throw new AgentCommunicationError(
      'recipient_owner_changed',
      'authorization',
      'The original recipient owner is unavailable.',
    );
  try {
    runtime.assertCurrent(owner.authSessionId);
  } catch (cause) {
    throw new AgentCommunicationError(
      'recipient_authority_unavailable',
      'authorization',
      'The recipient runtime authority is no longer current.',
      { cause },
    );
  }
  return runtime;
}

export class AgentCommunicationError extends Error {
  /** Stable sub-cause of `code` (for example why an approval was refused). */
  readonly reason?: string;
  constructor(
    readonly code: string,
    readonly stage: string,
    message: string,
    options?: ErrorOptions & { reason?: string },
  ) {
    super(message, options);
    this.name = 'AgentCommunicationError';
    if (options?.reason) this.reason = options.reason;
  }
}

/** Public diagnostic fields are bounded constants; private provider errors stay internal. */
export function agentCommunicationDiagnostic(error: unknown) {
  return error instanceof AgentCommunicationError
    ? {
        code: error.code,
        stage: error.stage,
        ...(error.reason ? { reason: error.reason } : {}),
        message: error.message,
      }
    : {
        code: 'agent_communication_unavailable',
        stage: 'authorization_or_delivery',
        message:
          'Agent communication is unavailable. Inspect the original message receipt before retrying.',
      };
}
