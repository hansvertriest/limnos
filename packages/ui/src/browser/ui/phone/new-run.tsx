import type { PipelineEntry } from '../../../contract/ui-api-contract';
import { plural } from '../../presentation/review-presentation';
import { router } from '../../services';
import { Skeleton, Ticked } from '../glyph';
import { NewRunFields, useNewRun } from '../new-run-screen';
import { PhoneScreen } from './phone-screen';

/** New run on a phone: the pipeline as one select with its description, its fields, and Start above the tabs. */
export function PhoneNewRun({ pipeline }: { readonly pipeline?: string | undefined }) {
  const { form, entries, list, start } = useNewRun(pipeline);
  const entry = form.entry.value;
  const valid = list.filter(e => e.valid);
  const broken = list.filter(e => !e.valid);
  const actions = entry === undefined
    ? undefined
    : <button type="button" class="p-b go grow" disabled={form.missing().length > 0 || form.starting.value} onClick={() => void start()}>{form.starting.value ? 'Starting…' : 'Start run'}</button>;
  return (
    <PhoneScreen title="New run" actions={actions} onRetry={() => entries.kind === 'error' && location.reload()}>
      {entries.kind === 'loading' && <Skeleton lines={7} />}
      {entries.kind === 'error' && <div class="p-form"><div class="strip e">Couldn't list the pipelines: {entries.message}</div></div>}
      {entries.kind === 'ready' && list.length === 0 && <div class="p-empty"><b>No pipelines</b><p>There are no <code>pipelines/*.yaml</code> files in this project yet.</p></div>}
      {list.length > 0 && (
        <form class="p-form" onSubmit={event => event.preventDefault()}>
          {valid.length > 0 && (
            <div class="fld">
              <label class="l" for="p-pipeline">Pipeline</label>
              <div>
                <select
                  id="p-pipeline"
                  value={entry?.path ?? ''}
                  onChange={event => {
                    const next = valid.find(e => e.path === (event.target as HTMLSelectElement).value);
                    if (next !== undefined) {
                      form.select(next);
                    }
                  }}
                >
                  {valid.map(e => <option key={e.path} value={e.path}>{e.name}</option>)}
                </select>
                {entry !== undefined && <p class="p-note">{entry.description !== undefined && `${entry.description} `}{plural(entry.steps.length, 'step')}.</p>}
              </div>
            </div>
          )}
          {broken.map(e => <BrokenPipeline key={e.path} entry={e} />)}
          {entry !== undefined && <NewRunFields form={form} entry={entry} />}
          {form.errors.value.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
        </form>
      )}
    </PhoneScreen>
  );
}

/** A pipeline that can't run as it is: its problems are one tap away. */
function BrokenPipeline({ entry }: { readonly entry: PipelineEntry }) {
  return (
    <a class="p-broken" href={router.href({ screen: 'validate', path: entry.path })}>
      <span class="p-m"><span class="mono">{entry.path}</span> has {plural(entry.errors.length, 'problem')}</span>
      <span class="p-chev" aria-hidden="true">›</span>
    </a>
  );
}
