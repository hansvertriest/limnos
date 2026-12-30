import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { parseSubjectKey } from '../../contract/ui-api-contract';
import type { PrSummary, ReviewMode } from '../../contract/ui-api-contract';
import { displayNode, displayRun, runName } from '../presentation/node-presentation';
import { baseWarning, checksView, comparisonMark, droppedRows, modeToggle, noChangesReason, outputsProgress, plural, prCounts, prName, prState, stepGroups, stepOutputName } from '../presentation/review-presentation';
import type { Route } from '../router/ui-router';
import { api, buddy, review, router, runView, viewerBridge } from '../services';
import { rerunGate } from '../state/fix-rerun';
import { neighbours, prGroups, selectedPr, shownToUrl, subjectOf } from '../state/review-reducer';
import type { ReviewShown, ReviewState } from '../state/review-state';
import { BuddyOverlay } from './buddy-overlay';
import { now } from './clock';
import { FixRerunPanel } from './fix-rerun-panel';
import { Empty, Glyph, Pill, Skeleton } from './glyph';
import { OfflineBanner } from './offline-banner';
import { OutputPane } from './output-pane';

type View = 'diff' | 'classic';

/**
 * Where a pick in the review goes: the same screen with another subject, a PR in another dyffle page,
 * or the review in another mode (parent mode is written as `vs=parent`, the whole feature without it).
 */
function to(runId: string, shown: ReviewShown | undefined, view: View | undefined, mode: ReviewMode): Route {
  return {
    screen: 'review',
    runId,
    ...shown !== undefined ? shownToUrl(shown) : {},
    ...view === 'classic' && shown?.kind !== 'step' ? { view } : {},
    ...mode === 'parent' ? { vs: 'parent' as const } : {},
  };
}

const prShown = (pr: string): ReviewShown => ({ kind: 'pr', pr });

/**
 * The review of a run, one subject at a time: the picker (the Steps group in run order, then the PRs
 * per repo in stack order) and, for a PR, dyffle's own page in a sandboxed frame with the Review
 * Buddy of that PR over it.
 */
export function ReviewScreen({ runId, subject, output, view, vs }: {
  readonly runId: string;
  readonly subject?: string | undefined;
  readonly output?: string | undefined;
  readonly view?: View | undefined;
  readonly vs?: 'parent' | undefined;
}) {
  useEffect(() => {
    review.open(runId, subject, output, vs ?? 'whole');
    runView.open(runId);
    // Opened once per run; the effect below keeps the URL and the store in step.
  }, [runId]);
  useEffect(() => () => {
    review.close();
    runView.close();
    buddy.close();
  }, []);
  // URL → store: a link, back/forward or a click.
  useEffect(() => {
    review.select(subject, output);
  }, [subject, output]);
  useEffect(() => {
    review.setMode(vs ?? 'whole');
  }, [vs]);
  // Store → URL and buddy: the mode the review is in. A run without a parent falls back to the whole
  // feature, and the URL drops its `vs`; the buddy gets the mode before it opens, and with every message.
  const mode = review.state.value?.mode ?? vs ?? 'whole';
  useEffect(() => {
    buddy.setMode(mode);
    const at = review.state.peek();
    if (at !== null && mode !== (vs ?? 'whole')) {
      router.navigate(to(runId, at.shown ?? undefined, view, mode), { replace: true });
    }
  }, [mode]);
  // One buddy per subject: it follows the PR or the step shown, and greets when it opens (once per
  // subject). It waits for the subject's list, so a subject the URL asked for is resolved first.
  const current = review.state.value;
  const shown = current?.shown === null || current?.shown === undefined || (current.shown.kind === 'pr' ? current.list : current.steps) === null
    ? null
    : subjectOf(current.shown);
  useEffect(() => {
    if (shown !== null) {
      buddy.open(runId, shown);
    }
  }, [runId, shown]);

  const state = review.state.value;
  const online = api.online.value;
  if (state === null || (state.list === null && state.listError === null)) {
    return <><ReviewHead runId={runId} state={null} /><div class="rvx"><div class="rvk"><Skeleton lines={6} full /></div><div class="rvm"><Skeleton lines={6} full /></div></div></>;
  }
  if (state.listError?.missing === true) {
    return <Empty title="No such run">There is no run <code>{runId}</code> in <code>runs/</code>. <a class="lnk" href={router.href({ screen: 'runs' })}>Back to runs</a></Empty>;
  }
  const prCount = state.list?.prs.length ?? 0;
  if (prCount === 0 && state.steps === null && state.stepsError === null) {
    return <><ReviewHead runId={runId} state={state} /><div class="rvx"><div class="rvk"><Skeleton lines={6} full /></div><div class="rvm"><Skeleton lines={6} full /></div></div></>;
  }
  // Without the PR list, the Steps group is still worth showing; with neither, the whole review failed.
  if (state.list === null && (state.steps?.entries.length ?? 0) === 0) {
    return online
      ? <div class="ban"><i class="g F" /><span>Couldn't load the review of <code>{runId}</code>: {state.listError?.message}</span><span class="sp" /><button class="sec" onClick={() => review.reload()}>Retry</button></div>
      : <OfflineBanner onRetry={() => review.reload()} />;
  }
  if (prCount === 0 && (state.steps?.entries.length ?? 0) === 0) {
    return <><ReviewHead runId={runId} state={state} /><Empty title="Nothing to review">This run has no repos and no step outputs yet.</Empty></>;
  }
  return (
    <>
      {!online && <OfflineBanner onRetry={() => review.reload()} />}
      <ReviewHead runId={runId} state={state} />
      <div class="rvx">
        <Picker state={state} view={view} />
        {state.shown?.kind === 'step' ? <OutputPane state={state} /> : <PrFrame state={state} view={view ?? 'diff'} />}
      </div>
      <BuddyOverlay />
    </>
  );
}

function ReviewHead({ runId, state }: { readonly runId: string; readonly state: ReviewState | null }) {
  const view = runView.state.value;
  const run = view?.run;
  const partial = state?.list?.partial ?? run?.status === 'running';
  const running = view?.nodes.filter(node => node.status === 'running' && node.kind !== 'stack').at(-1);
  return (
    <div class="rh">
      <div class="crumbs">
        <a href={router.href({ screen: 'runs' })} class="mono" style={{ textDecoration: 'none' }}>runs</a> ›
        <a href={router.href({ screen: 'run', runId })} class="mono rcr" title={runId}>{runName(runId).name}</a> ›
        <b>review</b>
      </div>
      <div class="rt">
        <span class="ttl">{partial ? 'Review so far' : 'Review'}</span>
        {run !== undefined && view !== null && view !== undefined && <Pill display={displayRun(run, { owned: view.owned, lastEventAt: view.lastEventAt, now: now.value })} />}
        <span class="mut">{run?.pipeline ?? ''}</span>
        <span class="sp" />
        <a class="sec" style={{ textDecoration: 'none' }} href={router.href({ screen: 'run', runId })}>‹ Run</a>
        <RerunWithFixes runId={runId} />
      </div>
      {running !== undefined && (
        <div class="strip lvs">
          <Glyph display={displayNode(running)} />
          <span><span class="mono">{running.label}</span> is forging… Only finished steps' commits show; this view refreshes as they land.</span>
        </div>
      )}
    </div>
  );
}

/**
 * Offered only once the whole fix list has been shown: on when the run has ended, the review of the
 * subject shown (a PR or a step) is done (`buddy.done`) and some subject of the run has a fix. Before
 * that it opens the Fixes tab, with Finish review, instead of the rerun. The panel lists every started
 * subject's fixes and names the unfinished ones.
 */
function RerunWithFixes({ runId }: { readonly runId: string }) {
  const [open, setOpen] = useState(false);
  const fixes = buddy.fixes.value;
  const done = buddy.done.value;
  const key = buddy.state.value?.subject;
  const subject = key !== undefined ? parseSubjectKey(key) : undefined;
  // The rerun carries every started subject's fixes (steps and PRs): once this review is done, count them all.
  const [runCount, setRunCount] = useState<number | null>(null);
  useEffect(() => {
    setRunCount(null);
    if (!done) {
      return;
    }
    let live = true;
    api.getRunFixes(runId).then(all => {
      if (live) {
        setRunCount([...all.steps, ...all.prs].reduce((sum, r) => sum + r.fixes.length, 0));
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [runId, key, done, fixes.length]);
  const count = runCount ?? fixes.length;
  const gate = rerunGate({ status: runView.state.value?.run.status, done, fixes: count });
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (gate !== 'ready') {
      setOpen(false);
    }
  }, [gate]);
  const title = {
    running: 'The run is still running: rerun once it has ended.',
    unfinished: `Finish the review of this ${subject?.kind === 'step' ? 'step' : 'PR'} first: this shows its whole fix list.`,
    empty: 'No step or PR of this run has fixes: nothing to rerun with.',
    ready: 'Reforge or Patch with the fix list as extra context.',
  }[gate];
  const press = (): void => {
    if (gate === 'unfinished') {
      buddy.setTab('fixes');
      return;
    }
    setOpen(true);
  };
  return (
    <>
      <button
        class={gate === 'ready' ? 'pri' : 'sec'}
        disabled={gate === 'running' || gate === 'empty' || subject === undefined}
        data-review-done={done ? 'true' : 'false'}
        title={title}
        onClick={press}
      >
        Rerun with {count === 0 ? 'fixes' : plural(count, 'fix', 'fixes')}{gate === 'ready' ? ' ▸' : ''}
      </button>
      {open && subject !== undefined && <FixRerunPanel key={key} runId={runId} subject={subject} onClose={close} />}
    </>
  );
}

/** The user-form labels of the steps that made a PR, from the run view (storage paths until it is in). */
function madeBy(pr: PrSummary): string[] {
  const nodes = runView.state.value?.nodes ?? [];
  return pr.steps.map(path => nodes.find(node => node.path === path)?.label ?? path);
}

/** What a subject is called in prev / next and the phone's select. */
function shownName(state: ReviewState, shown: ReviewShown): string {
  if (shown.kind === 'step') {
    return stepOutputName(shown.path, shown.output ?? 'summary');
  }
  const pr = state.list?.prs.find(p => p.id === shown.pr);
  if (pr === undefined) {
    return shown.pr;
  }
  return `${pr.repo} · ${prName(pr, state.list?.prs.filter(p => p.repo === pr.repo).length ?? 1)}`;
}

function isShown(state: ReviewState, shown: ReviewShown): boolean {
  const current = state.shown;
  return current !== null && subjectOf(current) === subjectOf(shown) && (current.kind === 'pr' || shown.kind === 'pr' || current.output === shown.output);
}

/**
 * The picker: the Steps group (run order, stack slices nested, outputs viewed of present), then the
 * PRs per repo in stack order (or, when the PR list failed, its error and Retry in their place; when the run has none, an empty state),
 * and prev / next over both. On a phone, a select with a `Steps` optgroup.
 */
function Picker({ state, view }: { readonly state: ReviewState; readonly view: View | undefined }) {
  const list = state.list;
  const { prev, next } = neighbours(state);
  const groups = list === null ? [] : prGroups(list);
  const step = (target: ReviewShown | undefined, label: string, rel: string) => target !== undefined
    ? <a class="sec" rel={rel} href={router.href(to(state.runId, target, view, state.mode))} title={shownName(state, target)}>{label}</a>
    : <span class="sec" aria-disabled="true">{label}</span>;
  const rows = state.steps === null ? [] : stepGroups(state.steps);
  // The phone's select: every subject, by its place in this list.
  const options: ReviewShown[] = [
    ...rows.flatMap(row => row.type === 'output' ? [{ kind: 'step' as const, path: row.path, output: row.output }] : []),
    ...(list?.prs ?? []).map(pr => prShown(pr.id)),
  ];
  const selected = options.findIndex(option => isShown(state, option));
  const stepOptions = options.filter(option => option.kind === 'step');
  const dropped = list === null || list.mode !== 'parent' ? [] : droppedRows(list);
  const repos = [...groups.map(group => group.repo), ...dropped.map(row => row.repo).filter(repo => !groups.some(group => group.repo === repo))]
    .filter((repo, i, all) => all.indexOf(repo) === i);
  return (
    <nav class="rvk" aria-label="Steps and PRs">
      <ModeToggle state={state} view={view} />
      <div class="rvkn">
        <span class="kd">{list === null ? 'PRs' : plural(list.prs.length, 'PR')}</span>
        <span class="sp" />
        {step(prev, '‹ prev', 'prev')}
        {step(next, 'next ›', 'next')}
      </div>
      <select aria-label="Subject" value={selected < 0 ? '' : String(selected)} onChange={e => router.navigate(to(state.runId, options[Number((e.target as HTMLSelectElement).value)], view, state.mode))}>
        {stepOptions.length > 0 && (
          <optgroup label="Steps">
            {stepOptions.map((option, i) => <option key={`s${i}`} value={String(i)}>{shownName(state, option)}</option>)}
          </optgroup>
        )}
        {repos.map(repo => {
          const prs = groups.find(group => group.repo === repo)?.prs ?? [];
          return (
            <optgroup key={repo} label={repo}>
              {prs.map(pr => {
                const mark = comparisonMark(pr.parent);
                return <option key={pr.id} data-pr={pr.id} value={String(options.findIndex(o => o.kind === 'pr' && o.pr === pr.id))}>{pr.repo} · {prName(pr, prs.length)}{mark !== undefined ? ` (${mark.text})` : ''}</option>;
              })}
              {dropped.filter(row => row.repo === repo).map(row => <option key={row.key} disabled value="">{row.repo} · {row.name} ({row.mark})</option>)}
            </optgroup>
          );
        })}
      </select>
      <div class="rvkl">
        <StepsGroup state={state} view={view} />
        {list === null && state.listError !== null && (
          <div data-group="prs">
            <div class="rvkg stg" title={state.listError.message}>PRs <span class="cnt">didn't load</span></div>
            <div class="rvki prerr" role="alert">
              <span class="nm">Couldn't load the PRs: {state.listError.message}</span>
              <button type="button" class="sec" onClick={() => review.reload()}>Retry</button>
            </div>
          </div>
        )}
        {list !== null && list.prs.length === 0 && (
          <div data-group="prs">
            <div class="rvkg stg">PRs <span class="cnt">none</span></div>
            <div class="rvki prnone"><span class="nm">No PRs: this run has no repos to commit code to. Its step outputs are above.</span></div>
          </div>
        )}
        {repos.map(repo => {
          const prs = groups.find(group => group.repo === repo)?.prs ?? [];
          return (
            <div key={repo}>
              <div class="rvkg">{repo}</div>
              {prs.map(pr => {
                const status = prState(pr);
                const by = madeBy(pr);
                const on = isShown(state, prShown(pr.id));
                const mark = comparisonMark(pr.parent);
                return (
                  <a key={pr.id} class={`rvki${on ? ' on' : ''}`} data-pr={pr.id} href={router.href(to(state.runId, prShown(pr.id), view, state.mode))} aria-current={on ? 'page' : undefined}>
                    <span class="nm">{prName(pr, prs.length)}</span>
                    <span class="mx"><span class={`ck ${status.kind}`}>{status.label}</span><span>{prCounts(pr)}</span></span>
                    {mark !== undefined && <span class={`cmk ${mark.kind}`} data-mark={mark.kind}>{mark.text}</span>}
                    {by.length > 0 && <span class="by mono">{by.join(', ')}</span>}
                  </a>
                );
              })}
              {dropped.filter(row => row.repo === repo).map(row => (
                <div key={row.key} class="rvki drp" aria-disabled="true" data-dropped={row.key}>
                  <span class="nm">{row.name}</span>
                  <span class="cmk dropped">{row.mark}</span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </nav>
  );
}

/**
 * Whole feature or Changes since the parent: offered only on a rerun, next to the picker. It writes
 * the URL; the store follows it and reloads the PR list in that mode, keeping the PR shown.
 */
function ModeToggle({ state, view }: { readonly state: ReviewState; readonly view: View | undefined }) {
  const toggle = state.hasParent && state.list !== null ? modeToggle(state.list) : undefined;
  if (toggle === undefined) {
    return null;
  }
  // The other mode's PR list shows until this one's is in.
  const loading = (state.list?.mode ?? 'whole') !== state.mode;
  return (
    <div class="rvmd">
      <div class="segb" role="group" aria-label="Review mode" data-loading={loading ? 'true' : 'false'}>
        {toggle.options.map(option => (
          <a key={option.mode} class={state.mode === option.mode ? 'on' : ''} title={option.label} data-mode={option.mode} aria-pressed={state.mode === option.mode} href={router.href(to(state.runId, state.shown ?? undefined, view, option.mode))}>{option.label}</a>
        ))}
      </div>
    </div>
  );
}

/** A fix count, as the picker marks it. */
function FixCount({ count }: { readonly count: number }) {
  return count > 0 ? <span class="fxc" title={plural(count, 'fix', 'fixes')}>{count}</span> : null;
}

/** The Steps group: each node (its fix count on its row) and its outputs (type, viewed tick), a stack's slices nested. */
function StepsGroup({ state, view }: { readonly state: ReviewState; readonly view: View | undefined }) {
  if (state.stepsError !== null && state.steps === null) {
    return <div class="rvkg stg" title={state.stepsError}>Steps <span class="cnt">didn't load</span></div>;
  }
  if (state.steps === null || state.steps.entries.length === 0) {
    return null;
  }
  return (
    <div data-group="steps">
      <div class="rvkg stg">Steps <span class="cnt">{outputsProgress(state.steps)}</span></div>
      {stepGroups(state.steps).map(row => {
        switch (row.type) {
          case 'node':
          case 'stack':
            return <div key={`n:${row.path}`} class="nd" data-status={row.status}><b>{row.label}</b>{row.type === 'node' && <span class="c"><FixCount count={row.fixes} /></span>}</div>;
          case 'slice':
            return <div key={`s:${row.key}`} class="sl">{row.label}{row.title !== undefined && <span class="tt"> · {row.title}</span>}<FixCount count={row.fixes} /></div>;
          case 'output': {
            const target: ReviewShown = { kind: 'step', path: row.path, output: row.output };
            const on = isShown(state, target);
            return (
              <a
                key={`o:${row.path}:${row.output}`}
                class={`oi${row.nested ? ' d2' : ''}${on ? ' on' : ''}${row.viewed ? ' vw' : ''}${row.tooLarge ? ' big' : ''}${row.exists ? '' : row.ran ? ' gone' : ' nr'}`}
                href={router.href(to(state.runId, target, view, state.mode))}
                aria-current={on ? 'page' : undefined}
                title={row.tooLarge ? `${stepOutputName(row.path, row.output)}: too large to show (${row.size ?? ''}), opens with Open raw` : row.exists ? stepOutputName(row.path, row.output) : `${stepOutputName(row.path, row.output)}: ${row.ran ? 'not written' : "the step didn't run"}`}
              >
                <span class={`ty ${row.badgeClass}`}>{row.badge}</span>
                <span class="n">{row.name}</span>
                <span class="mk">{row.tooLarge ? <span class="tl" title="too large to show">{row.size}</span> : row.viewed && <span class="vd" title="viewed">✓</span>}</span>
              </a>
            );
          }
        }
      })}
    </div>
  );
}

/** dyffle's page in its sandbox, fed its PR's live events over the tab's one stream. */
function ViewerFrame({ runId, pr, mode, title, src }: { readonly runId: string; readonly pr: string; readonly mode: ReviewMode; readonly title: string; readonly src: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => viewerBridge.attach(runId, pr, () => frame.current?.contentWindow ?? null, mode), [runId, pr, mode]);
  return <iframe ref={frame} class="rvf" title={title} sandbox="allow-scripts allow-forms" src={src} />;
}

/** dyffle's page for the PR shown, in a sandboxed frame: the diff view by default, or the classic map. */
function PrFrame({ state, view }: { readonly state: ReviewState; readonly view: View }) {
  const pr = selectedPr(state);
  if (pr === undefined) {
    return <div class="rvm" />;
  }
  const total = state.list?.prs.filter(p => p.repo === pr.repo).length ?? 1;
  const checks = checksView(pr.repo, pr.checks);
  // The paths are of the mode this list was loaded in; the frame's live events follow the same one.
  const listMode: ReviewMode = state.list?.mode ?? 'whole';
  const mark = comparisonMark(pr.parent);
  const warning = baseWarning(pr.parent);
  return (
    <div class="rvm">
      <div class="rvfh">
        <span class="ttl">{pr.repo} · {prName(pr, total)}</span>
        <span class="fnt mono">{pr.base} ← {pr.headBranch}</span>
        <span class="mx"><span class="ad">+{pr.additions}</span> <span class="de">−{pr.deletions}</span></span>
        {checks.kind !== 'ready' && <span class="fnt" title={checks.text}>{prState(pr).label}</span>}
        {mark !== undefined && <span class={`cmk ${mark.kind}`} data-mark={mark.kind}>{mark.text}</span>}
        <span class="sp" />
        <div class="segb" role="group" aria-label="dyffle view">
          <a class={view === 'diff' ? 'on' : ''} href={router.href(to(state.runId, prShown(pr.id), 'diff', state.mode))}>Diff view</a>
          <a class={view === 'classic' ? 'on' : ''} href={router.href(to(state.runId, prShown(pr.id), 'classic', state.mode))}>Classic map</a>
        </div>
      </div>
      {warning !== undefined && <div class="strip w bwn" role="note"><span>{warning}</span></div>}
      {pr.files === 0
        ? <Empty title={pr.partial ? 'No code yet' : pr.parent?.relation === 'unchanged' ? 'No changes since parent' : 'No code changes'}>{noChangesReason(pr)}</Empty>
        : pr.viewer === undefined
          ? <Empty title="No dyffle view">The server has no dyffle page for this PR.</Empty>
          : (
            <ViewerFrame
              key={`${pr.id}:${view}:${listMode}`}
              runId={state.runId}
              pr={pr.id}
              mode={listMode}
              title={`dyffle ${view === 'diff' ? 'diff view' : 'map'} of ${pr.repo} · ${prName(pr, total)}`}
              src={view === 'diff' ? pr.viewer.diff : pr.viewer.classic}
            />
          )}
    </div>
  );
}
