import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type { RunSummary, RunView } from '../../../contract/ui-api-contract';
import {
  crackTarget, displayNode, displayRun, displaySummary, formatDuration, formatUsd, formatWhen, lastActivity, pauseTargetText, runName, runProgress,
} from '../../presentation/node-presentation';
import { plural } from '../../presentation/review-presentation';
import { router, runsList } from '../../services';
import { now } from '../clock';
import { Glyph, PatchTag, WarnMark } from '../glyph';

/**
 * One run on the Forge and in Runs, the whole of it a link to the run. A running or paused run is a
 * card with its progress; an ended one is a row: a forged run with its Review, a cracked one with
 * the step that failed and why.
 */
export function RunCard({ run }: { readonly run: RunSummary }) {
  switch (run.status) {
    case 'running':
      return <LiveCard run={run} />;
    case 'paused':
      return <PausedCard run={run} />;
    case 'failed':
      return <CrackedRow run={run} />;
    case 'succeeded':
      return <ForgedRow run={run} />;
  }
}

/** A run's name and its quiet 3-character tag, on as many lines as it needs. */
export function RunNameText({ id }: { readonly id: string }) {
  const { name, tag, full } = runName(id);
  return <span class="p-nm">{name}{tag !== undefined && name !== full && <> <i>{tag}</i></>}</span>;
}

/** A run as the second line of an opened screen: its name and quiet tag. */
export function RunLabel({ id }: { readonly id: string }) {
  const { name, tag, full } = runName(id);
  return <>{name}{tag !== undefined && name !== full && ` ${tag}`}</>;
}

function LiveCard({ run }: { readonly run: RunSummary }) {
  const view = runsList.live.value[run.id];
  const display = view === undefined
    ? displaySummary(run, run.mode)
    : displayRun(view.run, { owned: view.owned, lastEventAt: lastActivity(view.run, view.nodes), now: now.value });
  const { current } = runProgress(view?.nodes ?? []);
  const pausing = run.pauseRequested === true || view?.pauseRequested === true;
  const target = pausing ? undefined : view?.pauseAfter ?? run.pauseAfter;
  return (
    <a class="p-card hot" href={router.href({ screen: 'run', runId: run.id })}>
      <div class="p-r1"><Glyph display={display} mark={false} /><RunNameText id={run.id} /><Chevron /></div>
      <div class="p-under">
        <Meta run={run}>
          {display.status === 'stale' && <span>stale, no events for 20 min</span>}
          {pausing && <span class="p-em">pausing after this step</span>}
          {target !== undefined && <span class="p-em">{pauseTargetText('')}<span class="mono">{target}</span></span>}
        </Meta>
        <StatusBars nodes={view?.nodes ?? []} />
        {current !== undefined && <div class="p-step mono">▸ {current.label}</div>}
        <Figures run={run} view={view} />
      </div>
    </a>
  );
}

function PausedCard({ run }: { readonly run: RunSummary }) {
  const card = useRef<HTMLAnchorElement>(null);
  const view = useDetail(run, card);
  const before = view?.nodes.find(node => node.path === run.pausedBefore)?.label ?? run.pausedBefore;
  return (
    <a class="p-card" ref={card} href={router.href({ screen: 'run', runId: run.id })}>
      <div class="p-r1"><Glyph display={displaySummary(run, run.mode)} mark={false} /><RunNameText id={run.id} /><Chevron /></div>
      <div class="p-under">
        <Meta run={run} />
        <StatusBars nodes={view?.nodes ?? []} />
        <div class="p-mt p-em"><span>Paused{before !== undefined && <> before <span class="mono">{before}</span></>}</span></div>
        <Figures run={run} view={view} />
      </div>
    </a>
  );
}

/** Its summary has no step and no error, so the run is read once, when the row scrolls into view. Until then it just failed. */
function CrackedRow({ run }: { readonly run: RunSummary }) {
  const row = useRef<HTMLAnchorElement>(null);
  const view = useDetail(run, row);
  const display = view === undefined ? displaySummary(run, run.mode) : displayRun(view.run);
  const target = view === undefined ? undefined : crackTarget(view.nodes);
  const node = view?.nodes.find(candidate => candidate.path === target?.node);
  const why = display.status === 'cancelled' ? 'cancelled' : node?.error ?? view?.run.error ?? 'failed';
  return (
    <a class="p-row tall" ref={row} href={router.href({ screen: 'run', runId: run.id })}>
      <Glyph display={display} mark={false} />
      <div class="p-m">
        <div class="p-r1"><RunNameText id={run.id} /><span class="p-when">{formatWhen(run.startedAt, now.value)}</span></div>
        <div class="p-why">{node !== undefined && <><span class="mono">{node.label}</span> </>}{why}</div>
        <Meta run={run}><span>{formatDuration(run.durationMs)}</span><span>{formatUsd(run.costUsd)}</span></Meta>
      </div>
      <Chevron />
    </a>
  );
}

function ForgedRow({ run }: { readonly run: RunSummary }) {
  return (
    <div class="p-row tall forged">
      <Glyph display={displaySummary(run, run.mode)} mark={false} />
      <a class="p-m" href={router.href({ screen: 'run', runId: run.id })}>
        <RunNameText id={run.id} />
        <Meta run={run}><span>{formatWhen(run.startedAt, now.value)}</span><span>{formatDuration(run.durationMs)}</span><span>{formatUsd(run.costUsd)}</span></Meta>
      </a>
      <a class="p-b" href={router.href({ screen: 'review', runId: run.id })}>Review</a>
    </div>
  );
}

/** The quiet line under a name: the pipeline, how the run came about, its step warnings and what the card adds. */
function Meta({ run, children }: { readonly run: RunSummary; readonly children?: ComponentChildren }) {
  return (
    <div class="p-mt">
      <span class="p-pipe">{run.pipeline}</span>
      {run.mode === 'patch' && <PatchTag />}
      {run.mode === 'reforge' && <span class="ptag">reforge</span>}
      {run.stepWarnings > 0 && <WarnMark count={run.stepWarnings} />}
      {children}
    </div>
  );
}

/** With more bars than this, the gaps between them would leave no width for the bars on a phone. */
const GAPPED_BARS = 60;

/** One bar per node that works, in its status's metal. */
export function StatusBars({ nodes }: { readonly nodes: RunView['nodes'] }) {
  const steps = nodes.filter(node => node.kind !== 'stack');
  return <div class={`p-bars${steps.length > GAPPED_BARS ? ' many' : ''}`} aria-hidden="true">{steps.map(node => <i key={node.path} class={displayNode(node).tone} />)}</div>;
}

function Figures({ run, view }: { readonly run: RunSummary; readonly view: RunView | undefined }) {
  const { done, total } = runProgress(view?.nodes ?? []);
  return (
    <div class="p-mt">
      {view !== undefined && <span>{done} of {plural(total, 'step')}</span>}
      <span>{formatDuration(run.status === 'running' ? now.value - Date.parse(run.startedAt) : run.durationMs)}</span>
      <span>{formatUsd(run.costUsd)}</span>
    </div>
  );
}

/** The mark of a row that opens a screen, or (with `open`) one that unfolds. */
export function Chevron({ open = false }: { readonly open?: boolean }) {
  return <span class={`p-chev${open ? ' open' : ''}`} aria-hidden="true">›</span>;
}

/** The view of a paused or failed run, asked for each time its card scrolls into view (the list reads it once). */
function useDetail(run: RunSummary, card: RefObject<HTMLElement | null>): RunView | undefined {
  useEffect(() => {
    const element = card.current;
    if (element === null) {
      return undefined;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        runsList.needDetail(run.id);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [run.id, run.status, run.pausedBefore]);
  return runsList.details.value[run.id];
}
