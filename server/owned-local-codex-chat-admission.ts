import { admittedCommandWordings, assembleCommandPrompt } from './message-reply-context.js';
import { admitToolFailureContinuation } from './tool-failure-continuation.js';
import { agentContextAuthenticationFailure } from './agent-context-authority.js';
import { MessageReplyIdSchema } from '@mitzo/protocol';
import {
  CHAT_MAX_IMAGES,
  CHAT_MAX_PREPARED_PROMPT_CHARS,
  ChatMessageTextSchema,
} from '@mitzo/protocol';
import { resolveTelosWorkRoleContext } from './telos-work-role-context.js';
import { ordinaryOperatorOwnsConversation } from './ordinary-operator-identity.js';
import type { RetainedLocalCodexRecovery } from './retained-local-codex-recovery.js';
import { SourceSnapshotsSchema } from '@mitzo/protocol';
import {
  assertOrdinaryCodexSnapshotCustody,
  ordinaryCodexSnapshotCustody,
} from './ordinary-codex-agent-context.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { AccountBinding, AgentLibraryVersion, AgentContextSnapshot } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type {
  CodexConversationStore,
  CodexCommand,
  PreparedRepositoryPrimarySourceFence,
} from './codex-conversation-store.js';
import { HostCodexCustodySchema, type HostCodexCustody } from './host-codex-custody.js';
import type { FrozenHostCodexBootstrapLease } from './frozen-host-codex-bootstrap.js';
import type { OwnedCodexLifecycleBridge } from './owned-codex-lifecycle-bridge.js';
import type { OrdinaryLocalCodexAdmissionExpectation } from './ordinary-local-codex-admission.js';
import type { CodexAccountProfile } from './codex-account.js';
import type { CodexCommandInput } from './codex-conversation-store.js';
import type { CodexLifecycleTransport } from './codex-app-server-client.js';
import type { PreparedRepositoryTransition } from '@mitzo/protocol';
import type { PreparedRepositoryBarrierReadScope } from './prepared-repository-barrier-read.js';
import type { CodexNativeTurnTarget } from './codex-conversation-store.js';
import type { PreparedRepositoryNativePolicyOwner } from './prepared-repository-workspace-owner.js';
import type { PreparedRepositoryTransitionFacts } from './prepared-repository-transition.js';
const unavailable = () => new Error('Owned local Codex chat unavailable');
const Images = z
  .array(z.strictObject({ data: z.string().min(1), mediaType: z.string().min(1).max(128) }))
  .max(CHAT_MAX_IMAGES);
const Payload = z.strictObject({
  sourceSnapshots: SourceSnapshotsSchema.optional(),
  replyToMessageId: MessageReplyIdSchema.optional(),
  text: z.string().min(1).max(CHAT_MAX_PREPARED_PROMPT_CHARS),
  systemPrompt: z.string().max(1_000_000),
  intent: ChatMessageTextSchema.optional(),
  images: Images.optional(),
});
export interface OwnedLocalCodexChatOptions {
  conversationId: string;
  messageId: string;
  binding: AccountBinding;
  profile: CodexAccountProfile;
  session: { cwd?: string; mode: string };
  prompt: string;
  systemPrompt: string;
  intent?: string;
  model?: string;
  reasoningEffort?: string | null;
  images?: Array<{ data: string; mediaType: string }>;
  agentProfile?: AgentLibraryVersion;
  agentContext?: AgentContextSnapshot;
  ordinaryWorkspace?: { kind: 'ordinary'; id: string; directory: string };
  repositoryWorkspace?: { id: string; directory?: string; sandbox?: boolean };
  resume?: boolean;
  reattachOnly?: boolean;
}
export interface CapturedPreparedRepositoryPrimarySource extends PreparedRepositoryPrimarySourceFence {
  bindOutgoing(childCommandId: string): void;
  dispose(): void;
}
interface Owner {
  workspaceKind?: 'repository' | 'ordinary';
  eventStore: EventStore;
  sessionId: string;
  commandId: string;
  expected: Readonly<OrdinaryLocalCodexAdmissionExpectation>;
  lease: FrozenHostCodexBootstrapLease;
  bridge: OwnedCodexLifecycleBridge;
  authSessionId?: string;
  /** Diagnostic-only original login lifetime; survives admission/lease cleanup. */
  authenticationSignal?: AbortSignal;
  retainedAuthenticationFailure?: () => unknown;
  custody?: HostCodexCustody;
  /** Current actual private cold workspace owner; never reconstructed live delegation. */
  qualifiedColdPrimary?: Readonly<{ commandId: string; assertCurrentSync(): void }>;
  nativeStore?: CodexConversationStore;
  recovery?: RetainedLocalCodexRecovery;
  /** Private live owner observation, invoked only after exact dispatch admission. */
  authorizeNativeThreadDispatch?: (commandId: string) => void;
  /** Fresh live peer consent is never reconstructed from retained queue rows. */
  assertAgentMessagePermissionCurrent?: () => void;
  preparedRepositoryBoundary?: {
    assertCurrentSync(): void;
    adopt(
      scope: PreparedRepositoryBarrierReadScope,
      source: Readonly<CodexNativeTurnTarget>,
      assertConversationCurrentSync: () => void,
      policyOwner: PreparedRepositoryNativePolicyOwner,
    ): Promise<
      | (PreparedRepositoryTransitionFacts['newWorkspace'] & {
          repositoryWorkspace: import('./repository-workspaces.js').RepositoryWorkspace;
        })
      | undefined
    >;
  };
}
interface CurrentLocalCodexObservation {
  readonly session: NonNullable<ReturnType<EventStore['getSession']>>;
  readonly runtimeBinding: ReturnType<EventStore['getSessionRuntimeBinding']>;
  readonly role: ReturnType<typeof resolveTelosWorkRoleContext>;
}
/** A server-internal first-command capability built from the existing durable
 * uncertain receipt and actual bootstrap lease. Request JSON cannot forge a class
 * instance. The prepared provider prompt, original intent and images are frozen
 * in the strict {text,systemPrompt,intent?,images?} receipt payload; other route
 * payloads refuse.
 */
export class OwnedLocalCodexChatAdmission {
  #primary?: OwnedLocalCodexChatAdmission;
  #adoptedPrimary = false;
  readonly #continuations = new Map<string, OwnedLocalCodexChatAdmission>();
  #continuation = false;
  #resume = false;
  #closed = false;
  #enqueued = false;
  #dispatched = false;
  #opened = false;
  #session?: OwnedLocalCodexChatOptions['session'];
  #expected: OrdinaryLocalCodexAdmissionExpectation;
  #payload;
  #profile: CodexAccountProfile;
  #binding: AccountBinding;
  private constructor(private readonly owner: Owner) {
    this.#expected = structuredClone(owner.expected);
    this.#profile = structuredClone(owner.lease.profile);
    this.#binding = structuredClone(owner.lease.binding);
    this.#payload = Payload.parse(owner.eventStore.getSendCommand(owner.commandId)?.payload);
  }
  static capture(owner: Owner): OwnedLocalCodexChatAdmission {
    try {
      const admission = new OwnedLocalCodexChatAdmission(owner);
      admission.assertReceipt(true);
      owner.lease.assertCurrentSync();
      owner.eventStore.assertOrdinaryContextCommand(owner.sessionId, owner.commandId);
      return admission;
    } catch {
      throw unavailable();
    }
  }
  static captureResume(
    owner: Owner & { nativeStore: CodexConversationStore; custody: HostCodexCustody },
  ): OwnedLocalCodexChatAdmission {
    try {
      const custody = HostCodexCustodySchema.parse(owner.custody);
      const session = owner.eventStore.getSession(owner.sessionId);
      if (
        !owner.authSessionId ||
        !ordinaryOperatorOwnsConversation(custody.authSessionId, owner.authSessionId) ||
        !session?.accountBinding ||
        !isDeepStrictEqual(session.accountBinding, owner.lease.binding) ||
        !isDeepStrictEqual(
          owner.nativeStore.readHostCustody(owner.sessionId, owner.lease.binding),
          custody,
        ) ||
        !owner.nativeStore.read(owner.sessionId, owner.lease.binding).threadId
      )
        throw unavailable();
      assertOrdinaryCodexSnapshotCustody(
        custody,
        owner.expected.agentProfile,
        owner.expected.agentContext,
      );
      const admission = new OwnedLocalCodexChatAdmission({
        ...owner,
        assertAgentMessagePermissionCurrent: undefined,
      });
      admission.#resume = true;
      admission.#continuation = true;
      admission.assertReceipt(true);
      owner.lease.assertCurrentSync();
      for (const queued of owner.nativeStore
        .commands(owner.sessionId, owner.lease.binding)
        .filter((command) => command.status === 'queued')) {
        if (queued.id === owner.commandId && owner.recovery) {
          owner.recovery.assertCurrentSync();
          continue;
        }
        const receipt = owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(queued.id);
        if (!receipt || receipt.state !== 'consumed') throw unavailable();
        const child = new OwnedLocalCodexChatAdmission({
          ...owner,
          recovery: undefined,
          assertAgentMessagePermissionCurrent: undefined,
          commandId: queued.id,
          expected: { ...structuredClone(owner.expected), selection: receipt.selection },
        });
        child.#continuation = true;
        child.assertReceipt();
        if (
          child.#payload.systemPrompt !== admission.#payload.systemPrompt ||
          !admittedCommandWordings(owner.eventStore, queued.id, child.#payload).some(
            (payload) =>
              queued.prompt ===
                assembleCommandPrompt(owner.eventStore, owner.sessionId, queued.id, payload) &&
              (queued.intent ?? queued.prompt) === (payload.intent ?? payload.text),
          ) ||
          !isDeepStrictEqual(queued.images ?? [], child.#payload.images ?? []) ||
          queued.model !== child.#expected.selection.model ||
          (queued.reasoningEffort ?? null) !== child.#expected.selection.thinking ||
          !isDeepStrictEqual(receipt.selection.agent, owner.expected.selection.agent) ||
          !isDeepStrictEqual(receipt.selection.context, owner.expected.selection.context) ||
          !isDeepStrictEqual(receipt.selection.permission, owner.expected.selection.permission)
        )
          throw unavailable();
        owner.lease.assertModelSelectionCurrentSync?.(
          child.#expected.selection.model,
          child.#expected.selection.thinking,
        );
        owner.eventStore.assertOrdinaryContextCommand(owner.sessionId, queued.id);
        child.#enqueued = true;
        admission.#continuations.set(queued.id, child);
      }
      owner.eventStore.assertOrdinaryContextCommand(owner.sessionId, owner.commandId);
      return admission;
    } catch {
      throw unavailable();
    }
  }
  private assertReceipt(initial = false) {
    if (initial)
      this.owner.eventStore.assertOrdinaryContextCommand(
        this.owner.sessionId,
        this.owner.commandId,
      );
    if (initial) this.owner.recovery?.assertCurrentSync();
    const observation = this.owner.eventStore.observeOrdinaryLocalCommandAuthority(
      this.owner.sessionId,
      this.owner.commandId,
    );
    const role = resolveTelosWorkRoleContext(
      { getSessionEvents: () => observation.roleEvents },
      this.owner.sessionId,
      this.#binding,
    );
    const { receipt, send, session } = observation;
    const expected = this.#expected;
    if (
      !receipt ||
      !send ||
      send.sessionId !== this.owner.sessionId ||
      send.error ||
      !session ||
      (this.owner.workspaceKind === 'ordinary'
        ? session.ordinaryWorkspaceId !== expected.workspace.workspaceId ||
          session.repositoryWorkspaceId != null
        : session.repositoryWorkspaceId !== expected.workspace.workspaceId ||
          session.ordinaryWorkspaceId != null) ||
      (initial
        ? receipt.state !== 'uncertain' && !(this.owner.recovery && receipt.state === 'consumed')
        : !['uncertain', 'consumed'].includes(receipt.state)) ||
      !isDeepStrictEqual(receipt.binding, expected.binding) ||
      !isDeepStrictEqual(receipt.selection, expected.selection) ||
      !isDeepStrictEqual(receipt.workspace, expected.workspace) ||
      !isDeepStrictEqual(Payload.parse(send.payload), this.#payload) ||
      !isDeepStrictEqual(session.agentProfile ?? undefined, expected.agentProfile) ||
      !isDeepStrictEqual(session.agentContext ?? undefined, expected.agentContext) ||
      session.mode !== expected.selection.permission.mode ||
      (!this.#continuation &&
        (session.selectedModel !== expected.selection.model ||
          (session.reasoningEffort ?? null) !== expected.selection.thinking)) ||
      !this.sameAccount(this.#binding)
    )
      throw unavailable();
    return { session, runtimeBinding: observation.runtimeBinding, role };
  }
  private sameAccount(binding: AccountBinding): boolean {
    const account = this.#expected.binding.account;
    return (
      binding.accountId === account.accountId &&
      binding.provider === account.provider &&
      binding.profileRevision === account.profileRevision &&
      (this.#continuation || binding.model === this.#expected.selection.model)
    );
  }
  admitToolFailureContinuation(input: CodexCommandInput): void {
    if (this.#primary) return this.#primary.admitToolFailureContinuation(input);
    input = structuredClone(input);
    this.assertCurrentSync();
    const sourceId = input.toolFailureContinuation?.sourceCommandId;
    const source =
      sourceId === this.owner.commandId
        ? this
        : sourceId
          ? this.#continuations.get(sourceId)
          : undefined;
    if (!source || !this.owner.nativeStore || !source.#dispatched) throw unavailable();
    admitToolFailureContinuation({
      events: this.owner.eventStore,
      native: this.owner.nativeStore,
      sessionId: this.owner.sessionId,
      account: this.#binding,
      location: 'local',
      expected: source.#expected,
      input,
      assertCurrent: () => this.assertCurrentSync(),
      register: () => {
        if (!this.#continuations.has(input.id)) this.admitContinuation(input.id, source.#expected);
        const child = this.#continuations.get(input.id)!;
        if (!child.#enqueued) this.assertBeforeEnqueue(input);
        else child.assertReceipt();
      },
    });
  }
  /** Register only an already claimed durable continuation. Native FIFO admission
   * remains unavailable until the owning coordinator supplies this capability.
   * A future command may vary inference settings, never runtime or context.
   */
  admitContinuation(
    commandId: string,
    expectedInput: Readonly<OrdinaryLocalCodexAdmissionExpectation>,
    assertPermissionCurrent?: () => void,
  ): void {
    if (this.#primary)
      return this.#primary.admitContinuation(commandId, expectedInput, assertPermissionCurrent);
    try {
      this.assertCurrentSync();
      if (
        !this.#opened ||
        (this.#continuation && !this.#resume && !this.#adoptedPrimary) ||
        this.#continuations.has(commandId) ||
        commandId === this.owner.commandId ||
        this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(this.owner.commandId)
          ?.state !== 'consumed'
      )
        throw unavailable();
      const expected = structuredClone(expectedInput);
      const original = this.#expected;
      if (
        !isDeepStrictEqual(expected.binding, original.binding) ||
        !isDeepStrictEqual(expected.workspace, original.workspace) ||
        !isDeepStrictEqual(expected.agentProfile, original.agentProfile) ||
        !isDeepStrictEqual(expected.agentContext, original.agentContext) ||
        !isDeepStrictEqual(expected.selection.agent, original.selection.agent) ||
        !isDeepStrictEqual(expected.selection.context, original.selection.context) ||
        !isDeepStrictEqual(expected.selection.permission, original.selection.permission) ||
        expected.hostId !== original.hostId ||
        expected.runtimeContractRevision !== original.runtimeContractRevision
      )
        throw unavailable();
      const child = new OwnedLocalCodexChatAdmission({
        ...this.owner,
        recovery: undefined,
        commandId,
        expected,
        assertAgentMessagePermissionCurrent: assertPermissionCurrent,
      });
      if (child.#payload.systemPrompt !== this.#payload.systemPrompt) throw unavailable();
      child.#continuation = true;
      child.#session = this.#session;
      child.assertReceipt(true);
      this.#continuations.set(commandId, child);
    } catch {
      throw unavailable();
    }
  }
  /** Capture the exact old owner before the cross-store effect. The returned
   * synchronous handoff is usable only after the guarded repository CAS and
   * exact EventStore commit; it never authorizes either effect itself. Original
   * expected/payload remain intact; the live owner delegates to its new primary. */
  /** Capture only this live adopted primary, before repository lookup awaits.
   * The stack-scoped fence follows one exact UNCERTAIN outgoing handoff and
   * expires in the barrier's finally; it is neither a grant nor cold recovery. */
  capturePreparedRepositoryPrimarySource(
    target: Readonly<CodexNativeTurnTarget>,
    assertConversationCurrentSync: () => void,
    queueFence?: import('./codex-conversation-store.js').PreparedRepositoryQueueFence,
  ): CapturedPreparedRepositoryPrimarySource | undefined {
    if (this.#primary)
      return this.#primary.capturePreparedRepositoryPrimarySource(
        target,
        assertConversationCurrentSync,
        queueFence,
      );
    if (!this.#adoptedPrimary || target.commandId !== this.owner.commandId) return undefined;
    const owner = this.owner,
      expected = this.#expected,
      session = this.#session,
      lease = owner.lease,
      assertLease = lease.assertCurrentSync,
      events = owner.eventStore,
      sessionId = owner.sessionId,
      ownerExpected = owner.expected,
      nativeStore = owner.nativeStore,
      bridge = owner.bridge;
    const receipt = events.getOrdinaryLocalCommandExecutionAdmission(owner.commandId);
    if (!session || receipt?.state !== 'consumed' || !receipt.preparedRepositoryTransition)
      throw unavailable();
    const sourceTarget = structuredClone(target),
      commandId = owner.commandId;
    if (
      !nativeStore ||
      !isDeepStrictEqual(
        nativeStore.completedNativeTurnTarget(sessionId, this.#binding),
        sourceTarget,
      )
    )
      throw unavailable();
    let live = true,
      outgoing: { id: string; receipt: NonNullable<typeof receipt> } | undefined;
    const sync = (value: unknown) => {
      if (value === undefined) return;
      void Promise.resolve(value).catch(() => {});
      throw unavailable();
    };
    const validateContext = () => {
      if (
        !live ||
        this.#closed ||
        this.owner !== owner ||
        this.#expected !== expected ||
        this.#session !== session ||
        owner.commandId !== commandId ||
        owner.sessionId !== sessionId ||
        owner.expected !== ownerExpected ||
        owner.nativeStore !== nativeStore ||
        owner.bridge !== bridge ||
        owner.lease !== lease ||
        owner.eventStore !== events ||
        lease.assertCurrentSync !== assertLease ||
        session.mode !== expected.selection.permission.mode ||
        !isDeepStrictEqual(
          nativeStore.completedNativeTurnTarget(sessionId, this.#binding),
          sourceTarget,
        )
      )
        throw unavailable();
      const meta = events.getSession(sessionId),
        send = events.getSendCommand(commandId);
      if (
        !this.#opened ||
        !send ||
        send.error ||
        send.sessionId !== sessionId ||
        !isDeepStrictEqual(Payload.parse(send.payload), this.#payload) ||
        !isDeepStrictEqual(meta?.accountBinding, this.#binding) ||
        meta?.mode !== expected.selection.permission.mode ||
        !isDeepStrictEqual(meta.agentProfile ?? undefined, expected.agentProfile) ||
        !isDeepStrictEqual(meta.agentContext ?? undefined, expected.agentContext)
      )
        throw unavailable();
      return meta;
    };
    const assert = (command?: Readonly<CodexCommand>) => {
      validateContext();
      sync(assertConversationCurrentSync());
      validateContext();
      sync(assertLease.call(lease));
      validateContext();
      sync(assertConversationCurrentSync());
      const meta = validateContext();
      queueFence?.assertCurrentSync();
      if (
        nativeStore
          .commands(sessionId, this.#binding)
          .some(
            (command) =>
              command.status === 'running' ||
              (command.status === 'queued' && command.id !== outgoing?.id && !queueFence),
          )
      )
        throw unavailable();
      if (
        command &&
        (command.id !== commandId ||
          command.status !== 'completed' ||
          command.allowedTools ||
          command.prompt !== this.#payload.text ||
          command.intent !== this.#payload.intent ||
          !isDeepStrictEqual(command.environmentContinuation, {
            sourceCommandId: receipt.preparedRepositoryTransition!.source.commandId,
            sourceTurnId: receipt.preparedRepositoryTransition!.source.turnId,
            sourceThreadId: receipt.preparedRepositoryTransition!.source.threadId,
            sourceGeneration: receipt.preparedRepositoryTransition!.source.generation,
          }))
      )
        throw unavailable();
      if (!outgoing) {
        if (
          this.#primary ||
          session.cwd !== expected.workspace.cwd ||
          !isDeepStrictEqual(events.getOrdinaryLocalCommandExecutionAdmission(commandId), receipt)
        )
          throw unavailable();
      } else {
        const child = events.observePreparedRepositoryContinuation(outgoing.id);
        if (
          child.state !== 'uncertain' ||
          !isDeepStrictEqual(child, outgoing.receipt) ||
          (this.#primary &&
            (this.#primary.owner.commandId !== outgoing.id ||
              this.#primary.owner.lease !== lease ||
              this.#primary.#session !== session))
        )
          throw unavailable();
        const next = child.preparedRepositoryTransition!.newWorkspace;
        if (
          typeof session.cwd !== 'string' ||
          ![expected.workspace.cwd, next.directory].includes(session.cwd)
        )
          throw unavailable();
        const oldMeta =
          meta?.cwd === expected.workspace.cwd &&
          meta.repositoryWorkspaceId === expected.workspace.workspaceId;
        const newMeta =
          meta?.cwd === next.directory &&
          meta.repositoryWorkspaceId === next.id &&
          meta.ordinaryWorkspaceId == null;
        if (!oldMeta && !newMeta) throw unavailable();
        const retained = oldMeta
          ? events.getOrdinaryLocalCommandExecutionAdmission(commandId)
          : events.getPreparedRepositorySourceAdmission(outgoing.id);
        if (!isDeepStrictEqual(retained, receipt)) throw unavailable();
      }
    };
    assert();
    return Object.freeze({
      commandId,
      assertCurrentSync: assert,
      bindOutgoing: (id: string) => {
        assert();
        if (outgoing) throw unavailable();
        const child = events.observePreparedRepositoryContinuation(id),
          transition = child.preparedRepositoryTransition;
        if (
          child.state !== 'uncertain' ||
          !transition ||
          transition.priorPrimaryCommandId !== commandId ||
          transition.source.commandId !== commandId ||
          !isDeepStrictEqual(
            {
              commandId: transition.source.commandId,
              attempt: transition.source.attempt,
              threadId: transition.source.threadId,
              turnId: transition.source.turnId,
              generation: transition.source.generation,
            },
            sourceTarget,
          ) ||
          transition.oldWorkspace.id !== expected.workspace.workspaceId ||
          transition.oldWorkspace.directory !== expected.workspace.cwd
        )
          throw unavailable();
        outgoing = { id, receipt: child };
        assert();
      },
      dispose: () => {
        live = false;
      },
    });
  }
  currentPreparedRepositoryPrimaryCommandId(): string | undefined {
    if (this.#primary) return this.#primary.currentPreparedRepositoryPrimaryCommandId();
    this.assertCurrentSync();
    if (!this.#adoptedPrimary) {
      const cold = this.owner.qualifiedColdPrimary;
      if (!this.#resume || !cold) return undefined;
      const result: unknown = cold.assertCurrentSync();
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => {});
        throw unavailable();
      }
      const receipt = this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(
        this.owner.commandId,
      );
      if (
        receipt?.state !== 'consumed' ||
        receipt.preparedRepositoryPrimaryCommandId !== cold.commandId
      )
        throw unavailable();
      return cold.commandId;
    }
    const receipt = this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(
      this.owner.commandId,
    );
    if (receipt?.state !== 'consumed' || !receipt.preparedRepositoryTransition) throw unavailable();
    return this.owner.commandId;
  }
  /** Prove every held native row belongs to an explicit command already
   * admitted by this owner; the queue fence itself never supplies authority. */
  assertPreparedRepositoryQueuedCommands(
    fence: import('./codex-conversation-store.js').PreparedRepositoryQueueFence,
  ): void {
    if (this.#primary) return this.#primary.assertPreparedRepositoryQueuedCommands(fence);
    this.assertCurrentSync();
    fence.assertCurrentSync();
    const native = this.owner.nativeStore;
    if (!native) throw unavailable();
    for (const command of native.commands(this.owner.sessionId, this.#binding)) {
      if (command.status === 'running') throw unavailable();
      if (command.status !== 'queued') continue;
      const admitted =
        command.id === this.owner.commandId ? this : this.#continuations.get(command.id);
      if (!admitted || !admitted.#enqueued || admitted.#dispatched) throw unavailable();
      admitted.assertReceipt();
      this.owner.lease.assertModelSelectionCurrentSync?.(
        admitted.#expected.selection.model,
        admitted.#expected.selection.thinking,
      );
      if (
        !admittedCommandWordings(this.owner.eventStore, command.id, admitted.#payload).some(
          (payload) =>
            command.prompt ===
              assembleCommandPrompt(
                this.owner.eventStore,
                this.owner.sessionId,
                command.id,
                payload,
              ) && (command.intent ?? command.prompt) === (payload.intent ?? payload.text),
        ) ||
        !isDeepStrictEqual(command.images ?? [], admitted.#payload.images ?? []) ||
        command.model !== admitted.#expected.selection.model ||
        (command.reasoningEffort ?? null) !== admitted.#expected.selection.thinking
      )
        throw unavailable();
    }
  }
  preparePreparedRepositoryPrimary(
    commandId: string,
    expectedInput: Readonly<OrdinaryLocalCodexAdmissionExpectation>,
    transition: PreparedRepositoryTransition,
  ): () => void {
    if (this.#primary) {
      const previous = this.#primary;
      const commit = previous.preparePreparedRepositoryPrimary(
        commandId,
        expectedInput,
        transition,
      );
      return () => {
        commit();
        this.#primary = previous.#primary ?? previous;
      };
    }
    this.assertCurrentSync();
    if (!this.#opened || !this.#session) throw unavailable();
    const expected = structuredClone(expectedInput);
    const original = this.#expected;
    const session = this.#session;
    const receipt = this.owner.eventStore.observePreparedRepositoryContinuation(commandId);
    const frozenTransition = structuredClone(transition);
    if (
      transition.priorPrimaryCommandId !== this.currentPreparedRepositoryPrimaryCommandId() ||
      receipt.state !== 'uncertain' ||
      !isDeepStrictEqual(receipt.preparedRepositoryTransition, frozenTransition) ||
      !isDeepStrictEqual(receipt.binding, original.binding) ||
      !isDeepStrictEqual(receipt.workspace, expected.workspace) ||
      !isDeepStrictEqual(receipt.selection, expected.selection) ||
      transition.oldWorkspace.id !== original.workspace.workspaceId ||
      transition.oldWorkspace.directory !== original.workspace.cwd ||
      transition.oldWorkspace.kind !== (this.owner.workspaceKind ?? 'repository') ||
      !isDeepStrictEqual(expected.binding, original.binding) ||
      !isDeepStrictEqual(expected.agentProfile, original.agentProfile) ||
      !isDeepStrictEqual(expected.agentContext, original.agentContext) ||
      !isDeepStrictEqual(expected.selection.agent, original.selection.agent) ||
      !isDeepStrictEqual(expected.selection.context, original.selection.context) ||
      !isDeepStrictEqual(expected.selection.permission, original.selection.permission) ||
      expected.hostId !== original.hostId ||
      expected.runtimeContractRevision !== original.runtimeContractRevision
    )
      throw unavailable();
    const child = new OwnedLocalCodexChatAdmission({
      ...this.owner,
      recovery: undefined,
      commandId,
      expected,
      workspaceKind: 'repository',
    });
    if (child.#payload.systemPrompt !== this.#payload.systemPrompt) throw unavailable();
    child.#continuation = true;
    child.#adoptedPrimary = true;
    child.#opened = true;
    child.#session = session;
    let committed = false;
    return () => {
      if (
        committed ||
        this.#closed ||
        this.#primary ||
        this.#expected !== original ||
        this.#session !== session ||
        session.cwd !== original.workspace.cwd ||
        session.mode !== original.selection.permission.mode
      )
        throw unavailable();
      this.owner.lease.assertCurrentSync();
      const current = this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(commandId);
      if (
        !current ||
        !['uncertain', 'consumed'].includes(current.state) ||
        !isDeepStrictEqual(current.preparedRepositoryTransition, frozenTransition) ||
        !isDeepStrictEqual(
          this.owner.eventStore.getPreparedRepositorySourceAdmission(commandId).workspace,
          original.workspace,
        )
      )
        throw unavailable();
      child.assertReceipt();
      // Adopt execution revisions for the same immutable explicit inputs. The
      // latest workspace owner keeps the FIFO capabilities; old ones expire.
      for (const queued of this.owner.nativeStore?.commands(this.owner.sessionId, this.#binding) ??
        []) {
        if (queued.status !== 'queued') continue;
        const previous =
          queued.id === this.owner.commandId ? this : this.#continuations.get(queued.id);
        if (!previous || !previous.#enqueued || previous.#dispatched) throw unavailable();
        const rebound = new OwnedLocalCodexChatAdmission({
          ...previous.owner,
          workspaceKind: 'repository',
          expected: {
            ...structuredClone(expected),
            selection: structuredClone(previous.#expected.selection),
          },
        });
        rebound.#continuation = true;
        rebound.#enqueued = true;
        rebound.#session = session;
        rebound.assertReceipt();
        child.#continuations.set(queued.id, rebound);
      }
      session.cwd = expected.workspace.cwd;
      this.#primary = child;
      committed = true;
      child.assertCurrentSync();
    };
  }
  assertConsumerOwner(eventStore: EventStore, sessionId: string, commandId: string): void {
    if (
      eventStore !== this.owner.eventStore ||
      sessionId !== this.owner.sessionId ||
      commandId !== this.owner.commandId
    )
      throw unavailable();
    this.assertCurrentSync();
  }
  assertPreparedOptions(options: OwnedLocalCodexChatOptions): void {
    try {
      if (this.#opened) throw unavailable();
      this.assertReceipt(true);
      this.owner.lease.assertCurrentSync();
      const expected = this.#expected;
      const routing = (profile: CodexAccountProfile) => [
        profile.accountId,
        profile.credentialRef,
        profile.email,
        profile.planType,
        profile.workspaceId,
        profile.nativeAuth,
        profile.sandboxProvider,
        profile.sandboxProviderType,
        profile.sandboxProviderId,
        profile.sandboxGrantId,
        profile.model,
      ];
      if (!isDeepStrictEqual(routing(options.profile), routing(this.#profile))) throw unavailable();
      const ordinary = this.owner.workspaceKind === 'ordinary';
      const workspace = ordinary ? options.ordinaryWorkspace : options.repositoryWorkspace;
      if (
        ordinary
          ? options.repositoryWorkspace !== undefined ||
            options.ordinaryWorkspace?.kind !== 'ordinary'
          : options.ordinaryWorkspace !== undefined
      )
        throw unavailable();
      if (
        !!options.resume !== this.#resume ||
        options.reattachOnly ||
        options.conversationId !== this.owner.sessionId ||
        options.messageId !== this.owner.commandId ||
        !this.sameAccount(options.binding) ||
        options.profile.accountId !== expected.binding.account.accountId ||
        (!this.#resume && options.profile.model !== expected.selection.model) ||
        options.session.cwd !== expected.workspace.cwd ||
        options.session.mode !== expected.selection.permission.mode ||
        (options.model ?? options.binding.model) !== expected.selection.model ||
        (options.reasoningEffort ?? null) !== expected.selection.thinking ||
        options.prompt !==
          assembleCommandPrompt(
            this.owner.eventStore,
            this.owner.sessionId,
            this.owner.commandId,
            this.#payload,
          ) ||
        options.systemPrompt !== this.#payload.systemPrompt ||
        (options.intent ?? options.prompt) !== (this.#payload.intent ?? this.#payload.text) ||
        !isDeepStrictEqual(options.images ?? [], this.#payload.images ?? []) ||
        !isDeepStrictEqual(options.agentProfile, expected.agentProfile) ||
        !isDeepStrictEqual(options.agentContext, expected.agentContext) ||
        workspace?.id !== expected.workspace.workspaceId ||
        workspace?.directory !== expected.workspace.cwd ||
        (workspace && 'sandbox' in workspace && workspace.sandbox === true)
      )
        throw unavailable();
    } catch {
      throw unavailable();
    }
  }
  assertOptions(options: OwnedLocalCodexChatOptions): void {
    this.assertPreparedOptions(options);
    // Retain the actual session mode/CWD observer but freeze all supplied data.
    this.#session = options.session;
    this.#opened = true;
  }
  assertCurrentSync(): void {
    this.observeCurrentSync(this.owner.eventStore, this.owner.sessionId);
  }
  authenticationFailure() {
    try {
      return (
        agentContextAuthenticationFailure(this.owner.retainedAuthenticationFailure?.()) ??
        agentContextAuthenticationFailure(this.owner.authenticationSignal?.reason)
      );
    } catch {
      return undefined;
    }
  }
  /** The actual admission owner supplies fresh facts for its caller's immediate
   * pure comparisons. Callers cannot supply a checked observation or retain
   * one to authorize another effect. Mutable owner callbacks run before reading. */
  observeCurrentSync(events: EventStore, sessionId: string): CurrentLocalCodexObservation {
    try {
      if (this.#closed || events !== this.owner.eventStore || sessionId !== this.owner.sessionId)
        throw unavailable();
      if (this.#primary) return this.#primary.observeCurrentSync(events, sessionId);
      if (this.owner.nativeStore) {
        for (const commandId of this.#continuations.keys()) {
          const status = this.owner.nativeStore.commandStatus(
            this.owner.sessionId,
            this.#binding,
            commandId,
          );
          if (status && ['completed', 'interrupted', 'failed', 'cancelled'].includes(status))
            this.#continuations.delete(commandId);
        }
      }
      this.owner.lease.assertCurrentSync();
      if (
        this.#session &&
        (this.#session.mode !== this.#expected.selection.permission.mode ||
          this.#session.cwd !== this.#expected.workspace.cwd)
      )
        throw unavailable();
      return this.assertReceipt();
    } catch {
      throw unavailable();
    }
  }
  async assertCurrent(): Promise<void> {
    try {
      this.assertCurrentSync();
      await this.owner.lease.assertCurrent();
      this.assertCurrentSync();
    } catch {
      throw unavailable();
    }
  }
  attach(callbacks: CodexLifecycleTransport) {
    this.assertCurrentSync();
    const client = this.owner.bridge.attach(callbacks);
    if (client !== this.owner.lease.client) throw unavailable();
    return client;
  }
  /** The existing physical custody owner supplies this digest. Request metadata
   * or a runtime version label cannot qualify native sandbox implementation. */
  nativeExecutionArtifactSha256(): string {
    this.assertCurrentSync();
    return this.owner.lease.executableSha256;
  }
  /** Current operator, selected native lease and physical workspace authority,
   * supplied by the existing actual runtime owner, never a completed tool scope. */
  assertPreparedRepositoryBoundaryCurrentSync(): void {
    this.assertCurrentSync();
    const owner = this.owner.preparedRepositoryBoundary;
    if (!owner) throw unavailable();
    const result: unknown = owner.assertCurrentSync();
    if (result !== undefined) {
      void Promise.resolve(result).catch(() => {});
      throw unavailable();
    }
  }
  completedPreparedRepositorySourceTarget(): Readonly<CodexNativeTurnTarget> | undefined {
    this.assertCurrentSync();
    const target = this.owner.nativeStore?.completedPreparedRepositorySourceTarget(
      this.owner.sessionId,
      this.#binding,
    );
    if (!target) return;
    this.assertPreparedRepositoryBoundaryCurrentSync();
    return target;
  }
  async adoptPreparedRepositoryAtBoundary(
    scope: PreparedRepositoryBarrierReadScope,
    source: Readonly<CodexNativeTurnTarget>,
    assertConversationCurrentSync: () => void,
    policyOwner: PreparedRepositoryNativePolicyOwner,
  ) {
    this.assertPreparedRepositoryBoundaryCurrentSync();
    return this.owner.preparedRepositoryBoundary!.adopt(
      scope,
      source,
      assertConversationCurrentSync,
      policyOwner,
    );
  }
  assertBeforeEnqueue(input: CodexCommandInput): void {
    if (this.#primary) return this.#primary.assertBeforeEnqueue(input);
    this.assertCurrentSync();
    const continuation = this.#continuations.get(input.id);
    if (continuation) {
      this.assertCurrentSync();
      continuation.assertBeforeEnqueue(input);
      return;
    }
    this.assertCurrentSync();
    this.assertReceipt(!this.#adoptedPrimary);
    if (
      this.#enqueued ||
      input.id !== this.owner.commandId ||
      input.prompt !==
        assembleCommandPrompt(
          this.owner.eventStore,
          this.owner.sessionId,
          this.owner.commandId,
          this.#payload,
        ) ||
      (input.intent ?? input.prompt) !== (this.#payload.intent ?? this.#payload.text) ||
      !isDeepStrictEqual(input.images ?? [], this.#payload.images ?? []) ||
      (input.model ?? this.#expected.selection.model) !== this.#expected.selection.model ||
      (input.reasoningEffort ?? null) !== this.#expected.selection.thinking ||
      input.allowedTools !== undefined
    )
      throw unavailable();
    this.owner.lease.assertModelSelectionCurrentSync?.(
      this.#expected.selection.model,
      this.#expected.selection.thinking,
    );
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, input.id);
    this.#enqueued = true;
  }
  /** Command-frozen existing admission workspace, never inferred from mutable
   * chat fields or a prior native grant. Unknown/old queued commands refuse. */
  nativeExecutionWorkspace(
    commandId: string,
  ): Readonly<OrdinaryLocalCodexAdmissionExpectation['workspace']> {
    if (this.#primary) return this.#primary.nativeExecutionWorkspace(commandId);
    this.assertCurrentSync();
    const command = commandId === this.owner.commandId ? this : this.#continuations.get(commandId);
    if (!command || !command.canClaimCommand(commandId)) throw unavailable();
    command.assertCurrentSync();
    return Object.freeze({ ...command.#expected.workspace });
  }
  canClaimCommand(commandId: string): boolean {
    if (this.#primary) return this.#primary.canClaimCommand(commandId);
    this.assertCurrentSync();
    const command = commandId === this.owner.commandId ? this : this.#continuations.get(commandId);
    if (!command) return false;
    command.assertCurrentSync();
    const consumed =
      this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(commandId)?.state ===
      'consumed';
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, commandId);
    return consumed;
  }
  withQueueMutation<T>(operation: () => T): T {
    return this.owner.eventStore.contextTransitions.withAdmissionLock(operation);
  }
  assertQueueCommandCurrent(commandId: string): void {
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, commandId);
  }
  assertBeforeDispatch(commandId: string): void {
    if (this.#primary) return this.#primary.assertBeforeDispatch(commandId);
    this.assertCurrentSync();
    const continuation = this.#continuations.get(commandId);
    if (continuation) {
      this.assertCurrentSync();
      continuation.assertBeforeDispatch(commandId);
      return;
    }
    this.assertCurrentSync();
    this.assertReceipt();
    if (
      this.owner.eventStore.getOrdinaryLocalCommandExecutionAdmission(commandId)?.state !==
      'consumed'
    )
      throw unavailable();
    if (!this.#enqueued || this.#dispatched || commandId !== this.owner.commandId)
      throw unavailable();
    this.owner.lease.assertModelSelectionCurrentSync?.(
      this.#expected.selection.model,
      this.#expected.selection.thinking,
    );
    if (this.owner.eventStore.agentCommunication.forCommand(commandId)) {
      if (!this.owner.assertAgentMessagePermissionCurrent) throw unavailable();
      this.owner.assertAgentMessagePermissionCurrent();
    }
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, commandId);
    this.#dispatched = true;
    this.owner.authorizeNativeThreadDispatch?.(commandId);
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, commandId);
  }
  assertModelSelection(model: string, thinking?: string | null): void {
    if (this.#primary) return this.#primary.assertModelSelection(model, thinking);
    this.assertCurrentSync();
    if (
      (!this.#continuation || this.#resume || this.#adoptedPrimary) &&
      [...this.#continuations.values()].some(
        (continuation) =>
          continuation.#enqueued &&
          continuation.#expected.selection.model === model &&
          continuation.#expected.selection.thinking === (thinking ?? null),
      )
    )
      return;
    if (
      model !== this.#expected.selection.model ||
      (thinking ?? null) !== this.#expected.selection.thinking
    )
      throw unavailable();
  }
  persistCustody(store: CodexConversationStore): void {
    this.assertCurrentSync();
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, this.owner.commandId);
    if (!this.owner.lease.custodySnapshot) return; // Offline compatibility fixtures.
    if (!this.owner.authSessionId || !this.#expected.bootstrapId) throw unavailable();
    const custody = {
      version: 1 as const,
      authSessionId: this.owner.custody?.authSessionId ?? this.owner.authSessionId,
      bootstrapId: this.owner.custody?.bootstrapId ?? this.#expected.bootstrapId,
      ...this.owner.lease.custodySnapshot(),
      ...(this.owner.custody
        ? {
            ...(this.owner.custody.agentProfileSha256
              ? { agentProfileSha256: this.owner.custody.agentProfileSha256 }
              : {}),
            ...(this.owner.custody.agentContextSha256
              ? { agentContextSha256: this.owner.custody.agentContextSha256 }
              : {}),
          }
        : ordinaryCodexSnapshotCustody(this.#expected.agentProfile, this.#expected.agentContext)),
    };
    this.owner.eventStore.assertOrdinaryContextCommand(this.owner.sessionId, this.owner.commandId);
    store.setHostCustody(this.owner.sessionId, this.#binding, custody);
    this.assertCurrentSync();
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#continuations.clear();
    if (this.#primary) {
      this.#primary.close();
      return;
    }
    this.owner.lease.close();
  }
}
