// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../clipboard';

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

it('copies from inside an open modal dialog, focused and fully selected, then restores focus', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  const button = document.createElement('button');
  dialog.append(button);
  document.body.append(dialog);
  button.focus();
  let observed: { inDialog: boolean; focused: boolean; selected: string } | undefined;
  document.execCommand = vi.fn(() => {
    const area = document.activeElement as HTMLTextAreaElement;
    observed = {
      inDialog: dialog.contains(area),
      focused: area?.tagName === 'TEXTAREA',
      selected: area.value.slice(area.selectionStart, area.selectionEnd),
    };
    return true;
  });
  expect(await copyToClipboard('line one\nline two')).toBe(true);
  expect(observed).toEqual({ inDialog: true, focused: true, selected: 'line one\nline two' });
  expect(dialog.querySelector('textarea')).toBeNull();
  expect(document.activeElement).toBe(button);
});

it('reports failure instead of success when the fallback cannot copy', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => Promise.reject(Error('denied'))) },
    configurable: true,
  });
  document.execCommand = vi.fn(() => false);
  expect(await copyToClipboard('text')).toBe(false);
  // Focus that cannot move to the copy source (for example an inert page) is not success.
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {});
  document.execCommand = vi.fn(() => true);
  expect(await copyToClipboard('text')).toBe(false);
  expect(document.execCommand).not.toHaveBeenCalled();
});
