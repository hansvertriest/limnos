/**
 * @mechanic event-journal
 * @responsibility Persist every event of a run as `events.jsonl` and a plain `run.log`.
 * @hides A subscriber on the event bus. Hides line formats (a step's own warning reads `step warning <path>: <message>`) and appending through run-store paths. It is how out-of-process clients follow or replay a run.
 * @interface attach(run id) on run start → detach at the end; append(run id, event) for an event written outside a run's bus.
 * @dependsOn event-bus, run-store, engine-event
 * @rejected Having the runner write log lines next to emitting events: two code paths that drift and double every call site.
 */
import type { RunStore } from '../store/run-store.js';
import type { EngineEvent } from './engine-event.js';
import type { EventPublisher, EventSource } from './event-bus.js';

/** The part of run-store the journal writes through. */
export type JournalStore = Pick<RunStore, 'appendEvent' | 'appendRunLog'>;

export class EventJournal {
  constructor(
    private readonly events: EventSource & EventPublisher,
    private readonly store: JournalStore,
  ) {}

  /**
   * Starts journaling one run; call the returned function to stop. A failing write never reaches
   * the bus: the first one per run is noted in `run.log` (if that still works) and reported as a
   * Warning event; later ones are dropped, so a broken disk can't loop or flood the run.
   */
  public attach(runId: string): () => void {
    let reported = false;
    const report = (event: EngineEvent, error: unknown): void => {
      if (reported) {
        return;
      }
      reported = true;
      const message = `could not write the run journal (${event.type}): ${error instanceof Error ? error.message : String(error)}; later journal write errors are not reported`;
      try {
        this.store.appendRunLog(runId, `${new Date().toISOString()} warning: ${message}`);
      } catch {
        // run.log is not writable either: the Warning event is all that's left.
      }
      this.events.publish({ runId, type: 'Warning', message });
    };
    return this.events.subscribe(event => {
      try {
        this.append(runId, event);
      } catch (error) {
        report(event, error);
      }
    }, { runId });
  }

  /**
   * Journals one event that no bus carries, already numbered and timed: what an engine writes for
   * a run another process left (orphan-recovery). Throws when the write fails.
   */
  public append(runId: string, event: EngineEvent): void {
    this.store.appendEvent(runId, event);
    const line = logLine(event);
    if (line !== undefined) {
      this.store.appendRunLog(runId, `${event.time} ${line}`);
    }
  }
}

/** The plain `run.log` line of an event; agent and command output stays in the node's files. */
function logLine(event: EngineEvent): string | undefined {
  switch (event.type) {
    case 'RunStarted':
      return `run started: pipeline ${event.pipeline}, repos ${event.repos.join(', ')}${event.parent !== undefined ? `, ${event.mode ?? 'reforge'} of ${event.parent} from ${event.from ?? '?'}` : ''}${event.extraContext > 0 ? `, ${event.extraContext} extra context entr${event.extraContext === 1 ? 'y' : 'ies'}` : ''}`;
    case 'RunFinished':
      return `run succeeded in ${event.durationMs} ms`;
    case 'PauseRequested':
      return 'pause requested: the run pauses before its next node';
    case 'PauseCancelled':
      return 'pause request withdrawn';
    case 'RunPaused':
      return `run paused before ${event.before} after ${event.durationMs} ms`;
    case 'RunResumed':
      return `run resumed from ${event.before}`;
    case 'RunFailed':
      return `run failed${event.path !== undefined ? ` at ${event.path}` : ''}: ${event.error}`;
    case 'StepStarted':
      return `${event.path} started (${event.kind}${event.patch === true ? ', patch' : ''})`;
    case 'StepFinished':
      return `${event.path} succeeded in ${event.durationMs} ms`;
    case 'StepFailed':
      return `${event.path} failed: ${event.error}`;
    case 'StepReused':
      return `${event.path} reused from ${event.from}`;
    case 'SliceStarted':
      return `${event.path} slice started: ${event.title}`;
    case 'SliceFinished':
      return `${event.path} slice succeeded in ${event.durationMs} ms`;
    case 'SliceFailed':
      return `${event.path} slice failed: ${event.error}`;
    case 'BranchCreated':
      return `${event.repo}: branch ${event.branch} at ${event.sha}`;
    case 'Committed':
      return `${event.repo}: ${event.path} committed ${event.sha} on ${event.branch}`;
    case 'Replayed':
      return event.conflicted !== undefined
        ? `${event.repo}: ${event.path} replay of ${event.commits.length} commit(s) conflicted in ${event.conflicted.join(', ')}; left for the agent`
        : `${event.repo}: ${event.path} replayed ${event.commits.length} commit(s) on ${event.branch}${event.tip !== undefined ? `, now at ${event.tip}` : ''}`;
    case 'Warning':
      if (event.source === 'step') {
        return `step warning ${event.path ?? '?'}: ${event.message}`;
      }
      return `warning${event.path !== undefined ? ` ${event.path}` : ''}: ${event.message}`;
    case 'Log':
    case 'Message':
      return undefined;
  }
}
