/**
 * @mechanic run-pause
 * @responsibility Tell an executing run whether the user wants it paused, wherever the request came from, and announce each change of that wish once.
 * @hides The pause request is a file in the run folder (`pause-request.json`), so any process can ask: a server pausing a `limnos run` in a terminal. Hides reading it between nodes, polling it while a node runs so a request or its withdrawal shows up live as `PauseRequested` / `PauseCancelled` (published by the executing process only, so `seq` stays continuous), a nudge for requests made in this process, and clearing the file once the run paused or ended.
 * @interface start(run id) → a PauseSignal { requested() → whether to pause before the next node; nudge(); stop() (clears the request) }.
 * @dependsOn run-store, event-bus, engine-event
 * @rejected A signal or a socket to the owner process: a file works across processes and survives the owner dying, and the runner only needs it between nodes. Publishing `PauseRequested` from the asking process: two writers would number the run's events apart.
 * @invariant `PauseRequested` and `PauseCancelled` alternate, starting with `PauseRequested`.
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { RunStore } from '../store/run-store.js';

/** The part of run-store the signal uses. */
export type PauseStore = Pick<RunStore, 'readPauseRequest' | 'removePauseRequest'>;

/** How often a running run looks for a request made by another process. */
export const PAUSE_POLL_MS = 1000;

/** One executing run's view of its pause request. */
export class PauseSignal {
  private wanted = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking: Promise<boolean> | undefined;

  constructor(
    private readonly runId: string,
    private readonly store: PauseStore,
    private readonly events: EventPublisher,
    pollMs: number = PAUSE_POLL_MS,
  ) {
    if (pollMs > 0) {
      this.timer = setInterval(() => void this.check().catch(() => undefined), pollMs);
      this.timer.unref();
    }
  }

  /** Whether the run should pause before its next node: reads the request now. */
  public requested(): Promise<boolean> {
    return this.check();
  }

  /** A request made in this process: look now instead of at the next poll. */
  public nudge(): Promise<boolean> {
    return this.check();
  }

  /** Stops polling and clears the request: the run paused or ended. */
  public async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.checking?.catch(() => undefined);
    await this.store.removePauseRequest(this.runId);
  }

  /** One read at a time; publishes a change of the wish. */
  private check(): Promise<boolean> {
    this.checking ??= this.read().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async read(): Promise<boolean> {
    const now = await this.store.readPauseRequest(this.runId).catch(() => undefined) !== undefined;
    if (now !== this.wanted) {
      this.wanted = now;
      this.events.publish({ runId: this.runId, type: now ? 'PauseRequested' : 'PauseCancelled' });
    }
    return now;
  }
}

/** Builds the pause signal of each run a runner executes (Factory), so tests can set the poll. */
export class PauseSignals {
  private readonly live = new Map<string, PauseSignal>();

  constructor(
    private readonly store: PauseStore,
    private readonly events: EventPublisher,
    private readonly pollMs: number = PAUSE_POLL_MS,
  ) {}

  public start(runId: string): PauseSignal {
    const signal = new PauseSignal(runId, this.store, this.events, this.pollMs);
    this.live.set(runId, signal);
    return signal;
  }

  /** Stops a run's signal (clearing its request) and forgets it. */
  public async stop(runId: string): Promise<void> {
    const signal = this.live.get(runId);
    this.live.delete(runId);
    await signal?.stop();
  }

  /** Whether this process executes the run. */
  public executes(runId: string): boolean {
    return this.live.has(runId);
  }

  /** Makes a run this process executes look at its request now; nothing for other runs. */
  public async nudge(runId: string): Promise<void> {
    await this.live.get(runId)?.nudge();
  }
}
