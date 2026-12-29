/**
 * @entity engine-event
 * @holds A typed event: RunStarted/Finished/Failed, PauseRequested/PauseCancelled, RunPaused/RunResumed, StepStarted/Finished/Failed/Reused, SliceStarted/Finished/Failed, BranchCreated, Committed, Replayed, Log, Message (agent text and tool activity), Warning. Each carries run id, sequence number, time and step-path; git events carry the repo name; StepFinished carries cost and turns. RunStarted carries the mode and the number of extra context entries; PauseRequested carries `after` for a targeted request; StepStarted carries `patch: true` for a patched node; Warning carries `source: 'step'` (with the node's path) for a step's own warning, none for the engine's; Replayed carries repo, branch, the commits replayed and the new tip, or the conflicted files when the replay was left for the agent. A reused slice emits only the StepReused events of its nodes, no Slice events.
 * @invariant Plain data, JSON-serialisable: the same objects go to subscribers and events.jsonl.
 * @invariant Carries no presentation (no colours, no formatted text beyond the agent's own messages).
 * @dependsOn step-path, fingerprint, run
 */
import type { FingerprintComponent } from '../fingerprint/fingerprint.js';
import type { RerunMode } from '../run/run.js';

export type EngineEvent = EventEnvelope & EventBody;

/**
 * What every event carries. `path` is the node's step-path in storage form; run-level events
 * have none.
 * @entity engine-event
 */
export interface EventEnvelope {
  readonly runId: string;
  /** 1-based, per run, in publish order. */
  readonly seq: number;
  /** ISO time of publishing. */
  readonly time: string;
}

/** @entity engine-event */
export type EventBody =
  | {
    readonly type: 'RunStarted';
    readonly pipeline: string;
    readonly repos: readonly string[];
    /** A rerun: the parent run and the point in user form (`build:03`). */
    readonly parent?: string;
    readonly from?: string;
    /** A rerun: reforge or patch. */
    readonly mode?: RerunMode;
    /** How many extra context entries the run carries (inherited ones included); 0 when none. */
    readonly extraContext: number;
  }
  | { readonly type: 'RunFinished'; readonly durationMs: number; readonly costUsd: number }
  | { readonly type: 'RunFailed'; readonly error: string; readonly durationMs: number; readonly path?: string }
  /**
   * The user asked to pause: the run pauses before its next node, or with `after` (a pause chosen
   * at launch, in user form) once that node has finished. Published again when the request changes.
   */
  | { readonly type: 'PauseRequested'; readonly after?: string }
  /** The pause request was withdrawn before the run paused. */
  | { readonly type: 'PauseCancelled' }
  /** The run stopped between nodes; `before` is the node it resumes with, `durationMs` how long it executed so far. */
  | { readonly type: 'RunPaused'; readonly before: string; readonly durationMs: number }
  /** A paused run continues in place, from `before`. */
  | { readonly type: 'RunResumed'; readonly before: string }
  | {
    readonly type: 'StepStarted';
    readonly path: string;
    readonly kind: 'agent' | 'command' | 'stack';
    /** A patched node: it changes its result from the parent instead of starting over. */
    readonly patch?: true;
  }
  | {
    readonly type: 'StepFinished';
    readonly path: string;
    readonly durationMs: number;
    readonly outputs: Readonly<Record<string, string>>;
    /** Agent steps: what the session cost and how many turns it took. */
    readonly costUsd?: number;
    readonly turns?: number;
  }
  | { readonly type: 'StepFailed'; readonly path: string; readonly error: string; readonly durationMs: number }
  /** A node copied from an earlier run instead of executed; `from` is the run that executed it. */
  | { readonly type: 'StepReused'; readonly path: string; readonly from: string }
  | { readonly type: 'SliceStarted'; readonly path: string; readonly title: string }
  | { readonly type: 'SliceFinished'; readonly path: string; readonly durationMs: number }
  | { readonly type: 'SliceFailed'; readonly path: string; readonly error: string }
  | { readonly type: 'BranchCreated'; readonly repo: string; readonly branch: string; readonly sha: string; readonly path?: string }
  | { readonly type: 'Committed'; readonly repo: string; readonly branch: string; readonly sha: string; readonly message: string; readonly path: string }
  /**
   * A patched node's own commits from the parent replayed onto the branch: the new `tip`, or, when
   * the replay conflicted and was left in the worktree for the agent, the `conflicted` files.
   */
  | {
    readonly type: 'Replayed';
    readonly repo: string;
    readonly branch: string;
    readonly path: string;
    readonly commits: readonly string[];
    readonly tip?: string;
    readonly conflicted?: readonly string[];
  }
  | { readonly type: 'Log'; readonly path: string; readonly stream: LogStream; readonly text: string }
  | { readonly type: 'Message'; readonly path: string; readonly role: 'assistant' | 'tool'; readonly text: string }
  | {
    readonly type: 'Warning';
    readonly message: string;
    readonly path?: string;
    /** A reused node whose fingerprint differs from its parent's: the components that changed. */
    readonly changed?: readonly FingerprintComponent[];
    /** `step`: the node at `path` gave this warning itself. Absent for the engine's own warnings. */
    readonly source?: 'step';
  };

/** @entity engine-event */
export type LogStream = 'stdout' | 'stderr';

/** @entity engine-event */
export type EventType = EventBody['type'];

/**
 * An event as a component publishes it: the bus adds the sequence number and time.
 * @entity engine-event
 */
export type EventInput = { readonly runId: string } & EventBody;
