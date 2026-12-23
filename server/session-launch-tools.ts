import {
  StartSessionInputSchema,
  TelosCreateSessionInputSchema,
  resolveSessionLaunchConfig,
  sessionLaunchHandoverUrl,
  DEFAULT_MITZO_PROFILE_ID,
  DEFAULT_MITZO_PROFILE_REVISION,
  type SessionLaunchConfig,
  type SessionLaunchReviewTarget,
  type StartSessionInput,
} from '@mitzo/protocol';
import type { AuthSession } from './auth.js';
import { createLogger } from './logger.js';
import {
  decideReviewerAutoStart,
  reviewerAutoStartRuntime,
  reviewerCardLapseMinutes,
  reviewerLaunchConfig,
  reviewerPrompt,
  type ReviewerAutoStartDecision,
} from './reviewer-auto-start.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { checkSkillPolicy, type ManagedSession, type SessionRegistry } from '@mitzo/harness';
import { captureAgentLibraryAuthorization } from './agent-library-transport.js';
import { agentToolAllowed } from './agent-tool-selection.js';
import { getSessionLaunches, type SessionLaunchController } from './session-launch-controller.js';
import type { ProfileToolCall } from './session-profile-tools.js';
import { sessionToolOperatorConnection } from './native-host-tool-operator.js';
import {
  publicSessionLaunchRecord,
  SessionLaunchError,
  type RetainedSessionLaunch,
} from './session-launch-store.js';
import {
  resolveSessionLaunchProposalRoute,
  sessionLaunchStartupBlocker,
  listSessionLaunchAccounts,
  type SessionLaunchScope,
} from './session-launch-runtime.js';
import type { SessionLaunchAuthority } from './session-launch-service.js';
import { isActiveSeatMember } from './seat-term-guard.js';
import {
  telosSessionLaunchDefinition,
  TelosSessionProposalResponseSchema,
} from './telos-session-launch-tool.js';

const log = createLogger('session-launch-tools');

/** SessionAccounts takes no input: it lists, it never selects or reserves. */
export const SessionAccountsInputSchema = z.strictObject({});

/** Read-only result for SessionAccounts (shared by the Claude SDK and Codex
 * routes). Public account identity only; listing grants nothing. */
export async function sessionAccountsResult() {
  const listed = await listSessionLaunchAccounts('session');
  return {
    ...listed,
    usage:
      'Pass an eligible entry to StartSession as overrides.runtime: account {accountId, model (one of models[].id), reasoningEffort (optional, one of reasoningEfforts)} plus accountReference exactly as listed. The operator can still change it in review.',
  };
}

export const sessionLaunchDefinitions = [
  {
    name: 'StartSession',
    description:
      'Propose a new ordinary Mitzo chat using saved defaults and optional overrides. Put the complete self-contained handover in prompt; do not rely on a temporary file path. The retained request provides handoverDownloadUrl for exact Markdown download, even before startup. The user reviews and edits configuration, title and handoff before Approve & start. A pending proposal has not allocated or started a chat. Reuse the exact requestId and arguments after uncertainty. Starts independent Local Mac Codex or Claude sessions, each on the engine New chat uses for that account; any other account returns startupBlocker at proposal and cannot be approved until a Codex or Claude account is chosen. Additional tools must already be exposed by the selected agent profile; selection grants no permissions. Unsupported account, context or workspace choices return startupBlocker and remain editable in review. To start on a specific account (for example a different model family for review), call SessionAccounts first and pass its accountId, model and runtime.accountReference. To propose a reviewer of a pull request, set review {repository, pullRequest}: an eligible seat worker gets a read-only cross-family reviewer started at once (the response autoStart says whether it started and why not), and a reviewer card that is cancelled, lapses or fails to start is reported back to this chat.',
    input_schema: z.toJSONSchema(StartSessionInputSchema),
  },
  {
    name: 'SessionAccounts',
    description:
      'List the accounts StartSession can start on this Mac: accountId, label, engine (codex or claude-sdk), runtime.accountReference {accountId, provider, profileRevision}, Local Mac hosts, permission modes, models with reasoning efforts, and whether each is eligible (with the reason if not). Read-only public identity: no credentials or endpoints, and listing reserves or grants nothing. unavailableEngines names an engine with its reason: engine_disabled (turned off on this host) or inventory_unavailable (on, but its inventory could not be read).',
    input_schema: z.toJSONSchema(SessionAccountsInputSchema),
  },
  telosSessionLaunchDefinition,
];

/** Shared native/SDK proposal owner. Its authority is captured by the verified
 * adapter; pending intent confers no workspace, role or execution permissions. */
export async function proposeTelosSession(
  controller: SessionLaunchController,
  sourceSessionId: string,
  raw: unknown,
  authority: SessionLaunchAuthority,
) {
  const input = TelosCreateSessionInputSchema.parse(raw);
  authority.assertCurrent();
  authority.signal.throwIfAborted();
  if (!controller.telos)
    throw new SessionLaunchError(
      'Telos session creation is unavailable on this controller. Do not substitute StartSession.',
    );
  const previous = controller.launches.store.forRequest(sourceSessionId, 'user', input.requestId);
  const selected = previous?.telos
    ? {
        telos: previous.telos,
        telosReview: previous.telosReview,
        telosReviewOwner: previous.telosReviewOwner,
        configuration: previous.configuration,
      }
    : await controller.telos.propose(sourceSessionId, input, authority);
  authority.assertCurrent();
  authority.signal.throwIfAborted();
  // Adoption keeps an existing chat's retained settings; only a new child's
  // agent-edited account or host is resolved as New chat would resolve it.
  // A retried request keeps its retained configuration; its route diagnostic
  // is recomputed so a retry cannot hide a blocker the first call reported.
  const route =
    selected.telos?.adoption || (!previous && selected.configuration)
      ? null
      : await proposedSessionLaunchConfig(
          controller,
          sourceSessionId,
          input.overrides,
          'telos',
          previous?.configuration,
        );
  authority.assertCurrent();
  authority.signal.throwIfAborted();
  const record = controller.launches.store.propose({
    ...input,
    ...selected,
    operatorId: 'user',
    sourceSessionId,
    originalInput: input,
    configuration: previous?.configuration ?? route?.configuration ?? selected.configuration!,
  });
  controller.changed(sourceSessionId);
  // Adoption keeps an existing Codex or Claude chat's engine; only creation of
  // a new Telos child is limited to engines Telos worker startup can start.
  const startupBlocker =
    sessionLaunchStartupBlocker(
      record.configuration,
      record.telos?.adoption ? 'session' : 'telos',
    ) ?? route?.blocker;
  return TelosSessionProposalResponseSchema.parse({
    ...publicSessionLaunchRecord(record),
    handoverDownloadUrl: sessionLaunchHandoverUrl(record.proposalId),
    ...(startupBlocker ? { startupBlocker } : {}),
  });
}

/**
 * Seat-proposed agents start in Auto (Dimitri, 10 Dec 2026: "Every CoS should
 * start every agent in auto mode"). When a seat's current term or registered
 * worker proposes a session without choosing a mode, the proposal defaults to
 * auto; scope limits belong in the brief. An explicit mode is kept, the
 * operator can still change it in review, and ordinary chats keep the saved
 * default.
 */
export function seatMemberLaunchOverrides(
  sourceSessionId: string,
  overrides: StartSessionInput['overrides'],
): StartSessionInput['overrides'] {
  if (overrides?.mode !== undefined || !isActiveSeatMember(sourceSessionId)) return overrides;
  return { ...overrides, mode: 'auto' };
}

/**
 * A reviewer proposal (StartSession.review). An eligible seat-worker request
 * (reviewer-auto-start.ts) is proposed with the seat's fixed read-only reviewer
 * configuration and started at once under the proposer's operator login;
 * everything else is the ordinary approval card, which keeps its review target
 * so a refusal, lapse or failed start wakes the proposer. The response says
 * which happened and why.
 */
export async function proposeReviewer(args: {
  controller: SessionLaunchController;
  sourceSessionId: string;
  input: StartSessionInput & { review: SessionLaunchReviewTarget };
  previous: RetainedSessionLaunch | undefined;
  auth: AuthSession;
  assertCurrent(): void;
}) {
  const { controller, sourceSessionId, input, auth } = args;
  const store = controller.launches.store;
  const respond = (
    record: RetainedSessionLaunch,
    autoStart: Record<string, unknown>,
    blocker?: string | null,
  ) => ({
    ...publicSessionLaunchRecord(record),
    handoverDownloadUrl: sessionLaunchHandoverUrl(record.proposalId),
    autoStart,
    ...(blocker ? { startupBlocker: blocker } : {}),
  });
  const retained = {
    operatorId: 'user',
    sourceSessionId,
    requestId: input.requestId,
    title: input.title,
    originalInput: input,
    review: input.review,
    reviewerAuthSessionId: auth.id,
  };
  // An exact retry returns the retained request; propose() verifies its identity.
  if (args.previous) {
    const record = store.propose({
      ...retained,
      prompt: args.previous.prompt,
      configuration: args.previous.configuration,
    });
    return respond(record, { started: !!record.reviewerAutoStart, retained: true });
  }
  const runtime = reviewerAutoStartRuntime();
  const decide = (): ReviewerAutoStartDecision =>
    runtime
      ? decideReviewerAutoStart(runtime.eligibility, sourceSessionId, input.review)
      : {
          eligible: false,
          reason: 'auto_start_off',
          detail: 'reviewer auto-start is unavailable on this server',
        };
  let decision = decide();
  // The route is resolved from one policy across an await. The write below
  // requires the fresh decision to hold that same seat and policy; a policy
  // replaced meanwhile is resolved again (bounded), never started from the old one.
  for (let attempt = 0; decision.eligible && runtime && attempt < 2; attempt++) {
    const resolvedFrom = decision;
    const route = await resolveSessionLaunchProposalRoute(
      reviewerLaunchConfig(resolvedFrom.policy),
      { scope: 'session', targetSupplied: true },
    );
    args.assertCurrent();
    if (route.blocker) {
      decision = {
        eligible: false,
        reason: 'reviewer_route_unqualified',
        detail: route.blocker,
        seatId: resolvedFrom.seatId,
        policy: resolvedFrom.policy,
      };
      break;
    }
    // Caps and policy are rechecked after the route read, with no await before the write.
    const fresh = decide();
    if (!fresh.eligible) {
      decision = fresh;
      break;
    }
    if (
      fresh.seatId !== resolvedFrom.seatId ||
      !isDeepStrictEqual(fresh.policy, resolvedFrom.policy)
    ) {
      decision =
        attempt === 0
          ? fresh
          : {
              eligible: false,
              reason: 'policy_changed',
              detail: 'the seat reviewer policy kept changing while this proposal was resolved',
              seatId: fresh.seatId,
              policy: fresh.policy,
            };
      continue;
    }
    {
      const record = store.propose({
        ...retained,
        prompt: reviewerPrompt({
          proposerChatId: sourceSessionId,
          seatId: fresh.seatId,
          target: input.review,
          idleMinutes: fresh.policy.idleMinutes,
          brief: input.prompt,
        }),
        configuration: route.configuration,
        reviewerAutoStart: {
          seatId: fresh.seatId,
          startedAt: Date.now(),
          idleMinutes: fresh.policy.idleMinutes,
        },
      });
      controller.changed(sourceSessionId);
      void runtime.lifecycle.start(record, auth).catch((err: unknown) =>
        log.error('Auto-started reviewer start escaped its owner', {
          code: 'reviewer_auto_start_unhandled',
          stage: 'reviewer_start',
          proposalId: record.proposalId,
          sourceSessionId,
          err,
        }),
      );
      return respond(record, {
        started: true,
        seatId: fresh.seatId,
        next: 'The read-only reviewer is starting without a card. Its verdict arrives by AgentCommunication; you are told here if it does not start.',
      });
    }
  }
  const refusal = decision as Extract<ReviewerAutoStartDecision, { eligible: false }>;
  const lapseMinutes = reviewerCardLapseMinutes(refusal);
  const route = await proposedSessionLaunchConfig(
    controller,
    sourceSessionId,
    input.overrides,
    'session',
  );
  args.assertCurrent();
  const record = store.propose({
    ...retained,
    prompt: input.prompt,
    configuration: route.configuration,
    ...(lapseMinutes ? { lapsesAt: Date.now() + lapseMinutes * 60_000 } : {}),
  });
  controller.changed(sourceSessionId);
  log.info('Reviewer proposal needs an approval card', {
    code: 'reviewer_auto_start_refused',
    stage: 'reviewer_proposal',
    reason: refusal.reason,
    proposalId: record.proposalId,
    sourceSessionId,
    seatId: refusal.seatId,
  });
  return respond(
    record,
    {
      started: false,
      reason: refusal.reason,
      detail: refusal.detail,
      ...(lapseMinutes ? { lapsesInMinutes: lapseMinutes } : {}),
      next: 'This is an ordinary approval card. You are told here if it is cancelled, lapses or fails to start.',
    },
    sessionLaunchStartupBlocker(record.configuration) ?? route.blocker,
  );
}

/** Saved defaults plus agent overrides, with an edited account or named host
 * resolved to the Local Mac route New chat uses for that account. A retained
 * proposal (same requestId) keeps its configuration unchanged; only its
 * blocker is recomputed. When it still matches what this input resolves to,
 * that resolution's blocker applies; when review edited it, its current host
 * is checked as an explicit choice. */
async function proposedSessionLaunchConfig(
  controller: SessionLaunchController,
  sourceSessionId: string,
  overrides: StartSessionInput['overrides'],
  scope: SessionLaunchScope,
  retained?: SessionLaunchConfig,
): Promise<{ configuration: SessionLaunchConfig; blocker: string | null }> {
  const configuration = resolveSessionLaunchConfig(
    controller.defaults.get('user').configuration ?? initialSessionLaunchConfig(),
    seatMemberLaunchOverrides(sourceSessionId, overrides),
  );
  const targetId = overrides?.runtime?.execution?.targetId;
  const route = await resolveSessionLaunchProposalRoute(configuration, {
    scope,
    targetSupplied: typeof targetId === 'string',
    accountSupplied: !!overrides?.runtime?.account || !!overrides?.runtime?.accountReference,
  });
  if (!retained || isDeepStrictEqual(retained, route.configuration)) return route;
  const { blocker } = await resolveSessionLaunchProposalRoute(retained, {
    scope,
    targetSupplied: true,
  });
  return { configuration: retained, blocker };
}

export function initialSessionLaunchConfig(): SessionLaunchConfig {
  return {
    version: 1,
    runtime: {
      version: 1,
      account: null,
      accountReference: null,
      agentProfile: {
        kind: 'builtin',
        profileId: DEFAULT_MITZO_PROFILE_ID,
        revision: DEFAULT_MITZO_PROFILE_REVISION,
      },
      execution: { location: 'openshell', targetId: null },
    },
    mode: 'agent',
    isolation: true,
    repositoryWorkspaceId: null,
    contextBlocks: [],
    extraTools: [],
  };
}

/** Native caller identity comes from the verified current tool callback. The
 * model can propose intent; this adapter has no allocation or dispatch method. */
export function sessionLaunchTools(options: {
  sessionId: string;
  session: ManagedSession;
  registry: SessionRegistry;
  /** Transport's exposed tool namespace; native callers use bare names. */
  permissionPrefix?: string;
  assertCurrent(): Promise<void>;
  assertCurrentSync(): void;
  controller?(): SessionLaunchController;
}) {
  return {
    async execute(
      raw: unknown,
      externalSignal: AbortSignal,
      call?: ProfileToolCall,
      name: 'StartSession' | 'TelosCreateSession' = 'StartSession',
    ) {
      if (!call?.turnId || !call.callId) throw Error('Verified current tool call required.');
      const signal = AbortSignal.any([externalSignal, options.session.abortController.signal]);
      const current = () => {
        signal.throwIfAborted();
        options.assertCurrentSync();
        const owner = options.registry.findBySessionId(options.sessionId);
        if (
          !owner ||
          owner.session !== options.session ||
          !agentToolAllowed(options.session, name) ||
          options.registry.isClosingOut(owner.clientId) ||
          options.registry.isUserClose(owner.clientId)
        )
          throw Error('Current ordinary session owner required.');
        if (
          checkSkillPolicy(
            options.registry,
            owner.clientId,
            (options.permissionPrefix ?? '') + name,
          ) === 'deny'
        )
          throw Error('Session creation is unavailable under active skill tool restrictions.');
        return owner;
      };
      const owner = current();
      const connectionId = sessionToolOperatorConnection(owner.session, owner.clientId);
      const captured = captureAgentLibraryAuthorization(connectionId);
      await options.assertCurrent();
      const next = current();
      captured.assertCurrent();
      if (sessionToolOperatorConnection(next.session, next.clientId) !== connectionId)
        throw Error('Session operator changed.');
      if (name === 'TelosCreateSession')
        return proposeTelosSession(
          (options.controller ?? getSessionLaunches)(),
          options.sessionId,
          raw,
          {
            operatorConnectionId: connectionId,
            authSessionId: captured.auth.id,
            signal,
            assertCurrent() {
              const currentOwner = current();
              captured.assertCurrent();
              if (
                sessionToolOperatorConnection(currentOwner.session, currentOwner.clientId) !==
                connectionId
              )
                throw new SessionLaunchError('Session operator changed.', 403);
            },
          },
        );
      const input = StartSessionInputSchema.parse(raw);
      const controller = (options.controller ?? getSessionLaunches)();
      const previous = controller.launches.store.forRequest(
        options.sessionId,
        'user',
        input.requestId,
      );
      if (input.review)
        return proposeReviewer({
          controller,
          sourceSessionId: options.sessionId,
          input: { ...input, review: input.review },
          previous,
          auth: captured.auth,
          assertCurrent: () => {
            current();
            captured.assertCurrent();
          },
        });
      const route = await proposedSessionLaunchConfig(
        controller,
        options.sessionId,
        input.overrides,
        'session',
        previous?.configuration,
      );
      current();
      captured.assertCurrent();
      const record = controller.launches.store.propose({
        operatorId: 'user',
        sourceSessionId: options.sessionId,
        ...input,
        configuration: route.configuration,
        originalInput: input,
      });
      current();
      captured.assertCurrent();
      controller.changed(options.sessionId);
      const startupBlocker = sessionLaunchStartupBlocker(record.configuration) ?? route.blocker;
      return {
        ...publicSessionLaunchRecord(record),
        handoverDownloadUrl: sessionLaunchHandoverUrl(record.proposalId),
        ...(startupBlocker ? { startupBlocker } : {}),
      };
    },
  };
}
