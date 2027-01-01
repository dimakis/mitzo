import { z } from 'zod';
import { SessionRuntimeBindingV2Schema } from './session-runtime-binding.js';

const reference = z.string().trim().min(1).max(200);
const revision = z.number().int().nonnegative();
const timestamp = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const PrMonitorAuthorityReferenceSchema = z.strictObject({
  id: z.uuid(),
  revision: revision.min(1),
  /** Null only for a standing (auto-Watch) authority, which is bounded by its
   * connection scope, the subscription lifecycle and Stop rather than a time. */
  expiresAt: timestamp.nullable(),
});
const OrdinaryIssuerSchema = z.strictObject({
  realm: z.literal('ordinary'),
  subject: z.literal('user'),
  authSessionId: reference,
  authExpiresAt: timestamp,
});
/** Auto-Watch: reading PR status needs no approval. The owning chat's operator
 * login is carried so wakes are admitted under it, as scheduled timers are. */
const StandingIssuerSchema = z.strictObject({
  realm: z.literal('standing'),
  subject: z.literal('pr-owner-chat'),
  grantedBy: z.enum(['agent-publish', 'operator']),
  grantedAt: timestamp,
  authSessionId: reference,
  authExpiresAt: timestamp,
});
export const PrMonitorSubscriptionSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  revision: revision.min(1),
  operatorId: reference,
  conversationId: reference,
  github: z.strictObject({
    connectionId: z.uuid(),
    identityRevision: reference,
    principalId: reference.optional(),
    repositoryId: reference,
    owner: z
      .string()
      .regex(/^[\w.-]+$/)
      .max(100),
    name: z
      .string()
      .regex(/^[\w.-]+$/)
      .max(100),
    pr: z.number().int().positive(),
    prNodeId: reference,
  }),
  head: z.strictObject({ sha, baseSha: sha, generation: revision.min(1) }).nullable(),
  execution: z.strictObject({
    binding: SessionRuntimeBindingV2Schema,
    selectionRevision: reference,
    profileRevision: reference,
    workspaceId: reference,
  }),
  watch: PrMonitorAuthorityReferenceSchema.nullable(),
  autoFix: PrMonitorAuthorityReferenceSchema.nullable(),
  merge: z.strictObject({ id: reference, headSha: sha, baseSha: sha }).nullable(),
  lifecycle: z.enum(['watching', 'paused', 'closed', 'merged', 'unavailable', 'removed']),
  lastAttemptAt: timestamp.nullable(),
  lastSuccessfulRefreshAt: timestamp.nullable(),
  nextRefreshAt: timestamp.nullable(),
  snapshotRevision: revision,
  eligibilityRevision: revision,
  eligibilityDigest: digest,
});
export type PrMonitorSubscription = z.infer<typeof PrMonitorSubscriptionSchema>;
export const PrMonitorAuthoritySchema = z
  .strictObject({
    version: z.literal(1),
    id: z.uuid(),
    revision: revision.min(1),
    kind: z.enum(['pr-watch', 'pr-auto-fix']),
    subscriptionId: z.uuid(),
    conversationId: reference,
    issuer: z.discriminatedUnion('realm', [OrdinaryIssuerSchema, StandingIssuerSchema]),
    scope: z.strictObject({
      connectionId: z.uuid(),
      connectionRevision: reference,
      githubPrincipalId: reference,
      repositoryId: reference,
      prNodeId: reference,
    }),
    settingsDigest: digest.nullable(),
    maxAttemptsPerBatch: z.number().int().positive().nullable(),
    maxCommandsPerHour: z.number().int().positive().nullable(),
    expiresAt: timestamp.nullable(),
    revokedAt: timestamp.nullable(),
  })
  .superRefine((value, ctx) => {
    const standing = value.issuer.realm === 'standing';
    if (
      // Ordinary consent is time-boxed within its login; standing Watch has no
      // expiry and may only be a read-only pr-watch authority.
      (!standing && (value.expiresAt === null || value.expiresAt > value.issuer.authExpiresAt)) ||
      (standing && (value.expiresAt !== null || value.kind !== 'pr-watch')) ||
      (value.kind === 'pr-watch' &&
        (value.settingsDigest !== null ||
          value.maxAttemptsPerBatch !== null ||
          value.maxCommandsPerHour !== null)) ||
      (value.kind === 'pr-auto-fix' &&
        (!value.settingsDigest || !value.maxAttemptsPerBatch || !value.maxCommandsPerHour))
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid monitor authority bounds' });
  });
export type PrMonitorAuthority = z.infer<typeof PrMonitorAuthoritySchema>;
/** Why a Watch was renewed under another login (durable audit). */
export type PrMonitorRenewalReason = 'login_expired' | 'login_revoked' | 'legacy_time_box_expired';
/** One durable Watch renewal record: the Watch, both logins and the reason. */
export type PrMonitorRenewalAudit = {
  kind: 'watch_renewed';
  subscriptionId: string;
  conversationId: string;
  authorityId: string;
  fromRevision: number;
  toRevision: number;
  reason: PrMonitorRenewalReason;
  trigger: 'tick' | 'agent_activity';
  fromIssuer: PrMonitorAuthority['issuer'];
  toIssuer: PrMonitorAuthority['issuer'];
  fromExpiresAt: number | null;
  scope: PrMonitorAuthority['scope'];
};
export const PrMonitorReferenceSchema = z.strictObject({
  kind: z.enum(['job', 'check', 'review', 'comment']),
  id: reference,
  url: z
    .url()
    .max(2048)
    .refine((value) => {
      const u = new URL(value);
      return (
        u.origin === 'https://github.com' &&
        !u.username &&
        !u.password &&
        !u.search &&
        (!u.hash || /^#(?:issuecomment-|discussion_r)[1-9][0-9]*$/.test(u.hash))
      );
    }),
});
/** Wake-worthy PR evidence on the current head. Problems (CI failure, review
 * findings, conflict, new thread) and milestones (CI green, merge verdict, PR
 * merged/closed) both wake the owning chat; each identity wakes once. */
export const PrMonitorFindingKindSchema = z.enum([
  'ci_failure',
  'review_actionable',
  'ci_passed',
  'review_approved',
  'merge_conflict',
  'review_thread',
  'pr_merged',
  'pr_closed',
]);
export type PrMonitorFindingKind = z.infer<typeof PrMonitorFindingKindSchema>;
/** Short human labels shared by wake text and the PR Watch UI. */
export const PR_MONITOR_EVENT_LABELS: Record<PrMonitorFindingKind, string> = {
  ci_failure: 'CI failed',
  review_actionable: 'Review needs changes',
  ci_passed: 'CI passed',
  review_approved: 'Review recommends merge',
  merge_conflict: 'Merge conflict',
  review_thread: 'New review thread',
  pr_merged: 'Merged',
  pr_closed: 'Closed',
};
/** Findings that remain deliverable after the PR leaves the open state. */
export const PR_MONITOR_TERMINAL_KINDS: readonly PrMonitorFindingKind[] = [
  'pr_merged',
  'pr_closed',
];
export const PrMonitorFindingSchema = z.strictObject({
  kind: PrMonitorFindingKindSchema,
  sourceIds: z.array(reference).min(1).max(20),
  summary: z.string().max(4096),
  references: z.array(PrMonitorReferenceSchema).max(20),
  truncated: z.boolean(),
});
export type PrMonitorFinding = z.infer<typeof PrMonitorFindingSchema>;
export const PrMonitorSnapshotSchema = z.strictObject({
  title: z.string().max(1024),
  state: z.enum(['open', 'closed', 'merged']),
  headSha: sha,
  baseSha: sha,
  complete: z.boolean(),
  observedAt: timestamp,
  ci: z.enum(['none', 'pending', 'passed', 'failed', 'partial']),
  review: z.enum(['none', 'pending', 'actionable', 'partial']),
  /** Latest eligible Centaur recommendation on this head, when one exists. */
  verdict: z.enum(['merge', 'fix', 'human_decision']).nullable().optional(),
  /** False when GitHub reports a merge conflict with the base; null while unknown. */
  mergeable: z.boolean().nullable().optional(),
  /** Latest check run per name plus commit statuses (gate excluded). */
  checks: z
    .strictObject({
      total: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(),
    })
    .optional(),
  /** The commit-specific "Centaur final LGTM" status; null when not reported. Only the
   * dedicated status App counts; "unverified" when that App login is not configured. */
  gate: z.enum(['success', 'pending', 'failure', 'error', 'unverified']).nullable().optional(),
  /** Top-level review threads opened on this head. REST exposes no resolution. */
  threads: z.number().int().nonnegative().optional(),
  /** Issues listed by the current Centaur report, non-blocking follow-ups
   * included. 0 means "LGTM — no issues found"; null when the report states no
   * count. The merge rule requires 0, so a merge verdict with follow-ups is not clean. */
  centaurIssues: z.number().int().nonnegative().nullable().optional(),
  /** Retired: no longer written or read (`ci` now counts skipped and neutral
   * as passed). Accepted so snapshots stored before the change still parse. */
  ciGate: z.enum(['none', 'pending', 'green', 'red']).optional(),
  /** When the pull request was opened. */
  openedAt: timestamp.optional(),
  /** The merge commit GitHub reported for a merged pull request. */
  mergeCommit: sha.optional(),
});
export type PrMonitorSnapshot = z.infer<typeof PrMonitorSnapshotSchema>;
export type PrMonitorEvent = PrMonitorFinding & {
  version: 1;
  id: string;
  subscriptionId: string;
  headSha: string;
  generation: number;
  evidenceDigest: string;
  observedAt: number;
  disposition: 'status_only' | 'actionable' | 'recovered' | 'superseded';
};
export type PrMonitorDiagnostic = {
  code:
    | 'rate_limited'
    | 'read_failed'
    | 'authority_unavailable'
    | 'connection_unavailable'
    | 'conversation_unavailable'
    // Transient: a turn or connection change is in flight. Retry with backoff.
    | 'conversation_busy'
    | 'connection_busy'
    | 'head_changed'
    | 'incomplete'
    | 'retention_limit'
    | 'quota_delayed';
  stage: 'read' | 'publish' | 'reconcile';
  nextRefreshAt: number | null;
  /** Stable machine cause for incomplete/read failures, e.g. "ci_check_head_mismatch". */
  cause?: string;
  /** The response field the cause refers to, e.g. "check_runs[3].head_sha". */
  field?: string;
};
/** Diagnostics about reading the pull request itself. They describe the one
 * shared observation of a PR, so every Watch of that PR reports the same one.
 * All other codes are about one Watch (its authority, chat, connection or
 * retained evidence) and stay with that Watch. */
export const PR_MONITOR_SHARED_DIAGNOSTIC_CODES = [
  'rate_limited',
  'read_failed',
  'head_changed',
  'incomplete',
  'quota_delayed',
] as const satisfies readonly PrMonitorDiagnostic['code'][];
/** A read failure of the PR itself (shared by every Watch of it). The same
 * codes at the publish stage describe applying evidence to one Watch (for
 * example an event conflict in its retained history) and stay with it. */
export const isSharedPrMonitorDiagnostic = (
  diagnostic: Pick<PrMonitorDiagnostic, 'code' | 'stage'>,
) =>
  diagnostic.stage === 'read' &&
  (PR_MONITOR_SHARED_DIAGNOSTIC_CODES as readonly string[]).includes(diagnostic.code);
export const PR_MONITOR_CAUSE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const PR_MONITOR_FIELD_PATTERN = /^[A-Za-z0-9_.[\]]{1,120}$/;
/** Observation outbox only. Delivery owns command allocation and native receipts. */
export type PrMonitorObservation = {
  compactedEvents: number;
  baselinePending: boolean;
  failureCount: number;
  subscription: PrMonitorSubscription;
  snapshot: PrMonitorSnapshot | null;
  events: PrMonitorEvent[];
  outbox: {
    eventIds: string[];
    eligibilityRevision: number;
    eligibilityDigest: string;
    headSha: string;
    generation: number;
    availableAt: number;
    firstObservedAt: number;
    overflow: number;
  } | null;
  refreshState: PrMonitorRefreshState;
  diagnostic: PrMonitorDiagnostic | null;
  counters: { observations: number; distinctEvents: number; modelTurns: 0 };
  /** Set when this Watch was retired because another chat took the PR over
   * (it pushed the PR's branch and started its own Watch). Absent on rows
   * stored before retirement existed. */
  supersededBy?: { conversationId: string; at: number } | null;
};
export type PrMonitorRefreshState =
  'current' | 'partial' | 'stale' | 'quota_delayed' | 'backoff' | 'blocked';
/**
 * The one observation of a pull request, shared by every Watch of it (same
 * operator, repository and PR). It is read once per refresh and fanned out to
 * each Watch's wake state; per-Watch state is limited to the subscription,
 * wake routing (head generation, events, outbox) and authority.
 */
export type PrMonitorSharedObservation = {
  version: 1;
  operatorId: string;
  repositoryId: string;
  prNodeId: string;
  snapshot: PrMonitorSnapshot | null;
  refreshState: PrMonitorRefreshState;
  /** Only shared (read) diagnostics; see PR_MONITOR_SHARED_DIAGNOSTIC_CODES. */
  diagnostic: PrMonitorDiagnostic | null;
  failureCount: number;
  lastAttemptAt: number | null;
  lastSuccessfulRefreshAt: number | null;
  /** When the PR is next due. Each Watch keeps its own nextRefreshAt as the
   * earliest time it may be the reader (its own backoff). */
  nextRefreshAt: number | null;
  observations: number;
  /** The Watch whose read produced the current snapshot. */
  readerSubscriptionId: string | null;
  /** When the evidence last differed from the previous read (an unchanged PR is
   * read less often). Absent on rows stored before this was recorded. */
  changedAt?: number;
  /** Since when a recorded wake has been held back by delayed evidence. The PR
   * is read before every other one until a read completes or fails for a
   * reason other than quota. */
  wakeWaitingAt?: number | null;
};
/** A finding as read. `occurredAt` is GitHub's own time for it, when GitHub
 * states one. It is never stored and is not part of the finding's identity. */
export type PrMonitorReadFinding = PrMonitorFinding & { occurredAt?: number };
/** Durable wake receipt, keyed to canonical event identities on one head
 * generation. Owned by the ordinary prompt queue, not by observation. */
export const PrMonitorDeliveryStateSchema = z.enum([
  'queued',
  'delivered',
  'blocked',
  'failed',
  'uncertain',
  'cancelled',
]);
export const PrMonitorDeliveryReasonSchema = z.enum([
  'authority_required',
  'authority_expired',
  'authority_revoked',
  'runtime_unsupported',
  'conversation_unavailable',
  'connection_unavailable',
  'permission_lost',
  'openshell_detached',
  'admission_refused',
  'stale_head',
]);
export type PrMonitorDeliveryReason = z.infer<typeof PrMonitorDeliveryReasonSchema>;
export const PrMonitorDeliveryReceiptSchema = z.strictObject({
  id: z.string().min(1).max(200),
  commandId: z.string().min(1).max(200).nullable(),
  eventIds: z.array(digest).min(1).max(20),
  headSha: sha,
  generation: revision.min(1),
  state: PrMonitorDeliveryStateSchema,
  reason: PrMonitorDeliveryReasonSchema.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type PrMonitorDeliveryReceipt = z.infer<typeof PrMonitorDeliveryReceiptSchema>;
/** Bounded shared view; event history stays with the persistence owner. Consumers
 * must check refreshState, eligibility revision and authority before delivery. */
export type PrMonitorProjection = Omit<PrMonitorObservation, 'counters'> & {
  version: 1;
  hiddenEvents: number;
  /** revokedAt of the current Watch authority (null when unrevoked or absent). */
  watchRevokedAt?: number | null;
  /** When the login the current Watch authority wakes the chat under ends
   * (its issuer's auth expiry). A standing Watch reference carries no expiry
   * of its own, so this is how a lapsed Watch is told apart from an active one. */
  watchOwnerExpiresAt?: number | null;
  /** Whether that login is current (unexpired and unrevoked), evaluated by
   * the application with the same check that admits wakes. Absent where the
   * application does not report it (store-only projections, older servers). */
  watchOwnerCurrent?: boolean;
  /** Another chat's live Watch of the same PR (same operator), when this
   * Watch is not live itself. That Watch receives the PR's wakes, so this one
   * needs nothing from the operator. Absent where the application does not
   * report it. */
  coveredBy?: { conversationId: string; subscriptionId: string } | null;
  /** Optional until every server exposes delivery: absent means unavailable. */
  delivery?: PrMonitorDeliveryReceipt | null;
  counters: PrMonitorObservation['counters'] & { wakes?: number };
  revocationPending: {
    requestId: string;
    expectedRevision: number;
    expectedAuthorityRevision: number;
  } | null;
};
