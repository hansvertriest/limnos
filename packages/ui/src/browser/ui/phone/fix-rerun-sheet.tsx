import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { SubjectRef } from '../../../contract/ui-api-contract';
import { plural } from '../../presentation/review-presentation';
import { api } from '../../services';
import { DiffBlock } from '../diff-block';
import { FixModes, pointHint, useFixRerun } from '../fix-rerun-panel';
import { Ticked } from '../glyph';
import { FieldError } from '../new-run-screen';
import { PauseAfterField, Preview } from '../rerun-screen';
import { Chevron } from './run-card';
import { Sheet } from './sheet';

/** Rerun with fixes on a phone: the desktop panel's state, from what matters most to what is folded, and launch in the bottom bar. */
export function FixRerunSheet({ runId, subject, onClose }: { readonly runId: string; readonly subject: SubjectRef; readonly onClose: () => void }) {
  const { panel, choices, status, lists, launch, fullForm, fullFormHref } = useFixRerun(runId, subject, onClose);
  const load = panel.fixes.value;
  const mode = panel.mode.value;
  const form = panel.form.value;
  const draft = form?.draft.value;
  const preview = form?.preview.value;
  const shown = preview?.kind === 'ready' ? preview.preview : preview?.kind === 'loading' ? preview.last : undefined;
  const errors = form?.errors.value;
  const pipeline = panel.suggestedPipeline;
  const { unfinished } = panel;
  const reviews = lists.filter(list => list.fixes.length > 0);
  const count = plural(panel.allFixes.length, 'fix', 'fixes');
  return (
    <Sheet
      full
      title={load.kind === 'ready' ? `Rerun with ${count}` : 'Rerun with fixes'}
      onClose={onClose}
      actions={<button type="button" class="p-b go grow" disabled={!panel.canLaunch || !api.online.value} onClick={() => void launch()}>{form?.launching.value === true ? 'Starting…' : mode === null ? 'Pick a mode' : `${mode === 'patch' ? 'Patch' : 'Reforge'} from ${panel.point.value}`}</button>}
    >
      <div class="p-form p-rr">
        {load.kind === 'error' && <div class="p-strip e"><div class="p-m">Couldn't load the fix list: {load.message}</div><button type="button" class="p-lnk" onClick={() => void panel.load()}>Retry</button></div>}
        {unfinished.length > 0 && (
          <div class="p-strip w" data-unfinished>
            <div class="p-m">Not finished: the review of {unfinished.map((own, i) => <span key={own.key}>{i > 0 ? ', ' : ''}{own.kind === 'step' ? 'step ' : ''}<b>{own.name}</b></span>)}. The fixes so far go along.</div>
          </div>
        )}
        <div class="fld">
          <label class="l" for="p-fix-from">From</label>
          <div>
            <select id="p-fix-from" value={panel.point.value} onChange={event => panel.setPoint(event.currentTarget.value)}>
              {choices.map(choice => <option key={choice.point} value={choice.point}>{choice.label}</option>)}
            </select>
            <div class="p-note">{pointHint(panel, status)}</div>
            {errors !== undefined && <FieldError errors={errors} field="from" />}
          </div>
        </div>
        <div class="fld">
          <div class="l">Mode</div>
          <div><FixModes panel={panel} />{errors !== undefined && <FieldError errors={errors} field="mode" />}</div>
        </div>
        {pipeline?.error !== undefined && <div class="p-strip e" data-pipeline-error><div class="p-m">The suggested pipeline couldn't be built, so this rerun can't start: {pipeline.error}. Edit or remove that fix in the review.</div></div>}
        {pipeline !== undefined && pipeline.error === undefined && (
          <Fold title="Suggested pipeline" note={`The run's pipeline with ${plural(pipeline.fixes, 'pipeline fix', 'pipeline fixes')}`} attribute="data-suggested-pipeline">
            <div class="p-note">In <span class="mono">{pipeline.dir}</span>. The preview and the rerun use it.</div>
            <DiffBlock diff={pipeline.diff} label="the suggested pipeline" />
          </Fold>
        )}
        {errors !== undefined && <FieldError errors={errors} field="pipelineDir" />}
        <Fold title="What goes along" note={load.kind === 'ready' ? `${count} from ${plural(reviews.length, 'review')}, as extra context${panel.noteEdited ? ', edited' : ''}` : 'Loading the fix lists…'} attribute="data-extra-context">
          <textarea rows={10} class="mono" aria-label="Extra context" value={panel.note.value} disabled={load.kind === 'loading'} onInput={event => panel.setNote(event.currentTarget.value)} />
        </Fold>
        {errors !== undefined && <FieldError errors={errors} field="extraContext" />}
        {form !== null && preview !== undefined && draft !== undefined
          ? <><PauseAfterField form={form} draft={draft} /><Preview state={preview} shown={shown} draft={draft} number={null} /></>
          : <p class="p-note">Pick Reforge or Patch to see what is reused, patched and run again.</p>}
        {errors?.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
        <a
          class="p-lnk"
          href={fullFormHref}
          onClick={event => {
            event.preventDefault();
            fullForm();
          }}
        >
          More options in the full form ›
        </a>
      </div>
    </Sheet>
  );
}

/** A part of the form that starts folded behind a line saying what is in it. */
function Fold({ title, note, attribute, children }: { readonly title: string; readonly note: string; readonly attribute: string; readonly children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <div class="p-fold" {...{ [attribute]: '' }}>
      <button type="button" class="p-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <div class="p-m"><b>{title}</b><div class="p-sub">{note}</div></div><Chevron open={open} />
      </button>
      {open && children}
    </div>
  );
}
