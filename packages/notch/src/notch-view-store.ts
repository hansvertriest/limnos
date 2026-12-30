/**
 * @mechanic notch-view-store
 * @responsibility Keep the notch fed: follow the runs topic and the run topic of each run in the fire, and expose the projected notch-view-state.
 * @hides A thin signals store over notch-fold. Subscribing and unsubscribing run topics as runs enter and leave the fire (at most 3, well under the mux's topic limit); foreign runs arrive as polled snapshots on that same topic; following the client's `online` signal; and re-projecting on a clock, so elapsed times, ticker ages and banners move without events.
 * @interface new NotchViewStore(api, clock); start(); the `state` signal; stop().
 * @dependsOn ui-browser-kit, ui-api-client, notch-fold, notch-view-state
 * @rejected Polling `GET /runs/:id` per run: it duplicates the server's poll and loses agent messages.
 */
import { effect, signal } from '@preact/signals';
import type { ReadonlySignal, Signal } from '@preact/signals';
import type { UiApiClient, Unsubscribe } from '@limnos/ui/browser-kit';
import { NotchFold } from './notch-fold';
import type { NotchAction, NotchModel } from './notch-fold';
import type { NotchViewState } from './notch-view-state';

/** What the notch needs of the client: the two topics and the online signal. */
export type NotchApi = Pick<UiApiClient, 'streamRuns' | 'streamRun' | 'online'>;

/** Time and a repeating timer, injected so tests drive them. */
export interface NotchClock {
  now(): number;
  every(ms: number, run: () => void): () => void;
}

export const browserClock: NotchClock = {
  now: () => Date.now(),
  every: (ms, run) => {
    const timer = setInterval(run, ms);
    return () => clearInterval(timer);
  },
};

/** How often the state is projected again without an event. */
const REPROJECT_MS = 500;

export class NotchViewStore {
  private readonly fold = new NotchFold();
  private model: NotchModel = this.fold.initial();
  private readonly current: Signal<NotchViewState>;
  private readonly runTopics = new Map<string, Unsubscribe>();
  private stops: (() => void)[] = [];

  constructor(private readonly api: NotchApi, private readonly clock: NotchClock = browserClock) {
    this.current = signal(this.fold.project(this.model, clock.now()));
  }

  public get state(): ReadonlySignal<NotchViewState> {
    return this.current;
  }

  /** The run ids whose run topic is followed now (for tests and debugging). */
  public get following(): readonly string[] {
    return [...this.runTopics.keys()];
  }

  public start(): void {
    if (this.stops.length > 0) {
      return;
    }
    this.stops = [
      this.api.streamRuns(frame => this.dispatch({ type: 'runs-list', runs: frame.runs, at: this.clock.now() })),
      effect(() => {
        const online = this.api.online.value;
        this.dispatch({ type: 'online-changed', online });
      }),
      this.clock.every(REPROJECT_MS, () => this.project()),
    ];
  }

  public stop(): void {
    for (const stop of this.stops) {
      stop();
    }
    this.stops = [];
    for (const unsubscribe of this.runTopics.values()) {
      unsubscribe();
    }
    this.runTopics.clear();
  }

  private dispatch(action: NotchAction): void {
    this.model = this.fold.reduce(this.model, action);
    this.syncTopics();
    this.project();
  }

  private project(): void {
    this.current.value = this.fold.project(this.model, this.clock.now());
  }

  /** Follows the run topic of every run in the fire and lets go of the ones that left. */
  private syncTopics(): void {
    const wanted = new Set(this.fold.followed(this.model));
    for (const [runId, unsubscribe] of this.runTopics) {
      if (!wanted.has(runId)) {
        unsubscribe();
        this.runTopics.delete(runId);
        this.model = this.fold.reduce(this.model, { type: 'run-closed', runId });
      }
    }
    for (const runId of wanted) {
      if (!this.runTopics.has(runId)) {
        this.runTopics.set(runId, this.api.streamRun(runId, frame => this.dispatch({ type: 'run-frame', runId, frame, at: this.clock.now() })));
      }
    }
  }
}
