import { useState } from 'preact/hooks';
import type { PipelineEntry, ValidationError } from '../../contract/ui-api-contract';
import { ApiFailure } from '../api/ui-api-client';
import { api, router } from '../services';
import { OfflineBanner } from './offline-banner';
import { Empty, Skeleton, Ticked } from './glyph';
import { useResource } from './use-resource';

/** What validating one path gave: the pipeline, or its errors. */
export type Checked =
  | { readonly kind: 'valid'; readonly entry: PipelineEntry }
  | { readonly kind: 'invalid'; readonly errors: readonly ValidationError[] };

/** Validate: the project's pipelines on the left, the chosen one's result on the right. Nothing runs. */
export function ValidateScreen({ path }: { readonly path?: string | undefined }) {
  const [round, setRound] = useState(0);
  const [other, setOther] = useState('');
  const entries = useResource<PipelineEntry[]>(`pipelines:${round}`, () => api.listPipelines());
  const list = entries.kind === 'ready' ? entries.value : [];
  const selected = path ?? list[0]?.path;
  const checked = useResource<Checked>(selected === undefined ? null : `validate:${selected}:${round}`, () => validate(selected ?? ''));
  const online = api.online.value;
  const pick = (target: string): void => router.navigate({ screen: 'validate', path: target }, { replace: true });
  return (
    <>
      <div class="ph">
        <div class="ttl">Validate</div>
        <span class="mut">schema and reference checks, nothing runs</span>
        <span class="sp" />
        <button class="sec" onClick={() => setRound(round + 1)}>Validate again</button>
      </div>
      {!online && <OfflineBanner onRetry={() => setRound(round + 1)} />}
      <div class="val">
        <div class="vl">
          <div class="rlh">pipelines/</div>
          {entries.kind === 'loading' && <Skeleton lines={3} />}
          {list.map(e => (
            <button key={e.path} class={`vli${selected === e.path ? ' on' : ''}`} onClick={() => pick(e.path)}>
              <span>{e.path.replace(/^pipelines\//, '')}</span>
              <span style={{ color: `var(--${e.valid ? 'ok' : 'fl'})` }}>{e.valid ? '✓' : `✗ ${e.errors.length}`}</span>
            </button>
          ))}
          <form class="fnt" style={{ fontSize: '11px', padding: '12px 10px' }} onSubmit={e => {
            e.preventDefault();
            if (other.trim() !== '') {
              pick(other.trim());
            }
          }}>
            Or any path:
            <input type="text" value={other} placeholder="pipelines/other.yaml" style={{ marginTop: '6px' }} onInput={e => setOther((e.target as HTMLInputElement).value)} />
          </form>
        </div>
        <div class="vr">
          {selected === undefined
            ? entries.kind === 'ready' && <Empty title="No pipelines">There are no <code>pipelines/*.yaml</code> files yet. Type a path on the left.</Empty>
            : <Result path={selected} checked={checked} />}
          {selected !== undefined && <div class="cli"><b>limnos validate</b> {selected}</div>}
          <div class="note">Editing the YAML here comes later; open it in your editor and press Validate again.</div>
        </div>
      </div>
    </>
  );
}

/**
 * Whether an error's file is the pipeline being validated. The engine reports absolute paths and the
 * user types one relative to the project root, which the browser doesn't know, so a file counts as
 * the same when it ends with the typed path.
 */
function isSameFile(file: string, path: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const a = norm(file);
  const b = norm(path);
  return a === b || a.endsWith(`/${b}`);
}

export async function validate(path: string): Promise<Checked> {
  try {
    return { kind: 'valid', entry: await api.validate(path) };
  } catch (error) {
    if (error instanceof ApiFailure && error.status === 422) {
      return { kind: 'invalid', errors: error.errors };
    }
    throw error;
  }
}

/** What validating a path gave: its problems, each at its place in the YAML, or the steps and inputs it has. */
export function Result({ path, checked }: { readonly path: string; readonly checked: ReturnType<typeof useResource<Checked>> }) {
  if (checked.kind === 'loading') {
    return <div style={{ paddingTop: '12px' }}><Skeleton lines={6} /></div>;
  }
  if (checked.kind === 'error') {
    return <div class="strip e"><span style={{ color: 'var(--fl)' }}>✗</span><span>Couldn't validate <code>{path}</code>: {checked.message}</span></div>;
  }
  if (checked.value.kind === 'invalid') {
    const { errors } = checked.value;
    return (
      <>
        <div class="strip e">
          <span style={{ color: 'var(--fl)' }}>✗</span>
          <span><b>{errors.length} {errors.length === 1 ? 'problem' : 'problems'}</b> in <code>{path}</code>. Each is at its YAML path, with its line and column where the source is known.</span>
        </div>
        {errors.map((error, i) => (
          <div key={i} class="verr">
            <span style={{ color: 'var(--fl)' }}>{i + 1}</span>
            <div>
              <span class="p">{error.path === '' ? '(document)' : error.path}</span>
              <span class="c">{error.code}</span>
              {' '}
              <span class="fnt mono" style={{ fontSize: '11px' }}>
                {error.file !== undefined && !isSameFile(error.file, path) ? `${error.file} ` : ''}
                {error.line !== undefined ? `line ${error.line}${error.column !== undefined ? `:${error.column}` : ''}` : ''}
              </span>
            </div>
            <div class="m"><Ticked text={error.message} /></div>
          </div>
        ))}
      </>
    );
  }
  const { entry } = checked.value;
  return (
    <>
      <div class="strip w"><span class="fok">✓</span><span><b>{entry.name}</b> is valid: {entry.steps.length} steps, {entry.inputs.length} inputs.</span></div>
      {entry.description !== undefined && <p class="mut" style={{ fontSize: '12px' }}>{entry.description}</p>}
      <div class="fsec">Steps</div>
      <div class="kv">{entry.steps.map(step => [<span key={`${step.id}:n`} class="mono">{step.id}</span>, <span key={`${step.id}:k`}>{step.kind}</span>])}</div>
      <div class="fsec">Inputs</div>
      {entry.inputs.length === 0
        ? <div class="fnt" style={{ fontSize: '12px' }}>none</div>
        : (
          <div class="kv">
            {entry.inputs.map(input => [
              <span key={`${input.name}:n`} class="mono">{input.name}</span>,
              <span key={`${input.name}:t`}>{input.type}{input.type === 'git' ? ` · base ${input.base}` : input.required ? ' · required' : ''}{input.default !== undefined ? ` · default ${input.default}` : ''}</span>,
            ])}
          </div>
        )}
      <div class="act"><a class="pri" style={{ textDecoration: 'none' }} href={router.href({ screen: 'new', pipeline: entry.path })}>Run this pipeline</a></div>
    </>
  );
}
