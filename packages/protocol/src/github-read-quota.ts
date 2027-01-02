import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
export const GITHUB_QUOTA_RESERVATIONS = 4096;
const MAX_PRINCIPALS = 128;
type State = {
  limit: number;
  remaining: number;
  resetAt: number;
  observedAt: number;
  retryAt: number;
  epochStart: number;
  allocation: number;
  spent: number;
  charged: number;
  probeAt: number | null;
};
type Request = {
  requestId: string;
  principalId: string;
  connectionId: string;
  background: boolean;
  cost: number;
  now: number;
  probe?: boolean;
};
type Metadata = { limit: number; remaining: number; resetAt: number; retryAt?: number };
/** Background pacing allows at least one whole bounded collection at the start of
 * each reset epoch (still capped by the principal's background allocation), so a
 * multi-workflow refresh is not withdrawn after every hourly reset. Observers cap
 * a collection at this many requests. */
export const GITHUB_READ_BACKGROUND_BURST = 32;
/** In-flight slots are released by transport completion, not time. A waiting
 * foreground caller rechecks after this interval. */
export const GITHUB_QUOTA_SLOT_RETRY_MS = 250;
/** Which limit refused a read. Only `retry_after` and `reserve` reflect GitHub's
 * own budget; the others are Mitzo's pacing of the shared account. */
export type GitHubQuotaLimit =
  /** GitHub asked clients to back off. */
  | 'retry_after'
  /** 60 charged requests (120 points) in the last minute. */
  | 'minute_window'
  /** 4 reads in flight, or 2 on this connection. */
  | 'in_flight'
  /** No fresh rate-limit observation; one identity probe a minute renews it. */
  | 'unmeasured'
  /** The 20% of GitHub's hourly limit that is never spent. */
  | 'reserve'
  /** The background half of the remaining budget, spread over the hour. */
  | 'background_share';
/** `limit` names the refusal; `retryAt` is the earliest time the same request
 * could be admitted, when known. */
export type GitHubQuotaDelay = Error & { limit: GitHubQuotaLimit; retryAt?: number };
const quotaDelayed = (limit: GitHubQuotaLimit, retryAt?: number): GitHubQuotaDelay =>
  Object.assign(Error('quota_delayed'), { limit }, retryAt === undefined ? {} : { retryAt });
/** REST resource budget shared by authenticated principal, never by rotating
 * connection/token. Outstanding reservations survive restart and are not refunded.
 * GraphQL requires a separately qualified points owner and is not admitted here. */
export class GitHubReadQuota {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_read_quota(principal_id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS github_read_reservations(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,connection_id TEXT NOT NULL,fingerprint TEXT NOT NULL,cost INTEGER NOT NULL,at INTEGER NOT NULL,expires_at INTEGER NOT NULL,finished INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS github_read_reservation_window ON github_read_reservations(principal_id,at);
   CREATE TABLE IF NOT EXISTS github_read_quota_control(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,principal_id TEXT,probe_at INTEGER,unbound_charges INTEGER NOT NULL);
   INSERT OR IGNORE INTO github_read_quota_control VALUES(1,1,NULL,NULL,0);`);
    const columns = this.db.prepare('PRAGMA table_info(github_read_reservations)').all() as {
      name: string;
    }[];
    // Pre-migration receipts may already have dispatched. Never make them reusable.
    if (!columns.some((c) => c.name === 'started'))
      this.db.exec(
        'ALTER TABLE github_read_reservations ADD COLUMN started INTEGER NOT NULL DEFAULT 1',
      );
    // `debited`: admission subtracted the cost from the observed remaining budget.
    // `uncharged`: GitHub answered 304 Not Modified, which its REST limit does not
    // count. Legacy rows default to debited and charged: never refunded.
    if (!columns.some((c) => c.name === 'debited'))
      this.db.exec(
        'ALTER TABLE github_read_reservations ADD COLUMN debited INTEGER NOT NULL DEFAULT 1',
      );
    if (!columns.some((c) => c.name === 'uncharged'))
      this.db.exec(
        'ALTER TABLE github_read_reservations ADD COLUMN uncharged INTEGER NOT NULL DEFAULT 0',
      );
    // `paced`: admission counted the cost against the background share. Legacy
    // rows default to not paced: their share is never refunded.
    if (!columns.some((c) => c.name === 'paced'))
      this.db.exec(
        'ALTER TABLE github_read_reservations ADD COLUMN paced INTEGER NOT NULL DEFAULT 0',
      );
  }
  private insertReservation(
    id: string,
    principalId: string,
    connectionId: string,
    fingerprint: string,
    cost: number,
    at: number,
    expiresAt: number,
    debited: boolean,
    paced = false,
  ) {
    this.db
      .prepare(
        'INSERT INTO github_read_reservations(id,principal_id,connection_id,fingerprint,cost,at,expires_at,finished,started,debited,uncharged,paced) VALUES (?,?,?,?,?,?,?,0,0,?,0,?)',
      )
      .run(
        id,
        principalId,
        connectionId,
        fingerprint,
        cost,
        at,
        expiresAt,
        debited ? 1 : 0,
        paced ? 1 : 0,
      );
  }
  private control() {
    return this.db.prepare('SELECT * FROM github_read_quota_control WHERE id=1').get() as {
      epoch: number;
      principal_id: string | null;
      probe_at: number | null;
      unbound_charges: number;
    };
  }
  /** Only the trusted read owner mints request IDs. The epoch is part of the ID,
   * so changing a retry's time cannot turn a compacted receipt into fresh work. */
  requestId(now = Date.now()) {
    if (!Number.isSafeInteger(now) || now < 0) throw Error('invalid_quota_request');
    return this.db.transaction(() => {
      const n = this.reservationCount();
      if (n >= GITHUB_QUOTA_RESERVATIONS) {
        const removed = this.db
          .prepare('DELETE FROM github_read_reservations WHERE at<=? AND expires_at<=?')
          .run(now - 60000, now);
        if (n - removed.changes >= GITHUB_QUOTA_RESERVATIONS) throw Error('quota_retention_limit');
        this.db.prepare('UPDATE github_read_quota_control SET epoch=epoch+1 WHERE id=1').run();
      }
      return `q1:${this.control().epoch}:${randomUUID()}`;
    })();
  }
  private reservationCount() {
    return (
      this.db.prepare('SELECT count(*) n FROM github_read_reservations').get() as {
        n: number;
      }
    ).n;
  }
  private capacity(id: string) {
    const epoch = /^q1:([1-9][0-9]*):[^:]+$/.exec(id);
    if (!epoch || Number(epoch[1]) !== this.control().epoch)
      throw Error('reservation_epoch_expired');
    if (this.reservationCount() >= GITHUB_QUOTA_RESERVATIONS) throw Error('quota_retention_limit');
  }
  inspect(principalId: string): State {
    const row = this.db
      .prepare('SELECT data FROM github_read_quota WHERE principal_id=?')
      .get(principalId) as { data: string } | undefined;
    return row
      ? (JSON.parse(row.data) as State)
      : {
          limit: 0,
          remaining: 0,
          resetAt: 0,
          observedAt: 0,
          retryAt: 0,
          epochStart: 0,
          allocation: 0,
          spent: 0,
          charged: 0,
          probeAt: null,
        };
  }
  private save(principalId: string, state: State) {
    const exists = this.db
      .prepare('SELECT 1 FROM github_read_quota WHERE principal_id=?')
      .get(principalId);
    const { n } = this.db.prepare('SELECT count(*) n FROM github_read_quota').get() as {
      n: number;
    };
    if (!exists && n >= MAX_PRINCIPALS) throw Error('quota_retention_limit');
    this.db
      .prepare(
        'INSERT INTO github_read_quota VALUES (?,?) ON CONFLICT(principal_id) DO UPDATE SET data=excluded.data',
      )
      .run(principalId, JSON.stringify(state));
  }
  observe(principalId: string, m: Metadata, now: number) {
    if (
      !/^github:[1-9][0-9]*$/.test(principalId) ||
      principalId.length > 200 ||
      ![m.limit, m.remaining, m.resetAt, now, m.retryAt ?? 0].every(Number.isSafeInteger) ||
      now < 0 ||
      m.limit < 1 ||
      m.remaining < 0 ||
      m.remaining > m.limit ||
      m.resetAt <= now
    )
      throw Error('invalid_quota_metadata');
    this.db.transaction(() => {
      const s = this.inspect(principalId);
      s.retryAt = Math.max(s.retryAt, m.retryAt ?? 0);
      if (s.resetAt === 0 || (now >= s.resetAt && m.resetAt > s.resetAt)) {
        s.limit = m.limit;
        s.remaining = m.remaining;
        s.resetAt = m.resetAt;
        s.epochStart = now;
        s.spent = 0;
        s.allocation = Math.max(0, Math.floor((m.remaining - Math.ceil(m.limit * 0.2)) / 2));
      } else {
        // Delayed responses and duplicated remaining headers cannot refill an epoch.
        if (m.resetAt !== s.resetAt) {
          this.save(principalId, s);
          return;
        }
        s.limit = Math.min(s.limit, m.limit);
        s.remaining = Math.min(s.remaining, m.remaining);
        s.allocation = Math.min(
          s.allocation,
          s.spent + Math.max(0, Math.floor((s.remaining - Math.ceil(s.limit * 0.2)) / 2)),
        );
      }
      s.observedAt = now;
      this.save(principalId, s);
    })();
  }
  reserve(r: Request) {
    if (
      ![r.requestId, r.principalId, r.connectionId].every(
        (v) => v && Buffer.byteLength(v) <= 200,
      ) ||
      !/^github:[1-9][0-9]*$/.test(r.principalId) ||
      !Number.isSafeInteger(r.cost) ||
      r.cost < 1 ||
      r.cost > 120 ||
      !Number.isSafeInteger(r.now) ||
      r.now < 0
    )
      throw Error('invalid_quota_request');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([r.principalId, r.connectionId, r.background, r.cost, r.probe === true]),
      )
      .digest('hex');
    return this.db.transaction(() => {
      const old = this.db
        .prepare('SELECT fingerprint,expires_at FROM github_read_reservations WHERE id=?')
        .get(r.requestId) as { fingerprint: string; expires_at: number } | undefined;
      if (old) {
        if (old.fingerprint !== fingerprint) throw Error('request_conflict');
        return { id: r.requestId, expiresAt: old.expires_at };
      }
      this.capacity(r.requestId);
      const s = this.inspect(r.principalId);
      const window = this.db
        .prepare(
          'SELECT count(*) requests,COALESCE(sum(cost),0) points FROM github_read_reservations WHERE principal_id=? AND at>? AND uncharged=0',
        )
        .get(r.principalId, r.now - 60000) as {
        requests: number;
        points: number;
      };
      const active = this.active(r.connectionId, r.now);
      if (s.retryAt > r.now) throw quotaDelayed('retry_after', s.retryAt);
      if (window.requests >= 60 || window.points + r.cost > 120)
        throw quotaDelayed('minute_window', this.windowOpensAt(r.principalId, r.now));
      if (active.total >= 4 || active.connection >= 2)
        throw quotaDelayed('in_flight', r.now + GITHUB_QUOTA_SLOT_RETRY_MS);
      // Before GitHub's reset the budget only shrinks, so an old observation at
      // the reserve is conclusive: not even the one-a-minute probe may spend it.
      if (s.resetAt > r.now && s.remaining - r.cost < Math.ceil(s.limit * 0.2))
        throw quotaDelayed('reserve', s.resetAt);
      const fresh = s.resetAt > r.now && s.observedAt >= r.now - 60000;
      let debited = false;
      if (!fresh) {
        if (!r.probe || r.cost !== 1) throw quotaDelayed('unmeasured');
        if (active.principal(r.principalId))
          throw quotaDelayed('unmeasured', r.now + GITHUB_QUOTA_SLOT_RETRY_MS);
        if (s.probeAt !== null && r.now - s.probeAt < 60000)
          throw quotaDelayed('unmeasured', s.probeAt + 60000);
        s.probeAt = r.now;
      } else {
        const paced = Math.min(
          s.allocation,
          GITHUB_READ_BACKGROUND_BURST +
            Math.floor(
              (s.allocation * Math.max(0, r.now - s.epochStart)) /
                Math.max(1, s.resetAt - s.epochStart),
            ),
        );
        if (r.background && s.spent + r.cost > paced)
          throw quotaDelayed('background_share', this.shareOpensAt(s, r.cost));
        if (r.background) s.spent += r.cost;
        s.remaining -= r.cost;
        debited = true;
      }
      s.charged++;
      this.save(r.principalId, s);
      const expiresAt = r.now + 20000;
      this.insertReservation(
        r.requestId,
        r.principalId,
        r.connectionId,
        fingerprint,
        r.cost,
        r.now,
        expiresAt,
        debited,
        debited && r.background,
      );
      return { id: r.requestId, expiresAt };
    })();
  }
  /** GitHub answered a dispatched conditional read with 304 Not Modified, which
   * does not count against its REST limit. Only a started, unfinished receipt of
   * an attested principal qualifies, exactly once: the read leaves the minute
   * window, and any admission debit returns to the observed remaining budget
   * and, for a background read, to its paced share: that share spreads GitHub's
   * budget over the hour, and this read spent none of it. Uncertain outcomes
   * (transport failure, cancellation, expiry) never reach here and stay charged. */
  settleNotModified(id: string) {
    this.db.transaction(() => {
      const r = this.db
        .prepare(
          'SELECT principal_id,cost,started,finished,debited,uncharged,paced FROM github_read_reservations WHERE id=?',
        )
        .get(id) as
        | {
            principal_id: string;
            cost: number;
            started: number;
            finished: number;
            debited: number;
            uncharged: number;
            paced: number;
          }
        | undefined;
      if (!r?.started || r.finished || r.uncharged || !r.principal_id)
        throw Error('reservation_consumed');
      this.db.prepare('UPDATE github_read_reservations SET uncharged=1 WHERE id=?').run(id);
      const s = this.inspect(r.principal_id);
      s.charged = Math.max(0, s.charged - 1);
      if (r.debited) s.remaining = Math.min(s.limit, s.remaining + r.cost);
      if (r.paced) s.spent = Math.max(0, s.spent - r.cost);
      this.save(r.principal_id, s);
    })();
  }
  /** The oldest reservation in the one-minute window leaves it first. */
  private windowOpensAt(principalId: string, now: number) {
    const { oldest } = this.db
      .prepare(
        // Same rows as the window count: uncharged 304s never hold a slot.
        'SELECT min(at) oldest FROM github_read_reservations WHERE principal_id=? AND at>? AND uncharged=0',
      )
      .get(principalId, now - 60000) as { oldest: number | null };
    return (oldest ?? now) + 60001;
  }
  /** When the paced background share next covers `cost` more requests: within
   * this hour while the share lasts, else at GitHub's reset. */
  private shareOpensAt(s: State, cost: number) {
    const spent = s.spent + cost;
    if (spent > s.allocation) return s.resetAt;
    const paced = spent - GITHUB_READ_BACKGROUND_BURST;
    return s.epochStart + Math.ceil((paced * (s.resetAt - s.epochStart)) / s.allocation);
  }
  /** A successful response without REST quota headers (for example a log
   * download GitHub redirects to blob storage) proves the credential is usable
   * but carries no budget metadata. The charge stands and freshness is unchanged;
   * only the completed probe's one-minute gate is released, so the next read may
   * probe again. Probes stay exclusive per principal. */
  releaseUnmeteredProbe(principalId: string) {
    if (!/^github:[1-9][0-9]*$/.test(principalId)) throw Error('invalid_quota_request');
    this.db.transaction(() => {
      const s = this.inspect(principalId);
      if (s.probeAt === null) return;
      s.probeAt = null;
      this.save(principalId, s);
    })();
  }
  private active(connectionId: string, now: number) {
    const rows = this.db
      .prepare(
        'SELECT principal_id,connection_id FROM github_read_reservations WHERE finished=0 AND expires_at>?',
      )
      .all(now) as { principal_id: string; connection_id: string }[];
    return {
      total: rows.length,
      connection: rows.filter((r) => r.connection_id === connectionId).length,
      principal: (id: string) => rows.filter((r) => r.principal_id === id).length,
    };
  }
  /** A reservation is a receipt, not reusable permission to perform HTTP I/O. */
  start(id: string, now: number) {
    if (!Number.isSafeInteger(now) || now < 0) throw Error('invalid_quota_request');
    this.db.transaction(() => {
      const r = this.db
        .prepare('SELECT expires_at,started,finished FROM github_read_reservations WHERE id=?')
        .get(id) as { expires_at: number; started: number; finished: number } | undefined;
      if (!r || r.expires_at <= now) throw Error('reservation_expired');
      if (r.started || r.finished) throw Error('reservation_consumed');
      this.db.prepare('UPDATE github_read_reservations SET started=1 WHERE id=?').run(id);
    })();
  }
  /** The fixed trusted credential owner alone uses this escrow for initial /user.
   * No caller-selected principal or connection identity can attest an account. */
  reserveIdentity(requestId: string, connectionId: string, now: number, background = false) {
    if (
      ![requestId, connectionId].every((v) => v && Buffer.byteLength(v) <= 200) ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      throw Error('invalid_quota_request');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(['identity', connectionId, background]))
      .digest('hex');
    const old = this.db
      .prepare(
        'SELECT principal_id,fingerprint,expires_at FROM github_read_reservations WHERE id=?',
      )
      .get(requestId) as
      | {
          principal_id: string;
          fingerprint: string;
          expires_at: number;
        }
      | undefined;
    if (old?.fingerprint === fingerprint)
      return { id: requestId, expiresAt: old.expires_at, principalId: old.principal_id || null };
    if (old && !old.principal_id) throw Error('request_conflict');
    const principalId = old?.principal_id ?? this.control().principal_id;
    if (principalId)
      return {
        ...this.reserve({
          requestId,
          connectionId,
          principalId,
          background,
          cost: 1,
          now,
          probe: true,
        }),
        principalId,
      };
    return this.db.transaction(() => {
      this.capacity(requestId);
      const current = this.control();
      if (current.probe_at !== null && now - current.probe_at < 60000)
        throw quotaDelayed('unmeasured', current.probe_at + 60000);
      const active = this.active(connectionId, now);
      if (active.total >= 4 || active.connection >= 2)
        throw quotaDelayed('in_flight', now + GITHUB_QUOTA_SLOT_RETRY_MS);
      const expiresAt = now + 20000;
      this.insertReservation(requestId, '', connectionId, fingerprint, 1, now, expiresAt, false);
      this.db
        .prepare(
          'UPDATE github_read_quota_control SET probe_at=?,unbound_charges=unbound_charges+1 WHERE id=1',
        )
        .run(now);
      return { id: requestId, expiresAt, principalId: null };
    })();
  }
  attest(id: string, principalId: string) {
    if (!/^github:[1-9][0-9]*$/.test(principalId) || principalId.length > 200)
      throw Error('invalid_quota_principal');
    this.db.transaction(() => {
      const r = this.db
        .prepare('SELECT principal_id,started FROM github_read_reservations WHERE id=?')
        .get(id) as { principal_id: string; started: number } | undefined;
      if (!r?.started) throw Error('reservation_consumed');
      if (r.principal_id !== principalId) {
        const c = this.control(),
          s = this.inspect(principalId);
        const charge = r.principal_id ? 1 : c.unbound_charges;
        s.charged += charge;
        s.remaining = Math.max(0, s.remaining - charge);
        this.save(principalId, s);
        // Uncertain bootstrap failures remain charged, even if their receipts were compacted.
        this.db
          .prepare(
            "UPDATE github_read_reservations SET principal_id=? WHERE principal_id='' OR id=?",
          )
          .run(principalId, id);
        this.db.prepare('UPDATE github_read_quota_control SET unbound_charges=0 WHERE id=1').run();
      }
      this.db
        .prepare('UPDATE github_read_quota_control SET principal_id=? WHERE id=1')
        .run(principalId);
    })();
  }
  defer(principalId: string, retryAt: number, now: number) {
    if (!Number.isSafeInteger(retryAt) || retryAt < now) throw Error('invalid_quota_metadata');
    this.db.transaction(() => {
      const s = this.inspect(principalId);
      s.retryAt = Math.max(s.retryAt, retryAt);
      this.save(principalId, s);
    })();
  }
  deferIdentity(retryAt: number, now: number) {
    if (!Number.isSafeInteger(retryAt) || retryAt < now) throw Error('invalid_quota_metadata');
    // Escrow admits at most one unknown-identity probe per minute. Extending
    // that fence preserves Retry-After even before any numeric identity exists.
    this.db
      .prepare(
        'UPDATE github_read_quota_control SET probe_at=max(COALESCE(probe_at,0),?) WHERE id=1',
      )
      .run(retryAt - 60000);
  }
  finish(id: string) {
    this.db.prepare('UPDATE github_read_reservations SET finished=1 WHERE id=?').run(id);
  }
}
