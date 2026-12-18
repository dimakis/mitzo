import { StartupScreen } from './StartupScreen';
import { Navigate, useLocation } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AUTH_LOST_EVENT,
  AUTH_RESTORED_EVENT,
  isCrossTabAuthEvent,
  isLogoutPending,
  hasVerifiedCookieAuthentication,
  restoreCookieAuthentication,
} from '../lib/api-fetch';
import { hideSplash } from '../lib/splash';
import { saveTokenToWatch } from '../lib/watch-auth';
import { APP_FOREGROUND_EVENT } from '../lib/app-lifecycle-events';
import { interruptBootMilestones, markBootMilestone, noteBootRoute } from '../lib/boot-milestones';

const AUTH_RECOVERY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const [auth, setAuth] = useState<'loading' | 'ok' | 'denied' | 'unavailable'>(() =>
    hasVerifiedCookieAuthentication() ? 'ok' : 'loading',
  );
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (auth === 'ok') markBootMilestone('auth');
    // A sign-in screen makes the launch wait on the user.
    else if (auth === 'denied') interruptBootMilestones();
  }, [auth]);
  useEffect(() => noteBootRoute(location.pathname), [location.pathname]);
  const automaticRetries = useRef(0);
  const recoveryRequested = useRef(false);
  // Event listeners read the check's live phase, not a render's closed-over
  // state: a foreground or network signal can arrive while a check is still in
  // flight, or after it failed but before its listeners re-register.
  const checkPhase = useRef<'checking' | 'unavailable' | 'settled'>('checking');
  // A recovery signal received during a check that then fails starts one more
  // attempt; otherwise the last automatic retry would swallow it and leave the
  // outage on screen until a manual Retry.
  const recoverAfterCheck = useRef(false);
  const retry = useCallback(() => {
    if (recoveryRequested.current) return;
    recoveryRequested.current = true;
    setAuth('loading');
    setAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
    recoveryRequested.current = false;
    checkPhase.current = 'checking';
    // The rendered auth status/retry UI must remain visible while the network waits.
    void hideSplash();
    let ignoreCheckResult = false;
    const onAuthLost = () => {
      ignoreCheckResult = true;
      checkPhase.current = 'settled';
      recoverAfterCheck.current = false;
      localStorage.removeItem('mitzo_auth_token');
      setAuth('denied');
    };
    const onAuthRestored = (event: Event) => {
      if (!isCrossTabAuthEvent(event)) return;
      ignoreCheckResult = true;
      setAuth('loading');
      setAttempt((value) => value + 1);
    };
    window.addEventListener(AUTH_LOST_EVENT, onAuthLost);
    window.addEventListener(AUTH_RESTORED_EVENT, onAuthRestored);
    if (isLogoutPending()) {
      onAuthLost();
      return () => {
        window.removeEventListener(AUTH_LOST_EVENT, onAuthLost);
        window.removeEventListener(AUTH_RESTORED_EVENT, onAuthRestored);
      };
    }
    restoreCookieAuthentication()
      .then((authenticated) => {
        if (ignoreCheckResult) return;
        checkPhase.current = 'settled';
        recoverAfterCheck.current = false;
        setAuth(authenticated ? 'ok' : 'denied');
        if (authenticated) {
          const token = localStorage.getItem('mitzo_auth_token');
          if (token) saveTokenToWatch(token);
        }
      })
      .catch(() => {
        if (ignoreCheckResult) return;
        checkPhase.current = 'unavailable';
        if (recoverAfterCheck.current) {
          recoverAfterCheck.current = false;
          automaticRetries.current = 0;
          retry();
          return;
        }
        setAuth('unavailable');
      });
    return () => {
      ignoreCheckResult = true;
      window.removeEventListener(AUTH_LOST_EVENT, onAuthLost);
      window.removeEventListener(AUTH_RESTORED_EVENT, onAuthRestored);
    };
  }, [attempt, retry]);
  useEffect(() => {
    if (auth === 'ok') automaticRetries.current = 0;
    if (auth !== 'unavailable') return;
    const delay = AUTH_RECOVERY_DELAYS_MS[automaticRetries.current];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      automaticRetries.current++;
      retry();
    }, delay);
    return () => clearTimeout(timer);
  }, [auth, retry]);
  useEffect(() => {
    const recover = (event: Event) => {
      // The native signal already proves foreground; browser visibility can lag.
      if (event.type !== APP_FOREGROUND_EVENT && document.visibilityState !== 'visible') return;
      if (checkPhase.current === 'checking') {
        // Coalesced: at most one further attempt, and only if this check fails.
        recoverAfterCheck.current = true;
        return;
      }
      if (checkPhase.current !== 'unavailable') return;
      automaticRetries.current = 0;
      retry();
    };
    window.addEventListener(APP_FOREGROUND_EVENT, recover);
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.removeEventListener(APP_FOREGROUND_EVENT, recover);
      window.removeEventListener('online', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [retry]);
  if (auth === 'denied')
    return (
      <Navigate
        to={`/login?returnTo=${encodeURIComponent(location.pathname + location.search + location.hash)}`}
        replace
      />
    );
  return (
    <>
      {auth === 'ok' && children}
      <StartupScreen
        state={auth === 'ok' ? 'ready' : auth}
        onRetry={() => {
          automaticRetries.current = 0;
          retry();
        }}
      />
    </>
  );
}
