import { z } from 'zod';
import {
  CollaborationSnapshotDraftSchema,
  type CollaborationSnapshotSelection,
} from '@mitzo/protocol';
import type { ConsultationInput } from './specialist-consultation-contract.js';
import { snapshotMaterial } from './collaboration-context-input.js';
import { isGitBranchName } from './git-branch.js';

const oid = z.string().regex(/^[a-f0-9]{40}$/);
const branch = z.string().min(1).refine(isGitBranchName);
/** The reviewed head a consultation is pinned to: the exact commit the
 * reviewer's checkout starts from, its base-branch tip and merge base, and how
 * the base..head diff reached the assignment. `headRef` is the lead's branch
 * name for display only; `diffBytes` counts the diff text included, before
 * JSON escaping. */
export const SpecialistEnvelopeHeadSchema = z.strictObject({
  headOid: oid,
  headRef: branch.optional(),
  baseBranch: branch,
  baseTipOid: oid,
  mergeBaseOid: oid,
  diff: z.enum(['included', 'truncated', 'omitted_no_budget', 'not_requested']),
  diffBytes: z.number().int().nonnegative(),
});
export type SpecialistEnvelopeHead = z.infer<typeof SpecialistEnvelopeHeadSchema>;

export const SpecialistContextEnvelopeSchema = z
  .strictObject({
    version: z.literal(1),
    draft: CollaborationSnapshotDraftSchema,
    assignment: z.string(),
    head: SpecialistEnvelopeHeadSchema.optional(),
    headSection: z.string().optional(),
    reviewContribution: z.string(),
    text: z.string(),
  })
  .refine((value) => (value.head === undefined) === (value.headSection === undefined), {
    message: 'Context head changed',
    path: ['head'],
  })
  .refine(
    (value) =>
      value.text === value.assignment + (value.headSection ?? '') + value.reviewContribution,
    'Context text changed',
  );
export type SpecialistContextEnvelope = z.infer<typeof SpecialistContextEnvelopeSchema>;

/** Only generated assignment copies are removed. Source text, pins, attribution
 * and review evidence are never searched, shortened or rewritten. Joining alone
 * starts no inference; the complete assignment arrives with the explicit reply. */
export function specialistContextSelection(
  input: ConsultationInput,
  sourceConversationId: string,
  boundary: CollaborationSnapshotSelection['boundary'],
  expectedMembershipRevision: number,
): CollaborationSnapshotSelection {
  return {
    requestId: input.requestId,
    expectedMembershipRevision,
    sourceConversationId,
    boundary,
    mode: 'selected',
    messageIds: input.messageIds,
    artifacts: input.artifacts,
    purpose: `Specialist consultation: ${input.role}`,
    joiningBrief: 'Use this selected evidence for the assignment in the explicit requested reply.',
  };
}

export function buildSpecialistContextEnvelope(
  draft: SpecialistContextEnvelope['draft'],
  input: ConsultationInput,
  contributions?: readonly unknown[],
  head?: { head: SpecialistEnvelopeHead; headSection: string },
): SpecialistContextEnvelope {
  if (input.reviewOf && !contributions?.length)
    throw Error('Independent review requires a completed attributed contribution');
  const reviewContribution = input.reviewOf
    ? '\n\nIndependent review of attributed contribution:\n' +
      JSON.stringify({ requestId: input.reviewOf, contributions })
    : '';
  const headSection = head?.headSection ?? '';
  return {
    version: 1,
    draft: structuredClone(draft),
    assignment: input.assignment,
    ...(head ? { head: head.head, headSection: head.headSection } : {}),
    reviewContribution,
    text: input.assignment + headSection + reviewContribution,
  };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const stringBytes = (value: string) => bytes(value) - 2;
/** Exact UTF-8 accounting of the complete selected-context envelope, including
 * JSON escaping, encoded artifact content, attribution and framing. This is the
 * policy's selected-context ceiling, not native model/token capacity: ordinary
 * boot instructions, tools and delivery framing retain their separate owners. */
export function measureSpecialistContextEnvelope(
  envelope: SpecialistContextEnvelope,
  limitBytes: number,
) {
  const context = snapshotMaterial(envelope.draft);
  const totalBytes = bytes({ context, text: envelope.text });
  const material = {
    sourceMetadata:
      bytes(context.sourceConversationId) + bytes(context.boundary) + bytes(context.summary),
    purpose: stringBytes(context.purpose),
    joiningBrief: stringBytes(context.joiningBrief),
    messages: bytes(context.messages),
    artifacts: bytes(context.artifacts),
    assignment: stringBytes(envelope.assignment),
    headSection: stringBytes(envelope.headSection ?? ''),
    reviewContribution: stringBytes(envelope.reviewContribution),
  };
  return {
    version: 1 as const,
    encoding: 'utf8' as const,
    scope: 'specialist_selected_context' as const,
    limitBytes,
    totalBytes,
    excessBytes: Math.max(0, totalBytes - limitBytes),
    components: {
      ...material,
      framing: totalBytes - Object.values(material).reduce((sum, n) => sum + n, 0),
    },
    messages: context.messages.map((m) => ({ messageId: m.messageId, bytes: bytes(m) })),
    artifacts: context.artifacts.map((a) => ({
      artifactId: a.artifactId,
      revision: a.revision,
      bytes: bytes(a),
      contentBytes: a.sizeBytes,
    })),
  };
}
export type SpecialistContextReport = ReturnType<typeof measureSpecialistContextEnvelope>;

export class SpecialistContextLimitError extends Error {
  readonly code = 'context_limit';
  readonly outcome: 'not_started' | 'existing_request';
  constructor(
    readonly report: SpecialistContextReport,
    noStart: boolean,
  ) {
    super(
      `Selected context is ${report.totalBytes} bytes, exceeding the approved ${report.limitBytes}-byte limit by ${report.excessBytes} bytes. Narrow the assignment or explicitly select less evidence; nothing was truncated.`,
    );
    this.outcome = noStart ? 'not_started' : 'existing_request';
  }
}
export function assertSpecialistContextLimit(
  envelope: SpecialistContextEnvelope,
  limit: number,
  noStart: boolean,
) {
  const report = measureSpecialistContextEnvelope(envelope, limit);
  if (report.excessBytes) throw new SpecialistContextLimitError(report, noStart);
  return report;
}

/** Minimum headroom before a requested diff is embedded; below it the section
 * names the repository workspace instead of squeezing out the assignment. */
export const DIFF_MIN_SECTION_BYTES = 256;

/** Render the reviewed-head framing the assignment carries. The diff is one
 * way to see the change, never the only one: the reviewer's checkout starts at
 * the head and the section always names where the full context lives. */
export function specialistHeadSection(head: SpecialistEnvelopeHead, diffText?: string): string {
  const header =
    `\n\nReviewed head: ${head.headOid}` +
    (head.headRef ? ` on branch ${head.headRef}` : '') +
    `\nBase branch ${head.baseBranch} at ${head.baseTipOid}; merge base ${head.mergeBaseOid}.`;
  if (head.diff === 'not_requested')
    return (
      header +
      '\nThe profile recipe did not request the diff; the repository workspace holds the full change.'
    );
  if (head.diff === 'omitted_no_budget')
    return (
      header +
      '\nThe selected-context byte limit leaves no room for the diff; the repository workspace holds the full change.'
    );
  if (diffText === undefined) throw Error('Reviewed-head diff section requires its text');
  return header + `\nDiff ${head.mergeBaseOid}..${head.headOid}:\n` + diffText;
}

/** Fit the largest diff prefix into the remaining envelope budget. `limitBytes`
 * is the whole envelope's ceiling; `totalBytesFor(diffText)` returns the full
 * envelope's measured size with `diffText` embedded. Escaping is monotone in
 * the prefix byte length, so binary search finds the exact boundary. The
 * truncation marker is always present, naming included and at-least sizes. */
export function fitSpecialistHeadDiff(
  raw: { text: string; truncated: boolean; totalBytesAtLeast: number },
  limitBytes: number,
  totalBytesFor: (diffText: string) => number,
): { text: string; includedBytes: number } {
  const rawBytes = Buffer.byteLength(raw.text, 'utf8');
  const buffer = Buffer.from(raw.text, 'utf8');
  const marker = (included: number) =>
    `\n\n[diff truncated: ${included} of at least ${raw.totalBytesAtLeast} bytes included; the rest of the diff is in the repository workspace]`;
  // Never split a UTF-8 sequence: a trailing continuation byte whose lead
  // byte's full sequence does not fit, or a trailing lone lead byte, drops its
  // whole partial sequence instead of decoding to U+FFFD.
  const sequenceLength = (byte: number) => (byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2);
  const prefix = (end: number) => {
    const view = buffer.subarray(0, end);
    let stop = view.length;
    if (stop > 0) {
      const byte = view[stop - 1]!;
      if ((byte & 0xc0) === 0x80) {
        let lead = stop - 1;
        while (lead > 0 && (view[lead]! & 0xc0) === 0x80) lead--;
        const leadByte = view[lead]!;
        if ((leadByte & 0xc0) !== 0xc0 || lead + sequenceLength(leadByte) > stop) stop = lead;
      } else if ((byte & 0xc0) === 0xc0 && stop - 1 + sequenceLength(byte) > stop) stop--;
    }
    return view.subarray(0, stop).toString('utf8');
  };
  // A diff the mirror already cut always carries the marker, even when its
  // capped text happens to fit: the reviewer must never mistake a cut for the
  // whole change.
  if (!raw.truncated && totalBytesFor(raw.text) <= limitBytes)
    return { text: raw.text, includedBytes: rawBytes };
  if (totalBytesFor(marker(0)) > limitBytes)
    // Even the marker alone does not fit: still state the truncation rather
    // than silently dropping it.
    return { text: marker(0), includedBytes: 0 };
  let lo = 0;
  let hi = rawBytes;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (totalBytesFor(prefix(mid) + marker(mid)) <= limitBytes) lo = mid;
    else hi = mid - 1;
  }
  // The marker reports the bytes actually included, after any UTF-8 boundary
  // backup shrank the cut.
  const included = prefix(lo);
  const includedBytes = Buffer.byteLength(included, 'utf8');
  return { text: included + marker(includedBytes), includedBytes };
}

/** Re-fit a reviewed head's section for an independent review envelope. The
 * review reuses the head's facts verbatim (same head, base tip and merge base,
 * with no repository or mirror work), but the prior diff was fitted to the
 * original consultation's budget: the review envelope adds the reviewed
 * contributions and its own assignment, so a verbatim section would overflow
 * the approved limit and the lead could not fix it by narrowing the selection.
 * `build` composes the candidate envelope exactly the way preflight does. */
export function refitSpecialistReviewHead(
  prior: SpecialistEnvelopeHead,
  priorSection: string,
  build: (candidate: {
    head: SpecialistEnvelopeHead;
    headSection: string;
  }) => SpecialistContextEnvelope,
  limitBytes: number,
): { head: SpecialistEnvelopeHead; headSection: string } {
  if (prior.diff === 'not_requested' || prior.diff === 'omitted_no_budget')
    return { head: prior, headSection: specialistHeadSection(prior) };
  const anchor = `Diff ${prior.mergeBaseOid}..${prior.headOid}:\n`;
  const at = priorSection.indexOf(anchor);
  if (at < 0) throw Error('Reviewed-head section lost its diff anchor');
  let text = priorSection.slice(at + anchor.length);
  const marked =
    /\n\n\[diff truncated: (\d+) of at least (\d+) bytes included; the rest of the diff is in the repository workspace\]$/.exec(
      text,
    );
  if (marked) text = text.slice(0, marked.index);
  const raw = {
    text,
    truncated: prior.diff === 'truncated' || Boolean(marked),
    totalBytesAtLeast: marked ? Number(marked[2]) : prior.diffBytes,
  };
  const headerOnly = { ...prior, diff: 'not_requested' as const, diffBytes: 0 };
  const available =
    limitBytes -
    measureSpecialistContextEnvelope(
      build({ head: headerOnly, headSection: specialistHeadSection(headerOnly) }),
      limitBytes,
    ).totalBytes;
  if (available < DIFF_MIN_SECTION_BYTES) {
    const omitted = { ...prior, diff: 'omitted_no_budget' as const, diffBytes: 0 };
    return { head: omitted, headSection: specialistHeadSection(omitted) };
  }
  const fitting = { ...prior, diff: 'truncated' as const };
  const totalBytesFor = (diffText: string) =>
    measureSpecialistContextEnvelope(
      build({ head: fitting, headSection: specialistHeadSection(fitting, diffText) }),
      limitBytes,
    ).totalBytes;
  const fitted = fitSpecialistHeadDiff(raw, limitBytes, totalBytesFor);
  const head: SpecialistEnvelopeHead = {
    ...prior,
    diff: fitted.text === raw.text ? 'included' : 'truncated',
    diffBytes: fitted.includedBytes,
  };
  return { head, headSection: specialistHeadSection(head, fitted.text) };
}

/** Named refusal when a consultation's reviewed head cannot be resolved or its
 * diff cannot be read: thrown before any receipt, workspace preview, model
 * admission or dispatch, so no allowance slot is consumed. */
export class ConsultationHeadUnavailableError extends Error {
  readonly code = 'consultation_head_unavailable';
  readonly outcome: 'not_started' | 'existing_request';
  constructor(
    readonly detail: { headOid?: string; reason: string },
    noStart: boolean,
    options?: { cause?: unknown },
  ) {
    super(
      `The consultation head could not be resolved: ${detail.reason}` +
        (detail.headOid ? ` (requested head ${detail.headOid})` : '') +
        '. Push the head to GitHub and pass headOid explicitly, then retry. ' +
        (noStart
          ? 'No consultation, workspace or dispatch was started.'
          : 'The existing request is retained; inspect it before recovery. Earlier effects are not cleared.'),
      options,
    );
    this.outcome = noStart ? 'not_started' : 'existing_request';
  }
}
