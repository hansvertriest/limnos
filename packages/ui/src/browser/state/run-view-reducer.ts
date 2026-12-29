/**
 * The pure half of run-view-store: one reducer from a snapshot plus engine events (and the user's
 * selection) to run-view-state. No I/O, so it is tested without a browser.
 * @mechanic run-view-store
 */
import type { EngineEvent, RunView, StepRun } from '../../contract/ui-api-contract';
import { lastActivity, slicePathOf } from '../presentation/node-presentation';
import type { LiveEntry, LiveNode, RunViewState, WarningView } from './run-view-state';

export type RunViewAction =
  /** A stream snapshot (`seq` 0 for a polled run) or a fetched run view: replaces node state. */
  | { readonly type: 'snapshot'; readonly view: RunView; readonly seq: number }
  /** A fetched run view while events flow: adds only the nodes the state lacks (label and order). */
  | { readonly type: 'fill'; readonly view: RunView }
  | { readonly type: 'event'; readonly event: EngineEvent }
  /** The user picked a node or slice (and maybe a tab); this stops following. */
  | { readonly type: 'select'; readonly path: string; readonly tab?: string | null }
  | { readonly type: 'tab'; readonly tab: string }
  | { readonly type: 'follow'; readonly on: boolean };

/** Folds snapshot, events and selection into run-view-state (a Reducer: state in, new state out). */
export class RunViewReducer {
  /** The state for a run's first snapshot; `selected`/`tab` come from the URL when it names them. */
  public initial(view: RunView, seq: number, selection: { readonly node?: string; readonly tab?: string } = {}): RunViewState {
    const base: RunViewState = {
      run: view.run,
      nodes: [],
      refs: view.refs,
      owned: view.owned,
      pauseRequested: view.pauseRequested,
      pauseAfter: view.pauseAfter ?? null,
      warnings: [],
      sliceTitles: {},
      live: {},
      lastSeq: 0,
      lastEventAt: view.run.startedAt,
      selected: selection.node ?? null,
      tab: selection.tab ?? null,
      follow: selection.node === undefined && view.run.status === 'running',
      needsRefresh: false,
    };
    return this.reduce(base, { type: 'snapshot', view, seq });
  }

  public reduce(state: RunViewState, action: RunViewAction): RunViewState {
    switch (action.type) {
      case 'snapshot':
        return this.snapshot(state, action.view, action.seq);
      case 'fill':
        return this.fill(state, action.view);
      case 'event':
        return action.event.seq <= state.lastSeq ? state : this.event(state, action.event);
      case 'select':
        return { ...state, selected: action.path, tab: action.tab ?? (action.path === state.selected ? state.tab : null), follow: false };
      case 'tab':
        return { ...state, tab: action.tab };
      case 'follow':
        return this.withSelection({ ...state, follow: action.on });
    }
  }

  private snapshot(state: RunViewState, view: RunView, seq: number): RunViewState {
    const previous = new Map(state.nodes.map(node => [node.path, node]));
    const nodes = sortNodes(view.nodes.map((node): LiveNode => {
      const known = previous.get(node.path);
      return { ...node, messageCount: known !== undefined ? known.messageCount : node.status === 'running' ? undefined : 0, ...known?.lastEventAt !== undefined ? { lastEventAt: known.lastEventAt } : {} };
    }));
    const rich = new Map(state.warnings.map(w => [w.message, w]));
    const warnings = view.run.warnings.map((message): WarningView => rich.get(message) ?? { message });
    const activity = lastActivity(view.run, view.nodes);
    return this.withSelection({
      ...state,
      run: view.run,
      nodes,
      refs: view.refs,
      owned: view.owned,
      pauseRequested: view.pauseRequested,
      pauseAfter: view.pauseAfter ?? null,
      warnings,
      lastSeq: seq > 0 ? seq : state.lastSeq,
      lastEventAt: activity > state.lastEventAt ? activity : state.lastEventAt,
      needsRefresh: false,
    });
  }

  private fill(state: RunViewState, view: RunView): RunViewState {
    const fresh = new Map(view.nodes.map(node => [node.path, node]));
    const known = new Set(state.nodes.map(node => node.path));
    const nodes = state.nodes.map((node): LiveNode => {
      const loaded = fresh.get(node.path);
      return loaded === undefined ? node : { ...node, label: loaded.label, order: loaded.order };
    });
    for (const node of view.nodes) {
      if (!known.has(node.path)) {
        nodes.push({ ...node, messageCount: node.status === 'running' ? undefined : 0 });
      }
    }
    return this.withSelection({ ...state, nodes: sortNodes(nodes), refs: state.refs ?? view.refs, needsRefresh: false });
  }

  private event(state: RunViewState, event: EngineEvent): RunViewState {
    const next: RunViewState = { ...state, lastSeq: event.seq, lastEventAt: event.time };
    switch (event.type) {
      case 'RunStarted':
      case 'SliceFinished':
      case 'SliceFailed':
        return next;
      case 'RunFinished':
        return { ...next, pauseRequested: false, pauseAfter: null, run: { ...next.run, status: 'succeeded', durationMs: event.durationMs, costUsd: event.costUsd, finishedAt: event.time } };
      case 'RunFailed':
        return { ...next, pauseRequested: false, pauseAfter: null, run: { ...next.run, status: 'failed', error: event.error, durationMs: event.durationMs, finishedAt: event.time } };
      case 'PauseRequested':
        // A target chosen at launch is not a Pause now: the run goes on until the target finished.
        return event.after === undefined ? { ...next, pauseRequested: true, pauseAfter: null } : { ...next, pauseRequested: false, pauseAfter: event.after };
      case 'PauseCancelled':
        return { ...next, pauseRequested: false, pauseAfter: null };
      case 'RunPaused':
        return { ...next, pauseRequested: false, pauseAfter: null, run: { ...next.run, status: 'paused', pausedBefore: event.before, pausedAt: event.time, durationMs: event.durationMs } };
      case 'RunResumed': {
        const { pausedBefore: _before, pausedAt: _at, ...run } = next.run;
        return { ...next, run: { ...run, status: 'running' } };
      }
      case 'StepStarted': {
        const started = this.updateNode(next, event.path, event.kind, (node): StepRun => {
          const { error: _error, finishedAt: _finished, durationMs: _duration, ...rest } = node;
          return {
            ...rest,
            kind: event.kind,
            status: 'running',
            startedAt: event.time,
            ...event.patch === true && next.run.parent !== undefined ? { patchedFrom: next.run.parent } : {},
          };
        }, event.time, 0);
        return this.withSelection(started);
      }
      case 'StepFinished': {
        const finished = this.updateNode(next, event.path, undefined, node => ({
          ...node,
          status: 'succeeded',
          finishedAt: event.time,
          durationMs: event.durationMs,
          outputs: event.outputs,
          ...event.costUsd !== undefined ? { costUsd: event.costUsd } : {},
          ...event.turns !== undefined ? { turns: event.turns } : {},
        }), event.time);
        // Absolute, never `+=`: the events published while the snapshot was read are already in it.
        return { ...finished, run: { ...finished.run, costUsd: Math.max(finished.run.costUsd, runCost(finished.nodes)) } };
      }
      case 'StepFailed':
        return this.updateNode(next, event.path, undefined, node => ({
          ...node, status: 'failed', error: event.error, durationMs: event.durationMs, finishedAt: event.time,
        }), event.time);
      case 'StepReused':
        return this.updateNode(next, event.path, undefined, node => ({ ...node, status: 'reused', reusedFrom: event.from }), event.time);
      case 'SliceStarted':
        return { ...next, sliceTitles: { ...next.sliceTitles, [event.path]: event.title } };
      case 'BranchCreated':
        return { ...next, refs: setBranch(next, event.repo, event.branch, event.sha, event.path) };
      case 'Committed': {
        const committed = this.updateNode(next, event.path, undefined, node => ({ ...node, commits: { ...node.commits, [event.repo]: event.sha } }), event.time);
        return { ...committed, refs: moveBranch(committed, event.repo, event.branch, event.sha) };
      }
      case 'Replayed': {
        const replayed = this.updateNode(next, event.path, undefined, node => ({ ...node, replayed: { ...node.replayed, [event.repo]: event.commits } }), event.time);
        return event.tip === undefined ? replayed : { ...replayed, refs: moveBranch(replayed, event.repo, event.branch, event.tip) };
      }
      case 'Log':
        return this.appendLive(next, event.path, { seq: event.seq, entry: { type: 'log', stream: event.stream, text: event.text } }, event.time, false);
      case 'Message':
        return this.appendLive(next, event.path, { seq: event.seq, entry: { type: 'message', role: event.role, text: event.text } }, event.time, true);
      case 'Warning':
        if (event.source === 'step' && event.path !== undefined) {
          return this.stepWarning(next, event.path, event.message, event.time);
        }
        return {
          ...next,
          warnings: [...next.warnings.filter(w => w.message !== event.message), {
            message: event.message,
            ...event.path !== undefined ? { path: event.path } : {},
            ...event.changed !== undefined ? { changed: event.changed } : {},
          }],
        };
    }
  }

  /**
   * A step's own warning (r21: told apart by `source`, never by its text): appended to its node and
   * to the run's `stepWarnings`, never to the engine's warnings. Idempotent: the engine writes a
   * warning before it publishes it (r8), so a snapshot read in between already holds a warning whose
   * event comes after it. A node's texts are unique, so a text it (or the run, for that path) already
   * has is skipped.
   */
  private stepWarning(state: RunViewState, path: string, message: string, time: string): RunViewState {
    const warned = this.updateNode(state, path, undefined, node => node.warnings?.includes(message) === true
      ? node
      : { ...node, warnings: [...node.warnings ?? [], message] }, time);
    const stepWarnings = warned.run.stepWarnings ?? [];
    if (stepWarnings.some(w => w.path === path && w.message === message)) {
      return warned;
    }
    return { ...warned, run: { ...warned.run, stepWarnings: [...stepWarnings, { path, message }] } };
  }

  /**
   * Changes one node. A node the state doesn't know yet (a stack's sub-node created after the
   * snapshot) is added after its siblings, labelled by its path, and the state asks for a refill.
   */
  private updateNode(
    state: RunViewState, path: string, kind: StepRun['kind'] | undefined, change: (node: StepRun) => StepRun, time: string, messageCount?: number,
  ): RunViewState {
    const index = state.nodes.findIndex(node => node.path === path);
    if (index >= 0) {
      const current = state.nodes[index] as LiveNode;
      const nodes = [...state.nodes];
      nodes[index] = { ...change(current), label: current.label, messageCount: messageCount ?? current.messageCount, lastEventAt: time };
      return { ...state, nodes };
    }
    const created: StepRun = { path, kind: kind ?? 'agent', status: 'pending', order: provisionalOrder(state.nodes, path), outputs: {}, commits: {} };
    const node: LiveNode = { ...change(created), label: path, messageCount: messageCount ?? 0, lastEventAt: time };
    return { ...state, nodes: sortNodes([...state.nodes, node]), needsRefresh: true };
  }

  private appendLive(state: RunViewState, path: string, entry: LiveEntry, time: string, message: boolean): RunViewState {
    const withEntry = { ...state, live: { ...state.live, [path]: [...state.live[path] ?? [], entry] } };
    const index = withEntry.nodes.findIndex(node => node.path === path);
    if (index < 0) {
      return withEntry;
    }
    const nodes = [...withEntry.nodes];
    const node = nodes[index] as LiveNode;
    const messageCount = node.messageCount === undefined ? undefined : node.messageCount + (message ? 1 : 0);
    nodes[index] = { ...node, messageCount, lastEventAt: time };
    return { ...withEntry, nodes };
  }

  /**
   * Keeps the selection valid: while following, the running leaf node (or else the default);
   * a selection that names nothing falls back to the default node.
   */
  private withSelection(state: RunViewState): RunViewState {
    if (state.follow) {
      const running = lastRunning(state.nodes);
      if (running !== undefined) {
        return running.path === state.selected ? state : { ...state, selected: running.path, tab: null };
      }
    }
    if (state.selected !== null && exists(state, state.selected)) {
      return state;
    }
    const fallback = defaultNode(state.nodes);
    return fallback === state.selected ? state : { ...state, selected: fallback, tab: null };
  }
}

/** The node a run opens on: the running one, else the failed one, else the last that succeeded. */
export function defaultNode(nodes: readonly StepRun[]): string | null {
  const leaves = nodes.filter(node => node.kind !== 'stack');
  const running = lastRunning(nodes);
  if (running !== undefined) {
    return running.path;
  }
  const failed = leaves.find(node => node.status === 'failed');
  if (failed !== undefined) {
    return failed.path;
  }
  const succeeded = leaves.filter(node => node.status === 'succeeded');
  return (succeeded.at(-1) ?? leaves[0] ?? nodes[0])?.path ?? null;
}

function lastRunning(nodes: readonly StepRun[]): StepRun | undefined {
  return nodes.filter(node => node.kind !== 'stack' && node.status === 'running').at(-1);
}

function exists(state: RunViewState, path: string): boolean {
  return state.nodes.some(node => node.path === path || slicePathOf(node.path) === path);
}

function sortNodes(nodes: LiveNode[]): LiveNode[] {
  return nodes.sort((a, b) => a.order - b.order);
}

/** An order for a node the snapshot lacks: just after its slice's (or stack's) last known node. */
function provisionalOrder(nodes: readonly StepRun[], path: string): number {
  const prefix = path.split('/')[0] ?? path;
  const family = nodes.filter(node => node.path === prefix || node.path.startsWith(`${prefix}/`));
  const last = family.at(-1) ?? nodes.at(-1);
  const after = last === undefined ? 0 : last.order;
  const next = nodes.find(node => node.order > after);
  return next === undefined ? after + 1 : (after + next.order) / 2;
}

function setBranch(state: RunViewState, repo: string, branch: string, sha: string, path: string | undefined): RunViewState['refs'] {
  const refs = state.refs ?? {};
  const current = refs[repo] ?? { branch, sha, slices: {} };
  const key = path === undefined ? undefined : path.split('/')[1];
  if (key === undefined) {
    return { ...refs, [repo]: { ...current, branch, sha } };
  }
  return { ...refs, [repo]: { ...current, slices: { ...current.slices, [key]: { branch, sha } } } };
}

function moveBranch(state: RunViewState, repo: string, branch: string, sha: string): RunViewState['refs'] {
  const refs = state.refs;
  const current = refs?.[repo];
  if (refs === null || current === undefined) {
    return refs;
  }
  if (current.branch === branch) {
    return { ...refs, [repo]: { ...current, sha } };
  }
  const slices = Object.fromEntries(Object.entries(current.slices).map(([key, ref]) => [key, ref.branch === branch ? { branch, sha } : ref]));
  return { ...refs, [repo]: { ...current, slices } };
}

/**
 * What the run has cost so far, from its nodes: every agent or command node that ran in this run.
 * Stacks are left out (their cost is their sub-nodes'), and so are reused nodes, which cost their
 * parent run. A pure function of the nodes, so applying an event twice cannot count it twice.
 */
export function runCost(nodes: readonly StepRun[]): number {
  return nodes.reduce((sum, node) => sum + (node.kind === 'stack' || node.status === 'reused' ? 0 : node.costUsd ?? 0), 0);
}
