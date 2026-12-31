/**
 * @mechanic run-view-store
 * @responsibility Fold a run's snapshot and live events into the one state every part of the run view reads.
 * @hides A reducer behind a small reactive store (Preact signals). Hides how each engine-event changes nodes (status, run order of new sub-nodes, live message count and elapsed time while a step runs, StepReused, patch marks, warnings, commits per repo, the pending pause request: plain or a target chosen at launch), applying a fresh snapshot over the state, the selected node and tab, and follow mode: the selection follows the running node until the user clicks another node. Hides how the live cards keep up: the list stream says only that a run started or changed status, so the running runs are read again every 5 seconds while a screen that shows their cards is open, there are any, the server is online and the page is visible, and at once when such a screen opens or the page becomes visible again; one read at a time, so no older answer replaces a newer one, and a run whose read fails keeps its last view.
 * @interface open(runId, selection) → the `state` and `phase` signals; select(path, tab?), setTab(tab), setFollow(on); close(). RunsListStore holds the run list, the live cards' views, and the views of paused and failed runs a card asked for: needDetail(run id) reads one once and keeps it until the run runs again or its status changes (a failed read asks again only with the next needDetail), in the `details` signal. Its `live` views refresh by themselves between start() and stop(), while a screen watches them: watchLive() → stop watching.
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

/** What a kept detail was read for: a run that ran again, or was paused elsewhere, needs a new one. */
function detailStamp(run: RunSummary): string {
  return `${run.status}|${run.pausedBefore ?? ''}`;
}

/** What the run list reads from the server (a slice of ui-api-client). */
export type RunsGateway = Pick<UiApiClient, 'getRun' | 'streamRuns' | 'online'>;

/** Whether the user can see the page, and when they see it again. */
export interface PageVisibility {
  visible(): boolean;
  onVisible(callback: () => void): Unsubscribe;
}

/** The {@link PageVisibility} of a browser document. */
export function pageVisibility(page: Document): PageVisibility {
  const visible = (): boolean => page.visibilityState !== 'hidden';
  return {
    visible,
    onVisible: callback => {
      const changed = (): void => {
        if (visible()) {
          callback();
        }
      };
      page.addEventListener('visibilitychange', changed);
      return () => page.removeEventListener('visibilitychange', changed);
    },
  };
}

/** How often the running runs are read again. */
export const LIVE_REFRESH_MS = 5000;

/**
 * The run list, live from the server's list stream, plus a run view for each running run so the
 * Runs screen can draw its live card (bars per node and the node it is on), and one for each paused
 * or failed run a card asked for: a summary doesn't say which step failed, or why.
 */
export class RunsListStore {
  private readonly runsState = signal<readonly RunSummary[] | null>(null);
  private readonly liveState = signal<Readonly<Record<string, RunView>>>({});
  private readonly detailState = signal<Readonly<Record<string, RunView>>>({});
  /** The stamp each kept detail, and each one being read, was asked for. */
  private readonly asked = new Map<string, string>();
  private unsubscribe: Unsubscribe | undefined;
  /** The open screens that show live cards; without one nothing is polled. */
  private watchers = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** A read of the running runs is on its way: there is never a second one next to it. */
  private reading = false;
  /** What was asked for while a read was on its way; it is read when that one is over. */
  private readAgain = false;
  /** Counts the stops, so an answer to a read from before one is dropped. */
  private session = 0;

  constructor(private readonly api: RunsGateway, private readonly page: PageVisibility) {}

  /** Null until the first list arrives. */
  public get runs(): ReadonlySignal<readonly RunSummary[] | null> {
    return this.runsState;
  }

  public get live(): ReadonlySignal<Readonly<Record<string, RunView>>> {
    return this.liveState;
  }

  /** The views {@link needDetail} read, by run id. */
  public get details(): ReadonlySignal<Readonly<Record<string, RunView>>> {
    return this.detailState;
  }

  /** Reads a paused or failed run's view once; a no-op while it is kept or being read. */
  public needDetail(runId: string): void {
    const summary = this.runsState.peek()?.find(run => run.id === runId);
    if (summary === undefined || (summary.status !== 'paused' && summary.status !== 'failed')) {
      return;
    }
    const stamp = detailStamp(summary);
    if (this.asked.get(runId) === stamp) {
      return;
    }
    this.asked.set(runId, stamp);
    this.api.getRun(runId).then(view => {
      // The run may have moved on while this was read; its next needDetail reads it again.
      if (this.asked.get(runId) === stamp) {
        this.detailState.value = { ...this.detailState.peek(), [runId]: view };
      }
    }, () => {
      if (this.asked.get(runId) === stamp) {
        this.asked.delete(runId);
      }
    });
  }

  /** A screen that shows live cards opened: reads the running runs now and keeps them fresh until the answer is called. */
  public watchLive(): Unsubscribe {
    this.watchers += 1;
    this.poll();
    return () => {
      this.watchers -= 1;
      this.schedule();
    };
  }

  public start(): void {
    if (this.unsubscribe !== undefined) {
      return;
    }
    const leaveList = this.api.streamRuns(frame => {
      this.runsState.value = frame.runs;
      this.dropStaleDetails(frame.runs);
      if (this.watchers > 0) {
        void this.refreshLive();
      }
    });
    const leavePage = this.page.onVisible(() => this.poll());
    this.unsubscribe = () => {
      leaveList();
      leavePage();
    };
    this.schedule();
  }

  public stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.session += 1;
    this.readAgain = false;
    clearTimeout(this.timer);
  }

  /** Forgets the details of runs that ran again, changed status or are gone. */
  private dropStaleDetails(runs: readonly RunSummary[]): void {
    const stamps = new Map(runs.map(run => [run.id, detailStamp(run)]));
    const stale = [...this.asked].filter(([id, stamp]) => stamps.get(id) !== stamp).map(([id]) => id);
    if (stale.length === 0) {
      return;
    }
    stale.forEach(id => this.asked.delete(id));
    this.detailState.value = Object.fromEntries(Object.entries(this.detailState.peek()).filter(([id]) => !stale.includes(id)));
  }

  private running(): readonly RunSummary[] {
    return this.runsState.peek()?.filter(run => run.status === 'running') ?? [];
  }

  /** The next poll, from now; none when no card is shown or nothing runs (the list stream says when something does). */
  private schedule(): void {
    clearTimeout(this.timer);
    if (this.unsubscribe !== undefined && this.watchers > 0 && this.running().length > 0) {
      this.timer = setTimeout(() => this.poll(), LIVE_REFRESH_MS);
    }
  }

  private poll(): void {
    if (this.watchers === 0 || this.running().length === 0) {
      return;
    }
    if (this.page.visible() && this.api.online.peek()) {
      void this.refreshLive();
    } else {
      this.schedule();
    }
  }

  private async refreshLive(): Promise<void> {
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    clearTimeout(this.timer);
    const session = this.session;
    const views = await Promise.all(this.running().map(run => this.api.getRun(run.id).catch(() => undefined)));
    this.reading = false;
    if (session === this.session) {
      const read = new Map(views.flatMap(view => view === undefined ? [] : [[view.run.id, view] as const]));
      const last = this.liveState.peek();
      this.liveState.value = Object.fromEntries(this.running().flatMap(({ id }) => {
        const view = read.get(id) ?? last[id];
        return view === undefined ? [] : [[id, view] as const];
      }));
    }
    const again = this.readAgain && this.watchers > 0;
    this.readAgain = false;
    if (again) {
      void this.refreshLive();
    } else {
      this.schedule();
    }
  }
}
