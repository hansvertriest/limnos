import { Fragment } from 'preact';
import { useEffect, useMemo } from 'preact/hooks';
import type { InputSpec, PipelineEntry } from '../../contract/ui-api-contract';
import type { FieldErrors } from '../api/ui-api-client';
import { api, router } from '../services';
import { NewRunForm, baseFieldOf, fieldOf, isRequired } from '../state/new-run-form';
import type { BranchChoices } from '../state/new-run-form';
import { OfflineBanner } from './offline-banner';
import { Empty, Skeleton, Ticked } from './glyph';
import { useResource } from './use-resource';
import type { Resource } from './use-resource';

/** New run: pick a pipeline, fill its declared inputs, optionally stop after a step, start. */
export function NewRunScreen({ pipeline }: { readonly pipeline?: string | undefined }) {
  const { form, entries, list, start } = useNewRun(pipeline);
  const online = api.online.value;

  const head = <div class="ph"><div class="ttl">New run</div><span class="sp" /></div>;
  if (entries.kind === 'loading') {
    return <>{head}{online ? <div style={{ padding: '0 22px' }}><Skeleton lines={6} /></div> : <OfflineBanner onRetry={() => location.reload()} />}</>;
  }
  if (entries.kind === 'error') {
    return <>{head}<div class="ban"><i class="g F" /><span>Couldn't list the pipelines: {entries.message}</span></div></>;
  }
  if (list.length === 0) {
    return <>{head}<Empty title="No pipelines">There are no <code>pipelines/*.yaml</code> files in this project yet.</Empty></>;
  }
  const entry = form.entry.value;
  const values = form.values.value;
  const bases = form.bases.value;
  const errors = form.errors.value;
  const missing = new Set(form.missing().map(input => input.name));
  return (
    <>
      {head}
      {!online && <OfflineBanner onRetry={() => location.reload()} />}
      <div class="form">
        <div class="fsec" style={{ marginTop: 0 }}>Pipeline</div>
        <div class="pl">
          {list.map(e => e.valid
            ? (
              <button key={e.path} class={`pc${entry?.path === e.path ? ' on' : ''}`} onClick={() => form.select(e)}>
                <div class="n">{e.name}</div>
                {e.description !== undefined && <small>{e.description}</small>}
                <div style={{ marginTop: '6px' }}><span class="fok" style={{ fontSize: '11px' }}>✓ valid</span> <span class="fnt" style={{ fontSize: '11px' }}>· {e.steps.length} steps · {e.path}</span></div>
              </button>
            )
            : (
              <a key={e.path} class="pc" style={{ borderStyle: 'dashed', textDecoration: 'none' }} href={router.href({ screen: 'validate', path: e.path })}>
                <div class="n">{e.path}</div>
                <small>{e.errors.length} validation {e.errors.length === 1 ? 'error' : 'errors'}</small>
                <div style={{ marginTop: '6px', color: 'var(--fl)', fontSize: '11px' }}>✗ fix before running → Validate</div>
              </a>
            ))}
        </div>
        {entry !== undefined && (
          <>
            <NewRunFields form={form} entry={entry} />
            <div class="cli"><b>limnos run</b> {cliLine(entry, values, form.to.value, form.pauseAfter.value, bases)}</div>
            {errors.general.map((message, i) => <div key={i} class="ferr"><Ticked text={message} /></div>)}
            <div class="act">
              <button class="pri" disabled={missing.size > 0 || form.starting.value || !online} onClick={() => void start()}>{form.starting.value ? 'Starting…' : 'Start run'}</button>
              <span class="fnt" style={{ fontSize: '12px' }}>The server calls <code>startRun</code>; problems come back as validation errors on these fields.</span>
            </div>
          </>
        )}
      </div>
    </>
  );
}

/** The New run form's state: the project's pipelines, the form on the wanted one (else the first valid one), and starting it. */
export function useNewRun(pipeline: string | undefined): {
  readonly form: NewRunForm;
  readonly entries: Resource<PipelineEntry[]>;
  readonly list: readonly PipelineEntry[];
  readonly start: () => Promise<void>;
} {
  const form = useMemo(() => new NewRunForm(api), []);
  const entries = useResource<PipelineEntry[]>('pipelines', () => api.listPipelines());
  const list = entries.kind === 'ready' ? entries.value : [];
  useEffect(() => {
    const wanted = list.find(e => e.path === pipeline && e.valid) ?? list.find(e => e.valid);
    if (wanted !== undefined && form.entry.value === undefined) {
      form.select(wanted);
    }
  }, [entries.kind, pipeline]);
  const start = async (): Promise<void> => {
    const runId = await form.start();
    if (runId !== undefined) {
      router.navigate({ screen: 'run', runId });
    }
  };
  return { form, entries, list, start };
}

/** The fields of the picked pipeline: its inputs, a base per repo, where to stop and where to pause. */
export function NewRunFields({ form, entry }: { readonly form: NewRunForm; readonly entry: PipelineEntry }) {
  const values = form.values.value;
  const bases = form.bases.value;
  const errors = form.errors.value;
  const missing = new Set(form.missing().map(input => input.name));
  return (
    <>
      <div class="fsec">Inputs</div>
      {entry.inputs.length === 0 && <div class="fnt" style={{ padding: '12px 0' }}>This pipeline declares no inputs.</div>}
      {entry.inputs.map(input => (
        <Fragment key={input.name}>
          <InputField input={input} value={values[input.name] ?? ''} base={bases[input.name] ?? ''} missing={missing.has(input.name)} errors={errors} onInput={v => form.setValue(input.name, v)} />
          {input.type === 'git' && (
            <BaseField name={input.name} fallback={input.base} value={bases[input.name] ?? ''} choices={form.branchChoices(input.name)} errors={errors} onInput={v => form.setBase(input.name, v)} />
          )}
        </Fragment>
      ))}
      <div class="fld">
        <div class="l">Stop after <small><code>to</code> · optional</small></div>
        <div>
          <select value={form.to.value} onChange={e => form.setTo((e.target as HTMLSelectElement).value)}>
            <option value="">— run every step</option>
            {entry.steps.map(step => <option key={step.id} value={step.id}>{step.id}</option>)}
          </select>
          <FieldError errors={errors} field="to" />
        </div>
      </div>
      <div class="fld">
        <div class="l">Pause after <small><code>pauseAfter</code> · optional</small></div>
        <div>
          <select value={form.pauseAfter.value} onChange={e => form.setPauseAfter((e.target as HTMLSelectElement).value)}>
            <option value="">— don't pause</option>
            {form.pauseChoices().map(step => <option key={step.id} value={step.id}>{step.kind === 'stack' ? `${step.id} (every slice)` : step.id}</option>)}
          </select>
          {form.pauseHint.value !== undefined && <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>{form.pauseHint.value}</div>}
          {form.pauseAfter.value !== '' && <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>The run pauses once <code>{form.pauseAfter.value}</code> has finished; Resume continues it.</div>}
          <FieldError errors={errors} field="pauseAfter" />
        </div>
      </div>
    </>
  );
}

function InputField({ input, value, base, missing, errors, onInput }: {
  readonly input: InputSpec;
  readonly value: string;
  readonly base: string;
  readonly missing: boolean;
  readonly errors: FieldErrors;
  readonly onInput: (value: string) => void;
}) {
  const kind = input.type === 'git'
    ? <>git repo · local clone</>
    : <>{input.type}{isRequired(input) ? ' · required' : ''}</>;
  const placeholder = input.default !== undefined
    ? `default: ${input.default}`
    : input.type === 'git' ? 'path to a local clone' : input.type === 'file' ? 'path to a file, relative to the project root' : '';
  const field = fieldOf(input);
  return (
    <div class="fld">
      <div class="l"><span class="mono">{input.name}</span><small>{kind}</small></div>
      <div>
        <input type="text" value={value} placeholder={placeholder} onInput={e => onInput((e.target as HTMLInputElement).value)} />
        {input.description !== undefined && <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>{input.description}</div>}
        {errors.byField.has(field)
          ? <FieldError errors={errors} field={field} />
          : missing
            ? <div class="ferr">input <code>{input.name}</code> is required</div>
            : input.type === 'git' && value !== '' && (
              <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>worktree at runs/&lt;id&gt;/workspace/{input.name} · branch limnos/&lt;id&gt;/run from {base.trim() === '' ? input.base : base.trim()}</div>
            )}
      </div>
    </div>
  );
}

/**
 * A git input's base: any ref git resolves, typed or picked from the repo's branches (local ones
 * first, then remote-tracking ones). Empty means the pipeline's base.
 */
function BaseField({ name, fallback, value, choices, errors, onInput }: {
  readonly name: string;
  readonly fallback: string;
  readonly value: string;
  readonly choices: BranchChoices | undefined;
  readonly errors: FieldErrors;
  readonly onInput: (value: string) => void;
}) {
  const field = baseFieldOf(name);
  const list = `base-${name}`;
  const count = choices === undefined ? 0 : choices.local.length + choices.remote.length;
  return (
    <div class="fld">
      <div class="l"><span class="mono">{name}</span><small>base · branch or ref</small></div>
      <div>
        <input type="text" list={list} value={value} placeholder={`default: ${fallback}`} autocomplete="off" spellcheck={false} onInput={e => onInput((e.target as HTMLInputElement).value)} />
        <datalist id={list}>
          {choices?.local.map(branch => <option key={`l:${branch}`} value={branch}>local</option>)}
          {choices?.remote.map(branch => <option key={`r:${branch}`} value={branch}>remote</option>)}
        </datalist>
        {errors.byField.has(field)
          ? <FieldError errors={errors} field={field} />
          : (
            <div class="fnt" style={{ fontSize: '11px', marginTop: '5px' }}>
              {value.trim() !== '' && value.trim() !== fallback ? <>overrides the pipeline's <code>{fallback}</code> · </> : <>the pipeline's base · </>}
              {count > 0 ? <>pick from <span class="mono">{suggested(choices)}</span></> : 'any ref git resolves'}
            </div>
          )}
      </div>
    </div>
  );
}

/** The first few branch choices, local ones first, for the base field's hint. */
function suggested(choices: BranchChoices | undefined): string {
  const all = [...choices?.local ?? [], ...choices?.remote ?? []];
  const shown = all.slice(0, 3);
  return all.length > shown.length ? `${shown.join(', ')} +${all.length - shown.length} more` : shown.join(', ');
}

/** The server's validation errors for one field. */
export function FieldError({ errors, field }: { readonly errors: FieldErrors; readonly field: string }) {
  return <>{(errors.byField.get(field) ?? []).map((error, i) => <div key={i} class="ferr"><Ticked text={error.message} /></div>)}</>;
}

function cliLine(entry: PipelineEntry, values: Readonly<Record<string, string>>, to: string, pauseAfter: string, bases: Readonly<Record<string, string>>): string {
  const parts = [entry.path];
  for (const input of entry.inputs) {
    const value = (values[input.name] ?? '').trim();
    if (value !== '') {
      parts.push(input.type === 'git' ? `--repo ${input.name}=${value}` : `--input ${input.name}=${value}`);
    }
    const base = (bases[input.name] ?? '').trim();
    if (input.type === 'git' && base !== '' && base !== input.base) {
      parts.push(`--base ${input.name}=${base}`);
    }
  }
  if (to !== '') {
    parts.push(`--to ${to}`);
  }
  if (pauseAfter !== '') {
    parts.push(`--pause-after ${pauseAfter}`);
  }
  return parts.join(' ');
}
