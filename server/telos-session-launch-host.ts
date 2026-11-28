import { isDeepStrictEqual } from 'node:util';
import {
  TelosCreateSessionInputSchema,
  type OrdinaryWorkspaceSettings,
  type SessionLaunchConfig,
  type TelosWorkCommandReceipt,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { RepositoryWorkspaces } from './repository-workspaces.js';
import {
  observeTelosAdoptionTarget,
  TelosAdoptionRefusal,
  telosAdoptionSettings,
  telosAdoptionTransition,
  type TelosAdoptionRuntime,
} from './telos-existing-chat-adoption.js';
import { TelosWorkError, TelosWorkStore } from './telos-work-store.js';
import { TelosItemStore } from './telos-item-store.js';
import { resolveTelosWorkRoleContext } from './telos-work-role-context.js';
import type { createTelosWorkRoleHost } from './telos-work-role-host.js';
import {
  SessionLaunchError,
  type SessionLaunchStore,
  type RetainedSessionLaunch,
} from './session-launch-store.js';
import type {
  SessionLaunchAuthority,
  TelosSessionAssignmentReceipt,
  TelosSessionLaunchPort,
} from './session-launch-service.js';
import { TelosSessionProposalRefusal } from './telos-session-proposal-refusal.js';

export interface TelosSessionLaunchDependencies {
  store: SessionLaunchStore;
  events: EventStore;
  workspaces?(): RepositoryWorkspaces;
  dbPath(): string;
  ordinaryConversation(id: string): boolean;
  sourceConversation(id: string): boolean;
  roleHost(authority: SessionLaunchAuthority): ReturnType<typeof createTelosWorkRoleHost>;
  /** `adoption` qualifies an existing chat's retained settings on its own
   * engine (Codex or Claude); creation qualifies only startable children. */
  qualify(
    configuration: SessionLaunchConfig,
    authority: SessionLaunchAuthority,
    options?: { adoption: boolean },
  ): Promise<void>;
  /** Proposal-time idle check; approval rechecks under the adoption hold. */
  adoption?: Pick<TelosAdoptionRuntime, 'assertQuiescent'>;
  prepareSettings(
    configuration: SessionLaunchConfig,
    authority: SessionLaunchAuthority,
  ): Promise<OrdinaryWorkspaceSettings>;
}

/** Agent proposal + operator-reviewed creation, composed over the canonical
 * role journal. No transcript, provider, adoption or execution port is exposed. */
export function createTelosSessionLaunchHost(deps: TelosSessionLaunchDependencies) {
  const usingWork = <T>(action: (work: TelosWorkStore) => T): T => {
    // These are denial/read fences, including inside the role owner's writer
    // transaction. Never acquire a second schema writer from its callback.
    const work = TelosWorkStore.openReadOnly(deps.dbPath(), {
      ordinaryConversation: deps.ordinaryConversation,
      sourceConversation: deps.sourceConversation,
    });
    try {
      return action(work);
    } catch (error) {
      if (error instanceof TelosWorkError)
        throw new SessionLaunchError(error.message, error.code === 'unauthorized' ? 403 : 409, {
          cause: error,
        });
      throw error;
    } finally {
      work.close();
    }
  };
  const actor = (authority: SessionLaunchAuthority) => ({
    kind: 'operator' as const,
    id: authority.authSessionId,
  });
  /** Named adoption refusals reach the proposing agent as review errors. */
  const observeAdoption = (conversationId: string, authority: SessionLaunchAuthority) => {
    if (!deps.workspaces) throw new SessionLaunchError('Existing-chat adoption is unavailable.');
    try {
      return observeTelosAdoptionTarget(
        deps.events,
        deps.workspaces(),
        conversationId,
        authority.authSessionId,
      );
    } catch (error) {
      if (error instanceof TelosWorkError)
        throw new SessionLaunchError(error.message, 409, { cause: error });
      throw error;
    }
  };
  const current = (authority: SessionLaunchAuthority) => {
    authority.signal.throwIfAborted();
    authority.assertCurrent();
  };
  const sourceScope = (sourceSessionId: string, itemId: string, replaceOwner = false) =>
    usingWork((work) => {
      if (replaceOwner) return work.sessionReplacementScope(sourceSessionId, itemId);
      const scope = work.sessionCreationScope(sourceSessionId, itemId);
      const meta = deps.events.getSession(sourceSessionId);
      const context = resolveTelosWorkRoleContext(
        deps.events,
        sourceSessionId,
        meta?.accountBinding ?? undefined,
      );
      if (!context || context.role !== 'lead' || context.itemId !== scope.parentItemId)
        throw new SessionLaunchError(
          'The originating chat must retain the current assigned parent lead role.',
          403,
        );
      return scope;
    });
  const retained = (record: RetainedSessionLaunch, authority: SessionLaunchAuthority) =>
    usingWork((work) => work.ordinaryRoleSetupForHost(record.proposalId, actor(authority)));
  const assertScope = (record: RetainedSessionLaunch, authority: SessionLaunchAuthority) => {
    current(authority);
    if (!record.telos || !record.telosReview || record.telosReviewOwner !== authority.authSessionId)
      throw new SessionLaunchError('The original authenticated work review is required.', 403);
    // Completed canonical receipts are historical facts, not a new delegation.
    if (retained(record, authority)?.receipt) return;
    const { sourceSnapshotIds, artifactRefs, ...expected } = record.telos;
    delete expected.adoption;
    if (
      !isDeepStrictEqual(
        sourceScope(record.sourceSessionId, record.telos.itemId, Boolean(record.telos.replacement)),
        expected,
      )
    )
      throw new SessionLaunchError(
        'Work or originating lead assignment changed. Review the selected work again.',
      );
    if (
      !isDeepStrictEqual(
        sourceSnapshotIds,
        record.telosReview.selection.sources.map((source) => source.snapshotId),
      ) ||
      !isDeepStrictEqual(artifactRefs, record.telosReview.selection.artifacts)
    )
      throw new SessionLaunchError('Original reviewed work sources required.');
  };
  const request = (
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
    raw: unknown,
  ) => ({
    actor: actor(authority),
    raw,
    signal: authority.signal,
    assertAuthorized: () => assertScope(record, authority),
  });
  async function inspect(
    record: RetainedSessionLaunch,
    authority: SessionLaunchAuthority,
  ): Promise<TelosSessionAssignmentReceipt | { state: 'uncertain' | 'released' }> {
    current(authority);
    if (record.telosReviewOwner !== authority.authSessionId)
      throw new SessionLaunchError('Original review owner required.', 403);
    if (retained(record, authority)?.released) {
      const released = retained(record, authority)!;
      if (!record.telosSetup || !isDeepStrictEqual(released.setup.input, record.telosSetup.input))
        throw new SessionLaunchError('Original released role operation changed.');
      const transition = deps.events.contextTransitions.read(released.setup.allocationOperationId);
      if (released.setup.input.adoption && transition?.phase === 'held')
        await host.release!(record, authority);
      else if (released.setup.input.adoption && transition && transition.outcome !== 'aborted')
        throw new SessionLaunchError('Original release outcome changed.');
      return { state: 'released' };
    }
    assertScope(record, authority);
    const operation = retained(record, authority);
    if (!operation?.receipt) return { state: 'uncertain' };
    const input = operation.setup.input;
    if (!record.telosSetup || !isDeepStrictEqual(input, record.telosSetup.input))
      throw new SessionLaunchError('Original retained role operation changed.');
    if (input.adoption) {
      // Assignment and admission release have separate durable receipts. Recover
      // the original owner before presenting an assignment as usable.
      const original = deps.events.contextTransitions.read(operation.setup.allocationOperationId);
      if (!original || original.phase === 'held')
        await deps
          .roleHost(authority)
          .setupReviewedOrdinary(request(record, authority, record.telosSetup));
      if (!deps.events.contextTransitions.hasRetirement(telosAdoptionTransition(operation.setup)))
        throw new SessionLaunchError('Original adoption retirement receipt is unavailable.');
      const transition = deps.events.contextTransitions.read(operation.setup.allocationOperationId);
      if (transition?.phase !== 'released' || transition.outcome !== 'committed')
        throw new SessionLaunchError('Original adoption admission release remains unconfirmed.');
    }
    const assigned = operation.receipt.work.assignments.find((a) => a.role === input.role);
    const childSessionId = assigned?.conversation.conversationId;
    const session = childSessionId ? deps.events.getSession(childSessionId) : undefined;
    const repositoryAdoption = input.adoption?.workspaceKind === 'repository';
    // An adopted Claude chat retains its repository task; it never had an
    // ordinary preparation. Its retained workspace identity is the evidence.
    const preparation = repositoryAdoption
      ? session?.repositoryWorkspaceId === input.adoption!.workspaceId
        ? { sessionId: session.sessionId }
        : undefined
      : deps.events.getOrdinaryWorkspaceSessionPreparation(
          input.adoption
            ? deps.workspaces!().getOrdinaryWorkspace(input.adoption.workspaceId)
                .allocationOperationId
            : operation.setup.allocationOperationId,
        );
    const context = childSessionId
      ? resolveTelosWorkRoleContext(
          deps.events,
          childSessionId,
          session?.accountBinding ?? undefined,
        )
      : undefined;
    if (
      !assigned ||
      !childSessionId ||
      !preparation ||
      preparation.sessionId !== childSessionId ||
      (childSessionId === record.sourceSessionId && !record.telos?.replacement) ||
      !deps.ordinaryConversation(childSessionId) ||
      // Adoption retains the reviewed latest admitted settings in the canonical
      // role intent. Allocation settings predate legitimate later selections.
      // Creation still requires its exact original allocation selection.
      (!input.adoption &&
        !('settings' in preparation && isDeepStrictEqual(preparation.settings, input.settings))) ||
      !isDeepStrictEqual(context, input.contextSelection)
    )
      throw new SessionLaunchError(
        'Original assigned session custody is unavailable. Recover this role operation.',
      );
    const selection = await deps.roleHost(authority).context(
      request(record, authority, {
        itemId: input.itemId,
        role: input.role,
        sourceSnapshotIds: input.contextSelection.sources.map((s) => s.snapshotId),
        artifactRefs: input.contextSelection.artifacts,
      }),
    );
    if (
      !isDeepStrictEqual(selection.sources, input.contextSelection.sources) ||
      !isDeepStrictEqual(selection.artifacts, input.contextSelection.artifacts)
    )
      throw new SessionLaunchError('Retained role material is unavailable.');
    current(authority);
    return {
      state: 'assigned',
      childSessionId,
      preparationId:
        input.settings.workspace.kind === 'ordinary'
          ? input.settings.workspace.preparationId
          : input.settings.workspace.workspaceId,
      itemId: input.itemId,
      role: assigned.role,
      assignmentRevision: assigned.revision,
      creationExecution: 'not_started',
    };
  }
  const host: TelosSessionLaunchPort = {
    async release(record, authority) {
      current(authority);
      if (
        !record.telos ||
        !record.telosSetup ||
        record.telosReviewOwner !== authority.authSessionId ||
        !deps.workspaces
      )
        throw new SessionLaunchError('Original create-only review and allocation owners required.');
      const work = new TelosWorkStore(deps.dbPath(), {
        ordinaryConversation: deps.ordinaryConversation,
        sourceConversation: deps.sourceConversation,
      });
      try {
        const original = work.ordinaryRoleSetupForHost(record.proposalId, actor(authority));
        if (
          !original ||
          original.receipt ||
          !isDeepStrictEqual(original.setup.input, record.telosSetup.input)
        )
          throw new SessionLaunchError(
            'Original unfinished reservation required; recover any existing assignment.',
          );
        if (original.setup.input.adoption) {
          const selected = original.setup.input.adoption;
          const transition = telosAdoptionTransition(original.setup);
          const unapplied = (): undefined => {
            current(authority);
            if (
              observeAdoption(selected.conversationId, authority).custodyHash !==
              selected.custodyHash
            )
              throw new SessionLaunchError(
                'Original adoption custody changed; retain the hold for reconciliation.',
              );
            work.assertConversationAvailableForAdoption(selected.conversationId);
            deps.events.assertOrdinaryContextQuiescent(selected.conversationId);
            if (
              deps.events
                .getOrdinaryContributorContextEvents(selected.conversationId)
                .some((event) =>
                  ['contributor_guidance', 'telos_work_role_context'].includes(event.type),
                )
            )
              throw new SessionLaunchError(
                'Role context was retained; recover the original adoption.',
              );
            if (
              deps.events.contextTransitions.read(transition.operationId) &&
              !deps.events.contextTransitions.hasRetirement(transition)
            )
              throw new SessionLaunchError(
                'Original retirement is unconfirmed; retain the hold and recover its owner.',
              );
          };
          deps.events.contextTransitions.withAdmissionLock(() => {
            work.releaseAbsentOrdinaryRoleSetup(original.setup, actor(authority), unapplied);
            if (deps.events.contextTransitions.read(transition.operationId))
              deps.events.contextTransitions.release(transition, 'aborted', unapplied);
          });
          return;
        }
        const absent = () => {
          current(authority);
          if (
            deps.events.getOrdinaryWorkspaceSessionPreparation(original.setup.allocationOperationId)
          )
            throw new SessionLaunchError('Original session allocation exists; recover it.');
        };
        deps.events.contextTransitions.withAdmissionLock(() => {
          deps.workspaces!().releaseAbsentOrdinaryAllocation(
            original.setup.allocationOperationId,
            absent,
          );
          work.releaseAbsentOrdinaryRoleSetup(original.setup, actor(authority), absent);
        });
      } finally {
        work.close();
      }
    },
    async validate(record, edits, authority) {
      assertScope(record, authority);
      if (record.telos?.adoption) {
        const selected = record.telos.adoption;
        const current = observeAdoption(selected.conversationId, authority);
        if (
          current.custodyHash !== selected.custodyHash ||
          current.workspaceKind !== selected.workspaceKind ||
          !isDeepStrictEqual(edits.configuration, record.configuration)
        )
          throw new SessionLaunchError(
            'Existing-chat settings or custody changed. Review the original request; settings cannot be replaced during adoption.',
          );
      }
      if (edits.configuration.extraTools.length)
        throw new SessionLaunchError(
          'Select tools through the child agent profile. Additional launch tools are not supported by reviewed Telos role setup.',
        );
      await deps.qualify(edits.configuration, authority, {
        adoption: Boolean(record.telos?.adoption),
      });
      assertScope(record, authority);
      if (!retained(record, authority)?.receipt) {
        const reviewed = record.telosReview!;
        const selection = await deps.roleHost(authority).context(
          request(record, authority, {
            itemId: record.telos!.itemId,
            role: record.telos!.role,
            sourceSnapshotIds: record.telos!.sourceSnapshotIds,
            artifactRefs: record.telos!.artifactRefs,
          }),
        );
        if (!isDeepStrictEqual(selection, reviewed.selection))
          throw new SessionLaunchError(
            'Reviewed work context changed. Review the selected work again.',
          );
      }
      assertScope(record, authority);
    },
    async create(record, authority) {
      await host.validate(record, record, authority);
      let setup = deps.store.get(record.proposalId, 'user').telosSetup;
      if (!setup) {
        const settings = record.telos?.adoption
          ? telosAdoptionSettings(deps.events, record.telos.adoption.conversationId)
          : await deps.prepareSettings(record.configuration, authority);
        if (!settings) throw new SessionLaunchError('Original existing-chat settings unavailable.');
        assertScope(record, authority);
        setup = deps.store.retainTelosSetup(record.proposalId, 'user', {
          version: 2,
          presentationRef: record.telosReview!.presentationRef,
          input: {
            version: 2,
            requestId: record.proposalId,
            itemId: record.telos!.itemId,
            role: record.telos!.role,
            expectedRevision: record.telos!.expectedRevision,
            expectedAssignmentRevision: record.telos!.replacement?.assignmentRevision ?? 0,
            ...(record.telos!.replacement
              ? { replacement: record.telos!.replacement }
              : { createOnly: true as const }),
            ...(record.telos?.adoption
              ? { adoption: (({ title: _title, ...selected }) => selected)(record.telos.adoption) }
              : {}),
            settings,
            contextSelection: record.telosReview!.selection,
          },
        });
      }
      const receipt: TelosWorkCommandReceipt = await deps
        .roleHost(authority)
        .setupReviewedOrdinary(request(record, authority, setup));
      const stored = deps.store.get(record.proposalId, 'user');
      const assigned = await inspect(stored, authority);
      if (assigned.state !== 'assigned' || receipt.work.itemId !== record.telos!.itemId)
        throw new SessionLaunchError('The original role assignment is not confirmed.');
      // Naming a newly assigned chat changes no runtime, transcript or authority.
      const metadata = deps.events.getSession(assigned.childSessionId);
      if (!record.telos?.adoption && !metadata?.summary) {
        deps.events.upsertSession({ sessionId: assigned.childSessionId, summary: record.title });
        deps.events.markManuallyRenamed(assigned.childSessionId);
      }
      return assigned;
    },
    inspect,
  };
  return {
    ...host,
    async propose(sourceSessionId: string, raw: unknown, authority: SessionLaunchAuthority) {
      const input = TelosCreateSessionInputSchema.parse(raw);
      let preflight: ReturnType<typeof proposalPreflight>;
      try {
        preflight = proposalPreflight(sourceSessionId, input, authority);
      } catch (error) {
        // These checks only read: no presentation or proposal exists yet.
        throw TelosSessionProposalRefusal.from(error);
      }
      const { adoption, configuration, itemRevision, scope } = preflight;
      const assertAuthorized = () => {
        current(authority);
        if (
          canonicalRevision(input.itemId, authority) !== itemRevision ||
          !isDeepStrictEqual(sourceScope(sourceSessionId, input.itemId, input.replaceOwner), scope)
        )
          throw new SessionLaunchError(
            'The selected work or its assigned lead changed during review.',
          );
      };
      const telosReview = await deps.roleHost(authority).review({
        actor: actor(authority),
        signal: authority.signal,
        assertAuthorized,
        raw: {
          itemId: scope.itemId,
          role: scope.role,
          sourceSnapshotIds: input.sourceSnapshotIds,
          artifactRefs: input.artifactRefs,
        },
      });
      assertAuthorized();
      return {
        telos: {
          ...scope,
          ...(adoption ? { adoption } : {}),
          sourceSnapshotIds: input.sourceSnapshotIds,
          artifactRefs: input.artifactRefs,
        },
        telosReview,
        telosReviewOwner: authority.authSessionId,
        ...(configuration ? { configuration } : {}),
      };
    },
  };
  function canonicalRevision(itemId: string, authority: SessionLaunchAuthority) {
    const items = new TelosItemStore(deps.dbPath(), { readOnly: true });
    try {
      return items.readGuarded(itemId, () => current(authority)).revision;
    } finally {
      items.close();
    }
  }
  /** Read-only proposal checks. A refusal here is definite and unstarted. */
  function proposalPreflight(
    sourceSessionId: string,
    input: ReturnType<typeof TelosCreateSessionInputSchema.parse>,
    authority: SessionLaunchAuthority,
  ) {
    current(authority);
    let adoption;
    let configuration: SessionLaunchConfig | undefined;
    if (input.existingConversationId) {
      if (
        (input.existingConversationId === sourceSessionId && !input.replaceOwner) ||
        input.overrides ||
        !deps.workspaces
      )
        throw new SessionLaunchError(
          'Select a distinct compatible existing chat with its retained settings; adoption cannot override configuration.',
        );
      const selected = observeAdoption(input.existingConversationId, authority);
      usingWork((work) => work.assertConversationAvailableForAdoption(selected.conversationId));
      // Advisory at proposal; approval rechecks under the adoption hold. A chat
      // proposing itself is necessarily mid-turn now, so only approval decides.
      try {
        if (selected.conversationId !== sourceSessionId)
          deps.adoption?.assertQuiescent(selected.conversationId, input.requestId);
      } catch (error) {
        // Every refusal names its reason; an unexpected check failure stays
        // reachable as the named refusal's own cause.
        const refusal =
          error instanceof TelosAdoptionRefusal
            ? error
            : Object.assign(new TelosAdoptionRefusal('existing_chat_busy'), { cause: error });
        throw new SessionLaunchError(refusal.message, 409, { cause: refusal });
      }
      const settings = telosAdoptionSettings(deps.events, selected.conversationId);
      if (!settings) {
        const refusal = new TelosAdoptionRefusal('existing_chat_incompatible');
        throw new SessionLaunchError(refusal.message, 409, { cause: refusal });
      }
      adoption = {
        ...selected,
        title: deps.events.getSession(selected.conversationId)?.summary || 'Existing chat',
      };
      configuration = {
        version: 1,
        runtime: {
          version: 1,
          account: {
            accountId: settings.binding.account.accountId,
            model: settings.selection.model,
            reasoningEffort: settings.selection.thinking,
          },
          accountReference: settings.binding.account,
          agentProfile: settings.selection.agent,
          execution: { location: 'local', targetId: settings.binding.execution.targetId },
        },
        mode: settings.selection.permission.mode,
        isolation: true,
        repositoryWorkspaceId: null,
        contextBlocks: [],
        extraTools: [],
      };
    }
    const itemRevision = canonicalRevision(input.itemId, authority);
    const scope = sourceScope(sourceSessionId, input.itemId, input.replaceOwner);
    // TelosManageItem returns the canonical brief token. Retain the separate
    // relationship token internally; older scoped callers remain valid.
    if (
      itemRevision !== input.expectedRevision &&
      scope.expectedRevision !== input.expectedRevision
    )
      throw new SessionLaunchError(
        'Work revision changed. Read the selected work before proposing its session.',
      );
    return { adoption, configuration, itemRevision, scope };
  }
}
