import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SpecialistStandingGrantStore } from '../specialist-standing-grants.js';
import { SpecialistConsultationStore } from '../specialist-consultation-store.js';
import type { SpecialistStandingGrantCoverage } from '../specialist-standing-grants.js';

const stores: (SpecialistStandingGrantStore | SpecialistConsultationStore)[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
function grantStore() {
  const store = new SpecialistStandingGrantStore(':memory:');
  stores.push(store);
  return store;
}
function consultationStore() {
  const store = new SpecialistConsultationStore(':memory:');
  stores.push(store);
  return store;
}
const grantDraft = (overrides: Record<string, unknown> = {}) => ({
  label: 'Open-model workers',
  expiresAt: Date.now() + 86_400_000,
  routes: [
    {
      role: 'planner',
      accountId: 'configured-account',
      model: 'configured-model',
      permissionMode: 'auto' as const,
    },
    {
      role: 'reviewer',
      accountId: 'configured-account',
      model: 'configured-model',
      permissionMode: 'auto' as const,
    },
  ],
  repositories: [{ connectionId: 'connection', repository: 'example/project' }],
  perChat: { durationMinutes: 60, maxConsultations: 5, maxContextBytes: 48_000 },
  dailyConsultations: 2,
  eligible: { profileIds: ['worker-profile'], sessionIds: [] },
  ...overrides,
});
const saveRequest = (
  grantId: string,
  expectedRevision: number,
  grant: unknown,
  requestId: string = grantId,
) => ({
  requestId,
  grantId,
  expectedRevision,
  grant,
});
const coverage = (overrides: Partial<SpecialistStandingGrantCoverage> = {}) => ({
  leadSessionId: 'lead',
  agentProfileId: 'worker-profile',
  repository: 'example/project',
  connectionId: 'connection',
  routes: [
    {
      role: 'planner',
      accountId: 'configured-account',
      model: 'configured-model',
      permissionMode: 'auto' as const,
    },
  ],
  durationMinutes: 30,
  maxConsultations: 4,
  maxContextBytes: 32_000,
  ...overrides,
});
const plannerRoute = (permissionMode: 'ask' | 'agent' | 'auto') => ({
  role: 'planner',
  accountId: 'configured-account',
  model: 'configured-model',
  permissionMode,
});

it('saves a new grant idempotently and refuses conflicting or stale revisions', () => {
  const store = grantStore();
  const grantId = randomUUID();
  const request = saveRequest(grantId, 0, grantDraft());
  const saved = store.save(request);
  expect(saved).toMatchObject({ grantId, revision: 1, revokedAt: null });
  // Exact retry replays the retained result without another write.
  expect(store.save(request)).toEqual(saved);
  // Same requestId with a different body is a conflict, not a replay.
  expect(() => store.save({ ...request, grant: grantDraft({ label: 'Changed' }) })).toThrow(
    /Standing grant request conflict/,
  );
  // A new grantId must arrive as its own request.
  expect(() => store.save(saveRequest(randomUUID(), 0, grantDraft()))).not.toThrow();
  // A grantId is single-use: re-creating an existing grant is a revision conflict.
  expect(() =>
    store.save(saveRequest(grantId, 0, grantDraft({ label: 'Again' }), randomUUID())),
  ).toThrow(/Standing grant revision conflict/);
  // Editing requires the current revision.
  const edited = store.save(saveRequest(grantId, 1, grantDraft({ label: 'Second' }), randomUUID()));
  expect(edited).toMatchObject({ grantId, revision: 2, label: 'Second' });
  // Edits keep an existing revocation timestamp immutable.
  store.revoke(grantId, { requestId: randomUUID(), expectedRevision: 2 });
  const revoked = store.save(saveRequest(grantId, 3, grantDraft({ label: 'Third' }), randomUUID()));
  expect(revoked).toMatchObject({ revision: 4, revokedAt: expect.any(Number) });
});

it('revokes idempotently and refuses unknown or stale revocations', () => {
  const store = grantStore();
  const grantId = randomUUID();
  store.save(saveRequest(grantId, 0, grantDraft()));
  const revocation = { requestId: randomUUID(), expectedRevision: 1 };
  const revoked = store.revoke(grantId, revocation);
  expect(revoked).toMatchObject({ grantId, revision: 2, revokedAt: expect.any(Number) });
  expect(store.revoke(grantId, revocation)).toEqual(revoked);
  expect(() => store.revoke(grantId, { requestId: randomUUID(), expectedRevision: 1 })).toThrow(
    /Standing grant revision conflict/,
  );
  expect(() =>
    store.revoke(randomUUID(), { requestId: randomUUID(), expectedRevision: 1 }),
  ).toThrow(/Standing grant not found/);
});

it('covers a request only when repository, routes, caps and eligibility all hold', () => {
  const store = grantStore();
  const grantId = randomUUID();
  const at = Date.now();
  const expiresAt = at + 3_600_000;
  store.save(saveRequest(grantId, 0, grantDraft({ expiresAt })));
  expect(store.covering(coverage(), at)?.grantId).toBe(grantId);
  // A newer matching grant wins over the older one.
  const newer = randomUUID();
  store.save(saveRequest(newer, 0, grantDraft({ expiresAt: expiresAt + 1, label: 'Newer' })));
  expect(store.covering(coverage(), at)?.grantId).toBe(newer);
  // Repository, connection, route, per-chat cap and eligibility refusals.
  expect(store.covering(coverage({ repository: 'other/project' }), at)).toBeUndefined();
  expect(store.covering(coverage({ connectionId: 'other' }), at)).toBeUndefined();
  expect(
    store.covering(
      coverage({
        routes: [
          {
            role: 'critic',
            accountId: 'configured-account',
            model: 'configured-model',
            permissionMode: 'auto',
          },
        ],
      }),
      at,
    ),
  ).toBeUndefined();
  expect(store.covering(coverage({ durationMinutes: 90 }), at)).toBeUndefined();
  expect(store.covering(coverage({ maxConsultations: null }), at)).toBeUndefined();
  expect(store.covering(coverage({ maxContextBytes: 128_000 }), at)).toBeUndefined();
  // Unpinned profile: eligible only through the explicit session list.
  store.save(
    saveRequest(
      randomUUID(),
      0,
      grantDraft({ eligible: { profileIds: [], sessionIds: ['seat'] } }),
    ),
  );
  expect(
    store.covering(coverage({ leadSessionId: 'seat', agentProfileId: undefined }), at),
  ).toMatchObject({
    label: 'Open-model workers',
  });
  expect(
    store.covering(coverage({ leadSessionId: 'other', agentProfileId: undefined }), at),
  ).toBeUndefined();
  // Expiry and revocation stop coverage.
  expect(store.covering(coverage(), expiresAt + 1)).toBeUndefined();
  store.revoke(newer, { requestId: randomUUID(), expectedRevision: 1 });
  store.revoke(grantId, { requestId: randomUUID(), expectedRevision: 1 });
  expect(store.covering(coverage(), at)).toBeUndefined();
});

it('refuses admission with a named reason when the covering grant no longer holds', () => {
  const store = grantStore();
  const grantId = randomUUID();
  const at = Date.now();
  const expiresAt = at + 3_600_000;
  store.save(saveRequest(grantId, 0, grantDraft({ expiresAt })));
  expect(store.assertAdmission({ grantId, revision: 1 }, at)).toMatchObject({ grantId });
  expect(() => store.assertAdmission({ grantId, revision: 2 }, at)).toThrow(
    /Standing grant changed/,
  );
  store.revoke(grantId, { requestId: randomUUID(), expectedRevision: 1 });
  // Revocation outranks the revision bump: a pre-revocation pin names revoked.
  expect(() => store.assertAdmission({ grantId, revision: 1 }, at)).toThrow(
    /Standing grant revoked/,
  );
  const second = randomUUID();
  store.save(saveRequest(second, 0, grantDraft({ expiresAt })));
  expect(() => store.assertAdmission({ grantId: second, revision: 1 }, expiresAt)).toThrow(
    /Standing grant expired/,
  );
  expect(
    store.admitsRoute(
      { grantId: second, revision: 1 },
      {
        role: 'planner',
        accountId: 'configured-account',
        model: 'configured-model',
        permissionMode: 'auto',
      },
    ),
  ).toBe(true);
  expect(
    store.admitsRoute(
      { grantId: second, revision: 1 },
      {
        role: 'critic',
        accountId: 'configured-account',
        model: 'configured-model',
        permissionMode: 'auto',
      },
    ),
  ).toBe(false);
});

it("binds each route's approved autonomy ceiling", () => {
  const store = grantStore();
  const grantId = randomUUID();
  const at = Date.now();
  store.save(
    saveRequest(grantId, 0, {
      ...grantDraft(),
      routes: [plannerRoute('agent')],
    }),
  );
  // A request wider than the approved ceiling keeps its per-chat approval card.
  expect(store.covering(coverage({ routes: [plannerRoute('auto')] }), at)).toBeUndefined();
  // The approved mode and anything narrower are covered.
  expect(store.covering(coverage({ routes: [plannerRoute('agent')] }), at)?.grantId).toBe(grantId);
  expect(store.covering(coverage({ routes: [plannerRoute('ask')] }), at)?.grantId).toBe(grantId);
  // Consult admission re-checks the same ceiling, not just the route identity.
  expect(store.admitsRoute({ grantId, revision: 1 }, plannerRoute('auto'))).toBe(false);
  expect(store.admitsRoute({ grantId, revision: 1 }, plannerRoute('agent'))).toBe(true);
  // A lead that omits the mode is covered at the route's own ceiling.
  expect(
    store.covering(
      coverage({
        routes: [{ role: 'planner', accountId: 'configured-account', model: 'configured-model' }],
      }),
      at,
    )?.grantId,
  ).toBe(grantId);
});

it('refuses a grant save whose route omits its autonomy ceiling', () => {
  const store = grantStore();
  expect(() =>
    store.save(
      saveRequest(randomUUID(), 0, {
        ...grantDraft(),
        routes: [{ role: 'planner', accountId: 'configured-account', model: 'configured-model' }],
      }),
    ),
  ).toThrow(/permissionMode/);
  expect(store.list()).toHaveLength(0);
});

it('refuses a grant save whose expiry is not in the future', () => {
  const store = grantStore();
  expect(() =>
    store.save(saveRequest(randomUUID(), 0, grantDraft({ expiresAt: Date.now() - 1 }))),
  ).toThrow(/future/);
  expect(store.list()).toHaveLength(0);
});

it('replays a saved request after its expiry and still returns the stored result', () => {
  const store = grantStore();
  const grantId = randomUUID();
  const request = saveRequest(grantId, 0, grantDraft({ expiresAt: Date.now() + 60_000 }));
  const saved = store.save(request);
  expect(saved).toMatchObject({ grantId, revision: 1 });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.now() + 120_000);
    // The retry must learn the original save landed, not re-validate expiry.
    expect(store.save(request)).toEqual(saved);
    expect(store.covering(coverage(), Date.now())).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps an old active grant findable with no row cap in the way', () => {
  const store = grantStore();
  const target = randomUUID();
  store.save(saveRequest(target, 0, grantDraft()));
  for (let index = 0; index < 60; index += 1)
    store.save(
      saveRequest(
        randomUUID(),
        0,
        grantDraft({
          repositories: [{ connectionId: 'connection', repository: `other/repo-${index}` }],
        }),
      ),
    );
  expect(store.list()).toHaveLength(61);
  expect(store.covering(coverage(), Date.now())?.grantId).toBe(target);
});

it('charges the UTC-daily budget atomically and refunds released slots on their charged day', () => {
  const store = grantStore();
  const grantId = randomUUID();
  store.save(saveRequest(grantId, 0, grantDraft({ dailyConsultations: 2 })));
  const grant = store.find(grantId)!;
  const fixedDay = Math.floor(Date.now() / 86_400_000) + 10;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => fixedDay * 86_400_000 + 1000);
  try {
    expect(store.chargeDaily(grant)).toBe(fixedDay);
    expect(store.chargeDaily(grant)).toBe(fixedDay);
    expect(() => store.chargeDaily(grant)).toThrow(/Standing grant daily limit reached after 2/);
    // A refund frees the slot for another same-day reservation.
    store.refundDaily(grantId, fixedDay);
    expect(store.chargeDaily(grant)).toBe(fixedDay);
    expect(() => store.chargeDaily(grant)).toThrow(/Standing grant daily limit reached after 2/);
    // A refund for another day never debits this day's budget below zero.
    store.refundDaily(grantId, fixedDay + 365);
    expect(store.summaries().find((entry) => entry.grantId === grantId)).toMatchObject({
      dailyUsed: 2,
      dailyDay: fixedDay,
    });
  } finally {
    clock.mockRestore();
  }
});

it('charges and refunds the daily budget through consultation reservations', () => {
  const consultations = consultationStore();
  const grants = consultations.grants;
  const grantId = randomUUID();
  grants.save(
    saveRequest(
      grantId,
      0,
      grantDraft({
        dailyConsultations: 1,
        repositories: [{ connectionId: 'connection', repository: 'example/project' }],
      }),
    ),
  );
  const grant = grants.find(grantId)!;
  const policy = consultations.authorize('lead', 'login', {
    requestId: randomUUID(),
    expiresAt: Date.now() + 60000,
    maxConsultations: 5,
    maxContextBytes: 32000,
    repository: 'example/project',
    connectionId: 'connection',
    standingGrant: { grantId, revision: grant.revision },
    routes: [
      {
        role: 'planner',
        agent: { profileId: 'planner', revision: 1 },
        accountId: 'configured-account',
        model: 'configured-model',
        reasoningEffort: null,
        runOn: 'local',
        targetId: 'configured-target',
        profileHash: 'a'.repeat(64),
        provider: 'openai',
        accountRevision: 'configured-revision',
      },
    ],
  });
  const boundary = { sequence: 10, messageId: null };
  const request = {
    requestId: randomUUID(),
    role: 'planner',
    assignment: 'Plan the change',
    messageIds: [],
    artifacts: [],
  };
  const first = consultations.reserve(
    'lead',
    'login',
    policy.policyId,
    request,
    boundary,
    policy.routes[0],
  );
  expect(typeof first.grantDay).toBe('number');
  const day = first.grantDay!;
  expect(grants.summaries().find((entry) => entry.grantId === grantId)?.dailyUsed).toBe(1);
  // The daily budget is exhausted for a second reservation under the same grant.
  expect(() =>
    consultations.reserve(
      'lead',
      'login',
      policy.policyId,
      { ...request, requestId: randomUUID() },
      boundary,
      policy.routes[0],
    ),
  ).toThrow(/Standing grant daily limit reached after 1/);
  // A pre-dispatch release refunds the charged slot on its charged day.
  const released = consultations.update('lead', first.requestId, first.revision, {
    allowanceState: 'released',
  });
  expect(released.allowanceState).toBe('released');
  expect(grants.summaries().find((entry) => entry.grantId === grantId)?.dailyUsed).toBe(0);
  // Re-claiming the released slot re-charges today's budget.
  const reclaimed = consultations.claimAllowance('lead', 'login', first.requestId);
  expect(reclaimed.allowanceState).toBe('held');
  expect(reclaimed.grantDay).toBe(day);
  expect(grants.summaries().find((entry) => entry.grantId === grantId)?.dailyUsed).toBe(1);
  // A revoked grant stops further consultations with a named refusal.
  grants.revoke(grantId, { requestId: randomUUID(), expectedRevision: grant.revision });
  expect(() =>
    consultations.reserve(
      'lead',
      'login',
      policy.policyId,
      { ...request, requestId: randomUUID() },
      boundary,
      policy.routes[0],
    ),
  ).toThrow(/Standing grant revoked/);
});
