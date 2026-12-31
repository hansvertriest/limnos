import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { parseSubjectKey } from '../../contract/ui-api-contract';
import type { PrSummary, ReviewBase } from '../../contract/ui-api-contract';
import { displayNode, displayRun, runName } from '../presentation/node-presentation';
import { baseFallbackNote, baseToggle, checksView, noChangesReason, outputsProgress, plural, prCounts, prName, prState, stepGroups, stepOutputName } from '../presentation/review-presentation';
import { api, buddy, review, router, runView, viewerBridge } from '../services';
import { rerunGate } from '../state/fix-rerun';
import { neighbours, prGroups, reviewLink, selectedPr, subjectOf, urlBaseStale } from '../state/review-reducer';
import type { ReviewShown, ReviewState } from '../state/review-state';
import { BuddyOverlay } from './buddy-overlay';
import { now } from './clock';
import { FixRerunPanel } from './fix-rerun-panel';
import { Empty, Glyph, Pill, Skeleton } from './glyph';
import { OfflineBanner } from './offline-banner';
import { OutputPane } from './output-pane';

type View = 'diff' | 'classic';

const prShown = (pr: string): ReviewShown => ({ kind: 'pr', pr });

/**
 * The review of a run, one subject at a time: the picker (the Steps group in run order, then the PRs
 * per repo in stack order) and, for a PR, dyffle's own page in a sandboxed frame with the Review
 * Buddy of that PR over it. In a rerun's review, a run-wide toggle shows every PR against the parent
 * run's result or against the run base; the URL's `base` is the source of truth (r45).
 */
export function ReviewScreen({ runId, subject, output, view, base }: {
  readonly runId: string;
  readonly subject?: string | undefined;
  readonly output?: string | undefined;
  readonly view?: View | undefined;
  readonly base?: ReviewBase | undefined;
}) {
  useEffect(() => {
    review.open(runId, subject, output, base);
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
  // URL → store: the toggle, a link or back/forward picked another base (none: the run's default).
  useEffect(() => {
    review.setBase(base ?? null);
  }, [base]);
  // Store → URL: a base the run doesn't offer (422) fell back to the default; the URL stops naming it.
  const askedBase = review.state.value?.base;
  useEffect(() => {
    const latest = review.state.peek();
    if (latest !== null && urlBaseStale(base, latest)) {
      router.navigate({ screen: 'review', runId, ...subject !== undefined ? { subject } : {}, ...output !== undefined ? { output } : {}, ...view !== undefined ? { view } : {} }, { replace: true });
    }
  }, [base, askedBase]);
  // One buddy per subject: it follows the PR or the step shown, and greets when it opens (once per
  // subject). It waits for the subject's list, so a subject the URL asked for is resolved first.
  const current = review.state.value;
  const shown = current?.shown === null || current?.shown === undefined || (current.shown.kind === 'pr' ? current.list : current.steps) === null
    ? null
    : subjectOf(current.shown);
  // The buddy reads a PR against the base its PRs are shown against.
  const shownBase = current?.list?.base.shown;
  useEffect(() => {
    if (shown !== null) {
      buddy.open(runId, shown, shownBase);
    }
  }, [runId, shown, shownBase]);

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
    ? <a class="sec" rel={rel} href={router.href(reviewLink(state, target, view))} title={shownName(state, target)}>{label}</a>
    : <span class="sec" aria-disabled="true">{label}</span>;
  const rows = state.steps === null ? [] : stepGroups(state.steps);
  // The phone's select: every subject, by its place in this list.
  const options: ReviewShown[] = [
    ...rows.flatMap(row => row.type === 'output' ? [{ kind: 'step' as const, path: row.path, output: row.output }] : []),
    ...(list?.prs ?? []).map(pr => prShown(pr.id)),
  ];
  const selected = options.findIndex(option => isShown(state, option));
  const stepOptions = options.filter(option => option.kind === 'step');
  return (
    <nav class="rvk" aria-label="Steps and PRs">
      <div class="rvkn">
        <span class="kd">{list === null ? 'PRs' : plural(list.prs.length, 'PR')}</span>
        <span class="sp" />
        {step(prev, '‹ prev', 'prev')}
        {step(next, 'next ›', 'next')}
      </div>
      <select aria-label="Subject" value={selected < 0 ? '' : String(selected)} onChange={e => router.navigate(reviewLink(state, options[Number((e.target as HTMLSelectElement).value)], view))}>
        {stepOptions.length > 0 && (
          <optgroup label="Steps">
            {stepOptions.map((option, i) => <option key={`s${i}`} value={String(i)}>{shownName(state, option)}</option>)}
          </optgroup>
        )}
        {groups.map(group => (
          <optgroup key={group.repo} label={group.repo}>
            {group.prs.map(pr => <option key={pr.id} data-pr={pr.id} value={String(options.findIndex(o => o.kind === 'pr' && o.pr === pr.id))}>{pr.repo} · {prName(pr, group.prs.length)}</option>)}
          </optgroup>
        ))}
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
        {groups.map(group => (
          <div key={group.repo}>
            <div class="rvkg">{group.repo}</div>
            {group.prs.map(pr => {
              const status = prState(pr);
              const by = madeBy(pr);
              const on = isShown(state, prShown(pr.id));
              const note = baseFallbackNote(pr);
              return (
                <a key={pr.id} class={`rvki${on ? ' on' : ''}`} data-pr={pr.id} href={router.href(reviewLink(state, prShown(pr.id), view))} aria-current={on ? 'page' : undefined}>
                  <span class="nm">{prName(pr, group.prs.length)}</span>
                  <span class="mx"><span class={`ck ${status.kind}`}>{status.label}</span><span>{prCounts(pr)}</span></span>
                  {by.length > 0 && <span class="by mono">{by.join(', ')}</span>}
                  {note !== undefined && <span class="bfn" title={`Shown against the run base: ${note}`}>{note}</span>}
                </a>
              );
            })}
          </div>
        ))}
      </div>
    </nav>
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
                href={router.href(reviewLink(state, target, view))}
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

/** dyffle's page in its sandbox, fed its PR's live events over the tab's one stream, on the topic of the base its path was made for. */
export function ViewerFrame({ runId, pr, base, title, src }: { readonly runId: string; readonly pr: string; readonly base: ReviewBase; readonly title: string; readonly src: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => viewerBridge.attach(runId, pr, base, () => frame.current?.contentWindow ?? null), [runId, pr, base]);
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
  const note = baseFallbackNote(pr);
  return (
    <div class="rvm">
      <div class="rvfh">
        <span class="ttl">{pr.repo} · {prName(pr, total)}</span>
        <span class="fnt mono">{pr.base} ← {pr.headBranch}</span>
        <span class="mx"><span class="ad">+{pr.additions}</span> <span class="de">−{pr.deletions}</span></span>
        {checks.kind !== 'ready' && <span class="fnt" title={checks.text}>{prState(pr).label}</span>}
        {note !== undefined && <span class="bfn" title={`This PR is shown against the run base: ${note}`}>{note}</span>}
        <span class="sp" />
        <BaseToggle state={state} pr={pr.id} view={view} />
        <div class="segb" role="group" aria-label="dyffle view">
          <a class={view === 'diff' ? 'on' : ''} href={router.href(reviewLink(state, prShown(pr.id), 'diff'))}>Diff view</a>
          <a class={view === 'classic' ? 'on' : ''} href={router.href(reviewLink(state, prShown(pr.id), 'classic'))}>Classic map</a>
        </div>
      </div>
      {pr.files === 0
        ? <Empty title={pr.partial ? 'No code yet' : 'No code changes'}>{noChangesReason(pr)}</Empty>
        : pr.viewer === undefined
          ? <Empty title="No dyffle view">The server has no dyffle page for this PR.</Empty>
          : (
            <ViewerFrame
              key={`${pr.id}:${view}:${pr.resolvedBase.asked}`}
              runId={state.runId}
              pr={pr.id}
              base={pr.resolvedBase.asked}
              title={`dyffle ${view === 'diff' ? 'diff view' : 'map'} of ${pr.repo} · ${prName(pr, total)}`}
              src={view === 'diff' ? pr.viewer.diff : pr.viewer.classic}
            />
          )}
    </div>
  );
}

/**
 * The run-wide review base toggle, only in a rerun's review that offers the parent base: "vs patch
 * branch" (or "vs parent run") and "vs <base ref>". Each option is a link that writes `base`, so the
 * pick survives a reload and every other review link keeps it.
 */
function BaseToggle({ state, pr, view }: { readonly state: ReviewState; readonly pr: string; readonly view: View }) {
  const list = state.list;
  if (list === null) {
    return null;
  }
  const options = baseToggle(list, Object.values(runView.state.value?.run.repos ?? {}).map(repo => repo.base));
  if (options === null) {
    return null;
  }
  return (
    <div class="segb" role="group" aria-label="Review base" data-base={list.base.shown}>
      {options.map(option => (
        <a
          key={option.base}
          class={option.on ? 'on' : ''}
          data-base={option.base}
          aria-current={option.on ? 'true' : undefined}
          href={router.href(reviewLink(state, prShown(pr), view, option.base))}
        >
          {option.label}
        </a>
      ))}
    </div>
  );
}
