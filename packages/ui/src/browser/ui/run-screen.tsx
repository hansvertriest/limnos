import { useEffect, useState } from 'preact/hooks';
import type { ShownExtraContextItem } from '../../contract/ui-api-contract';
import { ApiFailure } from '../api/ui-api-client';
import {
  axisTicks, cancelAction, displayNode, displayRun, formatDuration, formatTime, formatTokens, formatUsd, pauseAction, pauseTargetText, runName, scopingDoc, shortSha,
  sliceDisplay, stackDisplay, timelineRows,
} from '../presentation/node-presentation';
import type { TimelineRow } from '../presentation/node-presentation';
import { api, router, runsList, runView } from '../services';
import { pointOf } from '../state/rerun-form';
import type { LiveNode, RunViewState } from '../state/run-view-state';
import { OfflineBanner } from './offline-banner';
import { now } from './clock';
import { Empty, Glyph, Hammer, PatchTag, Pill, RunId, Skeleton, Ticked } from './glyph';
import { Detail } from './node-detail';
import { ReviewButton, ReviewStrip, useRunReview } from './review-entry';
import { useResource } from './use-resource';

/** The run view (layout B): header, timeline, and the selected node's detail. */
export function RunScreen({ runId, node, tab }: { readonly runId: string; readonly node?: string | undefined; readonly tab?: string | undefined }) {
  useEffect(() => {
    runView.open(runId, { ...node !== undefined ? { node } : {}, ...tab !== undefined ? { tab } : {} });
    // Opened once per run; the selection effects below keep URL and store in step.
  }, [runId]);
  useEffect(() => () => runView.close(), []);

  const state = runView.state.value;
  const phase = runView.phase.value;
  const online = api.online.value;

  // URL → store: a link, back/forward or a click that navigated.
  useEffect(() => {
    if (state !== null && node !== undefined && (node !== state.selected || (tab ?? null) !== state.tab)) {
      runView.select(node, tab ?? null);
    }
    // Only the route drives this.
  }, [node, tab]);
  // Store → URL: following the running node rewrites the URL without a history entry.
  useEffect(() => {
    if (state?.selected !== null && state !== null && (state.selected !== node || (state.tab ?? undefined) !== tab)) {
      router.navigate({ screen: 'run', runId, node: state.selected, ...state.tab !== null ? { tab: state.tab } : {} }, { replace: true });
    }
  }, [state?.selected, state?.tab]);

  if (phase.kind === 'missing') {
    return <Empty title="No such run">There is no run <code>{runId}</code> in <code>runs/</code>. <a class="lnk" href={router.href({ screen: 'runs' })}>Back to runs</a></Empty>;
  }
  if (phase.kind === 'error' && state === null) {
    return online
      ? <div class="ban"><i class="g F" /><span>Couldn't open <code>{runId}</code>: {phase.message}</span><span class="sp" /><button class="sec" onClick={() => runView.reload()}>Retry</button></div>
      : <><OfflineBanner onRetry={() => runView.reload()} /><div class="off-dim"><Skeleton lines={6} /></div></>;
  }
  if (state === null) {
    return (
      <>
        <div class="rh"><Skeleton lines={2} full /></div>
        <div class="tl"><Skeleton lines={8} full /></div>
        <div class="rv"><div class="dt"><div class="dc"><Skeleton lines={4} full /></div></div></div>
      </>
    );
  }
  return (
    <>
      {!online && <OfflineBanner onRetry={() => runView.reload()} />}
      <div class={online ? 'rvw' : 'off-dim'} style={{ flex: 'none' }}>
        <RunHeader state={state} />
        <Timeline state={state} />
        <div class="rv"><Detail state={state} /></div>
      </div>
    </>
  );
}

function RunHeader({ state }: { readonly state: RunViewState }) {
  const { run } = state;
  const [confirm, setConfirm] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [force, setForce] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);
  const display = displayRun(run, { owned: state.owned, lastEventAt: state.lastEventAt, now: now.value });
  const failedNode = state.nodes.find(n => n.status === 'failed' && n.kind !== 'stack');
  const cancel = cancelAction(run, state.owned);
  const pause = pauseAction(run, state.pauseRequested, state.nodes, state.pauseAfter);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [pauseBusy, setPauseBusy] = useState(false);
  const callPause = async (call: () => Promise<unknown>): Promise<void> => {
    setPauseBusy(true);
    setPauseError(null);
    try {
      await call();
    } catch (error) {
      setPauseError(error instanceof ApiFailure ? error.message : String(error));
    } finally {
      setPauseBusy(false);
    }
  };
  const reforgeFrom = pointOf(run.status === 'paused' && run.pausedBefore !== undefined ? run.pausedBefore : failedNode?.path ?? state.nodes[0]?.path ?? '');
  const children = (runsList.runs.value ?? []).filter(r => r.parent === run.id);
  const extra = useResource<ShownExtraContextItem[]>(run.extraContext.length > 0 ? `extra:${run.id}` : null, () => api.getExtraContext(run.id));
  const doCancel = async (): Promise<void> => {
    try {
      await api.cancel(run.id, { force: force && run.status !== 'paused' });
      setConfirm(false);
    } catch (error) {
      setCancelError(error instanceof ApiFailure ? error.message : String(error));
    }
  };
  const duration = run.status === 'running' ? now.value - Date.parse(run.startedAt) : run.durationMs;
  const ownExtra = run.extraContext.filter(e => e.addedBy === run.id).length;
  const named = runName(run.id);
  const scope = scopingDoc(run);
  const review = useRunReview(run);
  return (
    <div class="rh">
      <div class="crumbs">
        <a href={router.href({ screen: 'runs' })} class="mono" style={{ textDecoration: 'none' }}>runs</a> ›
        {run.parent !== undefined && (
          <>
            <a class="mono" href={router.href({ screen: 'run', runId: run.parent })}><RunId id={run.parent} /></a>
            <span class="fnt">@{run.from ?? ''}{run.mode === 'patch' ? ' patched' : ''} ›</span>
          </>
        )}
        <b><RunId id={run.id} /></b>
        {children.length > 0 && (
          <>
            <span style={{ marginLeft: '10px' }}>reruns:</span>
            {children.map(child => (
              <a key={child.id} class="mono" href={router.href({ screen: 'run', runId: child.id })}>{runName(child.id).tag ?? child.id}{child.mode === 'patch' ? ' patched' : ''}</a>
            ))}
          </>
        )}
      </div>
      <div class="rt">
        <Pill display={display} />
        <span class="rid"><span class="rn">{named.name}</span>{named.name !== run.id && <span class="rfull">{run.id}</span>}</span>
        <span class="mut">{run.pipeline}</span>
        {run.from !== undefined && <span class="fnt mono">from {run.from}</span>}
        {run.mode === 'patch' && <PatchTag />}
        <span class="sp" />
        <span style={{ position: 'relative', display: 'flex', gap: '8px' }}>
          {pause.kind === 'pause' && (
            <button class="sec" disabled={pauseBusy} title="Let the current step finish, then stop the run as paused" onClick={() => void callPause(() => api.pause(run.id))}>Pause</button>
          )}
          {pause.kind === 'target' && (
            <button class="sec" disabled={pauseBusy} title="Pause after the current step instead of the chosen one" onClick={() => void callPause(() => api.pause(run.id))}>Pause now</button>
          )}
          {pause.kind === 'resume' && (
            <button class="pri" disabled={pauseBusy} title="Continue this run where it paused, on its snapshot" onClick={() => void callPause(() => api.resume(run.id))}>Resume</button>
          )}
          {cancel.shown && (
            <button class="dng" disabled={!cancel.enabled} title={cancel.hint} onClick={() => setConfirm(!confirm)}>Cancel run</button>
          )}
          <a class="sec" style={{ textDecoration: 'none' }} href={router.href({ screen: 'rerun', runId: run.id, from: reforgeFrom, mode: 'reforge' })} title="A new run on top of this one, from a point">Reforge / Patch…</a>
          <ReviewButton run={run} review={review} />
          {confirm && cancel.enabled && (
            <div class="pop">
              <div style={{ fontWeight: 600, marginBottom: '6px' }}>Cancel {run.id}?</div>
              <p>{run.status === 'paused' ? 'Nothing is running: ' : 'The current step is stopped, '}the run is saved as failed with “the run was cancelled”, and every later node ends as skipped. Branches and commits made so far stay.</p>
              {run.status !== 'paused' && <label class="fnt" style={{ display: 'flex', gap: '7px', alignItems: 'flex-start', margin: '0 0 10px', fontSize: '12px' }}>
                <input type="checkbox" checked={force} onChange={e => setForce((e.target as HTMLInputElement).checked)} />
                <span><b class="mut">Force</b>: kill the current step now instead of letting it stop (like a second Ctrl-C). Its uncommitted changes may be half-written.</span>
              </label>}
              {cancelError !== null && <p style={{ color: 'var(--fl)' }}>{cancelError}</p>}
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <button class="sec" onClick={() => setConfirm(false)}>{run.status === 'paused' ? 'Keep it paused' : 'Keep running'}</button>
                <button class="dng solid" onClick={() => void doCancel()}>{force && run.status !== 'paused' ? 'Force cancel' : 'Cancel run'}</button>
              </div>
              {run.status !== 'paused' && <p class="fnt" style={{ margin: '10px 0 0', fontSize: '11px' }}>Only runs started from this UI can be cancelled here. A run started with <code>limnos run</code> is cancelled with Ctrl-C in its terminal.</p>}
            </div>
          )}
        </span>
      </div>
      {cancel.shown && !cancel.enabled && <div class="off-hint" style={{ marginTop: '6px' }}>{cancel.hint}</div>}
      {pause.kind === 'pausing' && (
        <div class="strip lvs pause">
          <span>Pausing after {pause.after !== undefined ? <span class="mono">{pause.after}</span> : 'the current step'}…</span>
          <span class="fnt">the step finishes first</span>
          <span class="sp" />
          <button class="lnk" disabled={pauseBusy} onClick={() => void callPause(() => api.pause(run.id, { cancel: true }))}>Undo</button>
        </div>
      )}
      {pause.kind === 'target' && (
        <div class="strip lvs pause">
          <span>{pauseTargetText('')}<span class="mono">{pause.after}</span></span>
          <span class="fnt">chosen at launch · it pauses once that step has finished</span>
          <span class="sp" />
          <button class="lnk" disabled={pauseBusy} onClick={() => void callPause(() => api.pause(run.id, { cancel: true }))}>Undo</button>
        </div>
      )}
      {pause.kind === 'resume' && (
        <div class="strip lvs pause">
          <span>Paused{pause.before !== undefined && <> before <span class="mono">{pause.before}</span></>}</span>
          <span class="fnt">Edit the pipeline, then <a href={router.href({ screen: 'rerun', runId: run.id, from: reforgeFrom, mode: 'reforge' })}>Reforge from <span class="mono">{reforgeFrom}</span></a></span>
        </div>
      )}
      {pauseError !== null && <div class="strip e"><span>{pauseError}</span></div>}
      <div class="facts">
        {scope !== undefined && <span class="scope" title={scope.path}>scope <b>{scope.name}</b></span>}
        <span>started <b>{formatTime(run.startedAt)}</b></span>
        <span>duration <b>{formatDuration(duration)}</b></span>
        <span>cost <b>{formatUsd(run.costUsd)}</b>{run.parent !== undefined && <span class="fnt"> (reused nodes count $0)</span>}</span>
        {(run.tokens.input > 0 || run.tokens.output > 0) && <span>tokens <b>{formatTokens(run.tokens)}</b></span>}
        {Object.values(run.repos).map(repo => (
          <span key={repo.name}>{repo.name} <b class="mono">{repo.base}@{shortSha(repo.baseSha)}</b> → <span class="mono">{repo.branch}</span></span>
        ))}
      </div>
      <ReviewStrip review={review} />
      {state.warnings.map(warning => (
        <div key={warning.message} class="strip w">
          <span>⚠</span>
          <span>
            <Ticked text={warning.message} />
            {warning.path !== undefined && <> · <button class="mono lnk" onClick={() => router.navigate({ screen: 'run', runId: run.id, node: warning.path ?? '', tab: 'fp' })}>{warning.path}</button></>}
            <span class="fnt"> (a warning, not a failure)</span>
          </span>
        </div>
      ))}
      {run.extraContext.length > 0 && (
        <div class={`xc${extraOpen ? ' open' : ''}`}>
          <span class="xh">
            {run.mode === 'patch' && <Hammer />}
            <b style={{ fontWeight: 500, color: 'var(--tx)' }}>
              {run.from !== undefined ? <>{run.mode === 'patch' ? 'Patched' : 'Reforged'} from <span class="mono">{run.from}</span> with extra context</> : 'Extra context'}
            </b>
          </span>
          <span class="xt">
            {extra.kind === 'ready'
              ? extra.value.map((item, i) => item.entry.kind === 'text'
                ? <span key={i}>“{item.text ?? item.entry.note}” </span>
                : <span key={i} class="fch mono" style={{ margin: '0 4px 0 0', paddingRight: '7px' }}>{item.entry.source.split('/').at(-1)}</span>)
              : <span class="fnt">{run.extraContext.length} entries</span>}
          </span>
          {extraOpen && (
            <div class="fnt mono" style={{ fontSize: '11px', marginTop: '4px' }}>
              {run.extraContext.length - ownExtra > 0 ? `${run.extraContext.length - ownExtra} inherited · ` : ''}{ownExtra} added by this run · runs/{run.id}/extra-context/
            </div>
          )}
          {' '}<button class="xb" onClick={() => setExtraOpen(!extraOpen)}>{extraOpen ? 'less' : 'more'}</button>
        </div>
      )}
      {run.error !== undefined && (
        <div class="strip e">
          <Glyph display={display} mark={false} />
          <span>
            {run.error}
            {failedNode !== undefined && <> · <button class="mono lnk" onClick={() => router.navigate({ screen: 'run', runId: run.id, node: failedNode.path })}>{failedNode.label}</button></>}
          </span>
        </div>
      )}
    </div>
  );
}

/** The timeline: one row per node with a bar on the run's clock; stacks and slices as group rows. */
function Timeline({ state }: { readonly state: RunViewState }) {
  const { run } = state;
  const start = Date.parse(run.startedAt);
  const end = run.status === 'running' ? now.value : run.finishedAt !== undefined ? Date.parse(run.finishedAt) : start + (run.durationMs ?? 0);
  const total = Math.max(end - start, 1000) * 1.08;
  const rows = timelineRows(state.nodes);
  const select = (path: string): void => router.navigate({ screen: 'run', runId: run.id, node: path });
  if (state.nodes.length === 0) {
    return <div class="tl"><Empty>This run has no nodes yet.</Empty></div>;
  }
  return (
    <div class="tl">
      {rows.map(row => <TimelineItem key={row.kind === 'slice' ? row.path : row.node.path} row={row} state={state} start={start} total={total} onSelect={select} />)}
      <div class="tlax">
        <span />
        <div>{axisTicks(total).map(tick => <span key={tick.label} style={{ left: `${tick.at * 100}%` }}>{tick.label}</span>)}</div>
        <span />
      </div>
      <div class="fnt" style={{ fontSize: '11px', marginTop: '6px' }}>
        Reused nodes are copied, not run: they show as a tick at the start.
        {run.mode === 'patch' && ' Hammered bars and the mark above a glyph are patched nodes: they started from the parent\'s result.'}
        {' '}Click a stack or slice row for its branches.
        {state.follow && run.status === 'running' && <> Following the running node. <button class="lnk" onClick={() => runView.setFollow(false)}>Stop</button></>}
        {!state.follow && run.status === 'running' && <> <button class="lnk" onClick={() => runView.setFollow(true)}>Follow the running node</button></>}
      </div>
    </div>
  );
}

function TimelineItem({ row, state, start, total, onSelect }: {
  readonly row: TimelineRow;
  readonly state: RunViewState;
  readonly start: number;
  readonly total: number;
  readonly onSelect: (path: string) => void;
}) {
  if (row.kind === 'slice') {
    const display = sliceDisplay(row.nodes, state.run.status);
    const title = state.sliceTitles[row.path];
    return (
      <button class={`tlg sl${state.selected === row.path ? ' on' : ''}`} onClick={() => onSelect(row.path)}>
        <Glyph display={display} />
        <span class="mono">{row.key}</span>
        {title !== undefined && <span class="kd">{title}</span>}
        {display.patched && <PatchTag />}
      </button>
    );
  }
  const node = row.node as LiveNode;
  const display = node.kind === 'stack' ? stackDisplay(node, state.nodes) : displayNode(node);
  if (node.kind === 'stack') {
    const slices = new Set(state.nodes.filter(n => n.path.startsWith(`${node.path}/`)).map(n => n.path.split('/')[1])).size;
    return (
      <button class={`tlg${state.selected === node.path ? ' on' : ''}`} onClick={() => onSelect(node.path)}>
        <Glyph display={display} />{node.path}
        <span class="kd">stack · {slices > 0 ? `foreach ${slices} slices` : node.status === 'skipped' ? 'no slices: the run stopped before the slice list' : 'slices appear when the slice list is ready'}</span>
      </button>
    );
  }
  const began = node.startedAt !== undefined ? Date.parse(node.startedAt) - start : undefined;
  const length = node.status === 'running' && node.startedAt !== undefined ? now.value - Date.parse(node.startedAt) : node.durationMs;
  const showBar = display.status !== 'pending' && display.status !== 'skipped';
  const left = display.status === 'reused' ? 0 : Math.max(0, (began ?? 0) / total * 100);
  return (
    <div class={`tlr${row.inSlice ? ' in' : ''}${state.selected === node.path ? ' sel' : ''}`} onClick={() => onSelect(node.path)}>
      <span class="lb"><Glyph display={display} />&nbsp; {row.inSlice ? node.path.split('/')[2] : node.path}</span>
      <div class="trk">
        {showBar && (
          <i
            class={`bar ${display.tone}${display.patched ? ' hm' : ''}`}
            style={{ left: `${left}%`, ...display.status === 'reused' ? {} : { width: `${Math.max(0, (length ?? 0) / total * 100)}%` } }}
          />
        )}
      </div>
      <span class="mx" style={{ justifyContent: 'flex-end' }}>
        {display.status === 'running'
          ? <span class="lv">{formatDuration(length)}</span>
          : display.status === 'reused'
            ? <span class="fnt">reused</span>
            : length !== undefined ? formatDuration(length) : <span class="fnt">{display.word}</span>}
      </span>
    </div>
  );
}
