import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';

/** A narrow screen, or a phone on its side: low, not wide, and touched. */
export const PHONE_QUERY = '(max-width: 640px), (max-height: 500px) and (max-width: 960px) and (pointer: coarse)';

/**
 * Whether the UI shows as a phone is one signal of the browser app, read by the app shell and the screens and mirrored as one class for the styles: `(max-width: 640px)`, or `(max-height: 500px) and (max-width: 960px) and (pointer: coarse)`. No store, mechanic or stylesheet asks for the phone's width itself; a store that differs on a phone is told by its caller. (r47)
 */
export function phoneSignal(media: Pick<Window, 'matchMedia'>): ReadonlySignal<boolean> {
  const query = media.matchMedia(PHONE_QUERY);
  const current = signal(query.matches);
  query.addEventListener('change', event => {
    current.value = event.matches;
  });
  return current;
}
