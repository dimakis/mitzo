import { Link, useInRouterContext } from 'react-router-dom';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { UiIcon } from './UiIcon';
import { useMotionPresence } from '../hooks/useMotionPresence';
import { MotionPresence } from './MotionPresence';

interface Props {
  terminalHref?: string;
  onCommands: () => void;
  commandsExpanded: boolean;
  commandsDisabled?: boolean;
  onAttach: () => void;
  attachmentDisabled: boolean;
  /** Why attachment is unavailable, when the disabled state needs an explanation. */
  attachmentDisabledReason?: string;
  expanded?: boolean;
  onExpand?: () => void;
  onDismiss: () => void;
  onSchedule?: () => void;
  isolation?: boolean;
  onIsolationChange?: (enabled: boolean) => void;
  branch?: string;
  isWorktree?: boolean;
  wtId?: string;
}

export function ComposerTools({
  onCommands,
  commandsExpanded,
  commandsDisabled,
  onAttach,
  attachmentDisabled,
  attachmentDisabledReason,
  expanded,
  onExpand,
  onDismiss,
  onSchedule,
  isolation,
  onIsolationChange,
  branch,
  isWorktree,
  wtId,
  terminalHref,
}: Props) {
  const inRouter = useInRouterContext();
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);
  const [inline, setInline] = useState(true);
  const open = inline || toolsExpanded;
  const { ref: motionRef, present } = useMotionPresence(toolsExpanded, 'popover', false, !inline);
  const visible = inline || present;
  const toolsId = useId();
  const toolsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const anchor = toolsRef.current;
    if (!anchor) return;
    // The container query owns the breakpoint; CSS also reports its layout mode.
    const update = () => {
      setInline(
        getComputedStyle(anchor).getPropertyValue('--composer-tools-layout').trim() !== 'popover',
      );
    };
    update();
    const container = anchor.closest('.chat-input--compact') ?? anchor;
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(container);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);
  useEffect(() => {
    if (!toolsExpanded && !workspaceExpanded) return;
    const close = () => {
      setToolsExpanded(false);
      setWorkspaceExpanded(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!toolsRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        onDismiss();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [toolsExpanded, workspaceExpanded, onDismiss]);
  return (
    <div className="composer-tools-anchor" ref={toolsRef}>
      <button
        type="button"
        className="chat-input-btn composer-tools-toggle"
        aria-label="More composer actions"
        aria-expanded={toolsExpanded}
        aria-controls={toolsId}
        onClick={() => setToolsExpanded((value) => !value)}
      >
        <UiIcon name="more" />
      </button>
      <div
        id={toolsId}
        ref={motionRef}
        className="composer-tools"
        data-expanded={!inline && present}
        hidden={!visible}
        inert={!open}
        aria-hidden={!open || undefined}
      >
        <button
          className="chat-input-btn chat-input-btn--skills"
          onClick={() => {
            setToolsExpanded(false);
            onCommands();
          }}
          title="Commands"
          aria-label="Commands"
          aria-expanded={commandsExpanded}
          disabled={commandsDisabled}
        >
          <UiIcon name="command" size={16} />
          <span className="chat-input-command-label">Commands</span>
        </button>
        <button
          className="chat-input-btn chat-input-btn--attach"
          onClick={() => {
            setToolsExpanded(false);
            onAttach();
          }}
          disabled={attachmentDisabled}
          title={attachmentDisabledReason ?? 'Attach images or PDF'}
          aria-label={
            attachmentDisabledReason
              ? // The visible label stays first in the accessible name
                // (WCAG 2.5.3 label-in-name), and the disabled reason rides
                // along so screen-reader users hear why it is unavailable.
                `Attach images or PDF. ${attachmentDisabledReason}`
              : 'Attach images or PDF'
          }
        >
          <UiIcon name="plus" size={16} />
          <span className="composer-tools-label">Attach images or PDF</span>
        </button>
        {onSchedule && (
          <button
            type="button"
            className="chat-input-btn"
            aria-label="Schedule prompt"
            title="Schedule prompt"
            onClick={() => {
              setToolsExpanded(false);
              onSchedule();
            }}
          >
            <UiIcon name="clock" />
            <span className="composer-tools-label">Schedule prompt</span>
          </button>
        )}
        {terminalHref &&
          (inRouter ? (
            <Link
              className="chat-input-btn"
              aria-label="Terminal"
              to={terminalHref}
              onClick={() => setToolsExpanded(false)}
            >
              <UiIcon name="terminal" />
              <span className="composer-tools-label">Terminal</span>
            </Link>
          ) : (
            <a
              className="chat-input-btn"
              aria-label="Terminal"
              href={terminalHref}
              onClick={() => setToolsExpanded(false)}
            >
              <UiIcon name="terminal" />
              <span className="composer-tools-label">Terminal</span>
            </a>
          ))}
        {!terminalHref && (
          <button
            type="button"
            className="chat-input-btn"
            disabled
            aria-label="Terminal"
            title="Terminal is unavailable before a supported session or for this runtime"
          >
            <UiIcon name="terminal" />
            <span className="composer-tools-label">Terminal · unavailable for this route</span>
          </button>
        )}
        {onExpand && (
          <button
            type="button"
            className="chat-input-btn"
            aria-label={expanded ? 'Shrink input' : 'Expand input'}
            aria-pressed={expanded}
            onClick={() => {
              setToolsExpanded(false);
              onExpand();
              onDismiss();
            }}
          >
            <UiIcon name={expanded ? 'fullscreenExit' : 'fullscreen'} />
            <span className="composer-tools-label">
              {expanded ? 'Shrink input' : 'Expand input'}
            </span>
          </button>
        )}
        {onIsolationChange && (
          <button
            type="button"
            className="chat-input-btn chat-input-btn--worktree"
            aria-label="Worktree isolation"
            aria-pressed={!!isolation}
            title={isolation ? 'Worktree isolation: ON' : 'Worktree isolation: OFF'}
            onClick={() => onIsolationChange(!isolation)}
          >
            <UiIcon name="worktree" />
            <span className="composer-tools-label">Isolation {isolation ? 'on' : 'off'}</span>
          </button>
        )}
        {(branch || isWorktree || wtId) && (
          <button
            type="button"
            className="chat-input-btn chat-input-btn--worktree"
            aria-label="Workspace details"
            aria-expanded={workspaceExpanded}
            title={isWorktree ? 'Isolated workspace' : 'Workspace details'}
            onClick={() => setWorkspaceExpanded((value) => !value)}
          >
            <UiIcon name="worktree" />
            <span className="composer-tools-label">Workspace</span>
          </button>
        )}
        <MotionPresence open={workspaceExpanded} appear={false}>
          <dl className="composer-workspace-details">
            <dt>Workspace</dt>
            <dd>{isWorktree ? 'Isolated worktree' : 'Shared checkout'}</dd>
            {branch && (
              <>
                <dt>Branch</dt>
                <dd>{branch}</dd>
              </>
            )}
            {wtId && (
              <>
                <dt>Worktree ID</dt>
                <dd>{wtId}</dd>
              </>
            )}
          </dl>
        </MotionPresence>
      </div>
    </div>
  );
}
