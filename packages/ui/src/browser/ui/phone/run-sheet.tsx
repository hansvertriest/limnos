import { useState } from 'preact/hooks';
import type { Run } from '../../../contract/ui-api-contract';
import type { CancelAction } from '../../presentation/node-presentation';
import { copyText } from './copy-text';
import { Chevron } from './run-card';
import { Sheet } from './sheet';

/** What a run offers besides its two main actions: Reforge or patch, its id, and Cancel, which asks first. */
export function RunSheet({ run, cancel, cancelling, rerun, onCancel, onClose }: {
  readonly run: Run;
  readonly cancel: CancelAction;
  /** A cancel was accepted and the step is still stopping: only forcing it is left. */
  readonly cancelling: boolean;
  /** Where the Reforge / Patch form is. */
  readonly rerun: string;
  readonly onCancel: (force: boolean) => void;
  readonly onClose: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  // The run can end while the sheet is open: then there is nothing left to cancel.
  if (asking && cancel.enabled) {
    return <CancelSheet run={run} cancelling={cancelling} onCancel={onCancel} onClose={onClose} />;
  }
  return (
    <Sheet key="menu" title="This run" flush onClose={onClose}>
      <a class="p-row" href={rerun}><span class="p-m">Reforge or patch…</span><Chevron /></a>
      <button type="button" class="p-row" onClick={() => void copyText(run.id).then(setCopied)}>
        <div class="p-m"><div>Copy id</div><div class="p-sub mono">{run.id}</div></div>
        <span role="status" class={copied === false ? 'p-fl' : 'p-ok'}>{copied === null ? '' : copied ? 'Copied' : 'Couldn\'t copy'}</span>
      </button>
      {cancel.shown && (
        <button type="button" class="p-row" disabled={!cancel.enabled} onClick={() => setAsking(true)}>
          <div class="p-m"><div class={cancel.enabled ? 'p-fl' : 'p-ft'}>{cancelling ? 'Force cancel…' : 'Cancel run…'}</div>{cancel.hint !== undefined && <div class="mut">{cancel.hint}</div>}</div>
        </button>
      )}
    </Sheet>
  );
}

function CancelSheet({ run, cancelling, onCancel, onClose }: { readonly run: Run; readonly cancelling: boolean; readonly onCancel: (force: boolean) => void; readonly onClose: () => void }) {
  const [force, setForce] = useState(cancelling);
  const paused = run.status === 'paused';
  const confirm = (): void => {
    onCancel(force && !paused);
    onClose();
  };
  return (
    <Sheet
      key="cancel"
      title={cancelling ? 'Force cancel this run?' : 'Cancel this run?'}
      onClose={onClose}
      actions={(
        <>
          <button type="button" class="p-b grow" onClick={onClose}>{cancelling ? 'Let it stop' : paused ? 'Keep it paused' : 'Keep running'}</button>
          <button type="button" class="p-b grow bad solid" onClick={confirm}>{force && !paused ? 'Force cancel' : 'Cancel run'}</button>
        </>
      )}
    >
      {cancelling
        ? <p>The current step is stopping. Force kills it now: its uncommitted changes may be half-written. Branches and commits made so far stay.</p>
        : <p>{paused ? 'Nothing is running: the' : 'The current step is stopped, the'} run is saved as failed with “the run was cancelled”, and every later step ends as skipped. Branches and commits made so far stay.</p>}
      {!paused && !cancelling && (
        <label class="p-check">
          <input type="checkbox" checked={force} onChange={event => setForce((event.target as HTMLInputElement).checked)} />
          <span><b>Force</b>: kill the current step now instead of letting it stop. Its uncommitted changes may be half-written.</span>
        </label>
      )}
    </Sheet>
  );
}
