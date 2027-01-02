import Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import {
  SpecialistStandingGrantRevokeSchema,
  SpecialistStandingGrantSaveSchema,
  SpecialistStandingGrantSchema,
  specialistGrantModeAdmits,
  type SpecialistGrantMode,
  type SpecialistStandingGrant,
  type SpecialistStandingGrantPin,
  type SpecialistStandingGrantSummary,
} from '@mitzo/protocol';

const UTC_DAY_MS = 86_400_000;
/** Fixed UTC days, so a daily limit is easy to state and to reset. */
export function specialistGrantUtcDay(at: number = Date.now()) {
  return Math.floor(at / UTC_DAY_MS);
}

export type SpecialistStandingGrantCoverage = {
  leadSessionId: string;
  agentProfileId?: string;
  repository: string;
  connectionId: string;
  /** The autonomy each route will actually run at under this grant; a request
   * above a route's approved ceiling keeps its per-chat approval card. An
   * omitted mode means the route runs at the covered route's own ceiling. */
  routes: readonly {
    role: string;
    accountId: string;
    model: string;
    permissionMode?: SpecialistGrantMode;
  }[];
  durationMinutes: number;
  maxConsultations: number | null;
  maxContextBytes: number;
};

/** Operator-created workspace grants that replace only the per-chat authorize
 * card. Consult policies, admissions, profiles and routing stay unchanged.
 * Only interactive operator routes write grants; consultation admission reads
 * them inside the policy transaction on the same database handle. */
export class SpecialistStandingGrantStore {
  private readonly db: Database.Database;
  private readonly ownsDatabase: boolean;
  constructor(path: string | Database.Database) {
    this.ownsDatabase = typeof path === 'string';
    this.db = typeof path === 'string' ? new Database(path) : path;
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS specialist_standing_grants (
      grant_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS specialist_standing_grant_requests (
      request_id TEXT PRIMARY KEY, input TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS specialist_grant_daily_usage (
      grant_id TEXT NOT NULL, day INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(grant_id, day));`);
  }
  close() {
    if (this.ownsDatabase) this.db.close();
  }
  private parse(raw: unknown) {
    return SpecialistStandingGrantSchema.parse(raw);
  }
  find(grantId: string): SpecialistStandingGrant | undefined {
    const row = this.db
      .prepare('SELECT body FROM specialist_standing_grants WHERE grant_id=?')
      .get(grantId) as { body: string } | undefined;
    return row ? this.parse(JSON.parse(row.body)) : undefined;
  }
  list(): SpecialistStandingGrant[] {
    // No row cap: covering() walks this list, so an active grant must stay
    // findable no matter how many revoked or expired grants precede it.
    return (
      this.db.prepare('SELECT body FROM specialist_standing_grants ORDER BY rowid DESC').all() as {
        body: string;
      }[]
    ).map((row) => this.parse(JSON.parse(row.body)));
  }
  private write(grant: SpecialistStandingGrant) {
    this.db
      .prepare(
        'INSERT INTO specialist_standing_grants VALUES(?,?) ON CONFLICT(grant_id) DO UPDATE SET body=excluded.body',
      )
      .run(grant.grantId, JSON.stringify(grant));
    return grant;
  }
  private request<T>(requestId: string, input: unknown, run: () => T): T {
    const prior = this.db
      .prepare('SELECT input, result FROM specialist_standing_grant_requests WHERE request_id=?')
      .get(requestId) as { input: string; result: string } | undefined;
    if (prior) {
      if (!isDeepStrictEqual(JSON.parse(prior.input), input))
        throw Error('Standing grant request conflict');
      return JSON.parse(prior.result) as T;
    }
    const result = run();
    this.db
      .prepare('INSERT INTO specialist_standing_grant_requests VALUES(?,?,?)')
      .run(requestId, JSON.stringify(input), JSON.stringify(result));
    return result;
  }
  save(raw: unknown) {
    const input = SpecialistStandingGrantSaveSchema.parse(raw);
    return this.db
      .transaction(() => {
        const retained = { kind: 'save' as const, ...input };
        return this.request(retained.requestId, retained, () => {
          // A fresh save must promise a future expiry. The check runs inside
          // the request callback, after the retained-result lookup, so an
          // operator retrying the same requestId after its expiry still gets
          // the stored result and learns the original save landed.
          if (input.grant.expiresAt <= Date.now())
            throw Error('Standing grant expiry must be in the future');
          const existing = this.find(input.grantId);
          if (input.expectedRevision === 0) {
            // A grantId is single-use: re-creating an existing grant is a
            // revision problem, not a fresh creation.
            if (existing) throw Error('Standing grant revision conflict');
            if (input.grantId !== input.requestId) throw Error('Standing grant request conflict');
            return this.write(
              this.parse({
                ...input.grant,
                grantId: input.grantId,
                revision: 1,
                revokedAt: null,
              }),
            );
          }
          if (!existing || existing.revision !== input.expectedRevision)
            throw Error('Standing grant revision conflict');
          return this.write(
            this.parse({
              ...input.grant,
              grantId: input.grantId,
              revision: existing.revision + 1,
              revokedAt: existing.revokedAt,
            }),
          );
        });
      })
      .immediate();
  }
  revoke(grantId: string, raw: unknown) {
    const input = SpecialistStandingGrantRevokeSchema.parse(raw);
    return this.db
      .transaction(() => {
        const retained = { kind: 'revoke' as const, grantId, ...input };
        return this.request(retained.requestId, retained, () => {
          const grant = this.find(grantId);
          if (!grant) throw Error('Standing grant not found');
          if (grant.revision !== input.expectedRevision)
            throw Error('Standing grant revision conflict');
          if (grant.revokedAt !== null) return grant;
          return this.write({ ...grant, revokedAt: Date.now(), revision: grant.revision + 1 });
        });
      })
      .immediate();
  }
  /** The most recent active grant that covers this authorization request, or
   * undefined. A request the grant does not cover keeps the approval card. */
  covering(criteria: SpecialistStandingGrantCoverage, at: number = Date.now()) {
    for (const grant of this.list()) {
      if (grant.revokedAt !== null || grant.expiresAt <= at) continue;
      if (
        !grant.repositories.some(
          (source) =>
            source.connectionId === criteria.connectionId &&
            source.repository === criteria.repository,
        )
      )
        continue;
      if (
        !criteria.routes.every((route) =>
          grant.routes.some(
            (covered) =>
              covered.role === route.role &&
              covered.accountId === route.accountId &&
              covered.model === route.model &&
              // An omitted requested mode defaults to this route's approved
              // ceiling, so a covered lead that omits the mode is never asked
              // for a card it was already granted autonomy for.
              specialistGrantModeAdmits(
                covered.permissionMode,
                route.permissionMode ?? covered.permissionMode,
              ),
          ),
        )
      )
        continue;
      if (criteria.durationMinutes > grant.perChat.durationMinutes) continue;
      if (
        grant.perChat.maxConsultations !== null &&
        (criteria.maxConsultations === null ||
          criteria.maxConsultations > grant.perChat.maxConsultations)
      )
        continue;
      if (criteria.maxContextBytes > grant.perChat.maxContextBytes) continue;
      if (!(
        grant.eligible.sessionIds.includes(criteria.leadSessionId) ||
        (criteria.agentProfileId !== undefined &&
          grant.eligible.profileIds.includes(criteria.agentProfileId))
      ))
        continue;
      return grant;
    }
    return undefined;
  }
  /** Named refusals for a policy pin whose grant no longer holds. Revocation
   * outranks a revision bump so an operator's revoke always surfaces as such. */
  assertAdmission(pin: SpecialistStandingGrantPin, at: number = Date.now()) {
    const grant = this.find(pin.grantId);
    if (!grant || (grant.revokedAt === null && grant.revision !== pin.revision))
      throw Error('Standing grant changed; review a new authorization requestId');
    if (grant.revokedAt !== null)
      throw Error(
        'Standing grant revoked; ask the operator to renew it or approve a per-chat policy',
      );
    if (grant.expiresAt <= at)
      throw Error(
        'Standing grant expired; ask the operator to renew it or approve a per-chat policy',
      );
    return grant;
  }
  /** True when the grant is active and its routes include this consultation
   * route at its effective autonomy, so an Ask admission card is redundant.
   * Off still refuses first. The caller passes the route's effective mode. */
  admitsRoute(
    pin: SpecialistStandingGrantPin,
    route: {
      role: string;
      accountId: string;
      model: string;
      permissionMode: SpecialistGrantMode;
    },
  ) {
    const grant = this.assertAdmission(pin);
    return grant.routes.some(
      (covered) =>
        covered.role === route.role &&
        covered.accountId === route.accountId &&
        covered.model === route.model &&
        specialistGrantModeAdmits(covered.permissionMode, route.permissionMode),
    );
  }
  /** Count one consultation against today's UTC budget, atomically with the
   * policy reservation. Throws a named refusal when the budget is exhausted. */
  chargeDaily(grant: SpecialistStandingGrant) {
    const day = specialistGrantUtcDay();
    const row = this.db
      .prepare('SELECT count FROM specialist_grant_daily_usage WHERE grant_id=? AND day=?')
      .get(grant.grantId, day) as { count: number } | undefined;
    if ((row?.count ?? 0) >= grant.dailyConsultations)
      throw Error(
        `Standing grant daily limit reached after ${grant.dailyConsultations} consultations; resets at 00:00 UTC`,
      );
    this.db
      .prepare(
        `INSERT INTO specialist_grant_daily_usage VALUES(?,?,1)
        ON CONFLICT(grant_id, day) DO UPDATE SET count=count+1`,
      )
      .run(grant.grantId, day);
    return day;
  }
  /** Return a pre-dispatch refusal's daily slot, on the day it was charged. */
  refundDaily(grantId: string, chargedDay: number) {
    this.db
      .prepare(
        'UPDATE specialist_grant_daily_usage SET count=count-1 WHERE grant_id=? AND day=? AND count>0',
      )
      .run(grantId, chargedDay);
  }
  summaries(at: number = Date.now()): SpecialistStandingGrantSummary[] {
    const day = specialistGrantUtcDay(at);
    return this.list().map((grant) => {
      const row = this.db
        .prepare('SELECT count FROM specialist_grant_daily_usage WHERE grant_id=? AND day=?')
        .get(grant.grantId, day) as { count: number } | undefined;
      return { ...grant, dailyUsed: row?.count ?? 0, dailyDay: day };
    });
  }
}
