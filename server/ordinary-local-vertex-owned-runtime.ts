import {
  freezeOrdinarySkillCommand,
  prepareOrdinarySkillCommand,
} from './ordinary-composer-skills.js';
import { assembleCommandPrompt } from './message-reply-context.js';
import { assertAgentToolRoute } from './agent-tool-selection.js';
import { readOrdinaryCodexAgentProfile } from './ordinary-codex-agent-profile.js';
import { readOrdinaryLocalVertexHistory } from './ordinary-local-vertex-native-history.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import { z } from 'zod';
import { LocalVertexClaudeFirstCommandSchema, type AccountBinding } from '@mitzo/protocol';
import { modelAcceptsImagesForBinding, loadAccountProfiles } from './account-profiles.js';
import { ProviderFailureError, modelInputModalityFailure } from './provider-failure.js';
import { effectiveCommandPayload, type EventStore } from './event-store.js';
import type { AgentLibraryStore } from './agent-library-store.js';
import type {
  HostRepositoryReservationInput,
  RepositoryWorkspaces,
  RepositoryWorkspace,
} from './repository-workspaces.js';
import { captureAgentLibraryAuthorization } from './agent-library-transport.js';
import { retainAgentContextAuthority } from './agent-context-authority.js';
import { hasPersistentRevocationAuthority } from './auth.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import { custodianControllerMode, custodianOwnerMode } from './symposium-custodian-mode.js';
import {
  OrdinaryLocalVertexTarget,
  localVertexCapabilities,
} from './ordinary-local-vertex-capabilities.js';
import {
  OrdinaryLocalCodexAdmissionCoordinator,
  OrdinaryLocalVertexCommandRequestSchema,
  type OrdinaryLocalCodexAdmissionExpectation,
} from './ordinary-local-codex-admission.js';
import { OrdinaryLocalCodexSelectionOwner } from './ordinary-local-codex-selection-owner.js';
import {
  captureClaudeSdkCredentials,
  reopenClaudeSdkCredentials,
  verifyClaudeSdkCredentials,
} from './claude-sdk-credentials.js';
import { buildAgentProfilePrompt } from './agent-library-prompt.js';
import {
  ordinarySdkRetryCommandId,
  readOwnedVertexRetrySource,
} from './ordinary-local-vertex-queue.js';

const Payload = LocalVertexClaudeFirstCommandSchema.shape.payload;
export interface OrdinaryLocalVertexOwnedDispatch {
  owner: OrdinaryLocalVertexOwnedRuntime;
  expected: Readonly<OrdinaryLocalCodexAdmissionExpectation>;
  binding: AccountBinding;
  payload: z.infer<typeof Payload> & { systemPrompt: string };
  workspace: RepositoryWorkspace;
  sessionId: string;
  commandId: string;
  resume: boolean;
  /** Cold recovery whose complete execution history proves no SDK input ran. */
  startWithoutHistory?: boolean;
  preparationSignal?: AbortSignal;
  sdkRetrySourceCommandId?: string;
}
interface Owners {
  enabled: boolean;
  eventStore: EventStore;
  library: AgentLibraryStore;
  workspace: RepositoryWorkspaces;
  reservation: Omit<HostRepositoryReservationInput, 'signal'>;
  commandId: string;
  preparationOperationId?: string;
  operatorConnectionId: string;
  signal: AbortSignal;
  env?: Readonly<NodeJS.ProcessEnv>;
  dispatch(input: OrdinaryLocalVertexOwnedDispatch): Promise<void>;
  dispatchContinuation?(input: OrdinaryLocalVertexOwnedDispatch): Promise<void>;
}
const unavailable = () => Error('Owned Local Vertex runtime unavailable');
/** Owns admission on existing command, repository, credential and private history stores. */
export class OrdinaryLocalVertexOwnedRuntime {
  readonly #controller = new AbortController();
  readonly #signal: AbortSignal;
  readonly #operator: ReturnType<typeof retainAgentContextAuthority>;
  readonly #target: OrdinaryLocalVertexTarget;
  readonly authSessionId: string;
  readonly #commands = new Map<
    string,
    {
      expected: OrdinaryLocalCodexAdmissionExpectation;
      selection: OrdinaryLocalCodexSelectionOwner;
      payload: OrdinaryLocalVertexOwnedDispatch['payload'];
      sdkRetrySourceCommandId?: string;
    }
  >();
  #closed = false;
  #initialized = false;
  #active?: string;
  #lastCompleted?: string;
  constructor(private readonly owners: Owners) {
    if (!owners.enabled || custodianControllerMode || custodianOwnerMode) throw unavailable();
    owners.signal.throwIfAborted();
    this.owners = {
      ...owners,
      reservation: structuredClone(owners.reservation),
      env: owners.env ? { ...owners.env } : undefined,
    };
    const captured = captureAgentLibraryAuthorization(owners.operatorConnectionId);
    captured.assertCurrent();
    this.authSessionId = captured.auth.id;
    this.#signal = AbortSignal.any([owners.signal, this.#controller.signal]);
    this.#target = new OrdinaryLocalVertexTarget(owners.env);
    this.#operator = retainAgentContextAuthority({ ...captured.auth }, this.#controller);
    this.#signal.addEventListener('abort', () => this.close(), { once: true });
    try {
      this.#operator.assertCurrent();
    } catch (error) {
      this.#operator.release();
      throw error;
    }
  }
  /** Diagnostic only: why the admitting operator login stopped this runtime
   * (expired or signed out), when that is what closed it. Grants nothing. */
  authorityFailure(): 'auth_expired' | 'auth_revoked' | undefined {
    const code = this.#operator.failure()?.code;
    return code === 'auth_expired' || code === 'auth_revoked' ? code : undefined;
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller.abort();
    this.#commands.clear();
    this.#operator.release();
  }
  private assertOwner() {
    let check = 'owner.closed';
    try {
      if (this.#closed) {
        // Revocation closes the owner; keep the classified auth loss as the cause.
        const authFailure = this.#operator.failure();
        throw Object.assign(unavailable(), authFailure ? { cause: authFailure } : {});
      }
      check = 'owner.signal';
      this.#signal.throwIfAborted();
      check = 'owner.operator';
      this.#operator.assertCurrent();
      check = 'owner.target';
      this.#target.assertCurrentSync();
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  environment() {
    const profiles = loadAccountProfiles();
    profiles.resumeRouting(this.owners.reservation.binding);
    return profiles.sdkEnv(
      this.owners.reservation.binding,
      Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    );
  }
  private credentialAuthority() {
    const env = this.environment();
    const custody = this.owners.eventStore.getOrdinaryLocalVertexCustody(
      this.owners.reservation.conversationId,
    );
    const credential = custody
      ? reopenClaudeSdkCredentials(custody.credentialAuthority, env)
      : captureClaudeSdkCredentials(env);
    credential.assertCurrent(env);
    return credential;
  }
  async assertSetup(commandId: string) {
    this.assertOwner();
    const command = this.#commands.get(commandId);
    if (!command) throw unavailable();
    const receipt = this.owners.eventStore.getOrdinaryLocalVertexCommandAdmission(commandId);
    if (!receipt || !['uncertain', 'consumed'].includes(receipt.state)) throw unavailable();
    await command.selection.assertCurrent(command.expected);
    this.assertOwner();
    this.credentialAuthority();
  }
  /** Idle custody remains current without revalidating a completed inference setting. */
  assertIdleSync(commandId: string) {
    this.assertOwner();
    let check = 'owner.command_receipt';
    try {
      const command = this.#commands.get(commandId);
      const receipt = this.owners.eventStore.getOrdinaryLocalVertexCommandAdmission(commandId);
      if (!command || !receipt || !['uncertain', 'consumed'].includes(receipt.state))
        throw unavailable();
      if (
        command.sdkRetrySourceCommandId &&
        !readOwnedVertexRetrySource(
          this.owners.eventStore,
          this.owners.reservation.conversationId,
          command.sdkRetrySourceCommandId,
          !!this.owners.eventStore.getExecutionAdmission(
            this.owners.reservation.conversationId,
            commandId,
          ),
        )
      )
        throw unavailable();
      command.selection.assertCurrentSync(command.expected);
      check = 'owner.credentials';
      this.credentialAuthority();
    } catch (error) {
      throw annotateAuthorityFailure(error, check);
    }
  }
  async assertIdle(commandId: string) {
    this.assertIdleSync(commandId);
    const command = this.#commands.get(commandId)!;
    await command.selection.assertCurrent(command.expected);
    this.assertIdleSync(commandId);
  }
  assertStart(commandId: string) {
    this.assertIdleSync(commandId);
    const command = this.#commands.get(commandId)!;
    try {
      loadAccountProfiles().validateModelSelection(
        this.owners.reservation.binding,
        command.expected.selection.model,
        command.expected.selection.thinking,
      );
    } catch (error) {
      throw annotateAuthorityFailure(error, 'owner.model_selection');
    }
    this.#active = commandId;
  }
  async assertEffect(commandId: string) {
    this.assertStart(commandId);
    const command = this.#commands.get(commandId)!;
    await command.selection.assertCurrent(command.expected);
    this.assertStart(commandId);
  }
  /** Per-tool authority, matching the reviewed Codex tool lease: every
   * synchronous owner, receipt, model and credential-identity fence, plus the
   * selection's tool check (claimed checkout validation). Workspace reservation
   * and its repository credential digest stay at admission and prompt release
   * (`assertEffect`). */
  async assertToolEffect(commandId: string, signal: AbortSignal = this.#signal) {
    this.assertStart(commandId);
    const command = this.#commands.get(commandId)!;
    await command.selection.assertToolCurrent(command.expected, signal);
    this.assertStart(commandId);
  }
  /** Idle counterpart of `assertToolEffect`; see `assertIdle`. */
  async assertToolIdle(commandId: string, signal: AbortSignal = this.#signal) {
    this.assertIdleSync(commandId);
    const command = this.#commands.get(commandId)!;
    await command.selection.assertToolCurrent(command.expected, signal);
    this.assertIdleSync(commandId);
  }
  get signal() {
    return this.#signal;
  }
  activeCommandId() {
    return this.#active ?? this.#lastCompleted;
  }
  hasPendingCommand(commandId: string) {
    return this.#commands.has(commandId);
  }
  commandTerminal(commandId: string) {
    if (this.#lastCompleted && this.#lastCompleted !== commandId)
      this.#commands.delete(this.#lastCompleted);
    this.#lastCompleted = commandId;
    if (this.#active === commandId) this.#active = undefined;
  }
  /** Reconstitutes only acknowledged, never-started native FIFO entries from the
   * existing ledger after an explicit cold continuation. Reserved/unconfirmed
   * receipts require their original explicit retry and are never replayed here. */
  async restoreAcknowledgedQueue() {
    const events = this.owners.eventStore,
      sessionId = this.owners.reservation.conversationId;
    const meta = events.getSession(sessionId),
      profile = meta?.agentProfile;
    if (!profile || profile.definition.contextRecipe) throw unavailable();
    const declaration = this.#target.admissionDeclaration();
    for (const id of events.getPendingOrdinaryLocalVertexCommandIds(sessionId)) {
      if (this.#commands.has(id)) continue;
      const receipt = events.getOrdinaryLocalVertexCommandAdmission(id)!;
      loadAccountProfiles().validateModelSelection(
        this.owners.reservation.binding,
        receipt.selection.model,
        receipt.selection.thinking,
      );
      const { systemPrompt, ...rawPayload } = events.getSendCommand(id)!.payload;
      const payload = {
        ...Payload.parse(rawPayload),
        systemPrompt: buildAgentProfilePrompt(profile.definition),
      };
      if (systemPrompt !== payload.systemPrompt) throw unavailable();
      const expected: OrdinaryLocalCodexAdmissionExpectation = {
        binding: receipt.binding,
        workspace: receipt.workspace,
        selection: receipt.selection,
        agentProfile: profile,
        hostId: declaration.hostId,
        runtimeContractRevision: declaration.runtimeContractRevision,
        capabilityRevision: localVertexCapabilities(
          loadAccountProfiles(),
          this.#target,
          this.owners.library.list('user').versions,
        ).inventory().capabilityRevision,
      };
      const selection = new OrdinaryLocalCodexSelectionOwner({
        events,
        library: this.owners.library,
        workspace: this.owners.workspace,
        reservation: this.owners.reservation,
        operator: this.#operator,
        signal: this.#signal,
        commandId: id,
        continuation: true,
        vertex: true,
      });
      await selection.assertCurrent(expected);
      this.#commands.set(id, { expected, selection, payload });
    }
    this.assertOwner();
    this.credentialAuthority();
  }
  admit(input: unknown) {
    return this.admitCommand(input, false, false);
  }
  admitResume(input: unknown, sdkRetrySourceCommandId?: string) {
    return this.admitCommand(input, true, true, undefined, undefined, sdkRetrySourceCommandId);
  }
  admitContinuation(
    input: unknown,
    preparationSignal?: AbortSignal,
    assertSenderCurrent?: () => void,
    sdkRetrySourceCommandId?: string,
  ) {
    return this.admitCommand(
      input,
      true,
      false,
      preparationSignal,
      assertSenderCurrent,
      sdkRetrySourceCommandId,
    );
  }
  private async admitCommand(
    raw: unknown,
    continuation: boolean,
    resume: boolean,
    preparationSignal?: AbortSignal,
    assertSenderCurrent?: () => void,
    sdkRetrySourceCommandId?: string,
  ): Promise<{ dispatched: boolean }> {
    const assertAdmissionCurrent = () => {
      preparationSignal?.throwIfAborted();
      assertSenderCurrent?.();
      this.assertOwner();
      if (
        sdkRetrySourceCommandId &&
        !readOwnedVertexRetrySource(
          this.owners.eventStore,
          this.owners.reservation.conversationId,
          sdkRetrySourceCommandId,
        )
      )
        throw unavailable();
    };
    assertAdmissionCurrent();
    await verifyClaudeSdkCredentials(this.credentialAuthority(), this.environment(), this.#signal);
    assertAdmissionCurrent();
    const request = OrdinaryLocalVertexCommandRequestSchema.parse(raw);
    if (
      sdkRetrySourceCommandId &&
      (!continuation || request.clientMsgId !== ordinarySdkRetryCommandId(sdkRetrySourceCommandId))
    )
      throw unavailable();
    if ((!continuation || resume) && request.clientMsgId !== this.owners.commandId)
      throw unavailable();
    if (continuation && !resume && (!this.#initialized || !this.owners.dispatchContinuation))
      throw unavailable();
    const payload = Payload.parse(request.payload);
    if (sdkRetrySourceCommandId) {
      const original = {
        ...effectiveCommandPayload(this.owners.eventStore.getSendCommand(sdkRetrySourceCommandId)!),
      };
      delete original.systemPrompt;
      if (!isDeepStrictEqual(payload, original)) throw unavailable();
    }
    assembleCommandPrompt(
      this.owners.eventStore,
      this.owners.reservation.conversationId,
      request.clientMsgId,
      payload,
      { expandSkills: false },
    );
    const profiles = loadAccountProfiles(),
      original = this.owners.reservation.binding;
    const account = profiles.resolve(request.runtime.account.accountId, request.selection.model);
    if (
      !isDeepStrictEqual(
        {
          accountId: account.accountId,
          provider: account.provider,
          profileRevision: account.profileRevision,
        },
        request.runtime.account,
      ) ||
      !['anthropic-vertex', 'anthropic-claude', 'anthropic-api'].includes(account.provider) ||
      (!continuation && !isDeepStrictEqual(account, original))
    )
      throw unavailable();
    profiles.validateModelSelection(original, request.selection.model, request.selection.thinking);
    // Refuse image attachments the selected model cannot read before the
    // command is persisted or echoed. startChat guards the first command the
    // same way; owned later commands do not pass through sendToChat, so this
    // admission is their only server-side modality gate. The already-resolved
    // profiles instance answers the capability check without a second load.
    // A re-delivery of a command this conversation already admitted keeps its
    // original admission instead of a fresh refusal: the retained receipt owns
    // its retry semantics, and refusing an uncertain or consumed command here
    // would answer a retained command with the modality message (mixed
    // signals) when the original admission already accepted its payload.
    const priorAdmission = this.owners.eventStore.getOrdinaryLocalVertexCommandAdmission(
      request.clientMsgId,
    );
    if (
      !(priorAdmission && ['uncertain', 'consumed'].includes(priorAdmission.state)) &&
      payload.images?.length &&
      !modelAcceptsImagesForBinding(request.runtime.account, request.selection.model, profiles)
    )
      throw new ProviderFailureError(modelInputModalityFailure(randomUUID()));
    const descriptor = this.owners.workspace.getHostReservation(this.owners.reservation);
    let startWithoutHistory = false;
    if (resume) {
      const previous = this.owners.eventStore.getSession(this.owners.reservation.conversationId);
      if (previous?.executionPhase && previous.executionPhase !== 'TERMINAL') throw unavailable();
      const custody = this.owners.eventStore.getOrdinaryLocalVertexCustody(
        this.owners.reservation.conversationId,
      );
      if (
        !hasPersistentRevocationAuthority() ||
        !custody ||
        !ordinaryOperatorOwnsConversation(custody.authSessionId, this.authSessionId) ||
        !isDeepStrictEqual(
          custody.binding,
          this.owners.eventStore.getSessionRuntimeBinding(this.owners.reservation.conversationId),
        ) ||
        custody.repositoryWorkspaceId !== descriptor.id ||
        custody.cwd !== descriptor.directory ||
        descriptor.state !== 'claimed'
      )
        throw unavailable();
      startWithoutHistory = !(await readOrdinaryLocalVertexHistory(
        custody.sdkSessionId,
        custody.cwd,
        this.environment().CLAUDE_CONFIG_DIR,
        this.owners.eventStore.hasOnlyCancelledOrdinarySdkInputs(custody.sessionId),
      ));
      assertAdmissionCurrent();
      this.credentialAuthority();
    } else if (!continuation && descriptor.state === 'claimed') {
      const receipt = this.owners.eventStore.getOrdinaryLocalVertexCommandAdmission(
        request.clientMsgId,
      );
      if (!receipt || !['uncertain', 'consumed'].includes(receipt.state)) throw unavailable();
    }
    const profile = readOrdinaryCodexAgentProfile(this.owners.library, request.selection.agent);
    if (
      !profile ||
      profile.definition.contextRecipe !== undefined ||
      (profile.definition.recipe &&
        !profile.definition.recipe.compatibleProviders.some(
          (provider) => provider === original.provider,
        )) ||
      request.selection.context.source !== 'none' ||
      request.selection.context.revision !== null ||
      request.selection.permission.revision !== 0
    )
      throw unavailable();
    assertAgentToolRoute(profile.definition, 'claude-sdk');
    const frozenPayload = { ...payload, systemPrompt: buildAgentProfilePrompt(profile.definition) };
    const admittedRequest = { ...request, payload: frozenPayload };
    const selected = new OrdinaryLocalCodexSelectionOwner({
      events: this.owners.eventStore,
      library: this.owners.library,
      workspace: this.owners.workspace,
      reservation: this.owners.reservation,
      operator: this.#operator,
      signal: this.#signal,
      commandId: request.clientMsgId,
      continuation,
      vertex: true,
      ...(!continuation && this.owners.preparationOperationId
        ? { preparationOperationId: this.owners.preparationOperationId }
        : {}),
    });
    const authority = {
      withAdmission: async <T>(
        expected: Readonly<OrdinaryLocalCodexAdmissionExpectation>,
        operation: (lease: { assertCurrent(): Promise<void> }) => Promise<T>,
      ) =>
        operation({
          assertCurrent: async () => {
            assertAdmissionCurrent();
            this.credentialAuthority();
            loadAccountProfiles().validateModelSelection(
              original,
              expected.selection.model,
              expected.selection.thinking,
            );
            await selected.assertCurrent(expected);
            assertAdmissionCurrent();
          },
        }),
    };
    const catalog = localVertexCapabilities(
        profiles,
        this.#target,
        this.owners.library.list('user').versions,
        continuation
          ? this.owners.eventStore.getSessionRuntimeBinding(this.owners.reservation.conversationId)
          : undefined,
      ),
      events = this.owners.eventStore;
    const preparedSkill = sdkRetrySourceCommandId
      ? this.owners.eventStore.getOrdinarySkillContext(
          this.owners.reservation.conversationId,
          sdkRetrySourceCommandId,
        )
      : descriptor.state === 'reserved'
        ? await prepareOrdinarySkillCommand(this.owners.workspace, this.owners.reservation, {
            store: events,
            id: request.clientMsgId,
            text: payload.text,
            signal: this.#signal,
          })
        : undefined;
    const coordinator = new OrdinaryLocalCodexAdmissionCoordinator({
      freezePrompt: (meta, id, payload, admit) =>
        freezeOrdinarySkillCommand(events, meta, id, payload, admit, preparedSkill),
      enabled: true,
      adapter: 'claude-sdk',
      catalog,
      declaration: catalog.declaration,
      authority,
      store: {
        admitPreparedOrdinaryCommand: (
          ...args: Parameters<typeof events.admitPreparedOrdinaryCommand>
        ) => {
          assertAdmissionCurrent();
          return events.admitPreparedOrdinaryCommand(...args);
        },
        admitOrdinaryLocalCommand: (
          ...args: Parameters<typeof events.admitOrdinaryLocalVertexCommand>
        ) => {
          assertAdmissionCurrent();
          return events.admitOrdinaryLocalVertexCommand(...args);
        },
        admitOrdinaryLocalContinuation: (
          ...args: Parameters<typeof events.admitOrdinaryLocalVertexContinuation>
        ) => {
          assertAdmissionCurrent();
          return events.admitOrdinaryLocalVertexContinuation(...args);
        },
        claimOrdinaryLocalCommandDispatch: (
          ...args: Parameters<typeof events.claimOrdinaryLocalVertexCommandDispatch>
        ) => {
          assertAdmissionCurrent();
          return events.claimOrdinaryLocalVertexCommandDispatch(...args);
        },
        completeOrdinaryLocalCommand: (
          ...args: Parameters<typeof events.completeOrdinaryLocalVertexCommand>
        ) => {
          assertAdmissionCurrent();
          return events.completeOrdinaryLocalVertexCommand(...args);
        },
      },
    });
    const meta = {
      sessionId: this.owners.reservation.conversationId,
      repositoryWorkspaceId: descriptor.id,
      cwd: descriptor.directory,
      accountBinding: account,
      agentProfile: profile,
      selectedModel: request.selection.model,
      reasoningEffort: request.selection.thinking,
      mode: request.selection.permission.mode,
    };
    let workspace: RepositoryWorkspace | null | undefined;
    const result = await (
      !continuation && this.owners.preparationOperationId
        ? coordinator.admitPreparedFirst.bind(coordinator, this.owners.preparationOperationId)
        : continuation
          ? coordinator.admitContinuation.bind(coordinator)
          : coordinator.admit.bind(coordinator)
    )(meta, admittedRequest, {
      prepareWorkspace: async (expected) => {
        assertAdmissionCurrent();
        if (continuation) {
          await this.owners.workspace.validateHostTask(meta.sessionId, expected.workspace.cwd);
          workspace = this.owners.workspace.getForConversation(meta.sessionId);
        } else
          workspace = await this.owners.workspace.claimReservedHostTask({
            ...this.owners.reservation,
            signal: this.#signal,
          });
        assertAdmissionCurrent();
        if (
          !workspace ||
          workspace.state !== 'claimed' ||
          workspace.sandbox ||
          workspace.directory !== expected.workspace.cwd
        )
          throw unavailable();
      },
      dispatch: async (expected, commandId) => {
        assertAdmissionCurrent();
        if (startWithoutHistory && !events.hasOnlyCancelledOrdinarySdkInputs(meta.sessionId))
          throw unavailable();
        const previousCustody = this.owners.eventStore.getOrdinaryLocalVertexCustody(
          meta.sessionId,
        );
        const custody = previousCustody ?? {
          version: 1 as const,
          sessionId: meta.sessionId,
          sdkSessionId: meta.sessionId,
          authSessionId: this.authSessionId,
          initialCommandId: commandId,
          repositoryWorkspaceId: expected.workspace.workspaceId,
          cwd: expected.workspace.cwd,
          binding: expected.binding,
          credentialAuthority: captureClaudeSdkCredentials(this.environment()).snapshot(),
        };
        this.owners.eventStore.retainOrdinaryLocalVertexCustody(custody);
        this.#commands.set(commandId, {
          expected: structuredClone(expected),
          selection: selected,
          payload: structuredClone(frozenPayload),
          ...(sdkRetrySourceCommandId ? { sdkRetrySourceCommandId } : {}),
        });
        await (continuation && !resume ? this.owners.dispatchContinuation! : this.owners.dispatch)({
          owner: this,
          expected,
          binding: structuredClone(original),
          payload: frozenPayload,
          workspace: workspace!,
          sessionId: meta.sessionId,
          commandId,
          resume,
          ...(startWithoutHistory ? { startWithoutHistory: true } : {}),
          preparationSignal,
          ...(sdkRetrySourceCommandId ? { sdkRetrySourceCommandId } : {}),
        });
        assertAdmissionCurrent();
      },
    });
    if (result.dispatched) this.#initialized = true;
    return result;
  }
}
