import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  buildPermissionHandler,
  checkSkillPolicy,
  runGuardedTool,
  ToolGuardTimeoutError,
  throwIfApprovalExpired,
  type ManagedSession,
  type SessionRegistry,
} from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import { agentToolAllowed, filterAgentTools } from './agent-tool-selection.js';
import {
  captureAgentLibraryAuthorization,
  captureAgentLibraryOperation,
} from './agent-library-transport.js';
import { sessionToolOperatorConnection } from './native-host-tool-operator.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { getTelosMainPublicationRuntime } from './telos-main-publication-runtime.js';
import { executeTelosBacklogOperation, isTelosBacklogTool } from './telos-backlog-tools.js';
import { executeTelosArtifactTool, isTelosArtifactTool } from './telos-artifact-tools.js';
import type { TelosArtifactMetadata } from './telos-artifact-store.js';
import { isTelosItemTool } from './telos-item-tools.js';
import { executeNativeTelosItemOperation } from './native-telos-item-operations.js';
import { executeNativeTelosArtifactOperation } from './native-telos-artifact-operations.js';
import {
  executeTelosCreateOutcome,
  executeTelosAdoptSource,
  formatTelosPermissionDenial,
  type TelosToolResult,
} from './telos-tool.js';
import { executeTelosWorkTool } from './telos-work-tools.js';
import { executeTelosWorkControlTool } from './telos-work-control-tools.js';
import { resolveTelosWorkRoleContext } from './telos-work-role-context.js';
import { localHttpBaseUrl, localServerUsesTls } from './local-server-url.js';
import { INTERNAL_TOKEN } from './internal-token.js';
import { telosSdkDefinitions, telosSdkSchemas, telosSdkPrefix } from './telos-sdk-definitions.js';
import {
  copyCallbackOutcome,
  describeToolCall,
  retainCallbackOutcome,
  type TurnCallbackRunner,
} from './turn-callbacks.js';
import { qualifyToolResult, reportToolFailure } from './tool-failure-reporting.js';
import { decideTelosApproval } from './telos-approval-policy.js';
import { captureTelosProgressConsent } from './telos-progress-consent.js';
import type { TelosSaveConsent } from './telos-save-consent.js';
import { invalidToolArgumentsMessage } from './tool-input-error.js';

const telosDenied = () => ({
  behavior: 'deny' as const,
  message: 'Telos tool unavailable under current session permissions',
});
/** The registered handler owns operation approval, just as other SDK helpers do. */
export function telosSdkPermission(
  name: string,
  input: Record<string, unknown>,
  clientId: string,
  registry: SessionRegistry,
  session: ManagedSession,
) {
  if (!name.startsWith(telosSdkPrefix)) return undefined;
  const short = name.slice(telosSdkPrefix.length) as keyof typeof telosSdkSchemas;
  const schema = telosSdkSchemas[short];
  if (!schema) return telosDenied();
  // A rejected payload is an argument error, not a decision about authority.
  // Reporting both the same way sent callers after a permissions regression.
  const invalidArguments = invalidToolArgumentsMessage(String(short), schema, input);
  if (invalidArguments) return { behavior: 'deny' as const, message: invalidArguments };
  if (
    !agentToolAllowed(session, name) ||
    registry.get(clientId) !== session ||
    session.abortController.signal.aborted ||
    checkSkillPolicy(registry, clientId, name) === 'deny'
  )
    return telosDenied();
  return { behavior: 'allow' as const, updatedInput: input };
}

/** Thin SDK adapter. Canonical owners retain review, revisions, receipts and effects. */
export function createTelosSdkServer(owners: {
  session: ManagedSession;
  registry: SessionRegistry;
  events: EventStore;
  assertCurrent(signal: AbortSignal): Promise<void>;
  assertCurrentSync(signal: AbortSignal): void;
  runCallback?: TurnCallbackRunner;
  checkTool?(name: string): 'allow' | 'deny';
}) {
  const { session, registry, events } = owners;
  const checkTool = owners.checkTool;
  const runtimeId = randomUUID();
  const server = createSdkMcpServer({ name: 'telos', version: '1.0.0', tools: [] });
  const definitions = filterAgentTools(session, telosSdkDefinitions);
  // SDK tool() accepts only object shapes. MCP's public request handlers retain
  // the canonical discriminated unions and refinements without a second schema.
  server.instance.server.registerCapabilities({ tools: {} });
  server.instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: definitions.map(({ name, description, input_schema }) => ({
      name,
      description,
      inputSchema: { type: 'object' as const, ...input_schema },
    })),
  }));
  server.instance.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const definition = definitions.find((tool) => tool.name === request.params.name);
    if (!definition)
      return {
        content: [{ type: 'text' as const, text: 'Telos tool is not selected for this profile.' }],
        isError: true,
      };
    const input = request.params.arguments ?? {};
    const wireName = telosSdkPrefix + definition.name;
    const assertCommandTool = () => {
      if (checkTool && checkTool(wireName) !== 'allow')
        throw Error('Tool not allowed by the frozen command skill ceiling');
    };
    const signal = AbortSignal.any([session.abortController.signal, extra.signal]);
    // Names this call if its effect turns out uncertain. Same call identity the
    // approval audit uses; only a top-level request ID leaves with it.
    const descriptor = describeToolCall(definition.name, input, {
      toolUseId: `${runtimeId}:${extra.requestId}`,
      requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    return (owners.runCallback ?? ((work) => work()))(async () => {
      let assertDelivery: (() => void) | undefined;
      try {
        const result = await runGuardedTool(
          {
            signal,
            onSettled: (observation) => {
              if (observation.outcome === 'timeout')
                session.abortController.abort(new ToolGuardTimeoutError(observation.phase));
            },
          },
          async (signal) => {
            assertCommandTool();
            await owners.assertCurrent(signal);
            assertCommandTool();
            const id = session.sessionId;
            const owner = id && registry.findBySessionId(id);
            if (!id || !owner || owner.session !== session)
              throw Error('Original Telos SDK owner unavailable');
            const name = definition.name;
            const connection = sessionToolOperatorConnection(session, owner.clientId);
            const authorization = captureAgentLibraryAuthorization(connection);
            const operation = captureAgentLibraryOperation(connection);
            const joined = AbortSignal.any([signal, operation.signal]);
            const workspace = session.cwd;
            const current = () => {
              assertCommandTool();
              joined.throwIfAborted();
              owners.assertCurrentSync(joined);
              operation.assertCurrent();
              authorization.assertCurrent();
              if (
                registry.findBySessionId(id)?.session !== session ||
                session.cwd !== workspace ||
                sessionToolOperatorConnection(session, owner.clientId) !== connection ||
                (session.ownedLocalAuthSessionId !== undefined &&
                  !ordinaryOperatorOwnsConversation(
                    session.ownedLocalAuthSessionId,
                    authorization.auth.id,
                  )) ||
                !agentToolAllowed(session, wireName) ||
                checkSkillPolicy(registry, owner.clientId, wireName) === 'deny'
              )
                throw Error('Original Telos SDK operator, profile or skill authority unavailable');
            };
            const assertCurrent = async () => {
              await owners.assertCurrent(joined);
              current();
            };
            // Same retained progress consent as the Codex route; never general edits.
            const progress = captureTelosProgressConsent(session, name, input);
            const toolUseID = `${runtimeId}:${extra.requestId ?? randomUUID()}`;
            const approve = (
              exact: Record<string, unknown>,
              observed: { save?: TelosSaveConsent; linkedParent?: boolean } = {},
            ) =>
              decideTelosApproval(
                session,
                wireName,
                exact,
                (scope) =>
                  buildPermissionHandler(owner.clientId, registry)(wireName, exact, {
                    signal: joined,
                    toolUseID,
                    forcePrompt: true,
                    allowSessionGrant: false,
                    approvalScope: 'request',
                    ...scope,
                  }),
                { progress, ...observed },
              );
            try {
              current();
              if (name === 'TelosSaveArtifact') {
                const runtime = getTelosMainPublicationRuntime();
                if (!runtime?.supportsHost(registry, events) || !workspace)
                  throw Error('Canonical Telos artifact owner or workspace unavailable');
                return await runtime.withArtifacts(
                  {
                    operatorId: authorization.auth.id,
                    conversationId: id,
                    toolName: name,
                    requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
                    workspace: { directory: workspace },
                    selectedRole: resolveTelosWorkRoleContext(
                      events,
                      id,
                      events.getSession(id)?.accountBinding ?? undefined,
                    ),
                    signal: joined,
                    assertCurrentSync: current,
                    assertCurrent,
                  },
                  (data) =>
                    executeNativeTelosArtifactOperation(
                      {
                        ...data,
                        approve: (_name, exact, _signal, consent) =>
                          approve(exact, { save: consent?.save }),
                      },
                      name,
                      input,
                    ),
                );
              }
              if (isTelosBacklogTool(name) || isTelosItemTool(name)) {
                const runtime = getTelosMainPublicationRuntime();
                if (!runtime?.supportsHost(registry, events))
                  throw Error('Canonical Telos backlog owner unavailable');
                const readOnly =
                  name !== 'TelosCreateChild' &&
                  name !== 'TelosCreateFeature' &&
                  name !== 'TelosUpdateItem' &&
                  (name !== 'TelosManageItem' || input.operation === 'read') &&
                  (name !== 'TelosManageTeam' || input.operation === 'read');
                if (readOnly) assertDelivery = current;
                const context = {
                  operatorId: authorization.auth.id,
                  conversationId: id,
                  toolName: name,
                  requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
                  signal: joined,
                  assertCurrentSync: current,
                  assertCurrent,
                };
                return await runtime.withBacklog(
                  context,
                  (data) =>
                    isTelosItemTool(name)
                      ? executeNativeTelosItemOperation(
                          {
                            context: {
                              ...data.context,
                              selectedRole: resolveTelosWorkRoleContext(
                                events,
                                id,
                                events.getSession(id)?.accountBinding ?? undefined,
                              ),
                            },
                            get items() {
                              return data.items;
                            },
                            get work() {
                              return data.work;
                            },
                            ...(progress ? { assertProgressConsent: progress } : {}),
                            approve: (_name, exact) => approve(exact),
                          },
                          name,
                          input,
                        )
                      : executeTelosBacklogOperation(
                          {
                            context: data.context,
                            get items() {
                              return data.items;
                            },
                            get work() {
                              return data.work;
                            },
                            events,
                            isConversationLive: (id) =>
                              !!registry.findBySessionId(id)?.session.ordinaryRuntimeOwner,
                            approve: (_name, exact, _signal, facts) =>
                              approve(exact, { linkedParent: facts?.linkedParent }),
                          },
                          name,
                          input,
                        ),
                  readOnly,
                );
              }
              const schema = telosSdkSchemas[name as keyof typeof telosSdkSchemas];
              const parsed = schema.parse(input) as Record<string, unknown>;
              const role = resolveTelosWorkRoleContext(
                events,
                id,
                events.getSession(id)?.accountBinding ?? undefined,
              );
              if (name === 'TelosStartSlice' && role?.role !== 'lead')
                return retainCallbackOutcome(
                  {
                    content:
                      'Current retained Telos lead role required; no allocation or update started.',
                    isError: true,
                  },
                  'settled',
                );
              if (name === 'TelosWorkControl' && !role)
                return retainCallbackOutcome(
                  {
                    content:
                      'Current retained Telos lead or worker role required; no control applied.',
                    isError: true,
                  },
                  'settled',
                );
              const permission = await approve(parsed);
              await assertCurrent();
              throwIfApprovalExpired(permission);
              if (permission.behavior !== 'allow')
                return retainCallbackOutcome(
                  formatTelosPermissionDenial(
                    permission.message,
                    permission.decisionClassification === 'user_reject',
                  ),
                  'settled',
                );
              const source = name === 'TelosCreateOutcome' || name === 'TelosAdoptSource';
              if (!permission.updatedInput) throw Error('Exact Telos request approval required');
              const { __mitzoTelosApproval, ...proposal } = permission.updatedInput;
              if (
                !isDeepStrictEqual(source ? proposal : permission.updatedInput, parsed) ||
                (source && typeof __mitzoTelosApproval !== 'string')
              )
                throw Error('Exact Telos request approval required');
              const base = localHttpBaseUrl(
                Number.parseInt(process.env.PORT || '3100', 10),
                localServerUsesTls(),
              );
              if (source)
                return await (
                  name === 'TelosCreateOutcome'
                    ? executeTelosCreateOutcome
                    : executeTelosAdoptSource
                )(base, owner.clientId, INTERNAL_TOKEN, permission.updatedInput, joined);
              if (isTelosArtifactTool(name)) {
                if (name === 'TelosFindArtifacts' || name === 'TelosReadArtifact')
                  assertDelivery = current;
                const result = await executeTelosArtifactTool(
                  base,
                  owner.clientId,
                  INTERNAL_TOKEN,
                  name,
                  parsed,
                  joined,
                );
                if (name === 'TelosReadArtifact' && !result.isError) {
                  const runtime = getTelosMainPublicationRuntime();
                  if (!runtime?.supportsHost(registry, events))
                    throw Error('Canonical Telos artifact owner unavailable');
                  const { content, encoding, ...metadata } = JSON.parse(result.content)
                    .artifact as TelosArtifactMetadata & {
                    content: string;
                    encoding: string;
                  };
                  if (
                    typeof content !== 'string' ||
                    !['utf8', 'base64'].includes(encoding) ||
                    metadata.id !== parsed.id ||
                    (parsed.revision !== undefined && metadata.revision !== parsed.revision)
                  )
                    throw Error('Original artifact revision unavailable');
                  assertDelivery = () => runtime.assertArtifactRead(events, metadata, current);
                }
                // Reads must not disclose retained material after authority is
                // revoked during I/O. Writes retain their known canonical ACK.
                await assertCurrent();
                assertDelivery?.();
                return result;
              }
              if (name === 'TelosStartSlice')
                return await executeTelosWorkTool(
                  base,
                  owner.clientId,
                  id,
                  INTERNAL_TOKEN,
                  name,
                  parsed,
                  joined,
                );
              const result = await executeTelosWorkControlTool(
                base,
                owner.clientId,
                id,
                INTERNAL_TOKEN,
                parsed,
                joined,
              );
              const command = parsed.command as { operation: string };
              if (command.operation === 'inbox' || command.operation === 'read') {
                assertDelivery = current;
                await assertCurrent();
              }
              return result;
            } finally {
              operation.dispose();
            }
          },
        );
        // Guard cleanup can yield after the final SDK authority await.
        assertDelivery?.();
        return deliver(qualifyToolResult(definition.name, input, signal, result));
      } catch (error) {
        if (assertDelivery && !signal.aborted && error instanceof Error)
          retainCallbackOutcome(error, 'settled');
        return deliver(
          reportToolFailure(error, {
            sessionId: session.sessionId ?? 'unresolved',
            tool: definition.name,
            signal,
          }),
        );
      }
    }, descriptor);
  });
  return server;
}
function deliver(result: TelosToolResult) {
  return copyCallbackOutcome(result, {
    content: [{ type: 'text' as const, text: result.content }],
    isError: result.isError,
  });
}
