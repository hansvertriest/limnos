import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RunSummary, RunView } from '../../contract/ui-api-contract';
import type { Route } from '../router/ui-router';
import {
  crackTarget, displayNode, displayRun, displaySummaryStatus, formatDuration, formatTime, formatUsd, lastActivity, runProgress,
} from '../presentation/node-presentation';
import type { RunTarget } from '../presentation/node-presentation';
import type { VolcanoActivity } from '../presentation/volcano-scene';
import { api, router, runsList } from '../services';
import { now } from './clock';
import { ForgeVolcano, LavaChannel, useVolcano } from './forge-volcano';
import { Glyph, PatchTag, RunId, Skeleton } from './glyph';
import { OfflineBanner } from './offline-banner';

/** Runs per finished group; the rest are in the runs list. Running runs are all shown. */
const PER_GROUP = 5;

/**
 * Home, the forge (design direction C, "Lava run"): the fuming volcano and the tagline, a lava
 * channel down into the runs in the fire, and below it the forged and cracked runs as two lists.
 */
export function HomeScreen() {
  useEffect(() => runsList.watchLive(), []);
  const runs = runsList.runs.value;
  const live = runsList.live.value;
  const online = api.online.value;
  const retry = (): void => {
    runsList.stop();
    runsList.start();
  };
  const running = runs?.filter(run => run.status === 'running') ?? [];
  const forged = runs?.filter(run => run.status === 'succeeded') ?? [];
  const cracked = runs?.filter(run => run.status === 'failed') ?? [];
  const activity = forgeActivity(runs, online);
  const frame = useVolcano(activity);
  const dim = online ? '' : ' off-dim';
  return (
    <div class="home">
      {!online && <OfflineBanner onRetry={retry} />}
      <section class="hero">
        <ForgeVolcano frame={frame} activity={activity} />
        <h1 class="tagl">The Divine <em>Forge</em></h1>
        <div class="tally">
          {runs === null && <span>Stoking the fire…</span>}
          {runs !== null && runs.length > 0 && (
            <>
              <span><b class="L">{running.length}</b> in the fire</span>
              <span><b class="S">{forged.length}</b> forged</span>
              <span><b class="F">{cracked.length}</b> cracked</span>
            </>
          )}
        </div>
      </section>
      {runs !== null && runs.length === 0 && <ColdForge />}
      {(runs === null || runs.length > 0) && (
        <>
          <LavaChannel frame={frame} />
          <div class={`fire${dim}`}>
            <Group tone="L" title="In the fire" count={runs === null ? undefined : running.length} aside="burning now">
              {runs === null && <Skeleton lines={2} full />}
              {runs !== null && running.length === 0 && <div class="nonegrp">The fire is banked. Nothing is running.</div>}
              {running.map(run => <FireCard key={run.id} summary={run} view={live[run.id]} />)}
            </Group>
          </div>
          <div class={`two${dim}`}>
            <Group tone="S" title="Forged" count={runs === null ? undefined : forged.length} aside="fresh from the anvil">
              <Finished runs={runs === null ? null : forged} none="Nothing forged yet." row={run => <ForgedRow key={run.id} run={run} />} />
            </Group>
            <Group tone="F" title="Cracked" count={runs === null ? undefined : cracked.length} aside="need the hammer">
              <Finished runs={runs === null ? null : cracked} none="Nothing cracked. The steel holds." row={run => <CrackedRow key={run.id} run={run} />} />
            </Group>
          </div>
        </>
      )}
    </div>
  );
}

/** How busy the volcano is for these runs (none loaded yet: it smoulders). */
export function forgeActivity(runs: readonly RunSummary[] | null, online: boolean): VolcanoActivity {
  if (!online) {
    return 'cold';
  }
  if (runs?.length === 0) {
    return 'dormant';
  }
  return runs?.some(run => run.status === 'running') === true ? 'erupt' : 'smoulder';
}

function Group({ tone, title, count, aside, children }: {
  readonly tone: 'L' | 'S' | 'F';
  readonly title: string;
  readonly count: number | undefined;
  readonly aside: string;
  readonly children: ComponentChildren;
}) {
  return (
    <section class="grp">
      <div class={`gh ${tone}`}>
        <span class="gn">{title}</span>
        {count !== undefined && <span class="gc">{count}</span>}
        <span class="gs">{aside}</span>
      </div>
      {children}
    </section>
  );
}

/** A finished group: the most recent runs up to the cap, then a link to the rest in Runs. */
function Finished({ runs, none, row }: {
  readonly runs: readonly RunSummary[] | null;
  readonly none: string;
  readonly row: (run: RunSummary) => JSX.Element;
}) {
  if (runs === null) {
    return <Skeleton lines={3} full />;
  }
  if (runs.length === 0) {
    return <div class="nonegrp">{none}</div>;
  }
  return (
    <>
      {runs.slice(0, PER_GROUP).map(row)}
      {runs.length > PER_GROUP && <a class="more" href={router.href({ screen: 'runs' })}>+{runs.length - PER_GROUP} more in Runs →</a>}
    </>
  );
}

/** A run in the fire: its progress, the node it is on, and the way into the live run view. */
function FireCard({ summary, view }: { readonly summary: RunSummary; readonly view: RunView | undefined }) {
  const leaves = view?.nodes.filter(node => node.kind !== 'stack') ?? [];
  const { done, total, current } = runProgress(view?.nodes ?? []);
  const display = view === undefined
    ? displaySummaryStatus('running', summary.mode)
    : displayRun(view.run, { owned: view.owned, lastEventAt: lastActivity(view.run, view.nodes), now: now.value });
  return (
    <div class="fcard">
      <div class="cr">
        <Glyph display={display} />
        <RunId id={summary.id} />
        {summary.mode === 'patch' && <PatchTag />}
        {summary.mode === 'reforge' && <span class="ptag">reforge</span>}
        <span class="sp" />
        <a class="pri" href={router.href({ screen: 'run', runId: summary.id })}>Enter the forge →</a>
      </div>
      <div class="cp">{summary.pipeline}{display.status === 'stale' ? ' · stale, no events for 20 min' : ''}</div>
      {leaves.length > 0 && <div class="bars">{leaves.map(node => <i key={node.path} class={displayNode(node).tone} />)}</div>}
      <div class="cm">
        {current !== undefined && <span class="st">▸ {current.label}</span>}
        {view !== undefined && <span>{done}/{total}</span>}
        <span>{formatDuration(now.value - Date.parse(summary.startedAt))}</span>
        <span>{formatUsd(summary.costUsd)}</span>
      </div>
    </div>
  );
}

function ForgedRow({ run }: { readonly run: RunSummary }) {
  return (
    <div class="hrow">
      <Glyph display={displaySummaryStatus(run.status, run.mode)} />
      <RunId id={run.id} />
      <span class="cp rp">{run.pipeline}{run.mode === 'patch' && <> <PatchTag /></>}</span>
      <span class="mono fnt rd">{formatTime(run.startedAt)}</span>
      <a class="sec ok" href={router.href({ screen: 'review', runId: run.id })}>Review</a>
    </div>
  );
}

function CrackedRow({ run }: { readonly run: RunSummary }) {
  return (
    <div class="hrow">
      <Glyph display={displaySummaryStatus(run.status, run.mode)} />
      <RunId id={run.id} />
      <span class="cp rp">{run.pipeline}</span>
      <span class="mono fnt rd">{formatTime(run.startedAt)}</span>
      <LandingLink run={run} pick={crackTarget} class="dng">See the crack</LandingLink>
    </div>
  );
}

/**
 * A link into a failed run that lands on one node and tab. A run summary has no nodes, so a
 * click fetches the run view (the same `GET /api/runs/:id` the run screen loads) and picks the
 * node from it. The href is the plain run, for a new tab or when the fetch fails. Repeat clicks
 * are ignored while the fetch is pending, and a late answer only navigates if the route is still
 * the one the click was made on.
 */
function LandingLink({ run, pick, class: className, children }: {
  readonly run: RunSummary;
  readonly pick: (nodes: RunView['nodes']) => RunTarget | undefined;
  readonly class: string;
  readonly children: ComponentChildren;
}) {
  const plain: Route = { screen: 'run', runId: run.id };
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const land = async (event: MouseEvent): Promise<void> => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    if (pending.current) {
      return;
    }
    pending.current = true;
    setBusy(true);
    const from = router.href(router.route.peek());
    let target: RunTarget | undefined;
    try {
      target = pick((await api.getRun(run.id)).nodes);
    } catch {
      target = undefined;
    } finally {
      pending.current = false;
      setBusy(false);
    }
    if (router.href(router.route.peek()) !== from) {
      return;
    }
    router.navigate(target === undefined ? plain : { ...plain, node: target.node, ...target.tab !== undefined ? { tab: target.tab } : {} });
  };
  return (
    <a class={className} href={router.href(plain)} aria-busy={busy} onClick={event => void land(event)}>{children}</a>
  );
}

/** The empty state: the forge is cold, and how to light it. */
function ColdForge() {
  return (
    <div class="cold">
      <div class="big">The forge is cold</div>
      No runs in <code>runs/</code> yet. Light it by starting a pipeline:
      <div style={{ marginTop: '14px' }}>
        <a class="pri" href={router.href({ screen: 'new' })}>Light the forge →</a>
      </div>
    </div>
  );
}
