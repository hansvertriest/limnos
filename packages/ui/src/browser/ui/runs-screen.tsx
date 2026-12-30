import type { RunSummary, RunView } from '../../contract/ui-api-contract';
import {
  displayNode, displayRun, displaySummary, displaySummaryStatus, formatDuration, formatTime, formatUsd, lastActivity, pauseTargetText,
} from '../presentation/node-presentation';
import { api, router, runsList } from '../services';
import { OfflineBanner } from './offline-banner';
import { now } from './clock';
import { Glyph, PatchTag, Pill, RunId, Skeleton } from './glyph';

/** Runs: the live cards of running runs, pipeline chips, and every run, newest first. */
export function RunsScreen({ pipeline }: { readonly pipeline?: string | undefined }) {
  const runs = runsList.runs.value;
  const live = runsList.live.value;
  const online = api.online.value;
  const retry = (): void => {
    runsList.stop();
    runsList.start();
  };
  const head = (
    <div class="ph">
      <div class="ttl">Runs</div>
      <span class="mut">{runs !== null && runs.length > 0 ? `${runs.length} runs in runs/` : ''}</span>
      <span class="sp" />
      <a class="pri" style={{ textDecoration: 'none' }} href={router.href({ screen: 'new' })}>New run</a>
    </div>
  );
  if (runs === null) {
    return online ? <>{head}<Skeleton lines={7} /></> : <>{head}<OfflineBanner onRetry={retry} /><div class="off-dim"><Skeleton lines={5} /></div></>;
  }
  if (runs.length === 0) {
    return (
      <>
        {head}
        {!online && <OfflineBanner onRetry={retry} />}
        <div class="empty" style={{ padding: '70px 0' }}>
          <svg width="54" height="40" viewBox="0 0 20 18" fill="none" style={{ color: 'var(--ash)' }}>
            <path d="M1.5 16.5 L7.5 5 L10 8.5 L12.5 5 L18.5 16.5 Z" stroke="currentColor" stroke-width=".8" stroke-linejoin="round" />
          </svg>
          <div class="big">The forge is cold</div>
          No runs in <code>runs/</code> yet. Start one from a terminal:
          <div class="cli" style={{ display: 'inline-block', marginTop: '12px' }}>
            <b>limnos run</b> pipelines/&lt;pipeline&gt;.yaml --input scope=@docs/scope.md --repo backend=../api
          </div>
        </div>
      </>
    );
  }
  const pipelines = [...new Set(runs.map(run => run.pipeline))].sort();
  const shown = pipeline === undefined ? runs : runs.filter(run => run.pipeline === pipeline);
  return (
    <>
      {head}
      {!online && <OfflineBanner onRetry={retry} />}
      <div class={online ? '' : 'off-dim'}>
        {runs.filter(run => run.status === 'running').map(run => <LiveCard key={run.id} summary={run} view={live[run.id]} />)}
        <div class="chips">
          <a class={`chip${pipeline === undefined ? ' on' : ''}`} href={router.href({ screen: 'runs' })}>All pipelines</a>
          {pipelines.map(name => <a key={name} class={`chip${pipeline === name ? ' on' : ''}`} href={router.href({ screen: 'runs', pipeline: name })}>{name}</a>)}
        </div>
        <div style={{ padding: '0 10px 20px' }}>
          <table class="runs">
            <thead>
              <tr><th>Status</th><th>Run</th><th>Pipeline</th><th>Rerun of</th><th>Started</th><th class="num">Duration</th><th class="num">Cost</th></tr>
            </thead>
            <tbody>
              {shown.map(run => <RunRow key={run.id} run={run} />)}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function RunRow({ run }: { readonly run: RunSummary }) {
  const display = displaySummaryStatus(run.status, run.mode);
  const open = (): void => router.navigate({ screen: 'run', runId: run.id });
  return (
    <tr class={`rr ${display.tone}`} onClick={open}>
      <td><Pill display={displaySummary(run)} /></td>
      <td class="mono" style={{ fontSize: '12px' }}>
        <a href={router.href({ screen: 'run', runId: run.id })} style={{ textDecoration: 'none' }}><RunId id={run.id} /></a>
      </td>
      <td>{run.pipeline}</td>
      <td class="mono fnt">
        {run.parent === undefined ? '—' : <>↳ <RunId id={run.parent} />{run.mode === 'patch' && <> <PatchTag /></>}</>}
        {run.hasExtraContext && <span class="fnt" title="Has extra context"> + context</span>}
      </td>
      <td class="mut">{formatTime(run.startedAt)}</td>
      <td class="num mono">{run.status === 'running' ? formatDuration(now.value - Date.parse(run.startedAt)) : formatDuration(run.durationMs)}</td>
      <td class="num mono">{formatUsd(run.costUsd)}</td>
    </tr>
  );
}

function LiveCard({ summary, view }: { readonly summary: RunSummary; readonly view: RunView | undefined }) {
  const leaves = view?.nodes.filter(node => node.kind !== 'stack') ?? [];
  const current = leaves.filter(node => node.status === 'running').at(-1);
  const done = leaves.filter(node => ['succeeded', 'reused', 'failed'].includes(node.status)).length;
  const run = view?.run;
  const pausing = summary.pauseRequested === true || view?.pauseRequested === true;
  const target = pausing ? undefined : view?.pauseAfter ?? summary.pauseAfter;
  const display = run === undefined
    ? { ...displaySummaryStatus('running'), warned: summary.stepWarnings }
    : displayRun(run, { owned: view?.owned ?? false, lastEventAt: lastActivity(run, view?.nodes ?? []), now: now.value });
  return (
    <div class="live" onClick={() => router.navigate({ screen: 'run', runId: summary.id })}>
      <Glyph display={display} />
      <div>
        <RunId id={summary.id} class="cid lid" /> <span class="mut">· {summary.pipeline}</span>{' '}
        <span class="fnt">· {display.status === 'stale' ? 'stale, no events for 20 min' : pausing ? 'pausing after' : 'forging'}</span>{' '}
        <span class="mono" style={{ color: 'var(--em)' }}>{current?.label ?? ''}</span>
        {pausing && <span class="fnt">…</span>}
        {target !== undefined && <span class="fnt"> · {pauseTargetText('')}<span class="mono">{target}</span></span>}
      </div>
      <div class="mx">
        {view !== undefined && <span>{done} / {leaves.length} nodes</span>}
        <span>{formatDuration(now.value - Date.parse(summary.startedAt))}</span>
        <span>{formatUsd(summary.costUsd)}</span>
      </div>
      <span />
      <div class="bars">{leaves.map(node => <i key={node.path} class={displayNode(node).tone} />)}</div>
    </div>
  );
}
