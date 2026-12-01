import { checkSkillPolicy, type ManagedSession, type SessionRegistry } from '@mitzo/harness';
import { sessionLearningTools, learningToolDefinitions } from './session-learning-tools.js';
import { sessionLedgerTools, ledgerToolDefinitions } from './session-ledger-tools.js';
import { agentToolAllowed, filterAgentTools } from './agent-tool-selection.js';
import {
  credentialConnectionToolDefinitions,
  nativeConnectionToolNames,
  type ConnectionAccessPending,
} from './credential-connection-tools.js';
import type { CredentialConnections } from './credential-connections.js';
import { getCredentialConnectionsRuntime } from './credential-connections-runtime.js';
import {
  sessionConnectionTools,
  CONNECTION_ACCESS_INSTRUCTIONS,
} from './session-connection-tools.js';
import {
  sessionKnowledgeTools,
  knowledgeToolDefinitions,
  KNOWLEDGE_TOOL_INSTRUCTIONS,
} from './session-knowledge-tools.js';
import {
  executeRepositoryCheckout,
  PRIVATE_REPOSITORY_CLONE_FALLBACK,
  REPOSITORY_CHECKOUT_GUIDANCE,
  REPOSITORY_CHECKOUT_TOOL,
  repositoryCheckoutDefinition,
} from './repository-checkout-tool.js';

const definitions = [
  ...credentialConnectionToolDefinitions.filter((tool) => nativeConnectionToolNames.has(tool.name)),
  ...knowledgeToolDefinitions,
  ...learningToolDefinitions,
  ...ledgerToolDefinitions,
  // Local Mac Codex attaches other repositories from the shared host mirror.
  repositoryCheckoutDefinition,
];
const knowledgeNames = new Set(knowledgeToolDefinitions.map((tool) => tool.name));

/** Focused controller composition. Each request owns its private native-call
 * fence; only pending connection consent is shared within this conversation. */
export function sessionLocalServiceTools(options: {
  sessionId: string;
  session: ManagedSession;
  registry: SessionRegistry;
  assertCurrent(): Promise<void>;
  assertCurrentSync(): void;
}) {
  const selected = filterAgentTools(options.session, definitions);
  const names = new Set(selected.map((tool) => tool.name));
  const pendingByService = new WeakMap<CredentialConnections, ConnectionAccessPending>();
  return {
    definitions: selected,
    instructions:
      (selected.some((tool) => tool.name !== REPOSITORY_CHECKOUT_TOOL)
        ? CONNECTION_ACCESS_INSTRUCTIONS + KNOWLEDGE_TOOL_INSTRUCTIONS
        : '') +
      (names.has(REPOSITORY_CHECKOUT_TOOL)
        ? `\n${REPOSITORY_CHECKOUT_GUIDANCE} ${PRIVATE_REPOSITORY_CLONE_FALLBACK}\n`
        : ''),
    handles: (name: string) => names.has(name),
    async execute(
      name: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
      call: { assertCurrentSync?: () => void },
    ) {
      if (!names.has(name) || !agentToolAllowed(options.session, name))
        throw Error('Local service tool not selected');
      const assertCall = call.assertCurrentSync;
      if (typeof assertCall !== 'function') throw Error('Original native service call required');
      const assertCurrentSync = () => {
        options.assertCurrentSync();
        assertCall();
      };
      const assertCurrent = async () => {
        await options.assertCurrent();
        assertCall();
      };
      assertCurrentSync();
      let result;
      if (name === REPOSITORY_CHECKOUT_TOOL) {
        // The same authority as the shared repository tools: the original owner
        // must still hold this conversation, and the active skill ceiling applies.
        const owner = options.registry.findBySessionId(options.sessionId);
        if (
          !owner ||
          owner.session !== options.session ||
          checkSkillPolicy(options.registry, owner.clientId, name) === 'deny'
        )
          return {
            content: JSON.stringify({
              code: 'tool_unavailable',
              effectStatus: 'not_started',
              message:
                'AttachRepositoryCheckout is not permitted under this conversation’s current owner or skill policy. Nothing was created.',
            }),
            isError: true,
          };
        result = await executeRepositoryCheckout(options.session, input, signal);
      } else if (name === 'CaptureMemoryCandidate') {
        result = await sessionLearningTools(
          options.sessionId,
          options.session,
          options.registry,
          '',
          assertCurrent,
          assertCurrentSync,
        ).execute(name, input, signal);
      } else if (name === 'Ledger') {
        result = await sessionLedgerTools(
          options.sessionId,
          options.session,
          options.registry,
          '',
          assertCurrent,
          assertCurrentSync,
        ).execute(name, input, signal);
      } else if (knowledgeNames.has(name)) {
        result = await sessionKnowledgeTools(
          options.sessionId,
          options.session,
          options.registry,
          '',
          assertCurrent,
          assertCurrentSync,
        ).execute(name, input, signal);
      } else {
        const service = getCredentialConnectionsRuntime();
        let pendingAccess = service ? pendingByService.get(service) : undefined;
        if (service && !pendingAccess) {
          pendingAccess = new Map();
          pendingByService.set(service, pendingAccess);
        }
        result = await sessionConnectionTools({
          ...options,
          assertRuntimeCurrent: assertCurrent,
          assertRuntimeCurrentSync: assertCurrentSync,
          enableOwnedFrames: true,
          pendingAccess,
        }).execute(name, input, signal);
      }
      assertCurrentSync();
      if (!result) throw Error('Local service handler unavailable');
      return result;
    },
  };
}
