import { useState } from 'preact/hooks';
import type { PipelineEntry } from '../../../contract/ui-api-contract';
import { api, router } from '../../services';
import { Skeleton } from '../glyph';
import { useResource } from '../use-resource';
import { Result, validate } from '../validate-screen';
import type { Checked } from '../validate-screen';
import { PhoneScreen } from './phone-screen';

/** Validate on a phone: the project's pipelines as one select, any other path under it, and the result. Nothing runs. */
export function PhoneValidate({ path }: { readonly path?: string | undefined }) {
  const [round, setRound] = useState(0);
  const [other, setOther] = useState('');
  const entries = useResource<PipelineEntry[]>(`pipelines:${round}`, () => api.listPipelines());
  const list = entries.kind === 'ready' ? entries.value : [];
  const selected = path ?? list[0]?.path;
  const checked = useResource<Checked>(selected === undefined ? null : `validate:${selected}:${round}`, () => validate(selected ?? ''));
  const again = (): void => setRound(round + 1);
  const pick = (target: string): void => router.navigate({ screen: 'validate', path: target }, { replace: true });
  return (
    <PhoneScreen title="Validate" onRetry={again}>
      <form
        class="p-form"
        onSubmit={event => {
          event.preventDefault();
          if (other.trim() !== '') {
            pick(other.trim());
          }
        }}
      >
        <div class="fld">
          <label class="l" for="p-file">Pipeline <small>nothing runs</small></label>
          {entries.kind === 'loading'
            ? <Skeleton lines={1} full />
            : (
              <select id="p-file" value={selected ?? ''} onChange={event => pick((event.target as HTMLSelectElement).value)}>
                {selected === undefined && <option value="">no pipelines/*.yaml yet</option>}
                {selected !== undefined && !list.some(e => e.path === selected) && <option value={selected}>{selected}</option>}
                {list.map(e => <option key={e.path} value={e.path}>{e.valid ? '✓' : '✗'} {e.path.replace(/^pipelines\//, '')}</option>)}
              </select>
            )}
        </div>
        <div class="fld">
          <label class="l" for="p-other">Or any path</label>
          <div class="p-inline">
            <input id="p-other" type="text" value={other} placeholder="pipelines/other.yaml" autocapitalize="off" autocomplete="off" spellcheck={false} onInput={event => setOther((event.target as HTMLInputElement).value)} />
            <button type="submit" class="p-b" disabled={other.trim() === ''}>Check</button>
          </div>
        </div>
        {selected !== undefined && (
          <div class="p-result">
            <p class="p-note mono">{selected}</p>
            <Result path={selected} checked={checked} />
            <button type="button" class="p-b wide" onClick={again}>Validate again</button>
          </div>
        )}
      </form>
    </PhoneScreen>
  );
}
