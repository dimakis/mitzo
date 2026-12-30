import { SignJWT, jwtVerify, decodeJwt } from 'jose';
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';

const INSECURE_PASSPHRASES = ['change-me', 'change-me-to-something-secure'];
const INSECURE_SECRETS = [
  'dev-secret-replace-in-production-min32chars!',
  'replace-with-random-secret-key-min-32-chars',
];
const MAX_COOKIE_AGE_HOURS = 8_760;

export function parseCookieMaxAgeHours(value = '24'): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= MAX_COOKIE_AGE_HOURS ? parsed : null;
}

export function validateConfig(
  passphrase?: string,
  secret?: string,
  maxAgeHours = '24',
  parsedMaxAge: number | null = parseCookieMaxAgeHours(maxAgeHours),
): string | null {
  if (!passphrase || INSECURE_PASSPHRASES.includes(passphrase)) {
    return 'AUTH_PASSPHRASE must be set to a secure value in .env';
  }
  if (
    !secret ||
    INSECURE_SECRETS.includes(secret) ||
    new TextEncoder().encode(secret).length < 32
  ) {
    return 'AUTH_SECRET must be set to a secure value (min 32 chars) in .env';
  }
  if (parsedMaxAge === null) {
    return `COOKIE_MAX_AGE_HOURS must be a positive whole number no greater than ${MAX_COOKIE_AGE_HOURS}`;
  }
  return null;
}

export interface AuthSession {
  id: string;
  expiresAt: number;
}

export interface AuthRevocationStore {
  isAuthSessionRevoked(session: AuthSession): boolean;
  revokeAuthSession(session: AuthSession): void;
}

type AuthInvalidationReason = 'expired' | 'revoked';
type AuthInvalidationListener = (reason: AuthInvalidationReason) => void;

export interface InteractiveAuthConfig {
  passphrase: string;
  secret: string;
  maxAgeHours: number;
  cookieName: string;
  /** Explicit isolated realm: rejects ordinary/legacy JWTs and the normal cookie. */
  realm?: { issuer: string; audience: string };
  /** Observe login lifecycle without a logger import. A throwing observer never
   * affects authentication. */
  onEvent?: (event: AuthLifecycleEvent) => void;
}

/** Login lifecycle facts for observability. `loginRef` is a one-way reference,
 * never the login ID or token. `bound` counts the transports and runtimes that
 * were registered on the login when it ended and were notified.
 *
 * `otherCurrentLogins` is null when it could not be counted (the revocation
 * read failed); `countFailure` then names the error class. A relayed
 * invalidation comes from another process that owns the login's revocation and
 * expiry; this process knows neither why it ended nor when it would expire. */
export type AuthLifecycleEvent =
  | {
      type: 'login_created';
      loginRef: string;
      expiresAt: number;
      otherCurrentLogins: number | null;
      countFailure?: string;
    }
  | { type: 'login_expired'; loginRef: string; expiresAt: number; bound: number }
  | { type: 'login_revoked'; loginRef: string; expiresAt: number; bound: number }
  | { type: 'login_invalidation_relayed'; loginRef: string; bound: number };

/** Stable, non-reversible reference to a login for correlating its log events. */
export function authLoginRef(id: string): string {
  return createHash('sha256').update(`mitzo-login:${id}`).digest('hex').slice(0, 12);
}

/** No ambient config, logger, filesystem, internal-token or custodian imports.
 * Constructing this factory creates only process-local session state. Timers
 * start only when a session is registered or revoked. */
export function createInteractiveAuth(input: InteractiveAuthConfig) {
  const config = { ...input, realm: input.realm ? { ...input.realm } : undefined };
  const error = validateConfig(config.passphrase, config.secret, String(config.maxAgeHours));
  if (error) throw new Error(error);
  if (!/^[A-Za-z0-9_-]+$/.test(config.cookieName)) throw new Error('Invalid cookie namespace');
  if (
    config.realm &&
    (!config.realm.issuer.trim() ||
      !config.realm.audience.trim() ||
      config.cookieName === 'cc_auth')
  )
    throw new Error('An isolated issuer, audience and cookie namespace are required');
  const PASSPHRASE = config.passphrase;
  const SECRET = new TextEncoder().encode(config.secret);
  const MAX_AGE_HOURS = config.maxAgeHours;
  const COOKIE_NAME = config.cookieName;
  const revokedSessions = new Map<string, number>();
  let revocationStore: AuthRevocationStore | undefined;
  const activeSessions = new Map<string, Set<AuthInvalidationListener>>();
  const authenticatedOperators = new Map<string, AuthSession>();
  const MAX_TIMER_DELAY_MS = 2_147_000_000;
  const onEvent = input.onEvent;
  /** Logins whose expiry was already reported. Every bound listener has its own
   * timer, and timers can fire far apart (macOS pauses them during sleep), so
   * an entry is kept while any listener of that login is still registered. */
  const reportedExpiries = new Set<string>();
  /** Builds the event inside the guard, so a failing read made only for
   * observability can never fail the authentication operation reporting it. */
  function emit(event: () => AuthLifecycleEvent) {
    if (!onEvent) return;
    try {
      onEvent(event());
    } catch {
      // Observability must never change authentication; the observer owns its errors.
    }
  }

  async function login(passphrase: string): Promise<string | null> {
    if (passphrase !== PASSPHRASE) return null;

    const id = randomUUID();
    const jwt = new SignJWT({ sub: 'user' });
    if (config.realm) jwt.setIssuer(config.realm.issuer).setAudience(config.realm.audience);
    const token = await jwt
      .setProtectedHeader({ alg: 'HS256' })
      .setJti(id)
      .setExpirationTime(`${MAX_AGE_HOURS}h`)
      .setIssuedAt()
      .sign(SECRET);
    emit(() => {
      const created = {
        type: 'login_created' as const,
        loginRef: authLoginRef(id),
        expiresAt: (decodeJwt(token).exp ?? 0) * 1000,
      };
      // The revocation check may read the durable store. Its failure leaves the
      // count unknown and is reported; it never fails the login.
      try {
        const now = Date.now();
        let otherCurrentLogins = 0;
        for (const session of authenticatedOperators.values())
          if (session.expiresAt > now && !isSessionRevoked(session)) otherCurrentLogins++;
        return { ...created, otherCurrentLogins };
      } catch (error) {
        return {
          ...created,
          otherCurrentLogins: null,
          countFailure: error instanceof Error ? error.name : typeof error,
        };
      }
    });
    return token;
  }

  /** Reported once per login that has a registered transport or runtime when it
   * expires, by whichever of their timers fires first. */
  function reportExpiry(session: AuthSession) {
    if (reportedExpiries.has(session.id)) return;
    reportedExpiries.add(session.id);
    emit(() => ({
      type: 'login_expired',
      loginRef: authLoginRef(session.id),
      expiresAt: session.expiresAt,
      bound: activeSessions.get(session.id)?.size ?? 0,
    }));
  }

  /** Used only by narrowly scoped, recent-reauthorization flows. */
  function verifyPassphrase(passphrase: string): boolean {
    return passphrase === PASSPHRASE;
  }

  function isSessionRevoked(session: AuthSession): boolean {
    if (revocationStore?.isAuthSessionRevoked(session)) return true;
    const revokedUntil = revokedSessions.get(session.id);
    if (revokedUntil === undefined) return false;
    if (revokedUntil <= Date.now()) {
      revokedSessions.delete(session.id);
      return false;
    }
    return true;
  }

  /** Signed, unexpired identity for revocation only. This never grants access:
   * even an already revoked token must remain retryable after a durable write fails.
   */
  async function verifyLogoutToken(token: string): Promise<AuthSession | null> {
    try {
      const { payload } = await jwtVerify(
        token,
        SECRET,
        config.realm
          ? { issuer: config.realm.issuer, audience: config.realm.audience, algorithms: ['HS256'] }
          : undefined,
      );
      if (
        payload.sub !== 'user' ||
        (config.realm !== undefined &&
          (typeof payload.jti !== 'string' || payload.jti.length === 0)) ||
        typeof payload.exp !== 'number' ||
        (typeof payload.jti !== 'undefined' && typeof payload.jti !== 'string')
      ) {
        return null;
      }
      const id = payload.jti ?? createHash('sha256').update(token).digest('base64url');
      return { id, expiresAt: payload.exp * 1000 };
    } catch {
      return null;
    }
  }

  async function authenticateToken(token: string): Promise<AuthSession | null> {
    try {
      const session = await verifyLogoutToken(token);
      if (!session || isSessionRevoked(session)) return null;
      for (const [id, saved] of authenticatedOperators)
        if (saved.expiresAt <= Date.now()) authenticatedOperators.delete(id);
      // Classification follows successful signature/revocation verification.
      // A legacy token accepted by ordinary auth must not expand a different
      // signing realm into cross-login primary-operator authority.
      const claims = decodeJwt(token);
      if (config.realm || (claims.iss === undefined && claims.aud === undefined))
        authenticatedOperators.set(session.id, session);
      return session;
    } catch {
      return null;
    }
  }

  async function verifyToken(token: string): Promise<boolean> {
    return (await authenticateToken(token)) !== null;
  }

  function extractBearerToken(req: Request): string | undefined {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
    return undefined;
  }

  function extractSseQueryToken(req: Request): string | undefined {
    if (req.path !== '/events' && req.path !== '/chat/events') return undefined;
    return typeof req.query.token === 'string' ? req.query.token : undefined;
  }

  function selectRequestToken(req: Request): string | undefined {
    // Explicit credentials are authoritative. Never let a stale ambient cookie
    // override them or rescue an invalid credential supplied by the caller.
    if (req.headers.authorization !== undefined) return extractBearerToken(req);
    const isSseRoute = req.path === '/events' || req.path === '/chat/events';
    if (isSseRoute && Object.prototype.hasOwnProperty.call(req.query, 'token')) {
      return extractSseQueryToken(req);
    }
    return req.cookies?.[COOKIE_NAME];
  }

  async function authenticateRequest(
    req: Pick<Request, 'headers' | 'path' | 'query' | 'cookies'>,
  ): Promise<AuthSession | null> {
    const token = selectRequestToken(req as Request);
    return token ? authenticateToken(token) : null;
  }
  async function verifyWsAuth(cookie: string | undefined): Promise<boolean> {
    if (!cookie) return false;

    const cookies = cookie.split(';').reduce(
      (acc, c) => {
        const [key, ...val] = c.trim().split('=');
        acc[key] = val.join('=');
        return acc;
      },
      {} as Record<string, string>,
    );

    const token = cookies[COOKIE_NAME];
    return token ? verifyToken(token) : false;
  }

  function extractCookieToken(cookie: string | undefined): string | undefined {
    if (!cookie) return undefined;
    const cookies = cookie.split(';').reduce(
      (acc, value) => {
        const [key, ...parts] = value.trim().split('=');
        acc[key] = parts.join('=');
        return acc;
      },
      {} as Record<string, string>,
    );
    return cookies[COOKIE_NAME];
  }

  /** Query credentials are explicit for native clients and take precedence over cookies. */
  async function authenticateWs(
    cookie: string | undefined,
    queryToken: string | null,
  ): Promise<AuthSession | null> {
    const token = queryToken !== null ? queryToken : extractCookieToken(cookie);
    return token ? authenticateToken(token) : null;
  }

  function scheduleAt(expiresAt: number, callback: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        callback();
        return;
      }
      timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_DELAY_MS));
      timer.unref?.();
    };
    schedule();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }

  /** Register an active transport for immediate expiry and logout enforcement. */
  function registerAuthSession(
    session: AuthSession,
    listener: AuthInvalidationListener,
  ): () => void {
    if (isSessionRevoked(session)) {
      listener('revoked');
      return () => undefined;
    }
    if (session.expiresAt <= Date.now()) {
      listener('expired');
      return () => undefined;
    }
    const listeners = activeSessions.get(session.id) ?? new Set<AuthInvalidationListener>();
    listeners.add(listener);
    activeSessions.set(session.id, listeners);
    const cancelExpiry = scheduleAt(session.expiresAt, () => {
      reportExpiry(session);
      listener('expired');
    });
    return () => {
      cancelExpiry();
      const current = activeSessions.get(session.id);
      current?.delete(listener);
      if (current?.size === 0) {
        activeSessions.delete(session.id);
        // No timer of this login remains, so no later duplicate is possible.
        reportedExpiries.delete(session.id);
      }
    };
  }

  function revokeAuthSession(session: AuthSession | undefined): void {
    endAuthSession(session, false);
  }

  /** An invalidation forwarded from the process that owns the login (the
   * Symposium custodian receives only its ID and chooses its own refusal
   * window). Enforcement is the same as a revocation, but it is not reported as
   * an operator revocation: the owning process reports that, and this one knows
   * neither the cause nor the real expiry. */
  function invalidateRelayedAuthSession(session: AuthSession): void {
    endAuthSession(session, true);
  }

  function endAuthSession(session: AuthSession | undefined, relayed: boolean): void {
    if (!session) return;
    // Retain process-local refusal even when the durable writer fails. The
    // failure is propagated; callers cannot acknowledge an unpersisted logout.
    revokedSessions.set(session.id, session.expiresAt);
    let persistenceError: unknown;
    try {
      revocationStore?.revokeAuthSession(session);
    } catch (error) {
      persistenceError = error;
    }
    scheduleAt(session.expiresAt, () => {
      if (revokedSessions.get(session.id) === session.expiresAt) revokedSessions.delete(session.id);
    });
    const listeners = activeSessions.get(session.id);
    activeSessions.delete(session.id);
    reportedExpiries.delete(session.id);
    const bound = listeners?.size ?? 0;
    const loginRef = authLoginRef(session.id);
    emit(() =>
      relayed
        ? { type: 'login_invalidation_relayed', loginRef, bound }
        : { type: 'login_revoked', loginRef, expiresAt: session.expiresAt, bound },
    );
    const failures: unknown[] = persistenceError ? [persistenceError] : [];
    for (const listener of listeners ?? []) {
      try {
        listener('revoked');
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Login revocation remains unconfirmed');
  }

  /** Logout invalidation must outlive an individual proxied HTTP request. */
  function revokeOperatorSessions(
    sessions: readonly (AuthSession | null)[],
    notify?: (jti: string) => void,
  ) {
    const failures: unknown[] = [];
    for (const session of sessions) {
      if (!session) continue;
      try {
        revokeAuthSession(session);
      } catch (error) {
        failures.push(error);
      }
      try {
        notify?.(session.id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Operator logout remains unconfirmed');
  }

  return {
    setRevocationStore(store: AuthRevocationStore) {
      if (revocationStore && revocationStore !== store)
        throw new Error('Authentication revocation owner cannot be replaced');
      revocationStore = store;
      for (const [id, expiresAt] of revokedSessions) store.revokeAuthSession({ id, expiresAt });
    },
    hasPersistentRevocationAuthority: () => revocationStore !== undefined,
    /** Only the verified `user` subject in this factory's signing realm. */
    isAuthenticatedOperatorSessionId: (id: string) => {
      const session = authenticatedOperators.get(id);
      return !!session && session.expiresAt > Date.now() && !isSessionRevoked(session);
    },
    /** The current authenticated operator login for an ID, so a server-side
     * owner (e.g. PR Watch auto-start after an agent publishes) can act under
     * the chat's existing login rather than inventing an identity. */
    authenticatedOperatorSession: (id: string): AuthSession | undefined => {
      const session = authenticatedOperators.get(id);
      return session && session.expiresAt > Date.now() && !isSessionRevoked(session)
        ? { id: session.id, expiresAt: session.expiresAt }
        : undefined;
    },
    /** The newest current authenticated operator login (latest expiry), if
     * any: the same verified `user` subject on whichever device signed in last.
     * A standing PR Watch renews under it after its own login ends. */
    newestOperatorSession: (): AuthSession | undefined => {
      let newest: AuthSession | undefined;
      const now = Date.now();
      for (const session of authenticatedOperators.values())
        if (
          session.expiresAt > now &&
          !isSessionRevoked(session) &&
          (!newest || session.expiresAt > newest.expiresAt)
        )
          newest = session;
      return newest && { id: newest.id, expiresAt: newest.expiresAt };
    },
    login,
    verifyPassphrase,
    authenticateToken,
    verifyLogoutToken,
    verifyToken,
    authenticateRequest,
    verifyWsAuth,
    authenticateWs,
    registerAuthSession,
    revokeAuthSession,
    invalidateRelayedAuthSession,
    revokeOperatorSessions,
    isSessionRevoked,
    selectRequestToken,
    cookieName: COOKIE_NAME,
    maxAgeHours: MAX_AGE_HOURS,
  };
}
