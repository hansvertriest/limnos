import { useEffect, useMemo } from 'preact/hooks';
import type { RerunMode } from '../../contract/ui-api-contract';
import { api, fixNotes, review, router, runView } from '../services';
import { FixRerun, MODE_HINTS, defaultPoint, pointChoices } from '../state/fix-rerun';
import type { ReviewFix } from '../../contract/ui-api-contract';
import { FieldError } from './new-run-screen';
import { Hammer, Ticked } from './glyph';
import { Preview } from './rerun-screen';

/**
 * Rerun with fixes: after the review, a rerun of the whole run from the earliest step a fix points
 * at, with the PR's fix list as extra context. Reforge and Patch are an equal choice; nothing
 * previews or launches until one is picked.
 */
export function FixRerunPanel({ runId, repo, fixes, onClose }: {
  readonly runId: string;
  readonly repo: string;
  readonly fixes: readonly ReviewFix[];
  readonly onClose: () => void;
}) {
  const view = runView.state.value;
  const nodes = view?.nodes ?? [];
  const status = view?.run.status;
  const choices = pointChoices(nodes);
  const panel = useMemo(
    () => new FixRerun(api, runId, repo, defaultPoint(nodes, fixes, status) ?? choices[0]?.point ?? ''),
    [runId, repo],
  );
  useEffect(() => {
    void panel.load();
    return () => panel.dispose();
  }, [panel]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const point = panel.point.value;
  const mode = panel.mode.value;
  const form = panel.form.value;
  const draft = form?.draft.value;
  const preview = form?.preview.value;
  const shown = preview?.kind === 'ready' ? preview.preview : preview?.kind === 'loading' ? preview.last : undefined;
  const errors = form?.errors.value;
  const load = panel.fixes.value;
  const suggested = defaultPoint(nodes, fixes, status);
  const otherRepos = (review.state.value?.list?.prs ?? []).map(pr => pr.repo).filter(name => name !== repo);
  const count = `${fixes.length} ${fixes.length === 1 ? 'fix' : 'fixes'}`;

  const launch = async (): Promise<void> => {
    const newRun = await panel.launch();
    if (newRun !== undefined) {
      onClose();
      router.navigate({ screen: 'run', runId: newRun });
    }
  };
  const fullForm = (): void => {
    panel.handOff(fixNotes);
    router.navigate({ screen: 'rerun', runId, from: point, fixes: repo, ...mode !== null ? { mode } : {} });
  };
  const modeButton = (value: RerunMode, title: string) => (
    <button class={`mode${mode === value ? ' on' : ''}`} aria-pressed={mode === value} onClick={() => panel.chooseMode(value)}>
      <span class="rad" />
      <span><b>{value === 'patch' && <Hammer />}{title}</b><small>{MODE_HINTS[value]}</small></span>
    </button>
  );

  return (
    <div class="frs" onClick={event => event.target === event.currentTarget && onClose()}>
      <div class="frp" role="dialog" aria-label={`Rerun with ${count}`}>
        <div class="frh">
          <b>Rerun with {count}</b>
          <span class="mut">a new run on top of <span class="mono">{runId}</span></span>
          <span class="sp" />
          <button class="sec" onClick={onClose}>✕</button>
        </div>
        <div class="frb">
          {otherRepos.length > 0 && (
            <div class="strip rvsum">
              <span>These are the fixes of <b>{repo}</b>. The rerun is of the whole run, so the steps from the point also run again for {otherRepos.join(', ')}.</span>
            </div>
          )}
          <div class="fld">
            <div class="l">From<small>the rerun point</small></div>
            <div>
              <select value={point} onChange={e => panel.setPoint((e.target as HTMLSelectElement).value)}>
                {choices.map(choice => <option key={choice.point} value={choice.point}>{choice.label}</option>)}
              </select>
              <div class="fnt" style={{ fontSize: '11.5px', marginTop: '4px' }}>
                {suggested === undefined
                  ? 'No fix knows the step that made its code: pick the point.'
                  : point === suggested
                    ? status === 'failed' ? 'The earliest of the failed step and the steps the fixes point at.' : 'The earliest step a fix points at.'
                    : `Changed by you. The suggested point is ${suggested}; fixes in steps before the point are not made again.`}
              </div>
              {errors !== undefined && <FieldError errors={errors} field="from" />}
            </div>
          </div>
          <div class="fld">
            <div class="l">Mode<small>pick one</small></div>
            <div>
              <div class="modes">
                {modeButton('reforge', 'Reforge')}
                {modeButton('patch', 'Patch')}
              </div>
              {errors !== undefined && <FieldError errors={errors} field="mode" />}
            </div>
          </div>
          <div class="fld">
            <div class="l">Extra context<small>the fix list · editable</small></div>
            <div>
              {load.kind === 'error' && <div class="strip e"><span>✗</span><span>Couldn't load the fix list: {load.message}</span><span class="sp" /><button class="sec" onClick={() => void panel.load()}>Retry</button></div>}
              <textarea
                rows={10}
                class="mono"
                value={panel.note.value}
                disabled={load.kind === 'loading'}
                onInput={e => panel.setNote((e.target as HTMLTextAreaElement).value)}
              />
              <div class="fnt" style={{ fontSize: '11px', marginTop: '4px' }}>
                {panel.noteEdited ? 'Edited: the rerun gets this text.' : <>The review's <span class="mono">fixes.md</span>, as the rerun's extra context.</>}
              </div>
              {errors !== undefined && <FieldError errors={errors} field="extraContext" />}
            </div>
          </div>
          {preview === undefined || draft === undefined
            ? <div class="fnt" style={{ fontSize: '12px', padding: '12px 0' }}>Pick Reforge or Patch to see what the rerun reuses, patches and runs again.</div>
            : <Preview state={preview} shown={shown} draft={draft} />}
          <div class="cli"><b>limnos rerun</b> {panel.commandLine}</div>
          {errors?.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
          <p class="fnt" style={{ fontSize: '11.5px', marginTop: '12px' }}>
            Need more (pipeline, inputs, stop after, files)? <a class="lnk" href={router.href({ screen: 'rerun', runId, from: point, fixes: repo, ...mode !== null ? { mode } : {} })} onClick={event => {
              event.preventDefault();
              fullForm();
            }}>Open the full Reforge / Patch form</a>, filled in with this.
          </p>
        </div>
        <div class="act frf">
          <button class="sec" onClick={onClose}>Back to review</button>
          <span class="sp" />
          <button class="pri" disabled={!panel.canLaunch || !api.online.value} onClick={() => void launch()}>
            {form?.launching.value === true ? 'Starting…' : mode === null ? 'Pick a mode' : `${mode === 'patch' ? 'Patch' : 'Reforge'} from ${point}`}
          </button>
        </div>
      </div>
    </div>
  );
}
