import { useEffect, useMemo } from 'preact/hooks';
import { subjectKey } from '../../contract/ui-api-contract';
import type { RerunMode, ReviewFix, RunStatus, SubjectRef } from '../../contract/ui-api-contract';
import { plural } from '../presentation/review-presentation';
import { api, buddy, fixNotes, router, runView } from '../services';
import { FixRerun, MODE_HINTS, defaultPoint, pointChoices } from '../state/fix-rerun';
import { FieldError } from './new-run-screen';
import { DiffBlock } from './diff-block';
import { Hammer, Ticked } from './glyph';
import { PauseAfterField, Preview } from './rerun-screen';

/**
 * Rerun with fixes: after the review, a rerun of the whole run from the earliest step a fix points
 * at, with every started subject's fix list as extra context (a section per step, then per PR). A phone
 * shows the same state in `FixRerunSheet`. It opens
 * from a step's review as from a PR's. Reforge and Patch are an equal choice; nothing
 * previews or launches until one is picked. A fix list with a pipeline change is Reforge only, with the
 * suggested pipeline: its diff is shown, and an error building it blocks launch.
 */
export function FixRerunPanel({ runId, subject, onClose }: {
  readonly runId: string;
  readonly subject: SubjectRef;
  readonly onClose: () => void;
}) {
  // The subject is parsed on every render: follow its key, not the object.
  const panel = useMemo(() => newFixRerun(runId, subject), [runId, subjectKey(subject)]);
  useEffect(() => () => panel.dispose(), [panel]);
  const { choices, status, lists, launch, fullForm, fullFormHref } = useFixRerun(panel, onClose);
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
  const fixes = panel.allFixes;
  const withFixes = lists.filter(r => r.fixes.length > 0);
  const unfinished = panel.unfinished;
  const pipeline = panel.suggestedPipeline;
  const count = load.kind === 'ready' ? plural(fixes.length, 'fix', 'fixes') : 'fixes';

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
          {lists.length > 1 && (
            <div class="strip rvsum" data-fix-repos>
              <span>
                The rerun is of the whole run, so it carries the fixes of every step and PR you reviewed:{' '}
                {withFixes.length === 0 ? 'none yet' : withFixes.map((r, i) => <span key={r.key}>{i > 0 ? ', ' : ''}<b>{r.name}</b> {plural(r.fixes.length, 'fix', 'fixes')}</span>)}.
              </span>
            </div>
          )}
          {unfinished.length > 0 && (
            <div class="strip w" data-unfinished>
              <span>⚠</span>
              <span>Not finished: the review of {unfinished.map((r, i) => <span key={r.key}>{i > 0 ? ', ' : ''}{r.kind === 'step' ? 'step ' : ''}<b>{r.name}</b></span>)}. The fixes so far are in; finish a review to add the rest.</span>
            </div>
          )}
          <div class="fld">
            <div class="l">From<small>the rerun point</small></div>
            <div>
              <select value={point} onChange={e => panel.setPoint((e.target as HTMLSelectElement).value)}>
                {choices.map(choice => <option key={choice.point} value={choice.point}>{choice.label}</option>)}
              </select>
              <div class="fnt" style={{ fontSize: '11.5px', marginTop: '4px' }}>
                {pointHint(panel, status)}
              </div>
              {errors !== undefined && <FieldError errors={errors} field="from" />}
            </div>
          </div>
          <div class="fld">
            <div class="l">Mode<small>pick one</small></div>
            <div>
              <FixModes panel={panel} />
              {errors !== undefined && <FieldError errors={errors} field="mode" />}
            </div>
          </div>
          {pipeline !== undefined && (
            <div class="fld" data-suggested-pipeline>
              <div class="l">Pipeline<small>suggested · {plural(pipeline.fixes, 'pipeline fix', 'pipeline fixes')}</small></div>
              <div>
                {pipeline.error !== undefined
                  ? <div class="strip e" data-pipeline-error><span>✗</span><span>The suggested pipeline couldn't be built, so this rerun can't start: {pipeline.error}. Edit or remove that fix in the review.</span></div>
                  : (
                    <>
                      <div class="fnt" style={{ fontSize: '11.5px', marginBottom: '6px' }}>
                        The run's pipeline with the pipeline fixes applied, in <span class="mono">{pipeline.dir}</span>. The preview and the rerun use it.
                      </div>
                      <DiffBlock diff={pipeline.diff} label="the suggested pipeline" />
                    </>
                  )}
                {errors !== undefined && <FieldError errors={errors} field="pipelineDir" />}
              </div>
            </div>
          )}
          <div class="fld">
            <div class="l">Extra context<small>every reviewed step's and PR's fix list · editable</small></div>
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
                {panel.noteEdited ? 'Edited: the rerun gets this text.' : <>The run's <span class="mono">run-fixes.md</span> (a section per step, then per PR), as the rerun's extra context.</>}
              </div>
              {errors !== undefined && <FieldError errors={errors} field="extraContext" />}
            </div>
          </div>
          {preview === undefined || draft === undefined
            ? <div class="fnt" style={{ fontSize: '12px', padding: '12px 0' }}>Pick Reforge or Patch to see what the rerun reuses, patches and runs again.</div>
            : (
              <>
                {form !== null && <PauseAfterField form={form} draft={draft} />}
                <Preview state={preview} shown={shown} draft={draft} />
              </>
            )}
          <div class="cli"><b>limnos rerun</b> {panel.commandLine}</div>
          {errors?.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
          <p class="fnt" style={{ fontSize: '11.5px', marginTop: '12px' }}>
            Need more (pipeline, inputs, stop after, files)? <a class="lnk" href={fullFormHref} onClick={event => {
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

/** The state of a run's Rerun with fixes, opened from a subject. Who makes it disposes it: the phone keeps it while its sheet is closed. */
export function newFixRerun(runId: string, subject: SubjectRef): FixRerun {
  const run = runView.state.peek();
  const nodes = run?.nodes ?? [];
  const suggest = (fixes: readonly ReviewFix[]): string | undefined => {
    const latest = runView.state.value;
    return defaultPoint(latest?.nodes ?? [], fixes, latest?.run.status, latest?.run.pausedBefore);
  };
  const point = defaultPoint(nodes, buddy.fixes.peek(), run?.run.status, run?.run.pausedBefore) ?? pointChoices(nodes)[0]?.point ?? '';
  return new FixRerun(api, runId, subject, point, undefined, suggest);
}

/**
 * What the desktop's panel and the phone's sheet both show of a Rerun with fixes, its fix lists read as
 * they open: the points to pick from, every reviewed subject's fix list, launching (then `onClose`, and on
 * to the new run) and going on in the full form with what is filled in here.
 */
export function useFixRerun(panel: FixRerun, onClose: () => void) {
  const view = runView.state.value;
  const nodes = view?.nodes ?? [];
  const status = view?.run.status;
  const choices = pointChoices(nodes);
  useEffect(() => void panel.load(), [panel]);
  const load = panel.fixes.value;
  const lists = load.kind === 'ready'
    ? [...load.fixes.steps.map(s => ({ key: s.path, name: s.label, fixes: s.fixes })), ...load.fixes.prs.map(r => ({ key: r.pr, name: r.title, fixes: r.fixes }))]
    : [];
  const launch = async (): Promise<void> => {
    const newRun = await panel.launch();
    if (newRun !== undefined) {
      onClose();
      router.navigate({ screen: 'run', runId: newRun });
    }
  };
  const mode = panel.mode.value;
  const form = { screen: 'rerun', runId: panel.runId, from: panel.point.value, fixes: panel.subjectKey, ...mode !== null ? { mode } : {} } as const;
  const fullForm = (): void => {
    panel.handOff(fixNotes);
    router.navigate(form);
  };
  return { choices, status, lists, launch, fullForm, fullFormHref: router.href(form) };
}

/** Where the point came from: the fixes, or the user. */
export function pointHint(panel: FixRerun, status: RunStatus | undefined): string {
  const suggested = panel.suggested;
  if (suggested === undefined) {
    return panel.fixes.value.kind === 'loading' ? 'Loading the fix lists…' : 'No fix knows the step that made its code: pick the point.';
  }
  if (panel.point.value !== suggested) {
    return `Changed by you. The suggested point is ${suggested}; fixes in steps before the point are not made again.`;
  }
  return status === 'failed' ? 'The earliest of the failed step and the steps the fixes point at, across all steps and PRs.' : 'The earliest step a fix points at, across all steps and PRs.';
}

/** Reforge and Patch, neither chosen to begin with, and why Patch is off when the fixes change the pipeline. */
export function FixModes({ panel }: { readonly panel: FixRerun }) {
  const mode = panel.mode.value;
  const patchBlocked = panel.patchBlocked;
  const modeButton = (value: RerunMode, title: string, blocked?: string) => (
    <button class={`mode${mode === value ? ' on' : ''}`} aria-pressed={mode === value} disabled={blocked !== undefined} title={blocked} onClick={() => panel.chooseMode(value)}>
      <span class="rad" />
      <span><b>{value === 'patch' && <Hammer />}{title}</b><small>{MODE_HINTS[value]}</small></span>
    </button>
  );
  return (
    <>
      <div class="modes">
        {modeButton('reforge', 'Reforge')}
        {modeButton('patch', 'Patch', patchBlocked)}
      </div>
      {patchBlocked !== undefined && <div class="fnt" data-patch-blocked style={{ fontSize: '11.5px', marginTop: '4px' }}>Reforge only: {patchBlocked.charAt(0).toLowerCase()}{patchBlocked.slice(1)}</div>}
    </>
  );
}
