/**
 * @mechanic live-run-registry
 * @responsibility Hold the RunHandle of every run this server started, so those runs can be cancelled and followed live.
 * @hides Handle lifetime (added on startRun or rerun, dropped when `done` settles) and the rule that only the process holding a handle can cancel.
 * @interface track(handle); isOwned(runId) → boolean; handle(runId) → RunHandle | undefined; cancel(runId, {force?}) → whether it was owned; cancelAll() → settles when every owned run has ended.
 * @dependsOn engine-api
 * @rejected Cancelling any run by id through a signal or a lock file: the engine has no cross-process cancel, and inventing one in a client would bypass it.
 * @invariant Only runs started by this server are in it, and only those can be cancelled (r23).
 */
import type { RunHandle } from '@limnos/engine';

export class LiveRunRegistry {
  private readonly handles = new Map<string, RunHandle>();

  /** Owns `handle` until its run ends. */
  public track(handle: RunHandle): void {
    this.handles.set(handle.runId, handle);
    const drop = (): void => {
      if (this.handles.get(handle.runId) === handle) {
        this.handles.delete(handle.runId);
      }
    };
    handle.done.then(drop, drop);
  }

  public isOwned(runId: string): boolean {
    return this.handles.has(runId);
  }

  public handle(runId: string): RunHandle | undefined {
    return this.handles.get(runId);
  }

  /** Cancels an owned run (`force` kills the current step at once); false (nothing happens) for any other run. */
  public cancel(runId: string, options: { readonly force?: boolean } = {}): boolean {
    const handle = this.handles.get(runId);
    if (handle === undefined) {
      return false;
    }
    handle.cancel(options);
    return true;
  }

  /** Cancels every owned run and waits for them to end (shutdown); a second call forces the kill. */
  public async cancelAll(options: { readonly force?: boolean } = {}): Promise<void> {
    const handles = [...this.handles.values()];
    for (const handle of handles) {
      handle.cancel(options);
    }
    await Promise.allSettled(handles.map(handle => handle.done));
  }
}
