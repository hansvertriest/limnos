/**
 * @mechanic run-pause
 * @responsibility Tell an executing run whether the user wants it paused, wherever the request came from, and announce each change of that wish once.
 * @hides The pause request is a file in the run folder (`pause-request.json`), so any process can ask: a server pausing a `limnos run` in a terminal. The request is either plain (pause before the next node) or targeted (`after`: pause once that node has finished); both go through the same file and the same pause. Hides reading it between nodes, polling it while a node runs so a request, its replacement or its withdrawal shows up live as `PauseRequested` / `PauseCancelled` (published by the executing process only, so `seq` stays continuous), asking pause-target whether a finished node reaches a targeted request, a nudge for requests made in this process, and clearing the file once the run paused or ended.
 * @interface start(run id) → a PauseSignal { finished(step-path) (the runner reports every node, slice and stack that finished); requested() → whether to pause before the next node (a plain request, or a target that a finished node reached); target() → the pending `after`, if any; missing(target) (a stack's list lacks the target's slice: pause before its first slice); nudge(); stop() (clears the request) }.
 * @dependsOn run-store, event-bus, engine-event, pause-target, pause-request
 * @rejected A signal or a socket to the owner process: a file works across processes and survives the owner dying, and the runner only needs it between nodes. Publishing `PauseRequested` from the asking process: two writers would number the run's events apart.
 * @invariant Each change of the request is published once: `PauseRequested { after? }` when it appears or changes (a target replaced by a plain request), `PauseCancelled` when it disappears; `PauseCancelled` only follows a `PauseRequested`.
 */
import type { EventPublisher } from '../events/event-bus.js';
import type { PauseRequest } from '../run/pause-request.js';
import type { RunStore } from '../store/run-store.js';
import { pauseTarget } from './pause-target.js';

/** The part of run-store the signal uses. */
export type PauseStore = Pick<RunStore, 'readPauseRequest' | 'removePauseRequest'>;

/** How often a running run looks for a request made by another process. */
export const PAUSE_POLL_MS = 1000;

/** One executing run's view of its pause request. */
export class PauseSignal {
  /** The request as last read: none, plain (`after` undefined) or targeted. */
  private current: PauseRequest | undefined;
  /** The storage paths of the nodes, slices and stacks that finished in this execution. */
  private readonly done = new Set<string>();
  /** A target whose slice the stack's list doesn't have: it counts as reached. */
  private missed: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking: Promise<PauseRequest | undefined> | undefined;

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

  /** A node, slice or stack finished (storage form). */
  public finished(path: string): void {
    this.done.add(path);
  }

  /** Whether the run should pause before its next node: reads the request now. */
  public async requested(): Promise<boolean> {
    const request = await this.check();
    if (request === undefined) {
      return false;
    }
    const after = request.after;
    return after === undefined || after === this.missed || [...this.done].some(path => pauseTarget.reached(after, path));
  }

  /** The pending target, if the request is a targeted one. */
  public async target(): Promise<string | undefined> {
    return (await this.check())?.after;
  }

  /** The stack's slice list doesn't have the target's slice: the run pauses before the stack's first slice instead. */
  public missing(target: string): void {
    this.missed = target;
  }

  /** A request made in this process: look now instead of at the next poll. */
  public async nudge(): Promise<boolean> {
    return await this.check() !== undefined;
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

  /** One read at a time; publishes a change of the request. */
  private check(): Promise<PauseRequest | undefined> {
    this.checking ??= this.read().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async read(): Promise<PauseRequest | undefined> {
    const now = await this.store.readPauseRequest(this.runId).catch(() => undefined);
    const was = this.current;
    this.current = now;
    if (now === undefined && was !== undefined) {
      this.events.publish({ runId: this.runId, type: 'PauseCancelled' });
    } else if (now !== undefined && (was === undefined || was.after !== now.after)) {
      this.events.publish({ runId: this.runId, type: 'PauseRequested', ...now.after !== undefined ? { after: now.after } : {} });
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
