/**
 * @mechanic event-journal
 * @responsibility Persist every event of a run as `events.jsonl` and a plain `run.log`.
 * @hides A subscriber on the event bus. Hides line formats and appending through run-store paths. It is how out-of-process clients follow or replay a run.
 * @interface attach(run id) on run start → detach at the end; no other interface.
 * @dependsOn event-bus, run-store, engine-event
 * @rejected Having the runner write log lines next to emitting events: two code paths that drift and double every call site.
 */
import type { RunStore } from '../store/run-store.js';
import type { EngineEvent } from './engine-event.js';
import type { EventSource } from './event-bus.js';

/** The part of run-store the journal writes through. */
export type JournalStore = Pick<RunStore, 'appendEvent' | 'appendRunLog'>;

export class EventJournal {
  constructor(
    private readonly events: EventSource,
    private readonly store: JournalStore,
  ) {}

  /** Starts journaling one run; call the returned function to stop. */
  public attach(runId: string): () => void {
    return this.events.subscribe(event => {
      this.store.appendEvent(runId, event);
      const line = logLine(event);
      if (line !== undefined) {
        this.store.appendRunLog(runId, `${event.time} ${line}`);
      }
    }, { runId });
  }
}

/** The plain `run.log` line of an event; agent and command output stays in the node's files. */
function logLine(event: EngineEvent): string | undefined {
  switch (event.type) {
    case 'RunStarted':
      return `run started: pipeline ${event.pipeline}, repos ${event.repos.join(', ')}`;
    case 'RunFinished':
      return `run succeeded in ${event.durationMs} ms`;
    case 'RunFailed':
      return `run failed${event.path !== undefined ? ` at ${event.path}` : ''}: ${event.error}`;
    case 'StepStarted':
      return `${event.path} started (${event.kind})`;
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
    case 'Warning':
      return `warning${event.path !== undefined ? ` ${event.path}` : ''}: ${event.message}`;
    case 'Log':
    case 'Message':
      return undefined;
  }
}
