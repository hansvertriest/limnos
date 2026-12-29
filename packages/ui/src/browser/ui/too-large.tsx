import type { RawFile, TooLarge } from '../../contract/ui-api-contract';
import { tooLargeText } from '../presentation/output-presentation';
import { api } from '../services';

/**
 * A file over the shown limit, in place of its text: its size and the limit, and Open raw, which
 * streams the whole file as plain text in a new tab.
 */
export function TooLargeNote({ tooLarge, text, runId, path, file }: { readonly tooLarge?: TooLarge; readonly text?: string; readonly runId: string; readonly path: string; readonly file: RawFile }) {
  return (
    <div class="tlg" data-too-large>
      <span>{text ?? (tooLarge === undefined ? 'Too large to show' : tooLargeText(tooLarge))}</span>
      <a class="tlgr" href={api.rawUrl(runId, path, file)} target="_blank" rel="noopener noreferrer">Open raw ↗</a>
    </div>
  );
}
