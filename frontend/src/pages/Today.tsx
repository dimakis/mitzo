import { UiIcon } from '../components/UiIcon';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSessionList } from '../hooks/useSessionList';
import { useSessionSearch } from '../hooks/useSessionSearch';
import { useHomePreferences } from '../hooks/useHomePreferences';
import { HomePins } from '../components/HomePins';
import { CosSeatsSection } from '../components/CosSeatCard';
import { DailyQuoteLink } from '../components/DailyQuoteLink';
import { recordTitle } from '../lib/record-title';
import '../styles/home.css';
import { formatRelativeTime } from '../lib/formatTime';
import { SessionContextUsage } from '../components/SessionContextUsage';
import { useSessionDisplay } from '../hooks/useSessionDisplay';
import { apiFetch } from '../lib/api-fetch';
import { WorkspacePageHeading } from '../components/WorkspacePageHeading';
import { markBootMilestone } from '../lib/boot-milestones';

const BRIEFING_REFRESH_MS = 60_000;
interface Briefing {
  path: string;
  generatedAt: string;
}

function localDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function Today() {
  const { sessions, loading, error: sessionsError, retry: retrySessions } = useSessionList();
  const search = useSessionSearch();
  const home = useHomePreferences();
  const [now, setNow] = useState(() => new Date());
  const { showContext } = useSessionDisplay();
  const [briefingState, setBriefing] = useState<{ date: string; result: Briefing | null }>(() => ({
    date: localDate(new Date()),
    result: null,
  }));
  const briefingRequest = useRef(0);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  // Usable: the recent chats have rendered (the frame after the list commits).
  useEffect(() => {
    if (loading || sessionsError) return;
    const frame = requestAnimationFrame(() => markBootMilestone('usable'));
    return () => cancelAnimationFrame(frame);
  }, [loading, sessionsError]);
  const today = localDate(now);
  const briefingResult = briefingState.date === today ? briefingState.result : null;
  useEffect(() => {
    let cancelled = false;
    setBriefing({ date: today, result: null });
    const refreshBriefing = () => {
      const request = ++briefingRequest.current;
      apiFetch(`/api/briefings/latest?date=${today}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((result: Briefing | null) => {
          // Only a dated briefing counts; a malformed reply must not print "Invalid Date".
          const valid =
            !!result &&
            typeof result.path === 'string' &&
            Number.isFinite(Date.parse(result.generatedAt));
          if (!cancelled && request === briefingRequest.current)
            setBriefing({ date: today, result: valid ? result : null });
        })
        .catch(() => {
          if (!cancelled && request === briefingRequest.current)
            setBriefing({ date: today, result: null });
        });
    };
    refreshBriefing();
    const timer = window.setInterval(refreshBriefing, BRIEFING_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [today]);
  const recent = [...sessions].sort((a, b) => b.lastModified - a.lastModified).slice(0, 3);
  return (
    <main className="workspace-page today-page">
      <WorkspacePageHeading
        className="today-heading"
        eyebrow={now.toLocaleDateString(undefined, {
          weekday: 'long',
          month: 'long',
          day: 'numeric',
        })}
        title="Today"
        titleAccessory={
          home.preferences?.showDailyQuote === true ? <DailyQuoteLink date={today} /> : undefined
        }
        actions={
          <Link className="home-secondary" to="/chat">
            New session <UiIcon name="plus" size={16} />
          </Link>
        }
      />
      <label className="home-search today-search">
        Search sessions and messages
        <input
          type="search"
          value={search.query}
          onChange={(event) => search.setQuery(event.target.value)}
          placeholder="Find a conversation or something you said…"
        />
      </label>
      {search.active ? (
        <section className="today-section" aria-labelledby="today-search-title">
          <h2 id="today-search-title">Search results</h2>
          {search.searching ? (
            <p role="status">Searching…</p>
          ) : search.error ? (
            <div className="workspace-load-error" role="alert">
              <span>{search.error}</span>
              <button type="button" onClick={search.retry}>
                Try again
              </button>
            </div>
          ) : search.results.length ? (
            search.results.map((result) => (
              <Link
                className="workspace-record home-record"
                key={result.sessionId}
                to={`/chat/${encodeURIComponent(result.sessionId)}`}
              >
                <span>
                  <strong>{recordTitle(result.summary || 'Untitled session')}</strong>
                  <small>{result.snippet}</small>
                </span>
                <span aria-hidden="true">
                  <UiIcon name="forward" size={16} />
                </span>
              </Link>
            ))
          ) : (
            <p className="workspace-muted">No matching sessions or messages.</p>
          )}
        </section>
      ) : (
        // The grid sizes from its own width (a container), not the viewport: side
        // panels can leave a wide window with a narrow page.
        <div className="today-home-grid">
          <div className="today-home-layout">
            <CosSeatsSection sessions={sessions} />
            <div className="today-home-main">
              <HomePins sessions={sessions} />
              <section className="today-section" aria-labelledby="recent-title">
                <div className="workspace-section-heading">
                  <h2 id="recent-title">Recent sessions</h2>
                  <Link to="/sessions">All sessions</Link>
                </div>
                {!loading && sessionsError && (
                  <div className="workspace-load-error" role="alert">
                    <span>{sessionsError}</span>
                    <button type="button" onClick={retrySessions}>
                      Try again
                    </button>
                  </div>
                )}
                {loading ? (
                  <p role="status">Loading recent chats…</p>
                ) : recent.length === 0 ? (
                  !sessionsError && (
                    <p className="workspace-muted">Your conversations will appear here.</p>
                  )
                ) : (
                  recent.map((session) => (
                    <Link
                      className="workspace-record home-record"
                      key={session.id}
                      to={`/chat/${encodeURIComponent(session.id)}`}
                    >
                      <span>
                        <strong>{recordTitle(session.summary || 'Untitled session')}</strong>
                        <small>
                          {session.isActive ? 'Active · ' : ''}
                          {formatRelativeTime(session.lastModified)}
                        </small>
                        {showContext && <SessionContextUsage usage={session.contextUsage} />}
                      </span>
                      <span aria-hidden="true">
                        <UiIcon name="forward" size={16} />
                      </span>
                    </Link>
                  ))
                )}
              </section>
            </div>
            <section className="today-brief home-brief" aria-labelledby="brief-title">
              <p className="workspace-eyebrow">Your saved daily brief</p>
              <h2 id="brief-title">Morning briefing</h2>
              <p>Calendar updates, meeting context and the details worth a closer look.</p>
              <p className="workspace-muted">
                {briefingResult
                  ? `Briefing prepared at ${new Date(briefingResult.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
                  : 'No saved briefing for today yet.'}
              </p>
              <div className="workspace-actions">
                {briefingResult && (
                  <>
                    <Link className="home-secondary" to={`/briefings/${today}`}>
                      Read briefing
                    </Link>
                    <Link className="workspace-text-link" to={`/briefings/${today}?ask=1`}>
                      Ask {home.preferences?.names.briefing || 'Minion'}
                    </Link>
                  </>
                )}
                <Link className="workspace-text-link" to="/calendar">
                  Open calendar
                </Link>
              </div>
            </section>
          </div>
        </div>
      )}
    </main>
  );
}
