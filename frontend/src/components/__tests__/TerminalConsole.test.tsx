// @vitest-environment jsdom
import { it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { createRef } from 'react';
const mocks = vi.hoisted(() => ({
  dispose: vi.fn(),
  write: vi.fn(),
  reset: vi.fn(),
  wheel: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    element?: HTMLElement;
    buffer = {
      active: { length: 1, getLine: () => ({ translateToString: () => 'selected output' }) },
    };
    open(parent: HTMLElement) {
      this.element = parent;
      parent.addEventListener('wheel', mocks.wheel);
    }
    loadAddon() {}
    dispose = mocks.dispose;
    write = mocks.write;
    reset = mocks.reset;
    onData = mocks.onData;
    getSelection() {
      return '';
    }
    focus() {}
    modes = { applicationCursorKeysMode: true };
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('../../lib/api-fetch', () => ({ apiFetch: vi.fn(), AUTH_LOST_EVENT: 'test-auth-lost' }));
import { apiFetch } from '../../lib/api-fetch';
import { TerminalConsole, type TerminalConsoleHandle } from '../TerminalConsole';
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('reattaches output, keeps writes deliberate and detaches without ending the shell', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/events')
      ? new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"type":"snapshot","data":"prompt","seq":1}\n\n'),
              );
            },
          }),
        )
      : new Response('{}'),
  );
  const ref = createRef<TerminalConsoleHandle>(),
    onStatus = vi.fn();
  const view = render(
    <TerminalConsole ref={ref} terminalId="owned" onStatus={onStatus} onError={vi.fn()} />,
  );
  await waitFor(() => expect(mocks.write).toHaveBeenCalledWith('prompt', expect.any(Function)));
  expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/input'), expect.anything());
  await ref.current!.send('pwd\r');
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/terminals/owned/input',
    expect.objectContaining({ body: JSON.stringify({ data: 'pwd\r' }) }),
  );
  expect(ref.current!.reviewOutput()).toBe('selected output');
  view.unmount();
  expect(mocks.dispose).toHaveBeenCalled();
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).endsWith('/end'))).toBe(
    false,
  );
});

it('applies a latched Ctrl to typed input, reports unsent input and opens output on a long press', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  let connected = true;
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/events')
      ? new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  connected
                    ? 'data: {"type":"snapshot","data":"prompt","seq":1}\n\n'
                    : 'data: {"type":"exit","seq":2}\n\n',
                ),
              );
            },
          }),
        )
      : new Response('{}'),
  );
  const ref = createRef<TerminalConsoleHandle>();
  const onCtrlConsumed = vi.fn(),
    onLongPress = vi.fn(),
    onError = vi.fn();
  const props = { terminalId: 'owned', onStatus: vi.fn(), onError, onCtrlConsumed, onLongPress };
  const view = render(<TerminalConsole ref={ref} {...props} ctrlLatched />);
  await waitFor(() => expect(mocks.write).toHaveBeenCalledWith('prompt', expect.any(Function)));
  expect(ref.current!.applicationCursor()).toBe(true);
  const typed = (mocks.onData.mock.calls.at(-1) as unknown as [(data: string) => void])[0];
  typed('c');
  expect(onCtrlConsumed).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/terminals/owned/input',
      expect.objectContaining({ body: JSON.stringify({ data: '\x03' }) }),
    ),
  );
  view.rerender(<TerminalConsole ref={ref} {...props} ctrlLatched={false} />);
  typed('c');
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/terminals/owned/input',
      expect.objectContaining({ body: JSON.stringify({ data: 'c' }) }),
    ),
  );
  const target = view.getByLabelText('Interactive terminal');
  fireEvent.touchStart(target, { touches: [{ identifier: 1, clientX: 20, clientY: 100 }] });
  fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: 20, clientY: 160 }] });
  vi.advanceTimersByTime(800);
  expect(onLongPress).not.toHaveBeenCalled();
  fireEvent.touchEnd(target, { touches: [] });
  fireEvent.touchStart(target, { touches: [{ identifier: 2, clientX: 20, clientY: 100 }] });
  vi.advanceTimersByTime(800);
  expect(onLongPress).toHaveBeenCalledTimes(1);
  fireEvent.touchEnd(target, { touches: [] });
  view.unmount();
  connected = false;
  const ended = render(<TerminalConsole ref={ref} {...props} />);
  await waitFor(() => expect(props.onStatus).toHaveBeenLastCalledWith('ended'));
  const lateTyped = (mocks.onData.mock.calls.at(-1) as unknown as [(data: string) => void])[0];
  lateTyped('x');
  await waitFor(() =>
    expect(onError).toHaveBeenCalledWith('Terminal is not connected. That input was not sent.'),
  );
  ended.unmount();
  vi.useRealTimers();
});

it('scrolls terminal history on a swipe without writing shell input', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    String(path).endsWith('/events')
      ? new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"type":"snapshot","data":"prompt","seq":1}\n\n'),
              );
            },
          }),
        )
      : new Response('{}'),
  );
  const ref = createRef<TerminalConsoleHandle>();
  const view = render(
    <TerminalConsole ref={ref} terminalId="owned" onStatus={vi.fn()} onError={vi.fn()} />,
  );
  await waitFor(() => expect(mocks.write).toHaveBeenCalled());
  const target = view.getByLabelText('Interactive terminal');
  expect(fireEvent.wheel(target, { ctrlKey: true, deltaY: 100, cancelable: true })).toBe(true);
  expect(mocks.wheel).not.toHaveBeenCalled();
  fireEvent.touchStart(target, { touches: [{ identifier: 1, clientY: 100 }] });
  fireEvent.touchMove(target, { touches: [{ identifier: 1, clientY: 180 }] });
  fireEvent.touchEnd(target, { touches: [] });
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/terminals/owned/scroll',
      expect.objectContaining({ body: JSON.stringify({ lines: -5 }) }),
    ),
  );
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => String(path).endsWith('/input'))).toBe(
    false,
  );
  await ref.current!.scroll(null);
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/terminals/owned/scroll',
    expect.objectContaining({ body: JSON.stringify({ lines: null }) }),
  );
});
