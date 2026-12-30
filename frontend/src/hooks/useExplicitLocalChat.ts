import { resolveRuntimeTarget } from '../lib/chat-runtime-route';
import { z } from 'zod';
import {
  getDefaultAccountModel,
  visibleAccountModelSelection,
  getDefaultAccountReference,
  rememberDefaultAccountReference,
} from '../lib/account-preference';
import type { AccountSelection } from '../types/account-selection';
import { ChatRuntimeDraftContext } from './chat-runtime-draft-context';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  SessionRuntimeBindingSchema,
  isOrdinaryCodexWorkspaceBinding,
  OrdinaryWorkspaceFirstCommandSchema,
  LocalCodexFirstCommandSchema,
  AgentLibraryVersionSchema,
  DEFAULT_MITZO_PROFILE_ID,
  DEFAULT_MITZO_PROFILE_REVISION,
  AgentContextSnapshotSchema,
  type AgentLibraryVersion,
  type AgentContextSnapshot,
  NativeContinuationConstraintSchema,
  type NativeContinuationConstraint,
  type SessionRuntimeBinding,
} from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { reportReadFailure, type ReadFailureStage } from '../lib/client-diagnostics';

/** A settings read the hook itself refused, with the step that refused it. */
class MetadataReadError extends Error {
  constructor(
    readonly stage: 'http' | 'identity' | 'network',
    readonly httpStatus?: number,
    cause?: unknown,
  ) {
    super(
      stage === 'http'
        ? `Metadata unavailable (${httpStatus})`
        : stage === 'network'
          ? 'Metadata request failed'
          : 'Ordinary conversation identity unavailable',
      { cause },
    );
    this.name = 'MetadataReadError';
  }
}

/** The settings were read and refused, so reading them again cannot succeed. */
const isIdentityMismatch = (cause: unknown) =>
  cause instanceof MetadataReadError && cause.stage === 'identity';

/** Classify a failed settings read without its values: identifiers, response
 * fields and messages stay on the device. */
function metadataReadFailure(cause: unknown) {
  // A tagged request failure reports the class of its original error.
  const origin =
    cause instanceof MetadataReadError && cause.stage === 'network' ? cause.cause : cause;
  // DOMException (the deadline's TimeoutError) is not an Error subclass in
  // every runtime: read its name directly.
  const name = (origin as { name?: unknown } | null | undefined)?.name;
  const errorName = typeof name === 'string' && /^[\w$.]{1,64}$/.test(name) ? name : 'UnknownError';
  let stage: ReadFailureStage = 'unknown';
  if (cause instanceof MetadataReadError) stage = cause.stage;
  else if (cause instanceof z.ZodError) stage = 'schema';
  else if (errorName === 'TimeoutError') stage = 'timeout';
  return {
    read: 'session_metadata',
    code: 'runtime_session_metadata_unavailable',
    stage,
    errorName,
    ...(cause instanceof MetadataReadError && cause.httpStatus !== undefined
      ? { httpStatus: cause.httpStatus }
      : {}),
    ...(cause instanceof z.ZodError
      ? {
          issues: cause.issues.slice(0, 10).map((issue) => ({
            code: String(issue.code).slice(0, 120),
            path: issue.path.map(String).join('.').slice(0, 120),
          })),
        }
      : {}),
  };
}
import {
  nextSessionStartupReadDelay,
  sessionStartupReadWindow,
} from '../lib/session-startup-reads';
import {
  ExplicitLocalInventorySchema,
  normalizeLocalInventory,
  type ExplicitLocalInventory,
} from '../lib/explicit-local-chat';
import {
  createChatRuntimeSelection,
  ChatRuntimeSelectionSchema,
  replaceChatRuntimeSelection,
  chatAgentProfileFromSearch,
  retainChatRuntimeSelection,
  evaluateChatRuntimeSelection,
  type ChatRuntimeSelection,
} from '../lib/chat-runtime-selection';

const RUNTIME_READ_TIMEOUT_MS = 15_000;

/** Public display identity only; source and admission retain the repository owner. */
const RepositoryContextSchema = z.strictObject({
  workspaceId: z.string().regex(/^\S{1,200}$/),
  repository: z
    .string()
    .max(201)
    .regex(/^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?\/[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/)
    .refine((value) => !value.includes('..')),
});
/** Shared draft intent. Configuration never establishes owning admission. */
export function useExplicitLocalChat(
  draftId: string,
  saved: ChatRuntimeSelection | null | undefined,
  sessionId: string | null,
  enabled: boolean,
  search = '',
  savedAccount?: AccountSelection | null,
  workspaceRevision?: string | null,
  onEdit?: () => void,
) {
  const retained = useContext(ChatRuntimeDraftContext);
  const seed = useCallback(() => {
    // Defaults retain editable intent and its last observed public identity.
    // Saved runtime intent (including an empty account) and session metadata win.
    const preferred = ChatRuntimeSelectionSchema.safeParse({
      ...createChatRuntimeSelection(),
      agentProfile: sessionId
        ? null
        : {
            kind: 'builtin',
            profileId: DEFAULT_MITZO_PROFILE_ID,
            revision: DEFAULT_MITZO_PROFILE_REVISION,
          },
      account: sessionId
        ? null
        : savedAccount === undefined
          ? visibleAccountModelSelection(getDefaultAccountModel())
          : savedAccount,
    });
    const reference = sessionId || savedAccount !== undefined ? null : getDefaultAccountReference();
    const preferredIntent = preferred.success ? preferred.data : createChatRuntimeSelection();
    const initial = saved ?? {
      ...preferredIntent,
      accountReference:
        reference?.accountId === preferredIntent.account?.accountId ? reference : null,
    };
    const params = new URLSearchParams(search);
    const requested =
      params.has('agentProfile') || params.has('profileRevision') || params.has('agentProfileKind');
    return requested
      ? retainChatRuntimeSelection(initial, initial.account, chatAgentProfileFromSearch(search))!
      : initial;
  }, [saved, savedAccount, search, sessionId]);
  const preferenceScope = useRef({ draftId, fresh: !saved && savedAccount === undefined });
  if (preferenceScope.current.draftId !== draftId)
    preferenceScope.current = { draftId, fresh: !saved && savedAccount === undefined };
  const [choice, setChoice] = useState(() => ({ draftId, intent: seed() }));
  const edits = useRef({ draftId, edited: false, saved });
  if (edits.current.draftId !== draftId) edits.current = { draftId, edited: false, saved };
  const intent = retained?.selection ?? (choice.draftId === draftId ? choice.intent : seed());
  const latestIntent = useRef(intent);
  latestIntent.current = intent;
  const latestRetained = useRef(retained);
  latestRetained.current = retained;
  const previousProfileSearch = useRef({ draftId, search });
  useEffect(() => {
    const previous = previousProfileSearch.current;
    previousProfileSearch.current = { draftId, search };
    if (sessionId || previous.draftId !== draftId) return;
    const oldParams = new URLSearchParams(previous.search);
    const params = new URLSearchParams(search);
    if (
      !['agentProfile', 'profileRevision', 'agentProfileKind'].some(
        (key) => oldParams.get(key) !== params.get(key),
      )
    )
      return;
    const agentProfile = chatAgentProfileFromSearch(search);
    // Saving the implicit selection into a draft URL is a projection of the
    // reviewed intent. Only a different profile invalidates that review.
    if (
      agentProfile?.profileId === intent.agentProfile?.profileId &&
      agentProfile?.revision === intent.agentProfile?.revision &&
      agentProfile?.kind === intent.agentProfile?.kind
    )
      return;
    const next = {
      ...intent,
      agentProfile,
      capabilityRevision: null,
    };
    setChoice({ draftId, intent: next });
    retained?.update(next);
  }, [draftId, sessionId, search, intent, retained]);

  const [inventory, setInventory] = useState<ExplicitLocalInventory | null>(null);
  useEffect(() => {
    // Defaults can arrive after the fresh draft's inventory. Hydrate that first
    // seed once; rereading a retained draft cannot renew its capability review.
    if (sessionId || !saved || !inventory || edits.current.edited || edits.current.saved) return;
    edits.current.saved = saved;
    const hydrated = { ...seed(), capabilityRevision: inventory.capabilityRevision };
    setChoice({ draftId, intent: hydrated });
    latestRetained.current?.update(hydrated, 'hydrate');
  }, [saved, sessionId, draftId, seed, inventory]);
  const [enrollment, setEnrollment] = useState<'loading' | 'off' | 'on' | 'unknown'>('loading');
  const [attempt, setAttempt] = useState(0);
  const modelRefresh = useRef<{
    accountId: string;
    attempt: number;
    draftId: string;
    sessionId: string | null;
  } | null>(null);
  const metadataReadStarted = useRef(false);
  const metadataStartup = useRef(sessionStartupReadWindow(sessionId));
  const [metadataStartupProbe, setMetadataStartupProbe] = useState(0);
  const [error, setError] = useState('');
  const [metaFailure, setMetaFailure] = useState<{
    sessionId: string;
    message: string;
    cause: unknown;
  } | null>(null);
  const [metadataLoadingForSession, setMetadataLoadingForSession] = useState<string | null>(null);
  const [meta, setMeta] = useState<{
    sessionId: string;
    workspaceRevision?: string | null;
    binding: SessionRuntimeBinding | null;
    firstCommand: boolean;
    preparedFirst: boolean;
    modelSettingsReadOnlyReason?: string;
    ordinaryWorkspaceId?: string;
    reason?: string;
    intent: ChatRuntimeSelection | null;
    repositoryWorkspaceId?: string;
    cwd?: string;
    repositoryContext?: z.infer<typeof RepositoryContextSchema>;
    mode?: 'ask' | 'agent' | 'auto';
    agentProfile?: AgentLibraryVersion;
    agentContext?: AgentContextSnapshot;
    nativeConstraint?: NativeContinuationConstraint;
    /** Unvalidated Tool Library degradation; ToolLibraryStatus parses it. */
    toolLibrary?: unknown;
    /** Unvalidated reduced-context status; StartupContextStatus parses it. */
    startupContext?: unknown;
  } | null>(null);
  const currentMeta =
    meta?.sessionId === sessionId && meta.workspaceRevision === workspaceRevision ? meta : null;
  const modelReference = sessionId ? currentMeta?.binding?.account : intent.accountReference;
  const modelAccountRef = useRef(modelReference?.accountId);
  modelAccountRef.current = modelReference?.accountId;
  const claudeModelAccount =
    modelReference?.provider === 'anthropic-claude' ? modelReference.accountId : null;
  const scope = useRef({ draftId, sessionId });
  scope.current = { draftId, sessionId };
  useEffect(() => {
    if (!enabled && !sessionId) {
      setEnrollment('off');
      return;
    }
    const controller = new AbortController();
    const fail = () => {
      setError('Execution choices are unavailable. Refresh to retry.');
      setEnrollment('unknown');
      setInventory(null);
    };
    const timeout = setTimeout(() => {
      fail();
      controller.abort();
    }, RUNTIME_READ_TIMEOUT_MS);
    setError('');
    void Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted();
        const requestedRefresh = modelRefresh.current;
        // Retire dispatched or abandoned actions without aborting this request.
        if (requestedRefresh && requestedRefresh.attempt <= attempt) modelRefresh.current = null;
        const forcedAccount =
          requestedRefresh?.attempt === attempt &&
          requestedRefresh.draftId === draftId &&
          requestedRefresh.sessionId === sessionId &&
          requestedRefresh.accountId ===
            (sessionId ? modelAccountRef.current : latestIntent.current.account?.accountId)
            ? requestedRefresh.accountId
            : null;
        const capabilityUrl =
          '/api/chat/runtime/capabilities?workspaceDefaults=1' +
          (sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '') +
          (forcedAccount
            ? `&modelAccount=${encodeURIComponent(forcedAccount)}&refreshModels=1`
            : claudeModelAccount
              ? `&modelAccount=${encodeURIComponent(claudeModelAccount)}`
              : '');
        const response = await apiFetch(capabilityUrl, {
          signal: controller.signal,
        });
        return response.status === 404
          ? apiFetch('/api/chat/local-codex/capabilities', { signal: controller.signal })
          : response;
      })
      .then(async (response) => {
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (response.status === 503 && body?.code === 'entry_disabled') {
          setEnrollment('off');
          setInventory(null);
          return;
        }
        if (!response.ok) throw Error('Execution choices are unavailable. Refresh to retry.');
        setEnrollment('on');
        const next = ExplicitLocalInventorySchema.parse(body);
        setInventory(next);
        const pendingIntent = latestIntent.current;
        // A fresh default is an instruction to use this exact account ID.
        // Resolve its first public identity once; retain saved identities and
        // legacy draft intent so refresh cannot adopt a changed billing route.
        const configured = next.accounts.find(
          (entry) => entry.account.accountId === pendingIntent.account?.accountId,
        );
        const pendingReference =
          pendingIntent.accountReference ??
          (preferenceScope.current.fresh ? (configured?.account ?? null) : null);
        if (!pendingIntent.accountReference && pendingReference)
          rememberDefaultAccountReference(pendingReference);
        const targetId =
          pendingIntent.account?.accountId && !pendingReference
            ? null
            : resolveRuntimeTarget({ ...pendingIntent, accountReference: pendingReference }, next);
        if (
          !scope.current.sessionId &&
          pendingIntent.capabilityRevision === null &&
          pendingIntent.execution.targetId === null &&
          (targetId !== null || (!pendingIntent.accountReference && pendingReference !== null))
        ) {
          const resolved = {
            ...pendingIntent,
            accountReference: pendingReference,
            execution: { ...pendingIntent.execution, targetId },
            capabilityRevision: next.capabilityRevision,
          };
          setChoice({ draftId: scope.current.draftId, intent: resolved });
          latestRetained.current?.update(resolved, 'hydrate');
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          console.warn('[mitzo] Runtime model inventory unavailable', {
            code: 'runtime_model_inventory_unavailable',
            stage: 'capability_read',
            errorType: cause instanceof Error ? cause.name : 'unknown',
          });
          fail();
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [draftId, enabled, sessionId, attempt, claudeModelAccount]);
  useEffect(() => {
    if (!sessionId) return;
    if (metadataStartup.current.conversationId !== sessionId)
      metadataStartup.current = sessionStartupReadWindow(sessionId);
    const shareMount = !metadataReadStarted.current;
    metadataReadStarted.current = true;
    setMetaFailure(null);
    setMetadataLoadingForSession(sessionId);
    const controller = new AbortController();
    let startupProbe: ReturnType<typeof setTimeout> | undefined;
    const fail = (cause: unknown) => {
      setMetaFailure({
        sessionId,
        message: isIdentityMismatch(cause)
          ? 'This version of Mitzo can’t continue this chat with its saved account and workspace. Its messages are kept. Update Mitzo or start a new chat.'
          : 'Conversation settings are unavailable. Retry to continue.',
        cause,
      });
      setMetadataLoadingForSession(null);
      const report = metadataReadFailure(cause);
      console.warn('[mitzo] Conversation settings unavailable', {
        ...report,
        sessionId,
      });
      // The device console is not observable from the server: send the step.
      reportReadFailure(report);
    };
    // Cover both response headers and the body. Abort alone may never settle a
    // suspended WebView fetch; publish the existing retry state at the deadline.
    const timeout = setTimeout(() => {
      fail(new DOMException('Conversation settings read timed out', 'TimeoutError'));
      controller.abort();
    }, RUNTIME_READ_TIMEOUT_MS);
    void Promise.resolve()
      .then(() =>
        apiFetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/meta`,
          {
            signal: controller.signal,
          },
          shareMount ? 'session-metadata-mount' : undefined,
        ).catch((cause: unknown) => {
          // Only the request itself is a network failure; a TypeError while
          // handling the body is a client defect and must not be blamed on it.
          throw cause instanceof TypeError
            ? new MetadataReadError('network', undefined, cause)
            : cause;
        }),
      )
      .then(async (response) => {
        if (controller.signal.aborted || scope.current.sessionId !== sessionId) return;
        // A chat selected while it starts has no session row yet. Stay loading
        // and re-read instead of reporting unavailable settings.
        const startupDelay = nextSessionStartupReadDelay(
          metadataStartup.current,
          sessionId,
          response.status,
        );
        if (startupDelay !== null) {
          clearTimeout(timeout);
          startupProbe = setTimeout(
            () => setMetadataStartupProbe((value) => value + 1),
            startupDelay,
          );
          return;
        }
        if (!response.ok) throw new MetadataReadError('http', response.status);
        const body = await response.json();
        if (controller.signal.aborted || scope.current.sessionId !== sessionId) return;
        metadataStartup.current.settled = true;
        const parsed =
          body.runtimeBinding == null
            ? null
            : SessionRuntimeBindingSchema.parse(body.runtimeBinding);
        const ordinaryWorkspaceId =
          body.ordinaryWorkspaceId == null
            ? undefined
            : OrdinaryWorkspaceFirstCommandSchema.shape.workspace.shape.workspaceId.parse(
                body.ordinaryWorkspaceId,
              );
        const preparedFirst = body.runtimeCommandScope === 'prepared-first-command';
        const preparedRepository =
          preparedFirst &&
          ordinaryWorkspaceId === undefined &&
          body.repositoryWorkspaceId !== undefined &&
          LocalCodexFirstCommandSchema.shape.repositoryWorkspaceId.safeParse(
            body.repositoryWorkspaceId,
          ).success;
        // Ordinary workspaces use the server's own route rule. The server reports
        // a prepared repository only for a Local Mac ChatGPT account.
        const identityAccepted =
          ordinaryWorkspaceId !== undefined
            ? body.repositoryWorkspaceId == null &&
              parsed !== null &&
              isOrdinaryCodexWorkspaceBinding(parsed)
            : !preparedFirst ||
              (preparedRepository &&
                parsed?.version === 2 &&
                parsed.harness.implementation === 'codex' &&
                parsed.execution.location === 'local' &&
                parsed.account.provider === 'openai-codex');
        if (!identityAccepted) throw new MetadataReadError('identity');
        const repository = RepositoryContextSchema.safeParse(body.repositoryContext);
        setMeta({
          sessionId,
          workspaceRevision,
          ordinaryWorkspaceId,
          preparedFirst,
          modelSettingsReadOnlyReason: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .parse(body.modelSettingsReadOnlyReason),
          binding: parsed,
          ...(parsed?.harness.implementation === 'gemini'
            ? {
                nativeConstraint: NativeContinuationConstraintSchema.parse(
                  body.runtimeNativeConstraint,
                ),
              }
            : {}),
          firstCommand:
            body.runtimeCommandScope === 'first-command-only' ||
            (!!parsed && body.runtimeCommandScope !== 'conversation'),
          reason:
            typeof body.runtimeCommandReason === 'string' && body.runtimeCommandReason.length <= 200
              ? body.runtimeCommandReason
              : undefined,
          intent:
            parsed && (body.modelSelection?.model ?? body.accountBinding?.model)
              ? ChatRuntimeSelectionSchema.parse({
                  version: 1,
                  account: {
                    accountId: parsed.account.accountId,
                    model: body.modelSelection?.model ?? body.accountBinding?.model,
                    reasoningEffort: body.modelSelection?.reasoningEffort ?? null,
                  },
                  accountReference: parsed.account,
                  agentProfile: body.agentProfile
                    ? {
                        profileId: body.agentProfile.profileId,
                        revision: body.agentProfile.revision,
                        ...(body.agentProfile.kind ? { kind: body.agentProfile.kind } : {}),
                      }
                    : null,
                  execution: {
                    location: parsed.execution.location,
                    targetId: parsed.version === 2 ? parsed.execution.targetId : null,
                  },
                  capabilityRevision: null,
                })
              : null,
          agentProfile:
            parsed && body.agentProfile
              ? AgentLibraryVersionSchema.parse(body.agentProfile)
              : undefined,
          agentContext:
            parsed && body.agentContext
              ? AgentContextSnapshotSchema.parse(body.agentContext)
              : undefined,
          repositoryWorkspaceId: body.repositoryWorkspaceId,
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          repositoryContext:
            body.sessionId === sessionId &&
            repository.success &&
            repository.data.workspaceId === body.repositoryWorkspaceId
              ? repository.data
              : undefined,
          mode: body.mode,
          toolLibrary: body.toolLibrary,
          startupContext: body.startupContext,
        });
        setMetadataLoadingForSession(null);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted && scope.current.sessionId === sessionId) fail(cause);
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      clearTimeout(startupProbe);
      controller.abort();
    };
  }, [sessionId, attempt, workspaceRevision, metadataStartupProbe]);
  const metadataError = metaFailure?.sessionId === sessionId ? metaFailure.message : undefined;
  const metadataUnavailable = !!sessionId && !!metadataError;
  const metadataMismatch = metadataUnavailable && isIdentityMismatch(metaFailure?.cause);
  const metadataPending =
    !!sessionId && (!currentMeta || metadataUnavailable || metadataLoadingForSession === sessionId);
  const bound = !!sessionId && !!currentMeta?.binding;
  const continuation =
    bound &&
    !currentMeta?.firstCommand &&
    ['codex', 'responses', 'claude-sdk', 'gemini'].includes(
      currentMeta?.binding?.harness.implementation ?? '',
    );
  const preparedFirst = bound && !!currentMeta?.preparedFirst && !metadataPending;
  const commandAvailable = !metadataPending && (preparedFirst || continuation);
  const [future, setFuture] = useState<{ sessionId: string; intent: ChatRuntimeSelection } | null>(
    null,
  );
  const retainedFuture =
    currentMeta?.intent &&
    retained?.selection &&
    replaceChatRuntimeSelection(currentMeta.intent, retained.selection, currentMeta.intent).accepted
      ? retained.selection
      : null;
  useEffect(() => {
    if (!sessionId || !currentMeta?.intent || !inventory || metadataPending) return;
    setFuture((previous) =>
      previous?.sessionId === sessionId
        ? previous.intent.capabilityRevision === inventory.capabilityRevision
          ? previous
          : {
              ...previous,
              intent: { ...previous.intent, capabilityRevision: inventory.capabilityRevision },
            }
        : {
            sessionId,
            intent: {
              ...(retainedFuture ?? currentMeta.intent!),
              capabilityRevision: inventory.capabilityRevision,
            },
          },
    );
  }, [sessionId, currentMeta, inventory, metadataPending, retainedFuture]);
  const selectedIntent =
    future?.sessionId === sessionId
      ? future.intent
      : bound && currentMeta?.intent
        ? currentMeta.intent
        : intent;
  const selectedLocal = selectedIntent.execution.location === 'local';
  // A preference alone must not enroll a server with runtime entry disabled.
  // Explicit/shared edits and saved runtime intent still retain their own route.
  const retainedExplicitIntent =
    selectedLocal ||
    !!saved ||
    !!selectedIntent.execution.targetId ||
    (!!selectedIntent.account &&
      ((!preferenceScope.current.fresh && !!selectedIntent.accountReference) ||
        !!retained?.selection));
  const visible =
    bound ||
    metadataUnavailable ||
    (!sessionId &&
      enabled &&
      (enrollment === 'on' || enrollment === 'unknown' || retainedExplicitIntent));
  const evaluation = evaluateChatRuntimeSelection(
    selectedIntent,
    inventory ? normalizeLocalInventory(inventory) : null,
  );
  const nativeMismatch =
    currentMeta?.nativeConstraint &&
    (selectedIntent.account?.model !== currentMeta.nativeConstraint.model ||
      (selectedIntent.account?.reasoningEffort ?? null) !== currentMeta.nativeConstraint.thinking);
  const reason = nativeMismatch
    ? currentMeta!.nativeConstraint!.reason
    : metadataPending
      ? (metadataError ?? 'Loading conversation settings…')
      : bound && !commandAvailable
        ? (currentMeta?.reason ??
          `This ${currentMeta?.binding?.execution.location === 'openshell' ? 'OpenShell' : 'Local'} conversation supports its first command only. Start a new chat for another command.`)
        : sessionId && !currentMeta
          ? (metadataError ?? 'Loading conversation settings…')
          : !visible
            ? enabled && !sessionId && enrollment === 'loading'
              ? 'Checking execution choices…'
              : undefined
            : enrollment !== 'on'
              ? error || 'Execution choices are unavailable. Refresh to retry.'
              : selectedIntent.account?.accountId && !selectedIntent.accountReference
                ? 'The selected account identity is unconfirmed. Choose the account again to confirm authentication and billing before sending.'
                : selectedIntent.execution.location === 'openshell' &&
                    inventory?.locations.some(
                      (entry) => entry.location === 'openshell' && entry.status === 'unavailable',
                    )
                  ? ((inventory &&
                      normalizeLocalInventory(inventory).locations.find(
                        (location) => location.location === 'openshell' && !location.available,
                      )?.reason) ??
                    evaluation.issues[0]?.message)
                  : !selectedIntent.agentProfile
                    ? 'Choose an agent to start.'
                    : selectedIntent.accountReference &&
                        inventory?.accounts.some(
                          (entry) =>
                            entry.account.accountId ===
                              selectedIntent.accountReference!.accountId &&
                            (entry.account.provider !== selectedIntent.accountReference!.provider ||
                              entry.account.profileRevision !==
                                selectedIntent.accountReference!.profileRevision),
                        )
                      ? inventory.accounts.find(
                          (entry) =>
                            entry.account.accountId === selectedIntent.accountReference!.accountId,
                        )?.account.provider !== selectedIntent.accountReference.provider
                        ? 'The selected account provider changed, which may change authentication or billing. Choose the account again before sending.'
                        : 'The selected account configuration changed. Choose the account again before sending.'
                      : evaluation.issues[0]?.message;
  const selectedAccountId = selectedIntent.account?.accountId;
  const accountNeedsConfirmation =
    !bound &&
    !!selectedAccountId &&
    !!inventory?.accounts.some((entry) => entry.account.accountId === selectedAccountId) &&
    !inventory.accounts.some(
      (entry) =>
        entry.account.accountId === selectedAccountId &&
        entry.account.accountId === selectedIntent.accountReference?.accountId &&
        entry.account.provider === selectedIntent.accountReference?.provider &&
        entry.account.profileRevision === selectedIntent.accountReference?.profileRevision,
    );
  const update = (next: ChatRuntimeSelection, explicitAccountChoice = false) => {
    edits.current.edited = true;
    onEdit?.();
    if (explicitAccountChoice) preferenceScope.current.fresh = false;
    const identityChanged =
      explicitAccountChoice ||
      next.account?.accountId !== selectedIntent.account?.accountId ||
      next.execution.location !== selectedIntent.execution.location;
    const matchingAccounts = inventory?.accounts.filter(
      (entry) => entry.account.accountId === next.account?.accountId,
    );
    // Only the Account action can accept a current public identity. Capability
    // review, environment/model edits and hydration cannot adopt unknown billing.
    const accountReference = !next.account?.accountId
      ? null
      : explicitAccountChoice
        ? matchingAccounts?.length === 1
          ? matchingAccounts[0].account
          : null
        : next.accountReference?.accountId === next.account.accountId
          ? next.accountReference
          : null;
    if (explicitAccountChoice && accountReference)
      rememberDefaultAccountReference(accountReference);
    const referenced = { ...next, accountReference };
    const reviewed = inventory
      ? {
          ...referenced,
          execution: {
            ...next.execution,
            targetId:
              identityChanged || next.execution.targetId === null
                ? next.account?.accountId && !accountReference
                  ? null
                  : resolveRuntimeTarget(referenced, inventory)
                : next.execution.targetId,
          },
          capabilityRevision: inventory.capabilityRevision,
        }
      : referenced;
    if (sessionId) {
      if (
        continuation &&
        currentMeta?.intent &&
        replaceChatRuntimeSelection(selectedIntent, reviewed, currentMeta.intent).accepted
      ) {
        setFuture({ sessionId, intent: reviewed });
        retained?.update(reviewed);
      }
      return;
    }
    setChoice({ draftId, intent: reviewed });
    retained?.update(reviewed);
  };
  const refresh = useCallback(() => setAttempt((value) => value + 1), []);
  return {
    intent: selectedIntent,
    inventory,
    continuation,
    preparedFirst,
    commandAvailable,
    ordinaryWorkspaceId: currentMeta?.ordinaryWorkspaceId,
    repositoryWorkspaceId: currentMeta?.repositoryWorkspaceId,
    cwd: metadataPending ? undefined : currentMeta?.cwd,
    repositoryContext: metadataPending ? undefined : currentMeta?.repositoryContext,
    agentProfile: currentMeta?.agentProfile,
    agentContext: currentMeta?.agentContext,
    mode: currentMeta?.mode,
    nativeConstraint: currentMeta?.nativeConstraint,
    toolLibrary: metadataPending ? undefined : currentMeta?.toolLibrary,
    startupContext: metadataPending ? undefined : currentMeta?.startupContext,
    accountNeedsConfirmation,
    visible,
    selectedLocal,
    bound,
    binding: currentMeta?.binding,
    reason,
    error,
    metadataUnavailable,
    metadataMismatch,
    modelSettingsReadOnlyReason: currentMeta?.modelSettingsReadOnlyReason,
    metadataPending,
    refresh,
    refreshModels: () => {
      const accountId = selectedIntent.account?.accountId;
      if (accountId) modelRefresh.current = { accountId, attempt: attempt + 1, draftId, sessionId };
      refresh();
    },
    update,
    review: () => {
      update({
        ...selectedIntent,
        execution: {
          ...selectedIntent.execution,
          targetId:
            selectedIntent.execution.targetId ?? resolveRuntimeTarget(selectedIntent, inventory),
        },
        capabilityRevision: inventory?.capabilityRevision ?? null,
      });
    },
  };
}
