import { phone } from '../services';

/** The banner of the offline state, with Retry. On a phone the shell shows its own strip, for every screen. */
export function OfflineBanner({ onRetry }: { readonly onRetry: () => void }) {
  if (phone.value) {
    return null;
  }
  return (
    <div class="ban">
      <i class="g F" />
      <span>Can't reach the Limnos server at <code>{location.host}</code>. Is <code>limnos ui</code> still running? Runs keep going without it; they are written to <code>runs/</code>.</span>
      <span class="sp" />
      <button class="sec" onClick={onRetry}>Retry</button>
    </div>
  );
}
