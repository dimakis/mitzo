import { z } from 'zod';
import {
  PrMonitorAuthoritySchema,
  PrMonitorDeliveryReceiptSchema,
  type PrMonitorDeliveryReceipt,
  PrMonitorFindingSchema,
  PrMonitorSnapshotSchema,
  PrMonitorSubscriptionSchema,
  PR_MONITOR_CAUSE_PATTERN,
  PR_MONITOR_FIELD_PATTERN,
  type PrMonitorProjection,
} from './pr-monitor.js';

/**
 * Client view of the passive PR Watch projection owned by the server monitor.
 * The wire schemas validate every response before it is rendered; the pure
 * derivations below are the single place that turns a projection into status,
 * attention and control state for desktop and phone.
 */
const reference = z.string().trim().min(1).max(200);
const count = z.number().int().nonnegative();
const timestamp = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const PR_MONITOR_DIAGNOSTIC_CODES = [
  'rate_limited',
  'read_failed',
  'authority_unavailable',
  'connection_unavailable',
  'conversation_unavailable',
  'conversation_busy',
  'connection_busy',
  'head_changed',
  'incomplete',
  'retention_limit',
  'quota_delayed',
] as const;

/** Wake delivery receipt, owned by the delivery slice (#1493). Optional on the
 * projection, so a server without delivery renders "unavailable". */
export const PrMonitorDeliveryViewSchema = PrMonitorDeliveryReceiptSchema;
export type PrMonitorDeliveryView = PrMonitorDeliveryReceipt;

export const PrMonitorProjectionWireSchema = z
  .object({
    version: z.literal(1),
    hiddenEvents: count,
    compactedEvents: count,
    revocationPending: z
      .strictObject({
        requestId: reference,
        expectedRevision: count.min(1),
        expectedAuthorityRevision: count,
      })
      .nullable(),
    baselinePending: z.boolean(),
    failureCount: count,
    subscription: PrMonitorSubscriptionSchema,
    snapshot: PrMonitorSnapshotSchema.nullable(),
    events: z
      .array(
        PrMonitorFindingSchema.extend({
          version: z.literal(1),
          id: reference,
          subscriptionId: z.uuid(),
          headSha: sha,
          generation: count.min(1),
          evidenceDigest: digest,
          observedAt: timestamp,
          disposition: z.enum(['status_only', 'actionable', 'recovered', 'superseded']),
        }),
      )
      .max(50),
    outbox: z
      .strictObject({
        eventIds: z.array(reference),
        eligibilityRevision: count,
        eligibilityDigest: digest,
        headSha: sha,
        generation: count.min(1),
        availableAt: timestamp,
        firstObservedAt: timestamp,
        overflow: count,
      })
      .nullable(),
    refreshState: z.enum(['current', 'partial', 'stale', 'quota_delayed', 'backoff', 'blocked']),
    diagnostic: z
      .strictObject({
        code: z.enum(PR_MONITOR_DIAGNOSTIC_CODES),
        stage: z.enum(['read', 'publish', 'reconcile']),
        nextRefreshAt: timestamp.nullable(),
        cause: z.string().regex(PR_MONITOR_CAUSE_PATTERN).optional(),
        field: z.string().regex(PR_MONITOR_FIELD_PATTERN).optional(),
      })
      .nullable(),
    counters: z.object({
      observations: count,
      distinctEvents: count,
      modelTurns: z.literal(0),
      wakes: count.optional(),
    }),
    delivery: PrMonitorDeliveryViewSchema.nullable().optional(),
    watchRevokedAt: timestamp.nullable().optional(),
    watchOwnerExpiresAt: timestamp.nullable().optional(),
    watchOwnerCurrent: z.boolean().optional(),
    supersededBy: z
      .strictObject({ conversationId: reference, at: timestamp })
      .nullable()
      .optional(),
    coveredBy: z
      .strictObject({ conversationId: reference, subscriptionId: z.uuid() })
      .nullable()
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.events.some((event) => event.subscriptionId !== value.subscription.id))
      ctx.addIssue({ code: 'custom', message: 'Evidence belongs to another subscription' });
  });
/** The shared projection now carries delivery, wakes and watchRevokedAt. */
export type PrMonitorProjectionView = PrMonitorProjection;

export const PrMonitorInventorySchema = z.object({
  executionAvailable: z.boolean(),
  executionDigest: digest.nullable(),
  subscriptions: z.array(PrMonitorProjectionWireSchema).max(100),
});
export type PrMonitorInventory = {
  executionAvailable: boolean;
  executionDigest: string | null;
  subscriptions: PrMonitorProjectionView[];
};

/** Cross-chat read model for All pull requests. Titles are display-only. */
export const PrMonitorOverviewSchema = z.object({
  observedAt: timestamp,
  truncated: z.boolean(),
  items: z
    .array(
      z.object({
        conversationId: reference,
        conversationTitle: z.string().max(500).nullable(),
        projection: PrMonitorProjectionWireSchema,
      }),
    )
    .max(500),
});
export type PrMonitorOverview = {
  observedAt: number;
  truncated: boolean;
  items: {
    conversationId: string;
    conversationTitle: string | null;
    projection: PrMonitorProjectionView;
  }[];
};

/** v008 registration starts Watch; older servers also return the reviewed scope. */
export const PrMonitorRegistrationReceiptSchema = z.object({
  projection: PrMonitorProjectionWireSchema,
  reviewedScope: PrMonitorAuthoritySchema.shape.scope.optional(),
});

/** Display freshness. "Current" requires a recent complete successful refresh. */
export const PR_MONITOR_STALE_AFTER_MS = 10 * 60_000;

export type PrAttention =
  'failing' | 'needs_you' | 'in_progress' | 'ready' | 'quiet' | 'stopped' | 'done';
export type PrFreshness = {
  state: 'current' | 'stale' | 'error' | 'dependency' | 'pending';
  label: string;
  detail: string | null;
};
export type PrAuthorityControl = {
  state:
    | 'off'
    | 'on'
    | 'paused'
    | 'expired'
    | 'revoked'
    | 'revoking'
    | 'unavailable'
    /** Another chat's live Watch of this PR receives its wakes. */
    | 'superseded';
  label: string;
  detail: string;
  expiresAt: number | null;
};
export type PrMergeControl = {
  state: 'unavailable' | 'armed' | 'disarmed';
  label: string;
  detail: string;
};
export type PrWatchAction = {
  kind: 'start' | 'renew' | 'stop' | 'none';
  label: string;
};
export type PrMonitorStatus = {
  key: string;
  reference: string;
  url: string;
  title: string;
  headSha: string | null;
  headShort: string | null;
  lastSuccessfulRefreshAt: number | null;
  lifecycle: PrMonitorProjection['subscription']['lifecycle'];
  attention: PrAttention;
  needsYou: boolean;
  needsYouReason: string | null;
  ci: { state: string; label: string };
  review: { state: string; label: string };
  merge: { state: string; label: string };
  /** The commit-specific "Centaur final LGTM" status for the observed head. */
  gate: { state: string; label: string };
  /** Review threads opened on the observed head (resolution is not read). */
  threads: { count: number | null; label: string };
  /** CI passed, Centaur merge verdict and final LGTM, mergeable, current evidence. */
  gateReady: { ready: boolean; label: string };
  freshness: PrFreshness;
  watch: PrAuthorityControl;
  /** The Watch control's action (start, renew or stop), labelled as an action. */
  watchAction: PrWatchAction;
  autoFix: PrAuthorityControl;
  mergeWhenReady: PrMergeControl;
  delivery: { state: string; label: string; alert: boolean } | null;
};

const ciLabels: Record<string, string> = {
  none: 'No checks reported',
  pending: 'Checks running',
  passed: 'All checks passed',
  failed: 'Checks failing',
  partial: 'Checks partly reported',
};
const reviewLabels: Record<string, string> = {
  none: 'No open review findings',
  pending: 'Review pending',
  actionable: 'Review findings to address',
  partial: 'Review partly reported',
};
/** Centaur's recommendation for the current head (a review result, not a merge
 * authorization: merging still needs green CI and the exact-head merge gate). */
const verdictLabels: Record<'merge' | 'fix' | 'human_decision', string> = {
  merge: 'Centaur: merge',
  fix: 'Centaur: fix requested',
  human_decision: 'Centaur: human decision needed',
};
/** #1439's honest wording, adopted everywhere by the accepted v008 design. */
export const PR_RETAINED_EVIDENCE_LABEL = 'Retained evidence · may be stale';
export const PR_FIRST_OBSERVATION_LABEL = 'Waiting for first observation';
export const PR_FIRST_OBSERVATION_FAILED_LABEL = 'First observation failed · retrying';
const diagnosticText: Record<(typeof PR_MONITOR_DIAGNOSTIC_CODES)[number], string> = {
  rate_limited: 'GitHub rate limit reached.',
  read_failed: 'The last GitHub read failed.',
  authority_unavailable: 'Watch authority is unavailable for this PR.',
  connection_unavailable: 'The GitHub connection is unavailable or changed. Check Connections.',
  conversation_unavailable: 'This chat’s account or runtime changed. Refresh the chat.',
  conversation_busy: 'The chat is busy. Refresh is retrying.',
  connection_busy: 'The GitHub connection is changing. Refresh is retrying.',
  head_changed: 'The PR head changed during refresh.',
  incomplete: 'Evidence is incomplete.',
  retention_limit: 'Older evidence was compacted. Recent evidence is shown.',
  quota_delayed: 'Refresh is waiting for its GitHub quota.',
};
/** Base text plus the stable cause/field, so "incomplete" is never unexplained,
 * and for a scheduled retry how long it waits (for example for GitHub quota). */
function diagnosticDetail(d: NonNullable<PrMonitorProjectionView['diagnostic']>, now?: number) {
  const base = diagnosticText[d.code];
  const parts: string[] = [];
  if (d.cause) parts.push(`${d.cause}${d.field ? ` at ${d.field}` : ''}`);
  if (
    now !== undefined &&
    (d.code === 'quota_delayed' || d.code === 'rate_limited') &&
    d.nextRefreshAt !== null &&
    d.nextRefreshAt > now
  )
    parts.push(`next try in ${Math.max(1, Math.ceil((d.nextRefreshAt - now) / 60_000))} min`);
  if (!parts.length) return base;
  return `${base.replace(/\.$/, '')} (${parts.join('; ')}).`;
}
const gateLabels: Record<string, string> = {
  success: 'Centaur final LGTM: success',
  pending: 'Centaur final LGTM: pending',
  failure: 'Centaur final LGTM: failed',
  error: 'Centaur final LGTM: error',
  unverified: 'Centaur final LGTM: unverified (status App identity not configured)',
};
const dependencyCodes = new Set([
  'authority_unavailable',
  'connection_unavailable',
  'conversation_unavailable',
]);
const deliveryText: Record<PrMonitorDeliveryView['state'], string> = {
  // Includes wakes held by the per-chat hourly wake limit.
  queued: 'Queued: waiting for the chat to go idle or the hourly wake limit',
  delivered: 'Woke this chat',
  uncertain: 'Checking delivery',
  blocked: 'Wake blocked',
  failed: 'Wake failed',
  cancelled: 'Wake cancelled',
};
const deliveryReason: Record<string, string> = {
  authority_required: 'Watch is off',
  authority_expired: 'Watch expired',
  authority_revoked: 'Watch was stopped',
  runtime_unsupported: 'this chat’s runtime cannot be woken',
  conversation_unavailable: 'the chat is unavailable',
  permission_lost: 'permission was lost',
  openshell_detached: 'the sandbox is detached',
  admission_refused: 'the chat refused the wake',
  stale_head: 'a newer push superseded it',
  connection_unavailable: 'the GitHub connection was revoked or changed',
};

export function prMonitorKey(projection: Pick<PrMonitorProjection, 'subscription'>) {
  return `${projection.subscription.conversationId}:${projection.subscription.id}`;
}
export function prMonitorUrl(subscription: PrMonitorProjection['subscription']) {
  const { owner, name, pr } = subscription.github;
  return `https://github.com/${owner}/${name}/pull/${pr}`;
}

function authorityControl(
  ref: PrMonitorProjection['subscription']['watch'],
  now: number,
  kind: 'watch' | 'autoFix',
  revoking: boolean,
  revoked = false,
  paused = false,
  /** The login a standing Watch wakes the chat under has ended. */
  ownerLapsed = false,
): PrAuthorityControl {
  if (revoking)
    return {
      state: 'revoking',
      label: 'Stopping',
      detail: 'Stop requested. Waiting for confirmation.',
      expiresAt: ref?.expiresAt ?? null,
    };
  if (!ref)
    return kind === 'watch'
      ? {
          state: 'off',
          label: 'Off',
          detail: 'Not watching. Watch this PR to read its GitHub status.',
          expiresAt: null,
        }
      : {
          state: 'unavailable',
          label: 'Not available',
          detail:
            'Auto-fix needs its own bounded authority. This server has no auto-fix owner yet, so it stays off.',
          expiresAt: null,
        };
  if (revoked)
    return {
      state: 'revoked',
      label: 'Stopped',
      detail: 'Stopped. Status is no longer read. Watch this PR to resume.',
      expiresAt: null,
    };
  // Standing v008 Watch authorities carry no expiry (expiresAt null).
  const expiresAt: number | null = ref.expiresAt ?? null;
  // The chat was stopped (not the Watch): authority stands, reads are paused.
  if (paused)
    return {
      state: 'paused',
      label: 'Paused',
      detail: 'Paused while this chat is stopped. Stop removes Watch for this PR.',
      expiresAt,
    };
  if (expiresAt !== null && expiresAt <= now)
    return {
      state: 'expired',
      label: 'Expired',
      detail:
        kind === 'watch'
          ? 'Watch ended with its GitHub connection or chat. Renew watch to resume.'
          : 'Auto-fix authority expired.',
      expiresAt,
    };
  if (kind === 'watch' && ownerLapsed)
    return {
      state: 'expired',
      label: 'Expired',
      detail:
        'Watch expired: the sign-in it wakes this chat under has ended, so CI and review wakes are blocked. It renews by itself under your current Mitzo sign-in; if you are signed out, sign in (or Renew watch) to resume them.',
      expiresAt,
    };
  return {
    state: 'on',
    label: 'On',
    detail:
      kind === 'watch'
        ? 'Reads GitHub status only. Never pushes, fixes or merges.'
        : 'Reruns known-flaky jobs within its bounded authority.',
    expiresAt,
  };
}

/** Diagnostic cause: the connection changed after the Watch pinned it, by
 * more than an added repository (those are re-pinned by the server). */
export const PR_MONITOR_CONNECTION_REVISION_CHANGED = 'connection_revision_changed';
function connectionLostControl(
  diagnostic: PrMonitorProjectionView['diagnostic'],
  expiresAt: number | null,
): PrAuthorityControl {
  return diagnostic?.cause === PR_MONITOR_CONNECTION_REVISION_CHANGED
    ? {
        state: 'unavailable',
        label: 'Connection changed',
        detail:
          'Watch stopped reading: its GitHub connection changed after this Watch started (not just an added repository), so Renew cannot resume it. Review the change in Connections, or stop watching.',
        expiresAt,
      }
    : diagnostic?.nextRefreshAt === null
      ? // No recovery check is scheduled (normally: the automatic retries,
        // PR_MONITOR_AUTO_RESUME_LIMIT, are used up), so never promise that it
        // resumes by itself, nor claim how many checks ran.
        {
          state: 'unavailable',
          label: 'Connection unavailable',
          detail:
            'Watch stopped retrying: its GitHub connection was unavailable and no automatic check is scheduled. Once the connection is back, Renew resumes it, as does its chat publishing or pushing this PR again; if it was revoked, archived, reassigned or no longer covers this repository, review it in Connections or stop watching.',
          expiresAt,
        }
      : {
          state: 'unavailable',
          label: 'Connection unavailable',
          detail:
            'Watch paused reading: its GitHub connection was unavailable. It resumes by itself when the same connection is back (checked again after a growing delay of up to 30 minutes); if it was revoked, archived, reassigned or no longer covers this repository, review it in Connections or stop watching.',
          expiresAt,
        };
}
/** Stop always stays possible (revocation needs no connection). Renew is
 * offered only when no recorded cause rules it out. */
function connectionLostAction(diagnostic: PrMonitorProjectionView['diagnostic']): PrWatchAction {
  return diagnostic?.cause === PR_MONITOR_CONNECTION_REVISION_CHANGED
    ? watchAction('on')
    : watchAction('expired');
}

export function describePrMonitor(view: PrMonitorProjectionView, now: number): PrMonitorStatus {
  const s = view.subscription;
  const snap = view.snapshot;
  const headSha = snap?.headSha ?? s.head?.sha ?? null;
  const closed = s.lifecycle === 'closed' || s.lifecycle === 'merged' || s.lifecycle === 'removed';
  const ci = snap?.ci ?? 'none';
  const review = snap?.review ?? 'none';
  const merged = snap?.state === 'merged' || s.lifecycle === 'merged';
  const diagnostic = view.diagnostic;
  // A stopped Watch and a stopped chat both leave the row 'paused' with its
  // authority reference; only the authority's own revokedAt tells them apart.
  // Servers without watchRevokedAt are treated as paused, never as revoked.
  const paused = s.lifecycle === 'paused';
  // Wakes are admitted only while the Watch's owner login is current: not
  // expired and not revoked (logout, passphrase or secret rotation). The
  // server reports that with the delivery owner's own check; its expiry time
  // also lapses between reads. Older servers only say so in a blocked wake.
  const ownerLapsed =
    view.watchOwnerCurrent === false ||
    (view.watchOwnerExpiresAt != null && view.watchOwnerExpiresAt <= now) ||
    (view.watchOwnerCurrent === undefined &&
      view.watchOwnerExpiresAt == null &&
      view.delivery?.state === 'blocked' &&
      view.delivery.reason === 'authority_expired');
  const authority = authorityControl(
    s.watch,
    now,
    'watch',
    Boolean(view.revocationPending),
    paused && view.watchRevokedAt != null,
    paused && view.watchRevokedAt == null,
    ownerLapsed,
  );
  // A Watch that lost its GitHub connection is neither on nor expired:
  // Renew cannot fix it, so say what happened instead of "Expired".
  const connectionLost =
    s.lifecycle === 'unavailable' &&
    diagnostic?.code === 'connection_unavailable' &&
    (authority.state === 'on' || authority.state === 'expired');
  // A Watch that is not live itself, while another chat's live Watch of the
  // same PR receives its wakes (the PR changed owner chat), needs nothing from
  // the operator: never Expired, Renew or Needs you. A Watch retired because
  // another chat took the PR over says so instead of "Stopped".
  const retired =
    !!view.supersededBy && paused && view.watchRevokedAt != null && !view.revocationPending;
  const covered =
    !!view.coveredBy &&
    !view.revocationPending &&
    (retired ||
      connectionLost ||
      authority.state === 'expired' ||
      authority.state === 'paused' ||
      (s.lifecycle === 'unavailable' && authority.state === 'on'));
  const watch: PrAuthorityControl =
    retired || covered
      ? {
          state: 'superseded',
          label: 'Watched in another chat',
          detail: covered
            ? 'Another chat now watches this PR and receives its CI and review wakes. Nothing to renew here.'
            : 'Another chat took this PR over and watches it now. This chat no longer receives its wakes.',
          expiresAt: authority.expiresAt,
        }
      : connectionLost
        ? connectionLostControl(diagnostic, authority.expiresAt)
        : authority;
  const autoFix = authorityControl(s.autoFix, now, 'autoFix', false);

  // Retained evidence is always labelled with its age by the renderer and is
  // never presented as current unless the last refresh is complete and recent.
  // Watch-owned states come first, so a pending Stop, an expired Watch or a
  // paused chat never renders as a failing "Blocked" dependency.
  // Only a standing Watch (reference without an expiry) is still observed
  // after its owner login lapses: consent keeps reading GitHub, so its
  // evidence keeps its own freshness. A legacy bounded Watch stops being
  // observed when its login is revoked, so it falls back to retained evidence.
  const observing =
    watch.state === 'on' ||
    (watch.state === 'expired' && ownerLapsed && s.watch?.expiresAt === null);
  let freshness: PrFreshness;
  if (!observing)
    freshness =
      s.lastSuccessfulRefreshAt === null
        ? { state: 'pending', label: PR_FIRST_OBSERVATION_LABEL, detail: watch.detail }
        : { state: 'stale', label: PR_RETAINED_EVIDENCE_LABEL, detail: watch.detail };
  else if (diagnostic && (dependencyCodes.has(diagnostic.code) || view.refreshState === 'blocked'))
    freshness = {
      state: 'dependency',
      label: 'Blocked',
      detail: diagnosticDetail(diagnostic, now),
    };
  else if (diagnostic && (diagnostic.code === 'read_failed' || view.refreshState === 'backoff'))
    freshness = {
      state: 'error',
      label: PR_RETAINED_EVIDENCE_LABEL,
      detail: diagnosticDetail(diagnostic, now),
    };
  else if (s.lastSuccessfulRefreshAt === null)
    // A failing first observation is an error, never an indefinite "waiting".
    freshness =
      diagnostic && ['incomplete', 'head_changed'].includes(diagnostic.code)
        ? {
            state: 'error',
            label: PR_FIRST_OBSERVATION_FAILED_LABEL,
            detail: diagnosticDetail(diagnostic, now),
          }
        : {
            state: 'pending',
            label: PR_FIRST_OBSERVATION_LABEL,
            detail: diagnostic ? diagnosticDetail(diagnostic, now) : null,
          };
  else if (
    view.refreshState !== 'current' ||
    (!closed && now - s.lastSuccessfulRefreshAt > PR_MONITOR_STALE_AFTER_MS)
  )
    freshness = {
      state: 'stale',
      label: PR_RETAINED_EVIDENCE_LABEL,
      detail: diagnostic
        ? diagnosticDetail(diagnostic, now)
        : view.refreshState === 'partial'
          ? diagnosticText.incomplete
          : null,
    };
  else freshness = { state: 'current', label: 'Current', detail: null };

  const mergeArmedHead = s.merge?.headSha ?? null;
  const mergeWhenReady: PrMergeControl = mergeArmedHead
    ? mergeArmedHead === headSha
      ? {
          state: 'armed',
          label: 'Armed',
          detail: `Merges only through the exact-head merge gate for ${mergeArmedHead.slice(0, 7)}.`,
        }
      : {
          state: 'disarmed',
          label: 'Disarmed by new push',
          detail: `Armed for ${mergeArmedHead.slice(0, 7)}; the head is now ${headSha?.slice(0, 7) ?? 'unknown'}. Arm it again for the new head.`,
        }
    : {
        state: 'unavailable',
        label: 'Not available',
        detail:
          'Merge when ready needs its own landing authorization through the exact-head merge gate. This server has no landing owner yet.',
      };

  const verdict = snap?.verdict ?? null;
  const conflict = snap?.state === 'open' && snap.mergeable === false;
  const ready =
    !closed &&
    snap?.state === 'open' &&
    ci === 'passed' &&
    review === 'none' &&
    !conflict &&
    freshness.state === 'current';
  const delivery = view.delivery
    ? {
        state: view.delivery.state,
        label:
          deliveryText[view.delivery.state] +
          (view.delivery.reason
            ? `: ${deliveryReason[view.delivery.reason] ?? view.delivery.reason}`
            : ''),
        alert: ['blocked', 'failed', 'cancelled'].includes(view.delivery.state),
      }
    : null;

  // A Watch the user stopped (or never started) is not monitored: its retained
  // evidence must not count as watched, drive urgency or ask for attention.
  // A superseded Watch is monitored by the other chat's row, not this one.
  const stopped =
    !closed && (watch.state === 'revoked' || watch.state === 'off' || watch.state === 'superseded');
  let needsYouReason: string | null = null;
  if (!closed && !stopped) {
    if (freshness.state === 'dependency') needsYouReason = freshness.detail;
    else if (watch.state === 'expired' || connectionLost) needsYouReason = watch.detail;
    else if (delivery?.alert) needsYouReason = delivery.label;
    else if (mergeWhenReady.state === 'disarmed') needsYouReason = mergeWhenReady.detail;
    else if (verdict === 'human_decision' && freshness.state === 'current')
      needsYouReason = 'Centaur asks for a human decision.';
    else if (ready && mergeWhenReady.state !== 'armed')
      needsYouReason = 'Ready for your merge decision.';
  }
  const attention: PrAttention = closed
    ? 'done'
    : stopped
      ? 'stopped'
      : ci === 'failed' ||
          conflict ||
          freshness.state === 'dependency' ||
          freshness.state === 'error'
        ? 'failing'
        : needsYouReason
          ? 'needs_you'
          : ready
            ? 'ready'
            : ci === 'pending' || review === 'pending' || review === 'actionable' || view.outbox
              ? 'in_progress'
              : 'quiet';

  return {
    key: prMonitorKey(view),
    reference: `${s.github.owner}/${s.github.name}#${s.github.pr}`,
    url: prMonitorUrl(s),
    title: snap?.title || `Pull request #${s.github.pr}`,
    headSha,
    headShort: headSha?.slice(0, 7) ?? null,
    lastSuccessfulRefreshAt: s.lastSuccessfulRefreshAt,
    lifecycle: s.lifecycle,
    attention,
    needsYou: needsYouReason !== null,
    needsYouReason,
    ci: { state: ci, label: snap ? ciLabel(ci, snap.checks) : 'Unknown' },
    review: {
      // A merge verdict that still lists follow-ups is not a clean LGTM.
      state:
        verdict === 'merge' && snap?.centaurIssues
          ? 'centaur_merge_followups'
          : verdict
            ? `centaur_${verdict}`
            : review,
      label: !snap
        ? 'Unknown'
        : verdict === 'merge' && snap.centaurIssues === 0
          ? 'Centaur: LGTM, no issues found'
          : verdict === 'merge' && snap.centaurIssues
            ? `Centaur: merge, ${snap.centaurIssues} follow-up${snap.centaurIssues === 1 ? '' : 's'} open`
            : verdict
              ? verdictLabels[verdict]
              : (reviewLabels[review] ?? review),
    },
    merge: {
      state: merged ? 'merged' : conflict ? 'conflict' : (snap?.state ?? 'unknown'),
      label: merged
        ? 'Merged'
        : snap?.state === 'closed'
          ? 'Closed without merge'
          : conflict
            ? 'Merge conflict with base'
            : mergeWhenReady.state === 'armed'
              ? 'Merge armed'
              : snap
                ? 'Open, not merged'
                : 'Unknown',
    },
    gate: {
      state: snap?.gate ?? 'none',
      label: !snap
        ? 'Unknown'
        : snap.gate
          ? gateLabels[snap.gate]
          : snap.gate === null
            ? 'Centaur final LGTM: not reported'
            : 'Not read yet',
    },
    threads: {
      count: snap?.threads ?? null,
      label:
        snap?.threads === undefined
          ? 'Unknown'
          : snap.threads === 0
            ? 'No review threads opened on this head (resolution not read)'
            : `${snap.threads} review ${snap.threads === 1 ? 'thread' : 'threads'} opened on this head (resolution not read)`,
    },
    gateReady: gateReadiness({
      closed,
      open: snap?.state === 'open',
      ci,
      verdict,
      gate: snap?.gate ?? null,
      centaurIssues: snap?.centaurIssues,
      threads: snap?.threads,
      mergeable: snap?.mergeable ?? null,
      current: freshness.state === 'current',
    }),
    freshness,
    watch,
    watchAction:
      connectionLost && watch.state !== 'superseded'
        ? connectionLostAction(diagnostic)
        : watchAction(watch.state),
    autoFix,
    mergeWhenReady,
    delivery,
  };
}

/** What tapping the Watch control does, named as the action (never the state,
 * which a user reads as "turn on"). Expired renews; only "Stop watching" stops. */
export function watchAction(state: PrAuthorityControl['state']): PrWatchAction {
  switch (state) {
    case 'expired':
      return { kind: 'renew', label: 'Renew watch' };
    case 'on':
    case 'paused':
      return { kind: 'stop', label: 'Stop watching' };
    case 'revoking':
      return { kind: 'none', label: 'Stopping…' };
    case 'off':
    case 'revoked':
      return { kind: 'start', label: 'Watch this PR' };
    case 'unavailable':
      return { kind: 'none', label: 'Not available' };
    case 'superseded':
      return { kind: 'none', label: 'Watched in another chat' };
  }
}

function ciLabel(
  ci: string,
  checks: { total: number; passed: number; failed: number; pending: number } | undefined,
) {
  if (!checks?.total) return ciLabels[ci];
  if (ci === 'failed') return `${checks.failed} of ${checks.total} checks failing`;
  if (ci === 'pending') return `${checks.pending} of ${checks.total} checks running`;
  if (ci === 'passed') return `All ${checks.total} checks passed`;
  return `${checks.passed} of ${checks.total} checks passed`;
}

/** Merge-gate readiness as PR Watch last observed it. Display evidence only:
 * merging still goes through the exact-head merge gate, which re-reads GitHub. */
function gateReadiness(input: {
  closed: boolean;
  open: boolean;
  ci: string;
  verdict: string | null;
  gate: string | null;
  centaurIssues: number | null | undefined;
  threads: number | undefined;
  mergeable: boolean | null;
  current: boolean;
}): { ready: boolean; label: string } {
  if (input.closed || !input.open) return { ready: false, label: 'Not open' };
  const missing: string[] = [];
  if (input.ci !== 'passed') missing.push('green CI');
  if (input.verdict !== 'merge') missing.push('Centaur merge verdict');
  // Landing rule (operator direction 2026-12-05): Centaur must report "LGTM —
  // no issues found". Enforced by MGMT's `pr_merge_gate` (dimakis/mgmt#383) and
  // by this repository's centaur-gate.yml status, scripts/pr-landing.mjs and
  // skills/land-pr (#1549); a merge verdict with follow-ups is not ready.
  else if (input.centaurIssues !== 0)
    missing.push(
      input.centaurIssues
        ? `${input.centaurIssues} Centaur follow-ups fixed`
        : 'a clean Centaur LGTM',
    );
  if (input.gate === 'unverified') missing.push('a verified Centaur final LGTM');
  else if (input.gate !== 'success') missing.push('Centaur final LGTM');
  if (input.mergeable !== true) missing.push('mergeable');
  if (!input.current) missing.push('current evidence');
  if (missing.length) return { ready: false, label: `Waiting for ${missing.join(', ')}` };
  // REST exposes no review-thread resolution: thread evidence is shown but
  // cannot decide readiness either way. The merge gate checks resolution.
  return {
    ready: true,
    label: `Gate-ready for this head · review-thread resolution not verified${
      input.threads ? ` (${input.threads} opened on this head)` : ''
    }`,
  };
}

const attentionRank: Record<PrAttention, number> = {
  failing: 0,
  needs_you: 1,
  in_progress: 2,
  ready: 3,
  quiet: 4,
  stopped: 5,
  done: 6,
};
/** Most urgent first, used by the header badge and every list. */
export function summarizePrMonitors(statuses: PrMonitorStatus[]) {
  const sorted = [...statuses].sort(
    (a, b) => attentionRank[a.attention] - attentionRank[b.attention] || a.key.localeCompare(b.key),
  );
  // Only monitored PRs count: closed and stopped rows stay listed but are
  // excluded from the header's watched count, urgency and needs-you count.
  const active = sorted.filter((s) => s.attention !== 'done' && s.attention !== 'stopped');
  return {
    sorted,
    watched: active.length,
    needsYou: active.filter((s) => s.needsYou).length,
    urgency: active[0]?.attention ?? null,
  };
}
