import { afterAll, expect, it, vi } from 'vitest';
import { MODEL_IMAGE_PLACEHOLDER } from '@mitzo/protocol';
import { recordApplicationMessagingRuntime } from './fixtures/symposium-recording-runtime.js';
import { createApplicationJourney } from './fixtures/symposium-application-journey.js';

const journey = createApplicationJourney();
afterAll(() => journey.close());

// Only the external native process is substituted. Auth, repository preparation,
// ordinary admission/dispatch, driver, SQLite, source provenance and routes are real.
it('delivers a reviewed fresh agent prompt through the actual app and projects its finalized ordinary reply once', async () => {
  const { api, events, group, joinedSessionId } = await journey.initializeReviewedJoin();
  // index.ts installs this real durable revocation owner in production; the
  // application fixture intentionally does not start index.ts or its services.
  (await import('../auth.js')).setAuthRevocationStore(events);
  const runtime = await recordApplicationMessagingRuntime(events);
  const { requests } = runtime;
  const { registry } = await import('../chat.js');
  try {
    // The source-only observational fixture has never admitted an ordinary
    // command. Do not pretend it is a configured context reader/responder.
    const initial = await api.view(group);
    const source = initial.policies.find((p) => p.sessionId === 'existing-chat')!;
    await api.setPolicy(group, {
      requestId: crypto.randomUUID(),
      expectedMembershipRevision: initial.membershipRevision,
      expectedRevision: source.revision,
      sessionId: source.sessionId,
      readsFutureDiscussion: false,
      repliesByDefault: false,
    });
    const before = await api.view(group);
    expect(await api.recipientReadiness(group, joinedSessionId)).toMatchObject({
      sessionId: joinedSessionId,
      ready: true,
      reason: null,
    });
    expect(requests).toEqual([]);
    expect(events.getOrdinaryInitialCommandId(joinedSessionId)).toBeUndefined();
    const input = {
      requestId: crypto.randomUUID(),
      expectedMembershipRevision: before.membershipRevision,
      expectedPolicySequence: before.policySequence,
      text: 'Review the selected design explicitly',
      images: [{ data: 'aGVsbG8=', mediaType: 'image/png' as const }],
      responders: { kind: 'selected' as const, sessionIds: [joinedSessionId] },
      snapshot: null,
    };
    await expect(
      api.send(group, {
        ...input,
        requestId: crypto.randomUUID(),
        responders: { kind: 'selected', sessionIds: ['unrelated-session'] },
      }),
    ).rejects.toThrow();
    const linked = events.collaborationConversation.getLinkedJoinForSession(
      group,
      joinedSessionId,
    )!;
    await expect(
      api.send(group, { ...input, requestId: crypto.randomUUID(), snapshot: linked.snapshot }),
    ).rejects.toThrow();
    expect((await api.view(group)).messages).toEqual([]);
    expect(requests).toEqual([]);
    const accepted = await api.send(group, input);
    expect(accepted.images).toEqual(input.images);
    expect(accepted.recordedAt).toBeGreaterThan(0);
    expect((await api.observeSend(group, input)).message?.messageId).toBe(accepted.messageId);
    expect(accepted.deliveries).toMatchObject([{ sessionId: joinedSessionId }]);
    expect(['queued', 'delivered']).toContain(accepted.deliveries[0].status);
    const commandId = accepted.deliveries[0].commandId;
    expect(commandId).toBeTruthy();
    await vi.waitFor(
      async () => {
        const projected = await api.view(group);
        expect(
          projected.messages.find((m) => m.messageId === accepted.messageId)!.deliveries[0].status,
        ).toBe('delivered');
        const replies = projected.messages.filter(
          (m) => m.replyToDeliveryId === accepted.deliveries[0].deliveryId,
        );
        expect(replies).toHaveLength(1);
        expect(replies[0]).toMatchObject({
          text: 'Reviewed the selected design.',
          author: { sessionId: joinedSessionId },
          source: { conversationId: joinedSessionId, commandId },
        });
        expect(JSON.stringify(replies)).not.toContain('private-native-thread');
        expect(JSON.stringify(replies)).not.toContain('private-native-turn');
      },
      { timeout: 5000 },
    );
    const turn = requests.find((r) => r.method === 'turn/start')!;
    // The joined chat's synthetic model is text-only (unknown id). The shared
    // image is retained on the message and the admitted command, delivered
    // rather than left uncertain, and only the outgoing turn request drops it
    // and records the omission (incident image-to-text-only-model-bricks-chat).
    expect(JSON.stringify(turn.params)).not.toContain('data:image/png;base64,aGVsbG8=');
    expect(JSON.stringify(turn.params)).toContain(MODEL_IMAGE_PLACEHOLDER);
    expect(JSON.stringify(turn.params)).toContain('Synthetic design requirement');
    expect(JSON.stringify(turn.params)).toContain('Edited brief retained exactly');
    expect(JSON.stringify(turn.params)).toContain(input.text);
    expect(JSON.stringify(turn.params)).not.toContain('DO_NOT_LEAK');
    await vi.waitFor(async () => expect((await api.observeSend(group, input)).terminal).toBe(true));
    const stopInput = {
      requestId: crypto.randomUUID(),
      expectedMembershipRevision: before.membershipRevision,
      targets: [
        {
          messageId: accepted.messageId,
          deliveryId: accepted.deliveries[0].deliveryId,
          sessionId: joinedSessionId,
          commandId: commandId!,
        },
      ],
    };
    expect((await api.stopAgents(group, stopInput)).recipients[0]).toMatchObject({
      sessionId: joinedSessionId,
      status: 'settled',
    });
    await expect(
      api.stopAgents(group, {
        ...stopInput,
        requestId: crypto.randomUUID(),
        targets: [{ ...stopInput.targets[0], commandId: 'forged-command' }],
      }),
    ).rejects.toThrow();
    const retries = await Promise.all([api.send(group, input), api.send(group, input)]);
    expect(retries.map((m) => m.messageId)).toEqual([accepted.messageId, accepted.messageId]);
    await expect(api.send(group, { ...input, text: 'Changed retry' })).rejects.toThrow();
    await expect(
      api.send(group, { ...input, images: [{ data: 'bmV3', mediaType: 'image/png' }] }),
    ).rejects.toThrow();
    expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
    // Revoke the shared source during actual ordinary preparation. The final
    // provider fence must refuse it even though initial group review succeeded.
    runtime.revokeSource();
    const next = await api.view(group);
    const refused = await api.send(group, {
      ...input,
      requestId: crypto.randomUUID(),
      expectedMembershipRevision: next.membershipRevision,
      expectedPolicySequence: next.policySequence,
      text: 'Another explicit review',
    });
    expect(refused.deliveries[0].status).toBe('uncertain');
    expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
    events.hideSession(joinedSessionId);
    expect((await api.recipientReadiness(group, joinedSessionId)).ready).toBe(false);
    const afterHide = await api.view(group);
    expect(afterHide.unavailableParticipantSessionIds).toContain(joinedSessionId);
    expect(
      afterHide.messages.some((m) => m.replyToDeliveryId === accepted.deliveries[0].deliveryId),
    ).toBe(true);
  } finally {
    const live = registry.findBySessionId(joinedSessionId);
    if (live) registry.abort(live.clientId);
    const { getRepositoryWorkspaces } = await import('../repository-workspace-runtime.js');
    await vi.waitFor(() => getRepositoryWorkspaces(true).closeIdle());
    runtime.restore();
  }
}, 30000);
