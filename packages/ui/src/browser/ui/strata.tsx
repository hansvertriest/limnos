import { Fragment } from 'preact';
import { shortSha, sliceDisplay, slicesOf } from '../presentation/node-presentation';
import { router } from '../services';
import type { RunViewState } from '../state/run-view-state';
import { Empty, WarnMark } from './glyph';

/**
 * The branch strata of a stack: per repo a column of slice branches stacked on the run branch,
 * newest on top, on the repo's base. A patched slice shows its patch commit over the original.
 */
export function Strata({ state, stack, highlight }: { readonly state: RunViewState; readonly stack: string; readonly highlight?: string }) {
  const { run, refs } = state;
  const groups = slicesOf(state.nodes, stack);
  if (refs === null || Object.keys(refs).length === 0) {
    return <Empty>No branches: this run has no repos, or it hasn't created its branches yet.</Empty>;
  }
  const open = (key: string): void => router.navigate({ screen: 'run', runId: run.id, node: `${stack}/${key}` });
  return (
    <>
      <div class="fnt" style={{ fontSize: '12px', marginBottom: '14px' }}>
        Each slice is a branch on top of the one below it, per repo it touches. Top = newest. Branches live under <code>limnos/{run.id}/</code>.
      </div>
      <div class="strata">
        {Object.entries(refs).map(([repo, repoRefs]) => {
          const keys = Object.keys(repoRefs.slices).filter(key => groups.has(key)).sort().reverse();
          const binding = run.repos[repo];
          return (
            <div key={repo} class="scol">
              <div class="sch">{repo} · {keys.length} slices</div>
              {keys.map((key, i) => {
                const nodes = groups.get(key) ?? [];
                const display = sliceDisplay(nodes, run.status);
                const ref = repoRefs.slices[key];
                const margin = `0 ${i * 7}px`;
                const hl = highlight === key ? ' hl' : '';
                const shaText = display.status === 'running' ? 'forging' : shortSha(ref?.sha);
                if (display.patched) {
                  const replayed = nodes.flatMap(n => n.replayed?.[repo] ?? []);
                  const conflicted = nodes.some(n => (n.resolvedConflicts ?? []).some(c => c.repo === repo));
                  return (
                    <Fragment key={key}>
                      <div class={`ing S hm${hl}`} style={{ margin }} title={`patched commit on ${ref?.branch ?? ''}`} onClick={() => open(key)}>
                        <span>{key.slice(0, 2)} · patched<WarnMark count={display.warned} /></span><span class="sha">{shaText}</span>
                      </div>
                      <div class={`ing U${hl}`} style={{ margin }} title={`original commits from ${run.parent ?? 'the parent'}, replayed${conflicted ? ' (conflicts resolved)' : ''}`} onClick={() => open(key)}>
                        <span>{key}</span><span class="sha">{replayed.length > 0 ? `↻ ${shortSha(replayed.at(-1))}` : 'kept'}</span>
                      </div>
                    </Fragment>
                  );
                }
                const made = display.status !== 'pending' && display.status !== 'skipped';
                return (
                  <div key={key} class={`ing ${display.tone}${hl}`} style={{ margin }} title={ref?.branch} onClick={() => open(key)}>
                    <span>{key}<WarnMark count={display.warned} /></span><span class="sha">{made ? shaText : 'not created'}</span>
                  </div>
                );
              })}
              <div class="ing run" style={{ margin: `0 ${keys.length * 7}px 0 0` }} title={repoRefs.branch}><span>run</span><span class="sha">{shortSha(repoRefs.sha)}</span></div>
              <div class="sbase"><span>{binding?.base ?? 'base'}</span><span>{shortSha(binding?.baseSha)}</span></div>
            </div>
          );
        })}
      </div>
      <div class="note">
        From the run's branch refs. Click an ingot to open its slice.
        {run.mode === 'patch' && ' Patched slices show two ingots: the hammered patch commit on top of the original commits from the parent (steel); ↻ marks the last original commit replayed onto the branch.'}
      </div>
      {groups.size === 0 && <Empty>No slices yet.</Empty>}
    </>
  );
}
