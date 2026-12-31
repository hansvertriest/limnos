/**
 * Copies text, also over plain http on the LAN, where a phone opens Limnos and the browser has no
 * `navigator.clipboard`: then through a selected field and the old copy command. The field goes into
 * the open dialog, if any, since everything outside a modal one is inert.
 */
export async function copyText(text: string): Promise<boolean> {
  // Undefined outside a secure context, whatever its type says.
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (clipboard !== undefined) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Refused: the old way may still work.
    }
  }
  return copySelected(text);
}

function copySelected(text: string): boolean {
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  // Off the screen, and 16 px so iOS doesn't zoom in on it.
  field.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
  (document.querySelector('dialog[open]') ?? document.body).append(field);
  field.select();
  field.setSelectionRange(0, text.length);
  try {

    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) {
      focused.focus({ preventScroll: true });
    }
  }
}
