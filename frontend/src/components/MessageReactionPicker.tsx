import { useRef, useState } from 'react';
import {
  REACTIONS,
  REACTION_TAGS,
  type MessageReaction,
  type ReactionChange,
  type ReactionLevel,
  type ReactionTag,
} from '../lib/message-reactions';
import './MessageReactionPicker.css';

export interface MessageReactionProps {
  current?: MessageReaction;
  onReact: (change: ReactionChange) => void;
  /** The last change to this message was refused and reverted. */
  failed?: boolean;
  /** The chat's saved reactions could not be read; levels stay disabled. */
  unavailable?: boolean;
  onRetry?: () => void;
}

/**
 * Four levels above the message menu. Tags and a why are an optional second
 * step for the active level. Not part of role=menu: it holds a text field.
 */
export function MessageReactionPicker({
  current,
  onReact,
  failed,
  unavailable,
  onRetry,
}: MessageReactionProps) {
  // Details belong to one level; a revert or change of level closes them.
  const [detailsFor, setDetailsFor] = useState<ReactionLevel | null>(null);
  const [tags, setTags] = useState<ReactionTag[]>([]);
  const [why, setWhy] = useState('');
  const levelsRef = useRef<HTMLDivElement>(null);
  // Closing the details removes the focused control; focus returns to the level.
  const refocusLevel = () =>
    requestAnimationFrame(() =>
      levelsRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus(),
    );
  const editing = !!current && detailsFor === current.level;
  const negative = !!current && current.level < 0;
  const openDetails = (level: ReactionLevel, from?: MessageReaction) => {
    setTags(from?.tags ?? []);
    setWhy(from?.why ?? '');
    setDetailsFor(level);
  };
  if (unavailable)
    return (
      <div className="message-reaction-picker" role="group" aria-label="Reactions">
        <p className="message-reaction-status" role="alert">
          Reactions unavailable.
        </p>
        {onRetry && (
          <button type="button" className="message-reaction-link" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    );
  return (
    <div className="message-reaction-picker" role="group" aria-label="React to this message">
      <div className="message-reaction-levels" ref={levelsRef}>
        {REACTIONS.map((reaction) => {
          const active = current?.level === reaction.level;
          return (
            <button
              key={reaction.level}
              type="button"
              aria-pressed={active}
              aria-label={reaction.label}
              title={reaction.label}
              className={`message-reaction-level${active ? ' message-reaction-level--active' : ''}`}
              onClick={() => {
                if (active) {
                  setDetailsFor(null);
                  onReact(null);
                  return;
                }
                openDetails(reaction.level);
                onReact({ level: reaction.level });
              }}
            >
              {reaction.emoji}
            </button>
          );
        })}
      </div>
      {failed && (
        <p className="message-reaction-status" role="alert">
          Reaction not saved. Try again.
        </p>
      )}
      {current && !editing && (
        <button
          type="button"
          className="message-reaction-link"
          onClick={() => {
            openDetails(current.level, current);
            // The link is replaced by the details; focus their first tag.
            requestAnimationFrame(() =>
              levelsRef.current?.parentElement
                ?.querySelector<HTMLButtonElement>('.message-reaction-tag')
                ?.focus(),
            );
          }}
        >
          {current.tags.length || current.why ? 'Edit details' : 'Add details'}
        </button>
      )}
      {editing && (
        <div className="message-reaction-details">
          <div className="message-reaction-tags" role="group" aria-label="Optional tags">
            {REACTION_TAGS.map(([tag, label]) => {
              const on = tags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={on}
                  className={`message-reaction-tag${on ? ' message-reaction-tag--on' : ''}`}
                  onClick={() => setTags(on ? tags.filter((t) => t !== tag) : [...tags, tag])}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {negative && (
            <input
              className="message-reaction-why"
              type="text"
              maxLength={280}
              value={why}
              placeholder="Why? (optional)"
              aria-label="Why (optional, one line)"
              onChange={(event) => setWhy(event.target.value.replace(/[\r\n]/g, ' '))}
            />
          )}
          <button
            type="button"
            className="message-reaction-save"
            onClick={() => {
              setDetailsFor(null);
              refocusLevel();
              onReact({
                level: current.level,
                ...(tags.length ? { tags } : {}),
                ...(negative && why.trim() ? { why: why.trim() } : {}),
              });
            }}
          >
            Save details
          </button>
        </div>
      )}
    </div>
  );
}
