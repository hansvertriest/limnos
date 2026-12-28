/**
 * @mechanic orphan-recovery
 * @responsibility End the runs that say `running` but whose process is gone, the way a cancel ends a run: the nodes that were running fail, the pending ones are skipped, and the run fails.
 * @hides Telling an orphan from a live run: a run with an owner is orphaned when its owner ran on this host and that pid is gone. A run whose owner is this process, or whose owner ran on another host, is left alone. A run from before owners were recorded is orphaned when it has written nothing for `quietMs`. Also hides the end time (the run's last write, not now, so its duration is the time it really ran) and continuing its `events.jsonl` after its last sequence number with a `StepFailed` per node that was running and one `RunFailed`.
 * @interface recover({ quietMs? }) → the runs it ended, each with its id and the nodes it failed.
 * @dependsOn run-store, event-journal, run, step-run, engine-config, engine-event
 * @rejected Recovering every running run a server doesn't own: a `limnos run` in a terminal executes runs no server owns. A heartbeat file the owner rewrites: a write every few seconds for every run, to answer a question asked once at start.
 * @invariant A run whose owner is alive is never touched.
 */
import type { ProcessTable } from '../config/engine-config.js';
import type { EngineEvent, EventBody } from '../events/engine-event.js';
import type { EventJournal } from '../events/event-journal.js';
import type { Run } from '../run/run.js';
import type { StepRun } from '../run/step-run.js';
import type { RunStore } from '../store/run-store.js';

/** The error of a run, and of its running nodes, whose process ended before it finished. */
export const RUN_ORPHANED_ERROR = "the run's process ended before it finished";

/** How long a run without an owner must have written nothing before it counts as orphaned. */
export const DEFAULT_ORPHAN_QUIET_MS = 60 * 60 * 1000;

/** A run that recovery ended. */
export interface RecoveredRun {
  readonly runId: string;
  /** The nodes that were running and now failed, in storage form. */
  readonly failed: readonly string[];
}

export interface RecoverOptions {
  /** For runs without an owner: how long they must have been quiet. One hour by default. */
  readonly quietMs?: number;
}

export class OrphanRecovery {
  constructor(
    private readonly store: Pick<RunStore, 'listRuns' | 'readRun' | 'readStepRuns' | 'writeStepRun' | 'writeRun' | 'lastActivity'>,
    private readonly journal: Pick<EventJournal, 'append'>,
    private readonly processes: ProcessTable,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async recover(options: RecoverOptions = {}): Promise<RecoveredRun[]> {
    const quietMs = options.quietMs ?? DEFAULT_ORPHAN_QUIET_MS;
    const recovered: RecoveredRun[] = [];
    for (const summary of await this.store.listRuns()) {
      if (summary.status !== 'running') {
        continue;
      }
      const run = await this.store.readRun(summary.id);
      const activity = await this.store.lastActivity(summary.id);
      if (run === undefined || run.status !== 'running' || activity === undefined || !this.orphaned(run, activity.at, quietMs)) {
        continue;
      }
      recovered.push(await this.end(run, activity));
    }
    return recovered;
  }

  private orphaned(run: Run, lastWrite: Date, quietMs: number): boolean {
    const owner = run.owner;
    if (owner === undefined) {
      return this.now().getTime() - lastWrite.getTime() >= quietMs;
    }
    if (owner.host !== this.processes.self.host || owner.pid === this.processes.self.pid) {
      return false;
    }
    return !this.processes.isAlive(owner.pid);
  }

  private async end(run: Run, activity: { readonly at: Date; readonly seq: number }): Promise<RecoveredRun> {
    const endedAt = activity.at;
    let seq = activity.seq;
    const event = (body: EventBody): EngineEvent => ({ ...body, runId: run.id, seq: ++seq, time: endedAt.toISOString() });
    const failed: string[] = [];
    // Deepest first, so a slice's sub-step fails before its stack, as a cancelled run reports them.
    const nodes = (await this.store.readStepRuns(run.id)).sort((a, b) => b.order - a.order);
    for (const node of nodes) {
      if (node.status === 'running') {
        const durationMs = node.startedAt !== undefined ? Math.max(0, endedAt.getTime() - Date.parse(node.startedAt)) : 0;
        await this.store.writeStepRun(run.id, { ...node, status: 'failed', error: RUN_ORPHANED_ERROR, finishedAt: endedAt.toISOString(), durationMs } satisfies StepRun);
        this.journal.append(run.id, event({ type: 'StepFailed', path: node.path, error: RUN_ORPHANED_ERROR, durationMs }));
        failed.push(node.path);
      } else if (node.status === 'pending') {
        await this.store.writeStepRun(run.id, { ...node, status: 'skipped' });
      }
    }
    const durationMs = Math.max(0, endedAt.getTime() - Date.parse(run.startedAt));
    await this.store.writeRun({ ...run, status: 'failed', finishedAt: endedAt.toISOString(), durationMs, error: RUN_ORPHANED_ERROR });
    const path = failed.at(-1);
    this.journal.append(run.id, event({ type: 'RunFailed', error: RUN_ORPHANED_ERROR, durationMs, ...path !== undefined ? { path } : {} }));
    return { runId: run.id, failed: failed.reverse() };
  }
}
