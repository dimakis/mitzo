import { useState } from 'react';
import {
  REACTIONS,
  REACTION_TAGS,
  type MessageReaction,
  type ReactionChange,
  type ReactionTag,
} from '../lib/message-reactions';
import './MessageReactionPicker.css';

export interface MessageReactionProps {
  current?: MessageReaction;
  onReact: (change: ReactionChange) => void;
  failed?: boolean;
}

/** Four levels in the message menu; tags and a why are an optional second step. */
export function MessageReactionPicker({ current, onReact, failed }: MessageReactionProps) {
  const [details, setDetails] = useState(false);
  const [tags, setTags] = useState<ReactionTag[]>(current?.tags ?? []);
  const [why, setWhy] = useState(current?.why ?? '');
  const negative = !!current && current.level < 0;
  return (
    <div className="message-reaction-picker">
      <div className="message-reaction-levels" role="group" aria-label="React to this message">
        {REACTIONS.map((reaction) => {
          const active = current?.level === reaction.level;
          return (
            <button
              key={reaction.level}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              aria-label={reaction.label}
              title={reaction.label}
              className={`message-reaction-level${active ? ' message-reaction-level--active' : ''}`}
              onClick={() => {
                if (active) {
                  setDetails(false);
                  onReact(null);
                  return;
                }
                setTags([]);
                setWhy('');
                setDetails(true);
                onReact({ level: reaction.level });
              }}
            >
              {reaction.emoji}
            </button>
          );
        })}
      </div>
      {failed && (
        <p className="message-reaction-error" role="alert">
          Reaction not saved. Try again.
        </p>
      )}
      {details && current && (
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
            disabled={!tags.length && !why.trim()}
            onClick={() => {
              setDetails(false);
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
