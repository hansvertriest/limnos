import { useCallback, useEffect, useState } from 'preact/hooks';
import type { PrReview, PrSummary, ReviewFile, ReviewHunk, ReviewSymbol } from '../../contract/ui-api-contract';
import { displayNode, displayRun, shortSha } from '../presentation/node-presentation';
import {
  GROUPINGS, changeGroups, checksView, findingView, noChangesReason, repoFindingView, statusLetter, stepLabel, symbolMark, symbolOrder,
  plural, symbolWhere,
} from '../presentation/review-presentation';
import type { ChangeGroup, FindingView } from '../presentation/review-presentation';
import type { Route } from '../router/ui-router';
import { api, buddy, review, router, runView } from '../services';
import { rerunGate } from '../state/fix-rerun';
import { isViewed } from '../state/review-reducer';
import type { PinnedLine, ReviewState } from '../state/review-state';
import { BuddyOverlay } from './buddy-overlay';
import { now } from './clock';
import { FixRerunPanel } from './fix-rerun-panel';
import { Empty, Glyph, Pill, Skeleton } from './glyph';
import { OfflineBanner } from './offline-banner';

type Selection = { readonly repo?: string | undefined; readonly file?: string | undefined; readonly sym?: string | undefined };

/** Where a click in the review goes: the same screen with another repo, file or symbol. */
function to(runId: string, selection: Selection): Route {
  return {
    screen: 'review',
    runId,
    ...selection.repo !== undefined ? { repo: selection.repo } : {},
    ...selection.file !== undefined ? { file: selection.file } : {},
    ...selection.sym !== undefined ? { sym: selection.sym } : {},
  };
}

/** The review of a run: one tab per PR (repo), the change list, and the selected file or symbol with its diff. */
export function ReviewScreen({ runId, repo, file, sym }: { readonly runId: string } & Selection) {
  useEffect(() => {
    review.open(runId, { ...repo !== undefined ? { repo } : {}, ...file !== undefined ? { file } : {}, ...sym !== undefined ? { sym } : {} });
    runView.open(runId);
    // Opened once per run; the effect below keeps the URL and the store in step.
  }, [runId]);
  useEffect(() => () => {
    review.close();
    runView.close();
    buddy.close();
  }, []);
  // One buddy per PR: it follows the PR shown, and greets when it opens (once per PR).
  const shownRepo = review.state.value?.list !== null ? review.state.value?.selection.repo ?? null : null;
  useEffect(() => {
    if (shownRepo !== null) {
      buddy.open(runId, shownRepo);
    }
  }, [runId, shownRepo]);
  // URL → store: a link, back/forward or a click.
  useEffect(() => {
    review.select({ ...repo !== undefined ? { repo } : {}, file: file ?? null, symbol: sym ?? null });
  }, [repo, file, sym]);

  const state = review.state.value;
  const online = api.online.value;
  if (state === null || (state.list === null && state.listError === null)) {
    return <><ReviewHead runId={runId} state={null} /><div class="rvx"><div class="rvl"><Skeleton lines={8} full /></div><div class="rvp"><Skeleton lines={6} full /></div></div></>;
  }
  if (state.listError?.missing === true) {
    return <Empty title="No such run">There is no run <code>{runId}</code> in <code>runs/</code>. <a class="lnk" href={router.href({ screen: 'runs' })}>Back to runs</a></Empty>;
  }
  if (state.list === null) {
    return online
      ? <div class="ban"><i class="g F" /><span>Couldn't load the review of <code>{runId}</code>: {state.listError?.message}</span><span class="sp" /><button class="sec" onClick={() => review.reload()}>Retry</button></div>
      : <OfflineBanner onRetry={() => review.reload()} />;
  }
  if (state.list.prs.length === 0) {
    return <><ReviewHead runId={runId} state={state} /><Empty title="No repos">This run has no repos, so there is no code to review.</Empty></>;
  }
  return (
    <>
      {!online && <OfflineBanner onRetry={() => review.reload()} />}
      <ReviewHead runId={runId} state={state} />
      <PrTabs state={state} />
      <PrBody state={state} />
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
        <a href={router.href({ screen: 'run', runId })} class="mono">{runId}</a> ›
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
 * Offered only once the whole fix list has been shown: on when the run has ended, the review is done
 * (`buddy.done`) and there is a fix. Before the review is done it opens the Fixes tab, with Finish
 * review, instead of the rerun.
 */
function RerunWithFixes({ runId }: { readonly runId: string }) {
  const [open, setOpen] = useState(false);
  const fixes = buddy.fixes.value;
  const done = buddy.done.value;
  const repo = buddy.state.value?.repo;
  // The rerun carries every PR's fixes: once this review is done, count them all.
  const [runCount, setRunCount] = useState<number | null>(null);
  useEffect(() => {
    setRunCount(null);
    if (!done) {
      return;
    }
    let live = true;
    api.getRunFixes(runId).then(all => {
      if (live) {
        setRunCount(all.repos.reduce((sum, r) => sum + r.fixes.length, 0));
      }
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [runId, repo, done, fixes.length]);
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
    unfinished: 'Finish the review first: this shows the whole fix list.',
    empty: 'No PR of this run has fixes: nothing to rerun with.',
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
        disabled={gate === 'running' || gate === 'empty' || repo === undefined}
        data-review-done={done ? 'true' : 'false'}
        title={title}
        onClick={press}
      >
        Rerun with {count === 0 ? 'fixes' : plural(count, 'fix', 'fixes')}{gate === 'ready' ? ' ▸' : ''}
      </button>
      {open && repo !== undefined && <FixRerunPanel runId={runId} repo={repo} onClose={close} />}
    </>
  );
}

function PrTabs({ state }: { readonly state: ReviewState }) {
  const prs = state.list?.prs ?? [];
  return (
    <div class="tabs prts">
      {prs.map(pr => {
        const load = state.prs[pr.repo];
        const unviewed = load?.kind === 'ready' && load.review.files.some(file => !isViewed(state, pr.repo, file));
        return (
          <a key={pr.repo} class={`tab prt${state.selection.repo === pr.repo ? ' on' : ''}`} href={router.href(to(state.runId, { repo: pr.repo }))} style={{ textDecoration: 'none' }}>
            {unviewed && <i class="vdot" title="Files not viewed yet" />}
            {pr.repo}
            <span class="kd">{prCounts(pr)}</span>
          </a>
        );
      })}
    </div>
  );
}

function prCounts(pr: PrSummary): string {
  if (pr.files === 0) {
    return 'no changes';
  }
  if (pr.counts === undefined) {
    return `${pr.files} files +${pr.additions} −${pr.deletions}`;
  }
  const symbols = pr.counts.symbols.added + pr.counts.symbols.modified + pr.counts.symbols.removed;
  return `${symbols} symbols${pr.counts.needsLook > 0 ? ` · ${pr.counts.needsLook} ⚠` : ''}`;
}

function PrBody({ state }: { readonly state: ReviewState }) {
  const repo = state.selection.repo;
  const summary = state.list?.prs.find(pr => pr.repo === repo);
  const load = repo === null ? undefined : state.prs[repo];
  if (summary === undefined) {
    return null;
  }
  if (summary.files === 0) {
    return <NoChanges state={state} summary={summary} />;
  }
  const checks = checksView(summary.repo, summary.checks);
  const strip = checks.kind === 'ready' ? null : (
    <div class={`ixs${checks.kind === 'indexing' ? ' on' : ''}`}>
      <span>{checks.text}</span>
      {checks.kind === 'indexing' && <div class="ixb"><i style={{ width: `${Math.round((checks.fraction ?? 0.04) * 100)}%` }} class={checks.fraction === undefined ? 'ind' : ''} /></div>}
    </div>
  );
  if (load === undefined || load.kind === 'loading') {
    return <>{strip}<div class="rvx"><div class="rvl"><Skeleton lines={8} full /></div><div class="rvp"><Skeleton lines={6} full /></div></div></>;
  }
  if (load.kind === 'error') {
    return <div class="ban"><i class="g F" /><span>Couldn't load the {summary.repo} PR: {load.message}</span><span class="sp" /><button class="sec" onClick={() => review.reload()}>Retry</button></div>;
  }
  const pr = load.review;
  const groups = changeGroups(pr, state.grouping);
  const picked = state.selection.file !== null || state.pane === 'checks';
  return (
    <>
      {strip}
      <div class={`rvx${picked ? ' pick' : ''}`}>
        <ChangeList state={state} pr={pr} groups={groups} />
        <div class="rvp">
          {state.pane === 'checks' ? <ChecksPane state={state} pr={pr} /> : <Pane state={state} pr={pr} groups={groups} />}
        </div>
      </div>
    </>
  );
}

function NoChanges({ state, summary }: { readonly state: ReviewState; readonly summary: PrSummary }) {
  const nodes = (runView.state.value?.nodes ?? []).filter(node => node.kind !== 'stack');
  return (
    <div class="dc">
      <Empty title={summary.partial ? 'No code yet' : 'No code changes'}>{noChangesReason(summary)}</Empty>
      {nodes.length > 0 && (
        <div class="rvn">
          <div class="tsh"><span>Steps that ran</span><span>commit in {summary.repo}</span></div>
          {nodes.map(node => (
            <a key={node.path} class="trow" href={router.href({ screen: 'run', runId: state.runId, node: node.path })} style={{ textDecoration: 'none' }}>
              <Glyph display={displayNode(node)} />
              <span class="nm mono">{node.label}</span>
              <span class="mx">{node.commits[summary.repo] !== undefined ? shortSha(node.commits[summary.repo]) : 'none'}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function ChangeList({ state, pr, groups }: { readonly state: ReviewState; readonly pr: PrReview; readonly groups: readonly ChangeGroup[] }) {
  const repo = pr.summary.repo;
  const plain = pr.summary.checks.status !== 'ready';
  const viewed = pr.files.filter(file => isViewed(state, repo, file)).length;
  return (
    <div class="rvl">
      <div class="rvh">
        <div class="segb">
          <button class={state.pane === 'changes' ? 'on' : ''} onClick={() => review.setPane('changes')}>Changes</button>
          <button class={state.pane === 'checks' ? 'on' : ''} onClick={() => review.setPane('checks')} disabled={plain} title={plain ? 'Checks need dyffle' : ''}>
            Checks{pr.summary.counts !== undefined && pr.summary.counts.needsLook > 0 ? ` · ${pr.summary.counts.needsLook}` : ''}
          </button>
        </div>
        <span class="sp" />
        <div class="segb">
          {GROUPINGS.map(g => (
            <button key={g.id} class={state.grouping === g.id ? 'on' : ''} disabled={g.id === 'map' && plain} onClick={() => review.setGrouping(g.id)}>{g.label}</button>
          ))}
        </div>
      </div>
      <div class="rvc fnt">{pr.files.length} files · {viewed} viewed · +{pr.summary.additions} −{pr.summary.deletions} · {pr.summary.base} ← <span class="mono">{pr.summary.headBranch}</span></div>
      {groups.map(group => (
        <div key={group.key}>
          {group.title !== '' && (
            <div class="rvg">
              <span class="mono">{group.title}</span>
              {group.subtitle !== undefined && <span class="kd">{group.subtitle}</span>}
              <span class="sp" />
              {group.step !== undefined && <a class="kd lnk" href={router.href({ screen: 'run', runId: state.runId, node: group.step })}>open step</a>}
            </div>
          )}
          {group.files.map(entry => (
            <div key={entry.file.path}>
              <FileRow state={state} file={entry.file} />
              {entry.symbols.map(symbol => <SymbolRow key={symbol.id} state={state} symbol={symbol} />)}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function FileRow({ state, file }: { readonly state: ReviewState; readonly file: ReviewFile }) {
  const repo = state.selection.repo ?? '';
  const slash = file.path.lastIndexOf('/');
  const selected = state.pane === 'changes' && state.selection.file === file.path && state.selection.symbol === null;
  const warn = file.symbols.some(symbol => symbolMark(symbol) === 'warn');
  return (
    <a class={`rvf${selected ? ' sel' : ''}`} href={router.href(to(state.runId, { repo, file: file.path }))} onClick={() => review.setPane('changes')}>
      <i class={isViewed(state, repo, file) ? 'vdot off' : 'vdot'} title={isViewed(state, repo, file) ? 'Viewed' : 'Not viewed yet'} />
      <span class={`sl ${file.status}`}>{statusLetter(file.status)}</span>
      <span class="nm mono">{slash >= 0 && <span class="fnt">{file.path.slice(0, slash + 1)}</span>}{file.path.slice(slash + 1)}</span>
      {warn && <span class="wm">⚠</span>}
      <span class="mx"><span class="ad">+{file.additions}</span><span class="de">−{file.deletions}</span></span>
    </a>
  );
}

function SymbolRow({ state, symbol }: { readonly state: ReviewState; readonly symbol: ReviewSymbol }) {
  const mark = symbolMark(symbol);
  const selected = state.pane === 'changes' && state.selection.symbol === symbol.id;
  return (
    <a class={`rvs${selected ? ' sel' : ''}${symbol.parent !== undefined ? ' mem' : ''}`} href={router.href(to(state.runId, { repo: state.selection.repo ?? '', sym: symbol.id }))} onClick={() => review.setPane('changes')}>
      <span class={`sl ${symbol.status}`}>{statusLetter(symbol.status)}</span>
      <span class="nm mono">{symbol.name}</span>
      {mark === 'warn' && <span class="wm" title="Needs a look">⚠</span>}
      {mark === 'untested' && <span class="kd" title="No test reaches this change">untested</span>}
    </a>
  );
}

/** The right pane: the selected symbol, else the selected file, else the PR's overview. */
function Pane({ state, pr, groups }: { readonly state: ReviewState; readonly pr: PrReview; readonly groups: readonly ChangeGroup[] }) {
  const file = pr.files.find(f => f.path === state.selection.file);
  const symbol = file?.symbols.find(s => s.id === state.selection.symbol);
  if (file === undefined) {
    return <Overview state={state} pr={pr} />;
  }
  return symbol !== undefined
    ? <SymbolPane state={state} pr={pr} file={file} symbol={symbol} order={symbolOrder(groups)} />
    : <FilePane state={state} pr={pr} file={file} />;
}

function BackToList({ state }: { readonly state: ReviewState }) {
  return <a class="rvback" href={router.href(to(state.runId, { repo: state.selection.repo ?? '' }))} onClick={() => review.setPane('changes')}>‹ Review</a>;
}

function Overview({ state, pr }: { readonly state: ReviewState; readonly pr: PrReview }) {
  return (
    <div class="dc">
      <div class="dpath">{pr.summary.repo}: {pr.summary.base} ← {pr.summary.headBranch}</div>
      <p class="mut" style={{ fontSize: '12px' }}>
        {pr.summary.commits} commits by {pr.steps.length} steps, {pr.files.length} files. Pick a file or symbol on the left; a file's dot goes away once you mark it viewed.
      </p>
      <div class="tsh" style={{ padding: '8px 0' }}><span>Commits</span><span>made by</span></div>
      {pr.commits.map(commit => (
        <div key={commit.sha} class="rvcm">
          <span class="mono fnt">{shortSha(commit.sha)}</span>
          <span class="nm">{commit.subject}</span>
          {commit.step !== null
            ? <a class="mono lnk kd" href={router.href({ screen: 'run', runId: state.runId, node: commit.step })}>{stepLabel(pr, commit.step)}</a>
            : <span class="kd">no step</span>}
        </div>
      ))}
    </div>
  );
}

function ViewedBox({ state, file }: { readonly state: ReviewState; readonly file: ReviewFile }) {
  const repo = state.selection.repo ?? '';
  const viewed = isViewed(state, repo, file);
  return (
    <label class="vbox">
      <input type="checkbox" checked={viewed} onChange={e => review.setViewed(repo, file, (e.target as HTMLInputElement).checked)} />
      Viewed
    </label>
  );
}

function MadeBy({ state, pr, steps }: { readonly state: ReviewState; readonly pr: PrReview; readonly steps: readonly string[] }) {
  if (steps.length === 0) {
    return <div class="mby fnt">made by no step the run recorded</div>;
  }
  return (
    <div class="mby">
      made by{' '}
      {steps.map((path, i) => (
        <span key={path}>
          {i > 0 && ', '}
          <span class="mono">{stepLabel(pr, path)}</span> · <a class="lnk" href={router.href({ screen: 'run', runId: state.runId, node: path })}>open step</a>
        </span>
      ))}
    </div>
  );
}

function FilePane({ state, pr, file }: { readonly state: ReviewState; readonly pr: PrReview; readonly file: ReviewFile }) {
  return (
    <div class="dc">
      <BackToList state={state} />
      <div class="rvt">
        <span class={`sl ${file.status}`}>{statusLetter(file.status)}</span>
        <span class="dpath">{file.path}</span>
        <span class="mx"><span class="ad">+{file.additions}</span><span class="de">−{file.deletions}</span></span>
        <span class="sp" />
        <ViewedBox state={state} file={file} />
      </div>
      {file.oldPath !== undefined && <div class="fnt mono" style={{ fontSize: '11px' }}>renamed from {file.oldPath}</div>}
      <MadeBy state={state} pr={pr} steps={file.steps} />
      {file.symbols.length > 0 && (
        <div class="rvsy">
          {file.symbols.map(symbol => (
            <a key={symbol.id} class="fch mono" href={router.href(to(state.runId, { repo: state.selection.repo ?? '', sym: symbol.id }))} style={{ textDecoration: 'none', paddingRight: '7px' }}>
              {statusLetter(symbol.status)} {symbol.name}{symbolMark(symbol) === 'warn' ? ' ⚠' : ''}
            </a>
          ))}
        </div>
      )}
      {file.binary
        ? <Empty>A binary file: no diff to show.</Empty>
        : <Diff hunks={file.hunks} state={state} file={file.path} />}
    </div>
  );
}

function SymbolPane({ state, pr, file, symbol, order }: {
  readonly state: ReviewState;
  readonly pr: PrReview;
  readonly file: ReviewFile;
  readonly symbol: ReviewSymbol;
  readonly order: readonly ReviewSymbol[];
}) {
  const index = order.findIndex(s => s.id === symbol.id);
  const prev = index > 0 ? order[index - 1] : undefined;
  const next = index >= 0 ? order[index + 1] : undefined;
  const repo = state.selection.repo ?? '';
  return (
    <div class="dc">
      <div class="rvnav">
        <BackToList state={state} />
        <span class="sp" />
        {index >= 0 && <span class="fnt mono">{index + 1}/{order.length}</span>}
        {prev !== undefined && <a class="sec" href={router.href(to(state.runId, { repo, sym: prev.id }))} style={{ textDecoration: 'none' }}>‹ prev</a>}
        {next !== undefined && <a class="sec" href={router.href(to(state.runId, { repo, sym: next.id }))} style={{ textDecoration: 'none' }}>next ›</a>}
      </div>
      <div class="rvt">
        <span class={`sl ${symbol.status}`}>{statusLetter(symbol.status)}</span>
        <span class="dpath">{symbol.name}</span>
        <span class="kd">{symbol.kind}</span>
        <span class="sp" />
        <ViewedBox state={state} file={file} />
      </div>
      <div class="fnt mono" style={{ fontSize: '11px' }}>
        <a href={router.href(to(state.runId, { repo, file: file.path }))}>{symbolWhere(symbol)}</a>
        {symbol.route !== undefined && <> · serves {symbol.route}</>}
        {' '}· module {symbol.module}
      </div>
      <MadeBy state={state} pr={pr} steps={symbol.steps} />
      {symbol.findings.length > 0 && (
        <div class="fds">
          {symbol.findings.map((finding, i) => <Finding key={i} view={findingView(finding)} />)}
        </div>
      )}
      {symbol.hunks.length > 0
        ? <Diff hunks={symbol.hunks} state={state} file={file.path} symbol={symbol.id} />
        : <Empty>No diff lines of its own: the change is in its members.</Empty>}
    </div>
  );
}

/** A finding with its "ask buddy" button: opens the buddy with the finding as the context of the next message. */
function Finding({ view }: { readonly view: FindingView }) {
  return (
    <div class={`fd ${view.tone}`}>
      <span class="fl">{view.label}</span>
      <span class="ft">
        {view.text}
        {view.refs.length > 0 && <span class="fnt mono"> · {view.refs.map(ref => `${ref.name}${ref.line !== undefined ? ` (${ref.file.split('/').at(-1) ?? ref.file}:${ref.line})` : ''}`).join(', ')}</span>}
      </span>
      <button class="ask" onClick={() => buddy.ask(findingQuestion(view))} title="Ask the Review Buddy about this">ask buddy</button>
    </div>
  );
}

/** A finding in words, as the buddy gets it with the next message. */
function findingQuestion(view: FindingView): string {
  const refs = view.refs.map(ref => `${ref.name}${ref.line !== undefined ? ` (${ref.file}:${ref.line})` : ''}`).join(', ');
  return `${view.label}: ${view.text}${refs !== '' ? ` (${refs})` : ''}`;
}

/** A diff slice; clicking a line pins it as the context of the next question to the buddy. */
function Diff({ hunks, state, file, symbol }: { readonly hunks: readonly ReviewHunk[]; readonly state: ReviewState; readonly file: string; readonly symbol?: string }) {
  const repo = state.selection.repo ?? '';
  const pinned = state.selection.line;
  return (
    <div class="df">
      {pinned !== null && (
        <div class="pin">
          <span>Pinned {pinned.side === 'o' ? 'old' : 'new'} line <b class="mono">{pinned.line}</b> as context</span>
          <span class="sp" />
          <button class="ask" onClick={() => buddy.ask()} title="Ask the Review Buddy about this line">ask buddy</button>
          <button class="kd" onClick={() => review.pinLine(null)}>unpin</button>
        </div>
      )}
      {hunks.map((hunk, h) => (
        <div key={h} class="hk">
          <div class="hh mono">{hunk.header}</div>
          {hunk.lines.map((line, i) => {
            const side = line.t === '-' ? 'o' : 'n';
            const number = side === 'o' ? line.o : line.n;
            const on = pinned !== null && number !== undefined && pinned.side === side && pinned.line === number && pinned.file === file;
            const pin = (): void => {
              if (number === undefined) {
                return;
              }
              const next: PinnedLine = { repo, file, ...symbol !== undefined ? { symbol } : {}, side, line: number, t: line.t, text: line.text, steps: hunk.steps };
              review.pinLine(on ? null : next);
            };
            return (
              <div key={i} class={`dl${line.t === '+' ? ' a' : line.t === '-' ? ' d' : ''}${on ? ' on' : ''}`} onClick={pin}>
                <span class="ln">{line.o ?? ''}</span>
                <span class="ln">{line.n ?? ''}</span>
                <span class="sg">{line.t}</span>
                <span class="tx">{line.text}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function ChecksPane({ state, pr }: { readonly state: ReviewState; readonly pr: PrReview }) {
  const counts = pr.summary.counts;
  const flagged = pr.files.flatMap(file => file.symbols.filter(symbol => symbolMark(symbol) !== null));
  const repo = state.selection.repo ?? '';
  return (
    <div class="dc">
      <BackToList state={state} />
      <div class="dpath">Checks: {repo}</div>
      {counts !== undefined && (
        <div class="kv" style={{ margin: '12px 0' }}>
          <span>symbols</span><span>{counts.symbols.added} added · {counts.symbols.modified} modified · {counts.symbols.removed} removed</span>
          <span>broken references</span><span>{counts.brokenReferences}</span>
          <span>signature changes</span><span>{counts.signatureChanges} with callers outside the run</span>
          <span>module dependencies</span><span>{counts.moduleDependencies} new (cycles included)</span>
          <span>affected routes</span><span>{counts.affectedRoutes}</span>
          <span>untested</span><span>{counts.untested} changed symbols no test reaches</span>
        </div>
      )}
      <div class="tsh" style={{ padding: '8px 0' }}><span>Repo findings</span></div>
      {pr.findings.length === 0
        ? <div class="fnt" style={{ fontSize: '12px' }}>No new module dependencies or cycles.</div>
        : <div class="fds">{pr.findings.map((finding, i) => <Finding key={i} view={repoFindingView(finding)} />)}</div>}
      <div class="tsh" style={{ padding: '14px 0 8px' }}><span>Symbols to look at</span></div>
      {flagged.length === 0 && <div class="fnt" style={{ fontSize: '12px' }}>Nothing flagged.</div>}
      {flagged.map(symbol => (
        <a key={symbol.id} class="rvs" href={router.href(to(state.runId, { repo, sym: symbol.id }))} onClick={() => review.setPane('changes')}>
          <span class={`sl ${symbol.status}`}>{statusLetter(symbol.status)}</span>
          <span class="nm mono">{symbol.name}</span>
          <span class="kd">{symbol.findings.filter(f => f.severity === 'warn').map(f => findingView(f).label).join(', ')}</span>
        </a>
      ))}
    </div>
  );
}

