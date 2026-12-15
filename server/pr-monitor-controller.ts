import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type {
  PrMonitorDeliveryReceipt,
  PrMonitorObservation,
  PrMonitorProjection,
  PrMonitorSubscription,
} from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { AuthSession } from './interactive-auth-core.js';
import type { Connection } from './connections-store.js';
import type { GitHubReadResponse } from './github-read-response.js';
import { githubMonitorPullSchema } from './pr-monitor-github.js';
import { createPrMonitorObservationRuntime } from './pr-monitor-runtime.js';
import type { PrMonitorAuthorPolicy } from './pr-monitor-author-policy.js';
import { GitHubReadAdmission } from './github-read-admission.js';
import {
  PrMonitorKnownFailure,
  PR_MONITOR_CONNECTION_REVISION_CHANGED,
} from './pr-monitor-incomplete.js';
import { createLogger } from './logger.js';

const log = createLogger('pr-monitor');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const PrMonitorRegisterSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  connectionId: z.uuid(),
  connectionRevision: z.number().int().positive(),
  owner: z.string().regex(/^[\w.-]{1,100}$/),
  name: z.string().regex(/^[\w.-]{1,100}$/),
  pr: z.number().int().positive(),
  expectedExecutionDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
type ManagedConnection = Pick<
  Connection,
  | 'id'
  | 'ownerId'
  | 'templateId'
  | 'status'
  | 'revision'
  | 'identity'
  | 'verifiedAt'
  | 'archivedAt'
  | 'desiredAccountIds'
  | 'publicConfig'
  | 'label'
>;
/** PR Watch's read coverage of one repository for one AI account. */
export type PrWatchRepositoryCoverage =
  | { state: 'covered'; connectionId: string }
  | {
      state: 'repository_not_in_connection_scope';
      connectionId: string;
      connectionRevision: number;
      connectionLabel: string;
      /** GitHub login of the connection's verified identity. */
      connectionIdentity: string;
    }
  | { state: 'connection_unavailable' | 'connection_ambiguous' };
type Options = {
  eventStore: EventStore;
  execution(conversationId: string): PrMonitorSubscription['execution'];
  connection(id: string): ManagedConnection | undefined;
  auth: Pick<
    Parameters<typeof createPrMonitorObservationRuntime>[0]['consent'],
    'hasPersistentRevocationAuthority' | 'isInteractive' | 'isLoginCurrent'
  >;
  read(
    endpoint: string,
    signal: AbortSignal,
    assertCurrent: () => void,
  ): Promise<GitHubReadResponse>;
  eligibleAuthors: PrMonitorAuthorPolicy;
  /** Login of the App that publishes the Centaur gate status; unset = unverified. */
  centaurStatusLogin?: (subscription: PrMonitorSubscription) => string | undefined;
  /** Each published observation (seat merge-queue feed). */
  published?: Parameters<typeof createPrMonitorObservationRuntime>[0]['published'];
  /** Latest wake receipt owned by the ordinary prompt queue; undefined when
   * that owner is unavailable, so clients report wake status as unavailable. */
  deliveryReceipt?(
    subscriptionId: string,
  ): { delivery: PrMonitorDeliveryReceipt | null; wakes: number } | undefined;
  /** Agent-publish auto-start: the chat's current operator login, if any. */
  ownerLogin?(conversationId: string): AuthSession | undefined;
  /** Agent-publish auto-start: candidate operator connection IDs. */
  connectionIds?(): string[];
  /** The stored connection without the change-in-progress fence, used only to
   * decide whether a busy connection is relevant (never to read through it). */
  connectionUnfenced?(id: string): ManagedConnection | undefined;
  /** The chat's retained AI account (coverage reasons; never an authority). */
  conversationAccountId?(conversationId: string): string | undefined;
  /** The connection's audit trail (every revision change). Absent: Watches
   * are never re-pinned and a changed connection stays refused. */
  connectionAudit?(
    id: string,
  ): ReadonlyArray<{ revision: number; operation: string; outcome: string }>;
};
/** The only connection change a Watch follows: one repository added to the
 * same read-only connection (ConnectionStore.extendGithubRepositories). */
const ADDITIVE_SCOPE_AUDIT = { operation: 'github_repository', outcome: 'added' } as const;
export type PrMonitorScopeTrigger = 'scope_extended' | 'startup';
export type PrMonitorScopeReconcile = {
  repinned: string[];
  resumed: string[];
  refused: Array<{ subscriptionId: string; connectionId: string; reason: string }>;
};
type GrantedBy = 'agent-publish' | 'operator';
/** Application-owned registration/observation only. No browser attachment, model
 * process or command is created to reconcile a retained explicit Watch. */
export function createPrMonitorController(options: Options) {
  const admission = new GitHubReadAdmission(options.eventStore.githubReadQuota);
  let closed = false;
  const pending = new Map<
    string,
    { fingerprint: string; promise: Promise<ReturnType<typeof registered>> }
  >();
  const registrations = new Set<AbortController>();
  const authorize = (auth: AuthSession) => {
    if (
      closed ||
      !options.auth.hasPersistentRevocationAuthority() ||
      !options.auth.isLoginCurrent(auth) ||
      !options.auth.isInteractive(auth.id)
    )
      throw Error('authority_unavailable');
  };
  const selectedConnection = (
    id: string,
    revision: string,
    repository: string,
    accountId: string,
  ) => {
    const c = options.connection(id);
    if (
      !c ||
      c.id !== id ||
      c.ownerId !== 'operator' ||
      c.templateId !== 'github-readonly' ||
      c.status !== 'active' ||
      !c.identity ||
      !c.verifiedAt ||
      c.archivedAt !== null ||
      !c.desiredAccountIds.includes(accountId) ||
      !Array.isArray(c.publicConfig.allowedRepositories) ||
      !c.publicConfig.allowedRepositories.some((r) => r.toLowerCase() === repository.toLowerCase())
    )
      throw Error('connection_unavailable');
    // Still the same usable connection, but not the revision this Watch (or
    // registration) pinned. An added repository is re-pinned by
    // reconcileConnectionScope; any other change stays refused, with a cause.
    if (String(c.revision) !== revision)
      throw new PrMonitorKnownFailure(
        'connection_unavailable',
        PR_MONITOR_CONNECTION_REVISION_CHANGED,
      );
    return c;
  };
  const connectionFor = (s: PrMonitorSubscription) =>
    selectedConnection(
      s.github.connectionId,
      s.github.identityRevision,
      `${s.github.owner}/${s.github.name}`,
      s.execution.binding.account.accountId,
    );
  const scope = (s: PrMonitorSubscription) => {
    connectionFor(s);
    if (!s.github.principalId) throw Error('connection_unavailable');
    return {
      connectionId: s.github.connectionId,
      connectionRevision: s.github.identityRevision,
      githubPrincipalId: s.github.principalId,
      repositoryId: s.github.repositoryId,
      prNodeId: s.github.prNodeId,
    };
  };
  const assertConversation = (s: PrMonitorSubscription) => {
    if (closed || !isDeepStrictEqual(options.execution(s.conversationId), s.execution))
      throw Error('conversation_unavailable');
  };
  async function read(
    endpoint: string,
    signal: AbortSignal,
    current: () => void,
    identity: string,
    quotaScope?: { connectionId: string; principalId?: string; background?: boolean },
  ) {
    signal.throwIfAborted();
    current();
    let abort = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(Error('read_aborted'));
      };
      signal.addEventListener('abort', abort, { once: true });
    });
    let response: GitHubReadResponse;
    const validateResponse = (result: GitHubReadResponse) => {
      if (endpoint !== '/user' || result.status !== 200) return;
      const actual = z
        .object({ id: z.number().int().positive(), login: z.string() })
        .parse(result.data);
      if (actual.login.toLowerCase() !== identity.toLowerCase())
        throw Error('connection_unavailable');
    };
    try {
      const transport = () => options.read(endpoint, signal, current);
      response = await Promise.race([
        quotaScope
          ? admission.read(
              endpoint,
              {
                ...quotaScope,
                signal,
                assertCurrent: current,
                background: quotaScope.background ?? false,
                validateResponse,
              },
              transport,
            )
          : transport(),
        cancelled,
      ]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
    signal.throwIfAborted();
    current();
    validateResponse(response);
    return response;
  }
  const runtime = createPrMonitorObservationRuntime({
    eventStore: options.eventStore,
    eligibleAuthors: options.eligibleAuthors,
    centaurStatusLogin: options.centaurStatusLogin,
    published: options.published,
    consent: { ...options.auth, assertConversation, connection: scope },
    transport: (endpoint, signal, current, request) =>
      read(endpoint, signal, current, connectionFor(request.subscription).identity!),
  });
  /** Whether the current Watch authority's owner login still admits wakes:
   * the delivery owner's own check (expired or revoked both fail), so the
   * view never shows On while wakes are refused with authority_expired. */
  const watchOwnerCurrent = (projection: PrMonitorProjection) => {
    if (!projection.subscription.watch) return undefined;
    const authority = options.eventStore.prMonitor.authority(
      projection.subscription.id,
      'pr-watch',
    );
    if (!authority || authority.revokedAt !== null) return undefined;
    return options.auth.isLoginCurrent({
      id: authority.issuer.authSessionId,
      expiresAt: authority.issuer.authExpiresAt,
    });
  };
  /** Whether a Watch wakes its chat now: running, its authority current
   * (unrevoked, unexpired, no Stop pending) and its owner login current, by the
   * same check that admits wakes. */
  const watchLive = (view: PrMonitorObservation, now = Date.now()) => {
    const s = view.subscription;
    if (s.lifecycle !== 'watching' || !s.watch) return false;
    const store = options.eventStore.prMonitor;
    const authority = store.authority(s.id, 'pr-watch');
    return (
      !!authority &&
      authority.revokedAt === null &&
      authority.id === s.watch.id &&
      authority.revision === s.watch.revision &&
      (authority.expiresAt === null || authority.expiresAt > now) &&
      !store.pendingWatchRevocation(s.id) &&
      options.auth.isLoginCurrent({
        id: authority.issuer.authSessionId,
        expiresAt: authority.issuer.authExpiresAt,
      })
    );
  };
  /** Another chat's live Watch of the same PR, when this Watch is not live. */
  const coveredBy = (view: PrMonitorObservation): PrMonitorProjection['coveredBy'] => {
    if (!view.subscription.watch || watchLive(view)) return null;
    for (const other of options.eventStore.prMonitor.pullRequestWatches(view.subscription))
      if (
        other.subscription.conversationId !== view.subscription.conversationId &&
        watchLive(other)
      )
        return {
          conversationId: other.subscription.conversationId,
          subscriptionId: other.subscription.id,
        };
    return null;
  };
  /**
   * The PR changed owner chat: `keep` started because its chat pushed the PR.
   * Former owners' agent-publish Watches are retired so they neither take the
   * PR's wakes nor ask for renewal (an operator-granted Watch in another chat
   * is the operator's and stays). `startup` retires only those that are no
   * longer live, because which live Watch is the owner is then unknown.
   */
  function retireFormerOwners(
    keep: { conversationId: string; subscriptionId: string },
    trigger: 'agent_publish_start' | 'startup',
  ) {
    const store = options.eventStore.prMonitor;
    const now = Date.now();
    const retired = store.retireSuperseded({
      operatorId: 'ordinary:user',
      keep,
      now,
      retire: (view, authority) =>
        authority.issuer.realm === 'standing' &&
        authority.issuer.grantedBy === 'agent-publish' &&
        (trigger === 'agent_publish_start' || !watchLive(view, now)),
    });
    if (!retired.length) return retired;
    const s = store.read('ordinary:user', keep.conversationId, keep.subscriptionId).subscription;
    for (const r of retired) {
      // Owner-keyed consumers (the Merge queue) move the PR to the new owner.
      try {
        options.published?.(store.read('ordinary:user', r.conversationId, r.subscriptionId));
      } catch (error) {
        log.error('Retired PR Watch could not be forwarded', {
          stage: 'retire',
          code: 'pr_watch_retire_forward_failed',
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          subscriptionId: r.subscriptionId,
          conversationId: r.conversationId,
        });
      }
      log.info('PR Watch retired: another chat took the PR over', {
        stage: 'retire',
        code: 'pr_watch_superseded',
        trigger,
        repository: `${s.github.owner}/${s.github.name}`,
        pr: s.github.pr,
        subscriptionId: r.subscriptionId,
        conversationId: r.conversationId,
        supersededBySubscriptionId: keep.subscriptionId,
        supersededByConversationId: keep.conversationId,
      });
    }
    return retired;
  }
  /**
   * Retire lapsed former-owner Watches of PRs another chat watches live,
   * from stored state only (no GitHub read): the rows that predate owner-change
   * retirement, and any left by an interrupted start. Each PR is reconciled
   * independently; a failure is logged and the next PR continues.
   */
  function retireLapsedFormerOwners() {
    const store = options.eventStore.prMonitor;
    const seen = new Set<string>();
    let retired = 0;
    for (const pin of store.connectionPins()) {
      const view = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
      if (!view) continue;
      const pr = JSON.stringify([
        view.subscription.github.repositoryId,
        view.subscription.github.prNodeId,
      ]);
      if (seen.has(pr)) continue;
      seen.add(pr);
      try {
        const watches = store.pullRequestWatches(view.subscription);
        if (new Set(watches.map((w) => w.subscription.conversationId)).size < 2) continue;
        // The owner: a live agent-publish Watch, most recently granted first.
        const owner = watches
          .filter((w) => watchLive(w))
          .map((w) => ({ w, authority: store.authority(w.subscription.id, 'pr-watch')! }))
          .filter(
            ({ authority }) =>
              authority.issuer.realm === 'standing' &&
              authority.issuer.grantedBy === 'agent-publish',
          )
          .sort(
            (a, b) =>
              (b.authority.issuer.realm === 'standing' ? b.authority.issuer.grantedAt : 0) -
              (a.authority.issuer.realm === 'standing' ? a.authority.issuer.grantedAt : 0),
          )[0]?.w;
        if (!owner) continue;
        retired += retireFormerOwners(
          {
            conversationId: owner.subscription.conversationId,
            subscriptionId: owner.subscription.id,
          },
          'startup',
        ).length;
      } catch (error) {
        log.error('Former PR owner Watches could not be retired', {
          stage: 'retire',
          code: 'pr_watch_retire_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : typeof error,
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          repository: `${view.subscription.github.owner}/${view.subscription.github.name}`,
          pr: view.subscription.github.pr,
          subscriptionId: view.subscription.id,
        });
      }
    }
    return retired;
  }
  const withDelivery = (projection: PrMonitorProjection): PrMonitorProjection => {
    const receipt = options.deliveryReceipt?.(projection.subscription.id);
    const ownerCurrent = watchOwnerCurrent(projection);
    const covered = coveredBy(projection);
    return {
      ...projection,
      ...(ownerCurrent === undefined ? {} : { watchOwnerCurrent: ownerCurrent }),
      coveredBy: covered,
      ...(receipt
        ? {
            delivery: receipt.delivery,
            counters: { ...projection.counters, wakes: receipt.wakes },
          }
        : {}),
    };
  };
  function registered(auth: AuthSession, conversationId: string, id: string) {
    authorize(auth);
    const projection = withDelivery(
      options.eventStore.prMonitor.projection('ordinary:user', conversationId, id),
    );
    assertConversation(projection.subscription);
    return { projection, reviewedScope: scope(projection.subscription) };
  }
  /** v008: registering a PR starts standing read-only Watch at once. The
   * deterministic request ID makes a retried registration finish a start that
   * did not complete, without restarting a Watch the operator has stopped. */
  function startRegisteredWatch(
    auth: AuthSession,
    conversationId: string,
    id: string,
    grantedBy: GrantedBy,
  ) {
    const view = options.eventStore.prMonitor.read('ordinary:user', conversationId, id);
    const s = view.subscription;
    if (s.watch !== null || s.lifecycle !== 'paused') return;
    runtime.consent.startStanding(auth, {
      requestId: `pr-register-watch:${id}`,
      conversationId,
      subscriptionId: id,
      expectedRevision: s.revision,
      expectedAuthorityRevision: 0,
      grantedBy,
    });
  }
  const context = (auth: AuthSession, id: string) => {
    authorize(auth);
    try {
      return { executionAvailable: true, executionDigest: digest(options.execution(id)) };
    } catch {
      return { executionAvailable: false, executionDigest: null };
    }
  };
  async function register(
    auth: AuthSession,
    conversationId: string,
    raw: unknown,
    grantedBy: GrantedBy = 'operator',
  ) {
    const input = PrMonitorRegisterSchema.parse(raw);
    authorize(auth);
    const execution = structuredClone(options.execution(conversationId));
    if (digest(execution) !== input.expectedExecutionDigest) throw Error('execution_changed');
    const original = structuredClone(
      selectedConnection(
        input.connectionId,
        String(input.connectionRevision),
        `${input.owner}/${input.name}`,
        execution.binding.account.accountId,
      ),
    );
    const hex = digest(['pr-registration-v1', conversationId, input.requestId]);
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    // Exact lookup: a bounded list can omit an existing row and repeat reads.
    const existing = options.eventStore.prMonitor.find('ordinary:user', conversationId, id);
    if (existing) {
      const s = existing.subscription;
      if (
        s.github.connectionId !== input.connectionId ||
        s.github.identityRevision !== String(input.connectionRevision) ||
        s.github.owner.toLowerCase() !== input.owner.toLowerCase() ||
        s.github.name.toLowerCase() !== input.name.toLowerCase() ||
        s.github.pr !== input.pr ||
        !isDeepStrictEqual(s.execution, execution)
      )
        throw Error('request_conflict');
      startRegisteredWatch(auth, conversationId, id, grantedBy);
      return registered(auth, conversationId, id);
    }
    const key = digest([auth.id, conversationId, input.requestId]);
    const fingerprint = digest(input);
    const active = pending.get(key);
    if (active) {
      if (active.fingerprint !== fingerprint) throw Error('request_conflict');
      return active.promise;
    }
    const controller = new AbortController();
    registrations.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    const current = () => {
      signal.throwIfAborted();
      authorize(auth);
      if (!isDeepStrictEqual(execution, options.execution(conversationId)))
        throw Error('execution_changed');
      if (
        !isDeepStrictEqual(
          original,
          selectedConnection(
            input.connectionId,
            String(input.connectionRevision),
            `${input.owner}/${input.name}`,
            execution.binding.account.accountId,
          ),
        )
      )
        throw Error('connection_unavailable');
    };
    const operation = (async () => {
      // This first identity probe is part of the explicit interactive registration,
      // never a background read or promotion of an ephemeral GitHub tool grant.
      const identity = await read('/user', signal, current, original.identity!, {
        connectionId: input.connectionId,
      });
      if (identity.status !== 200) throw Error('connection_unavailable');
      const principal = z.object({ id: z.number().int().positive() }).parse(identity.data);
      const principalId = `github:${principal.id}`;
      const endpoint = `/repos/${input.owner}/${input.name}/pulls/${input.pr}`;
      const quotaScope = { connectionId: input.connectionId, principalId };
      const first = await read(endpoint, signal, current, original.identity!, quotaScope);
      if (first.status !== 200) throw Error('pr_unavailable');
      const p = githubMonitorPullSchema.parse(first.data);
      const final = await read(endpoint, signal, current, original.identity!, quotaScope);
      if (final.status !== 200 || !isDeepStrictEqual(p, githubMonitorPullSchema.parse(final.data)))
        throw Error('pr_changed');
      if (
        p.number !== input.pr ||
        p.base.repo.owner.login.toLowerCase() !== input.owner.toLowerCase() ||
        p.base.repo.name.toLowerCase() !== input.name.toLowerCase() ||
        p.merged
      )
        throw Error('pr_unavailable');
      current();
      options.eventStore.prMonitor.create(`pr-register:${id}`, {
        version: 1,
        id,
        revision: 1,
        operatorId: 'ordinary:user',
        conversationId,
        github: {
          connectionId: input.connectionId,
          identityRevision: String(input.connectionRevision),
          principalId,
          repositoryId: p.base.repo.node_id,
          prNodeId: p.node_id,
          owner: p.base.repo.owner.login,
          name: p.base.repo.name,
          pr: p.number,
        },
        execution,
        head: null,
        watch: null,
        autoFix: null,
        merge: null,
        lifecycle: 'paused',
        lastAttemptAt: null,
        lastSuccessfulRefreshAt: null,
        nextRefreshAt: null,
        snapshotRevision: 0,
        eligibilityRevision: 0,
        eligibilityDigest: digest([]),
      });
      startRegisteredWatch(auth, conversationId, id, grantedBy);
      return registered(auth, conversationId, id);
    })().finally(() => {
      pending.delete(key);
      registrations.delete(controller);
    });
    pending.set(key, { fingerprint, promise: operation });
    return operation;
  }
  /** v008: after the chat's agent publishes or pushes a PR through the managed
   * publisher, watch it under the chat's operator login and its single
   * configured read-only GitHub connection for that repository. A PR already
   * registered in this chat, including one the operator stopped, is left as
   * it is; repeated pushes reuse one deterministic registration. */
  async function autoRegister(input: { conversationId: string; repository: string; pr: number }) {
    const owner = options.ownerLogin?.(input.conversationId);
    if (!owner) throw Error('owner_login_unavailable');
    const parts = input.repository.split('/');
    const [repoOwner, name] = parts;
    if (
      parts.length !== 2 ||
      !repoOwner ||
      !name ||
      !Number.isSafeInteger(input.pr) ||
      input.pr < 1
    )
      throw Error('invalid_pull_request');
    const existing = options.eventStore.prMonitor
      .list('ordinary:user', input.conversationId)
      .find(
        (v) =>
          v.subscription.github.owner.toLowerCase() === repoOwner.toLowerCase() &&
          v.subscription.github.name.toLowerCase() === name.toLowerCase() &&
          v.subscription.github.pr === input.pr,
      );
    // The start is confirmed first; a failed retirement is reported and the
    // next start or the periodic pass retries it.
    const keep = (subscriptionId: string) => {
      try {
        retireFormerOwners(
          { conversationId: input.conversationId, subscriptionId },
          'agent_publish_start',
        );
      } catch (error) {
        log.error('Former PR owner Watches could not be retired', {
          stage: 'retire',
          code: 'pr_watch_retire_failed',
          cause: error instanceof Error ? error.message.slice(0, 120) : typeof error,
          errorName: error instanceof Error ? error.constructor.name : typeof error,
          repository: input.repository,
          pr: input.pr,
          subscriptionId,
          conversationId: input.conversationId,
        });
      }
    };
    if (existing) {
      const s = existing.subscription;
      // A Watch retired because another chat took the PR over resumes when
      // this chat pushes the PR again: it is the owner again (and the other
      // chat's Watch is retired in turn). A Watch the operator stopped has no
      // supersededBy and stays stopped.
      const authority =
        s.watch && existing.supersededBy
          ? options.eventStore.prMonitor.authority(s.id, 'pr-watch')
          : null;
      if (
        authority &&
        authority.revokedAt !== null &&
        s.lifecycle !== 'merged' &&
        s.lifecycle !== 'removed'
      ) {
        authorize(owner);
        runtime.consent.startStanding(owner, {
          requestId: `pr-resume-superseded:${s.id}:${authority.revision}`,
          conversationId: input.conversationId,
          subscriptionId: s.id,
          expectedRevision: s.revision,
          expectedAuthorityRevision: authority.revision,
          grantedBy: 'agent-publish',
        });
        log.info('PR Watch resumed: this chat pushed the PR again', {
          stage: 'retire',
          code: 'pr_watch_owner_resumed',
          repository: input.repository,
          pr: input.pr,
          subscriptionId: s.id,
          conversationId: input.conversationId,
        });
        keep(s.id);
        return { subscriptionId: s.id, started: true };
      }
      // Finish a start that did not complete (paused with no Watch yet). A Watch
      // the operator stopped has a reference and stays stopped.
      if (s.watch !== null || s.lifecycle !== 'paused')
        return { subscriptionId: s.id, started: false };
      authorize(owner);
      startRegisteredWatch(owner, input.conversationId, s.id, 'agent-publish');
      keep(s.id);
      return { subscriptionId: s.id, started: true };
    }
    const execution = options.execution(input.conversationId);
    const connection = soleConnection(`${repoOwner}/${name}`, execution);
    const registeredPr = await register(
      owner,
      input.conversationId,
      {
        requestId: `agent-publish:${repoOwner.toLowerCase()}/${name.toLowerCase()}#${input.pr}`,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        owner: repoOwner,
        name,
        pr: input.pr,
        expectedExecutionDigest: digest(execution),
      },
      'agent-publish',
    );
    keep(registeredPr.projection.subscription.id);
    return { subscriptionId: registeredPr.projection.subscription.id, started: true };
  }
  /** Active, verified read-only operator connections assigned to this account,
   * whatever their repository scope. A connection change in progress is
   * transient (connection_busy) rather than an absent connection. */
  function accountConnections(accountId: string) {
    const qualifies = (c: ManagedConnection | undefined, id: string): c is ManagedConnection =>
      Boolean(
        c &&
        c.id === id &&
        c.ownerId === 'operator' &&
        c.templateId === 'github-readonly' &&
        c.status === 'active' &&
        c.identity &&
        c.verifiedAt &&
        c.archivedAt === null &&
        c.desiredAccountIds.includes(accountId) &&
        Array.isArray(c.publicConfig.allowedRepositories),
      );
    return (options.connectionIds?.() ?? []).flatMap((id) => {
      let c: ManagedConnection | undefined;
      try {
        c = options.connection(id);
      } catch (error) {
        // Busy matters only for a connection that would otherwise qualify: an
        // unrelated connection's change (another template, account or an
        // archived row) must never stall PR Watch for every repository.
        if (
          error instanceof Error &&
          error.message === 'connection_busy' &&
          qualifies(options.connectionUnfenced?.(id), id)
        )
          throw error;
        return [];
      }
      return qualifies(c, id) ? [c] : [];
    });
  }
  const covers = (c: ManagedConnection, repository: string) =>
    (c.publicConfig.allowedRepositories as unknown[]).some(
      (r) => typeof r === 'string' && r.toLowerCase() === repository.toLowerCase(),
    );
  /** Whether PR Watch can read `repository` for this account, and if not, why.
   * `extendable`: exactly one read-only connection is assigned and only its
   * repository scope is missing, so one operator approval can add it. */
  function repositoryCoverage(repository: string, accountId: string): PrWatchRepositoryCoverage {
    const assigned = accountConnections(accountId);
    const covering = assigned.filter((c) => covers(c, repository));
    if (covering.length === 1) return { state: 'covered', connectionId: covering[0].id };
    if (covering.length > 1) return { state: 'connection_ambiguous' };
    if (assigned.length > 1) return { state: 'connection_ambiguous' };
    if (!assigned.length) return { state: 'connection_unavailable' };
    const c = assigned[0];
    return {
      state: 'repository_not_in_connection_scope',
      connectionId: c.id,
      connectionRevision: c.revision,
      connectionLabel: c.label,
      connectionIdentity: c.identity!,
    };
  }
  /** The single configured read-only operator connection that covers this
   * repository for the chat's account; several or none refuse auto-Watch with
   * the reason (repository_not_in_connection_scope when one approval fixes it). */
  function soleConnection(repository: string, execution: PrMonitorSubscription['execution']) {
    const coverage = repositoryCoverage(repository, execution.binding.account.accountId);
    if (coverage.state !== 'covered') throw Error(coverage.state);
    const c = options.connection(coverage.connectionId);
    if (!c) throw Error('connection_unavailable');
    return selectedConnection(
      c.id,
      String(c.revision),
      repository,
      execution.binding.account.accountId,
    );
  }
  // Principal attestation per connection revision for background discovery
  // reads, renewed hourly. The registration that follows attests again.
  const principals = new Map<string, { principalId: string; at: number }>();
  const discoveryPullSchema = z.array(
    z.object({
      number: z.number().int().positive(),
      state: z.enum(['open', 'closed']),
      head: z.object({ ref: z.string().min(1).max(255), sha: z.string() }),
      base: z.object({
        repo: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
      }),
    }),
  );
  /** Route-agnostic auto-Watch: find pull requests whose head is `branch` (a
   * branch this chat pushed, by any route: native git/gh, TaskExecution or the
   * managed publisher) and watch every open one in this chat. One background
   * list read through the shared quota owner; registration then reuses
   * autoRegister, so a Watch the operator stopped stays stopped. `found` is
   * true when any PR (open or finished) exists for the branch.
   *
   * `headSha` (a local-only repository-task branch, whose push left no
   * remote-tracking ref): only a PR whose head is exactly that commit counts,
   * for registration and for `found`, so an unpushed local commit keeps
   * looking and nothing else is attributed to this chat. */
  async function discoverBranch(input: {
    conversationId: string;
    repository: string;
    branch: string;
    headSha?: string;
  }) {
    if (closed) throw Error('authority_unavailable');
    const owner = options.ownerLogin?.(input.conversationId);
    if (!owner) throw Error('owner_login_unavailable');
    const [repoOwner, name, extra] = input.repository.split('/');
    if (
      extra !== undefined ||
      !repoOwner ||
      !name ||
      !/^[\w.-]{1,100}$/.test(repoOwner) ||
      !/^[\w.-]{1,100}$/.test(name) ||
      !/^[\w./-]{1,255}$/.test(input.branch) ||
      input.branch.includes('..') ||
      (input.headSha !== undefined && !/^[a-f0-9]{40}$/.test(input.headSha))
    )
      throw Error('invalid_pull_request');
    const execution = options.execution(input.conversationId);
    const connection = soleConnection(`${repoOwner}/${name}`, execution);
    const signal = AbortSignal.timeout(20000);
    const current = () => {
      signal.throwIfAborted();
      if (closed) throw Error('authority_unavailable');
      if (!isDeepStrictEqual(execution, options.execution(input.conversationId)))
        throw Error('execution_changed');
      const live = options.connection(connection.id);
      if (!live || live.revision !== connection.revision || live.status !== 'active')
        throw Error('connection_unavailable');
    };
    const key = `${connection.id}:${connection.revision}`;
    let principal = principals.get(key);
    if (!principal || Date.now() - principal.at > 3_600_000) {
      const identity = await read('/user', signal, current, connection.identity!, {
        connectionId: connection.id,
        background: true,
      });
      if (identity.status !== 200) throw Error('connection_unavailable');
      const id = z.object({ id: z.number().int().positive() }).parse(identity.data).id;
      principal = { principalId: `github:${id}`, at: Date.now() };
      principals.set(key, principal);
    }
    const head = encodeURIComponent(`${repoOwner}:${input.branch}`);
    const listed = await read(
      `/repos/${repoOwner}/${name}/pulls?state=all&head=${head}&sort=created&direction=desc&per_page=5`,
      signal,
      current,
      connection.identity!,
      { connectionId: connection.id, principalId: principal.principalId, background: true },
    );
    if (listed.status !== 200) throw Error('pr_unavailable');
    const pulls = discoveryPullSchema
      .parse(listed.data)
      .filter(
        (p) =>
          p.head.ref === input.branch &&
          (input.headSha === undefined || p.head.sha === input.headSha) &&
          p.base.repo.owner.login.toLowerCase() === repoOwner.toLowerCase() &&
          p.base.repo.name.toLowerCase() === name.toLowerCase(),
      );
    const registered: { pr: number; subscriptionId: string; started: boolean }[] = [];
    for (const p of pulls.filter((pull) => pull.state === 'open')) {
      const result = await autoRegister({
        conversationId: input.conversationId,
        repository: `${repoOwner}/${name}`,
        pr: p.number,
      });
      registered.push({ pr: p.number, ...result });
    }
    return { found: pulls.length > 0, registered };
  }
  /**
   * Every Watch pins the connection revision it was granted under. Adding a
   * repository to a read-only connection bumps that revision without changing
   * its identity, principal, gateway or accounts (extendGithubRepositories
   * refuses anything else), so Watches pinned to an earlier revision follow
   * it when every revision since their pin is an audited repository addition
   * and their repository and account are still covered. Any other change
   * (or a gap in the audit trail) stays refused. Runs after each addition and
   * once at startup, which also resumes Watches already stranded by one.
   */
  /** Refusals already logged, by subscription, pin, reason and target revision:
   * a retried reconcile (a busy connection at startup) never repeats them. */
  const reportedRefusals = new Set<string>();
  function reconcileConnectionScope(
    trigger: PrMonitorScopeTrigger,
    connectionId?: string,
  ): PrMonitorScopeReconcile {
    const result: PrMonitorScopeReconcile = { repinned: [], resumed: [], refused: [] };
    const audit = options.connectionAudit;
    if (closed || !audit) return result;
    const store = options.eventStore.prMonitor;
    for (const pin of store.connectionPins(connectionId)) {
      const refuse = (reason: string, detail: { currentRevision?: number } = {}) => {
        result.refused.push({
          subscriptionId: pin.subscriptionId,
          connectionId: pin.connectionId,
          reason,
        });
        const reported = [
          pin.subscriptionId,
          pin.identityRevision,
          reason,
          detail.currentRevision ?? '',
        ].join('|');
        if (reportedRefusals.has(reported)) return;
        reportedRefusals.add(reported);
        log.warn('PR Watch was not re-pinned to its changed connection', {
          stage: 'scope_repin',
          code: 'pr_watch_scope_repin_refused',
          reason,
          trigger,
          subscriptionId: pin.subscriptionId,
          conversationId: pin.conversationId,
          connectionId: pin.connectionId,
          pinnedRevision: pin.identityRevision,
          ...detail,
        });
      };
      let c: ManagedConnection | undefined;
      try {
        c = options.connection(pin.connectionId);
      } catch (error) {
        refuse(
          error instanceof Error && /^[a-z_]{1,64}$/.test(error.message)
            ? error.message
            : 'connection_read_failed',
        );
        continue;
      }
      if (!c) {
        refuse('connection_unavailable');
        continue;
      }
      const to = c.revision;
      if (String(to) === pin.identityRevision) continue;
      const from = Number(pin.identityRevision);
      if (!Number.isSafeInteger(from) || from >= to) {
        refuse('revision_not_behind', { currentRevision: to });
        continue;
      }
      const view = store.find(pin.operatorId, pin.conversationId, pin.subscriptionId);
      if (!view) continue;
      const s = view.subscription;
      const repository = `${s.github.owner}/${s.github.name}`;
      try {
        selectedConnection(
          pin.connectionId,
          String(to),
          repository,
          s.execution.binding.account.accountId,
        );
      } catch {
        refuse('connection_unavailable', { currentRevision: to });
        continue;
      }
      let changes: ReturnType<NonNullable<Options['connectionAudit']>>;
      try {
        changes = audit(pin.connectionId).filter((e) => e.revision > from && e.revision <= to);
      } catch {
        refuse('connection_audit_unavailable', { currentRevision: to });
        continue;
      }
      let additive = changes.every(
        (e) =>
          e.operation === ADDITIVE_SCOPE_AUDIT.operation &&
          e.outcome === ADDITIVE_SCOPE_AUDIT.outcome,
      );
      for (let revision = from + 1; additive && revision <= to; revision++)
        additive = changes.some((e) => e.revision === revision);
      if (!additive) {
        refuse('non_additive_change', { currentRevision: to });
        continue;
      }
      const applied = store.repinConnectionRevision({
        operatorId: pin.operatorId,
        conversationId: pin.conversationId,
        subscriptionId: pin.subscriptionId,
        connectionId: pin.connectionId,
        from: pin.identityRevision,
        to: String(to),
        now: Date.now(),
      });
      if (!applied) continue;
      result.repinned.push(pin.subscriptionId);
      // Its earlier refusals no longer apply; a new one is reported afresh.
      for (const reported of reportedRefusals)
        if (reported.startsWith(`${pin.subscriptionId}|`)) reportedRefusals.delete(reported);
      if (applied.resumed) result.resumed.push(pin.subscriptionId);
      log.info('PR Watch followed an added repository on its connection', {
        stage: 'scope_repin',
        code: 'pr_watch_scope_repinned',
        trigger,
        subscriptionId: pin.subscriptionId,
        conversationId: pin.conversationId,
        connectionId: pin.connectionId,
        repository,
        fromRevision: pin.identityRevision,
        toRevision: String(to),
        resumed: applied.resumed,
      });
    }
    return result;
  }
  return {
    reconcileConnectionScope,
    retireLapsedFormerOwners,
    consent: runtime.consent,
    context,
    register,
    autoRegister,
    discoverBranch,
    /** The current interactive operator authority check used by every route. */
    assertOperator: authorize,
    /** Read coverage of a repository for a chat's AI account (no GitHub read).
     * Undefined when the chat has no retained account binding. */
    repositoryCoverage: (conversationId: string, repository: string) => {
      const accountId = options.conversationAccountId?.(conversationId);
      return accountId ? repositoryCoverage(repository, accountId) : undefined;
    },
    /** Bring a watching subscription's next observation forward (a push to its
     * branch was seen locally). No read, grant or revival happens here. */
    refreshSoon: (conversationId: string, subscriptionId: string) =>
      options.eventStore.prMonitor.refreshSoon(
        'ordinary:user',
        conversationId,
        subscriptionId,
        Date.now(),
      ),
    /** Subscriptions in a chat for one repository: id, lifecycle and last observed head. */
    watchedRepository: (conversationId: string, repository: string) =>
      options.eventStore.prMonitor
        .list('ordinary:user', conversationId)
        .filter(
          (v) =>
            `${v.subscription.github.owner}/${v.subscription.github.name}`.toLowerCase() ===
            repository.toLowerCase(),
        )
        .map((v) => ({
          subscriptionId: v.subscription.id,
          lifecycle: v.subscription.lifecycle,
          headSha: v.snapshot?.headSha ?? v.subscription.head?.sha ?? null,
        })),
    list: (auth: AuthSession, id: string) => {
      authorize(auth);
      return options.eventStore.prMonitor
        .list('ordinary:user', id)
        .map((v) =>
          withDelivery(
            options.eventStore.prMonitor.projection('ordinary:user', id, v.subscription.id),
          ),
        );
    },
    /** Read-only cross-chat view. Grants nothing; controls stay per conversation. */
    overview: (auth: AuthSession, visible: (conversationId: string) => boolean, limit = 200) => {
      authorize(auth);
      const rows = options.eventStore.prMonitor.listOperator('ordinary:user', limit);
      return {
        truncated: rows[0]?.truncated ?? false,
        items: rows
          .filter((r) => visible(r.conversationId))
          .map((r) => ({
            conversationId: r.conversationId,
            // Same view as list(): include wake receipts so All pull requests
            // and the per-chat section agree on delivery and needs-you state.
            projection: withDelivery(
              options.eventStore.prMonitor.projection('ordinary:user', r.conversationId, r.id),
            ),
          })),
      };
    },
    /** The same cross-chat view for the agent PrStatus tool: retained evidence
     * only, no GitHub read and no control. The calling chat's runtime and tool
     * policy are checked by the tool owner. */
    cachedOverview: (visible: (conversationId: string) => boolean, limit = 200) =>
      options.eventStore.prMonitor
        .listOperator('ordinary:user', limit)
        .filter((r) => visible(r.conversationId))
        .map((r) => ({
          conversationId: r.conversationId,
          projection: withDelivery(
            options.eventStore.prMonitor.projection('ordinary:user', r.conversationId, r.id),
          ),
        })),
    reconcileDue: runtime.reconcileDue,
    stopConversation: runtime.stopConversation,
    close: async () => {
      closed = true;
      for (const controller of registrations) controller.abort();
      await Promise.allSettled([
        ...[...pending.values()].map((entry) => entry.promise),
        runtime.close(),
      ]);
    },
  };
}
export type PrMonitorController = ReturnType<typeof createPrMonitorController>;
