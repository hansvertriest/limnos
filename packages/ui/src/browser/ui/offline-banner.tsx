/** The banner of the offline state, with Retry. */
export function OfflineBanner({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <div class="ban">
      <i class="g F" />
      <span>Can't reach the Limnos server at <code>{location.host}</code>. Is <code>limnos ui</code> still running? Runs keep going without it; they are written to <code>runs/</code>.</span>
      <span class="sp" />
      <button class="sec" onClick={onRetry}>Retry</button>
    </div>
  );
}
