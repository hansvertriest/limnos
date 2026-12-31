import type { ComponentChildren } from 'preact';
import type { ShownExtraContextItem } from '../../../contract/ui-api-contract';
import { formatTime, formatTokens, scopingDoc, shortSha } from '../../presentation/node-presentation';
import { plural } from '../../presentation/review-presentation';
import { api, router, runsList } from '../../services';
import type { RunViewState } from '../../state/run-view-state';
import { Skeleton, Ticked } from '../glyph';
import { useResource } from '../use-resource';
import type { Folds } from './folds';
import { Chevron, RunNameText } from './run-card';

/** What a run is made of, folded: nobody needs it to see how a run goes. */
export function RunAbout({ state, folds: fold }: { readonly state: RunViewState; readonly folds: Folds }) {
  const { run } = state;
  const scope = scopingDoc(run);
  const repos = Object.values(run.repos);
  const reruns = (runsList.runs.value ?? []).filter(other => other.parent === run.id);
  const extra = fold('about:extra');
  const items = useResource<ShownExtraContextItem[]>(extra.open ? `extra:${run.id}` : null, () => api.getExtraContext(run.id));
  const related = (run.parent === undefined ? 0 : 1) + reruns.length;
  return (
    <>
      <div class="p-gh p-ft"><h2>About this run</h2></div>
      <Fold label="Details" {...fold('about:details')}>
        <dl class="p-kv">
          <Fact name="Run id" mono>{run.id}</Fact>
          {scope !== undefined && <Fact name="Scope">{scope.name}</Fact>}
          <Fact name="Started">{formatTime(run.startedAt)}</Fact>
          {(run.tokens.input > 0 || run.tokens.output > 0) && <Fact name="Tokens">{formatTokens(run.tokens)}</Fact>}
        </dl>
      </Fold>
      {repos.length > 0 && (
        <Fold label={`Branches · ${plural(repos.length, 'repo')}`} {...fold('about:branches')}>
          <dl class="p-kv">
            {repos.map(repo => (
              <Fact key={repo.name} name={`${repo.name}, from ${repo.base}@${shortSha(repo.baseSha)}`} mono>
                {repo.branch}
                {Object.values(state.refs?.[repo.name]?.slices ?? {}).map(slice => <div key={slice.branch}>{slice.branch}</div>)}
              </Fact>
            ))}
          </dl>
        </Fold>
      )}
      {run.extraContext.length > 0 && (
        <Fold label={`Extra context · ${plural(run.extraContext.length, 'entry', 'entries')}`} {...extra}>
          {items.kind === 'loading' && <Skeleton lines={2} />}
          {items.kind === 'error' && <p class="p-none">{items.message}</p>}
          {items.kind === 'ready' && (
            <dl class="p-kv">
              {items.value.map(({ entry, text }, i) => (
                <Fact key={i} name={`${entry.kind}, ${entry.addedBy === run.id ? 'added by this run' : 'inherited'}`} mono={entry.kind === 'file'}>
                  {entry.kind === 'text' ? text ?? entry.note : entry.source}
                </Fact>
              ))}
            </dl>
          )}
        </Fold>
      )}
      {related > 0 && (
        <Fold label={`Related runs · ${related}`} {...fold('about:related')}>
          {run.parent !== undefined && <RunRow id={run.parent} role="The run this one started from" />}
          {reruns.map(rerun => <RunRow key={rerun.id} id={rerun.id} role={`${rerun.mode === 'patch' ? 'Patched' : 'Reforged'} from this run`} />)}
        </Fold>
      )}
      {state.warnings.length > 0 && (
        <Fold label={`Engine warnings · ${state.warnings.length}`} {...fold('about:warnings')}>
          <dl class="p-kv">
            {state.warnings.map((warning, i) => <Fact key={i} name={state.nodes.find(node => node.path === warning.path)?.label ?? 'the run'}><Ticked text={warning.message} /></Fact>)}
          </dl>
        </Fold>
      )}
    </>
  );
}

function Fold({ label, open, toggle, children }: { readonly label: string; readonly open: boolean; readonly toggle: () => void; readonly children: ComponentChildren }) {
  return (
    <div class="p-fold">
      <button type="button" class="p-row" aria-expanded={open} onClick={toggle}><span class="p-m">{label}</span><Chevron open={open} /></button>
      {open && children}
    </div>
  );
}

function Fact({ name, mono = false, children }: { readonly name: string; readonly mono?: boolean; readonly children: ComponentChildren }) {
  return <div><dt>{name}</dt><dd class={mono ? 'mono' : ''}>{children}</dd></div>;
}

function RunRow({ id, role }: { readonly id: string; readonly role: string }) {
  return <a class="p-row" href={router.href({ screen: 'run', runId: id })}><div class="p-m"><RunNameText id={id} /><div class="mut">{role}</div></div><Chevron /></a>;
}
