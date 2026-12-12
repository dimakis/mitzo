import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { apiFetch, AUTH_LOST_EVENT } from '../lib/api-fetch';
import { UiIcon } from './UiIcon';
import { readTerminalStream } from '../lib/terminal-stream';
import { isTerminalReport } from '../lib/terminal-reports';
import { ctrlSequence } from '@mitzo/protocol';
import {
  TERMINAL_INPUT_BACKLOGGED,
  TERMINAL_INPUT_NOT_CONNECTED,
  TerminalInputRejected,
  terminalInputFailureMessage,
} from '../lib/terminal-input-errors';
export interface TerminalConsoleHandle {
  send(data: string): Promise<void>;
  scroll(lines: number | null): Promise<void>;
  reviewOutput(): string;
  focus(): void;
  /** Whether the program requested application cursor keys (DECCKM). */
  applicationCursor(): boolean;
}
export type TerminalStatus = 'connecting' | 'connected' | 'reconnecting' | 'ended' | 'unavailable';
/** A press held this long without moving opens the selectable output view. */
const LONG_PRESS_MS = 550;
const LONG_PRESS_SLOP_PX = 10;
export const TerminalConsole = forwardRef<
  TerminalConsoleHandle,
  {
    terminalId: string;
    onStatus: (status: TerminalStatus) => void;
    onError: (error: string) => void;
    /** A one-shot Ctrl from the key bar applies to the next typed character. */
    ctrlLatched?: boolean;
    onCtrlConsumed?: () => void;
    onLongPress?: () => void;
  }
>(function TerminalConsole(
  { terminalId, onStatus, onError, ctrlLatched = false, onCtrlConsumed, onLongPress },
  ref,
) {
  const [browsing, setBrowsing] = useState(false);
  const scroll = useRef<(lines: number | null) => Promise<void>>(async () => {});
  const element = useRef<HTMLDivElement>(null),
    terminal = useRef<Terminal | null>(null),
    send = useRef<(data: string) => Promise<void>>(async () => {
      throw new TerminalInputRejected(TERMINAL_INPUT_NOT_CONNECTED);
    });
  const callbacks = useRef({ onStatus, onError, ctrlLatched, onCtrlConsumed, onLongPress });
  callbacks.current = { onStatus, onError, ctrlLatched, onCtrlConsumed, onLongPress };
  useImperativeHandle(
    ref,
    () => ({
      send: (data) => send.current(data),
      scroll: (lines) => scroll.current(lines),
      focus: () => terminal.current?.focus(),
      applicationCursor: () => !!terminal.current?.modes?.applicationCursorKeysMode,
      reviewOutput: () => {
        const term = terminal.current;
        if (!term) return '';
        const selected = term.getSelection();
        if (selected) return selected.slice(-16384);
        const buffer = term.buffer.active,
          lines = [];
        for (let i = Math.max(0, buffer.length - 100); i < buffer.length; i++)
          lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
        return lines.join('\n').slice(-16384);
      },
    }),
    [],
  );
  useEffect(() => {
    let disposed = false,
      connected = false,
      ended = false,
      queued = 0;
    let queue = Promise.resolve();
    const controller = new AbortController(),
      term = new Terminal({
        fontSize: 13,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono'),
        cursorBlink: true,
        scrollback: 2000,
        allowProposedApi: false,
      });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element.current!);
    const status = (value: TerminalStatus) => {
      connected = value === 'connected';
      if (!disposed) callbacks.current.onStatus(value);
    };
    const error = () => {
      status('unavailable');
      callbacks.current.onError('Input was not acknowledged. Check the terminal before retrying.');
    };
    let pendingScroll = 0,
      flushingScroll = false;
    send.current = (data: string) => {
      pendingScroll = 0;
      if (!connected || disposed)
        return Promise.reject(new TerminalInputRejected(TERMINAL_INPUT_NOT_CONNECTED));
      if (queued + data.length > 65536)
        return Promise.reject(new TerminalInputRejected(TERMINAL_INPUT_BACKLOGGED));
      queued += data.length;
      const operation = queue
        .then(async () => {
          if (!connected || disposed) throw Error('Terminal unavailable');
          const response = await apiFetch(
            `/api/terminals/${encodeURIComponent(terminalId)}/input`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ data }),
              signal: controller.signal,
            },
          );
          if (!response.ok) throw Error('Terminal input unavailable');
          if (!disposed) setBrowsing(false);
        })
        .catch((cause) => {
          if (!disposed) error();
          throw cause;
        })
        .finally(() => {
          queued -= data.length;
        });
      queue = operation.catch(() => {});
      return operation;
    };
    scroll.current = (lines) => {
      if (!connected || disposed) return Promise.reject(Error('Terminal unavailable'));
      if (lines === null) pendingScroll = 0;
      const operation = queue.then(async () => {
        if (!connected || disposed) throw Error('Terminal unavailable');
        const response = await apiFetch(`/api/terminals/${encodeURIComponent(terminalId)}/scroll`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lines }),
          signal: controller.signal,
        });
        if (!response.ok) throw Error('Terminal history unavailable');
        if (!disposed) setBrowsing(lines !== null);
      });
      queue = operation.catch(() => {});
      return operation;
    };
    const flushScroll = async () => {
      if (flushingScroll || !pendingScroll || disposed) return;
      flushingScroll = true;
      const lines = Math.max(-100, Math.min(100, pendingScroll));
      pendingScroll = 0;
      try {
        await scroll.current(lines);
      } catch {
        if (!disposed) callbacks.current.onError('Could not scroll terminal history. Try again.');
      } finally {
        flushingScroll = false;
        if (pendingScroll) void flushScroll();
      }
    };
    let remainder = 0;
    const move = (pixels: number) => {
      const rowHeight = (element.current?.getBoundingClientRect().height ?? 0) / term.rows || 16;
      remainder += pixels / rowHeight;
      const lines = Math.trunc(remainder);
      remainder -= lines;
      if (lines) {
        pendingScroll = Math.max(-100, Math.min(100, pendingScroll + lines));
        void flushScroll();
      }
    };
    let touch: { id: number; y: number; startX: number; startY: number } | undefined;
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    };
    const startTouch = (event: TouchEvent) => {
      cancelPress();
      const point = event.touches.length === 1 ? event.touches[0] : undefined;
      touch = point
        ? { id: point.identifier, y: point.clientY, startX: point.clientX, startY: point.clientY }
        : undefined;
      remainder = 0;
      if (touch && callbacks.current.onLongPress)
        pressTimer = setTimeout(() => {
          pressTimer = undefined;
          touch = undefined;
          if (!disposed) callbacks.current.onLongPress?.();
        }, LONG_PRESS_MS);
    };
    const moveTouch = (event: TouchEvent) => {
      if (!touch || event.touches.length !== 1 || event.touches[0].identifier !== touch.id) {
        cancelPress();
        touch = undefined;
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const { clientX: x, clientY: y } = event.touches[0];
      if (Math.hypot(x - touch.startX, y - touch.startY) > LONG_PRESS_SLOP_PX) cancelPress();
      move(touch.y - y);
      touch.y = y;
    };
    const endTouch = () => {
      cancelPress();
      touch = undefined;
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) {
        // Keep browser pinch/zoom native, but do not let xterm convert it into TTY keys.
        event.stopImmediatePropagation();
        return;
      }
      if (!event.deltaY) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      move(
        event.deltaY *
          (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.current!.clientHeight : 1),
      );
    };
    const surface = element.current!;
    surface.addEventListener('touchstart', startTouch, { capture: true, passive: true });
    surface.addEventListener('touchmove', moveTouch, { capture: true, passive: false });
    surface.addEventListener('touchend', endTouch, true);
    surface.addEventListener('touchcancel', endTouch, true);
    surface.addEventListener('wheel', wheel, { capture: true, passive: false });
    // Snapshots replay retained raw output. Its old Device Attributes and
    // status queries are parsed again; their replies are not user input.
    let replaying = 0;
    const input = term.onData((typed) => {
      if (replaying && isTerminalReport(typed)) return;
      let data = typed;
      if (callbacks.current.ctrlLatched) {
        const control = ctrlSequence(typed);
        if (control !== null) data = control;
        callbacks.current.onCtrlConsumed?.();
      }
      void send.current(data).catch((cause) => {
        // Dispatch failures already report through error(); a rejected send never left the page.
        if (!disposed && cause instanceof TerminalInputRejected)
          callbacks.current.onError(terminalInputFailureMessage(cause));
      });
    });
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const resize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (disposed) return;
        fit.fit();
        if (!connected) return;
        void apiFetch(`/api/terminals/${encodeURIComponent(terminalId)}/resize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cols: Math.max(2, Math.min(500, term.cols)),
            rows: Math.max(2, Math.min(300, term.rows)),
          }),
          signal: controller.signal,
        }).catch(() => {});
      }, 150);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element.current!);
    const theme = () => {
      const style = getComputedStyle(document.documentElement);
      term.options.theme = {
        background: style.getPropertyValue('--color-bg').trim(),
        foreground: style.getPropertyValue('--color-text').trim(),
        cursor: style.getPropertyValue('--color-accent').trim(),
      };
    };
    theme();
    const appearance = new MutationObserver(theme);
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-accent', 'class'],
    });
    const lost = () => {
      controller.abort();
      status('unavailable');
    };
    window.addEventListener(AUTH_LOST_EVENT, lost);
    const delay = (ms: number) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        controller.signal.addEventListener('abort', finish, { once: true });
      });
    async function connect() {
      let attempts = 0;
      while (!disposed && !controller.signal.aborted && !ended) {
        status(attempts ? 'reconnecting' : 'connecting');
        try {
          const response = await apiFetch(
            `/api/terminals/${encodeURIComponent(terminalId)}/events`,
            { signal: controller.signal, headers: { Accept: 'text/event-stream' } },
          );
          if (!response.ok || !response.body) {
            status('unavailable');
            callbacks.current.onError('Terminal unavailable. Check the selected environment.');
            return;
          }
          let seq = -1;
          for await (const event of readTerminalStream(response.body)) {
            if (disposed || controller.signal.aborted) break;
            if (event.type === 'snapshot') {
              term.reset();
              // xterm parses asynchronously; the callback marks the end of
              // this snapshot, so later live output is answered normally.
              replaying++;
              term.write(event.data, () => {
                replaying--;
              });
              seq = event.seq;
              status('connected');
              attempts = 0;
              resize();
            } else if (event.type === 'output' && event.seq > seq) {
              term.write(event.data);
              seq = event.seq;
            } else if (event.type === 'exit') {
              ended = true;
              status('ended');
              break;
            } else if (event.type === 'error') throw Error('Terminal stream unavailable');
          }
        } catch {
          if (controller.signal.aborted || disposed) return;
        }
        if (ended) return;
        status('reconnecting');
        await delay(Math.min(10000, 500 * 2 ** Math.min(attempts++, 5)));
      }
    }
    void connect();
    resize();
    return () => {
      disposed = true;
      connected = false;
      cancelPress();
      controller.abort();
      input.dispose();
      surface.removeEventListener('touchstart', startTouch, true);
      surface.removeEventListener('touchmove', moveTouch, true);
      surface.removeEventListener('touchend', endTouch, true);
      surface.removeEventListener('touchcancel', endTouch, true);
      surface.removeEventListener('wheel', wheel, true);
      observer.disconnect();
      appearance.disconnect();
      clearTimeout(resizeTimer);
      window.removeEventListener(AUTH_LOST_EVENT, lost);
      term.dispose();
      terminal.current = null;
    };
  }, [terminalId]);
  return (
    <div className="terminal-console">
      <div className="terminal-emulator" ref={element} aria-label="Interactive terminal" />
      {browsing && (
        <button
          type="button"
          className="terminal-live"
          onClick={() =>
            void scroll
              .current(null)
              .catch(() => callbacks.current.onError('Could not return to live output. Try again.'))
          }
        >
          <UiIcon name="down" size={16} /> Live output
        </button>
      )}
    </div>
  );
});
