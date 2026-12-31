import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { NodeView, RunReview } from '../../../contract/ui-api-contract';
import {
  cancelAction, displayRun, formatDuration, formatUsd, pauseAction, pauseTargetText, runName, runProgress,
} from '../../presentation/node-presentation';
import { plural, reviewButtonLabel, reviewSummary, summaryParts } from '../../presentation/review-presentation';
import { lastMessage, logTail, progressText, rerunFrom, runActions, runStepWarnings, stepFigures, stopPoint, transcriptTail } from '../../presentation/run-companion';
import type { StopPoint } from '../../presentation/run-companion';
import { api, router, runView } from '../../services';
import { pointOf } from '../../state/rerun-form';
import type { LiveNode, RunViewState } from '../../state/run-view-state';
import { now } from '../clock';
import { Glyph, PatchTag, Skeleton } from '../glyph';
import { useRunReview } from '../review-entry';
import { useResource } from '../use-resource';
import { isCancelled, markCancelled } from './cancelled';
import { foldsOf } from './folds';
import { PhoneScreen } from './phone-screen';
import { RunAbout } from './run-about';
import { Chevron, RunLabel, RunNameText, StatusBars } from './run-card';
import { RunSheet } from './run-sheet';
import { PhoneStep } from './step';
import { StepList } from './step-list';

/**
 * A run on a phone: the run itself, or with a `node` in the URL that step on a screen of its own.
 * The run stays open between the two. What is shown follows the URL only: unlike the desktop, the
 * node the run-view store follows is never written back into it, which would throw the user into a step.
 */
export function PhoneRun({ runId, node, tab }: { readonly runId: string; readonly node?: string | undefined; readonly tab?: string | undefined }) {
  useEffect(() => {
    runView.open(runId);
    return () => runView.close();
  }, [runId]);
  const state = runView.state.value;
  if (state === null || state.run.id !== runId) {
    return <Unopened runId={runId} />;
  }
  return node === undefined ? <RunPage state={state} /> : <PhoneStep state={state} path={node} tab={tab} folds={foldsOf(runId)} />;
}

function Unopened({ runId }: { readonly runId: string }) {
  const phase = runView.phase.value;
  const retry = (): void => runView.reload();
  return (
    <PhoneScreen title="Run" subtitle={<RunLabel id={runId} />} onRetry={retry}>
      {phase.kind === 'missing'
        ? <div class="p-empty"><b>No such run</b><p>There is no run <code>{runId}</code> in <code>runs/</code>.</p><a class="p-b" href={router.href({ screen: 'runs' })}>Back to Runs</a></div>
        : phase.kind === 'error'
          ? <div class="p-empty"><b>Can't open the run</b><p>{phase.message}</p><button type="button" class="p-b" onClick={retry}>Retry</button></div>
          : <Skeleton lines={8} />}
    </PhoneScreen>
  );
}

function RunPage({ state }: { readonly state: RunViewState }) {
  const { run, nodes } = state;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const review = useRunReview(run);
  // Accepted, and the step is still stopping: there is nothing left to pause.
  const cancelling = run.status === 'running' && isCancelled(run.id);
  const pause = cancelling ? { kind: 'none' } as const : pauseAction(run, state.pauseRequested, nodes, state.pauseAfter);
  const actions = runActions(run.status, pause);
  const point = pointOf(rerunFrom(run, nodes));
  const rerun = router.href({ screen: 'rerun', runId: run.id, from: point, mode: 'reforge' });
  const call = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async (force: boolean): Promise<void> => {
    await api.cancel(run.id, { force });
    markCancelled(run.id);
  };
  const reviewLink = (label: string, cls: string) => <a class={cls} href={router.href({ screen: 'review', runId: run.id })}>{label}</a>;
  const undo = <button type="button" class="p-lnk" disabled={busy} onClick={() => void call(() => api.pause(run.id, { cancel: true }))}>Undo</button>;
  return (
    <PhoneScreen
      title="Run"
      subtitle={run.pipeline}
      onRetry={() => runView.reload()}
      notice={problem === null ? undefined : <><span class="p-m">{problem}</span><button type="button" class="p-ib" aria-label="Dismiss" onClick={() => setProblem(null)}>✕</button></>}
      sheet={sheet && <RunSheet run={run} cancel={cancelAction(run, state.owned)} cancelling={cancelling} rerun={rerun} onCancel={force => void call(() => cancel(force))} onClose={() => setSheet(false)} />}
      actions={(
        <>
          {actions.main === 'review' && reviewLink(reviewButtonLabel(run.status, Object.keys(run.repos).length > 0, review === null ? null : reviewSummary(review)).replace(' ▸', ''), 'p-b go grow')}
          {actions.main === 'resume' && <button type="button" class="p-b go grow" disabled={busy} onClick={() => void call(() => api.resume(run.id))}>Resume</button>}
          {actions.main === 'reforge' && <a class="p-b go grow" href={rerun}>Reforge…</a>}
          {actions.next === 'review' && reviewLink('Review', 'p-b')}
          {(actions.next === 'pause' || actions.next === 'pause-now') && (
            <button type="button" class="p-b" disabled={busy} onClick={() => void call(() => api.pause(run.id))}>{actions.next === 'pause' ? 'Pause' : 'Pause now'}</button>
          )}
          <button type="button" class="p-b sq" aria-label="More actions" aria-haspopup="dialog" onClick={() => setSheet(true)}>⋯</button>
        </>
      )}
    >
      <Head state={state} />
      {cancelling && (
        <Strip tone="h"><span role="status">Cancelling… the current step is being stopped</span><br /><span class="mut">If it doesn't stop, ⋯ has Force cancel.</span></Strip>
      )}
      {pause.kind === 'pausing' && (
        <Strip tone="h" aside={undo}>Pausing after {pause.after === undefined ? 'the current step' : <span class="mono">{pause.after}</span>}<br /><span class="mut">The step finishes first.</span></Strip>
      )}
      {pause.kind === 'target' && (
        <Strip tone="h" aside={undo}>{pauseTargetText('')}<span class="mono">{pause.after}</span><br /><span class="mut">Chosen at launch. It pauses once that step has finished.</span></Strip>
      )}
      {pause.kind === 'resume' && (
        <Strip tone="h">Paused{pause.before !== undefined && <> before <span class="mono">{pause.before}</span></>}<br /><span class="mut">Resume picks up there, on the run's snapshot.</span></Strip>
      )}
      <Now state={state} />
      <Warnings state={state} />
      {review !== null && <ReviewStrip runId={run.id} review={review} />}
      <StepList state={state} folds={foldsOf(run.id)} />
      <RunAbout state={state} folds={foldsOf(run.id)} />
    </PhoneScreen>
  );
}

/** A line of news in the page: a pending pause, warnings, the review. With `href` the whole of it is a link. */
function Strip({ tone = '', href, aside, children }: { readonly tone?: 'h' | 'w' | ''; readonly href?: string; readonly aside?: ComponentChildren; readonly children: ComponentChildren }) {
  const body = <><div class="p-m">{children}</div>{aside}{href !== undefined && <Chevron />}</>;
  return href === undefined ? <div class={`p-strip ${tone}`}>{body}</div> : <a class={`p-strip ${tone}`} href={href}>{body}</a>;
}

function Head({ state }: { readonly state: RunViewState }) {
  const { run, nodes } = state;
  const display = displayRun(run, { owned: state.owned, lastEventAt: state.lastEventAt, now: now.value });
  const duration = run.status === 'running' ? now.value - Date.parse(run.startedAt) : run.durationMs;
  return (
    <>
      <div class="p-hd">
        <div class="p-st">
          <Glyph display={display} mark={false} /><span class="p-word">{display.word}</span>
          <span class="p-figs">{[formatDuration(duration), formatUsd(run.costUsd)].filter(Boolean).join(' · ')}</span>
        </div>
        <div class="p-r1"><RunNameText id={run.id} /></div>
        {run.parent !== undefined && (
          <div class="p-mt">
            {run.mode === 'patch' ? <PatchTag /> : <span class="ptag">reforged</span>}
            <span>from <span class="mono">{run.from ?? 'the start'}</span> of <span class="mono">{runName(run.parent).tag ?? run.parent}</span></span>
          </div>
        )}
        <StatusBars nodes={nodes} />
        <div class="p-mt">{progressText(run, nodes)}</div>
      </div>
      {display.status === 'stale' && <Strip tone="w"><b>No events for 20 min</b><br /><span class="mut">Started from a terminal. It may have died; look there.</span></Strip>}
    </>
  );
}

/** The one thing to know first: the step the run is on and what its agent last said, or where it stopped and why. */
function Now({ state }: { readonly state: RunViewState }) {
  const { run, nodes } = state;
  const step = (node: string, tab?: string): string => router.href({ screen: 'run', runId: run.id, node, ...tab !== undefined ? { tab } : {} });
  if (run.status === 'failed') {
    const stop = stopPoint(run, nodes);
    if (displayRun(run).status === 'cancelled') {
      const said = <>The run was cancelled{stop !== undefined && <> {stop.target === undefined ? 'before' : 'during'} <span class="mono">{stop.node.label}</span></>}.<div class="mut">Commits made so far are kept.</div></>;
      return stop?.target === undefined ? <div class="p-card bad">{said}</div> : <a class="p-card bad" href={step(stop.node.path)}>{said}</a>;
    }
    return stop?.target === undefined
      ? <div class="p-card bad"><div class="p-mt">Failed</div><p class="p-err">{run.error ?? 'The run failed.'}</p></div>
      : <FailedStep state={state} stop={stop} href={step(stop.node.path, stop.target.tab)} />;
  }
  const { current } = runProgress(nodes);
  if (run.status !== 'running' || current === undefined) {
    return null;
  }
  const message = lastMessage(state.live[current.path] ?? []);
  return (
    <a class="p-card hot" href={step(current.path)}>
      <div class="p-mt"><span>Now</span>{stepFigures(current, now.value).map(figure => <span key={figure}>{figure}</span>)}</div>
      <div class="p-r1"><span class="p-nm p-em">{current.label}</span><Chevron /></div>
      {message !== undefined && <p class="p-say">{message}</p>}
    </a>
  );
}

/** The step that failed, its error and the end of its log. The whole of both is on the step's screen. */
function FailedStep({ state, stop, href }: { readonly state: RunViewState; readonly stop: StopPoint; readonly href: string }) {
  const { node } = stop;
  const tail = useResource(`crack:${state.run.id}:${node.path}:${node.finishedAt ?? ''}`, () => endOfLog(state.run.id, node));
  return (
    <a class="p-card bad" href={href}>
      <div class="p-mt"><span>Failed step</span>{node.durationMs !== undefined && <span>{formatDuration(node.durationMs)}</span>}</div>
      <div class="p-r1"><span class="p-nm">{node.label}</span><Chevron /></div>
      <p class="p-err">{node.error ?? state.run.error ?? 'The step failed.'}</p>
      {tail.kind === 'ready' && tail.value.length > 0 && <div class="p-tail">{tail.value.map((line, i) => <div key={i}>{line}</div>)}</div>}
      <div class="p-more">{node.kind === 'command' ? 'Open the full log' : 'Open the transcript'}</div>
    </a>
  );
}

/** What a failed step last wrote: a command's stderr, else its stdout; an agent's last transcript lines. Nothing when that is too large to show. */
async function endOfLog(runId: string, node: NodeView): Promise<readonly string[]> {
  if (node.kind === 'agent') {
    const transcript = await api.readTranscript(runId, node.path);
    return 'tooLarge' in transcript ? [] : transcriptTail(transcript);
  }
  const stderr = await api.readLog(runId, node.path, 'stderr');
  const errors = logTail(stderr.text ?? '');
  return errors.length > 0 || stderr.tooLarge !== undefined ? errors : logTail((await api.readLog(runId, node.path, 'stdout')).text ?? '');
}

function Warnings({ state }: { readonly state: RunViewState }) {
  const warnings = runStepWarnings<LiveNode>(state.nodes);
  const [first] = warnings;
  if (first === undefined) {
    return null;
  }
  return (
    <Strip tone="w" href={router.href({ screen: 'run', runId: state.run.id, node: first.node.path })}>
      <b>⚠ {plural(warnings.length, 'step warning')}</b>
      <div class="p-say"><span class="mono">{first.node.label}</span>: {first.message}</div>
    </Strip>
  );
}

function ReviewStrip({ runId, review }: { readonly runId: string; readonly review: RunReview }) {
  const [first = '', ...rest] = summaryParts(reviewSummary(review));
  return <Strip href={router.href({ screen: 'review', runId })}><b>{first.charAt(0).toUpperCase()}{first.slice(1)}</b>{rest.map(part => ` · ${part}`)}</Strip>;
}
