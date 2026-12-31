/**
 * @mechanic notch-fold
 * @responsibility Fold the run list and the live frames of the runs in the fire into the notch model, and project that model at a moment in time into notch-view-state.
 * @hides A pure reducer plus a projection. Which runs are in the fire (running or paused, newest first, 3 shown, the rest +n); each run's scoping doc name, taken from its list summary (the engine names it); that each run's frames go through run-view-store's reducer; the latest message per run for the ticker, and the "no messages" case of a run this server doesn't own; progress (each top-level step counts 1, a stack the share of its slices that are done, never dropping); the current stack's slices; commit count and newest SHA across repos, the mode stamp and the warning count; keeping a just-ended run for its banner; which runs ignite (new in the fire since the previous list, started recently), queuing back-to-back flares 60 % apart, and holding a just-ended run's banner until its flare has played; recent runs; today's cost (the runs started on today's local date, a followed run at its live cost); the activity, mapped as on the homepage.
 * @interface NotchFold: initial(); reduce(model, action) with the actions runs-list, run-frame, run-closed and online-changed; project(model, now) → notch-view-state; followed(model) → the run ids whose run topic to follow.
 * @dependsOn ui-browser-kit, run-view-store, run-view-state, ui-api-contract, notch-view-state
 * @rejected A second switch over engine events in the notch: status, reuse, patch and commits would be decoded twice and could disagree with the run page.
 */
import { RunViewReducer } from '@limnos/ui/browser-kit';
import type { LiveNode, RunStreamFrame, RunSummary, RunViewState } from '@limnos/ui/browser-kit';
import type {
  NotchActivity, NotchBanner, NotchIgnite, NotchRecent, NotchRun, NotchSlice, NotchStack, NotchStep, NotchStepStatus, NotchTicker, NotchViewState,
} from './notch-view-state';

/** Runs shown in the fire; the rest are +n. */
export const SHOWN_RUNS = 3;
/** How long a FORGED / CRACKED banner stays after its run ended. */
export const BANNER_MS = 10_000;
const RECENT_RUNS = 8;
/** How long the run-start flare plays. */
export const IGNITE_MS = 2000;
/** How long the name stays in the ear after the flare settled. */
export const IGNITE_HOLD_MS = 2500;
/** A flare that starts while another plays waits until that one is this far along. */
export const IGNITE_QUEUE_MS = 0.6 * IGNITE_MS;
/** A run new to the list ignites only when it started this recently (not one found after a reconnect). */
const IGNITE_FRESH_MS = 30_000;

interface Heard {
  readonly seq: number;
  readonly text: string;
  readonly at: number;
}

/** The notch's memory between frames. */
export interface NotchModel {
  readonly online: boolean;
  /** Null until the first list arrives. */
  readonly runs: readonly RunSummary[] | null;
  /** The run view of each followed run (and of a just-ended one, for its banner). */
  readonly views: Readonly<Record<string, RunViewState>>;
  /** The newest agent message per run. */
  readonly heard: Readonly<Record<string, Heard>>;
  /** The highest progress each run reached, so it never drops. */
  readonly peaks: Readonly<Record<string, number>>;
  /** When each just-ended run ended (ms); later than it did while its flare still plays, so its banner follows the flare. */
  readonly ended: Readonly<Record<string, number>>;
  /** When each just-started run's flare starts (ms), and whether it was queued behind another. */
  readonly ignited: Readonly<Record<string, Ignition>>;
}

interface Ignition {
  readonly at: number;
  readonly queued: boolean;
}

export type NotchAction =
  | { readonly type: 'runs-list'; readonly runs: readonly RunSummary[]; readonly at: number }
  | { readonly type: 'run-frame'; readonly runId: string; readonly frame: RunStreamFrame; readonly at: number }
  /** The store stopped following a run's topic. */
  | { readonly type: 'run-closed'; readonly runId: string }
  | { readonly type: 'online-changed'; readonly online: boolean };

/** A Reducer over the notch model plus its projection; no I/O, no clock. */
export class NotchFold {
  private readonly runView = new RunViewReducer();

  public initial(): NotchModel {
    return { online: true, runs: null, views: {}, heard: {}, peaks: {}, ended: {}, ignited: {} };
  }

  public reduce(model: NotchModel, action: NotchAction): NotchModel {
    switch (action.type) {
      case 'online-changed':
        return action.online === model.online ? model : { ...model, online: action.online };
      case 'runs-list':
        return this.list(model, action.runs, action.at);
      case 'run-frame':
        return this.frame(model, action.runId, action.frame, action.at);
      case 'run-closed':
        return action.runId in model.ended ? model : forget(model, action.runId);
    }
  }

  /** The runs whose run topic the notch follows: the ones shown in the fire. */
  public followed(model: NotchModel): readonly string[] {
    return inFire(model).slice(0, SHOWN_RUNS).map(run => run.id);
  }

  public project(model: NotchModel, now: number): NotchViewState {
    const fire = inFire(model);
    const shown = fire.slice(0, SHOWN_RUNS).map(summary => {
      const view = model.views[summary.id];
      return view === undefined ? fromSummary(summary, now, model.peaks[summary.id] ?? 0) : fromView(view, docOf(model, summary.id), now, model.peaks[summary.id] ?? 0);
    });
    return {
      online: model.online,
      activity: activityOf(model, fire.length),
      runs: shown,
      overflow: Math.max(0, fire.length - SHOWN_RUNS),
      ticker: tickerOf(model, shown, now),
      recent: recentOf(model.runs ?? [], now),
      todayCostUsd: todayCost(model, now),
      banner: bannerOf(model, now),
      ignites: ignitesOf(model, now),
    };
  }

  private list(model: NotchModel, runs: readonly RunSummary[], at: number): NotchModel {
    const byId = new Map(runs.map(run => [run.id, run]));
    let next: NotchModel = { ...model, runs, ignited: ignite(model, runs, at) };
    for (const [id, view] of Object.entries(model.views)) {
      if (id in next.ended) {
        continue;
      }
      const summary = byId.get(id);
      if (summary === undefined) {
        next = forget(next, id);
      } else if (summary.status === 'succeeded' || summary.status === 'failed') {
        // The list saw it end before its stream did: end the view with the list's word on it.
        const ended = { ...view, run: { ...view.run, status: summary.status, costUsd: summary.costUsd, ...summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {} } };
        next = { ...next, views: { ...next.views, [id]: ended }, ended: { ...next.ended, [id]: endOf(next, id, at) } };
      }
    }
    return prune(next, at);
  }

  private frame(model: NotchModel, runId: string, frame: RunStreamFrame, at: number): NotchModel {
    const current = model.views[runId];
    let view: RunViewState | undefined;
    switch (frame.type) {
      case 'snapshot':
        view = current === undefined ? this.runView.initial(frame.view, frame.seq) : this.runView.reduce(current, { type: 'snapshot', view: frame.view, seq: frame.seq });
        break;
      case 'event':
        view = current === undefined ? undefined : this.runView.reduce(current, { type: 'event', event: frame.event });
        break;
      case 'end':
        view = current === undefined || current.run.status === frame.status ? current : { ...current, run: { ...current.run, status: frame.status } };
        break;
    }
    if (view === undefined || view === current) {
      return model;
    }
    let next: NotchModel = {
      ...model,
      views: { ...model.views, [runId]: view },
      peaks: { ...model.peaks, [runId]: Math.max(model.peaks[runId] ?? 0, progressOf(view)) },
    };
    const said = latestMessage(view);
    if (said !== undefined && said.seq !== model.heard[runId]?.seq) {
      const time = Date.parse(view.lastEventAt);
      next = { ...next, heard: { ...next.heard, [runId]: { ...said, at: Number.isNaN(time) ? at : time } } };
    }
    const status = view.run.status;
    if ((status === 'succeeded' || status === 'failed') && !(runId in next.ended)) {
      next = { ...next, ended: { ...next.ended, [runId]: endOf(next, runId, at) } };
    }
    return prune(next, at);
  }
}

function inFire(model: NotchModel): readonly RunSummary[] {
  return (model.runs ?? [])
    .filter(run => (run.status === 'running' || run.status === 'paused') && !(run.id in model.ended))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function forget(model: NotchModel, id: string): NotchModel {
  if (!(id in model.views) && !(id in model.heard) && !(id in model.peaks) && !(id in model.ended) && !(id in model.ignited)) {
    return model;
  }
  const { [id]: _view, ...views } = model.views;
  const { [id]: _heard, ...heard } = model.heard;
  const { [id]: _peak, ...peaks } = model.peaks;
  const { [id]: _ended, ...ended } = model.ended;
  const { [id]: _ignited, ...ignited } = model.ignited;
  return { ...model, views, heard, peaks, ended, ignited };
}

/**
 * The ignitions after a new list: every run in the fire that the previous list didn't have and
 * that started recently gets a flare, queued after the newest one while that is less than
 * IGNITE_QUEUE_MS along. The first list ignites nothing: those runs were already burning.
 */
function ignite(model: NotchModel, runs: readonly RunSummary[], at: number): Readonly<Record<string, Ignition>> {
  if (model.runs === null) {
    return model.ignited;
  }
  const known = new Set(model.runs.map(run => run.id));
  const fresh = runs
    .filter(run => (run.status === 'running' || run.status === 'paused') && !known.has(run.id) && !(run.id in model.ignited))
    .filter(run => {
      const start = Date.parse(run.startedAt);
      return Number.isNaN(start) || at - start <= IGNITE_FRESH_MS;
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (fresh.length === 0) {
    return model.ignited;
  }
  const ignited = { ...model.ignited };
  let last = Math.max(Number.NEGATIVE_INFINITY, ...Object.values(ignited).map(i => i.at));
  for (const run of fresh) {
    const queued = at < last + IGNITE_QUEUE_MS;
    const start = queued ? last + IGNITE_QUEUE_MS : at;
    ignited[run.id] = { at: start, queued };
    last = start;
  }
  return ignited;
}

/** When a run that ends at `at` counts as ended: after its flare, if that still plays. */
function endOf(model: NotchModel, id: string, at: number): number {
  const ignition = model.ignited[id];
  return ignition === undefined ? at : Math.max(at, ignition.at + IGNITE_MS);
}

/** Drops the ended runs whose banner is over, and the flares that are over. */
function prune(model: NotchModel, at: number): NotchModel {
  let next = model;
  for (const [id, ignition] of Object.entries(model.ignited)) {
    if (at - ignition.at > IGNITE_MS + IGNITE_HOLD_MS) {
      const { [id]: _over, ...ignited } = next.ignited;
      next = { ...next, ignited };
    }
  }
  for (const [id, endedAt] of Object.entries(model.ended)) {
    if (at - endedAt > BANNER_MS) {
      next = forget(next, id);
    }
  }
  return next;
}

/** As on the homepage: cold offline, smoulder before the list, dormant without runs, erupt while one runs. */
function activityOf(model: NotchModel, inFireCount: number): NotchActivity {
  if (!model.online) {
    return 'cold';
  }
  if (model.runs === null) {
    return 'smoulder';
  }
  if (model.runs.length === 0) {
    return 'dormant';
  }
  return inFireCount > 0 && model.runs.some(run => run.status === 'running') ? 'erupt' : 'smoulder';
}

function isTop(node: LiveNode): boolean {
  return !node.path.includes('/');
}

function topIndexOf(nodes: readonly LiveNode[], path: string | undefined): number {
  if (path === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const top = path.split(/[/:]/)[0];
  const index = nodes.filter(isTop).findIndex(node => node.path === top);
  return index < 0 ? Number.POSITIVE_INFINITY : index;
}

function stepStatus(node: LiveNode, index: number, toIndex: number): NotchStepStatus {
  switch (node.status) {
    case 'succeeded':
      return 'done';
    case 'reused':
      return 'reused';
    case 'failed':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'running':
      return 'running';
    case 'pending':
      return index > toIndex ? 'skipped' : 'pending';
  }
}

function stepsOf(view: RunViewState): readonly NotchStep[] {
  const toIndex = topIndexOf(view.nodes, view.run.to);
  return view.nodes.filter(isTop).map((node, i) => ({ label: node.label, status: stepStatus(node, i, toIndex) }));
}

function currentOf(steps: readonly NotchStep[]): number {
  const active = steps.findIndex(step => step.status === 'running' || step.status === 'failed');
  if (active >= 0) {
    return active;
  }
  const next = steps.findIndex(step => step.status === 'pending');
  return next >= 0 ? next : steps.length;
}

/** The slices of a stack node, from its sub-nodes (`build/02-auth-api/implement`). */
function slicesOf(view: RunViewState, stackPath: string): readonly NotchSlice[] {
  const groups = new Map<string, LiveNode[]>();
  for (const node of view.nodes) {
    const [top, key] = node.path.split('/');
    if (top !== stackPath || key === undefined || node.kind === 'stack') {
      continue;
    }
    const group = groups.get(key) ?? [];
    group.push(node);
    groups.set(key, group);
  }
  return [...groups].map(([label, nodes]): NotchSlice => {
    const done = nodes.filter(node => node.status === 'succeeded' || node.status === 'reused' || node.status === 'skipped');
    let status: NotchSlice['status'] = 'pending';
    if (nodes.some(node => node.status === 'failed')) {
      status = 'failed';
    } else if (nodes.some(node => node.status === 'running')) {
      status = 'running';
    } else if (done.length === nodes.length) {
      status = nodes.every(node => node.status === 'reused') ? 'reused' : 'done';
    }
    return { label, status };
  });
}

function stackOf(view: RunViewState, current: number): NotchStack | null {
  const node = view.nodes.filter(isTop)[current];
  if (node?.kind !== 'stack') {
    return null;
  }
  const slices = slicesOf(view, node.path);
  if (slices.length === 0) {
    return null;
  }
  const running = slices.findIndex(slice => slice.status === 'running' || slice.status === 'failed');
  return { step: node.label, slices, current: running >= 0 ? running : slices.findIndex(slice => slice.status === 'pending') };
}

/** Each top-level step up to `to` counts 1; a stack in progress counts the share of its slices that are done. */
function progressOf(view: RunViewState): number {
  if (view.run.status === 'succeeded') {
    return 1;
  }
  const toIndex = topIndexOf(view.nodes, view.run.to);
  const counted = view.nodes.filter(isTop).filter((_, i) => i <= toIndex);
  if (counted.length === 0) {
    return 0;
  }
  let done = 0;
  for (const node of counted) {
    if (node.status === 'succeeded' || node.status === 'reused' || node.status === 'skipped') {
      done += 1;
    } else if (node.kind === 'stack') {
      const slices = slicesOf(view, node.path);
      done += slices.length === 0 ? 0 : slices.filter(slice => slice.status === 'done' || slice.status === 'reused').length / slices.length;
    }
  }
  return clamp01(done / counted.length);
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** The scoping doc name of a run, from its list summary. */
function docOf(model: NotchModel, id: string): string | null {
  return model.runs?.find(run => run.id === id)?.scopingDoc ?? null;
}

function fromView(view: RunViewState, doc: string | null, now: number, peak: number): NotchRun {
  const steps = stepsOf(view);
  const current = currentOf(steps);
  const leaves = view.nodes.filter(node => node.kind !== 'stack' && node.status !== 'reused');
  const committed = leaves.filter(node => Object.keys(node.commits).length > 0);
  const newest = committed.at(-1);
  const sha = newest === undefined ? null : (Object.values(newest.commits)[0] ?? '').slice(0, 7) || null;
  const { run } = view;
  const status = run.status === 'paused' || run.status === 'succeeded' || run.status === 'failed' ? run.status : 'running';
  return {
    id: run.id,
    doc,
    pipeline: run.pipeline,
    status,
    mode: run.parent !== undefined ? run.mode ?? 'reforge' : null,
    owned: view.owned,
    steps,
    current,
    stack: stackOf(view, current),
    progress: clamp01(Math.max(peak, progressOf(view))),
    elapsedMs: elapsed(run.status, run.startedAt, run.durationMs, now),
    costUsd: run.costUsd,
    commits: committed.reduce((n, node) => n + Object.keys(node.commits).length, 0),
    sha,
    warnings: run.stepWarnings?.length ?? 0,
    messages: Object.values(view.live).reduce((n, entries) => n + entries.filter(({ entry }) => entry.type === 'message').length, 0),
    error: run.error ?? null,
  };
}

/** A run in the fire whose topic hasn't sent its snapshot yet. */
function fromSummary(summary: RunSummary, now: number, peak: number): NotchRun {
  return {
    id: summary.id,
    doc: summary.scopingDoc ?? null,
    pipeline: summary.pipeline,
    status: summary.status === 'paused' ? 'paused' : 'running',
    mode: summary.parent !== undefined ? summary.mode ?? 'reforge' : null,
    owned: true,
    steps: [],
    current: 0,
    stack: null,
    progress: clamp01(peak),
    elapsedMs: elapsed(summary.status, summary.startedAt, summary.durationMs, now),
    costUsd: summary.costUsd,
    commits: 0,
    sha: null,
    warnings: summary.stepWarnings,
    messages: 0,
    error: null,
  };
}

function elapsed(status: string, startedAt: string, durationMs: number | undefined, now: number): number {
  if (status !== 'running' && durationMs !== undefined) {
    return durationMs;
  }
  const start = Date.parse(startedAt);
  return Number.isNaN(start) ? durationMs ?? 0 : Math.max(0, now - start);
}

/** The newest agent message in a run view's live entries: its first line, squeezed. */
function latestMessage(view: RunViewState): { readonly seq: number; readonly text: string } | undefined {
  let best: { seq: number; text: string } | undefined;
  for (const entries of Object.values(view.live)) {
    for (const { seq, entry } of entries) {
      if (entry.type !== 'message' || (best !== undefined && seq <= best.seq)) {
        continue;
      }
      const text = entry.text.split('\n').map(line => line.trim()).find(line => line !== '')?.replace(/\s+/g, ' ');
      if (text !== undefined) {
        best = { seq, text };
      }
    }
  }
  return best;
}

function tickerOf(model: NotchModel, shown: readonly NotchRun[], now: number): NotchTicker {
  if (shown.length === 0) {
    return { kind: 'idle' };
  }
  let newest: { run: NotchRun; heard: Heard } | undefined;
  for (const run of shown) {
    const heard = model.heard[run.id];
    if (heard !== undefined && (newest === undefined || heard.at > newest.heard.at)) {
      newest = { run, heard };
    }
  }
  if (newest !== undefined) {
    return { kind: 'message', runId: newest.run.id, doc: newest.run.doc, pipeline: newest.run.pipeline, text: newest.heard.text, ageMs: Math.max(0, now - newest.heard.at) };
  }
  return shown.every(run => !run.owned) ? { kind: 'foreign' } : { kind: 'waiting' };
}

function recentOf(runs: readonly RunSummary[], now: number): readonly NotchRecent[] {
  return runs
    .filter(run => run.status === 'succeeded' || run.status === 'failed')
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, RECENT_RUNS)
    .map(run => {
      const durationMs = run.durationMs ?? 0;
      const start = Date.parse(run.startedAt);
      return { id: run.id, doc: run.scopingDoc ?? null, pipeline: run.pipeline, ok: run.status === 'succeeded', costUsd: run.costUsd, durationMs, agoMs: Number.isNaN(start) ? 0 : Math.max(0, now - start - durationMs) };
    });
}

/**
 * The cost of the runs started on today's local date. A followed run's list summary only
 * refreshes on list frames, so its live view's cost counts when that is further along.
 */
function todayCost(model: NotchModel, now: number): number {
  const today = new Date(now).toDateString();
  return (model.runs ?? []).reduce((sum, run) => {
    if (new Date(run.startedAt).toDateString() !== today) {
      return sum;
    }
    return sum + Math.max(run.costUsd, model.views[run.id]?.run.costUsd ?? 0);
  }, 0);
}

function bannerOf(model: NotchModel, now: number): NotchBanner | null {
  let newest: { id: string; at: number } | undefined;
  for (const [id, at] of Object.entries(model.ended)) {
    if (now >= at && now - at <= BANNER_MS && (newest === undefined || at > newest.at)) {
      newest = { id, at };
    }
  }
  const view = newest === undefined ? undefined : model.views[newest.id];
  if (newest === undefined || view === undefined) {
    return null;
  }
  const run = fromView(view, docOf(model, newest.id), now, model.peaks[newest.id] ?? 0);
  const ok = view.run.status === 'succeeded';
  const failed = run.steps.find(step => step.status === 'failed');
  return { kind: ok ? 'forged' : 'cracked', run, failedAt: ok ? null : failed?.label ?? null, ageMs: Math.max(0, now - newest.at) };
}

/**
 * The flares to show, oldest first: each one until its name hold is over, or, when its run already
 * ended, until the flare itself is (then the banner takes over).
 */
function ignitesOf(model: NotchModel, now: number): readonly NotchIgnite[] {
  return Object.entries(model.ignited)
    .filter(([id, ignition]) => now - ignition.at <= (id in model.ended ? IGNITE_MS : IGNITE_MS + IGNITE_HOLD_MS))
    .sort(([, a], [, b]) => a.at - b.at)
    .flatMap(([id, ignition]) => {
      const summary = model.runs?.find(run => run.id === id);
      if (summary === undefined) {
        return [];
      }
      return [{ runId: id, doc: summary.scopingDoc ?? null, pipeline: summary.pipeline, startedAt: summary.startedAt, ageMs: now - ignition.at, queued: ignition.queued }];
    });
}
