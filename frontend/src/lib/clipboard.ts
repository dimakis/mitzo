/**
 * Copies text from a user gesture. The async Clipboard API is preferred; the
 * selection-based fallback covers web views without it (for example a plain
 * http origin), and must run synchronously inside the same gesture.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return copyWithSelection(text);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyWithSelection(text);
  }
}

function copyWithSelection(text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  const previous = document.activeElement;
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  // A modal dialog makes everything outside it inert, so copy from inside it.
  const host =
    (previous instanceof Element && previous.closest('dialog[open]')) ||
    document.querySelector('dialog[open]') ||
    document.body;
  host.append(area);
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    // execCommand can report success while copying some other selection; only
    // trust it when this exact text is the focused, fully selected content.
    if (
      document.activeElement !== area ||
      area.selectionStart !== 0 ||
      area.selectionEnd !== text.length
    )
      return false;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}
