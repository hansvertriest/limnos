/**
 * @mechanic run-view-store
 * @responsibility Fold a run's snapshot and live events into the one state every part of the run view reads.
 * @hides A reducer behind a small reactive store (Preact signals). Hides how each engine-event changes nodes (status, run order of new sub-nodes, live message count and elapsed time while a step runs, StepReused, patch marks, warnings, commits per repo, the pending pause request: plain or a target chosen at launch), applying a fresh snapshot over the state, the selected node and tab, and follow mode: the selection follows the running node until the user clicks another node.
 * @interface open(runId, selection) → the `state` and `phase` signals; select(path, tab?), setTab(tab), setFollow(on); close(). RunsListStore holds the run list and the live cards' views.
 * @dependsOn ui-api-client, ui-api-contract, run-view-state, node-presentation
 * @rejected Each component (timeline, header, detail, strata) subscribing to events and updating itself: event knowledge is copied into four places and they disagree mid-run.
 */
import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';
import type { RunStreamFrame, RunSummary, RunView } from '../../contract/ui-api-contract';
import { ApiFailure } from '../api/ui-api-client';
import type { UiApiClient, Unsubscribe } from '../api/ui-api-client';
import { RunViewReducer } from './run-view-reducer';
import type { RunViewAction } from './run-view-reducer';
import type { RunViewState } from './run-view-state';

/** Where opening a run stands. */
export type LoadPhase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly message: string };

const REFILL_DELAY_MS = 300;

/** The one open run: a snapshot, then the stream's events, folded by {@link RunViewReducer}. */
export class RunViewStore {
  private readonly current = signal<RunViewState | null>(null);
  private readonly phaseState = signal<LoadPhase>({ kind: 'loading' });
  private readonly reducer = new RunViewReducer();
  private runId: string | undefined;
  private unsubscribe: Unsubscribe | undefined;
  private refill: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly api: UiApiClient) {}

  public get state(): ReadonlySignal<RunViewState | null> {
    return this.current;
  }

  public get phase(): ReadonlySignal<LoadPhase> {
    return this.phaseState;
  }

  /** Opens a run (a no-op when it is already open), selecting the node and tab the URL names. */
  public open(runId: string, selection: { readonly node?: string; readonly tab?: string } = {}): void {
    if (this.runId === runId) {
      return;
    }
    this.close();
    this.runId = runId;
    this.phaseState.value = { kind: 'loading' };
    void this.load(runId, selection);
  }

  public close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.refill !== undefined) {
      clearTimeout(this.refill);
      this.refill = undefined;
    }
    this.runId = undefined;
    this.current.value = null;
  }

  /** Opens it again from scratch (the Retry of an error or offline state). */
  public reload(): void {
    const runId = this.runId;
    const state = this.current.value;
    if (runId === undefined) {
      return;
    }
    this.close();
    this.open(runId, state?.selected !== null && state !== null ? { node: state.selected, ...state.tab !== null ? { tab: state.tab } : {} } : {});
  }

  /** The user picked a node or slice: stops following. */
  public select(path: string, tab?: string | null): void {
    this.dispatch({ type: 'select', path, ...tab !== undefined ? { tab } : {} });
  }

  public setTab(tab: string): void {
    this.dispatch({ type: 'tab', tab });
  }

  public setFollow(on: boolean): void {
    this.dispatch({ type: 'follow', on });
  }

  private async load(runId: string, selection: { readonly node?: string; readonly tab?: string }): Promise<void> {
    let view: RunView;
    try {
      view = await this.api.getRun(runId);
    } catch (error) {
      if (this.runId !== runId) {
        return;
      }
      this.phaseState.value = error instanceof ApiFailure && error.status === 404
        ? { kind: 'missing' }
        : { kind: 'error', message: error instanceof Error ? error.message : String(error) };
      return;
    }
    if (this.runId !== runId) {
      return;
    }
    this.current.value = this.reducer.initial(view, 0, selection);
    this.phaseState.value = { kind: 'ready' };
    this.unsubscribe = this.api.streamRun(runId, frame => this.onFrame(runId, frame));
  }

  private onFrame(runId: string, frame: RunStreamFrame): void {
    if (this.runId !== runId) {
      return;
    }
    switch (frame.type) {
      case 'snapshot':
        this.dispatch({ type: 'snapshot', view: frame.view, seq: frame.seq });
        return;
      case 'event':
        this.dispatch({ type: 'event', event: frame.event });
        return;
      case 'end':
        // The stream is over; one last read catches what the final events don't carry.
        void this.api.getRun(runId).then(view => {
          if (this.runId === runId) {
            this.dispatch({ type: 'snapshot', view, seq: 0 });
          }
        }, () => undefined);
        return;
    }
  }

  private dispatch(action: RunViewAction): void {
    const state = this.current.value;
    if (state === null) {
      return;
    }
    const next = this.reducer.reduce(state, action);
    this.current.value = next;
    if (next.needsRefresh && this.refill === undefined) {
      this.scheduleRefill();
    }
  }

  /** A node arrived that the snapshot lacked: fetch the run view for its label and order. */
  private scheduleRefill(): void {
    const runId = this.runId;
    this.refill = setTimeout(() => {
      this.refill = undefined;
      if (runId === undefined) {
        return;
      }
      void this.api.getRun(runId).then(view => {
        if (this.runId === runId) {
          this.dispatch({ type: 'fill', view });
        }
      }, () => undefined);
    }, REFILL_DELAY_MS);
  }
}

/**
 * The run list, live from the server's list stream, plus a run view for each running run so the
 * Runs screen can draw its live card (bars per node and the node it is on).
 */
export class RunsListStore {
  private readonly runsState = signal<readonly RunSummary[] | null>(null);
  private readonly liveState = signal<Readonly<Record<string, RunView>>>({});
  private unsubscribe: Unsubscribe | undefined;

  constructor(private readonly api: UiApiClient) {}

  /** Null until the first list arrives. */
  public get runs(): ReadonlySignal<readonly RunSummary[] | null> {
    return this.runsState;
  }

  public get live(): ReadonlySignal<Readonly<Record<string, RunView>>> {
    return this.liveState;
  }

  public start(): void {
    if (this.unsubscribe !== undefined) {
      return;
    }
    this.unsubscribe = this.api.streamRuns(frame => {
      this.runsState.value = frame.runs;
      void this.refreshLive(frame.runs);
    });
  }

  public stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private async refreshLive(runs: readonly RunSummary[]): Promise<void> {
    const running = runs.filter(run => run.status === 'running');
    const views = await Promise.all(running.map(run => this.api.getRun(run.id).catch(() => undefined)));
    const live: Record<string, RunView> = {};
    for (const view of views) {
      if (view !== undefined) {
        live[view.run.id] = view;
      }
    }
    this.liveState.value = live;
  }
}
