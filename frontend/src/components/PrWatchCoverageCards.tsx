import { Link } from 'react-router-dom';
import { formatAge, useNow } from '../lib/pr-watch-presentation';
import { usePrWatchCoverage, type PrWatchCoverageCard } from '../lib/pr-watch-coverage';
import { UiIcon } from './UiIcon';

const OUTCOME: Record<Exclude<PrWatchCoverageCard['state'], 'pending' | 'approved'>, string> = {
  declined: 'Declined. PR Watch does not read this repository.',
  expired: 'Expired without a decision. A new push asks again.',
  failed: 'Could not be applied.',
};

/** PR Watch approval cards: a chat pushed a branch to a repository the
 * read-only GitHub connection omits. One decision per repository; outcomes
 * stay visible so nothing fails silently. */
export function PrWatchCoverageCards({
  sessionId,
  disabled = false,
}: {
  /** Only this chat's cards (Links & access); all chats when absent. */
  sessionId?: string;
  disabled?: boolean;
}) {
  const { cards, error, busy, refusals, decide } = usePrWatchCoverage(sessionId);
  const now = useNow();
  if (!cards.length && !error) return null;
  // Inside a chat's Pull requests section the cards sit under its heading.
  const Title = sessionId ? 'h4' : 'h3';
  return (
    <section
      className={sessionId ? undefined : 'more-group'}
      aria-label="Repositories waiting for Watch approval"
    >
      {!sessionId && <h2>Watch approval</h2>}
      {error && <p role="alert">{error}</p>}
      <div className="access-row-group">
        {cards.map((card) => {
          const pending = card.state === 'pending';
          const headingId = `pr-watch-coverage-${card.id}`;
          return (
            <article key={card.id} className="pr-watch-inline-form" aria-labelledby={headingId}>
              <Title id={headingId}>
                {pending ? `Watch ${card.repository}?` : `${card.repository} is not watched`}
              </Title>
              {pending ? (
                <p>
                  A chat pushed a pull request branch to this repository. Allow PR Watch to read it
                  through the read-only GitHub connection “{card.connectionLabel}”. This adds the
                  repository to that connection; publishing still needs its own approval.
                </p>
              ) : (
                <p>
                  {OUTCOME[card.state as keyof typeof OUTCOME]}{' '}
                  <Link className="workspace-text-link" to="/connections">
                    Add it in Connections <UiIcon name="forward" size={16} />
                  </Link>
                </p>
              )}
              <p className="workspace-muted">
                {sessionId ? 'From this chat' : `From ${card.conversationTitle ?? 'a chat'}`} ·{' '}
                {pending
                  ? `asked ${formatAge(card.requestedAt, now)}`
                  : `${card.state} ${formatAge(card.decidedAt, now)}`}
              </p>
              {refusals[card.id] && <p role="alert">{refusals[card.id]}</p>}
              {pending && (
                <div>
                  <button
                    type="button"
                    className="session-links-new"
                    disabled={disabled || busy === card.id}
                    onClick={() => void decide(card.id, 'approve')}
                  >
                    <UiIcon name="plus" size={16} />
                    Watch repository
                  </button>
                  <button
                    type="button"
                    className="session-links-new"
                    disabled={disabled || busy === card.id}
                    aria-label={`Decline watching ${card.repository}`}
                    onClick={() => void decide(card.id, 'decline')}
                  >
                    Decline
                  </button>
                </div>
              )}
              {!sessionId && (
                <Link
                  className="workspace-text-link"
                  to={`/chat/${encodeURIComponent(card.conversationId)}`}
                >
                  Open chat <UiIcon name="forward" size={16} />
                </Link>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
