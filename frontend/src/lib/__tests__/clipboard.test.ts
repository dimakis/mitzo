// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { copyToClipboard } from '../clipboard';

const originalExecCommand = document.execCommand;

describe('copyToClipboard', () => {
  beforeEach(() => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn() },
    });
  });
  afterEach(() => {
    document.body.innerHTML = '';
    document.execCommand = originalExecCommand;
    vi.restoreAllMocks();
  });

  it('calls navigator.clipboard.writeText and returns true', async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    const result = await copyToClipboard('hello');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hello');
    expect(result).toBe(true);
  });

  it('returns false when writeText rejects', async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('denied'),
    );
    document.execCommand = vi.fn(() => false);
    const result = await copyToClipboard('hello');
    expect(result).toBe(false);
  });

  it('copies from inside an open modal dialog, focused and fully selected, then restores focus', async () => {
    Object.assign(navigator, { clipboard: undefined });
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

  it('does not report success when the copy source cannot take focus', async () => {
    Object.assign(navigator, { clipboard: undefined });
    // For example an inert page behind a modal dialog.
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(() => {});
    document.execCommand = vi.fn(() => true);
    expect(await copyToClipboard('text')).toBe(false);
    expect(document.execCommand).not.toHaveBeenCalled();
  });
});
