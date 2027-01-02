import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SpecialistModelPolicyStore } from './specialist-model-policy-store.js';
import {
  SpecialistStandingGrantStore,
  specialistGrantUtcDay,
} from './specialist-standing-grants.js';
import { SpecialistAllowanceEditSchema } from '@mitzo/protocol';
import {
  SpecialistPolicyInputSchema,
  SpecialistPolicySchema,
  SpecialistAuthorizationInputSchema,
  ConsultationInputSchema,
  ConsultationRecordSchema,
  type SpecialistPolicy,
  type ConsultationRecord,
} from './specialist-consultation-contract.js';

/** Operation receipts in the existing events database. Execution and replies
 * remain exclusively with the shared-conversation and ordinary command owners. */
export class SpecialistConsultationStore {
  private readonly db: Database.Database;
  readonly modelPolicies: SpecialistModelPolicyStore;
  readonly grants: SpecialistStandingGrantStore;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.modelPolicies = new SpecialistModelPolicyStore(this.db);
    this.grants = new SpecialistStandingGrantStore(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS specialist_consultation_policies (
        lead_id TEXT NOT NULL, policy_id TEXT NOT NULL, input TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(lead_id, policy_id)
      );
      CREATE TABLE IF NOT EXISTS specialist_consultations (
        lead_id TEXT NOT NULL, request_id TEXT NOT NULL, policy_id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(lead_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS specialist_allowance_edits (
        lead_id TEXT NOT NULL, request_id TEXT NOT NULL, policy_id TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(lead_id, request_id)
      );
    `);
  }
  close() {
    this.db.close();
  }
  findPolicy(lead: string, policyId: string): SpecialistPolicy | undefined {
    const row = this.db
      .prepare('SELECT body FROM specialist_consultation_policies WHERE lead_id=? AND policy_id=?')
      .get(lead, policyId) as { body: string } | undefined;
    return row ? SpecialistPolicySchema.parse(JSON.parse(row.body)) : undefined;
  }
  policy(lead: string, policyId: string): SpecialistPolicy {
    const policy = this.findPolicy(lead, policyId);
    if (!policy) throw Error('Consultation policy not found');
    return policy;
  }
  policies(lead: string) {
    return (
      this.db
        .prepare(
          'SELECT body FROM specialist_consultation_policies WHERE lead_id=? ORDER BY rowid DESC LIMIT 20',
        )
        .all(lead) as { body: string }[]
    ).map((row) => SpecialistPolicySchema.parse(JSON.parse(row.body)));
  }
  activePolicies(lead: string, login: string) {
    return (
      this.db
        .prepare(
          `SELECT body FROM specialist_consultation_policies
      WHERE lead_id=? AND json_extract(body, '$.authSessionId')=?
      AND json_extract(body, '$.expiresAt')>? AND NOT json_extract(body, '$.revoked')
      ORDER BY rowid DESC`,
        )
        .all(lead, login, Date.now()) as { body: string }[]
    ).map((row) => SpecialistPolicySchema.parse(JSON.parse(row.body)));
  }
  authorizationInput(lead: string, policyId: string) {
    const row = this.db
      .prepare('SELECT input FROM specialist_consultation_policies WHERE lead_id=? AND policy_id=?')
      .get(lead, policyId) as { input: string } | undefined;
    const retained = row && JSON.parse(row.input).authorizationInput;
    return retained === undefined ? undefined : SpecialistAuthorizationInputSchema.parse(retained);
  }
  assertPolicy(lead: string, login: string, policyId: string) {
    const policy = this.policy(lead, policyId);
    if (policy.revoked || policy.expiresAt <= Date.now())
      throw Error('Consultation policy expired or revoked');
    if (policy.authSessionId !== login) throw Error('Original consultation authorization required');
    return policy;
  }
  authorize(
    lead: string,
    login: string,
    raw: unknown,
    collaborationId?: string,
    authorizationInput?: unknown,
  ) {
    const input = SpecialistPolicyInputSchema.parse(raw);
    const retainedInput = {
      ...input,
      ...(authorizationInput === undefined
        ? {}
        : { authorizationInput: SpecialistAuthorizationInputSchema.parse(authorizationInput) }),
    };
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare(
            'SELECT input, body FROM specialist_consultation_policies WHERE lead_id=? AND policy_id=?',
          )
          .get(lead, input.requestId) as { input: string; body: string } | undefined;
        if (row) {
          const policy = SpecialistPolicySchema.parse(JSON.parse(row.body));
          if (
            policy.authSessionId !== login ||
            !isDeepStrictEqual(JSON.parse(row.input), retainedInput)
          )
            throw Error('Consultation policy request conflict');
          return policy;
        }
        const policy = SpecialistPolicySchema.parse({
          ...input,
          policyId: input.requestId,
          collaborationId: collaborationId ?? randomUUID(),
          leadSessionId: lead,
          authSessionId: login,
          revoked: false,
        });
        this.db
          .prepare('INSERT INTO specialist_consultation_policies VALUES(?,?,?,?)')
          .run(lead, policy.policyId, JSON.stringify(retainedInput), JSON.stringify(policy));
        return policy;
      })
      .immediate();
  }
  revoke(lead: string, policyId: string) {
    const policy = { ...this.policy(lead, policyId), revoked: true };
    this.db
      .prepare('UPDATE specialist_consultation_policies SET body=? WHERE lead_id=? AND policy_id=?')
      .run(JSON.stringify(policy), lead, policyId);
    return policy;
  }
  editAllowance(lead: string, login: string, policyId: string, raw: unknown) {
    const input = SpecialistAllowanceEditSchema.parse(raw);
    return this.db
      .transaction(() => {
        const current = this.assertPolicy(lead, login, policyId);
        const prior = this.db
          .prepare(
            'SELECT policy_id, input, result FROM specialist_allowance_edits WHERE lead_id=? AND request_id=?',
          )
          .get(lead, input.requestId) as
          { policy_id: string; input: string; result: string } | undefined;
        if (prior) {
          if (prior.policy_id !== policyId || !isDeepStrictEqual(JSON.parse(prior.input), input))
            throw Error('Consultation allowance request conflict');
          return SpecialistPolicySchema.parse(JSON.parse(prior.result));
        }
        if ((current.allowanceRevision ?? 0) !== input.expectedRevision)
          throw Error('Consultation allowance revision conflict');
        const result = {
          ...current,
          maxConsultations: input.maxConsultations,
          allowanceRevision: input.expectedRevision + 1,
        };
        this.db
          .prepare(
            'UPDATE specialist_consultation_policies SET body=? WHERE lead_id=? AND policy_id=?',
          )
          .run(JSON.stringify(result), lead, policyId);
        this.db
          .prepare('INSERT INTO specialist_allowance_edits VALUES(?,?,?,?,?)')
          .run(lead, input.requestId, policyId, JSON.stringify(input), JSON.stringify(result));
        return result;
      })
      .immediate();
  }
  find(lead: string, requestId: string) {
    const row = this.db
      .prepare('SELECT body FROM specialist_consultations WHERE lead_id=? AND request_id=?')
      .get(lead, requestId) as { body: string } | undefined;
    return row ? ConsultationRecordSchema.parse(JSON.parse(row.body)) : undefined;
  }
  read(lead: string, requestId: string) {
    const record = this.find(lead, requestId);
    if (!record) throw Error('Consultation request not found');
    return record;
  }
  reserve(
    lead: string,
    login: string,
    policyId: string,
    raw: unknown,
    boundary: ConsultationRecord['boundary'],
    selectedRoute?: ConsultationRecord['route'],
    admission: { modelPolicyRevision?: string; contextEnvelope?: unknown } = {},
  ) {
    const input = ConsultationInputSchema.parse(raw);
    return this.db
      .transaction(() => {
        const policy = this.assertPolicy(lead, login, policyId);
        const previous = this.find(lead, input.requestId);
        if (previous) {
          if (previous.policyId !== policyId || !isDeepStrictEqual(previous.input, input))
            throw Error('Consultation request conflict');
          return previous;
        }
        const count = this.db
          .prepare(
            'SELECT COUNT(*) AS count FROM specialist_consultations WHERE lead_id=? AND policy_id=?',
          )
          .get(lead, policyId) as { count: number };
        this.assertAllowance(lead, policy);
        const route = selectedRoute ?? policy.routes.find((route) => route.role === input.role);
        if (!route) throw Error('Specialist route unavailable');
        this.assertModelAllowance(lead, route);
        // Standing-grant admission and its daily charge share this reservation
        // transaction, so two workers consulting at once cannot overspend.
        let grantDay: number | undefined;
        if (policy.standingGrant)
          grantDay = this.grants.chargeDaily(this.grants.assertAdmission(policy.standingGrant));
        const record = ConsultationRecordSchema.parse({
          requestId: input.requestId,
          policyId,
          leadSessionId: lead,
          revision: 0,
          attemptOrdinal: count.count,
          allowanceState: 'held',
          modelPolicyRevision: admission.modelPolicyRevision,
          input,
          route,
          boundary,
          workspaceId: randomUUID(),
          reviewRequestId: randomUUID(),
          joinRequestId: randomUUID(),
          sendRequestId: randomUUID(),
          state: 'reserved',
          sessionId: null,
          joinId: null,
          diagnostic: null,
          ...(grantDay === undefined ? {} : { grantDay }),
          ...(admission.contextEnvelope === undefined
            ? {}
            : { contextEnvelope: admission.contextEnvelope }),
        });
        this.db
          .prepare('INSERT INTO specialist_consultations VALUES(?,?,?,?)')
          .run(lead, record.requestId, policyId, JSON.stringify(record));
        return record;
      })
      .immediate();
  }
  assertModelAllowance(lead: string, route: ConsultationRecord['route'], excludeRequest?: string) {
    const settings = this.modelPolicies.resolve(lead, route.accountId, route.model);
    if (settings.admission === 'off')
      throw Error('Selected model is Off in the current Symposium policy');
    if (settings.allowance !== null) {
      const used = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM specialist_consultations
        WHERE lead_id=? AND json_extract(body, '$.route.accountId')=? AND json_extract(body, '$.route.model')=?
        AND request_id != ? AND COALESCE(json_extract(body, '$.allowanceState'), 'charged') != 'released'`,
        )
        .get(lead, route.accountId, route.model, excludeRequest ?? '') as { count: number };
      if (used.count >= settings.allowance) throw Error('Model consultation allowance exhausted');
    }
    return settings;
  }
  assertAllowance(lead: string, policy: SpecialistPolicy, excludeRequest = '') {
    const used = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM specialist_consultations
      WHERE lead_id=? AND policy_id=? AND request_id != ? AND COALESCE(json_extract(body, '$.allowanceState'), 'charged') != 'released'`,
      )
      .get(lead, policy.policyId, excludeRequest) as { count: number };
    if (policy.maxConsultations !== null && used.count >= policy.maxConsultations)
      throw Error('Consultation call budget exhausted');
  }
  claimAllowance(lead: string, login: string, requestId: string) {
    return this.db
      .transaction(() => {
        const record = this.read(lead, requestId);
        const policy = this.assertPolicy(lead, login, record.policyId);
        this.assertModelAllowance(lead, record.route, record.requestId);
        if (record.allowanceState !== 'released') return record;
        this.assertAllowance(lead, policy);
        // A reclaimed slot re-charges the standing grant's daily budget today.
        let grantDay: number | undefined;
        if (policy.standingGrant)
          grantDay = this.grants.chargeDaily(this.grants.assertAdmission(policy.standingGrant));
        return this.update(lead, requestId, record.revision, {
          allowanceState: 'held',
          ...(grantDay === undefined ? {} : { grantDay }),
        });
      })
      .immediate();
  }
  update(
    lead: string,
    requestId: string,
    expectedRevision: number,
    patch: Partial<
      Pick<
        ConsultationRecord,
        | 'state'
        | 'sessionId'
        | 'joinId'
        | 'review'
        | 'messageInput'
        | 'diagnostic'
        | 'routingAudit'
        | 'allowanceState'
        | 'modelPolicyRevision'
        | 'contextEnvelope'
        | 'grantDay'
      >
    >,
  ) {
    return this.db
      .transaction(() => {
        const record = this.read(lead, requestId);
        if (record.revision !== expectedRevision) throw Error('Consultation revision conflict');
        // A pre-dispatch refusal returns its standing-grant daily slot on the
        // day it was charged, so refunds never debit another day's budget.
        if (patch.allowanceState === 'released' && record.allowanceState !== 'released') {
          const policy = this.findPolicy(lead, record.policyId);
          if (policy?.standingGrant)
            this.grants.refundDaily(
              policy.standingGrant.grantId,
              record.grantDay ?? specialistGrantUtcDay(),
            );
        }
        const next = ConsultationRecordSchema.parse({
          ...record,
          ...patch,
          revision: record.revision + 1,
        });
        this.db
          .prepare('UPDATE specialist_consultations SET body=? WHERE lead_id=? AND request_id=?')
          .run(JSON.stringify(next), lead, requestId);
        return next;
      })
      .immediate();
  }
}
