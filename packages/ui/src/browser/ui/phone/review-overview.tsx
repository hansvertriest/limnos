import { useEffect, useState } from 'preact/hooks';
import type { PrSummary, StepReviewList } from '../../../contract/ui-api-contract';
import {
  baseFallbackNote, baseToggle, continueSubject, overviewProgress, plural, prChecks, prTitle, stepGroups,
} from '../../presentation/review-presentation';
import type { PrProgress, StepOutputRow } from '../../presentation/review-presentation';
import { api, review, router, runView } from '../../services';
import { rerunGate } from '../../state/fix-rerun';
import type { FixRerun } from '../../state/fix-rerun';
import { prGroups, reviewLink } from '../../state/review-reducer';
import type { ReviewState } from '../../state/review-state';
import { Skeleton } from '../glyph';
import { newFixRerun } from '../fix-rerun-panel';
import { useResource } from '../use-resource';
import { foldsOf } from './folds';
import type { Folds } from './folds';
import { PhoneScreen } from './phone-screen';
import { BaseSwitch } from './review-parts';
import { FixRerunSheet } from './fix-rerun-sheet';
import { Chevron, RunLabel } from './run-card';

/**
 * The review of a run, before any PR or output is open: what there is, what is finished, what to go
 * on with, and Rerun with fixes. The fixes and the finished reviews come from the run's fixes, so no
 * buddy is followed here.
 */
export function Overview({ state }: { readonly state: ReviewState }) {
  const { runId, list, steps } = state;
  // Made when its sheet first opens, and kept while the overview is: a closed sheet loses no note, point or mode.
  const [panel, setPanel] = useState<FixRerun | null>(null);
  const [rerun, setRerun] = useState(false);
  useEffect(() => () => panel?.dispose(), [panel]);
  const [tries, setTries] = useState(0);
  const run = runView.state.value;
  const status = run?.run.status ?? list?.runStatus;
  const read = useResource(status === undefined ? null : `fixes:${runId}:${status}:${tries}`, () => api.getRunFixes(runId));
  const fixes = read.kind === 'ready' ? read.value : undefined;
  const progress = overviewProgress(list, steps, fixes);
  const next = continueSubject(list, steps, fixes);
  const nextPr = next?.kind === 'pr' ? list?.prs.find(pr => pr.id === next.pr) : undefined;
  const withFixes = [
    ...(fixes?.steps ?? []).filter(step => step.fixes.length > 0).map(step => ({ kind: 'step' as const, path: step.path, fixes: step.fixes })),
    ...(fixes?.prs ?? []).filter(pr => pr.fixes.length > 0).map(pr => ({ kind: 'pr' as const, pr: pr.pr, fixes: pr.fixes })),
  ];
  const count = withFixes.reduce((sum, subject) => sum + subject.fixes.length, 0);
  // Unfinished reviews don't hold a rerun back here: the sheet names them.
  const ready = rerunGate({ status, done: true, fixes: count }) === 'ready';
  const running = run?.nodes.filter(node => node.status === 'running' && node.kind !== 'stack').at(-1);
  const loading = (list === null && state.listError === null) || (steps === null && state.stepsError === null);
  const empty = !loading && (list?.prs.length ?? 0) === 0 && (steps?.entries.length ?? 0) === 0 && state.listError === null && state.stepsError === null;
  const retry = (): void => {
    review.update();
    setTries(n => n + 1);
  };
  const openRerun = (): void => {
    const [first] = withFixes;
    if (panel === null && first !== undefined) {
      setPanel(newFixRerun(runId, first));
    }
    setRerun(true);
  };
  return (
    <PhoneScreen
      title={status === 'running' ? 'Review so far' : 'Review'}
      subtitle={<RunLabel id={runId} />}
      onRetry={retry}
      sheet={rerun && panel !== null && <FixRerunSheet panel={panel} onClose={() => setRerun(false)} />}
      actions={empty ? undefined : (
        <>
          {next !== undefined && (
            <a class="p-b go grow" href={router.href(reviewLink(state, next))}>
              Continue: {nextPr === undefined ? 'outputs' : nextPr.slice === undefined ? nextPr.repo : `PR ${nextPr.slice.index}`}
            </a>
          )}
          <button type="button" class={`p-b${next === undefined ? ' go grow' : ''}`} disabled={!ready} aria-haspopup="dialog" onClick={openRerun}>
            {next !== undefined ? <>Rerun{count > 0 && <span class="p-n" aria-label={`with ${plural(count, 'fix', 'fixes')}`}>{count}</span>}</> : `Rerun with ${count === 0 ? 'fixes' : plural(count, 'fix', 'fixes')}`}
          </button>
        </>
      )}
    >
      {running !== undefined && <div class="p-strip h"><div class="p-m"><b class="mono">{running.label}</b> is running<br /><span class="mut">More shows up here as steps commit.</span></div></div>}
      {read.kind === 'error' && (
        <div class="p-strip e"><div class="p-m"><b>The fixes didn't load</b><br /><span class="mut">{read.message}</span></div><button type="button" class="p-lnk" onClick={() => setTries(n => n + 1)}>Retry</button></div>
      )}
      {list === null && state.listError !== null && (
        <div class="p-strip e"><div class="p-m"><b>The PRs didn't load</b><br /><span class="mut">{state.listError.message}. The outputs still work.</span></div><button type="button" class="p-lnk" onClick={() => review.update()}>Retry</button></div>
      )}
      {empty && <div class="p-empty"><b>Nothing to review</b><p>This run has no repos and no step outputs yet.</p></div>}
      {loading && list === null && state.listError === null && <div class="p-pad"><Skeleton lines={6} full /></div>}
      {list !== null && baseToggle(list, []) !== null && <div class="p-pad"><BaseSwitch state={state} /></div>}
      {list !== null && prGroups(list).map((group, i) => (
        <section key={group.repo}>
          <div class="p-gh p-ft">
            <h2>{group.repo}</h2>
            {i === 0 && progress.total > 0 && progress.finished !== undefined && <span class="p-r">{progress.finished} of {plural(progress.total, 'PR')} finished</span>}
          </div>
          {group.prs.map(pr => <PrRow key={pr.id} state={state} pr={pr} progress={progress.prs.find(own => own.pr === pr.id)} failed={read.kind === 'error'} />)}
        </section>
      ))}
      {steps !== null && steps.entries.length > 0 && (
        <section>
          <div class="p-gh p-ft"><h2>Step outputs</h2><span class="p-r">{progress.outputs.viewed} of {progress.outputs.present} viewed</span></div>
          <Outputs state={state} steps={steps} folds={foldsOf(runId)} />
        </section>
      )}
      {steps === null && state.stepsError !== null && (
        <div class="p-strip e"><div class="p-m"><b>The step outputs didn't load</b><br /><span class="mut">{state.stepsError}</span></div><button type="button" class="p-lnk" onClick={() => review.update()}>Retry</button></div>
      )}
      {!empty && fixes !== undefined && !ready && (
        <p class="p-note p-pad">{status === 'running' ? 'Rerun with fixes opens once the run has ended.' : 'Rerun with fixes opens once a fix is logged: talk a PR or an output through with the Buddy.'}</p>
      )}
    </PhoneScreen>
  );
}

function PrRow({ state, pr, progress, failed }: { readonly state: ReviewState; readonly pr: PrSummary; readonly progress: PrProgress | undefined; readonly failed: boolean }) {
  const checks = prChecks(pr);
  const note = baseFallbackNote(pr);
  const changed = pr.files > 0;
  return (
    <a class="p-row tall" data-pr={pr.id} href={router.href(reviewLink(state, { kind: 'pr', pr: pr.id }))}>
      <div class="p-m">
        <div class="p-prn">{pr.slice === undefined ? 'Whole run' : prTitle(pr)}</div>
        <div class="p-mt">
          {changed
            ? <><span>{plural(pr.files, 'file')}</span><span class="p-ok">+{pr.additions}</span><span class="p-fl">−{pr.deletions}</span><span class={`p-tag ${checks.kind}`}>{checks.label}</span></>
            : <span>{pr.partial ? 'no code yet' : 'no changes'}</span>}
        </div>
        <div class="p-mt">
          {progress?.finished === undefined
            ? !failed && <span class="p-ft">reading the fixes…</span>
            : <>{progress.finished ? <span class="p-ok">✓ finished</span> : changed && <span>not finished</span>}{(progress.fixes ?? 0) > 0 && <span class="p-em">{plural(progress.fixes ?? 0, 'fix', 'fixes')}</span>}</>}
        </div>
        {note !== undefined && <div class="p-mt p-em">{note}</div>}
      </div>
      <Chevron />
    </a>
  );
}

/** The outputs in run order: a step's as rows, a stack's behind one row that unfolds them slice by slice. */
function Outputs({ state, steps, folds }: { readonly state: ReviewState; readonly steps: StepReviewList; readonly folds: Folds }) {
  return (
    <>
      {steps.entries.map(entry => {
        const rows = stepGroups({ ...steps, entries: [entry] });
        const outputs = rows.filter((row): row is StepOutputRow => row.type === 'output');
        if (entry.type === 'node') {
          return outputs.map(row => <OutputRow key={`${row.path}/${row.output}`} state={state} row={row} under={entry.label} fixes={entry.fixes} />);
        }
        if (outputs.length === 0) {
          return null;
        }
        const { open, toggle } = folds(`review:${entry.path}`);
        const viewed = outputs.filter(row => row.viewed).length;
        return (
          <div key={entry.path}>
            <button type="button" class="p-row" aria-expanded={open} onClick={toggle}>
              <div class="p-m"><span class="mono">{entry.label}</span><div class="p-sub">{plural(outputs.length, 'output')} in {plural(entry.slices.length, 'slice')}{viewed > 0 && `, ${viewed} viewed`}</div></div>
              <Chevron open={open} />
            </button>
            {open && (
              <div class="p-in-slice">
                {rows.map(row => row.type === 'slice'
                  ? <div key={row.key} class="p-gh p-ft"><h3>{row.label}{row.title !== undefined && ` · ${row.title}`}</h3></div>
                  : row.type === 'output' && <OutputRow key={`${row.path}/${row.output}`} state={state} row={row} fixes={0} />)}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function OutputRow({ state, row, under, fixes }: { readonly state: ReviewState; readonly row: StepOutputRow; readonly under?: string; readonly fixes: number }) {
  const gone = !row.ran ? "didn't run" : !row.exists ? 'not written' : row.tooLarge ? row.size : undefined;
  const facts = [under, gone].filter(fact => fact !== undefined).join(' · ');
  return (
    <a class="p-row" data-output={`${row.path}/${row.output}`} href={router.href(reviewLink(state, { kind: 'step', path: row.path, output: row.output }))}>
      <div class="p-m">
        <div class={`mono${row.viewed || gone !== undefined ? ' mut' : ''}`}>{row.name}</div>
        {(facts !== '' || fixes > 0) && <div class="p-sub">{facts}{fixes > 0 && <span class="p-em">{facts !== '' && ' · '}{plural(fixes, 'fix', 'fixes')} on the step</span>}</div>}
      </div>
      <span class="p-tag">{row.badge}</span>
      {row.viewed ? <span class="p-vw" aria-label="viewed">✓</span> : <Chevron />}
    </a>
  );
}
