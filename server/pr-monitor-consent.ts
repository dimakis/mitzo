import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PrMonitorAuthority, PrMonitorSubscription } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import type { AuthSession } from './interactive-auth-core.js';

type Scope = PrMonitorAuthority['scope'];
export type PrWatchRequest = {
  requestId: string;
  conversationId: string;
  subscriptionId: string;
  expectedRevision: number;
  expectedAuthorityRevision: number;
  durationMinutes: number;
  reviewedScope: Scope;
};
type Revoke = Omit<PrWatchRequest, 'durationMinutes' | 'reviewedScope'>;
/** Auto-Watch (v008): reading PR status needs no approval, duration or review
 * of scope. Scope is derived from the live connection. */
export type StandingWatchRequest = Revoke & { grantedBy: 'agent-publish' | 'operator' };
type Ports = {
  store: EventStore['prMonitor'];
  hasPersistentRevocationAuthority(): boolean;
  isInteractive(loginId: string): boolean;
  isLoginCurrent(auth: AuthSession): boolean;
  assertConversation(subscription: PrMonitorSubscription): void;
  connection(subscription: PrMonitorSubscription): Scope;
};
/** Durable extension of SessionCapabilityGrants, using its interactive Access
 * entrypoint and the existing logout owner. Stored consent is never a login. */
export class PrMonitorConsent {
  // The revocation fence is the durable pending revocation only. Begin and
  // complete are synchronous transactions, so an in-memory set added nothing and
  // leaked whenever a revoke failed (stale revision, conflict, no Watch).
  constructor(private readonly ports: Ports) {}
  private interactive(auth: AuthSession) {
    if (
      !this.ports.hasPersistentRevocationAuthority() ||
      !this.ports.isInteractive(auth.id) ||
      !this.ports.isLoginCurrent(auth)
    )
      throw Error('interactive_authority_required');
  }
  private subscription(conversationId: string, id: string) {
    const s = this.ports.store.read('ordinary:user', conversationId, id).subscription;
    this.ports.assertConversation(s);
    return s;
  }
  issue(auth: AuthSession, input: PrWatchRequest): PrMonitorAuthority {
    this.interactive(auth);
    if (this.ports.store.pendingWatchRevocation(input.subscriptionId))
      throw Error('revocation_pending');
    if (
      !Number.isInteger(input.durationMinutes) ||
      input.durationMinutes < 1 ||
      input.durationMinutes > 480
    )
      throw Error('invalid_duration');
    const s = this.subscription(input.conversationId, input.subscriptionId);
    if (s.lifecycle === 'removed' || s.lifecycle === 'merged')
      throw Error('subscription_unavailable');
    const scope = this.ports.connection(s);
    if (
      !isDeepStrictEqual(scope, input.reviewedScope) ||
      scope.connectionId !== s.github.connectionId ||
      scope.connectionRevision !== s.github.identityRevision ||
      scope.repositoryId !== s.github.repositoryId ||
      scope.prNodeId !== s.github.prNodeId
    )
      throw Error('scope_changed');
    return this.ports.store.mutateAuthority({
      ...input,
      operatorId: 'ordinary:user',
      kind: 'pr-watch',
      fingerprint: createHash('sha256')
        .update(JSON.stringify(['issue', auth, input]))
        .digest('hex'),
      assertCurrent: () => {
        this.interactive(auth);
        this.ports.assertConversation(s);
        if (!isDeepStrictEqual(scope, this.ports.connection(s))) throw Error('scope_changed');
      },
      change: (previous) => ({
        version: 1,
        id: previous?.id ?? randomUUID(),
        revision: (previous?.revision ?? 0) + 1,
        kind: 'pr-watch',
        subscriptionId: s.id,
        conversationId: s.conversationId,
        issuer: {
          realm: 'ordinary',
          subject: 'user',
          authSessionId: auth.id,
          authExpiresAt: auth.expiresAt,
        },
        scope,
        settingsDigest: null,
        maxAttemptsPerBatch: null,
        maxCommandsPerHour: null,
        expiresAt: Math.min(auth.expiresAt, Date.now() + input.durationMinutes * 60000),
        revokedAt: null,
      }),
    });
  }
  /** Start (or resume) a standing read-only Watch under the owning chat's
   * operator login. No recent reauthorisation, duration or reviewed scope:
   * the authority is bounded by the live connection scope, the subscription
   * lifecycle and Stop, and carries the login wakes are admitted under. */
  startStanding(owner: AuthSession, input: StandingWatchRequest): PrMonitorAuthority {
    const current = () => {
      if (!this.ports.hasPersistentRevocationAuthority() || !this.ports.isLoginCurrent(owner))
        throw Error('owner_login_unavailable');
    };
    current();
    if (this.ports.store.pendingWatchRevocation(input.subscriptionId))
      throw Error('revocation_pending');
    const s = this.subscription(input.conversationId, input.subscriptionId);
    if (s.lifecycle === 'removed' || s.lifecycle === 'merged')
      throw Error('subscription_unavailable');
    const scope = this.ports.connection(s);
    if (
      scope.connectionId !== s.github.connectionId ||
      scope.connectionRevision !== s.github.identityRevision ||
      scope.repositoryId !== s.github.repositoryId ||
      scope.prNodeId !== s.github.prNodeId
    )
      throw Error('scope_changed');
    const grantedAt = Date.now();
    return this.ports.store.mutateAuthority({
      ...input,
      operatorId: 'ordinary:user',
      kind: 'pr-watch',
      fingerprint: createHash('sha256')
        .update(JSON.stringify(['standing', owner.id, input]))
        .digest('hex'),
      assertCurrent: () => {
        current();
        this.ports.assertConversation(s);
        if (!isDeepStrictEqual(scope, this.ports.connection(s))) throw Error('scope_changed');
      },
      change: (previous) => ({
        version: 1,
        id: previous?.id ?? randomUUID(),
        revision: (previous?.revision ?? 0) + 1,
        kind: 'pr-watch',
        subscriptionId: s.id,
        conversationId: s.conversationId,
        issuer: {
          realm: 'standing',
          subject: 'pr-owner-chat',
          grantedBy: input.grantedBy,
          grantedAt,
          authSessionId: owner.id,
          authExpiresAt: owner.expiresAt,
        },
        scope,
        settingsDigest: null,
        maxAttemptsPerBatch: null,
        maxCommandsPerHour: null,
        expiresAt: null,
        revokedAt: null,
      }),
    });
  }
  revoke(auth: AuthSession, input: Revoke) {
    this.interactive(auth);
    // Revoking retained operator consent must remain possible after an account,
    // connection or execution context disappears. Renewal still checks all three.
    this.ports.store.read('ordinary:user', input.conversationId, input.subscriptionId);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(['revoke', 'ordinary:user', input]))
      .digest('hex');
    this.ports.store.beginWatchRevocation({
      ...input,
      operatorId: 'ordinary:user',
      fingerprint,
      assertCurrent: () => this.interactive(auth),
    });
    const result = this.ports.store.mutateAuthority({
      ...input,
      operatorId: 'ordinary:user',
      kind: 'pr-watch',
      fingerprint,
      assertCurrent: () => this.interactive(auth),
      change: (previous) => {
        if (!previous) throw Error('authority_unavailable');
        return { ...previous, revision: previous.revision + 1, revokedAt: Date.now() };
      },
    });
    return result;
  }
  /** `terminal` admits a finished (merged or closed) subscription for delivery
   * of its final milestone wake only; observation always requires watching. */
  capture(
    conversationId: string,
    subscriptionId: string,
    terminal = false,
  ): (() => void) & { authority: PrMonitorAuthority } {
    const saved = this.ports.store.authority(subscriptionId, 'pr-watch');
    if (!saved) throw Error('authority_unavailable');
    const check = () => {
      if (this.ports.store.pendingWatchRevocation(subscriptionId))
        throw Error('authority_unavailable');
      if (!this.ports.hasPersistentRevocationAuthority()) throw Error('authority_unavailable');
      const s = this.subscription(conversationId, subscriptionId);
      const current = this.ports.store.authority(subscriptionId, 'pr-watch');
      if (
        !current ||
        !isDeepStrictEqual(current, saved) ||
        current.revokedAt !== null ||
        (current.expiresAt !== null && current.expiresAt <= Date.now()) ||
        // Standing (auto-Watch) observation continues while its connection is
        // valid; only wakes need the owner login to be current.
        (current.issuer.realm === 'ordinary' &&
          !this.ports.isLoginCurrent({
            id: current.issuer.authSessionId,
            expiresAt: current.issuer.authExpiresAt,
          })) ||
        (s.lifecycle !== 'watching' &&
          !(terminal && (s.lifecycle === 'merged' || s.lifecycle === 'closed'))) ||
        s.watch?.id !== current.id ||
        s.watch.revision !== current.revision
      )
        throw Error('authority_unavailable');
      if (!isDeepStrictEqual(current.scope, this.ports.connection(s)))
        throw Error('connection_unavailable');
    };
    check();
    return Object.assign(check, { authority: saved });
  }
}
