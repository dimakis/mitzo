import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';

vi.mock('fs', () => {
  throw Error('core imported filesystem');
});
vi.mock('node:fs', () => {
  throw Error('core imported filesystem');
});
vi.mock('../internal-token.js', () => {
  throw Error('core imported internal-token');
});
vi.mock('../logger.js', () => {
  throw Error('core imported logger');
});
vi.mock('../app.js', () => {
  throw Error('core imported app');
});
vi.mock('../symposium-custodian-authority.js', () => {
  throw Error('core imported custodian');
});
import { createInteractiveAuth } from '../interactive-auth-core.js';

const config = {
  passphrase: 'synthetic-recovery-passphrase',
  secret: 'synthetic-recovery-secret-at-least-32-bytes',
  maxAgeHours: 1,
  cookieName: 'synthetic_recovery',
  realm: { issuer: 'synthetic-recovery-issuer', audience: 'synthetic-recovery-audience' },
};
const request = (headers = {}, cookies = {}) => ({
  headers,
  cookies,
  path: '/protected',
  query: {},
});
afterEach(() => vi.useRealTimers());

describe('configured interactive auth', () => {
  it('imports and creates without ambient configuration or privileged modules', async () => {
    vi.stubEnv('AUTH_SECRET', '');
    try {
      expect(createInteractiveAuth(config).verifyPassphrase(config.passphrase)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('binds JWT issuer/audience/secret and cookie realm, rejecting normal/legacy/privileged credentials', async () => {
    const recovery = createInteractiveAuth(config);
    const normal = createInteractiveAuth({ ...config, cookieName: 'cc_auth', realm: undefined });
    const token = (await recovery.login(config.passphrase))!;
    expect(await recovery.login('wrong')).toBeNull();
    expect(await recovery.authenticateToken(token)).not.toBeNull();
    expect(await recovery.authenticateToken((await normal.login(config.passphrase))!)).toBeNull();
    for (const claims of [
      { iss: 'wrong', aud: config.realm.audience },
      { iss: config.realm.issuer, aud: 'wrong' },
    ]) {
      const foreign = await new SignJWT({ sub: 'user', ...claims })
        .setProtectedHeader({ alg: 'HS256' })
        .setJti('synthetic')
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(config.secret));
      expect(await recovery.authenticateToken(foreign)).toBeNull();
    }
    const legacy = await new SignJWT({
      sub: 'user',
      iss: config.realm.issuer,
      aud: config.realm.audience,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.secret));
    expect(await recovery.authenticateToken(legacy)).toBeNull();
    expect(await normal.authenticateToken(legacy)).not.toBeNull();
    expect(
      await recovery.authenticateRequest(
        request(
          { 'x-internal-token': 'synthetic', 'x-custodian-token': 'synthetic' },
          { cc_auth: token },
        ),
      ),
    ).toBeNull();
    expect(
      await recovery.authenticateRequest(request({}, { synthetic_recovery: token })),
    ).not.toBeNull();
    expect(
      await recovery.authenticateRequest(
        request({ authorization: 'Bearer invalid' }, { synthetic_recovery: token }),
      ),
    ).toBeNull();
    expect(
      await createInteractiveAuth({
        ...config,
        secret: 'synthetic-other-secret-at-least-32-bytes',
      }).authenticateToken(token),
    ).toBeNull();
  });
  it('retains normal no-jti legacy identity and explicit SSE/WS credential precedence', async () => {
    const auth = createInteractiveAuth({ ...config, realm: undefined });
    const token = await new SignJWT({ sub: 'user' })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.secret));
    const session = await auth.authenticateToken(token);
    expect(session?.id).toBeTruthy();
    expect(await auth.authenticateToken(token)).toEqual(session);
    expect(await auth.authenticateWs(`synthetic_recovery=${token}`, 'invalid')).toBeNull();
    expect(await auth.verifyWsAuth(`other=x; synthetic_recovery=${token}`)).toBe(true);
    expect(
      await auth.authenticateRequest({
        ...request({}, { synthetic_recovery: token }),
        path: '/events',
        query: { token: ['invalid'] },
      }),
    ).toBeNull();
    expect(
      await auth.authenticateRequest({
        ...request({}, { synthetic_recovery: token }),
        query: { token: 'ignored' },
      }),
    ).toEqual(session);
  });
  it('enforces expiry, immediate revocation, unregister and isolated session registries', async () => {
    vi.useFakeTimers();
    const auth = createInteractiveAuth(config),
      other = createInteractiveAuth(config);
    const token = (await auth.login(config.passphrase))!,
      session = (await auth.authenticateToken(token))!;
    const notify = vi.fn(),
      detached = vi.fn();
    const unregister = auth.registerAuthSession(session, detached);
    unregister();
    auth.registerAuthSession(session, notify);
    auth.revokeAuthSession(session);
    expect(notify).toHaveBeenCalledWith('revoked');
    expect(detached).not.toHaveBeenCalled();
    expect(await auth.authenticateToken(token)).toBeNull();
    expect(await other.authenticateToken(token)).not.toBeNull();
    const expired = vi.fn();
    other.registerAuthSession(session, expired);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(expired).toHaveBeenCalledWith('expired');
    expect(await other.authenticateToken(token)).toBeNull();
  });
  // 9 Dec 2026, 00:39: a login expired and stopped 30 chats, and nothing in the
  // logs said a login had been created or had ended.
  it('reports login creation, a once-per-login expiry with what relied on it, and revocation', async () => {
    vi.useFakeTimers();
    const events: Array<Record<string, unknown>> = [];
    const auth = createInteractiveAuth({ ...config, onEvent: (event) => events.push(event) });
    const token = (await auth.login(config.passphrase))!;
    const session = (await auth.authenticateToken(token))!;
    expect(events).toEqual([
      {
        type: 'login_created',
        loginRef: expect.stringMatching(/^[0-9a-f]{12}$/),
        expiresAt: session.expiresAt,
        otherCurrentLogins: 0,
      },
    ]);
    const loginRef = events[0]!.loginRef;
    // Neither the login ID nor the token is ever reported.
    expect(JSON.stringify(events)).not.toContain(session.id);
    expect(JSON.stringify(events)).not.toContain(token);
    await auth.authenticateToken((await auth.login(config.passphrase))!);
    expect(events[1]).toMatchObject({ type: 'login_created', otherCurrentLogins: 1 });
    expect(events[1]!.loginRef).not.toBe(loginRef);

    // Three runtimes or transports rely on the first login when it expires.
    const stopped = [vi.fn(), vi.fn(), vi.fn()];
    for (const listener of stopped) auth.registerAuthSession(session, listener);
    await vi.advanceTimersByTimeAsync(3_600_000);
    for (const listener of stopped) expect(listener).toHaveBeenCalledWith('expired');
    expect(events.filter((event) => event.type === 'login_expired')).toEqual([
      { type: 'login_expired', loginRef, expiresAt: session.expiresAt, bound: 3 },
    ]);

    const third = (await auth.authenticateToken((await auth.login(config.passphrase))!))!;
    auth.registerAuthSession(third, vi.fn());
    auth.revokeAuthSession(third);
    expect(events.at(-1)).toMatchObject({ type: 'login_revoked', bound: 1 });
  });
  it('never lets a failing lifecycle observer change authentication', async () => {
    const auth = createInteractiveAuth({
      ...config,
      onEvent: () => {
        throw Error('observer failed');
      },
    });
    const token = await auth.login(config.passphrase);
    const session = (await auth.authenticateToken(token!))!;
    const notify = vi.fn();
    auth.registerAuthSession(session, notify);
    expect(() => auth.revokeAuthSession(session)).not.toThrow();
    expect(notify).toHaveBeenCalledWith('revoked');
  });
  it('rejects incomplete or normal-cookie recovery realms without creating a factory', () => {
    for (const patch of [
      { realm: { issuer: '', audience: 'x' } },
      { realm: { issuer: 'x', audience: '' } },
      { cookieName: 'cc_auth' },
      { secret: 'short' },
      { maxAgeHours: 0 },
    ]) {
      expect(() => createInteractiveAuth({ ...config, ...patch })).toThrow();
    }
  });
});
