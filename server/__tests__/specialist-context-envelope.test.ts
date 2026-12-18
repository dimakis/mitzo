import { expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  buildSpecialistContextEnvelope,
  measureSpecialistContextEnvelope,
  assertSpecialistContextLimit,
  specialistContextSelection,
  specialistHeadSection,
  fitSpecialistHeadDiff,
  ConsultationHeadUnavailableError,
  SpecialistContextEnvelopeSchema,
} from '../specialist-context-envelope.js';
import { snapshotMaterial } from '../collaboration-context-input.js';

const input = {
  requestId: randomUUID(),
  role: 'reviewer',
  assignment: 'Review this.',
  messageIds: [],
  artifacts: [],
};
function draft(assignment = input.assignment) {
  const selection = specialistContextSelection(
    { ...input, assignment },
    'lead',
    { sequence: 0, messageId: null },
    1,
  );
  return {
    requestId: selection.requestId,
    sourceConversationId: selection.sourceConversationId,
    boundary: selection.boundary,
    mode: selection.mode,
    purpose: selection.purpose,
    joiningBrief: selection.joiningBrief,
    messages: [],
    artifacts: [],
    summary: null,
    capacity: { status: 'unverified' as const, reason: 'Not a token estimate' },
  };
}
it.each([-1, 0, 1])('enforces the 32000-byte ceiling at offset %i without truncation', (delta) => {
  const review = { ...input, reviewOf: randomUUID() };
  const contributions = [
    {
      text: '',
      profileId: 'planner',
      messageId: 'answer',
      source: { conversationId: 'planner-chat' },
    },
  ];
  const empty = buildSpecialistContextEnvelope(draft(), review, contributions);
  contributions[0].text = 'x'.repeat(
    32000 - measureSpecialistContextEnvelope(empty, 32000).totalBytes + delta,
  );
  const envelope = buildSpecialistContextEnvelope(draft(), review, contributions);
  const report = measureSpecialistContextEnvelope(envelope, 32000);
  expect(report.totalBytes).toBe(32000 + delta);
  expect(Object.values(report.components).reduce((sum, bytes) => sum + bytes, 0)).toBe(
    report.totalBytes,
  );
  expect(envelope.text).toContain(contributions[0].text);
  if (delta > 0)
    expect(() => assertSpecialistContextLimit(envelope, 32000, true)).toThrow('approved');
  else expect(assertSpecialistContextLimit(envelope, 32000, true)).toEqual(report);
});
it('counts UTF-8 and JSON escapes and preserves attributed evidence and artifact pins', () => {
  const content = '界🙂\n"é"';
  const sha256 = createHash('sha256').update(content).digest('hex');
  const source = {
    ...draft(),
    messages: [
      {
        messageId: 'm',
        conversationId: 'lead',
        sequence: 1,
        author: 'operator' as const,
        blocks: [{ blockId: 'b', content, sha256 }],
        source: null,
      },
    ],
    artifacts: [
      {
        artifactId: 'a',
        revision: 2,
        sha256,
        sourceConversationId: 'lead',
        mediaType: 'text/plain',
        sizeBytes: Buffer.byteLength(content),
        contentBase64: Buffer.from(content).toString('base64'),
      },
    ],
  };
  const review = { ...input, assignment: content, reviewOf: randomUUID() };
  const contributions = [
    {
      text: content,
      role: 'planner',
      profileId: 'p',
      revision: 3,
      accountId: 'account',
      model: 'model',
      messageId: 'answer',
      source: { conversationId: 'p-chat' },
    },
  ];
  const envelope = buildSpecialistContextEnvelope(source, review, contributions);
  const report = measureSpecialistContextEnvelope(envelope, 32000);
  expect(report.totalBytes).toBe(
    Buffer.byteLength(
      JSON.stringify({ context: snapshotMaterial(source), text: envelope.text }),
      'utf8',
    ),
  );
  expect(report.components.assignment).toBe(
    Buffer.byteLength(JSON.stringify(content).slice(1, -1)),
  );
  expect(report.messages).toEqual([
    { messageId: 'm', bytes: Buffer.byteLength(JSON.stringify(source.messages[0])) },
  ]);
  expect(report.artifacts[0]).toMatchObject({
    artifactId: 'a',
    revision: 2,
    contentBytes: Buffer.byteLength(content),
  });
  expect(envelope.draft).toEqual(source);
  expect(envelope.text).toContain(JSON.stringify({ requestId: review.reviewOf, contributions }));
  contributions[0].text = 'changed';
  expect(envelope.text).not.toContain('changed');
});
it('removes only constructed assignment copies, never matching source evidence', () => {
  const source = draft();
  const envelope = buildSpecialistContextEnvelope(source, input);
  expect(source.joiningBrief).not.toContain(input.assignment);
  expect(source.purpose).not.toContain(input.assignment);
  expect(envelope.text).toBe(input.assignment);
});

const head = {
  headOid: 'c'.repeat(40),
  headRef: 'mitzo/lead-1',
  baseBranch: 'main',
  baseTipOid: 'b'.repeat(40),
  mergeBaseOid: 'a'.repeat(40),
  diff: 'not_requested' as const,
  diffBytes: 0,
};
it('pins the reviewed head and its section into the envelope text and measure', () => {
  const headSection = specialistHeadSection(head);
  const envelope = buildSpecialistContextEnvelope(draft(), input, undefined, {
    head,
    headSection,
  });
  expect(SpecialistContextEnvelopeSchema.parse(envelope)).toEqual(envelope);
  expect(envelope.text).toBe(input.assignment + headSection);
  const report = measureSpecialistContextEnvelope(envelope, 32000);
  expect(report.components.headSection).toBe(
    Buffer.byteLength(JSON.stringify(headSection).slice(1, -1)),
  );
  expect(Object.values(report.components).reduce((sum, bytes) => sum + bytes, 0)).toBe(
    report.totalBytes,
  );
  // Legacy envelopes without a head still parse and measure, with a zero
  // head-section component instead of an absent key.
  const legacy = buildSpecialistContextEnvelope(draft(), input);
  expect(SpecialistContextEnvelopeSchema.parse(legacy)).toEqual(legacy);
  expect(measureSpecialistContextEnvelope(legacy, 32000).components.headSection).toBe(0);
});
it('rejects a head without its section and a text that dropped the section', () => {
  const headSection = specialistHeadSection(head);
  const envelope = buildSpecialistContextEnvelope(draft(), input, undefined, {
    head,
    headSection,
  });
  expect(() =>
    SpecialistContextEnvelopeSchema.parse({ ...envelope, headSection: undefined }),
  ).toThrow();
  expect(() =>
    SpecialistContextEnvelopeSchema.parse({ ...envelope, text: input.assignment }),
  ).toThrow();
});
it('renders the head section for every diff status', () => {
  expect(specialistHeadSection(head)).toBe(
    `\n\nReviewed head: ${head.headOid} on branch ${head.headRef}\n` +
      `Base branch ${head.baseBranch} at ${head.baseTipOid}; merge base ${head.mergeBaseOid}.\n` +
      'The profile recipe did not request the diff; the repository workspace holds the full change.',
  );
  expect(specialistHeadSection({ ...head, headRef: undefined })).not.toContain('on branch');
  expect(specialistHeadSection({ ...head, diff: 'omitted_no_budget' })).toContain(
    'no room for the diff',
  );
  const withDiff = specialistHeadSection({ ...head, diff: 'included', diffBytes: 4 }, '+ hi\n');
  expect(withDiff).toContain(`Diff ${head.mergeBaseOid}..${head.headOid}:`);
  expect(withDiff).toContain('+ hi\n');
  expect(() => specialistHeadSection({ ...head, diff: 'included', diffBytes: 4 })).toThrow(
    'requires its text',
  );
});
it('fits the diff into the remaining budget with an explicit truncation marker', () => {
  const raw = { text: 'line\n'.repeat(100), truncated: false, totalBytesAtLeast: 500 };
  const bytesFor = (text: string) => Buffer.byteLength(JSON.stringify(text), 'utf8');
  // The whole diff fits: included verbatim, no marker.
  expect(fitSpecialistHeadDiff(raw, bytesFor(raw.text), bytesFor)).toEqual({
    text: raw.text,
    includedBytes: 500,
  });
  // Forced truncation: the marker names included and at-least bytes and the
  // fitted text still measures within the limit.
  const limit = bytesFor('line\n'.repeat(40));
  const fitted = fitSpecialistHeadDiff(raw, limit, bytesFor);
  expect(fitted.includedBytes).toBeLessThan(500);
  expect(fitted.text).toContain(
    `[diff truncated: ${fitted.includedBytes} of at least 500 bytes included`,
  );
  expect(bytesFor(fitted.text)).toBeLessThanOrEqual(limit);
  // A diff the mirror already cut always carries the marker, even when its
  // capped text happens to fit.
  const cut = { ...raw, truncated: true, totalBytesAtLeast: 900 };
  const marked = fitSpecialistHeadDiff(cut, bytesFor(cut.text), bytesFor);
  expect(marked.text).not.toBe(cut.text);
  expect(marked.text).toContain('of at least 900 bytes');
  // UTF-8 sequences are never split at the boundary.
  const utf8 = { text: '界'.repeat(400), truncated: true, totalBytesAtLeast: 1200 };
  const fittedUtf8 = fitSpecialistHeadDiff(utf8, bytesFor('x'.repeat(200)), bytesFor);
  expect(fittedUtf8.text).not.toContain('�');
  expect(fittedUtf8.includedBytes).toBeLessThan(1200);
  // Every character is 3 bytes: the cut lands on whole characters and the
  // marker reports exactly those bytes.
  expect(fittedUtf8.includedBytes % 3).toBe(0);
  expect(fittedUtf8.text).toContain(`[diff truncated: ${fittedUtf8.includedBytes} of`);
  // When even the marker cannot fit, the marker still states the fact.
  const markerOnly = fitSpecialistHeadDiff(raw, 10, bytesFor);
  expect(markerOnly.includedBytes).toBe(0);
  expect(markerOnly.text).toContain('[diff truncated: 0 of at least 500 bytes');
});
it('names the unavailable head refusal with its outcome and detail', () => {
  const notStarted = new ConsultationHeadUnavailableError(
    { headOid: head.headOid, reason: 'Commit is not available from GitHub' },
    true,
  );
  expect(notStarted.code).toBe('consultation_head_unavailable');
  expect(notStarted.outcome).toBe('not_started');
  expect(notStarted.message).toContain('The consultation head could not be resolved');
  expect(notStarted.message).toContain(`requested head ${head.headOid}`);
  expect(notStarted.message).toContain('No consultation, workspace or dispatch was started.');
  const existing = new ConsultationHeadUnavailableError({ reason: 'mirror lookup failed' }, false);
  expect(existing.outcome).toBe('existing_request');
  expect(existing.message).toContain('The existing request is retained');
  expect(existing.detail).toEqual({ reason: 'mirror lookup failed' });
});
